// Issue 2437 (slice S2a, A3): the routine's socket. With local_only on, the window's server also listens on server.sock in the store folder
// (0600, in the 0700 folder), and the cos tools server (tools-server.mjs) reads and saves through it. It is a separate listener from the window's
// 127.0.0.1 port: this file never serves the window's routes and the window never serves these. Plain ESM, Node built-ins only, no network.
//
// Routes (JSON in and out, a body of at most 1 MB, anything else 404): GET /health, POST /run_start, /cos_read, /cos_save_items, /cos_save_brief,
// /run_finish, and POST /cos_change (directive 2671, the last section of this comment). A token is 32 random bytes in hex, held in this process's memory and tied to one run. It is bookkeeping, not security (the socket is
// 0600): it ties saves to a run and orders them. An unknown, finished or missing token answers 409 {"code":"no_run"} and writes nothing.
// Every write is one store.update under the store lock, planned by the pure core (core.mjs: localSaveItems, localReadCos, planBrief). It asks the
// store to recover the run and brief history (issue 1753), which the window's own routes never do.
// /cos_change changes cards and people when the member asks their own Claude: no token, no run, one store.update for the whole call.

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { randomBytes, randomUUID } from "node:crypto";

const MAX_BODY = 1024 * 1024;
/** What the run says about itself: no item text ever reaches the run list or run_plan (spec B3). */
export const RUN_SUMMARY = "Ran on this Mac.";
const READ_WHATS = ["open_items", "directory", "rules", "decisions", "briefs"];
const MAX_SAVE_ITEMS = 50;
const EMPTY_ITEMS = `items is empty. Send 1 to ${MAX_SAVE_ITEMS} items, or an empty list with a valid run_sources.`;
const TOKEN_RE = /^[0-9a-f]{64}$/;
/** What a tools server sends with every try at the same run, and how many of them are remembered. */
const START_RE = /^[0-9a-f]{32}$/;
const STARTS_KEPT = 100;

/** The longest path a unix socket takes: sun_path is 104 bytes on macOS and 108 on Linux, one of them the end mark. */
const maxPath = () => (process.platform === "darwin" ? 103 : 107);

export const out = (res, status, body) => {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(text), "Cache-Control": "no-store" });
  res.end(text);
};
const NO_RUN = '{"code":"no_run"}';

/** Whether a server is behind the socket at this path. One that is slow to answer is there too. */
const isLive = (sockPath) => new Promise((resolve) => {
  if (!fs.lstatSync(sockPath, { throwIfNoEntry: false })?.isSocket()) return void resolve(false);
  const req = http.get({ socketPath: sockPath, path: "/health", headers: { Connection: "close" }, timeout: 1000 }, (res) => { res.resume(); resolve(true); });
  req.on("timeout", () => { resolve(true); req.destroy(); });
  req.on("error", (e) => resolve(!["ENOENT", "ECONNREFUSED"].includes(e.code)));
});

/** The JSON object body, with 413 for one past the cap (the rest is read and thrown away so the client can read the answer) and 400 for anything else. */
export function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0, over = false;
    req.on("data", (d) => {
      size += d.length;
      if (size > MAX_BODY) { over = true; chunks.length = 0; return; }
      if (!over) chunks.push(d);
    });
    req.on("error", () => resolve({ status: 400 }));
    req.on("end", () => {
      if (over) return resolve({ status: 413 });
      try {
        const v = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        resolve(v && typeof v === "object" && !Array.isArray(v) ? { body: v } : { status: 400 });
      } catch {
        resolve({ status: 400 });
      }
    });
  });
}

