// The local Chief of Staff store: the member's list as files in a folder on this Mac. Plain ESM, Node built-ins only, no network.
//
// Folder: <home>/.buildpartner/cos, resolved at call time (so a test can point HOME elsewhere). The folder is 0700 and its files 0600
// (no chmod on Windows); a looser mode is tightened on every write.
//   items.json        { schema: 1, items: [...] }
//   snapshots/        the 5 newest copies of items.json, one per write: items-<ms>.json
//   events.jsonl      one line per write: { at, action, id }
//   rules.json        { schema: 1, rules: [...] }   (hide, VIP and prefer rules, spec 2429)
//   team.json         { schema: 1, people: [...] }  (the roster a hand off picks from)
//   snapshots/        also rules-<ms>.json and team-<ms>.json, 5 kept of each file
//   runs.json         { schema: 1, runs: [...] }    (S2a: the routine's runs, the newest 30; a running run over 2 hours old reads as ended)
//   brief.json        { schema: 1, briefs: [...] }  (S2a: the daily brief, the newest 7 days)
//   runs.json.bad-<UTC stamp>, brief.json.bad-<UTC stamp>   (issue 1753: an original whose file or entries could not be used, the newest 3 of each)
//   goals.json        { schema: 1, goals: [...] }   (S2a: at most 20; percent is computed on read and never stored)
//   settings.json     read by the server, never written here
//   .lock             held while a write runs, always with its owner's token in it; broken once 30 s stale
//   .lock-guard       held for the few file calls that remove .lock, so nobody can swap it in between (issues 1716, 1719)
//
// readItems() answers { schema: 1, items } (a missing file is an empty list), the same plus recovered: true when it had to fall back to
// a snapshot, or { code: "store_corrupt" } / { code: "schema_newer" } with no items list: a window must show an error then, never an empty list.
// writeItems(items, event) is async: lock, snapshot the current file, write a temp file in the same folder, fsync it, rename it over
// items.json, fsync the folder, append the event line, unlock. A crash at any point leaves items.json old or new, never partial.
// A save of several files writes every new file first and renames them together at the end (issue 1838). A write or a copy that did not reach the
// disk whole (a full disk) fails the save: every file stays as it was and what the save made is removed. A log line that can't be written doesn't.

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const SCHEMA = 1;
const SNAPSHOTS_KEPT = 5;
const LOCK_STALE_MS = 30_000;
const LOCK_WAIT_MS = 5_000;
const ACTIONS = ["saved", "made", "done", "reminded", "dropped", "chosen", "confirmed", "started", "woke", "reopened", "handed_off", "handoff_undone", "hidden", "shown", "changed"];
// One entry per file: its name, the array key inside it, its snapshot prefix, and the event names a write to it may log.
const KINDS = {
  items: { file: "items.json", key: "items", prefix: "items", actions: ACTIONS },
  rules: { file: "rules.json", key: "rules", prefix: "rules", actions: ["rule_made", "rule_undone", "rule_removed"] },
  team: { file: "team.json", key: "people", prefix: "team", actions: ["team_added", "team_changed", "team_removed"] },
  runs: { file: "runs.json", key: "runs", prefix: "runs", actions: ["run_started", "run_updated", "run_finished"] },
  brief: { file: "brief.json", key: "briefs", prefix: "brief", actions: ["brief_saved"] },
  goals: { file: "goals.json", key: "goals", prefix: "goals", actions: ["goal_saved", "goal_removed"] },
};
const RUNS_KEPT = 30;
const BRIEFS_KEPT = 7;
const GOALS_MAX = 20;
const BRIEF_MAX = 1200;
const STALE_RUN_MS = 2 * 3_600_000;
const RUN_STATUSES = ["running", "done", "failed", "ended"];
const HISTORY = ["runs", "brief"];
const TMP_RE = new RegExp(`^\\.(?:${Object.keys(KINDS).join("|")})-\\d+-\\d+\\.tmp$`);
const ASIDE_KEPT = 3;
const LOST_SAID_MS = 7 * 86_400_000;
const isWin = process.platform === "win32";

export function storeDir() {
  return path.join(os.homedir(), ".buildpartner", "cos");
}

const modeOf = (p) => fs.statSync(p).mode & 0o777;

/** Makes the folder (0700) and tightens one that is looser. Returns its path. */
function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!isWin && modeOf(dir) !== 0o700) fs.chmodSync(dir, 0o700);
  return dir;
}

function tighten(file) {
  if (!isWin && modeOf(file) !== 0o600) fs.chmodSync(file, 0o600);
}

