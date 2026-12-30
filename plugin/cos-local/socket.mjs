// Issue 2437 (slice S2a, A3): the routine's socket. With local_only on, the window's server also listens on server.sock in the store folder
// (0600, in the 0700 folder), and the cos tools server (tools-server.mjs) reads and saves through it. It is a separate listener from the window's
// 127.0.0.1 port: this file never serves the window's routes and the window never serves these. Plain ESM, Node built-ins only, no network.
//
// Routes (JSON in and out, a body of at most 1 MB, anything else 404): GET /health, POST /run_start, /cos_read, /cos_save_items, /cos_save_brief,
// /run_finish, and POST /cos_change (directive 2671, the last section of this comment) and /cos_card and /cos_card_done (Send to Claude, work.mjs and work-done.mjs). A token is 32 random bytes in hex, held in this process's memory and tied to one run. It is bookkeeping, not security (the socket is
// 0600): it ties saves to a run and orders them. An unknown, finished or missing token answers 409 {"code":"no_run"} and writes nothing.
// Every write is one store.update under the store lock, planned by the pure core (core.mjs: localSaveItems, localReadCos, planBrief). It asks the
// store to recover the run and brief history (issue 1753), which the window's own routes never do.
// /cos_change changes cards and people when the member asks their own Claude: no token, no run, one store.update for the whole call.

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { randomBytes, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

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

const MAX_HEALTH = 4096;
const HEALTH_MS = 1000;

/** The version as three whole numbers, or null for anything else. */
export function versionParts(v) {
  const m = typeof v === "string" ? /^(\d{1,6})\.(\d{1,6})\.(\d{1,6})$/.exec(v) : null;
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** Below 0, 0 or above 0, or null when either version can't be read. */
function compareParsed(a, b) {
  const x = versionParts(a), y = versionParts(b);
  if (!x || !y) return null;
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
}

/**
 * Reads /health at this path with a time limit and a size cap. state: "none" when there is no socket or nobody listens;
 * "live" when a server is there, or may be, if it didn't answer in time or answered otherwise.
 */
function healthAt(sockPath) {
  return new Promise((resolve) => {
    let st;
    try { st = fs.lstatSync(sockPath, { throwIfNoEntry: false }); } catch { st = null; }
    if (!st?.isSocket()) return resolve({ state: "none" });
    let done = false, timer = null, req = null;
    const finish = (v) => { if (done) return; done = true; if (timer) clearTimeout(timer); resolve(v); };
    timer = setTimeout(() => { finish({ state: "live", timedOut: true }); req?.destroy(); }, HEALTH_MS);
    try {
      req = http.get({ socketPath: sockPath, path: "/health", headers: { Connection: "close" }, timeout: HEALTH_MS }, (res) => {
        const chunks = [];
        let size = 0;
        res.on("data", (d) => {
          if (done) return;
          size += d.length;
          if (size > MAX_HEALTH) { finish({ state: "live", tooLarge: true }); res.destroy(); req?.destroy(); return; }
          chunks.push(d);
        });
        res.on("end", () => finish({ state: "live", status: res.statusCode, text: Buffer.concat(chunks).toString("utf8") }));
        res.on("error", () => finish({ state: "live" }));
      });
      req.on("timeout", () => { finish({ state: "live", timedOut: true }); req.destroy(); });
      req.on("error", (e) => finish(["ENOENT", "ECONNREFUSED"].includes(e.code) ? { state: "none" } : { state: "live" }));
    } catch (e) {
      finish(["ENOENT", "ECONNREFUSED"].includes(e?.code) ? { state: "none" } : { state: "live" });
    }
  });
}

/** Whether a server is behind the socket at this path. One that is slow to answer is there too. */
export const isLive = (sockPath) => healthAt(sockPath).then((h) => h.state === "live");

/** The exact body old servers answer for /health counts as older; a versioned body is older only when its version is readable and below ours. */
function olderHolder(h, version) {
  if (!versionParts(version)) return false;
  if (h.state !== "live" || h.status !== 200 || typeof h.text !== "string") return false;
  let v;
  try { v = JSON.parse(h.text); } catch { return false; }
  if (!v || typeof v !== "object" || Array.isArray(v) || v.ok !== true) return false;
  const keys = Object.keys(v);
  if (keys.length === 1) return true;
  if (keys.length === 2 && keys.includes("version")) {
    const d = compareParsed(v.version, version);
    return d !== null && d < 0;
  }
  return false;
}

/** D1: settings.json says local_only: true. */
function localOnlyIn(dir) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, "settings.json"), "utf8")).local_only === true; } catch { return false; }
}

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
const CLOSED_STATES = ["done_claimed", "verified", "closed_unverified", "dropped"];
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

