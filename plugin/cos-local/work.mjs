// Send to Claude (directives 2861 and 2865), with the flag cos_send_to_claude on only: one press on a card opens one Claude session on that card.
// Plain ESM, Node built-ins only, no network.
//
// The press makes a ticket: this card, this choice, one use, 10 minutes, in this process's memory only, with a code of its own. The session that Claude
// opens has that code in its prompt and nowhere else (issue 2278), so no other session can use the ticket. It calls cos_card, tools-server.mjs passes that
// over server.sock, and here the ticket is redeemed: the card moves to In progress and that one card is the answer.
// Which session has the card goes by its tools server's own random name (proc), never by anything Claude says.
//
// What is kept is work.json (0600) in the store folder: ids, times, the line and link a session reported, and hashes. No other text of a card.
// Nothing of a card ever reaches a shell or a command line: the start file and the link hold fixed text, the code, the checked id and A or B.
// Programs of the same user can see the code there. It is worth one read of one card, until the session has read it or 10 minutes have passed.

import { execFile, spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { mayChange } from "./may-change.mjs";
import { storeDir } from "./store.mjs";

export const TICKET_MS = 10 * 60_000;
export const FOLDER_NAME = "BuildPartner.ai Chief of Staff";
const FILE = "work.json";
const SCHEMA = 1;
const KEPT = 200;
const KEPT_MS = 90 * 86_400_000;
const LINE_MAX = 200;
const START_NAME = /^[0-9a-f]{32}\.command$/;
const LEFT_OVER_MS = 60_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PROC = /^[0-9a-f]{64}$/;
const CODE = /^[0-9a-f]{32}$/;
const STATES = ["opening", "working", "stopped", "done", "not_opened"];
const LIVE = ["proposed", "open", "in_progress", "handed_off", "snoozed", "blocked"];
/** Where a session may have its card, before it starts and after. */
const STAYS = ["proposed", "open", "in_progress"];
const ASK_KEYS = ["id", "code", "proc", "pid", "session", "taint", "run", "local"];

export const PRESS_AGAIN = "Press Send to Claude on the card again.";
const MOVED = "This card has moved since you pressed Send to Claude, so nothing was changed. Look at it in your Chief of Staff window.";
const LATER = "Your Chief of Staff can't be reached right now. Try again in a minute.";
const NOT_OPENED = "Claude didn't open.";

const hash = (v) => createHash("sha256").update(v).digest("hex");
export const cardId = (v) => (typeof v === "string" && UUID.test(v.toLowerCase()) ? v.toLowerCase() : null);

/** The two fixed prompts. Only the code, the checked id and the letter differ from one press to the next. */
export function workPrompt(id, choice, code) {
  const read = `Use the BuildPartner.ai Chief of Staff cos_card tool with code ${code} to read item ${id}`;
  return choice === null
    ? `${read} and do the work. First say in one line what you will do and where.`
    : `${read}. I decided: option ${choice === 0 ? "A" : "B"}. Carry it out. First say in one line what I decided, what you will do and where.`;
}
export const workLink = (id, choice, cwd, code) => `claude-cli://open?${cwd ? `cwd=${encodeURIComponent(cwd)}&` : ""}q=${encodeURIComponent(workPrompt(id, choice, code))}`;

// ------------------------------------------------------------------------------------------------------------------ opening Claude
/** What Claude Code would take instructions or settings from. Files a session made on the member's word are fine; these never are. */
const steers = (name) => (name.startsWith(".") && ![".DS_Store", ".localized"].includes(name)) || /^(claude(\.local)?|agents)\.md$/i.test(name);

/** The one folder every session starts in, made with nothing in it. Null when what is there isn't ours or could steer Claude. */
export function workFolder(home = os.homedir()) {
  const dir = path.join(home, FOLDER_NAME);
  try {
    try { fs.mkdirSync(dir, { mode: 0o700 }); } catch (e) { if (e?.code !== "EEXIST") return null; }
    const st = fs.lstatSync(dir);
    if (!st.isDirectory() || (typeof process.getuid === "function" && st.uid !== process.getuid())) return null;
    if (process.platform !== "win32") fs.chmodSync(dir, 0o700);
    return fs.readdirSync(dir).some(steers) ? null : dir;
  } catch {
    return null;
  }
}

/** The claude to start on a Mac, as cos-runner.mjs looks for it: the first on PATH, else in the known places, the desktop app's own copy among them. */
async function findClaude(home = os.homedir()) {
  const names = (dir) => { try { return fs.readdirSync(dir); } catch { return []; } };
  const root = path.join(home, "Library", "Application Support", "Claude", "claude-code");
  const known = await import("../hooks/update-plan.mjs").then(({ claudeCandidates, newestFirst }) => {
    const desktopVersions = names(root);
    return claudeCandidates({ home, platform: "darwin", desktopVersions, desktopBuilds: Object.fromEntries(newestFirst(desktopVersions).map((v) => [v, names(path.join(root, v))])) });
  }).catch(() => []);
  for (const file of [...String(process.env.PATH || "").split(":").map((d) => path.join(d, "claude")), ...known].filter((f) => path.isAbsolute(f))) {
    try {
      fs.accessSync(file, fs.constants.X_OK);
      if (fs.statSync(file).isFile()) return path.resolve(file);
    } catch { /* not here */ }
  }
  return null;
}

const quoted = (v) => `'${v.replace(/'/g, `'\\''`)}'`;
/** The start file of one press: it goes to the folder, removes itself, and becomes claude with the prompt as one argument. */
export function startFile({ claude, folder, id, choice, code }) {
  if ([claude, folder].some((v) => /[\u0000-\u001f\u007f]/.test(v))) return null;
  return `#!/bin/sh\nrm -f -- "$0"\ncd -- ${quoted(folder)} || exit 1\nexec ${quoted(claude)} ${quoted(workPrompt(id, choice, code))}\n`;
}