/** Removes a file this writer made. It never throws, so the error that led here is the one the caller gets. */
function drop(file) {
  try {
    fs.rmSync(file, { force: true });
  } catch {
    // left behind: a cut-off copy does not parse, so no read takes it as good
  }
}

function notWhole() {
  const e = new Error("store_not_written");
  e.code = "store_not_written";
  return e;
}

/** Writes all of text to a file just opened empty, or throws. writeSync may write only part and say so in its count, and the size on disk has the last word. */
function writeWhole(fd, text) {
  const buf = Buffer.from(text);
  let done = fs.writeSync(fd, text);
  while (done < buf.length) {
    const n = fs.writeSync(fd, buf, done, buf.length - done);
    if (!(n > 0)) throw notWhole();
    done += n;
  }
  if (fs.fstatSync(fd).size !== buf.length) throw notWhole();
}

/** Copies a store file to a new name (0600), whole or not at all: a failed or short copy is removed and throws. An existing name throws EEXIST and is left alone. */
function copyWhole(from, to) {
  try {
    fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
    tighten(to);
    if (fs.statSync(to).size !== fs.statSync(from).size) throw notWhole();
  } catch (e) {
    if (!e || e.code !== "EEXIST") drop(to);
    throw e;
  }
}

const isPlain = (v) => !!v && typeof v === "object" && !Array.isArray(v);

/** The array in a schema 1 store file exactly as it is written, "newer" for a later schema, or null for anything that is not a store file. */
function rawList(text, key) {
  let v;
  try {
    v = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isPlain(v) || typeof v.schema !== "number") return null;
  if (v.schema > SCHEMA) return "newer";
  return v.schema === SCHEMA && Array.isArray(v[key]) ? v[key] : null;
}

/** A parsed store file in schema 1 form, "newer" for a later schema, or null for anything that is not a store file. */
function parseStore(text, key = "items") {
  const raw = rawList(text, key);
  return Array.isArray(raw) ? { schema: SCHEMA, [key]: raw.filter(isPlain) } : raw;
}

const snapshotMs = (name, prefix = "items") => {
  const m = new RegExp(`^${prefix}-(\\d+)\\.json$`).exec(name);
  return m ? Number(m[1]) : null;
};

/** A kind's snapshot names, newest first. Anything there that is not a file is skipped. Throws when the folder can't be listed. */
function listSnapshots(dir, prefix) {
  const names = fs.readdirSync(path.join(dir, "snapshots"), { withFileTypes: true }).filter((d) => d.isFile()).map((d) => d.name);
  return names.filter((n) => snapshotMs(n, prefix) !== null).sort((a, b) => snapshotMs(b, prefix) - snapshotMs(a, prefix));
}

/** The same, with a folder that can't be listed read as an empty one. */
function snapshotNames(dir, prefix = "items") {
  try {
    return listSnapshots(dir, prefix);
  } catch {
    return [];
  }
}

