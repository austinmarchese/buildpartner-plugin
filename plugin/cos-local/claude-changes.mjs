// Directive 2671: what cos_change changed, as it was right before, so it can be undone. One file on this Mac, never sent anywhere: this module opens no
// connection. Plain ESM, Node built-ins and the store's folder.
//
// claude-changes.json in the store folder (0600):
//   { "schema": 1, "owners": { "<owner>": [ { id, kind: "card"|"person"|"note", what, before, after, at } ] } }
// The owner is "local" in local mode, and signed in the account the server knows, as in people-notes.mjs. before is the exact earlier row, null for an
// addition; after is the row the change left. Entries are kept 30 days, at most 500 for an owner. A file that can't be read is left as it is.
// Issue 2112: "tries", beside owners, is what a cos_change that may be sent again set out to do (socket.mjs): kept a day, at most 20.
// The window also remembers the tries it wrote or read, within the same limits: for when the file is removed or can't be written.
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
const TRIES_KEPT = 20;
const TRY_MS = 86_400_000;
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

/** How a row or a note was before: absent in an older record. */
const isRow = (v) => v === null || isObj(v);
/** A record that is out of date or isn't one this module wrote counts as none. */
const isTry = (t) => isObj(t) && Date.now() - Date.parse(t.at) < TRY_MS && [t.answers, t.rows, t.notes, t.undone ?? []].every(Array.isArray) && t.rows.every((r) => isObj(r) && Array.isArray(r.is) && (r.was === undefined || isRow(r.was)))
  && t.notes.every((n) => isObj(n) && Array.isArray(n.bodies) && n.bodies.every((b) => isObj(b) && isObj(b.person))
    && (n.was === undefined || (Array.isArray(n.was) && n.was.every((w) => isObj(w) && typeof w.id === "string" && isRow(w.before)))));
const triesIn = (v) => Object.fromEntries(Object.entries(isObj(v) ? v : {}).filter(([, t]) => isTry(t)).slice(-TRIES_KEPT));

/** The tries as this window knows them. Newer than the file where a mark could not be written, so it is asked first. */
let remembered = {};
/** As the file would give it back, and nobody else's object. */
const copy = (t) => JSON.parse(JSON.stringify(t));
const remember = (id, t) => { remembered = triesIn({ ...remembered, [id]: copy(t) }); };

/** { owners, tries }, or null when the file is there but isn't one this module wrote. */
function readFile() {
  let fd = null;
  try {
    fd = fs.openSync(path.join(storeDir(), NAME), fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > MAX_BYTES) return null;
    const v = JSON.parse(fs.readFileSync(fd, "utf8"));
    const fine = isObj(v) && v.schema === SCHEMA && isObj(v.owners) && Object.values(v.owners).every((list) => Array.isArray(list) && list.every(isEntry));
    return fine ? { owners: v.owners, tries: triesIn(v.tries) } : null;
  } catch (e) {
    return e && e.code === "ENOENT" ? { owners: {}, tries: {} } : null;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

const textFor = (owners, tries) => JSON.stringify({ schema: SCHEMA, owners, ...(Object.keys(tries).length ? { tries } : {}) });

/** Whole or not at all: a new file next to the old one, on the disk, then renamed over it. */
function writeAll(owners, tries) {
  const file = path.join(storeDir(), NAME);
  const temp = `${file}.${randomBytes(8).toString("hex")}.tmp`;
  let fd = null;
  try {
    fd = fs.openSync(temp, "wx", 0o600);
    fs.writeFileSync(fd, textFor(owners, tries));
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

/** One locked change of the file. fn(owners, tries) answers { owners?, tries?, result }. */
async function write(fn) {
  try {
    return await locked(() => {
      const file = readFile();
      if (!file) return no("copies_unreadable");
      const got = fn(file.owners, file.tries);
      if (got.owners || got.tries) {
        // Whatever ran out goes from every owner's list, not only the one written.
        const left = Object.fromEntries(Object.entries(got.owners ?? file.owners).map(([o, list]) => [o, inDate(list)]));
        let tries = triesIn(got.tries ?? file.tries);
        if (Buffer.byteLength(textFor(left, tries)) > MAX_BYTES) tries = {};
        while (Buffer.byteLength(textFor(left, tries)) > MAX_BYTES) Object.values(left).sort((a, b) => b.length - a.length)[0].shift();
        writeAll(left, tries);
      }
      return got.result;
    });
  } catch {
    return no("not_saved");
  }
}

/** Keeps the entries, and with them in the same write the record of a try, as [id, record]. { ok: true }, or { code, error } and nothing kept. */
export async function keep(owner, entries, trial = null) {
  if (!OWNER.test(owner) || !Array.isArray(entries) || !entries.every(isEntry)) return no("bad_request");
  const got = await write((owners, tries) => ({ owners: { ...owners, [owner]: [...(owners[owner] ?? []), ...entries] }, ...(trial ? { tries: { ...tries, [trial[0]]: trial[1] } } : {}), result: { ok: true } }));
  // Only what was saved is remembered.
  if (got.ok && trial) remember(...trial);
  return got;
}

/** { rec }, the record of this try or null. { unread } when the file can't be read: then the try is not to be gone on with, remembered or not,
 *  since what it did can't be judged without the copies. */
export function tried(id) {
  const file = readFile();
  if (!file) return { unread: no("copies_unreadable") };
  const rec = triesIn(remembered)[id] ?? file.tries[id];
  if (!rec) return { rec: null };
  remember(id, rec);
  return { rec: copy(rec) };
}

/** Notes how far a try has come. A mark that can't be written is remembered all the same. */
export async function mark(id, change) {
  const known = remembered[id] ?? readFile()?.tries[id];
  if (!known) return;
  const t = copy(known);
  change(t);
  remember(id, t);
  await write((_owners, tries) => (tries[id] ? { tries: { ...tries, [id]: t }, result: null } : { result: null }));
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
  const owners = readFile()?.owners;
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
