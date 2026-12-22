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
//   .lock             held (O_EXCL) while a write runs; broken once 30 s stale
//
// readItems() answers { schema: 1, items } (a missing file is an empty list), the same plus recovered: true when it had to fall back to
// a snapshot, or { code: "store_corrupt" } / { code: "schema_newer" } with no items list: a window must show an error then, never an empty list.
// writeItems(items, event) is async: lock, snapshot the current file, write a temp file in the same folder, fsync it, rename it over
// items.json, fsync the folder, append the event line, unlock. A crash at any point leaves items.json old or new, never partial.
// A write or a copy that did not reach the disk whole (a full disk) fails the save: the file stays as it was and what the save made is removed.

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const SCHEMA = 1;
const SNAPSHOTS_KEPT = 5;
const LOCK_STALE_MS = 30_000;
const LOCK_WAIT_MS = 5_000;
const ACTIONS = ["saved", "made", "done", "reminded", "dropped", "chosen", "confirmed", "started", "woke", "reopened", "handed_off", "handoff_undone", "hidden", "shown"];
// One entry per file: its name, the array key inside it, its snapshot prefix, and the event names a write to it may log.
const KINDS = {
  items: { file: "items.json", key: "items", prefix: "items", actions: ACTIONS },
  rules: { file: "rules.json", key: "rules", prefix: "rules", actions: ["rule_made", "rule_undone", "rule_removed"] },
  team: { file: "team.json", key: "people", prefix: "team", actions: ["team_added", "team_removed"] },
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
const ASIDE_KEPT = 3;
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

/** A kind's snapshot names, newest first. Throws when the folder can't be listed. */
function listSnapshots(dir, prefix) {
  const names = fs.readdirSync(path.join(dir, "snapshots"));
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

/** Takes the lock (O_EXCL) and writes this writer's own token in it. A token that could not be written whole gives the lock back and throws. A lock older than 30 s is broken by an atomic rename to a side file, never by deleting .lock. Waits up to 5 s for a fresh one, then throws store_locked. Returns { lock, token }. */
async function acquire(dir) {
  const lock = path.join(dir, ".lock");
  const token = `${process.pid}-${Date.now()}-${crypto.randomBytes(8).toString("hex")}`;
  const end = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      const fd = fs.openSync(lock, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
      try {
        writeWhole(fd, token);
      } catch (e) {
        // release() goes by the token, which is not whole here. The open file says whether .lock is still the one made above (the same inode).
        try {
          if (fs.statSync(lock).ino === fs.fstatSync(fd).ino) fs.rmSync(lock, { force: true });
        } catch {
          // gone, or it goes stale in 30 s like any other lock
        }
        throw e;
      } finally {
        fs.closeSync(fd);
      }
      return { lock, token };
    } catch (e) {
      if (!e || e.code !== "EEXIST") throw e;
    }
    try {
      // Read what the lock holds first, then its age: a fresh lock swapped in after the age look is caught by the content check below.
      const seen = fs.readFileSync(lock, "utf8");
      if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) {
        const side = path.join(dir, `.lock-break-${token}`);
        fs.renameSync(lock, side);
        let moved = null;
        try {
          moved = fs.readFileSync(side, "utf8");
        } finally {
          if (moved === seen) {
            fs.rmSync(side, { force: true });
          } else {
            // A fresh lock was swapped in under us: put it back (link fails with EEXIST when another lock exists), then drop the side file.
            try {
              fs.linkSync(side, lock);
            } catch {
              // a lock already exists, or the link failed: the side file is dropped either way
            }
            fs.rmSync(side, { force: true });
          }
        }
        if (moved === seen) continue;
      }
    } catch {
      // any failure while breaking is one wait round below: the deadline check and the sleep still run
    }
    if (Date.now() >= end) throw storeLocked();
    await sleep(50);
  }
}