export function readItems() {
  const dir = storeDir();
  let text = null;
  try {
    text = fs.readFileSync(path.join(dir, "items.json"), "utf8");
  } catch (e) {
    if (e && e.code === "ENOENT") return { schema: SCHEMA, items: [] };
  }
  const parsed = text === null ? null : parseStore(text);
  if (parsed === "newer") return { code: "schema_newer" };
  if (parsed) return parsed;
  for (const name of snapshotNames(dir)) {
    let snap = null;
    try {
      snap = parseStore(fs.readFileSync(path.join(dir, "snapshots", name), "utf8"));
    } catch {
      snap = null;
    }
    if (snap && snap !== "newer") return { ...snap, recovered: true };
  }
  return { code: "store_corrupt" };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function storeLocked() {
  const e = new Error("store_locked");
  e.code = "store_locked";
  return e;
}

/** Gives a file a second name that must not exist yet (EEXIST), in one step and whole. A disk that refuses the link, with whatever code it uses for that, gets a copy instead. */
function place(from, to) {
  try {
    fs.linkSync(from, to);
  } catch (e) {
    if (e && e.code === "EEXIST") throw e;
    fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
  }
}

/** What a lock file is right now: when it was made and what it holds, which a rename keeps on every disk (a file number not). Null when it is gone or can't be read. */
function look(file) {
  try {
    const { mtimeMs } = fs.statSync(file);
    return { mtimeMs, text: fs.readFileSync(file, "utf8") };
  } catch {
    return null;
  }
}

const isStale = (seen) => seen !== null && Date.now() - seen.mtimeMs > LOCK_STALE_MS;
/** Whether seen is the stale lock file looked at before. */
const sameStale = (old) => (seen) => isStale(seen) && seen.mtimeMs === old.mtimeMs && seen.text === old.text;

/** Removes a lock file only when wanted() says yes to the very file that is removed: it is moved aside in one step, looked at, and put back when it is another one. */
function takeAway(file, wanted) {
  const side = `${file}-break-${process.pid}-${Date.now()}-${crypto.randomBytes(8).toString("hex")}`;
  try {
    fs.renameSync(file, side);
  } catch (e) {
    // Gone, or a disk that refuses to move it: then the look and the removal are two steps.
    if (e && e.code !== "ENOENT" && wanted(look(file))) drop(file);
    return;
  }
  try {
    if (!wanted(look(side))) place(side, file);
  } catch {
    // another lock is there by now
  }
  drop(side);
}

/**
 * Runs fn, which removes .lock, while no other writer can do the same. Between a look at .lock and its removal the file then can't be another
 * writer's, unless this process stood still for 30 s in there (a sleeping Mac), and takeAway() checks again. A guard whose owner was killed is
 * removed after 30 s. False when another writer holds it.
 */
function guarded(dir, fn) {
  const guard = path.join(dir, ".lock-guard");
  const old = look(guard);
  if (isStale(old)) takeAway(guard, sameStale(old));
  let fd;
  try {
    fd = fs.openSync(guard, "wx", 0o600);
  } catch {
    return false;
  }
  try {
    fn();
  } finally {
    fs.closeSync(fd);
    drop(guard);
  }
  return true;
}

/** Takes the lock, or waits up to 5 s for it and then throws store_locked. The lock appears with this writer's own token already in it (issue 1717). One older than 30 s is broken. Returns { lock, token }. */
async function acquire(dir) {
  const lock = path.join(dir, ".lock");
  const token = `${process.pid}-${Date.now()}-${crypto.randomBytes(8).toString("hex")}`;
  const ready = path.join(dir, `.lock-new-${token}`);
  const end = Date.now() + LOCK_WAIT_MS;
  try {
    const fd = fs.openSync(ready, "wx", 0o600);
    try {
      writeWhole(fd, token);
    } finally {
      fs.closeSync(fd);
    }
    for (;;) {
      try {
        place(ready, lock);
        return { lock, token };
      } catch (e) {
        if (!e || e.code !== "EEXIST") throw e;
      }
      const old = look(lock);
      let broke = false;
      if (isStale(old)) {
        const same = sameStale(old);
        guarded(dir, () => {
          if (!same(look(lock))) return;
          takeAway(lock, same);
          broke = !fs.existsSync(lock);
        });
      }
      if (broke) continue;
      if (Date.now() >= end) throw storeLocked();
      await sleep(50);
      // The lock's age is this file's: it counts from the moment the lock is taken, not from the start of the wait.
      const now = new Date();
      fs.utimesSync(ready, now, now);
    }
  } finally {
    drop(ready);
  }
}

const holds = (held) => look(held.lock)?.text === held.token;

/** Removes .lock only while it still holds this writer's token. A guard that stays taken (its owner was killed) is not waited for longer than half a second. */
async function release(held) {
  const mine = (seen) => seen !== null && seen.text === held.token;
  const remove = () => {
    if (holds(held)) takeAway(held.lock, mine);
  };
  const dir = path.dirname(held.lock);
  for (let tries = 0; tries < 50; tries++) {
    if (guarded(dir, remove)) return;
    await sleep(10);
  }
  remove();
}

function fsyncPath(p) {
  let fd;
  try {
    fd = fs.openSync(p, "r");
    fs.fsyncSync(fd);
  } catch {
    /* a folder cannot be opened or synced on every platform; the file fsync before the rename is the one that matters */
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        /* closed */
      }
    }
  }
}

/** Copies the current file to a new snapshot and returns its path, or null when there is no file yet. The older ones stay until the save is done. */
function snapshot(dir, kind) {
  const { file, prefix } = KINDS[kind];
  const current = path.join(dir, file);
  if (!fs.existsSync(current)) return null;
  const snaps = path.join(dir, "snapshots");
  fs.mkdirSync(snaps, { recursive: true, mode: 0o700 });
  if (!isWin && modeOf(snaps) !== 0o700) fs.chmodSync(snaps, 0o700);
  const existing = snapshotNames(dir, prefix);
  // Names are <prefix>-<ms>.json and must stay unique and ordered even when two writes land in the same millisecond.
  const newest = existing.length ? snapshotMs(existing[0], prefix) : 0;
  const ms = Math.max(Date.now(), newest + 1);
  const target = path.join(snaps, `${prefix}-${ms}.json`);
  copyWhole(current, target);
  return target;
}

