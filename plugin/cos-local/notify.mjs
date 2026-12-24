// Spec 2539: Mac notifications for the local Chief of Staff: the setting, the marks, the queue and the start of Command Center.app, which is the
// only thing that shows them. A request holds a key and, for new items, a number: never words, names or paths. Edited in place, like store.mjs.
// post, start, end and the run notes never throw and are never waited for: a run or a send goes on the same when notifying fails.
// Node built-ins and this plugin's own files only, and no network.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { storeDir } from "./store.mjs";

const KEYS = new Set(["routine", "run", "failed", "sending", "not_sent", "maybe_sent", "test", "unknown"]);
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;
const MARK_RE = /\.(start|end|taken|note|unsure)$/;
const MARK_KEPT_MS = 30 * 86_400_000;
const PRUNE_MAX = 200;
const CURRENT_MS = 25 * 60_000;
const MARKER_MS = 15 * 60_000;
const LOST_MS = 2 * 3_600_000;
const MAKE_MS = 60_000;
const OPENS_MS = 7 * 86_400_000;
const TEST_GAP_MS = 5000;

const appPath = () => path.join(os.homedir(), "Applications", "Command Center.app");

/** The text of a small real file, or null: a link, a folder, a large or a missing file all read as nothing. */
function readSmall(file) {
  try {
    const st = fs.lstatSync(file);
    return st.isFile() && st.size <= 4096 ? fs.readFileSync(file, "utf8") : null;
  } catch {
    return null;
  }
}
const readObject = (file) => {
  try {
    const v = JSON.parse(readSmall(file));
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
};

/** Makes one folder, 0700. Anything already there that is not a real folder, a link included, is refused. */
function makeDir(dir) {
  try {
    fs.mkdirSync(dir, { mode: 0o700 });
  } catch (e) {
    if (e.code !== "EEXIST") throw e;
  }
  const st = fs.lstatSync(dir);
  if (!st.isDirectory()) throw new Error("not a folder");
  if ((st.mode & 0o777) !== 0o700) fs.chmodSync(dir, 0o700);
  return dir;
}
function folder() {
  fs.mkdirSync(storeDir(), { recursive: true, mode: 0o700 });
  return makeDir(path.join(storeDir(), "notify"));
}

/** Written aside, then renamed into place, 0600. A link at the target is replaced, never written through. */
function write(file, text) {
  const aside = path.join(path.dirname(file), `.${randomBytes(8).toString("hex")}.tmp`);
  fs.writeFileSync(aside, text, { mode: 0o600, flag: "wx" });
  try {
    fs.renameSync(aside, file);
  } catch (e) {
    fs.rmSync(aside, { force: true });
    throw e;
  }
}

/** Off unless notify.json holds on exactly true. */
export const isOn = () => readObject(path.join(storeDir(), "notify.json"))?.on === true;
export const localOn = () => readObject(path.join(storeDir(), "settings.json"))?.local_only === true;

/** Whether the app there can show notifications: ours, marker v 2. */
export function appReady() {
  const m = readObject(path.join(appPath(), "Contents", "Resources", "buildpartner-command-center.json"));
  return !!m && m.made_by === "buildpartner" && m.kind === "command-center-app" && m.v === 2;
}

/** Starts the app and lets go of it. No shell, no wait, and no other way to show a notification. */
function openApp() {
  const child = spawn("open", ["-g", appPath()], { stdio: "ignore", detached: true, shell: false });
  child.on("error", () => {});
  child.unref();
}

/** The two keys that carry a number: new items, and new items from a run that didn't finish. */
const COUNTED = new Set(["items", "items_part"]);
const count = (n) => Number.isInteger(n) && n >= 1 && n <= 999;

/** Queues one request when the switch is on and the app can show it. Otherwise nothing, and the app is not started. */
export function post(key, n) {
  try {
    const line = COUNTED.has(key) ? (count(n) ? `${key} ${n}` : null) : KEYS.has(key) ? key : null;
    if (!line || !isOn() || !appReady()) return;
    const queue = makeDir(path.join(folder(), "queue"));
    write(path.join(queue, `${Date.now()}-${randomBytes(6).toString("hex")}`), `${line}\n`);
    openApp();
  } catch {
    // nothing is shown
  }
}

/** Removes marks and notes older than 30 days, at most 200 a pass. */
function prune(dir) {
  try {
    let gone = 0;
    const before = Date.now() - MARK_KEPT_MS;
    for (const name of fs.readdirSync(dir)) {
      if (gone >= PRUNE_MAX) break;
      if (!MARK_RE.test(name)) continue;
      const file = path.join(dir, name);
      if (fs.lstatSync(file).mtimeMs >= before) continue;
      fs.rmSync(file, { force: true });
      gone++;
    }
  } catch {
    // another pass gets them
  }
}

/** Makes a mark with exclusive create. True only for the one caller that made it. */
function claim(name) {
  try {
    const dir = folder();
    fs.writeFileSync(path.join(dir, name), "", { mode: 0o600, flag: "wx" });
    prune(dir);
    return true;
  } catch {
    return false;
  }
}

const isId = (id) => typeof id === "string" && ID_RE.test(id);

/**
 * Issue 1942: what a session that was open before the routine's marker is notified as. It may be the routine after /clear or just another chat, so
 * it ends under this id. "Started" and "can't tell" are said once for both.
 */
export const guessOf = (as) => `${as}-guess`;
const routineOf = (id) => id.replace(/-guess$/, "");

/** One start per run: whoever makes the mark posts. */
export function start(id, key) {
  if (!isId(id) || (key !== "routine" && key !== "run")) return;
  if (claim(`${routineOf(id)}.start`)) post(key);
}

/** One end per run. A null key marks the run as ended and posts nothing. */
export function end(id, key, n) {
  if (!isId(id) || !(key === null || key === "failed" || (COUNTED.has(key) && count(n)))) return;
  if (claim(`${id}.end`) && key !== null) post(key, n);
}

/** We can't tell how a run ended. Not an ending: said once at most, never after one, and an ending may still follow. */
export function unsure(id) {
  if (isId(id) && !ended(id) && claim(`${routineOf(id)}.unsure`)) post("unknown");
}

export const ended = (id) => isId(id) && fs.existsSync(path.join(storeDir(), "notify", `${id}.end`));

/* The runner's note of the Run now in hand: notify/current { id, pid, at, session?, quick? }. The session is a hash, and there once Claude has said which one it is. */
const currentFile = () => path.join(storeDir(), "notify", "current");
const alive = (pid) => {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
};
function readCurrent() {
  const v = readObject(currentFile());
  return v && isId(v.id) ? v : null;
}

const tag = (session) => createHash("sha256").update(session).digest("hex").slice(0, 32);
/** Which session it is, is there once Claude has said so. `quick` marks a quick check (issue 1903). */
export function setCurrent(id, pid, session, quick = false) {
  try {
    folder();
    write(currentFile(), JSON.stringify({ id, pid, at: new Date().toISOString(), ...(session ? { session: tag(session) } : {}), ...(quick ? { quick: true } : {}) }));
  } catch {
    // the run goes on
  }
}
export function clearCurrent(id) {
  try {
    if (readCurrent()?.id === id) fs.rmSync(currentFile(), { force: true });
  } catch {
    // the next sweep removes it
  }
}
/** The Run now in hand: its note is under 25 minutes old and its runner is alive. Or the quick check in hand, however long the Mac slept. */
export function current(now) {
  try {
    const v = readCurrent();
    return v && alive(v.pid) && (v.quick === true || now - fs.lstatSync(currentFile()).mtimeMs < CURRENT_MS) ? v : null;
  } catch {
    return null;
  }
}
/** Whether this session is the Run now in hand. While the runner hasn't said which session that is, no session is. */
export const isCurrent = (run, session) => typeof session === "string" && session !== "" && run.session === tag(session);
/** A runner that died without a word. Its Claude may still be going, so this never says the run failed. An old note goes without a word. */
export function sweepLost(now = Date.now()) {
  try {
    const v = readCurrent();
    if (!v || alive(v.pid)) return;
    // Nobody started a quick check, so one that was lost says nothing.
    if (v.quick !== true && now - fs.lstatSync(currentFile()).mtimeMs < LOST_MS) unsure(v.id);
    // The guard's marker that its Run now left stays for hours: no daily run began with it.
    const m = readMarker();
    if (m && v.session === tag(m.session_id)) end(m.as, null);
    clearCurrent(v.id);
  } catch {
    // the next sweep tries again
  }
}

/** The guard's run marker with the id its routine is notified as, or null. */
function readMarker() {
  const m = readObject(path.join(storeDir(), "..", "cos-run.json"));
  if (!m || m.run !== "chief_of_staff" || typeof m.started_at !== "string" || typeof m.session_id !== "string") return null;
  return { ...m, as: tag(`${m.session_id}\n${m.started_at}`) };
}

/** Whether the guard's run marker is this session's own. */
export const ownsMarker = (session) => typeof session === "string" && readMarker()?.session_id === session;

/**
 * The id of the routine a store run belongs to, from the guard's run marker, which is only read, or null. `session` is the Claude session the
 * tools server was started for. The marker's own session joins its routine at any time until it has ended. Any other one, which may be the same
 * Claude after /clear, gets it only as the first to ask within 15 minutes. A Run now makes that marker too, and that one is no routine's. While the
 * session of the Run now in hand isn't known, a marker made since it began may be its own, and any session but the marker's may be the Run now.
 */
export function takeRoutineMarker(now, session) {
  const m = readMarker();
  if (!m) return null;
  const { as } = m;
  const age = now - Date.parse(m.started_at);
  if (!(age >= -MARKER_MS)) return null;
  const run = readCurrent();
  if (ended(as) || run?.session === tag(m.session_id)) return null;
  const unknown = !!run && !run.session && current(now) !== null;
  if (unknown && !(Date.parse(m.started_at) < Date.parse(run.at))) return null;
  if (session === m.session_id) {
    claim(`${as}.taken`);
    return as;
  }
  return !unknown && age <= MARKER_MS && claim(`${as}.taken`) ? as : null;
}

/* What a store run is notified as: notify/<run id>.note { as, owner: "routine" | "runner", prior: [run ids], missed?: a save was answered with an error,
   before?: what it had saved before it joined the routine, maybe?: a session that closed earlier may have been this routine }. */
export function readNote(runId) {
  if (!isId(runId)) return null;
  const v = readObject(path.join(storeDir(), "notify", `${runId}.note`));
  return v && isId(v.as) && Array.isArray(v.prior) ? v : null;
}
/** Every note that can be read: [{ runId, note, at }]. */
function notes() {
  const dir = path.join(storeDir(), "notify");
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((name) => name.endsWith(".note"));
  } catch {
    // no folder yet
  }
  return names.flatMap((name) => {
    try {
      const runId = name.slice(0, -".note".length);
      const note = readNote(runId);
      return note ? [{ runId, note, at: fs.lstatSync(path.join(dir, name)).mtimeMs }] : [];
    } catch {
      return [];
    }
  });
}
/** The store runs that are notified as this one. */
export const runsOf = (as) => notes().filter((x) => x.note.as === as).map((x) => x.runId);
/** The routines under 2 hours old that have no ending. Read from the notes, since a run that saved nothing leaves the run list. */
export const openRoutines = (now) => notes().filter((x) => x.note.owner === "routine" && now - x.at < LOST_MS && !ended(x.note.as));
/**
 * The marker's own session came. A guess (guessOf) that is still open is another chat, and it is forgotten. One that closed may have been this
 * routine before its tools restarted: true then. `isOpen` says it of a store run.
 */