/** Removes .lock only while it still holds this writer's token. */
function release(held) {
  try {
    if (fs.readFileSync(held.lock, "utf8") === held.token) fs.rmSync(held.lock, { force: true });
  } catch {
    // gone or unreadable: not ours to remove
  }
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
      if (!r || typeof r !== "object" || Array.isArray(r) || !sameKeys(r, "sources" in r ? [...RUN_KEYS, "sources"] : RUN_KEYS)) throw bad(kind, "keys");
      if (typeof r.id !== "string" || r.id === "") throw bad(kind, "id");
      if (!isIso(r.started_at) || (r.finished_at !== null && !isIso(r.finished_at))) throw bad(kind, "time");
      if (!RUN_STATUSES.includes(r.status)) throw bad(kind, "status");
      const sv = r.saved;
      if (!sv || typeof sv !== "object" || !sameKeys(sv, SAVED_KEYS) || !Object.values(sv).every(isCount)) throw bad(kind, "saved counts");
      if (typeof r.brief !== "boolean") throw bad(kind, "brief flag");
      if (r.summary !== null && typeof r.summary !== "string") throw bad(kind, "summary");
      if ("sources" in r && !validSources(r.sources)) throw bad(kind, "sources");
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
  const kept = pick(x, kind === "runs" ? [...RUN_KEYS, "sources"] : BRIEF_KEYS);
  if (kind === "runs") {
    if (isPlain(kept.saved)) kept.saved = pick(kept.saved, SAVED_KEYS);
    if ("sources" in kept && !validSources(kept.sources)) delete kept.sources;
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

/** Keeps the set-aside file just made and the 2 newest others of its kind. A failure here never fails the write, which is already done. */
function pruneAside(dir, kind, made) {
  try {
    const re = asideRe(kind);
    const others = fs.readdirSync(dir).filter((n) => n !== path.basename(made)).map((n) => re.exec(n)).filter(Boolean);
    others.sort((a, b) => (a[1] === b[1] ? Number(b[2] ?? 0) - Number(a[2] ?? 0) : a[1] < b[1] ? 1 : -1));
    for (const m of others.slice(ASIDE_KEPT - 1)) fs.rmSync(path.join(dir, m[0]), { force: true });
  } catch {
    // the next set-aside prunes again
  }
}

/**
 * One atomic write of one file, the lock already held: snapshot, temp file, fsync, rename, folder fsync, event line.
 * lost (history only): the original is set aside in place of the snapshot. That copy is made once the new file is safely on disk and before the
 * rename swaps it in, so <kind>.json always exists and a failure at any point leaves the original where it was.
 * A failure before the rename also removes the snapshot or set-aside copy made here, so the kept copies are the ones from before the save.
 */
function commit(dir, kind, list, event, lost = false) {
  const { file, key } = KINDS[kind];
  precheck(kind, list, event);
  list = capped(kind, list, event);
  const target = path.join(dir, file);
  const tmp = path.join(dir, `.${kind}-${process.pid}-${Date.now()}.tmp`);
  let snap = null;
  let aside = null;
  try {
    if (!lost) snap = snapshot(dir, kind);
    const fd = fs.openSync(tmp, "w", 0o600);
    try {
      writeWhole(fd, JSON.stringify({ schema: SCHEMA, [key]: list }));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (lost) aside = setAside(dir, kind);
    fs.renameSync(tmp, target);
  } catch (e) {
    for (const made of [tmp, snap, aside]) if (made) drop(made);
    throw e;
  }
  tighten(target);
  fsyncPath(dir);
  if (snap) pruneSnapshots(dir, kind);
  if (aside) pruneAside(dir, kind, aside);
  const events = path.join(dir, "events.jsonl");
  const line = (action, id) => JSON.stringify({ at: new Date().toISOString(), action, id }) + "\n";
  fs.appendFileSync(events, (aside ? line("history_set_aside", kind) : "") + line(event.action, event.id === undefined ? null : String(event.id)), { mode: 0o600 });
  tighten(events);
}

async function writeKind(kind, list, event) {
  precheck(kind, list, event);
  const dir = ensureDir(storeDir());
  const held = await acquire(dir);
  try {
    commit(dir, kind, list, event);
  } finally {
    release(held);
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
 * (rules, team, goals, items, runs, then brief). Every returned list and event is checked before the first file is written. A file that cannot be read answers
 * { code } and fn never runs and nothing is written. Returns { code } or { result }.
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
      if (r.code) return { code: r.code };
      have[kind] = r.list;
      lost[kind] = r.lost === true;
    }
    const plan = await fn({ items: have.items ?? [], rules: have.rules ?? [], team: have.team ?? [], runs: have.runs ?? [], briefs: have.brief ?? [], goals: have.goals ?? [] });
    // The order the files are written in; each entry is [kind, the plan's list, its event].
    const writes = [["rules", plan.rules, plan.rulesEvent], ["team", plan.people, plan.teamEvent], ["goals", plan.goals, plan.goalsEvent], ["items", plan.items, plan.itemsEvent], ["runs", plan.runs, plan.runsEvent], ["brief", plan.briefs, plan.briefsEvent]];
    for (const [kind, list, event] of writes) {
      if (!list) continue;
      if (!kinds.includes(kind)) throw new TypeError(`the plan writes ${kind}, which was not read`);
      precheck(kind, list, event);
    }
    for (const [kind, list, event] of writes) if (list) commit(dir, kind, list, event, lost[kind]);
    return { result: plan.result };
  } finally {
    release(held);
  }
}