/** Keeps the 5 newest snapshots of a kind. It runs after the rename, so a save that failed never pushes out a good one. */
function pruneSnapshots(dir, kind) {
  for (const name of snapshotNames(dir, KINDS[kind].prefix).slice(SNAPSHOTS_KEPT)) drop(path.join(dir, "snapshots", name));
}

const isIso = (v) => typeof v === "string" && v.length > 0 && Number.isFinite(Date.parse(v));
const isCount = (v) => Number.isInteger(v) && v >= 0;
const sameKeys = (o, keys) => Object.keys(o).length === keys.length && keys.every((k) => Object.prototype.hasOwnProperty.call(o, k));
const RUN_KEYS = ["id", "started_at", "finished_at", "status", "saved", "brief", "summary"];
const SAVED_KEYS = ["inserted", "updated", "unchanged", "rejected"];
const BRIEF_KEYS = ["day", "saved_at", "body"];
const SOURCE_KEYS = ["email", "calendar", "slack", "teams_chat", "teams_meeting", "meetings", "notion", "google_docs", "claude_history", "goals"];
const SOURCE_STATUSES = ["read", "partial", "not_connected", "blocked", "failed", "too_large"];
/** A run's sources: a non-empty plain object of the fixed source keys and statuses (what the hosted parser keeps). */
const validSources = (v) => !!v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length > 0 && Object.entries(v).every(([k, x]) => SOURCE_KEYS.includes(k) && SOURCE_STATUSES.includes(x));
/** An object whose keys are all of the required ones and any of the optional ones. */
const onlyKeys = (o, required, optional) => required.every((k) => Object.prototype.hasOwnProperty.call(o, k)) && Object.keys(o).every((k) => required.includes(k) || optional.includes(k));
const GOAL_DEADLINE_DAYS = 730;
const GOAL_POINTS_KEPT = 50;
/** A goal deadline: a real YYYY-MM-DD day, at most 2 years ahead (a past day is kept). */
function validDeadline(d) {
  if (typeof d !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(d)) return false;
  const t = Date.parse(`${d}T00:00:00.000Z`);
  if (!Number.isFinite(t) || new Date(t).toISOString().slice(0, 10) !== d) return false;
  return t <= Date.now() + GOAL_DEADLINE_DAYS * 86_400_000;
}
const validPoints = (v) => Array.isArray(v) && v.length <= GOAL_POINTS_KEPT && v.every((p) => p && typeof p === "object" && !Array.isArray(p) && sameKeys(p, ["at", "value"]) && isIso(p.at) && typeof p.value === "number" && Number.isFinite(p.value));
const bad = (kind, why) => new TypeError(`a ${kind} entry is not valid: ${why}`);

/** The shape checks for the new kinds. A bad entry is a TypeError and nothing is written (the caller checks every list before it commits any). */
function validate(kind, list) {
  if (kind === "runs") {
    for (const r of list) {
      if (!r || typeof r !== "object" || Array.isArray(r) || !onlyKeys(r, RUN_KEYS, ["sources", "asked_at", "quick"])) throw bad(kind, "keys");
      if (typeof r.id !== "string" || r.id === "") throw bad(kind, "id");
      if (!isIso(r.started_at) || (r.finished_at !== null && !isIso(r.finished_at))) throw bad(kind, "time");
      if (!RUN_STATUSES.includes(r.status)) throw bad(kind, "status");
      const sv = r.saved;
      if (!sv || typeof sv !== "object" || !sameKeys(sv, SAVED_KEYS) || !Object.values(sv).every(isCount)) throw bad(kind, "saved counts");
      if (typeof r.brief !== "boolean") throw bad(kind, "brief flag");
      if (r.summary !== null && typeof r.summary !== "string") throw bad(kind, "summary");
      if ("sources" in r && !validSources(r.sources)) throw bad(kind, "sources");
      if ("asked_at" in r && !isIso(r.asked_at)) throw bad(kind, "time");
      if ("quick" in r && r.quick !== true) throw bad(kind, "quick flag");
    }
  } else if (kind === "brief") {
    for (const b of list) {
      if (!b || typeof b !== "object" || Array.isArray(b) || !sameKeys(b, BRIEF_KEYS)) throw bad(kind, "keys");
      if (typeof b.day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(b.day) || !Number.isFinite(Date.parse(b.day))) throw bad(kind, "day");
      if (!isIso(b.saved_at)) throw bad(kind, "saved_at");
      if (typeof b.body !== "string" || b.body === "" || [...b.body].length > BRIEF_MAX) throw bad(kind, "body");
    }
  } else if (kind === "goals") {
    if (list.length > GOALS_MAX) throw bad(kind, `more than ${GOALS_MAX}`);
    const seen = new Set();
    for (const g of list) {
      if (!g || typeof g !== "object" || Array.isArray(g) || !onlyKeys(g, ["id", "label", "unit", "value", "target"], ["deadline", "points"])) throw bad(kind, "keys");
      if (typeof g.id !== "string" || g.id === "" || seen.has(g.id)) throw bad(kind, "id");
      seen.add(g.id);
      if (typeof g.label !== "string" || g.label.length < 1 || g.label.length > 80 || /[\u0000-\u001f\u007f]/.test(g.label)) throw bad(kind, "label");
      if (typeof g.unit !== "string" || g.unit.length > 12) throw bad(kind, "unit");
      if (typeof g.value !== "number" || !Number.isFinite(g.value) || typeof g.target !== "number" || !Number.isFinite(g.target) || g.target <= 0) throw bad(kind, "value or target");
      if ("deadline" in g && !validDeadline(g.deadline)) throw bad(kind, "deadline");
      if ("points" in g && !validPoints(g.points)) throw bad(kind, "points");
    }
  }
}