const byId = (all, id) => all.find((x) => x?.id === id) ?? null;
const noteKey = (line) => line.trim().toLowerCase();
/** The entry of the notes that a change still to be written is about. */
const noted = (all, person) => all.find((p) => (person.id ? p.id === person.id : p.ref === person.ref)) ?? null;
const hasLine = (entry, line) => (entry?.note ?? "").split("\n").some((l) => noteKey(l) === noteKey(line));
/** Whether the notes already say everything this change was to make them say. */
const says = (all, bodies) => !!all && bodies.every((b) => {
  const entry = noted(all, b.person);
  if ("add" in b) return hasLine(entry, b.add);
  if ("drop" in b) return !hasLine(entry, b.drop);
  return ["role", "owns"].every((k) => !(k in b) || entry?.[k] === b[k]);
});

/** What the window writes of its own accord, which no change is judged by. */
const BOOKKEEPING = ["updated_at", "state_reason", "closed_at", "excerpt_drop_after"];
/** Whether every field the change altered is as it was. With no copy left to say which those are, every field has to be. */
function asBefore(was, after, now) {
  const keys = Object.keys({ ...was, ...now }).filter((k) => !BOOKKEEPING.includes(k));
  // A field that wasn't there and one that is null say the same.
  const differs = (a, b, k) => !isDeepStrictEqual(a?.[k] ?? null, b?.[k] ?? null);
  const altered = after === undefined ? keys : keys.filter((k) => differs(was, after, k));
  return !!now && altered.length > 0 && !altered.some((k) => differs(now, was, k));
}

/**
 * The notes of a try that are as before again, judged by the fields each altered. Two on one entry build on each other, so one is also back where the
 * entry is as before an earlier one. An entry that is as the try left it has nothing back. One not marked done counts only when Undo took a copy.
 */
function notesBack(rec, notes, mine) {
  const out = [], seen = new Map();
  const all = rec.notes.flatMap((n) => (n.was ?? []).map((w) => ({ n, w, key: `${w.id} ${n.at ?? rec.at}` })));
  for (const { n, w, key } of all) {
    const earlier = [...(seen.get(key) ?? []), w.before];
    seen.set(key, earlier);
    const copies = mine.filter((e) => e.kind === "note" && `${e.id} ${e.at}` === key);
    const fields = [...new Set(n.bodies.flatMap((b) => ("add" in b || "drop" in b ? ["note"] : ["role", "owns"].filter((k) => k in b))))];
    const now = byId(notes, w.id), as = (other) => fields.every((k) => (now?.[k] ?? null) === (other?.[k] ?? null));
    const taken = copies.length < all.filter((x) => x.key === key).length;
    if ((n.done || taken) && !(!taken && as(copies[0]?.after)) && earlier.some(as)) out.push(n.i);
  }
  return out;
}

