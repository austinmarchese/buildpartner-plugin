// Directive 2671, slice S: signed in, the member's own Claude changes nothing by itself. The window's server holds what it asked for, in memory only,
// and the open page shows it with one button; on that click the page sends each change over the routes a click uses today. This file never uses a
// sign-in, never calls the website, and an answer on the socket never holds anything from the list. Plain ESM, Node built-ins only.
//
// server.sock is there while a signed-in account of this server has cos_claude_changes on, with GET /health and POST /cos_change and nothing else.
// claude-changes-on.json (0600) in the store folder tells tools-server.mjs, which can't ask the website, that the flag is on: { schema, on, at }.
//
// Send to Claude (directives 2861 and 2865) uses the same socket while an account has cos_send_to_claude on, with POST /cos_card and /cos_card_done, and its own
// send-to-claude-on.json. There the member's press is the click: the ticket it made (work.mjs) is what lets one session read that one card, over
// this server's own signed-in requests (use).

import { randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { CHANGE_KEYS, isLive, listenAt, MAX_CHANGES, NEED_YOU, otherMode, out, readBody, versionParts } from "./socket.mjs";
import { storeDir, update } from "./store.mjs";

const NOTE = "claude-changes-on.json";
const WORK_NOTE = "send-to-claude-on.json";
const SCHEMA = 1;
const HELD = 3;
const HELD_MS = 10 * 60_000;
/** A page that hasn't asked for this long isn't there any more. */
const PAGE_MS = 30_000;
/** How long a page's question waits for a request. Below PAGE_MS, so a window in the background, whose timers run once a minute, still counts. */
const WAIT_MS = 20_000;
const DONE_KEPT = 50;
const NOTE_EVERY_MS = 60 * 60_000;

const CLOSED = "Your Chief of Staff window is closed, so nothing was changed. Type /buildpartner:cos to open it, then ask again.";
const FULL = `${HELD} requests from Claude are already waiting in your Chief of Staff window. Nothing was changed.`;
/** The tools server's sentence for a lost answer, true here too: only the page knows what came of the click. */
const LOST = "Your Chief of Staff window stopped answering, so it isn't known whether this was saved. Look in the window before you ask again.";
const GONE = { code: "gone", error: "This request from Claude ran out. Nothing was changed. Ask Claude again." };
const BAD = { code: "bad_request", error: "That request could not be read, so refresh the page and try again." };

/** Whole or not at all. */
function writeNote(name, on) {
  const file = path.join(storeDir(), name);
  const temp = `${file}.${randomBytes(8).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify({ schema: SCHEMA, on, at: new Date().toISOString() }), { flag: "wx", mode: 0o600 });
    fs.renameSync(temp, file);
    return true;
  } catch {
    fs.rmSync(temp, { force: true });
    return false;
  }
}

export function claudeAsks({ now = Date.now, version = null } = {}) {
  const pluginVersion = versionParts(version) ? version : null;
  /** The account of each signed-in window that has the flag. */
  const owners = new Map();
  /** The same for cos_send_to_claude, and how the server reads and changes the list of one of them (memberOf in server.mjs). */
  const workers = new Map();
  let member = () => null;
  /** When a page of this account last asked, and how many of its questions wait for an answer. */
  const pages = new Map();
  let held = [];
  /** Issue 2112: the tries the member has answered, by name, until when. */
  const done = new Map();
  let waiting = [];
  let socket = null;
  let changing = Promise.resolve();
  const noted = { [NOTE]: { on: null, at: 0 }, [WORK_NOTE]: { on: null, at: 0 } };

  const tell = () => { for (const go of [...waiting]) go(); };
  const inTime = () => { held = held.filter((a) => a.until > now()); };
  const has = (owner) => [...owners.values()].includes(owner);
  const here = (owner) => { const p = pages.get(owner); return !!p && (p.open > 0 || now() - p.last <= PAGE_MS); };

  /** Whether another live server has the socket now: ours doesn't count. */
  async function otherHasSocket() {
    if (socket?.mine()) return false;
    return isLive(path.join(storeDir(), "server.sock"));
  }

  async function note(name, on) {
    // An older server signs out and turns our note off while we still have the socket.
    if (on && socket?.mine()) {
      let set = false;
      try { set = JSON.parse(fs.readFileSync(path.join(storeDir(), name), "utf8")).on === true; } catch { /* missing or unreadable */ }
      if (!set) {
        if (writeNote(name, on)) noted[name] = { on, at: now() };
        return;
      }
    }
    if (noted[name].on === on && (!on || now() - noted[name].at < NOTE_EVERY_MS)) return;
    // Where it never was on there is nothing to take back.
    if (!on && !fs.existsSync(path.join(storeDir(), name))) return void (noted[name] = { on, at: now() });
    // A server that lost the socket leaves the new owner's note alone.
    if (!on && (await otherHasSocket())) return;
    // Turned on again while we looked: that list's own note stands.
    if (!on && (name === NOTE ? owners : workers).size > 0) return;
    if (writeNote(name, on)) noted[name] = { on, at: now() };
  }

  async function changeAsked(res, b, tryId) {
    const said = (ok, text) => out(res, 200, { ok, text });
    const sent = b.changes;
    if (otherMode(b, false)) return out(res, 404, '{"code":"not_found"}');
    if (!Object.keys(b).every((k) => CHANGE_KEYS.includes(k))) return said(false, "Unknown field. Nothing was changed.");
    if (!Array.isArray(sent) || sent.length < 1 || sent.length > MAX_CHANGES) return said(false, `Send 1 to ${MAX_CHANGES} changes. Nothing was changed.`);
    const { mayChange } = await import("./may-change.mjs");
    const caller = { session: b.session, taint: b.taint, run: b.run };
    const may = [];
    for (const c of sent) may.push((await mayChange(caller, c)) === true);
    // The member is asked about a request as a whole.
    if (may.includes(false)) return said(true, sent.map(() => NEED_YOU).join("\n"));
    inTime();
    const asks = `Your Chief of Staff window is asking you to confirm ${sent.length === 1 ? "1 change" : `${sent.length} changes`}.`;
    // Sent again after a lost answer: it is never shown a second time.
    const before = tryId ? held.find((a) => a.tryId === tryId) : null;
    if (before) return here(before.owner) ? said(true, asks) : said(false, CLOSED);
    if (tryId && done.get(tryId) > now()) return said(false, LOST);
    const asking = [...new Set(owners.values())].filter(here);
    if (asking.length !== 1) return said(false, CLOSED);
    if (held.filter((a) => a.owner === asking[0]).length >= HELD) return said(false, FULL);
    held.push({ id: randomBytes(16).toString("hex"), owner: asking[0], changes: sent, until: now() + HELD_MS, tryId });
    tell();
    return said(true, asks);
  }

  /** Send to Claude: the member's list on the website, for work.mjs. */
  const cards = {
    local: false,
    core: null,
    has: (owner) => [...workers.values()].includes(owner),
    text: (card) => cards.core.cardForClaude(card),
    async begin(owner, id, choice) {
      const list = member(owner);
      const card = await list?.find(id);
      if (card === undefined) return { later: true };
      if (card === null) return { moved: true };
      const calls = cards.core.startCalls(card, choice);
      if (!Array.isArray(calls)) return calls.code === "card_moved" && list.closed(card) ? { closed: card } : { moved: true };
      for (const body of calls) {
        const status = (await list.post(body))?.status ?? 0;
        if (status !== 200) return status === 404 || status === 409 ? { moved: true } : { later: true };
      }
      return { card: { ...card, state: "in_progress", chosen: choice ?? card.chosen ?? null } };
    },
    async read(owner, id) {
      const card = await member(owner)?.find(id);
      return card === undefined ? { later: true } : { card };
    },
  };
  async function cardAsked(res, b) {
    cards.core ??= await import("./core.mjs");
    return out(res, 200, await (await import("./work.mjs")).giveCard(b, cards));
  }

  /** One closer for each account: it remembers a close whose answer never came. */
  const closers = new Map();
  async function cardEnded(res, b) {
    const core = (cards.core ??= await import("./core.mjs"));
    const { closeOnSite, reportCard } = await import("./work-done.mjs");
    const close = (work, report, holds) => {
      if (!closers.has(work.owner)) {
        const site = { list: async () => (await member(work.owner)?.list()) ?? null, post: async (body) => (await member(work.owner)?.post(body)) ?? null };
        closers.set(work.owner, closeOnSite({ site, doneCalls: core.doneCalls, bringBack: core.bringBack, tz: Intl.DateTimeFormat().resolvedOptions().timeZone }));
      }
      return closers.get(work.owner)(work, report, holds);
    };
    return out(res, 200, await reportCard(b, { local: false, has: cards.has, readReport: core.readReport, close }));
  }

  async function open() {
    const dir = storeDir();
    const server = http.createServer(async (req, res) => {
      try {
        if (req.method === "GET" && req.url === "/health") { req.resume(); return out(res, 200, JSON.stringify({ ok: true, version: pluginVersion })); }
        const route = req.method !== "POST" ? null : req.url === "/cos_change" && owners.size ? "change" : req.url === "/cos_card" && workers.size ? "card" : req.url === "/cos_card_done" && workers.size ? "done" : null;
        if (!route) { req.resume(); return out(res, 404, '{"code":"not_found"}'); }
        const got = await readBody(req);
        if (got.status) return out(res, got.status, got.status === 413 ? '{"code":"too_large"}' : '{"code":"bad_request"}');
        if (route === "card") return otherMode(got.body, false) ? out(res, 404, '{"code":"not_found"}') : await cardAsked(res, got.body);
        if (route === "done") return otherMode(got.body, false) ? out(res, 404, '{"code":"not_found"}') : await cardEnded(res, got.body);
        const tryId = req.headers["x-bp-try"];
        return await changeAsked(res, got.body, /^[0-9a-f]{32}$/.test(tryId ?? "") ? tryId : null);
      } catch {
        if (!res.headersSent) out(res, 500, '{"code":"error"}');
      }
    });
    const at = await listenAt({ server, dir, update, onlyOne: true, version: pluginVersion, takeOver: true });
    if (at.skipped) return;
    const file = path.join(dir, "server.sock");
    const mine = () => {
      try { const st = fs.lstatSync(file); return st.isSocket() && st.ino === at.ino; } catch { return false; }
    };
    socket = {
      mine,
      /** Stop listening; requests under way finish. */
      stop: () => { try { server.close(); } catch { /* closed */ } },
      close() {
        try { server.close(); server.closeAllConnections?.(); } catch { /* closed */ }
        try {
          const st = fs.lstatSync(file);
          if (st.isSocket() && st.ino === at.ino) fs.unlinkSync(file);
        } catch { /* gone */ }
      },
    };
  }
  /** One at a time, by what is true when its turn comes. */
  const settle = () => {
    changing = changing.then(async () => {
      // A newer server took the socket: close our listener, let go, then open again only by the same rules.
      if (socket && !socket.mine()) { socket.stop(); socket = null; }
      const wanted = owners.size + workers.size > 0;
      if (wanted && !socket) await open();
      else if (!wanted && socket) { socket.close(); socket = null; }
    }).catch(() => {});
    return changing;
  };

  return {
    /** What a list answer said: this window's account when it has the flag, else null. worker: the same for cos_send_to_claude. */
    async list(sess, owner, worker = null) {
      if (owner) owners.set(sess, owner);
      else owners.delete(sess);
      if (worker) workers.set(sess, worker);
      else workers.delete(sess);
      held = held.filter((a) => has(a.owner));
      await Promise.all([note(NOTE, owners.size > 0), note(WORK_NOTE, workers.size > 0)]);
      tell();
      return settle();
    },
    /** A window's sign-in ended. */
    ended(sess) {
      return owners.has(sess) || workers.has(sess) ? this.list(sess, null) : changing;
    },
    ownerOf: (sess) => owners.get(sess) ?? null,
    workerOf: (sess) => workers.get(sess) ?? null,
    /** A signed-in window of this account, or null. */
    windowOf: (owner) => [...workers].find(([, o]) => o === owner)?.[0] ?? null,
    /** member(owner): { list(), find(id), post(body), closed(card) }, or null when no window of this account is signed in. find is undefined when the website can't be asked. */
    use(fn) { member = fn; },
    /** Whether this server has the socket a session's tools talk to. */
    listening: () => socket !== null && socket.mine(),
    /** GET: what waits for this window's account, at once when it isn't what the page has. stop: the page went away. */
    async asked(sess, have, stop) {
      const owner = owners.get(sess);
      const page = pages.get(owner) ?? { open: 0, last: 0 };
      pages.set(owner, page);
      page.open++;
      page.last = now();
      try {
        const mine = () => { inTime(); return held.filter((a) => a.owner === owner && owners.get(sess) === owner); };
        const end = now() + WAIT_MS;
        for (;;) {
          const list = mine();
          const left = Math.min(end, ...list.map((a) => a.until)) - now();
          const same = list.length === have.length && list.every((a) => have.includes(a.id));
          if (!same || now() >= end || owners.get(sess) !== owner || stop.aborted) {
            return { asks: list.map((a) => ({ id: a.id, changes: a.changes, until: new Date(a.until).toISOString() })) };
          }
          await new Promise((resolve) => {
            const go = () => {
              clearTimeout(timer);
              stop.removeEventListener("abort", go);
              waiting = waiting.filter((w) => w !== go);
              resolve();
            };
            const timer = setTimeout(go, Math.max(1, left));
            waiting.push(go);
            stop.addEventListener("abort", go, { once: true });
          });
        }
      } finally {
        page.open--;
        // A page that closed is gone at once; one that got its answer asks again right away.
        page.last = stop.aborted ? 0 : now();
      }
    },
    /** POST: the member's click. The first one takes the request out; the page then does the rest. */
    answered(sess, body) {
      const fine = body && typeof body === "object" && !Array.isArray(body) && Object.keys(body).every((k) => ["id", "answer"].includes(k)) && typeof body.id === "string" && ["yes", "no"].includes(body.answer);
      if (!fine) return { status: 400, body: BAD };
      inTime();
      const one = held.find((a) => a.id === body.id && a.owner === owners.get(sess));
      if (!one) return { status: 404, body: GONE };
      held = held.filter((a) => a !== one);
      if (one.tryId) done.set(one.tryId, now() + HELD_MS);
      if (done.size > DONE_KEPT) done.delete(done.keys().next().value);
      tell();
      return { status: 200, body: { ok: true } };
    },
    close() {
      socket?.close();
      socket = null;
    },
  };
}