/**
 * The list a kind keeps: the newest 30 runs and the newest 7 briefs. Order is the order of the written list (commit order,
 * oldest first); the cap reads the clock only to tell a stale running run (see STALE_RUN_MS) from a live one. The cap drops from the front, and never drops the entry being written
 * (its id is the write event's id) or a running run that started under STALE_RUN_MS ago, so a list of fresh running runs may pass 30.
 */
function capped(kind, list, event) {
  const n = kind === "runs" ? RUNS_KEPT : kind === "brief" ? BRIEFS_KEPT : 0;
  if (!n || list.length <= n) return list;
  const mine = event && event.id !== undefined && event.id !== null ? String(event.id) : null;
  const idKey = kind === "runs" ? "id" : "day";
  let over = list.length - n;
  const now = Date.now();
  // Issue 1699: a running run that started over STALE_RUN_MS ago reads as ended, so it can be dropped. The entry being written never is.
  const live = (x) => kind === "runs" && x.status === "running" && Number.isFinite(Date.parse(x.started_at)) && !(now - Date.parse(x.started_at) > STALE_RUN_MS);
  return list.filter((x) => {
    if (over <= 0) return true;
    if ((mine !== null && String(x[idKey]) === mine) || live(x)) return true;
    over--;
    return false;
  });
}

/** Every check a write makes before it touches a file: the array, the event name, and the shape of a new kind's entries. */
function precheck(kind, list, event) {
  if (!Array.isArray(list)) throw new TypeError(`the ${kind} write takes the ${KINDS[kind].key} array`);
  if (!event || !KINDS[kind].actions.includes(event.action)) throw new TypeError(`the ${kind} write event.action must be one of ${KINDS[kind].actions.join(", ")}`);
  validate(kind, list);
}

const pick = (o, keys) => Object.fromEntries(Object.entries(o).filter(([k]) => keys.includes(k)));

/** One history entry with its unknown fields (and a run's invalid sources) left out, or null when it is still not valid. */
function salvageEntry(kind, x) {
  if (!isPlain(x)) return null;
  const kept = pick(x, kind === "runs" ? [...RUN_KEYS, "sources", "asked_at", "quick"] : BRIEF_KEYS);
  if (kind === "runs") {
    if (isPlain(kept.saved)) kept.saved = pick(kept.saved, SAVED_KEYS);
    if ("sources" in kept && !validSources(kept.sources)) delete kept.sources;
    if ("asked_at" in kept && !isIso(kept.asked_at)) delete kept.asked_at;
    if (kept.quick !== true) delete kept.quick;
  }
  try {
    validate(kind, [kept]);
    return kept;
  } catch {
    return null;
  }
}

/**
 * Issue 1753: runs.json or brief.json for the routine's own write: { list, lost } or { code }. Usable entries are kept; a file that is not a store
 * file gives way to the newest snapshot that is one, or to an empty list. lost: a whole file or entry was dropped, so commit sets the original aside.
 * A file that cannot be read, or a newer schema, answers its code, and so does a snapshot (or its folder) reached in that search: a backup that
 * can't be read is not a missing backup. Nothing is changed on disk here.
 */
