// Directive 2539: the lasting record of Slack posts made from a local Chief of Staff window. Node built-ins only, no network, no lock.
//
// Two calls per post: claim() right before the runner is asked to send, result() with whatever came back. list() is what a window shows.
// The runner calls takeForSend() right before it starts Claude and recordAnswer() right after, so closing the page loses nothing.
//
// Folder: send-records/ in the store folder (0700, files 0600). Every fact is its own file, made once and never changed:
//   <send_id>.id          this send_id is used up, on any card
//   <card_id>.<n>.json    the claim: which send may go for this card
//   <send_id>.handed      "forwarded" (the runner has it) or "void" (nobody ever will)
//   <send_id>.result      sent, drafted or not_sent. "Still posting" and "may have posted" are worked out on each read, never written
//   <send_id>.closed      the member said so: not sent after all, or the draft is deleted
// Each is written to a temp file, fsynced, then hard-linked to its name. A link to a name that exists fails, so one process wins and nobody
// reads half a file. No message text, person's name or handle is ever stored: ids, the channel's name, times and a hash of the message.
// The rules themselves are in send-rules.mjs.
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { BEATEN, HAND_PLACES, KEEP_MS, PLACES_ON, SEC, cardRefusal, claimRefusal, inTakeTime, isId, isObject, placeRefusal, readAnswer, sameSend, stateOf, timeRefusal } from "./send-rules.mjs";
import { readItems, readTeam, storeDir } from "./store.mjs";

const MAX_BYTES = 4096;
const LINK_WAIT_MS = 10 * 60 * SEC;
const MAX_SETTINGS_BYTES = 65_536;
const MAX_LEDGER_BYTES = 4096;
const TEMP_KEEP_MS = 24 * 60 * 60 * SEC;
// The local hand off (handTo in local-writes.ts) starts from these: a proposed card is confirmed on the way.
const CARD_STATES = ["proposed", "open", "in_progress"];
const LEDGER_STATES = ["started", "sent", "unknown", "mismatch"];
const KINDS_OF_FILE = ["handed", "result", "closed", "id"];
const CLAIM_NAME = /^([0-9a-f-]{36})\.([1-9]\d{0,8})\.json$/;
const TEMP_NAME = /^\.tmp-(\d{1,15})-/;
const isWin = process.platform === "win32";

const ok = (body) => ({ status: 200, body });
const refuse = (status, code) => ({ status, body: { code } });

/** What ends a call as 503: the record can't be read, or a fact couldn't be written down. */
class RecordError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}
const unreadable = () => new RecordError("record_unreadable");
const notWritten = () => new RecordError("record_failed");

/** Runs one call. Nothing here ever throws at its caller, and an error never reads as "not sent". */
function guarded(fn) {
  try {
    return fn();
  } catch (e) {
    return refuse(503, e instanceof RecordError ? e.code : "record_failed");
  }
}

// ------------------------------------------------------------------------------------------------------------------ files
const recordsDir = () => path.join(storeDir(), "send-records");