/**
 * Issue 2112: what is left of a try that stopped part way, decided from what is stored. Null when none of it was saved, so the changes are made as new.
 * A row that is as the change left it was saved; one still as it was before is saved now; any other was changed since, and its change is not made.
 * rec.done: the list was saved, so nothing in it is made a second time, whatever the member did with it afterwards.
 * What the member has put back since (Undo, or an added row removed) is not made again and not said to be there: was, in the record, is how it was.
 * may: what is allowed now. Something still to be written is written only when every change it belongs to is; held says that something was not.
 * A row or note marked done, or with its own time, is from a record that had a part made again. undone: the changes that are back.
 */
function resume(rec, { items, team }, notes, mine, may) {
  const lists = { card: items, person: team };
  const rows = rec.rows.map((r) => {
    const copy = mine.find((e) => e.kind === r.kind && e.id === r.id && e.at === (r.at ?? rec.at)) ?? null, now = byId(lists[r.kind], r.id);
    // An added row that is there under its id was saved, whatever was done with it since.
    const saved = (r.was === null && now !== null) || (!!copy && isDeepStrictEqual(now, copy.after));
    // As the try left it is never put back, also where the try itself dropped or reopened the row.
    const left = !!copy && isDeepStrictEqual(now, copy.after);
    const back = !left && ((r.was === null && now?.state === "dropped" && !r.dropped) || (!!(rec.done || r.done) && (r.was === null ? now === null : !!r.was && asBefore(r.was, copy?.after, now))));
    return { ...r, copy, saved, back, open: !!copy && isDeepStrictEqual(now, copy.before) };
  });
  if (!rec.done && !rows.some((r) => r.done || r.saved) && !rec.notes.some((n) => n.done || says(notes, n.bodies))) return null;
  const answers = [...rec.answers], failed = new Set(), events = { card: [], person: [] };
  const undone = new Set([...rows.filter((x) => x.back).flatMap((r) => r.is), ...(notes ? notesBack(rec, notes, mine) : [])]);
  for (const i of undone) { answers[i] = NOT_NOW; failed.add(i); }
  let held = false;
  for (const r of rec.done ? [] : rows.filter((x) => !x.done && !x.saved && !x.back)) {
    if (!r.is.every((i) => may[i])) {
      for (const i of r.is) { answers[i] = NEED_YOU; failed.add(i); }
      held = true;
      continue;
    }
    if (!r.open) {
      for (const i of r.is) { answers[i] = NOT_NOW; failed.add(i); }
      continue;
    }
    const all = lists[r.kind], after = r.copy.after;
    lists[r.kind] = after === null ? all.filter((x) => x.id !== r.id) : byId(all, r.id) ? all.map((x) => (x.id === r.id ? after : x)) : [...all, after];
    events[r.kind].push(r.event);
  }
  const unsaid = rec.notes.filter((n) => !n.done && !failed.has(n.i) && !says(notes, n.bodies));
  for (const n of unsaid.filter((x) => !may[x.i])) {
    // With the person already on the list, "Nothing was changed" would not be true.
    answers[n.i] = rows.some((r) => r.is.includes(n.i) && (rec.done || r.done || r.saved)) ? unnoted(n.name) : NEED_YOU;
    held = true;
  }
  const toWrite = unsaid.filter((n) => may[n.i])
    .map((n) => [n.i, { at: n.at ?? rec.at, name: n.name, bodies: n.bodies.filter((b) => !("add" in b && hasLine(noted(notes ?? [], b.person), b.add))) }]);
  return {
    answers,
    toWrite,
    held,
    undone: [...undone],
    plan: {
      result: null,
      ...(events.card.length ? { items: lists.card, itemsEvents: events.card } : {}),
      ...(events.person.length ? { people: lists.person, teamEvents: events.person } : {}),
    },
  };
}