export function settleGuess(as, isOpen) {
  const guess = guessOf(as);
  const all = notes().filter((x) => x.note.as === guess);
  if (all.length === 0) return false;
  // It saved a brief, so it ended well, and nothing after that may say that we can't tell.
  if (ended(guess)) {
    claim(`${as}.unsure`);
    return false;
  }
  end(guess, null);
  const chat = new Set(all.filter((x) => isOpen(x.runId)).flatMap((x) => [x.runId, ...x.note.prior]));
  for (const id of chat) {
    try {
      fs.rmSync(path.join(storeDir(), "notify", `${id}.note`), { force: true });
    } catch {
      return true;
    }
  }
  return all.some((x) => !chat.has(x.runId));
}
export function writeNote(runId, note) {
  try {
    if (isId(runId)) write(path.join(folder(), `${runId}.note`), JSON.stringify(note));
  } catch {
    // this run is then not notified about again
  }
}

/* The window's switch (server.mjs, /api/cos/notify). */
let lastTest = 0;

/** Sends the test, at most once every 5 seconds. */
export function test() {
  if (!isOn() || !appReady() || Date.now() - lastTest < TEST_GAP_MS) return;
  lastTest = Date.now();
  post("test");
}

export function windowState(lastRunAt) {
  let opens = null;
  try {
    const st = fs.lstatSync(path.join(storeDir(), "app-ok"));
    if (st.isFile()) opens = new Date(st.mtimeMs + OPENS_MS).toISOString();
  } catch {
    // no mark
  }
  return { on: isOn(), app: appReady(), opens_until: opens, last_run_at: lastRunAt };
}

