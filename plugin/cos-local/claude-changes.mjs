// Directive 2671: what cos_change changed, as it was right before, so it can be undone. One file on this Mac, never sent anywhere: this module opens no
// connection. Plain ESM, Node built-ins and the store's folder.
//
// claude-changes.json in the store folder (0600):
//   { "schema": 1, "owners": { "<owner>": [ { id, kind: "card"|"person"|"note", what, before, after, at } ] } }
// The owner is "local" in local mode, and signed in the account the server knows, as in people-notes.mjs. before is the exact earlier row, null for an
// addition; after is the row the change left. Entries are kept 30 days, at most 500 for an owner. A file that can't be read is left as it is.
// It has its own lock file and never takes the store's: it is called while the list's lock is held.

import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { storeDir } from "./store.mjs";

const NAME = "claude-changes.json";
const SCHEMA = 1;
const MAX_BYTES = 8 * 1024 * 1024;
const KEPT = 500;
const KEPT_MS = 30 * 86_400_000;
const LOCK_STALE_MS = 30_000;
const LOCK_WAIT_MS = 5_000;
const KINDS = ["card", "person", "note"];
const OWNER = /^(local|[0-9a-f]{32})$/;

const SAID = {
  bad_request: "That request could not be read, so refresh the page and try again.",
  copies_unreadable: "The file with the copies for Undo can't be read, so nothing was changed. It is claude-changes.json in the .buildpartner/cos folder.",
  not_saved: "That didn't save. Try again.",
};
const no = (code) => ({ code, error: SAID[code] });

const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const isEntry = (e) => isObj(e) && typeof e.id === "string" && KINDS.includes(e.kind) && typeof e.at === "string" && "before" in e && "after" in e;

/** The entries by owner, or null when the file is there but isn't one this module wrote. */
function readAll() {
  let fd = null;
  try {
    fd = fs.openSync(path.join(storeDir(), NAME), fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > MAX_BYTES) return null;
    const v = JSON.parse(fs.readFileSync(fd, "utf8"));
    const fine = isObj(v) && v.schema === SCHEMA && isObj(v.owners) && Object.values(v.owners).every((list) => Array.isArray(list) && list.every(isEntry));
    return fine ? v.owners : null;
  } catch (e) {
    return e && e.code === "ENOENT" ? {} : null;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

/** Whole or not at all: a new file next to the old one, on the disk, then renamed over it. */
function writeAll(owners) {
  const file = path.join(storeDir(), NAME);
  const temp = `${file}.${randomBytes(8).toString("hex")}.tmp`;
  let fd = null;
  try {
    fd = fs.openSync(temp, "wx", 0o600);
    fs.writeFileSync(fd, JSON.stringify({ schema: SCHEMA, owners }));
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(temp, file);
  } catch (e) {
    if (fd !== null) fs.closeSync(fd);
    fs.rmSync(temp, { force: true });
    throw e;
  }
}

/** Runs fn alone among this file's writers. A lock left by a writer that died is taken after 30 seconds. */
async function locked(fn) {
  const lock = path.join(storeDir(), "claude-changes.lock");
  const end = Date.now() + LOCK_WAIT_MS;
  for (;;) {
    try {
      fs.closeSync(fs.openSync(lock, "wx", 0o600));
      break;
    } catch (e) {
      if (e?.code !== "EEXIST" || Date.now() >= end) throw e;
      const st = fs.lstatSync(lock, { throwIfNoEntry: false });
      if (st && Date.now() - st.mtimeMs > LOCK_STALE_MS) fs.rmSync(lock, { force: true });
      else await new Promise((r) => setTimeout(r, 25));
    }
  }
  try {
    return await fn();
  } finally {
    fs.rmSync(lock, { force: true });
  }
}

/** The entries still in date, the oldest first, at most 500. */
const inDate = (list) => (list ?? []).filter((e) => Date.now() - Date.parse(e.at) < KEPT_MS).slice(-KEPT);

/** One locked change of the file. fn(owners) answers { owners?, result }. */
async function write(fn) {
  try {
    return await locked(() => {
      const owners = readAll();
      if (!owners) return no("copies_unreadable");
      const got = fn(owners);
      if (got.owners) {
        // Whatever ran out goes from every owner's list, not only the one written.
        const left = Object.fromEntries(Object.entries(got.owners).map(([o, list]) => [o, inDate(list)]));
        while (Buffer.byteLength(JSON.stringify({ schema: SCHEMA, owners: left })) > MAX_BYTES) Object.values(left).sort((a, b) => b.length - a.length)[0].shift();
        writeAll(left);
      }
      return got.result;
    });
  } catch {
    return no("not_saved");
  }
}

/** Keeps the entries. { ok: true }, or { code, error } and nothing kept. */
export async function keep(owner, entries) {
  if (!OWNER.test(owner) || !Array.isArray(entries) || !entries.every(isEntry)) return no("bad_request");
  return write((owners) => ({ owners: { ...owners, [owner]: [...(owners[owner] ?? []), ...entries] }, result: { ok: true } }));
}

/** Signed in: keeps one entry, in the place of the one for the same change. { ok: true }, or { code, error }. */
export async function put(owner, entry) {
  if (!OWNER.test(owner) || !isEntry(entry)) return no("bad_request");
  return write((owners) => ({ owners: { ...owners, [owner]: [...(owners[owner] ?? []).filter((e) => !isSame(e, entry)), entry] }, result: { ok: true } }));
}

/** Signed in: takes the copy of a change the website refused out again. { ok: true }, or { code, error }. */
export async function drop(owner, one) {
  if (!OWNER.test(owner)) return no("bad_request");
  return write((owners) => ({ owners: { ...owners, [owner]: (owners[owner] ?? []).filter((e) => !isSame(e, one)) }, result: { ok: true } }));
}
const isSame = (a, b) => a.id === b.id && a.kind === b.kind && a.at === b.at;

/** { entries }, the newest first, or { code, error }. */
export function list(owner) {
  if (!OWNER.test(owner)) return no("bad_request");
  const owners = readAll();
  return owners ? { entries: inDate(owners[owner]).reverse() } : no("copies_unreadable");
}

/** Takes the newest entry for this id (and kind, when it is given) out: { entry } (null when there is none), or { code, error }. */
export async function take(owner, id, kind = null) {
  if (!OWNER.test(owner) || typeof id !== "string") return no("bad_request");
  return write((owners) => {
    const mine = inDate(owners[owner]);
    const i = mine.findLastIndex((e) => e.id === id && (!kind || e.kind === kind));
    if (i < 0) return { result: { entry: null } };
    return { owners: { ...owners, [owner]: mine.filter((_, n) => n !== i) }, result: { entry: mine[i] } };
  });
}

/** The member has seen that Claude changed how to reach this person. { ok: true }, or { code, error }. */
export async function seen(owner, id) {
  if (!OWNER.test(owner) || typeof id !== "string") return no("bad_request");
  return write((owners) => ({ owners: { ...owners, [owner]: inDate(owners[owner]).map((e) => (e.id === id && e.kind === "person" ? { ...e, seen: true } : e)) }, result: { ok: true } }));
}