const unnoted = (name) => `${name} is on your team, but the notes couldn't be saved. Add them in the Chief of Staff window.`;
/** A value as a store file gives it back. */
const asStored = (v) => JSON.parse(JSON.stringify(v));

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
 * routine's tools. With takeOver, onlyOne also replaces a live server whose /health says it is an older version, unless settings.json says
 * local_only: true; the holder's answer is read under the same lock.
 * The server listens on a side path and takes the real path by rename, so Node's own close never unlinks the real path; whoever closes it unlinks it
 * only when it is still the socket this server made (the same inode). A newer server's socket, or any other file, is left alone.
 */
export async function listenAt({ server, dir, update, onlyOne, version = null, takeOver = false }) {
  const sockPath = path.join(dir, "server.sock");
  if (Buffer.byteLength(sockPath) > maxPath()) return { skipped: `the socket path is ${Buffer.byteLength(sockPath)} bytes and this system takes at most ${maxPath()}` };
  const side = path.join(dir, `.s-${process.pid}`);
  let ino = null;
  try {
    const got = await update([], async () => {
      if (onlyOne) {
        const holder = await healthAt(sockPath);
        if (holder.state === "live" && !(takeOver && !localOnlyIn(dir) && olderHolder(holder, version))) return { result: false };
      }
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
  const pluginVersion = versionParts(L.version) ? L.version : null;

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
  async function change(res, b, tryId, seen) {
    // The tools server checks the flag too. Off, this route is not there.
    if (L.changesOn?.() !== true || otherMode(b, true)) return out(res, 404, '{"code":"not_found"}');
    const sent = b.changes;
    if (!Object.keys(b).every((k) => CHANGE_KEYS.includes(k))) return out(res, 200, reply({ ok: false, text: "Unknown field. Nothing was changed." }));
    if (!Array.isArray(sent) || sent.length < 1 || sent.length > MAX_CHANGES) return out(res, 200, reply({ ok: false, text: `Send 1 to ${MAX_CHANGES} changes. Nothing was changed.` }));
    const [{ mayChange }, copies] = await Promise.all([import("./may-change.mjs"), import("./claude-changes.mjs")]);
    // This route is there in local mode only, so it is this server that says so, never the body.
    const caller = { session: b.session, taint: b.taint, run: b.run, local: true };
    const may = [];
    for (const c of sent) may.push((await mayChange(caller, c)) === true);
    const { rec, unread } = tryId ? copies.tried(tryId) : {};
    // Issue 2117 point 25: an earlier try may have saved all of this, and the file may be readable again a moment later, so nothing is planned.
    // unread: the tools server then keeps the name, and doesn't say that nothing was changed.
    if (unread) return out(res, 200, { ...reply({ ok: false, text: unread.error }), unread: true, ...(seen ? { undone: true } : {}) });
    // With a record of an earlier try, what that one saved is still to be said.
    if (!may.includes(true) && !rec) return out(res, 200, reply({ ok: true, text: may.map(() => NEED_YOU).join("\n") }));
    const people = rec?.notes.length || sent.some((c, i) => may[i] && isPersonChange(c)) ? await import("./people-notes.mjs") : null;
    // What is still to be written about people once the Team list is stored: [the answer's place, the plan].
    const toWrite = [];
    let answers = [];
    let at = "";
    let resumed = null, recorded = false;
    // What an earlier try refused as undone, to be made now as a new change. Only once the tools server has had that answer.
    const redo = seen ? rec?.undone ?? [] : [];
    let undone = [];
    const kept = [];
    const takeBack = async () => { for (const e of kept.splice(0)) await copies.take("local", e.id); };
    let got;
    try {
      got = await L.update(["items", "rules", "team"], async ({ items, rules, team }) => {
        const now = new Date();
        at = now.toISOString();
        const theirs = people?.listNotes("local");
        const noNotes = theirs && theirs.status !== 200 ? theirs.body.error : null;
        // The record without what is made again.
        const old = rec && { ...rec, rows: rec.rows.map((r) => ({ ...r, is: r.is.filter((i) => !redo.includes(i)) })).filter((r) => r.is.length), notes: rec.notes.filter((n) => !redo.includes(n.i)) };
        if (rec) resumed = resume(old, { items, team }, noNotes ? null : theirs?.body.people ?? [], copies.list("local").entries ?? [], may);
        if (resumed) {
          answers = resumed.answers;
          toWrite.push(...resumed.toWrite);
          undone = [...new Set([...(rec.undone ?? []).filter((i) => !redo.includes(i)), ...resumed.undone])];
          if (!redo.length) { at = rec.at; return resumed.plan; }
        }
        // Which answers each changed row has a part in, and the line the list's log gets for it.
        const parts = new Map(), events = new Map();
        const ctx = { added: new Set(), items: resumed?.plan.items ?? items, rules, people: resumed?.plan.people ?? team, notes: theirs?.body.people ?? [], now, uuid: randomUUID, handedOffAt: L.handedOffAt?.() === true, tz: Intl.DateTimeFormat().resolvedOptions().timeZone };
        const itemsEvents = [...(resumed?.plan.itemsEvents ?? [])], teamEvents = [...(resumed?.plan.teamEvents ?? [])], first = new Map(), mark = toWrite.length;
        for (const [i, c] of sent.entries()) {
          if (resumed && !redo.includes(i)) continue;
          if (!may[i]) { answers[i] = NEED_YOU; if (resumed) undone.push(i); continue; }
          const person = isPersonChange(c);
          const plan = person ? L.core.planClaudePeople : L.core.planClaudeCards;
          if (!plan) { answers[i] = NOT_YET; continue; }
          if (person && noNotes && ["role", "takes_care_of", "facts"].some((k) => k in c)) { answers[i] = noNotes; continue; }
          let r;
          try { r = plan(ctx, [c]); } catch { answers[i] = NOT_NOW; continue; }
          answers[i] = r.answers[0];
          for (const n of r.notes ?? []) toWrite.push([i, n]);
          if (r.notesAfter) ctx.notes = r.notesAfter;
          if (!r.before?.length) continue;
          for (const e of r.before) parts.set(e.id, [...(parts.get(e.id) ?? []), i]);
          for (const e of person ? r.teamEvents : r.itemsEvents) events.set(e.id, e);
          if (person) { ctx.people = r.people; teamEvents.push(...r.teamEvents); }
          else { ctx.items = r.items; itemsEvents.push(...r.itemsEvents); }
          const kind = person ? "person" : "card";
          for (const e of r.before) if (!first.has(`${kind} ${e.id}`)) first.set(`${kind} ${e.id}`, { id: e.id, kind, what: e.what, before: e.row });
        }
        const entries = [...first.values()].map((e) => ({ ...e, after: (e.kind === "card" ? ctx.items : ctx.people).find((x) => x.id === e.id) ?? null, at: now.toISOString() }));
        if (!resumed && !entries.length && !(tryId && toWrite.length)) return { result: null };
        const rows = entries.map((e) => ({ kind: e.kind, id: e.id, is: parts.get(e.id), event: events.get(e.id), was: e.before, dropped: e.after?.state === "dropped" }));
        const planned = toWrite.slice(mark).map(([i, n]) => ({ i, name: n.name, bodies: n.bodies }));
        // With a part made again it stays one record, kept as long as the first try's: what stands is marked done, and what is new has its own time.
        const record = !resumed ? { at, answers, rows, notes: planned } : {
          ...old, answers, undone, done: false,
          rows: [...old.rows.map((r) => (rec.done ? { ...r, done: true } : r)), ...rows.map((r) => ({ ...r, at }))],
          notes: [...old.notes, ...planned.map((n) => ({ ...n, at }))],
        };
        const saved = await copies.keep("local", entries, tryId ? [tryId, record] : null);
        recorded = !!tryId && saved.ok;
        // Where a part was to be made again, the try keeps its name, so that the next ask doesn't make the rest a second time. By the header and not
        // the record: with the copies unreadable there is no record to go by.
        if (!saved.ok) { toWrite.length = 0; return { result: { ...reply({ ok: false, text: saved.error }), ...(seen ? { undone: true } : {}) } }; }
        kept.push(...entries);
        return {
          result: null,
          ...(itemsEvents.length ? { items: ctx.items, itemsEvents } : {}),
          ...(teamEvents.length ? { people: ctx.people, teamEvents } : {}),
        };
      });
    } catch (e) {
      const [status, body] = storeError(e);
      // A part that was being made again and isn't stored: the record goes back to what it was.
      if (resumed && redo.length && rec.done && !(await left(kept))) {
        await takeBack();
        await copies.mark(tryId, (r) => { Object.assign(r, rec); });
        return out(res, status, body);
      }
      // A save that failed can still have left some of it behind: then the copies stay, and the answer says so.
      if (resumed || (await left(kept))) return out(res, status, { ...JSON.parse(body), partly: true });
      // The list was not saved, so there is nothing to undo.
      await takeBack();
      return out(res, status, body);
    }
    if (got.code) return out(res, 503, JSON.stringify({ code: got.code, file: got.file }));
    if (got.result) return out(res, 200, got.result);
    try {
      // Held back now is not done: the record stays open, so a later try doesn't answer as if it had been.
      if (resumed && !redo.length) recorded = !resumed.held;
      const done = recorded && !resumed?.held;
      if (done || undone.length) await copies.mark(tryId, (r) => { if (done) r.done = true; if (resumed) r.undone = undone; });
      for (const [i, n] of toWrite) {
        const what = sent[i].do;
        const noted = [];
        const wrote = await people.changeMany("local", n.bodies, async (changes) => {
          const saved = await copies.keep("local", changes.map((c) => ({ ...c, kind: "note", what, at: n.at ?? at })));
          if (saved.ok) noted.push(...changes);
          // How the notes were, on record before they are written, so that a later try can tell an Undo from a write that never came.
          if (saved.ok && recorded) await copies.mark(tryId, (r) => { const note = r.notes.find((x) => x.i === i); if (note) note.was = changes.map((c) => ({ id: c.id, before: c.before })); });
          return saved;
        });
        if (wrote.status === 200) {
          if (recorded) await copies.mark(tryId, (r) => { const note = r.notes.find((x) => x.i === i); if (note) note.done = true; });
          continue;
        }
        // Not written, so there is nothing to undo.
        for (const c of noted) await copies.take("local", c.id, "note");
        if (recorded) await copies.mark(tryId, (r) => { const note = r.notes.find((x) => x.i === i); if (note) delete note.was; });
        answers[i] = unnoted(n.name);
      }
      // Part of it was refused as undone: the tools server asks under this try's name once more, and that part is made then.
      const part = undone.length > 0 && undone.length < sent.length;
      return out(res, 200, { ...reply({ ok: true, text: answers.join("\n") }), ...(part ? { undone: true } : {}) });
    } catch {
      return out(res, 500, '{"code":"error","partly":true}');
    }
  }

  /** Whether any of these changes is in the lists as stored. A list that can't be read counts as yes: then nobody knows. */
  async function left(entries) {
    if (!entries.length) return false;
    try {
      const { readItems, readTeam } = await import("./store.mjs");
      const now = { card: readItems().items, person: readTeam().people };
      return entries.some((e) => !now[e.kind] || isDeepStrictEqual(byId(now[e.kind], e.id), asStored(e.after)));
    } catch {
      return true;
    }
  }

  /** Tries of the same changes never run at once: the second waits, then reads what the first did. */
  const running = new Map();
  async function changeOnce(res, b, header, seen) {
    const tryId = typeof header === "string" && START_RE.test(header) ? header : null;
    if (!tryId) return change(res, b, null, false);
    const run = Promise.resolve(running.get(tryId)).catch(() => {}).then(() => change(res, b, tryId, seen === "1"));
    running.set(tryId, run);
    try { return await run; } finally { if (running.get(tryId) === run) running.delete(tryId); }
  }

  /** Send to Claude: the list the cards of a press are on, for work.mjs. A card that can't be started any more is only shown when it is closed. */
  const cards = {
    local: true,
    has: (owner) => owner === "local",
    text: (card) => L.core.cardForClaude(card),
    async begin(_owner, id, choice) {
      let got;
      try {
        got = await update(["items"], ({ items }) => {
          const now = new Date();
          const row = items.find((r) => String(r.id).toLowerCase() === id);
          const plan = L.core.planWorkStart({ items, rules: [], people: [], now, uuid: randomUUID }, { id, choice });
          return { result: { plan, was: row ? L.core.cardOf(row, now) : null }, items: plan.items, itemsEvent: plan.itemsEvent };
        });
      } catch { return { later: true }; }
      if (got.code) return { later: true };
      const { plan, was } = got.result;
      if (plan.status === 200) return { card: plan.body.card };
      return was && CLOSED_STATES.includes(was.state) ? { closed: was } : { moved: true };
    },
    async read(_owner, id) {
      let got;
      try {
        got = await update(["items"], ({ items }) => ({ result: { row: items.find((r) => String(r.id).toLowerCase() === id) ?? null } }));
      } catch { return { later: true }; }
      return got.code ? { later: true } : { card: got.result.row ? L.core.cardOf(got.result.row, new Date()) : null };
    },
  };

  const routes = {
    "/cos_change": changeOnce,
    async "/cos_card"(res, b) {
      if (L.workOn?.() !== true || otherMode(b, true)) return out(res, 404, '{"code":"not_found"}');
      return out(res, 200, await (await import("./work.mjs")).giveCard(b, cards));
    },
    async "/cos_card_done"(res, b) {
      if (L.workOn?.() !== true || otherMode(b, true)) return out(res, 404, '{"code":"not_found"}');
      const { closeLocal, reportCard } = await import("./work-done.mjs");
      return out(res, 200, await reportCard(b, { local: true, has: cards.has, readReport: L.core.readReport, close: closeLocal({ update, planWorkDone: L.core.planWorkDone, uuid: randomUUID }) }));
    },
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
        return { result: { answer: reply(L.core.localReadCos({ items, rules, people: team, briefs, runs, shorterReads, quick, choicesStartWork: L.workOn?.() === true, now, uuid: randomUUID }, b.what, since, now)) } };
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
      if (req.method === "GET" && req.url === "/health") { req.resume(); return out(res, 200, JSON.stringify({ ok: true, version: pluginVersion })); }
      const route = req.method === "POST" && typeof req.url === "string" && Object.hasOwn(routes, req.url) ? routes[req.url] : null;
      if (!route) { req.resume(); return out(res, 404, '{"code":"not_found"}'); }
      const got = await readBody(req);
      if (got.status) return out(res, got.status, got.status === 413 ? '{"code":"too_large"}' : '{"code":"bad_request"}');
      return await route(res, got.body, req.headers["x-bp-try"], req.headers["x-bp-undone"]);
    } catch {
      if (!res.headersSent) out(res, 500, '{"code":"error"}');
    }
  });

  const held = await listenAt({ server, dir, update: L.update, onlyOne: L.onlyOne, version: pluginVersion });
  if (held.skipped) return held;
  ino = held.ino;
  await recover();
  if (notify) stopTick = clock.every(60_000, minute);

  return {
    /** Whether the socket is still this server's: a newer window takes it over. */
    listening: oursStill,
    close() {
      stopTick?.();
      try { server.close(); if (typeof server.closeAllConnections === "function") server.closeAllConnections(); } catch { /* closed */ }
      try { if (oursStill()) fs.unlinkSync(sockPath); } catch { /* gone */ }
    },
  };
}
