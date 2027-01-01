// Issue 2009: what a member said about the people they work with, and what went between them. Two files on this Mac, never sent anywhere: this module
// opens no connection, and nothing but the People page's own route (server.mjs) reads them. Plain ESM, Node built-ins and the store's folder and lock.
//
// people-notes.json in the store folder (0600):
//   { "schema": 1, "owners": { "<owner>": [ { id, name, ref, role, owns, note, team?, updated_at } ] } }
// The owner is "local" in local mode, and signed in it is the account the server knows, so two members who share a Mac never see each other's notes.
// team is { role, owns }: what the Team list said when role and owns were made from it.
// ref is the person's id on the Team list, or null for someone who isn't on it. The page says which entry it means by id: nothing here ever
// decides that two people are the same one.
// A file that can't be read is never taken as empty, so nothing is written over it.
//
// people-past.json, signed in only: the website lists a finished card for a few days, and what somebody usually asks for shows over months. So the page
// leaves a short row of each card that has a name on it: who, what kind, where from and the topics in its title, never the title itself. In local mode
// every card is still in the store, and the rows are made from those.

import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { storeDir, update } from "./store.mjs";

const NAME = "people-notes.json";
const SCHEMA = 1;
const MAX_BYTES = 4 * 1024 * 1024;
const PEOPLE_MAX = 200;
/** What can be written about somebody, and the most characters of each. role and owns are as long as area and covers on the website's Team list. */
const LONGEST = { role: 40, owns: 200, note: 1000 };
const FIELDS = Object.keys(LONGEST);
const NAME_MAX = 200;
const OWNER = /^(local|[0-9a-f]{32})$/;
const REF = /^[A-Za-z0-9_-]{1,64}$/;
// Control and direction characters, which can make a line read as something else. A note may hold a line break.
const HIDDEN = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/;
const BREAK = /[\t\n]/;
const HALF = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

const SAID = {
  bad_request: "That request could not be read, so refresh the page and try again.",
  bad_text: "Use plain text only.",
  not_found: "What you wrote about them isn't here any more. Refresh the page.",
  too_long: "That's too long.",
  people_full: `You can write about up to ${PEOPLE_MAX} people. Clear what you wrote about someone first.`,
  notes_unreadable: "The file with your notes can't be read, so nothing was changed. It is people-notes.json in the .buildpartner/cos folder.",
  not_saved: "That didn't save. Try again.",
};
const no = (status, code, error = SAID[code]) => ({ status, body: { code, error } });

const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const only = (o, keys) => Object.keys(o).every((k) => keys.includes(k));
const long = (s) => Array.from(s).length;

// ------------------------------------------------------------------------------------------------------------------ the file
const isPerson = (p) => isObj(p) && typeof p.id === "string" && typeof p.name === "string" && ["ref", ...FIELDS].every((k) => p[k] === null || typeof p[k] === "string")
  && (p.team == null || (isObj(p.team) && ["role", "owns"].every((k) => p.team[k] === null || typeof p.team[k] === "string")));