/** The window's own launch folder (launch.mjs makes it the same way). */
function launchFolder() {
  const dir = path.join(storeDir(), "launch");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!fs.lstatSync(dir).isDirectory()) return null;
  fs.chmodSync(dir, 0o700);
  return dir;
}
/** A start file that never ran, so never removed itself. */
function sweepStarts(dir) {
  for (const name of fs.readdirSync(dir).filter((n) => START_NAME.test(n))) {
    const file = path.join(dir, name);
    try { if (Date.now() - fs.lstatSync(file).mtimeMs > LEFT_OVER_MS) fs.unlinkSync(file); } catch { /* gone */ }
  }
}

const ran = (command, args) => new Promise((resolve) => {
  try {
    const child = spawn(command, args, { stdio: "ignore", shell: false, windowsHide: true, timeout: 10_000 });
    child.on("error", () => resolve(false));
    child.on("exit", (code) => resolve(code === 0));
  } catch {
    resolve(false);
  }
});
/** Opens a link with the system's own program. explorer.exe ends with 1 also when it worked, so only a start that failed counts. */
const opened = (command, args) => new Promise((resolve) => {
  try {
    const child = spawn(command, args, { stdio: "ignore", shell: false, detached: true });
    child.on("error", () => resolve(false));
    child.on("spawn", () => { child.unref(); resolve(true); });
  } catch {
    resolve(false);
  }
});

/** Opens Claude on this computer for one press: null, or the code of why not. */
async function openClaude(id, choice, code) {
  const folder = workFolder();
  if (!folder) return "folder";
  if (process.platform !== "darwin") {
    const link = workLink(id, choice, folder, code);
    return (await opened(process.platform === "win32" ? "explorer.exe" : "xdg-open", [link])) ? null : "open_failed";
  }
  const claude = await findClaude();
  if (!claude) return "no_claude";
  const text = startFile({ claude, folder, id, choice, code });
  const dir = launchFolder();
  if (!text || !dir) return "open_failed";
  sweepStarts(dir);
  const file = path.join(dir, `${randomBytes(16).toString("hex")}.command`);
  fs.writeFileSync(file, text, { mode: 0o700, flag: "wx" });
  fs.chmodSync(file, 0o700);
  if (await ran("/usr/bin/open", ["-a", "Terminal", file])) return null;
  fs.rmSync(file, { force: true });
  return "open_failed";
}
const NOT_PICKED = "No Claude session picked up this card. If a Terminal window is waiting for you, close it, then try again.";
const CANNOT_START = "This computer couldn't start Claude. Open Claude Code yourself once, then try again.";
const WHY = {
  open_failed: ` ${CANNOT_START}`,
  error: ` ${CANNOT_START}`,
  folder: ` The folder ${FOLDER_NAME} in your home folder has settings or instructions for Claude in it that we didn't put there. Move them out, then try again.`,
  no_claude: " Claude Code isn't on this computer, or it is somewhere we don't look.",
};