/** Makes the app and marks it in a process of its own, so the window and a run's tools are answered meanwhile. Resolves whether both worked. */
function makeInChild() {
  const at = (file) => JSON.stringify(new URL(file, import.meta.url).href);
  const code = `const { makeApp } = await import(${at("../scripts/cos-app-make.mjs")});
const { markOk } = await import(${at("../scripts/cos-app-mark.mjs")});
process.exitCode = /^(MADE|REFRESHED) /.test(makeApp()) && markOk() === "MARKED" ? 0 : 1;`;
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", code], { stdio: "ignore", shell: false, timeout: MAKE_MS, killSignal: "SIGKILL" });
    child.on("error", () => resolve(false));
    child.on("close", (status) => resolve(status === 0));
  });
}

let wanted = null;
let turningOn = null;
const save = (on) => {
  folder();
  write(path.join(storeDir(), "notify.json"), JSON.stringify({ on }));
};
async function turnOn() {
  if (!(await makeInChild())) return false;
  // Turned off again while the app was being made: the last press counts.
  if (!wanted) return true;
  save(true);
  lastTest = 0;
  test();
  return true;
}

/**
 * Turns the switch on or off. On makes or refreshes the app with the same steps as /buildpartner:cos-app, marks it, then sends the test.
 * False when the app could not be made or the setting not saved; the switch is then left as it was.
 */
export async function setOn(on) {
  try {
    wanted = on;
    if (on) return await (turningOn ??= turnOn().finally(() => { turningOn = null; }));
    save(false);
    return true;
  } catch {
    return false;
  }
}
