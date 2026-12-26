// Directive 2671, slice C: what the window shows of Claude's changes, and Undo. An entry of claude-changes.json holds as long as what is stored is
// exactly what the change left. Once the member changes it too, its label goes and nothing is undone over their change. Plain ESM, Node built-ins only.

import { isDeepStrictEqual } from "node:util";
import { drop, keep, list, put, seen, take } from "./claude-changes.mjs";
import { changeMany, listNotes, putBack } from "./people-notes.mjs";

const SAID = {
  bad_request: [400, "That request could not be read, so refresh the page and try again."],
  not_found: [404, "There is nothing to undo here any more. Refresh the page."],
  not_saved: [503, "That didn't save. Try again."],
};
const no = (code) => ({ status: SAID[code][0], body: { code, error: SAID[code][1] } });
const failed = (r) => ({ status: 503, body: { code: r.code, error: r.error } });
const moved = (kind) => ({ status: 409, body: { code: "changed_since", error: `This ${kind === "card" ? "card " : ""}has changed since, so it can't be undone here.` } });

const byId = (all, id) => (Array.isArray(all) ? all.find((x) => x?.id === id) ?? null : null);
/** The newest entry for each id and kind. entries come newest first. */
const newest = (entries) => entries.filter((e, i) => entries.findIndex((x) => x.id === e.id && x.kind === e.kind) === i);

/** GET. No title, no text of a note, and no copy goes to the page: it has the list itself. */
export function shown(owner, { readItems, readTeam }) {
  const got = list(owner);
  if (got.code) return failed(got);
  const notes = listNotes(owner);
  const now = { card: readItems().items, person: readTeam().people, note: notes.status === 200 ? notes.body.people : null };
  const changes = newest(got.entries).filter((e) => Array.isArray(now[e.kind]) && isDeepStrictEqual(byId(now[e.kind], e.id), e.after)).map((e) => ({
    id: e.id, kind: e.kind, by: e.before === null ? "added" : e.after === null ? "removed" : "changed", at: e.at,
    ...(e.kind === "card" ? {} : { name: (e.after ?? e.before)?.name }),
    ...(e.kind === "person" && e.seen !== true && e.before?.reach && e.after?.reach && e.before.reach !== e.after.reach ? { reach: true } : {}),
  }));
  return { status: 200, body: { changes } };
}

/** The list with this entry as it was. A row that had gone comes back at the end. */
const restored = (all, id, row) => (row === null ? all.filter((x) => x.id !== id) : byId(all, id) ? all.map((x) => (x.id === id ? row : x)) : [...all, row]);

/** POST: { id, kind, action: "undo" } or { id, kind: "person", action: "seen" }. */
export async function act(owner, body, { update }) {
  const fine = body && typeof body === "object" && !Array.isArray(body) && Object.keys(body).every((k) => ["id", "kind", "action"].includes(k))
    && typeof body.id === "string" && ["card", "person", "note"].includes(body.kind) && (body.action === "undo" || (body.action === "seen" && body.kind === "person"));
  if (!fine) return no("bad_request");
  const { id, kind } = body;
  if (body.action === "seen") {
    const r = await seen(owner, id);
    return r.code ? failed(r) : { status: 200, body: { ok: true } };
  }
  /** Read under the lock, so of two presses only the first finds what the change left. */
  const copy = () => {
    const got = list(owner);
    return got.code ? got : got.entries.find((e) => e.id === id && e.kind === kind) ?? null;
  };
  try {
    let answer;
    if (kind === "note") {
      answer = await putBack(owner, id, () => {
        const e = copy();
        return !e ? { answer: no("not_found") } : e.code ? { answer: failed(e) } : e;
      }, isDeepStrictEqual);
      answer ??= moved(kind);
    } else {
      const got = await update([kind === "card" ? "items" : "team"], ({ items, team }) => {
        const e = copy();
        if (!e || e.code) return { result: e ? failed(e) : no("not_found") };
        const all = kind === "card" ? items : team;
        if (!isDeepStrictEqual(byId(all, id), e.after)) return { result: moved(kind) };
        const next = restored(all, id, e.before);
        const result = { status: 200, body: { undone: true } };
        if (kind === "card") return { result, items: next, itemsEvent: { action: "changed", id } };
        return { result, people: next, teamEvent: { action: e.before === null ? "team_removed" : e.after === null ? "team_added" : "team_changed", id } };
      });
      answer = got.code ? no("not_saved") : got.result;
    }
    // Left behind, the copy no longer fits what is stored, so it can't do anything.
    if (answer.status === 200) await take(owner, id, kind);
    return answer;
  } catch {
    return no("not_saved");
  }
}

// ---------------------------------------------------------------------------------------------------------------- signed in
// The lists live on the website, so the page decides what still stands and takes its changes back over the website's own routes. The notes about
// people are on this Mac in both modes, so for those everything above holds.

const ENTRY_MAX = 16 * 1024;
const NOTE_BODIES = 50;
const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const only = (o, keys) => Object.keys(o).every((k) => keys.includes(k));
const isTime = (v) => typeof v === "string" && v.length <= 40 && Number.isFinite(Date.parse(v));
const row = (v) => v === null || isObj(v);

/** GET, signed in. The text of a note never goes along. */
export function keptFor(owner) {
  const got = list(owner);
  if (got.code) return failed(got);
  const notes = listNotes(owner);
  const people = notes.status === 200 ? notes.body.people : null;
  const entries = newest(got.entries).flatMap((e) => {
    if (e.kind !== "note") return [e];
    if (!people || !isDeepStrictEqual(byId(people, e.id), e.after)) return [];
    return [{ id: e.id, kind: e.kind, what: e.what, at: e.at, name: (e.after ?? e.before)?.name, by: e.before === null ? "added" : e.after === null ? "removed" : "changed" }];
  });
  return { status: 200, body: { entries } };
}

/** POST, signed in: the copy of a change to a card or person kept or taken out, a note written, and Undo of a note. */
export async function actSignedIn(owner, body) {
  if (!isObj(body)) return no("bad_request");
  const done = (r) => (r.code === "bad_request" ? no("bad_request") : r.code ? failed(r) : { status: 200, body: { ok: true } });
  if (body.action === "keep") {
    const e = body.entry;
    const fine = only(body, ["action", "entry"]) && isObj(e) && only(e, ["id", "kind", "what", "before", "after", "at"]) && typeof e.id === "string" && ["card", "person"].includes(e.kind)
      && typeof e.what === "string" && row(e.before) && row(e.after) && isTime(e.at) && Buffer.byteLength(JSON.stringify(e)) <= ENTRY_MAX;
    return fine ? done(await put(owner, e)) : no("bad_request");
  }
  if (body.action === "forget") {
    const fine = only(body, ["action", "id", "kind", "at"]) && typeof body.id === "string" && ["card", "person"].includes(body.kind) && typeof body.at === "string";
    return fine ? done(await drop(owner, body)) : no("bad_request");
  }
  if (body.action === "write_note") {
    if (!only(body, ["action", "bodies"]) || !Array.isArray(body.bodies) || body.bodies.length < 1 || body.bodies.length > NOTE_BODIES || !body.bodies.every((b) => isObj(b) && b.action === "save")) return no("bad_request");
    const at = new Date().toISOString();
    const r = await changeMany(owner, body.bodies, (changes) => keep(owner, changes.map((c) => ({ ...c, kind: "note", what: "update", at }))));
    return r.status === 200 ? { status: 200, body: { ok: true } } : r;
  }
  if (body.action === "undo" && body.kind !== "note") return no("bad_request");
  return act(owner, body, {});
}