/** A small JSON object from a regular file: the object, null when there is no such file, or "unreadable" for anything else (a link too). */
function readSmall(file, max) {
  let fd;
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.size > max) return "unreadable";
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    if (!fs.fstatSync(fd).isFile()) return "unreadable";
    const buf = Buffer.alloc(max + 1);
    let n = 0;
    for (;;) {
      const got = fs.readSync(fd, buf, n, buf.length - n, null);
      if (got <= 0) break;
      n += got;
      if (n > max) return "unreadable";
    }
    const v = JSON.parse(buf.toString("utf8", 0, n));
    return isObject(v) ? v : "unreadable";
  } catch (e) {
    return e && e.code === "ENOENT" ? null : "unreadable";
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** The store folder, its parent and the records folder must be real folders. False when the records folder isn't there yet. */
function folderThere() {
  for (const dir of [path.dirname(storeDir()), storeDir(), recordsDir()]) {
    let st;
    try {
      st = fs.lstatSync(dir);
    } catch (e) {
      if (e && e.code === "ENOENT") return false;
      throw unreadable();
    }
    if (!st.isDirectory()) throw unreadable();
  }
  return true;
}

/** Makes the records folder (0700) or tightens a looser one. It never loosens one that its owner closed. */
function ensureFolder() {
  const dir = recordsDir();
  if (!folderThere()) {
    try {
      fs.mkdirSync(dir, { mode: 0o700 });
    } catch (e) {
      if (!e || e.code !== "EEXIST") throw notWritten();
    }
    if (!folderThere()) throw notWritten();
    syncFolder(storeDir());
  }
  try {
    if (!isWin && (fs.lstatSync(dir).mode & 0o077) !== 0) fs.chmodSync(dir, 0o700);
  } catch {
    throw notWritten();
  }
  return dir;
}

function names() {
  if (!folderThere()) return [];
  try {
    return fs.readdirSync(recordsDir());
  } catch {
    throw unreadable();
  }
}

/** Puts a folder's new names on the disk. Windows can't open a folder, so there the file's own fsync is all there is. */
function syncFolder(dir) {
  if (isWin) return;
  const fd = fs.openSync(dir, "r");
  try {
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** Makes one fact, whole and once. True when this call made it, false when the name was taken; throws record_failed when it can't be sure. */
function makeOnce(name, fact) {
  const dir = ensureFolder();
  const temp = path.join(dir, `.tmp-${Date.now()}-${process.pid}-${randomBytes(8).toString("hex")}`);
  const buf = Buffer.from(JSON.stringify(fact));
  let fd;
  let made = false;
  try {
    if (buf.length > MAX_BYTES) throw notWritten();
    fd = fs.openSync(temp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0), 0o600);
    let done = 0;
    while (done < buf.length) {
      const n = fs.writeSync(fd, buf, done, buf.length - done);
      if (!(n > 0)) throw notWritten();
      done += n;
    }
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    try {
      fs.linkSync(temp, path.join(dir, name));
      made = true;
    } catch (e) {
      if (!e || e.code !== "EEXIST") throw e;
    }
    // Also when the name was taken: the caller now builds on that fact, so it must be on the disk too.
    syncFolder(dir);
    return made;
  } catch {
    throw notWritten();
  } finally {
    drop(temp, fd);
  }
}

function drop(file, fd) {
  try {
    if (fd !== undefined) fs.closeSync(fd);
  } catch {
    // closed already
  }
  try {
    fs.rmSync(file, { force: true });
  } catch {
    // a leftover temp file is no fact; prune() removes it
  }
}

// ------------------------------------------------------------------------------------------------------------------ reading a send
const isTime = (v) => typeof v === "number" && Number.isFinite(v) && v > 0;
const factFile = (sendId, kind) => path.join(recordsDir(), `${sendId}.${kind}`);

/** One fact about a send, or null, or "unreadable" when the file is there but isn't what this module writes. */
function readFact(sendId, kind, valid) {
  const v = readSmall(factFile(sendId, kind), MAX_BYTES);
  return v === null || v === "unreadable" ? v : isTime(v.at) && valid(v) ? v : "unreadable";
}
const readHanded = (id) => readFact(id, "handed", (v) => v.how === "forwarded" || v.how === "void");
const readResult = (id) => readFact(id, "result", (v) => isTime(v.ended_at) && ["sent", "drafted", "not_sent"].includes(v.state));
const readClosed = (id) => readFact(id, "closed", (v) => typeof v.code === "string");

/** The runner's own ledger entry for a send. The runner rewrites it in place, so one caught half written is "unreadable", never "none". */
function readLedger(sendId) {
  const v = readSmall(path.join(storeDir(), "sends", sendId), MAX_LEDGER_BYTES);
  return v === null ? null : v !== "unreadable" && LEDGER_STATES.includes(v.state) ? v.state : "unreadable";
}

/** The claim in one claim file, or "unreadable". */
function readClaim(cardId, n) {
  const v = readSmall(path.join(recordsDir(), `${cardId}.${n}.json`), MAX_BYTES);
  if (v === null) return null; // pruned between the listing and now
  if (v === "unreadable" || v.card_id !== cardId || !isId(v.send_id) || !isTime(v.at) || !["post", "draft"].includes(v.kind) || typeof v.message_sha !== "string" || placeRefusal(v, [v.place], v.hand_send === true) !== null) return "unreadable";
  return v;
}

const look = (claim, now) => stateOf(claim, { handed: readHanded(claim.send_id), result: readResult(claim.send_id), closed: readClosed(claim.send_id), ledger: readLedger(claim.send_id) }, now);

/** SL13: a send's state, after writing down what can be settled now. A void that loses to the runner is simply read again. */
function settle(claim, now) {
  const seen = look(claim, now);
  if (seen.todo === "void") makeOnce(`${claim.send_id}.handed`, { how: "void", at: now, code: "never_started" });
  // A hand-off message's link comes a moment after the ledger's word, and what is written here first stays. So that link gets its time.
  else if (seen.todo === "keep_sent" && claim.hand_send === true && now - claim.at < LINK_WAIT_MS) return seen;
  else if (seen.todo === "keep_sent") makeOnce(`${claim.send_id}.result`, { state: "sent", code: null, at: claim.at, ended_at: now, ts: null, link: null });
  else return seen;
  return look(claim, now);
}

/** The same, for a window that only reads: when nothing can be written, it shows what is known. */
function settleQuietly(claim, now) {
  try {
    return settle(claim, now);
  } catch {
    return look(claim, now);
  }
}

/** A card's claims from a folder listing: { n, claim }, newest first, claim "unreadable" where it can't be read. */
function claimsOf(cardId, all) {
  const found = [];
  for (const name of all) {
    const m = CLAIM_NAME.exec(name);
    if (!m || m[1] !== cardId) continue;
    const claim = readClaim(cardId, Number(m[2]));
    if (claim !== null) found.push({ n: Number(m[2]), claim });
  }
  return found.sort((a, b) => b.n - a.n);
}

/** A send_id's claim, or null. One claim of its card that can't be read holds the whole card, so that throws. */
function claimOf(sendId) {
  if (!folderThere()) return null;
  const id = readSmall(factFile(sendId, "id"), MAX_BYTES);
  if (id === null) return null;
  if (id === "unreadable" || !isId(id.card_id)) throw unreadable();
  const claims = claimsOf(id.card_id, names());
  if (claims.some((c) => c.claim === "unreadable")) throw unreadable();
  const mine = claims.find((c) => c.claim.send_id === sendId);
  return mine ? mine.claim : null;
}

// ------------------------------------------------------------------------------------------------------------------ the claim
/** SL12 and H10: null when the card can still be handed off and the person is on the Team list. A list read from a snapshot proves nothing. */
function cardProblem(input) {
  const items = readItems();
  if (items.code || items.recovered) return refuse(503, "record_unreadable");
  const card = items.items.find((i) => i.id === input.card_id);
  if (!card || !CARD_STATES.includes(card.state)) return refuse(409, "card_moved");
  if (input.person_id === null) return null;
  const team = readTeam();
  if (team.code) return refuse(503, "record_unreadable");
  return team.people.some((p) => p.id === input.person_id) ? null : refuse(409, "not_on_team");
}

/** The card's claims, settled, newest first, without this send's own. Throws when one can't be read. */
function sendsOf(cardId, now, mine) {
  const claims = claimsOf(cardId, names());
  if (claims.some((c) => c.claim === "unreadable")) throw unreadable();
  const sends = claims.filter((c) => c.claim.send_id !== mine).map((c) => ({ claim: c.claim, now: settle(c.claim, now) }));
  if (sends.some((s) => s.now.code === "record_unreadable")) throw unreadable();
  return { sends, next: claims.length ? claims[0].n + 1 : 1 };
}

/**
 * Call 1, right before the runner is asked to send. Only 200 { ok: true } lets the caller send; every other answer means don't.
 * Nothing is written until every check has passed, so a refused send_id can be tried again, unless it's already_claimed.
 *
 * signedIn comes from the window's server, never from the page: the card and the Team list then live on buildpartner.ai, so this Mac can't
 * check them (the server checks the card against the list it just passed on). Every other rule is the same, and the claim keeps its mode.
 *
 * handSend, also from the server and never from the page: a hand-off message, for a member who has cos_hand_to_send. It may go to a chat or a
 * thread too, or be a draft, and only takeForSend(input, { handSend: true }) can take it.
 */
export function claim(input, { signedIn = false, handSend = false } = {}) {
  return guarded(() => {
    const wrong = claimRefusal(input, handSend === true);
    if (wrong) return refuse(wrong === "bad_request" ? 400 : 409, wrong);
    // A signed-in window left open from before "keep everything on this Mac" was turned on: its card was never checked here, so it may not post.
    if (signedIn && localOnly()) return refuse(409, "card_moved");
    // One look at the clock for the whole call. A Mac that sleeps halfway leaves an old claim, and the runner doesn't take an old one.
    const now = Date.now();
    if (names().includes(`${input.send_id}.id`)) return refuse(409, "already_claimed");
    const late = timeRefusal(Date.parse(input.confirmed_at), now);
    if (late) return refuse(409, late);
    const problem = signedIn ? null : cardProblem(input);
    if (problem) return problem;
    let card = sendsOf(input.card_id, now, input.send_id);
    const held = cardRefusal(input, card.sends);
    if (held) return { status: 409, body: held };

    if (!makeOnce(`${input.send_id}.id`, { send_id: input.send_id, card_id: input.card_id, at: now })) return refuse(409, "already_claimed");
    const { send_id, card_id, kind, place, channel_id, channel_name, thread_ts, to_user_id, person_id, handoff, after, message_sha } = input;
    const fact = { send_id, card_id, kind, place, channel_id, channel_name, thread_ts, to_user_id, person_id, handoff, after, message_sha, confirmed_at: new Date(input.confirmed_at).toISOString(), at: now, signed_in: signedIn, ...(handSend === true ? { hand_send: true } : {}) };
    for (let tries = 0; !makeOnce(`${card_id}.${card.next}.json`, fact); tries++) {
      // Another window took the number: look at the card again, with its claim there.
      card = sendsOf(card_id, now, send_id);
      const lost = cardRefusal(input, card.sends);
      if (lost) return { status: 409, body: lost };
      if (tries >= 5) return refuse(409, "still_posting");
    }
    // The number alone can't stop two claims once old ones were pruned in between, so look at the card once more with this claim in place.
    // Two windows that both see each other here both stop, which posts nothing.
    const beaten = cardRefusal(input, sendsOf(card_id, now, send_id).sends);
    if (beaten) {
      makeOnce(`${send_id}.handed`, { how: "void", at: now, code: beaten.code });
      return { status: 409, body: beaten };
    }
    return ok({ ok: true });
  });
}

// ------------------------------------------------------------------------------------------------------------------ the runner's side
/**
 * The claim that lets this exact send go, or the reason there is none. Writes nothing.
 * It asks the card's other sends again: one marked as not sent may have turned out sent since the claim. The runner writes its ledger
 * before it takes another send, so by now that shows.
 */
function takeable(input, hand = false) {
  const wrong = hand ? placeRefusal(input, HAND_PLACES, true) : placeRefusal(input, PLACES_ON);
  if (wrong === "place_off") return wrong;
  if (wrong || !isId(input.send_id)) return "no_claim";
  const found = claimOf(input.send_id);
  if (!found || (found.hand_send === true) !== hand || !sameSend(found, input) || !inTakeTime(found.at, Date.now())) return "no_claim";
  // Claimed signed in, so without the card and Team checks. Once this Mac keeps everything local (or that can't be read), it doesn't go.
  if (found.signed_in !== false && localOnly()) return "no_claim";
  if (readHanded(found.send_id) !== null || readResult(found.send_id) !== null || readClosed(found.send_id) !== null || readLedger(found.send_id) !== null) return "no_claim";
  const now = Date.now();
  const others = claimsOf(found.card_id, names()).filter((c) => c.claim.send_id !== found.send_id);
  if (others.some((c) => c.claim === "unreadable") || cardRefusal(found, others.map((c) => ({ claim: c.claim, now: look(c.claim, now) })))) return "no_claim";
  return found;
}

const asGate = (fn) => {
  try {
    const code = fn();
    return code === null ? { ok: true } : { ok: false, code };
  } catch {
    return { ok: false, code: "no_claim" };
  }
};

/**
 * SL7: the last gate before Slack. { send_id, kind, place, channel_id, thread_ts, to_user_id, message_sha } goes through once, and only
 * when it is exactly what was claimed, within a minute of the claim. Everything else, an error too, is { ok: false }.
 */
export function takeForSend(input, { handSend = false } = {}) {
  return asGate(() => {
    const found = takeable(input, handSend === true);
    if (typeof found === "string") return found;
    if (!makeOnce(`${found.send_id}.handed`, { how: "forwarded", at: Date.now(), code: null })) return "no_claim";
    // The Mac may have slept in the write above, or the send may have been ended meanwhile.
    return inTakeTime(found.at, Date.now()) && readResult(found.send_id) === null && readClosed(found.send_id) === null ? null : "no_claim";
  });
}

/** A4.1: the same check without taking anything, for the window's server. */
export function claimMatches(input) {
  return asGate(() => {
    const found = takeable(input);
    return typeof found === "string" ? found : null;
  });
}

/** What takeForSend and claimMatches want, from the body of a POST /v1/send. The hash is of the very text that goes to Slack. */
export function takeInputOf(body) {
  if (!isObject(body) || typeof body.message !== "string") return null;
  const { send_id, channel_id, to_user_id, place = "channel", thread_ts = null } = body;
  return { send_id, kind: "post", place, channel_id, thread_ts, to_user_id, message_sha: createHash("sha256").update(body.message, "utf8").digest("hex") };
}

/** The same for a hand-off message, from the place the runner found and the text it was given. */
export const handInputOf = (sendId, kind, { place, channel_id, thread_ts, to_user_id }, message) =>
  ({ send_id: sendId, kind, place, channel_id: place === "dm" ? null : channel_id, thread_ts, to_user_id, message_sha: createHash("sha256").update(message, "utf8").digest("hex") });

/** A4.1: claimMatches for the raw body of a POST /v1/send, as the window's server holds it. */
export function claimMatchesBody(buf) {
  return asGate(() => {
    const found = takeable(takeInputOf(JSON.parse(String(buf))));
    return typeof found === "string" ? found : null;
  });
}

/** Local mode is on, or its setting can't be read. */
function localOnly() {
  let dir;
  try {
    dir = fs.lstatSync(storeDir());
  } catch (e) {
    return !(e && e.code === "ENOENT");
  }
  if (!dir.isDirectory()) return true;
  const v = readSmall(path.join(storeDir(), "settings.json"), MAX_SETTINGS_BYTES);
  return v !== null && (v === "unreadable" || v.local_only === true);
}

/**
 * SL7: whether this post may go only through takeForSend. In local mode: every post. Else: one that a window on this Mac claimed, also when
 * the claim was ended since or can't be read, and any post while the records can't be read. A post from the website has no claim here.
 */
export function claimNeeded(sendId) {
  if (localOnly()) return true;
  try {
    if (!folderThere()) return false;
    fs.accessSync(recordsDir(), fs.constants.R_OK | fs.constants.X_OK);
    fs.lstatSync(factFile(String(sendId).toLowerCase(), "id"));
    return true;
  } catch (e) {
    return !(e && e.code === "ENOENT");
  }
}

// ------------------------------------------------------------------------------------------------------------------ the result
const answerOf = (found, seen) => ok({ state: seen.state, code: seen.code, kind: found.kind, at: new Date(seen.at).toISOString(), channel_name: found.channel_name, link: seen.link, handoff: found.handoff });

/**
 * Call 2: { send_id, status, body } exactly as /runner/send answered (status 0 and body null for no answer), or the member's own
 * { status: 0, body: { code: "member_not_sent" | "draft_deleted" | "draft_sent" } }. The first certain answer is kept. Anything uncertain is written nowhere.
 */
export function result(input) {
  return guarded(() => {
    if (!isObject(input) || !isId(input.send_id) || !Number.isInteger(input.status)) return refuse(400, "bad_request");
    const found = claimOf(input.send_id);
    if (!found) return refuse(404, "no_claim");
    const id = found.send_id;
    const now = Date.now();
    const answer = readAnswer(input.status, input.body, found);
    const keep = (state, code, more = {}) => makeOnce(`${id}.result`, { state, code, at: now, ended_at: now, ts: null, link: null, ...more });

    if (answer.as === "sent" || answer.as === "drafted") keep(answer.as, null, answer.as === "sent" ? { ts: answer.ts, link: answer.link ?? null } : { link: answer.link });
    if (answer.as === "member_not_sent" || answer.as === "draft_deleted" || answer.as === "draft_sent") {
      const seen = settle(found, now);
      if (answer.as === "member_not_sent" && seen.state === "still_posting") return refuse(409, "still_posting");
      if (seen.state === (answer.as === "member_not_sent" ? "unclear" : "drafted")) makeOnce(`${id}.closed`, { code: answer.as, at: now });
    }
    // "Not sent" needs proof (SL9): no ledger entry, and either the runner had the send and says so, or it can never have it.
    if ((answer.as === "not_sent" || answer.as === "void") && readLedger(id) === null && readResult(id) === null) {
      const voided = makeOnce(`${id}.handed`, { how: "void", at: now, code: answer.code });
      if (!voided && answer.as === "not_sent" && readHanded(id)?.how === "forwarded") keep("not_sent", answer.code);
    }

    const seen = settle(found, now);
    // N4: the runner said it doesn't know, so there is nothing to wait for.
    return answerOf(found, answer.as === "unknown" && seen.state === "still_posting" ? { ...seen, state: "unclear" } : seen);
  });
}

/** SL8: what the runner calls with its own answer, right after its ledger entry. The same call: the first certain answer wins. */
export const recordAnswer = result;

// ------------------------------------------------------------------------------------------------------------------ the read
/**
 * The newest send of each card, leaving out a claim that lost to another one, with `earlier`: the newest older send that went out, may have,
 * or is a standing draft, so a failed second post never hides the first. A card whose newest claim can't be read is left out: claiming for
 * it answers record_unreadable.
 */
export function list() {
  return guarded(() => {
    const now = Date.now();
    const all = names();
    const cards = new Set(all.map((name) => CLAIM_NAME.exec(name)?.[1]).filter(Boolean));
    const records = [];
    for (const cardId of cards) {
      const claims = claimsOf(cardId, all);
      if (claims.length === 0 || claims[0].claim === "unreadable") continue;
      const sends = claims.filter((c) => c.claim !== "unreadable").map(({ claim: found }) => ({ found, seen: settleQuietly(found, now) })).filter((s) => !(s.seen.state === "not_sent" && BEATEN.includes(s.seen.code)));
      if (sends.length === 0) continue;
      const shown = ({ found, seen }) => {
        const { state, code, kind, at, channel_name, link, handoff } = answerOf(found, seen).body;
        // A hand-off message says who it was for by their id, so a window opened later can still hand the card over.
        return { send_id: found.send_id, kind, place: found.place, state, code, at, channel_name, link, handoff, ...(found.hand_send === true ? { person_id: found.person_id } : {}) };
      };
      const earlier = sends.slice(1).find((s) => s.seen.state !== "not_sent");
      records.push({ card_id: cardId, ...shown(sends[0]), ...(earlier ? { earlier: shown(earlier) } : {}) });
    }
    return ok({ records });
  });
}

// ------------------------------------------------------------------------------------------------------------------ how long
/** When a send ended, by its own recorded times, or null while it is open, unclear, a standing draft or unreadable. */
function endedAt(claimed, now) {
  const { state } = settleQuietly(claimed, now);
  if (state !== "sent" && state !== "not_sent") return null;
  const id = claimed.send_id;
  const [outcome, closed, handed] = [readResult(id), readClosed(id), readHanded(id)];
  if (isObject(closed) && (state === "not_sent" || closed.code === "draft_sent")) return closed.at;
  if (isObject(outcome)) return outcome.ended_at;
  return outcome === null && isObject(handed) && handed.how === "void" ? handed.at : null;
}

/** SL16: removes sends that ended over 30 days ago, the claim first and its .id last, so a stop halfway never frees the send_id early. */
export function prune() {
  return guarded(() => {
    const now = Date.now();
    const old = (at) => isTime(at) && now - at > KEEP_MS;
    const removeFacts = (sendId) => {
      for (const kind of KINDS_OF_FILE) drop(factFile(sendId, kind));
    };
    const claimed = new Set();
    let unsure = false;
    const all = names();
    for (const name of all) {
      const m = CLAIM_NAME.exec(name);
      if (!m) continue;
      const found = readClaim(m[1], Number(m[2]));
      if (found === "unreadable") unsure = true;
      if (found === null || found === "unreadable") continue;
      if (old(endedAt(found, now))) {
        fs.rmSync(path.join(recordsDir(), name), { force: true });
        removeFacts(found.send_id);
      } else claimed.add(found.send_id);
    }
    // Leftovers of a stop halfway: a used id with no claim, and temp files. While a claim can't be read, nobody knows whose an id is.
    for (const name of all) {
      const temp = TEMP_NAME.exec(name);
      if (temp && now - Number(temp[1]) > TEMP_KEEP_MS) drop(path.join(recordsDir(), name));
      const sendId = name.endsWith(".id") ? name.slice(0, -3) : "";
      if (unsure || !isId(sendId) || claimed.has(sendId)) continue;
      const id = readSmall(factFile(sendId, "id"), MAX_BYTES);
      if (isObject(id) && old(id.at)) removeFacts(sendId);
    }
    return ok({ ok: true });
  });
}