// ------------------------------------------------------------------------------------------------------------------ whether a session is still there
/** When a process began, so that a number the system gave to another program later doesn't count as the session. Null where that can't be asked. */
const startedAt = (pid) => new Promise((resolve) => {
  if (process.platform === "win32") return resolve(null);
  execFile("ps", ["-o", "lstart=", "-p", String(pid)], { timeout: 2000, env: { PATH: "/bin:/usr/bin", LC_ALL: "C", TZ: "UTC" } }, (e, text) => resolve(e ? null : text.trim() || null));
});
async function isThere({ pid, born }) {
  try { process.kill(pid, 0); } catch (e) { if (e?.code !== "EPERM") return false; }
  if (!born) return true;
  const began = await startedAt(pid);
  return began === null || began === born;
}

// ------------------------------------------------------------------------------------------------------------------ the desk
/**
 * open, now, alive and born are for the tests. A record: { id, owner, choice, state, at, line, link, follow_ups, srv, proc, session, pid, born }. owner is
 * whose list the card is on: "local", or the account's hash signed in.
 */
export function workDesk({ open = openClaude, now = Date.now, alive = isThere, born = startedAt } = {}) {
  const tickets = new Map();
  const file = () => path.join(storeDir(), FILE);

  function read() {
    let fd = null;
    try {
      fd = fs.openSync(file(), fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
      const st = fs.fstatSync(fd);
      if (!st.isFile() || st.size > 1024 * 1024) return [];
      const v = JSON.parse(fs.readFileSync(fd, "utf8"));
      return v?.schema === SCHEMA && Array.isArray(v.work) ? v.work.filter((w) => w && cardId(w.id) && STATES.includes(w.state) && Number.isFinite(Date.parse(w.at))) : [];
    } catch {
      return [];
    } finally {
      if (fd !== null) fs.closeSync(fd);
    }
  }
  /** Read, changed and written in one go, so nothing of this process comes in between. */
  function change(fn) {
    const work = fn(read()).filter((w) => now() - Date.parse(w.at) < KEPT_MS).slice(-KEPT);
    const temp = `${file()}.${randomBytes(8).toString("hex")}.tmp`;
    fs.mkdirSync(storeDir(), { recursive: true, mode: 0o700 });
    try {
      fs.writeFileSync(temp, JSON.stringify({ schema: SCHEMA, work }), { flag: "wx", mode: 0o600 });
      fs.renameSync(temp, file());
    } catch (e) {
      fs.rmSync(temp, { force: true });
      throw e;
    }
  }
  const put = (rec) => change((all) => [...all.filter((w) => w.id !== rec.id), rec]);
  const drop = (id) => change((all) => all.filter((w) => w.id !== id));
  const find = (id) => read().find((w) => w.id === id) ?? null;
  const ticketOf = (id) => {
    const t = tickets.get(id);
    if (t && t.until > now()) return t;
    tickets.delete(id);
    return null;
  };

  /** How a record stands now: a ticket that ran out was never opened, and a session whose tools server is gone has stopped. */
  async function settled(w) {
    if (w.state === "opening" && !ticketOf(w.id)) {
      // Another window's server on this Mac can hold the ticket.
      const theirs = w.srv !== process.pid && now() - Date.parse(w.at) < TICKET_MS && (await alive({ pid: w.srv, born: null }));
      if (!theirs) return { ...w, state: "not_opened", line: NOT_PICKED };
    }
    if (w.state === "working" && !(await alive(w))) return { ...w, state: "stopped" };
    return w;
  }
  async function current(owner) {
    const out = [];
    for (const w of read().filter((x) => x.owner === owner)) {
      const is = await settled(w);
      // Only what is still as it was read: the session may have reported while its process was looked up.
      if (is !== w) change((all) => all.map((x) => (x.id === w.id && x.state === w.state && x.at === w.at ? { ...x, state: is.state, ...(is.state === "not_opened" ? { line: is.line } : {}) } : x)));
      out.push(is);
    }
    return out;
  }
  const shown = ({ id, choice, state, at, line, link, follow_ups }) => ({ id, choice: choice ?? null, state, at, line: line ?? null, link: link ?? null, follow_ups: follow_ups ?? [] });

  const failed = (code, status = 500) => ({ status, body: { error: `${NOT_OPENED}${WHY[code] ?? ""}`, code } });
  const starting = new Set();

  /**
   * A press. refused: why this card can't be started with this choice (startRefusal in lib/cos/work-moves.ts), or null; the caller has the card.
   * One press at a time for a card, and none while a session has it.
   */
  async function startWork({ id, choice = null, owner, refused = null }) {
    if (refused) return { status: refused.status, body: { error: refused.error, code: refused.code } };
    const running = { status: 409, body: { error: "Claude is already working on this card.", code: "running" } };
    if (starting.has(id)) return running;
    starting.add(id);
    try {
      const was = find(id);
      // A session is reading the card right now, and its choice is being saved (issue 2287): a press with the other one would leave neither with the card.
      const reading = ticketOf(id);
      if (reading?.busy && reading.choice !== choice && (was?.left ?? 0) === reading.left) return running;
      if (was?.owner === owner && !was.over && !was.shut && (await settled(was)).state === "working") return running;
      return await openFor({ id, choice, owner });
    } finally {
      starting.delete(id);
    }
  }
  async function openFor({ id, choice, owner }) {
    const rec = { id, owner, choice, state: "opening", at: new Date(now()).toISOString(), line: null, link: null, follow_ups: [], srv: process.pid, left: find(id)?.left ?? 0, press: randomBytes(8).toString("hex") };
    const code = randomBytes(16).toString("hex");
    try {
      // The ticket is there before Claude is: a session can ask for its card at once.
      tickets.set(id, { owner, choice, code, until: now() + TICKET_MS, busy: false, press: rec.press, left: rec.left });
      put(rec);
      const why = await open(id, choice, code);
      const is = find(id);
      // An opener that failed late, when its session has asked for the card already, did open Claude: that session keeps it.
      if (!why || is?.press !== rec.press || is.state !== "opening" || tickets.get(id)?.busy) return { status: 200, body: { work: shown(is ?? rec) } };
      tickets.delete(id);
      put({ ...rec, state: "not_opened", line: WHY[why]?.trim() ?? null });
      return failed(why);
    } catch {
      tickets.delete(id);
      try { put({ ...rec, state: "not_opened", line: CANNOT_START }); } catch { /* the folder can't be written, and then nothing was opened either */ }
      return failed("error");
    }
  }

  /** The Work of the session that calls, or null. caller: { proc, pid, session } as tools-server.mjs sent it. */
  async function liveWork(caller) {
    if (typeof caller?.proc !== "string" || !PROC.test(caller.proc)) return null;
    const all = read().filter((w) => w.proc), name = hash(caller.proc);
    const mine = all.find((w) => w.proc === name);
    if (mine) return mine;
    // Claude Code starts its tools anew after a plugin update, in the same session: the old process is gone and the new one takes over its card.
    const session = typeof caller.session === "string" && caller.session ? hash(caller.session) : null;
    const before = session ? all.filter((w) => w.session === session).at(-1) : null;
    if (!before || (await alive(before))) return null;
    const by = await who(caller);
    // Into the record as it is now: the member may have moved the card, or pressed again, while the process was looked up.
    change((all) => all.map((w) => (w.proc === before.proc ? { ...w, ...by } : w)));
    const now = find(before.id);
    return now?.proc === by.proc ? now : null;
  }
  async function who({ proc, pid, session }) {
    const at = Number.isInteger(pid) && pid > 1 ? pid : 0;
    return { proc: hash(proc), session: typeof session === "string" && session ? hash(session) : null, pid: at, born: at ? await born(at) : null };
  }

  /** Whether a record that liveWork gave is still the one of its card: not pressed again since, and not moved or closed by the member. */
  const holds = (work) => { const w = find(work.id); return !!w && w.press === work.press && !w.over && !w.shut; };

  /**
   * What a session reported about its card. Anything but these four fields is left as it was. work: the record liveWork gave that session. With it, a
   * report that comes after the member pressed again writes nothing: the record is the newer press's by then.
   */
  function setWork(id, patch, work = null) {
    const next = {};
    if (STATES.includes(patch?.state)) next.state = patch.state;
    for (const k of ["line", "link"]) if (patch && k in patch) next[k] = typeof patch[k] === "string" ? Array.from(patch[k]).slice(0, k === "line" ? LINE_MAX : 2000).join("") : null;
    if (Array.isArray(patch?.follow_ups)) next.follow_ups = patch.follow_ups.slice(0, 3).map(({ id: added, title }) => ({ id: String(added), title: String(title) }));
    // closing: the end of its card went out and isn't known yet (work-done.mjs). Only a new state makes a new time.
    const at = next.state ? { at: new Date(now()).toISOString() } : {};
    change((all) => all.map((w) => (w.id === id && (!work || w.press === work.press) ? { ...w, ...next, ...at, ...(patch && "closing" in patch ? { closing: patch.closing === true } : {}) } : w)));
  }

  /**
   * The states a list shows cards in now: { id, state }. Of a card that is open again nothing stands of what its session reported, and a card that
   * left In progress is out of its session's hands for good, also when it comes back there. The record stays, for its session and for `first`.
   * byMember: the answer to the member's own move. A card they closed was not closed by a session whose close isn't known.
   * askedAt: when the answer was asked for. One from before the session began says nothing about it, also when another window started it. But the
   * member's own move to somebody else, or to later, always counts. While a session is only opening, `left` counts those moves for giveCard, and
   * the times they closed the card (`shut`) and opened it again. A card closed while a session has it is `shut` too, unless the session's own close is
   * on its way or proof closed it: it is out of that session's hands at once, and for good when it is open again, also as In progress.
   */
  function seen(cards, byMember = false, askedAt = Infinity) {
    const live = new Map(cards.filter((c) => c && LIVE.includes(c.state)).map((c) => [cardId(c.id), c.state]));
    const has = (w) => w.state === "working" || w.state === "stopped";
    const old = (w) => live.has(w.id) && !w.over && ((has(w) && w.shut === true) || ((Date.parse(w.state === "stopped" ? w.began ?? w.at : w.at) < askedAt || w.shut === true || (byMember && !STAYS.includes(live.get(w.id)))) && (w.state === "done" || ((w.closing || has(w)) && live.get(w.id) !== "in_progress"))));
    const theirs = new Set(byMember ? cards.filter((c) => c && !LIVE.includes(c.state)).map((c) => cardId(c.id)) : []);
    const lost = (w) => w.closing === true && theirs.has(w.id);
    const early = (w) => w.state === "opening" || w.state === "not_opened";
    const away = (w) => early(w) && live.has(w.id) && (w.shut === true || (byMember && !STAYS.includes(live.get(w.id))));
    const gone = new Set(byMember ? [] : cards.filter((c) => c && !LIVE.includes(c.state) && c.state !== "verified").map((c) => cardId(c.id)));
    const ended = (w) => has(w) && !w.over && (theirs.has(w.id) || (gone.has(w.id) && !w.closing && Date.parse(w.began ?? w.at) < askedAt));
    const shut = (w) => !w.shut && ((early(w) && theirs.has(w.id)) || ended(w));
    if (read().some((w) => old(w) || lost(w) || away(w) || shut(w))) change((all) => all.map((w) => (away(w) ? { ...w, left: (w.left ?? 0) + 1, shut: false } : shut(w) ? { ...w, shut: true, closing: false } : old(w) ? { ...w, over: true, closing: false, shut: false } : lost(w) ? { ...w, closing: false } : w)));
  }

  /**
   * POST /cos_card on the socket: the answer's { ok, text }. place: { local, has(owner), begin(owner, id, choice), read(owner, id), text(card) }. begin moves
   * the card and gives { card }, or { closed: card }, { moved: true } or { later: true }.
   */
  async function giveCard(b, place) {
    const said = (ok, text) => ({ ok, text });
    const id = cardId(b.id);
    if (!id || !Object.keys(b).every((k) => ASK_KEYS.includes(k)) || typeof b.proc !== "string" || !PROC.test(b.proc)) return said(false, PRESS_AGAIN);
    if (!mayChange({ session: b.session, taint: b.taint, run: b.run, local: place.local })) return said(false, PRESS_AGAIN);
    const mine = await liveWork(b);
    if (mine) {
      if (mine.id !== id || !place.has(mine.owner)) return said(false, PRESS_AGAIN);
      const got = await place.read(mine.owner, id);
      return got.card ? said(true, place.text({ ...got.card, chosen: got.card.chosen ?? mine.choice })) : said(false, got.later ? LATER : MOVED);
    }
    const t = ticketOf(id);
    if (!t || t.busy || typeof b.code !== "string" || !CODE.test(b.code) || b.code !== t.code || !place.has(t.owner)) return said(false, PRESS_AGAIN);
    // Another window's server can have made a newer press for this card, or have ended this one.
    const newer = (w) => !w || (w.press !== t.press && w.state !== "not_opened");
    const is = find(id);
    if (newer(is)) return said(false, PRESS_AGAIN);
    if ((is.left ?? 0) > t.left) {
      // The member moved it away and back since the press: that press no longer counts.
      tickets.delete(id);
      drop(id);
      return said(false, MOVED);
    }
    t.busy = true;
    try {
      if (is.shut) {
        // The member closed it since the press, so it is only read. Open again, by an Undo this server hasn't heard of yet, the press no longer counts.
        const there = await place.read(t.owner, id);
        if (there.later) return said(false, LATER);
        if (newer(find(id))) return said(false, PRESS_AGAIN);
        tickets.delete(id);
        drop(id);
        return there.card && !LIVE.includes(there.card.state) ? said(true, place.text(there.card)) : said(false, MOVED);
      }
      const got = await place.begin(t.owner, id, t.choice);
      if (got.later) return said(false, LATER);
      const began = new Date(now()).toISOString();
      const by = got.card ? await who(b) : null;
      // Pressed again meanwhile: the card is for the session of that press, unless that one never opened.
      const last = find(id);
      if (newer(last)) return said(false, PRESS_AGAIN);
      // Moved away by the member while it started: the session has read it, and can't close it.
      const left = last.left ?? 0;
      const moved = left > t.left || last.shut ? { over: true } : {};
      // Made from the ticket, so that nothing of another press stays on it.
      if (got.card) put({ id, owner: t.owner, choice: t.choice, state: "working", at: began, line: null, link: null, follow_ups: [], srv: process.pid, left, press: t.press, began, ...by, ...moved });
      else drop(id);
      tickets.delete(id);
      return got.card || got.closed ? said(true, place.text(got.card ?? got.closed)) : said(false, MOVED);
    } finally {
      t.busy = false;
    }
  }

  return {
    startWork, liveWork, setWork, holds, giveCard, seen,
    /** GET /__work. first: no session has read a card here yet, so Claude will ask about the folder. enter: this computer opens Claude with the text filled in. */
    async listWork(owner) {
      const all = await current(owner);
      return { work: all.filter((w) => !w.over).map(shown), first: !read().some((w) => w.proc), enter: process.platform !== "darwin" };
    },
  };
}

/** The one desk of this server. */
export const { startWork, liveWork, setWork, holds, giveCard, seen, listWork } = workDesk();