function readHistory(dir, kind) {
  const { file, key, prefix } = KINDS[kind];
  const salvage = (raw) => raw.map((x) => salvageEntry(kind, x)).filter((x) => x !== null);
  let raw;
  try {
    raw = rawList(fs.readFileSync(path.join(dir, file), "utf8"), key);
  } catch (e) {
    return e && e.code === "ENOENT" ? { list: [], lost: false } : { code: "store_corrupt" };
  }
  if (raw === "newer") return { code: "schema_newer" };
  if (raw) {
    const list = salvage(raw);
    return { list, lost: list.length < raw.length };
  }
  let names;
  try {
    names = listSnapshots(dir, prefix);
  } catch (e) {
    return e && e.code === "ENOENT" ? { list: [], lost: true } : { code: "store_corrupt" };
  }
  for (const name of names) {
    let snap;
    try {
      snap = rawList(fs.readFileSync(path.join(dir, "snapshots", name), "utf8"), key);
    } catch (e) {
      if (e && e.code === "ENOENT") continue; // pruned since the listing
      return { code: "store_corrupt" };
    }
    if (snap === "newer") return { code: "schema_newer" };
    if (snap) return { list: salvage(snap), lost: true };
  }
  return { list: [], lost: true };
}

const asideRe = (kind) => new RegExp(`^${kind}\\.json\\.bad-(\\d{8}T\\d{9}Z)(?:-(\\d+))?$`);

/** Copies the current file to a new name, <kind>.json.bad-<UTC stamp> (0600), and returns that path. An existing name is never overwritten. */
function setAside(dir, kind) {
  const current = path.join(dir, KINDS[kind].file);
  const base = `${current}.bad-${new Date().toISOString().replace(/[-:.]/g, "")}`;
  for (let n = 0; ; n++) {
    const target = n ? `${base}-${n}` : base;
    try {
      copyWhole(current, target);
    } catch (e) {
      if (e && e.code === "EEXIST") continue;
      throw e;
    }
    fsyncPath(target);
    return target;
  }
}

/** Keeps the set-aside file just made and the 2 newest others of its kind that hold something else: a save killed halfway left the same file here. A failure here never fails the write, which is already done. */
function pruneAside(dir, kind, made) {
  try {
    const re = asideRe(kind);
    const bytes = fs.readFileSync(made);
    const others = fs.readdirSync(dir).filter((n) => n !== path.basename(made)).map((n) => re.exec(n)).filter(Boolean).filter(([name]) => {
      const file = path.join(dir, name);
      if (fs.statSync(file).size !== bytes.length || !fs.readFileSync(file).equals(bytes)) return true;
      drop(file);
      return false;
    });
    others.sort((a, b) => (a[1] === b[1] ? Number(b[2] ?? 0) - Number(a[2] ?? 0) : a[1] < b[1] ? 1 : -1));
    for (const m of others.slice(ASIDE_KEPT - 1)) fs.rmSync(path.join(dir, m[0]), { force: true });
  } catch {
    // the next set-aside prunes again
  }
}

/** Removes what a killed save left: its temp files (the lock is held, so no other save is under way) and lock files more than 30 s old. */
function sweep(dir) {
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    const file = path.join(dir, name);
    if (TMP_RE.test(name)) drop(file);
    else if (/^\.lock-(new|break|guard-break)-/.test(name) && isStale(look(file))) drop(file);
  }
}