const counts = (data) => {
  const c = data && data.counts && typeof data.counts === "object" ? data.counts : {};
  const n = (k) => (Number.isInteger(c[k]) && c[k] > 0 ? c[k] : 0);
  return { inserted: n("inserted"), updated: n("updated"), unchanged: n("unchanged"), rejected: n("rejected") };
};
const withRun = (runs, id, fn) => runs.map((r) => (r.id === id ? fn(r) : r));
/** The save's own answer plus one line saying run_sources was dropped; the results and counts are unchanged (the hosted answer). */
const withRejected = (r, code) => {
  if (!r.data) return { ...r, text: `${r.text} (${code})` };
  const data = { ...r.data, run_sources: { outcome: "rejected", code } };
  return { ...r, data, text: JSON.stringify(data) };
};
export const MAX_CHANGES = 50;
export const CHANGE_KEYS = ["changes", "session", "taint", "run", "local"];
/** local: whether the asking Claude found local mode on. A window that is the other way round, left open from before, isn't the one that was meant. */
export const otherMode = (b, local) => b.local !== undefined && b.local !== local;
export const NEED_YOU = "Changes to your Chief of Staff need you there. Nothing was changed.";
const NOT_YET = "This isn't available in the local Command Center yet.";
const NOT_NOW = "This change can't be made right now. Refresh and try again.";
/** A person change names a person and nothing that only a card has. */
const isPersonChange = (c) => !!c && typeof c === "object" && "person" in c && !["card", "title", "due"].some((k) => k in c) && ["add", "update", "remove"].includes(c.do);
/** Signed in only: no socket opens there yet, and a later part fills this. Nothing calls it. */
export function sendChange(_change) {
  return null;
}

const reply = (r) => ({ ok: r.ok, text: r.text, ...(r.data !== undefined ? { data: r.data } : {}), ...(r.kind ? { kind: r.kind } : {}) });

/** Spec 2539 N8, E3, E4: awake minutes without a call, and after the last session closed, before we say that we can't tell. */
const QUIET_MINUTES = 60;
const CLOSED_MINUTES = 2;
const realClock = {
  now: () => Date.now(),
  every: (ms, fn) => {
    const t = setInterval(fn, ms);
    t.unref();
    return () => clearInterval(t);
  },
};

/**
 * Puts a server on server.sock: { ino }, or { skipped }. A socket file already there is a dead server's (a live window is reused by the launcher and
 * never starts a second one). It is replaced only while this process holds the store lock, so two starts cannot take the path at once. With onlyOne
 * (issue 1834) a live server keeps its socket and this start is skipped; without it the newer window takes over, which is how an update gets the
 * routine's tools.
 * The server listens on a side path and takes the real path by rename, so Node's own close never unlinks the real path; whoever closes it unlinks it
 * only when it is still the socket this server made (the same inode). A newer server's socket, or any other file, is left alone.
 */
export async function listenAt({ server, dir, update, onlyOne }) {
  const sockPath = path.join(dir, "server.sock");
  if (Buffer.byteLength(sockPath) > maxPath()) return { skipped: `the socket path is ${Buffer.byteLength(sockPath)} bytes and this system takes at most ${maxPath()}` };
  const side = path.join(dir, `.s-${process.pid}`);
  let ino = null;
  try {
    const got = await update([], async () => {
      if (onlyOne && (await isLive(sockPath))) return { result: false };
      try { fs.rmSync(side, { force: true }); } catch { /* none */ }
      const prev = process.umask(0o177);
      try {
        await new Promise((resolve, reject) => { server.once("error", reject); server.listen(side, () => { server.removeListener("error", reject); resolve(); }); });
      } finally { process.umask(prev); }
      fs.chmodSync(side, 0o600);
      fs.renameSync(side, sockPath);
      ino = fs.lstatSync(sockPath).ino;
      return { result: true };
    });
    if (got.code) return { skipped: `the store could not be read (${got.code})` };
    if (!got.result) return { skipped: "another server on this Mac has it" };
  } catch (e) {
    server.close();
    try { fs.rmSync(side, { force: true }); } catch { /* none */ }
    return { skipped: `it could not listen (${e && e.code ? e.code : "error"})` };
  }
  return { ino };
}

/**
 * L: { update, storeDir, clock?, onlyOne?, shorterReads?, changesOn, core: { localSaveItems, localReadCos, planBrief, parseRunSources, RUN_SOURCES_REJECTED, SHORTER_READS_ON, planClaudeCards?, planClaudePeople? } } from the window's server. Resolves { close } once listening, or
 * { skipped: why } when it did not (a socket path too long, another live server on it). It never throws.
 */