/** What is kept in a file by owner, or null when the file is there but isn't one this module wrote. */
function readAll(name = NAME, fits = isPerson) {
  let fd = null;
  try {
    fd = fs.openSync(path.join(storeDir(), name), fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > MAX_BYTES) return null;
    const v = JSON.parse(fs.readFileSync(fd, "utf8"));
    const fine = isObj(v) && v.schema === SCHEMA && isObj(v.owners) && Object.values(v.owners).every((list) => Array.isArray(list) && list.every(fits));
    return fine ? v.owners : null;
  } catch (e) {
    return e && e.code === "ENOENT" ? {} : null;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

/** Whole or not at all: a new file next to the old one, on the disk, then renamed over it. */
function writeAll(owners, name = NAME) {
  const buf = Buffer.from(JSON.stringify({ schema: SCHEMA, owners }));
  if (buf.length > MAX_BYTES) throw new Error("too_big");
  const file = path.join(storeDir(), name);
  const temp = `${file}.${randomBytes(8).toString("hex")}.tmp`;
  let fd = null;
  try {
    fd = fs.openSync(temp, "wx", 0o600);
    fs.writeFileSync(fd, buf);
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

const answer = (list) => ({ status: 200, body: { people: list ?? [] } });

/** GET: this owner's entries. */
export function listNotes(owner) {
  if (!OWNER.test(owner)) return no(400, "bad_request");
  const owners = readAll();
  return owners ? answer(owners[owner]) : no(503, "notes_unreadable");
}

// ------------------------------------------------------------------------------------------------------------------ one change
/** A sent text: { value } (trimmed, null when empty), or { code }. */
function textOf(sent, max, breaks = false) {
  if (sent === null) return { value: null };
  if (typeof sent !== "string" || HIDDEN.test(sent) || HALF.test(sent) || (!breaks && BREAK.test(sent))) return { code: "bad_text" };
  const value = sent.trim();
  return long(value) > max ? { code: "too_long" } : { value: value || null };
}

const linesOf = (note) => (note ?? "").split("\n").filter(Boolean);

/** The entry a change is about: the one it names by id, else the one with the same Team list id, else a new one. */
function entryFor(list, sent, adds) {
  if (!isObj(sent) || !only(sent, ["id", "ref", "name"])) return { fail: no(400, "bad_request") };
  const name = textOf(sent.name ?? null, NAME_MAX);
  if (!name.value || (sent.ref != null && !(typeof sent.ref === "string" && REF.test(sent.ref)))) return { fail: no(400, "bad_request") };
  const ref = sent.ref ?? null;
  if (sent.id != null) {
    const was = list.find((p) => p.id === sent.id);
    if (was) return { was, entry: { ...was, name: name.value, ref } };
    // Another window took the last line away. Something new that is said about them is still kept.
    if (!adds) return { fail: no(404, "not_found") };
  }
  // The same person sent twice (two presses, two windows): one entry, never two.
  const was = list.find((p) => (ref ? p.ref === ref : p.ref === null && p.name === name.value));
  if (was) return { was, entry: { ...was, name: name.value } };
  if (list.length >= PEOPLE_MAX) return { fail: no(409, "people_full") };
  return { was: null, entry: { id: randomUUID(), name: name.value, ref, role: null, owns: null, note: null } };
}

/** The owner's list after one change, as { list }, or { fail }. Pure. A field that isn't sent stays, and an entry that says nothing any more goes away.
 *  add and drop are one line more or less of the note as it is in the file now. With was, nothing changes when the note isn't that any more. */
function planned(list, body, now) {
  if (!isObj(body) || body.action !== "save" || !only(body, ["action", "person", "add", "drop", "was", "team", ...FIELDS])) return { fail: no(400, "bad_request") };
  if (["add", "drop"].some((k) => k in body && (typeof body[k] !== "string" || "note" in body))) return { fail: no(400, "bad_request") };
  const { was, entry, fail } = entryFor(list, body.person, "add" in body);
  if (fail) return { fail };
  if ("was" in body && (was?.note ?? null) !== body.was) return { list };
  if ("add" in body) body = { ...body, note: [...linesOf(entry.note), body.add].join("\n") };
  else if ("drop" in body) { const lines = linesOf(entry.note), i = lines.findIndex((l) => l.trim() === body.drop.trim()); body = { ...body, note: lines.filter((_, n) => n !== i).join("\n") }; }
  const next = { ...entry, updated_at: now };
  const refused = (code, key) => ({ fail: no(400, code, code === "too_long" ? `Keep it under ${LONGEST[key]} characters.` : undefined) });
  for (const key of FIELDS) {
    if (!(key in body)) continue;
    const text = textOf(body[key], LONGEST[key], key === "note");
    if (text.code) return refused(text.code, key);
    next[key] = text.value;
  }
  if ("team" in body) {
    if (body.team !== null && !(isObj(body.team) && only(body.team, ["role", "owns"]))) return { fail: no(400, "bad_request") };
    next.team = body.team && {};
    for (const key of body.team ? ["role", "owns"] : []) {
      const text = textOf(body.team[key] ?? null, LONGEST[key]);
      if (text.code) return refused(text.code, key);
      next.team[key] = text.value;
    }
  }
  const kept = was ? list.map((p) => (p === was ? next : p)) : [...list, next];
  return { list: kept.filter((p) => p !== next || FIELDS.some((k) => p[k] !== null)) };
}

/** POST: one change to this owner's entries, under the store's own lock so two windows never write over each other. Answers the whole new list. */
export async function changeNotes(owner, body, now = new Date()) {
  if (!OWNER.test(owner)) return no(400, "bad_request");
  if (isObj(body) && body.action === "seen") return keepPast(owner, body);
  try {
    const { result } = await update([], () => {
      const owners = readAll();
      if (!owners) return { result: no(503, "notes_unreadable") };
      const next = planned(owners[owner] ?? [], body, now.toISOString());
      if (next.fail) return { result: next.fail };
      const { [owner]: _was, ...others } = owners;
      writeAll(next.list.length ? { ...others, [owner]: next.list } : others);
      return { result: answer(next.list) };
    });
    return result;
  } catch {
    return no(503, "not_saved");
  }
}

/**
 * Directive 2671: several changes that belong together, in order, all of them or none. keep([{ id, before, after }]) gets each changed entry as it was and
 * as it will be, and only when it answers { ok: true } is the file written, once. It answers like changeNotes.
 */
export async function changeMany(owner, bodies, keep, now = new Date()) {
  if (!OWNER.test(owner) || !Array.isArray(bodies) || !bodies.length) return no(400, "bad_request");
  try {
    const { result } = await update([], async () => {
      const owners = readAll();
      if (!owners) return { result: no(503, "notes_unreadable") };
      const old = owners[owner] ?? [];
      let list = old;
      for (const body of bodies) {
        const next = planned(list, body, now.toISOString());
        if (next.fail) return { result: next.fail };
        list = next.list;
      }
      const find = (all, id) => all.find((p) => p.id === id) ?? null;
      const ids = [...new Set([...old, ...list].map((p) => p.id))];
      const changes = ids.map((id) => ({ id, before: find(old, id), after: find(list, id) })).filter((c) => c.before !== c.after);
      if (!changes.length) return { result: answer(list) };
      if ((await keep(changes))?.ok !== true) return { result: no(503, "not_saved") };
      const { [owner]: _was, ...others } = owners;
      writeAll(list.length ? { ...others, [owner]: list } : others);
      return { result: answer(list) };
    });
    return result;
  } catch {
    return no(503, "not_saved");
  }
}

/**
 * Directive 2671: Undo of one change of Claude's. find() answers its copy { before, after }, or { answer } when there is none. Only while the entry is
 * exactly `after` does it become exactly `before` again (null: it goes). Null when it has changed since.
 */
export async function putBack(owner, id, find, equal) {
  const { result } = await update([], () => {
    const e = find();
    if (e.answer) return { result: e.answer };
    const owners = readAll();
    if (!owners) return { result: no(503, "notes_unreadable") };
    const list = owners[owner] ?? [], now = list.find((p) => p.id === id) ?? null;
    if (!equal(now, e.after)) return { result: null };
    const next = e.before === null ? list.filter((p) => p !== now) : now ? list.map((p) => (p === now ? e.before : p)) : [...list, e.before];
    const { [owner]: _was, ...others } = owners;
    writeAll(next.length ? { ...others, [owner]: next } : others);
    return { result: { status: 200, body: { undone: true } } };
  });
  return result;
}

// ------------------------------------------------------------------------------------------------------------------ what went between them
const PAST = "people-past.json";
const PAST_MAX = 400;
const PAST_KEYS = ["id", "title", "type", "card_type", "state", "source", "counterpart", "speaker", "handed_off_to", "handed_off_to_ref", "channel"];
const isPast = (r) => isObj(r) && only(r, PAST_KEYS) && typeof r.id === "string" && REF.test(r.id) && PAST_KEYS.every((k) => r[k] == null || (typeof r[k] === "string" && r[k].length <= NAME_MAX && !HIDDEN.test(r[k])));

/** The rows for this owner, newest first: from the store's own cards in local mode, else from the file. A file that can't be read only means no rows. */
export function pastOf(owner, items = null) {
  if (!items) return readAll(PAST, isPast)?.[owner] ?? [];
  const at = (r) => Date.parse(r.closed_at ?? r.opened_at) || 0;
  return items.filter((r) => isObj(r) && r.state !== "dropped" && (r.counterpart || r.speaker || r.handed_off_to)).sort((a, b) => at(b) - at(a)).slice(0, PAST_MAX)
    .map((r) => Object.fromEntries(PAST_KEYS.map((k) => [k, typeof r[k] === "string" ? r[k].slice(0, NAME_MAX) : null])));
}

async function keepPast(owner, body) {
  if (!only(body, ["action", "rows"]) || !Array.isArray(body.rows) || body.rows.length > 100 || !body.rows.every(isPast)) return no(400, "bad_request");
  try {
    const { result } = await update([], () => {
      const owners = readAll(PAST, isPast);
      if (!owners) return { result: no(503, "notes_unreadable") };
      const ids = new Set(body.rows.map((r) => r.id));
      writeAll({ ...owners, [owner]: [...body.rows, ...(owners[owner] ?? []).filter((r) => !ids.has(r.id))].slice(0, PAST_MAX) }, PAST);
      return { result: { status: 200, body: { ok: true } } };
    });
    return result;
  } catch {
    return no(503, "not_saved");
  }
}