/** Makes one file ready to swap in, and touches nothing the member has: the copy of the current file, then the new one, written and synced. made collects each file as it appears. */
function prepare(dir, { kind, list, event, more = [], before, lost }, made) {
  for (const e of [event, ...more]) precheck(kind, list, e);
  const { file, key } = KINDS[kind];
  const w = { kind, list, event, more, before, text: JSON.stringify({ schema: SCHEMA, [key]: capped(kind, list, event) }), target: path.join(dir, file), tmp: path.join(dir, `.${kind}-${process.pid}-${Date.now()}.tmp`), snap: null, aside: null };
  if (!lost) {
    w.snap = snapshot(dir, kind);
    if (w.snap) made.push(w.snap);
  }
  made.push(w.tmp);
  const fd = fs.openSync(w.tmp, "w", 0o600);
  try {
    writeWhole(fd, w.text);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  if (lost) {
    w.aside = setAside(dir, kind);
    made.push(w.aside);
  }
  return w;
}

/** Issue 1836: the cards put off with Later that this save stores as back, without the one the member acted on. */
function cameBack({ kind, list, before, event, more }) {
  if (kind !== "items" || !before) return [];
  const asleep = new Set(before.filter((x) => x?.state === "snoozed").map((x) => x.id));
  return list.filter((x) => x.state === "open" && asleep.has(x.id) && ![event, ...more].some((e) => e.id === x.id)).map((x) => x.id);
}

/**
 * One save of one or more files, the lock already held: all of them or none. Every new file is made first, then they are renamed into place one after
 * the other, then the folder is synced and the event lines are added.
 * lost (history only): the original is set aside in place of the snapshot. That copy is made before the rename swaps the new file in, so
 * <kind>.json always exists.
 * A failure before the last rename puts back what was swapped and removes every file made here, so the kept copies are the ones from before the save.
 * When the disk refuses to put a file back, the copy of the old one is kept.
 * A process killed between two renames still leaves the first file new and the second old: there is no rename of several files at once.
 */
function commit(dir, held, writes) {
  // Only a writer that still holds the lock may sweep: another writer's temp file is there while it saves.
  if (!holds(held)) throw storeLocked();
  sweep(dir);
  const made = [];
  const swapped = [];
  try {
    const ready = [];
    for (const w of writes) ready.push(prepare(dir, w, made));
    // A writer that took more than 30 s may have lost its lock to another one, whose save is newer (issue 1841).
    if (!holds(held)) throw storeLocked();
    for (const w of ready) {
      fs.renameSync(w.tmp, w.target);
      swapped.push(w);
    }
  } catch (e) {
    const kept = [];
    for (const w of swapped) {
      const copy = w.snap ?? w.aside;
      try {
        // Another writer's save is there by now (this one lost its lock): it is newer, so it stays.
        if (fs.readFileSync(w.target, "utf8") !== w.text) continue;
        if (copy) fs.renameSync(copy, w.target);
        else drop(w.target);
      } catch {
        // the disk refuses even this: the new file stays, and it is whole, and so does the copy of what it replaced
        kept.push(copy);
      }
    }
    for (const file of made) if (!kept.includes(file)) drop(file);
    throw e;
  }
  for (const w of swapped) {
    try {
      tighten(w.target);
    } catch {
      // the save is on disk, and the file was made with 0600
    }
  }
  fsyncPath(dir);
  for (const w of swapped) {
    if (w.snap) pruneSnapshots(dir, w.kind);
    if (w.aside) pruneAside(dir, w.kind, w.aside);
  }
  const line = (action, id) => JSON.stringify({ at: new Date().toISOString(), action, id }) + "\n";
  const lines = swapped.map((w) => [
    w.aside ? line("history_set_aside", w.kind) : "",
    ...cameBack(w).map((id) => line("woke", id)),
    ...[w.event, ...w.more].map((e) => line(e.action, e.id === undefined ? null : String(e.id))),
  ].join(""));
  try {
    const events = path.join(dir, "events.jsonl");
    fs.appendFileSync(events, lines.join(""), { mode: 0o600 });
    tighten(events);
  } catch {
    // the save is done and on disk: a missing log line is not a reason to call it failed
  }
}

async function writeKind(kind, list, event) {
  precheck(kind, list, event);
  const dir = ensureDir(storeDir());
  const held = await acquire(dir);
  try {
    commit(dir, held, [{ kind, list, event, lost: false }]);
  } finally {
    await release(held);
  }
}

export const writeItems = (items, event) => writeKind("items", items, event);
export const writeRules = (rules, event) => writeKind("rules", rules, event);
export const writeTeam = (people, event) => writeKind("team", people, event);

/** The file as it is on disk, for a write: { list } (a missing file is empty), or { code } for corrupt text, a wrong shape or a newer schema. No snapshot fallback: a write never builds on a guess. */
function readStrict(dir, kind) {
  const { file, key } = KINDS[kind];
  let text;
  try {
    text = fs.readFileSync(path.join(dir, file), "utf8");
  } catch (e) {
    if (e && e.code === "ENOENT") return { list: [] };
    return { code: "store_corrupt" };
  }
  const parsed = parseStore(text, key);
  if (parsed === "newer") return { code: "schema_newer" };
  return parsed ? { list: parsed[key] } : { code: "store_corrupt" };
}

function readOne(kind) {
  const r = readStrict(storeDir(), kind);
  return r.code ? { code: r.code } : { schema: SCHEMA, [KINDS[kind].key]: r.list };
}

export const readRules = () => readOne("rules");
export const readTeam = () => readOne("team");
export const readBriefs = () => readOne("brief");

/**
 * Issue 1833: whether some of the history (the runs, the briefs) was lost, for the History page. { at: null, kept: false } while a file is damaged, then,
 * for 7 days after a save set it aside, { at, kept: true }. Null otherwise.
 */
export function historyLost(now = Date.now()) {
  if (HISTORY.some((kind) => readOne(kind).code === "store_corrupt")) return { at: null, kept: false };
  let names = [];
  try {
    names = fs.readdirSync(storeDir());
  } catch {
    // no folder, so nothing was lost
  }
  const times = names.flatMap((n) => HISTORY.map((kind) => asideRe(kind).exec(n)?.[1])).filter(Boolean)
    .map((s) => Date.parse(s.replace(/^(\d{4})(\d\d)(\d\dT\d\d)(\d\d)(\d\d)(\d{3}Z)$/, "$1-$2-$3:$4:$5.$6")));
  const last = Math.max(0, ...times);
  return now - last <= LOST_SAID_MS ? { at: new Date(last).toISOString(), kept: true } : null;
}

/** The runs as stored, except that a running run more than 2 hours old is shown as ended (finished_at stays null). Nothing is written. */
export function readRuns() {
  let r = readOne("runs");
  if (r.code === "store_corrupt") {
    // Like items: a corrupt runs.json reads the newest good snapshot. A write never builds on it (readStrict).
    const dir = storeDir();
    for (const name of snapshotNames(dir, "runs")) {
      let snap = null;
      try {
        snap = parseStore(fs.readFileSync(path.join(dir, "snapshots", name), "utf8"), "runs");
      } catch {
        snap = null;
      }
      if (snap && snap !== "newer") {
        r = { schema: SCHEMA, runs: snap.runs, recovered: true };
        break;
      }
    }
  }
  if (r.code) return r;
  const now = Date.now();
  return { ...r, runs: r.runs.map((x) => (x.status === "running" && now - Date.parse(x.started_at) > STALE_RUN_MS ? { ...x, status: "ended" } : x)) };
}

/** The goals with percent = round(value / target * 100), computed here and never stored. */
export function readGoals() {
  const r = readOne("goals");
  if (r.code) return r;
  return { ...r, goals: r.goals.map((g) => ({ ...g, percent: Math.round((g.value / g.target) * 100) })) };
}

/**
 * One locked read-modify-write over the named files (a subset of items, rules, team, runs, brief, goals). The lock is taken first and every read happens
 * inside it, so two writers can never both start from the same old list. fn({ items, rules, team, runs, briefs, goals }) answers { result, items?, itemsEvent?,
 * rules?, rulesEvent?, people?, teamEvent?, goals?, goalsEvent?, runs?, runsEvent?, briefs?, briefsEvent? }: each list it returns is written with its event line
 * (rules, team, goals, items, runs, then brief). itemsEvents and teamEvents (directive 2671) are lists for a write that changes several entries: every
 * line of them is logged, in that one write. Every returned list and event is checked before the first file is written. A file that cannot be read answers
 * { code, file } and fn never runs and nothing is written (file is the damaged one's name, only with store_corrupt). Returns that or { result }.
 * recoverHistory (the routine's socket only): runs and brief are read by readHistory, and one that lost something is set aside when it is written.
 */
export async function update(kinds, fn, { recoverHistory = false } = {}) {
  const dir = ensureDir(storeDir());
  const held = await acquire(dir);
  try {
    const have = {};
    const lost = {};
    for (const kind of kinds) {
      const r = recoverHistory && HISTORY.includes(kind) ? readHistory(dir, kind) : readStrict(dir, kind);
      if (r.code) return r.code === "store_corrupt" ? { code: r.code, file: KINDS[kind].file } : { code: r.code };
      have[kind] = r.list;
      lost[kind] = r.lost === true;
    }
    const plan = await fn({ items: have.items ?? [], rules: have.rules ?? [], team: have.team ?? [], runs: have.runs ?? [], briefs: have.brief ?? [], goals: have.goals ?? [] });
    // The order the files are written in; each entry is [kind, the plan's list, its event].
    const writes = [["rules", plan.rules, plan.rulesEvent], ["team", plan.people, plan.teamEvents ?? plan.teamEvent], ["goals", plan.goals, plan.goalsEvent], ["items", plan.items, plan.itemsEvents ?? plan.itemsEvent], ["runs", plan.runs, plan.runsEvent], ["brief", plan.briefs, plan.briefsEvent]];
    for (const [kind, list, event] of writes) {
      if (!list) continue;
      if (!kinds.includes(kind)) throw new TypeError(`the plan writes ${kind}, which was not read`);
      for (const e of [event].flat()) precheck(kind, list, e);
    }
    const wanted = writes.filter(([, list]) => list).map(([kind, list, events]) => {
      const [event, ...more] = [events].flat();
      return { kind, list, event, more, before: have[kind], lost: lost[kind] };
    });
    if (wanted.length) commit(dir, held, wanted);
    return { result: plan.result };
  } finally {
    await release(held);
  }
}