export async function startSocket(L) {
  const dir = L.storeDir();
  const sockPath = path.join(dir, "server.sock");
  if (Buffer.byteLength(sockPath) > maxPath()) return { skipped: `the socket path is ${Buffer.byteLength(sockPath)} bytes and this system takes at most ${maxPath()}` };

  const tokens = new Map();
  // Issue 1903: whether a run may be told to read less than 7 days. Off, and with the quick check off, nothing below reads or stores more than it did.
  const shorterReads = L.shorterReads ?? L.core?.SHORTER_READS_ON === true;
  /** When each run first asked for the decisions. It is stored with the run's report, so the next run, or with the quick check on the next check, knows from when that one read. */
  const asked = new Map();
  /** The runs that are quick checks. A check goes by the stored runs also with shorter reads off. */
  const checks = new Set();
  // Spec 2539: Mac notifications. A run gets a note only when it is a routine or a Run now; any other session is never spoken of. Without
  // notify.mjs the socket works the same and says nothing.
  const notify = await import("./notify.mjs").catch(() => null);
  // Issue 1903: which runs of the history to keep. Without the module there are no quick checks either.
  const { keepRuns, endLeft, QUICK_CHECK_ON } = await import("./quick-check.mjs").catch(() => ({ keepRuns: (runs) => runs, endLeft: (runs) => runs, QUICK_CHECK_ON: false }));
  const clock = L.clock || realClock;
  let ino = null;
  let stopTick = null;
  const oursStill = () => {
    try { const st = fs.lstatSync(sockPath); return st.isSocket() && st.ino === ino; } catch { return false; }
  };
  /**
   * Routines that have not ended, by the id they are notified as: { quiet: awake minutes since the last call, live: the store runs with an open
   * session, told: we already said that we can't tell }.
   */
  const watched = new Map();
  const watch = (note, runId) => {
    const w = watched.get(note.as) || { quiet: 0, live: new Set(), told: false };
    watched.set(note.as, w);
    w.quiet = 0;
    w.live.add(runId);
    return w;
  };
  /** The Claude session each store run belongs to, and the store runs with a save that was answered with an error. */
  const sessions = new Map();
  const missed = new Set();
  /** What each store run has saved so far. */
  const totals = new Map();
  /** How many calls of each store run have no answer yet, or lost their client before it. */
  const waiting = new Map();
  /** Kept in the note too, for a server that starts later. */
  function keepMissed(runId) {
    missed.add(runId);
    const note = notify?.readNote(runId);
    if (note && !note.missed) notify.writeNote(runId, { ...note, missed: true });
  }
  /** A new store run: which run it is notified as. `previous` is the run this one replaces after a restart. */
  function adopt(runId, previous, session) {
    if (!notify) return;
    sessions.set(runId, session);
    const before = notify.readNote(previous);
    let note = null;
    if (before && !notify.ended(before.as)) {
      note = { as: before.as, owner: before.owner, prior: [...before.prior, previous] };
      watched.get(before.as)?.live.delete(previous);
    } else {
      note = belongs(session, true, !!previous);
    }
    if (note) take(runId, note);
  }
  /**
   * The note of the Run now in hand, or of the guard's marker's routine, or null. A new run that gives no session is taken for the Run now. `wasOpen`:
   * the session had a run before this call, so unless it is the marker's own it is only a guess that it is the routine.
   */
  function belongs(session, isNew, wasOpen) {
    const now = clock.now();
    const run = notify.current(now);
    if (run && (session || run.quick ? notify.isCurrent(run, session) : isNew)) return { as: run.id, owner: "runner", prior: [] };
    const routine = notify.takeRoutineMarker(now, session);
    if (!routine) return null;
    const own = notify.ownsMarker(session);
    if (wasOpen && !own) return { as: notify.guessOf(routine), owner: "routine", prior: [] };
    const prior = notify.runsOf(routine);
    const maybe = own && prior.length === 0 && notify.settleGuess(routine, (id) => [...tokens.values()].includes(id) && !waiting.has(id));
    if (own) watched.delete(notify.guessOf(routine));
    return { as: routine, owner: "routine", prior, ...(maybe ? { maybe } : {}) };
  }
  function take(runId, note) {
    notify.writeNote(runId, missed.has(runId) ? { ...note, missed: true } : note);
    if (note.owner !== "routine") return;
    watch(note, runId);
    notify.start(note.as, "routine");
  }
  /**
   * A session that had a run open before its routine began, also when /clear came in between, or before the runner knew its Run now's session. Closing
   * is no sign of a routine, except for the marker's own session. What another session did before is not the routine's.
   */
  function adoptLater(runId, closing) {
    if (!notify || notify.readNote(runId)) return;
    const own = notify.ownsMarker(sessions.get(runId));
    const note = own || !closing ? belongs(sessions.get(runId), false, true) : null;
    if (!note) return;
    if (!own) missed.delete(runId);
    take(runId, own ? note : { ...note, before: totals.get(runId) ?? {} });
  }
  /** A routine's brief is saved: say how many items are new, over every store run that is notified as this one. The runner tells how a Run now ended. */
  function saved(run, runs) {
    const note = notify?.readNote(run.id);
    if (!note || note.owner === "runner") return;
    watched.delete(note.as);
    const ids = new Set([...notify.runsOf(note.as), run.id]);
    const sum = (k, of = ids) => runs.reduce((n, r) => n + (of.has(r.id) ? (r.saved?.[k] || 0) - (notify.readNote(r.id)?.before?.[k] || 0) : 0), 0);
    // No number rather than a wrong one: what that earlier session saved may be this routine's or a chat's. So may a save it lost.
    const maybe = [...ids].some((id) => notify.readNote(id)?.maybe) ? notify.runsOf(notify.guessOf(note.as)) : [];
    if (sum("inserted", new Set(maybe)) > 0) return notify.end(note.as, null);
    const added = sum("inserted");
    if (added > 0) return notify.end(note.as, "items", Math.min(added, 999));
    // Nothing got in and something was turned away: the brief alone doesn't make that a good run.
    const both = new Set([...ids, ...maybe]);
    const lost = sum("rejected", both) > 0 || [...both].some((id) => missed.has(id) || notify.readNote(id)?.missed);
    if (lost && sum("updated", both) + sum("unchanged", both) === 0) notify.unsure(note.as);
    notify.end(note.as, null);
  }
  /**
   * The tools server closed before a brief. That doesn't prove Claude ended: a plugin update starts its tools again, at the next call. So the last
   * one to close waits, and then we can't tell. Only the runner sees a run fail, so nothing here ever says so.
   */
  function closed(run) {
    const note = notify?.readNote(run.id);
    if (!note || note.owner !== "routine" || notify.ended(note.as)) return;
    leave(watch(note, run.id), run.id);
  }
  function leave(w, runId) {
    w.live.delete(runId);
    if (w.live.size === 0) w.quiet = QUIET_MINUTES - CLOSED_MINUTES;
  }
  function minute() {
    // Another server has the socket now, so the runs are its to follow.
    if (!oursStill()) { stopTick?.(); stopTick = null; watched.clear(); return; }
    if (!recovered) void recover();
    notify.sweepLost(clock.now());
    for (const [as, w] of watched) {
      if (++w.quiet < QUIET_MINUTES) continue;
      if (!w.told) notify.unsure(as);
      w.told = true;
      if (w.live.size === 0) watched.delete(as);
    }
  }
  /**
   * The runs a server before this one left running are over: nobody holds their tokens (issue 1756). An empty one goes, as in /run_finish, and one with
   * a save is ended at the only time known for it. Routines among them are counted from now. While the store is locked, the next minute tries again.
   */
  let recovered = false;
  async function recover() {
    recovered = true;
    try {
      const got = await update(["runs"], ({ runs }) => {
        // A newer server took the socket before this look: a run that is open now can be its own.
        if (!oursStill()) return { result: null };
        const mine = new Set(tokens.values());
        const left = runs.filter((r) => r.status === "running" && !mine.has(r.id));
        if (left.length === 0) return { result: runs };
        const kept = runs.filter((r) => !left.includes(r) || r.brief || Object.values(r.saved).some((n) => n > 0));
        return {
          result: runs,
          runs: kept.map((r) => (left.includes(r) ? { ...r, status: "ended", finished_at: r.started_at } : r)),
          runsEvent: { action: "run_finished", id: left[left.length - 1].id },
        };
      });
      if (!notify || got.result === null) return;
      const runs = got.code ? [] : got.result;
      const open = notify.openRoutines(clock.now());
      const replaced = new Set(open.flatMap((x) => x.note.prior));
      const going = new Set(runs.filter((r) => r.status === "running" && !replaced.has(r.id)).map((r) => r.id));
      for (const { runId, note } of open) watch(note, runId);
      for (const { runId, note } of open) if (!going.has(runId)) leave(watched.get(note.as), runId);
    } catch {
      recovered = false;
    }
  }
  const update = (kinds, fn) => L.update(kinds, fn, { recoverHistory: true });
  const storeError = (e) => (e && e.code === "store_locked" ? [503, '{"code":"store_busy"}'] : [500, '{"code":"error"}']);
  const storeFail = (res, e) => out(res, ...storeError(e));
  /** A write or read under the store lock for one token's run. `fn` gets the lists and the run and returns the store plan, or null for no_run. */
  async function onRun(res, token, kinds, fn, closing = false) {
    if (typeof token !== "string" || !TOKEN_RE.test(token) || !tokens.has(token)) return out(res, 409, NO_RUN);
    const runId = tokens.get(token);
    adoptLater(runId, closing);
    waiting.set(runId, (waiting.get(runId) ?? 0) + 1);
    res.once("finish", () => { if (waiting.get(runId) > 1) waiting.set(runId, waiting.get(runId) - 1); else waiting.delete(runId); });
    for (const w of watched.values()) if (w.live.has(runId)) w.quiet = 0;
    let got;
    try {
      got = await update(kinds, (lists) => {
        const run = kinds.includes("runs") ? lists.runs.find((r) => r.id === runId) : { id: runId, status: "running" };
        if (!run || run.status !== "running") return { result: { noRun: true } };
        return fn(lists, run, new Date());
      });
    } catch (e) { return storeFail(res, e); }
    if (got.code) return out(res, 503, JSON.stringify({ code: got.code, file: got.file }));
    if (got.result && got.result.noRun) { tokens.delete(token); return out(res, 409, NO_RUN); }
    if (got.result && got.result.finished) { tokens.delete(token); asked.delete(runId); checks.delete(runId); }
    got.result?.after?.();
    return out(res, 200, got.result && got.result.answer !== undefined ? got.result.answer : '{"ok":true}');
  }

  /** Starts a run: the answer's status and body. */
  async function newRun(b) {
    const inHand = QUICK_CHECK_ON && notify ? notify.current(clock.now()) : null;
    const quick = inHand?.quick === true && notify.isCurrent(inHand, b.session);
    const run = { id: randomUUID(), started_at: new Date().toISOString(), finished_at: null, status: "running", saved: { inserted: 0, updated: 0, unchanged: 0, rejected: 0 }, brief: false, summary: null, ...(quick ? { quick: true } : {}) };
    let got;
    try {
      got = await update(["runs"], ({ runs }) => ({ result: true, runs: [...(quick ? endLeft(runs) : runs), run], runsEvent: { action: "run_started", id: run.id } }));
    } catch (e) { return storeError(e); }
    if (got.code) return [503, JSON.stringify({ code: got.code, file: got.file })];
    const token = randomBytes(32).toString("hex");
    tokens.set(token, run.id);
    if (quick) checks.add(run.id);
    adopt(run.id, b.previous, b.session);
    return [200, { run_id: run.id, token }];
  }
  /** Spec 2539 E7: the runs asked for with a `start`, so a client that gave up waiting and asks again gets the same run. */
  const starts = new Map();

  /** A quick check has no brief. It is done when it said how its sources were read, which it does with its last save. */
  function endQuick(runs, run, now) {
    const over = run.sources || Object.values(run.saved).some((n) => n > 0);
    const ended = { ...run, status: run.sources ? "done" : "ended", finished_at: now.toISOString() };
    return {
      result: { answer: '{"ok":true}', finished: true },
      runs: over ? keepRuns(withRun(runs, run.id, () => ended)) : runs.filter((x) => x.id !== run.id),
      runsEvent: { action: "run_finished", id: run.id },
    };
  }

  /**
   * Directive 2671: the changes the member asked their own Claude for. mayChange runs first, once per change. The rest run one after the other, each
   * on the lists as the one before left them, inside one locked write of the list and the Team list. The copies for Undo are written first: without
   * them nothing changes. What is written about a person is a second write, after it, with copies of its own.
   */
  async function change(res, b) {
    // The tools server checks the flag too. Off, this route is not there.
    if (L.changesOn?.() !== true || otherMode(b, true)) return out(res, 404, '{"code":"not_found"}');
    const sent = b.changes;
    if (!Object.keys(b).every((k) => CHANGE_KEYS.includes(k))) return out(res, 200, reply({ ok: false, text: "Unknown field. Nothing was changed." }));
    if (!Array.isArray(sent) || sent.length < 1 || sent.length > MAX_CHANGES) return out(res, 200, reply({ ok: false, text: `Send 1 to ${MAX_CHANGES} changes. Nothing was changed.` }));
    const [{ mayChange }, copies] = await Promise.all([import("./may-change.mjs"), import("./claude-changes.mjs")]);
    const caller = { session: b.session, taint: b.taint, run: b.run };
    const may = [];
    for (const c of sent) may.push((await mayChange(caller, c)) === true);
    if (!may.includes(true)) return out(res, 200, reply({ ok: true, text: may.map(() => NEED_YOU).join("\n") }));
    const people = sent.some((c, i) => may[i] && isPersonChange(c)) ? await import("./people-notes.mjs") : null;
    // What is still to be written about people once the Team list is stored: [the answer's place, the plan].
    const toWrite = [];
    const answers = [];
    let at = "";
    const kept = [];
    const takeBack = async () => { for (const e of kept.splice(0)) await copies.take("local", e.id); };
    let got;
    try {
      got = await L.update(["items", "rules", "team"], async ({ items, rules, team }) => {
        const now = new Date();
        at = now.toISOString();
        const theirs = people?.listNotes("local");
        const noNotes = theirs && theirs.status !== 200 ? theirs.body.error : null;
        const ctx = { items, rules, people: team, notes: theirs?.body.people ?? [], now, uuid: randomUUID, handedOffAt: L.handedOffAt?.() === true, tz: Intl.DateTimeFormat().resolvedOptions().timeZone };
        const itemsEvents = [], teamEvents = [], first = new Map();
        for (const [i, c] of sent.entries()) {
          if (!may[i]) { answers.push(NEED_YOU); continue; }
          const person = isPersonChange(c);
          const plan = person ? L.core.planClaudePeople : L.core.planClaudeCards;
          if (!plan) { answers.push(NOT_YET); continue; }
          if (person && noNotes && ["role", "takes_care_of", "facts"].some((k) => k in c)) { answers.push(noNotes); continue; }
          let r;
          try { r = plan(ctx, [c]); } catch { answers.push(NOT_NOW); continue; }
          answers.push(...r.answers);
          for (const n of r.notes ?? []) toWrite.push([i, n]);
          if (r.notesAfter) ctx.notes = r.notesAfter;
          if (!r.before?.length) continue;
          if (person) { ctx.people = r.people; teamEvents.push(...r.teamEvents); }
          else { ctx.items = r.items; itemsEvents.push(...r.itemsEvents); }
          const kind = person ? "person" : "card";
          for (const e of r.before) if (!first.has(`${kind} ${e.id}`)) first.set(`${kind} ${e.id}`, { id: e.id, kind, what: e.what, before: e.row });
        }
        const entries = [...first.values()].map((e) => ({ ...e, after: (e.kind === "card" ? ctx.items : ctx.people).find((x) => x.id === e.id) ?? null, at: now.toISOString() }));
        if (!entries.length) return { result: null };
        const saved = await copies.keep("local", entries);
        if (!saved.ok) { toWrite.length = 0; return { result: reply({ ok: false, text: saved.error }) }; }
        kept.push(...entries);
        return {
          result: null,
          ...(itemsEvents.length ? { items: ctx.items, itemsEvents } : {}),
          ...(teamEvents.length ? { people: ctx.people, teamEvents } : {}),
        };
      });
    } catch (e) {
      // The list was not saved, so there is nothing to undo.
      await takeBack();
      return storeFail(res, e);
    }
    if (got.code) return out(res, 503, JSON.stringify({ code: got.code, file: got.file }));
    if (got.result) return out(res, 200, got.result);
    for (const [i, n] of toWrite) {
      const what = sent[i].do;
      const noted = [];
      const wrote = await people.changeMany("local", n.bodies, async (changes) => {
        const saved = await copies.keep("local", changes.map((c) => ({ ...c, kind: "note", what, at })));
        if (saved.ok) noted.push(...changes);
        return saved;
      });
      if (wrote.status === 200) continue;
      // Not written, so there is nothing to undo.
      for (const c of noted) await copies.take("local", c.id, "note");
      answers[i] = `${n.name} is on your team, but the notes couldn't be saved. Add them in the Chief of Staff window.`;
    }
    return out(res, 200, reply({ ok: true, text: answers.join("\n") }));
  }

  const routes = {
    "/cos_change": change,
    async "/run_start"(res, b) {
      const key = typeof b.start === "string" && START_RE.test(b.start) ? b.start : null;
      const going = (key && starts.get(key)) || newRun(b);
      if (key) starts.set(key, going);
      if (starts.size > STARTS_KEPT) starts.delete(starts.keys().next().value);
      const [status, body] = await going;
      if (key && status !== 200) starts.delete(key);
      return out(res, status, body);
    },
    async "/cos_read"(res, b) {
      if (!READ_WHATS.includes(b.what)) return out(res, 200, reply({ ok: false, text: `what must be one of ${READ_WHATS.join(", ")}.`, kind: "tool_error" }));
      const since = typeof b.since_days === "number" && Number.isFinite(b.since_days) && b.since_days >= 0 ? b.since_days : undefined;
      const quick = checks.has(tokens.get(b.token)), goesByRuns = shorterReads || quick;
      const kinds = ["items", "rules", "team", ...(b.what === "briefs" ? ["brief"] : b.what === "decisions" && goesByRuns ? ["runs"] : [])];
      return onRun(res, b.token, kinds, ({ items, rules, team, briefs, runs }, run, now) => {
        if ((shorterReads || QUICK_CHECK_ON) && b.what === "decisions" && !asked.has(run.id)) asked.set(run.id, now.toISOString());
        return { result: { answer: reply(L.core.localReadCos({ items, rules, people: team, briefs, runs, shorterReads, quick, now, uuid: randomUUID }, b.what, since, now)) } };
      });
    },
    async "/cos_save_items"(res, b) {
      const runId = tokens.get(b.token);
      // Before a refusal below, so that a lost save counts for the routine it was meant for.
      if (runId) adoptLater(runId);
      // Issue 1942: a save that began before its session was taken for the routine is not the routine's, however late it ends.
      const early = !!runId && !notify?.readNote(runId);
      const takenSince = () => { const note = early ? notify?.readNote(runId) : null; return note?.before ? note : null; };
      const miss = () => { if (runId && !takenSince()) keepMissed(runId); };
      const notOurs = (add) => {
        const note = takenSince();
        if (note) notify.writeNote(runId, { ...note, before: Object.fromEntries(Object.entries(add).map(([k, n]) => [k, n + (note.before[k] ?? 0)])) });
      };
      if (!Array.isArray(b.items)) { miss(); return out(res, 400, '{"code":"bad_request"}'); }
      if (b.items.length > MAX_SAVE_ITEMS) miss();
      if (b.items.length > MAX_SAVE_ITEMS) return out(res, 200, reply({ ok: false, text: `Send at most ${MAX_SAVE_ITEMS} items per call.`, kind: "tool_error" }));
      // run_sources is all or nothing, checked by the same function hosted uses (in the core). A bad one is dropped and the answer says so.
      const sent = b.run_sources !== undefined;
      const parsedSources = sent ? L.core.parseRunSources(b.run_sources) : null;
      const rejected = sent && !parsedSources;
      if (b.items.length === 0 && (!sent || rejected)) return out(res, 200, reply({ ok: false, text: rejected ? `${EMPTY_ITEMS} (${L.core.RUN_SOURCES_REJECTED})` : EMPTY_ITEMS, kind: "tool_error" }));
      await onRun(res, b.token, ["items", "rules", "team", "runs"], ({ items, rules, team, runs }, run, now) => {
        const r = L.core.localSaveItems({ items, rules, people: team, now, uuid: randomUUID }, b.items, now);
        if (!r.ok && b.items.length > 0) miss();
        const add = counts(r.data);
        const total = (k) => run.saved[k] + add[k];
        const sums = { inserted: total("inserted"), updated: total("updated"), unchanged: total("unchanged"), rejected: total("rejected") };
        const plan = {
          result: { answer: reply(rejected ? withRejected(r, L.core.RUN_SOURCES_REJECTED) : r), after: () => { totals.set(run.id, sums); notOurs(add); } },
          runs: withRun(runs, run.id, (x) => ({ ...x, saved: sums, ...(parsedSources ? { sources: parsedSources, ...(asked.has(run.id) ? { asked_at: asked.get(run.id) } : {}) } : {}) })),
          runsEvent: { action: "run_updated", id: run.id },
        };
        if (r.items) { plan.items = r.items; plan.itemsEvent = { action: "saved", id: "" }; }
        return plan;
      });
      if (res.statusCode >= 500 && b.items.length > 0) miss();
    },
    async "/cos_save_brief"(res, b) {
      const plan = L.core.planBrief(b.brief, new Date());
      // A brief the pure validator refuses is the hosted answer, and the run stays open.
      const bad = (code) => {
        const data = { saved: false, code };
        return reply({ ok: false, text: JSON.stringify(data), data, kind: "tool_error" });
      };
      return onRun(res, b.token, ["brief", "runs"], ({ briefs, runs }, run, now) => {
        if (!plan.ok) return { result: { answer: bad(plan.code) } };
        // The brief is the day's, and a check has seen a few minutes of it.
        if (run.quick) return { result: { answer: bad("quick_check") } };
        const entry = { day: plan.day, saved_at: now.toISOString(), body: plan.text };
        const data = { saved: true };
        return {
          result: { answer: reply({ ok: true, text: JSON.stringify(data), data }), finished: true, after: () => saved(run, runs) },
          briefs: [...briefs.filter((x) => x.day !== plan.day), entry],
          briefsEvent: { action: "brief_saved", id: plan.day },
          runs: withRun(runs, run.id, (x) => ({ ...x, brief: true, status: "done", finished_at: now.toISOString(), summary: RUN_SUMMARY })),
          runsEvent: { action: "run_finished", id: run.id },
        };
      });
    },
    async "/run_finish"(res, b) {
      if (typeof b.token !== "string" || !TOKEN_RE.test(b.token) || !tokens.has(b.token)) return out(res, 409, NO_RUN);
      if (b.status !== "done" && b.status !== "ended") return out(res, 400, '{"code":"bad_status"}');
      return onRun(res, b.token, ["runs"], ({ runs }, run, now) => (run.quick ? endQuick(runs, run, now) : {
        result: { answer: '{"ok":true}', finished: true, after: b.status === "ended" && !run.brief ? () => closed(run) : undefined },
        // A run that ended with no save and no brief (a session that only read) is dropped, not kept as an empty entry in the run history.
        runs: b.status === "ended" && !run.brief && Object.values(run.saved).every((n) => n === 0)
          ? runs.filter((x) => x.id !== run.id)
          : withRun(runs, run.id, (x) => ({ ...x, status: b.status, finished_at: now.toISOString(), summary: b.status === "done" ? RUN_SUMMARY : x.summary })),
        runsEvent: { action: "run_finished", id: run.id },
      }), true);
    },
  };

  const server = http.createServer(async (req, res) => {
    try {
      if (req.method === "GET" && req.url === "/health") { req.resume(); return out(res, 200, '{"ok":true}'); }
      const route = req.method === "POST" && typeof req.url === "string" && Object.hasOwn(routes, req.url) ? routes[req.url] : null;
      if (!route) { req.resume(); return out(res, 404, '{"code":"not_found"}'); }
      const got = await readBody(req);
      if (got.status) return out(res, got.status, got.status === 413 ? '{"code":"too_large"}' : '{"code":"bad_request"}');
      return await route(res, got.body);
    } catch {
      if (!res.headersSent) out(res, 500, '{"code":"error"}');
    }
  });

  const held = await listenAt({ server, dir, update: L.update, onlyOne: L.onlyOne });
  if (held.skipped) return held;
  ino = held.ino;
  await recover();
  if (notify) stopTick = clock.every(60_000, minute);

  return {
    close() {
      stopTick?.();
      try { server.close(); if (typeof server.closeAllConnections === "function") server.closeAllConnections(); } catch { /* closed */ }
      try { if (oursStill()) fs.unlinkSync(sockPath); } catch { /* gone */ }
    },
  };
}
