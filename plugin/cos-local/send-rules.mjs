// Directive 2539: the pure rules of the local send record (send-record.mjs). No file, no clock, no network: every fact comes in as an argument.
//
// The one thing these tables protect: a message that may have gone out is never called "not sent", because "not sent" is what lets a second
// one go. Whatever isn't known for certain ends as still_posting (too early to say) or unclear (may have posted), and both hold the card.

/** The places of the older post from the window (/v1/send). No setting, file or request adds to them. */
export const PLACES_ON = Object.freeze(["channel"]);
const PLACES = ["channel", "dm", "thread"];
/**
 * The places of a hand-off message (/v1/deliver), which Sam asked for behind cos_hand_to_send. Only the window's server says that a claim is one,
 * while the member has that flag, and the claim keeps it (hand_send), so neither path can ever use the other's claim.
 */
export const HAND_PLACES = Object.freeze([...PLACES]);
const KINDS = ["post", "draft"];

export const SEC = 1000;
/** Confirm to claim: at least 4.5 s (the page's 5 s to undo, less a timer that fires early) and at most 10 minutes. */
export const CLAIM_MIN_MS = 4_500;
export const CLAIM_MAX_MS = 10 * 60 * SEC;
/** Claim to runner: after this nobody takes it, so a claim nobody took is over. */
export const TAKE_MS = 60 * SEC;
/** How long a taken send may still be running. The runner's own worst case is SEND_WORST_CASE_MS (155 s). */
export const POSTING_MS = 210 * SEC;
/** The clock may step back a little between two looks. More than this and the time can't be trusted. */
export const CLOCK_SLACK_MS = 5 * SEC;
export const KEEP_MS = 30 * 24 * 60 * 60 * SEC;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PUBLIC_CHANNEL_RE = /^C[A-Z0-9]{8,12}$/;
/** A channel or a group chat, private ones too. Never a one-to-one chat: that is a "dm". */
const GROUP_RE = /^[CG][A-Z0-9]{8,12}$/;
const CONVERSATION_RE = /^[CDG][A-Z0-9]{8,12}$/;
const USER_RE = /^[UW][A-Z0-9]{2,30}$/;
const TS_RE = /^\d{6,12}\.\d{6}$/;
const SHA_RE = /^[0-9a-f]{64}$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$/;
const CLAIM_KEYS = ["send_id", "card_id", "kind", "place", "channel_id", "channel_name", "thread_ts", "to_user_id", "person_id", "handoff", "after", "message_sha", "confirmed_at"];

export const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
export const isId = (v) => typeof v === "string" && UUID_RE.test(v);
const matches = (re, v) => typeof v === "string" && re.test(v);
const shortText = (v, max) => typeof v === "string" && v.trim() !== "" && v.length <= max && !/[\u0000-\u001f\u007f]/.test(v);

/** A2.1: null when the place, channel_id, thread_ts and to_user_id fit together and the place is on; else "bad_request" or "place_off". */
export function placeRefusal(input, placesOn, hand = false) {
  if (!isObject(input) || !PLACES.includes(input.place)) return "bad_request";
  const { place, channel_id, thread_ts, to_user_id } = input;
  const person = matches(USER_RE, to_user_id);
  const fits =
    place === "channel" ? matches(hand ? GROUP_RE : PUBLIC_CHANNEL_RE, channel_id) && thread_ts === null && person
    : place === "dm" ? channel_id === null && thread_ts === null && person
    : matches(CONVERSATION_RE, channel_id) && matches(TS_RE, thread_ts) && (person || to_user_id === null);
  if (!fits) return "bad_request";
  return placesOn.includes(place) ? null : "place_off";
}

/** A2.1: the same place, channel and thread, and for a direct message the same person. */
export function samePlace(a, b) {
  return a.place === b.place && a.channel_id === b.channel_id && a.thread_ts === b.thread_ts && (a.place !== "dm" || a.to_user_id === b.to_user_id);
}

/** Whether what the runner was asked to send is exactly what was claimed. */
export function sameSend(claim, input) {
  return samePlace(claim, input) && claim.send_id === input.send_id && claim.kind === input.kind && claim.to_user_id === input.to_user_id && claim.message_sha === input.message_sha;
}

/** Null when the claim call's input is whole, else "bad_request" or "place_off". Exactly the 13 keys, so a message text can't ride along. */
export function claimRefusal(input, hand = false) {
  if (!isObject(input) || Object.keys(input).length !== CLAIM_KEYS.length || !CLAIM_KEYS.every((k) => Object.prototype.hasOwnProperty.call(input, k))) return "bad_request";
  if (!isId(input.send_id) || !isId(input.card_id) || !KINDS.includes(input.kind)) return "bad_request";
  if (input.after !== null && !isId(input.after)) return "bad_request";
  if (input.person_id !== null && !shortText(input.person_id, 100)) return "bad_request";
  if (typeof input.handoff !== "boolean" || (input.handoff && input.person_id === null)) return "bad_request";
  if (input.channel_name === null ? input.place === "channel" : !shortText(input.channel_name, 100)) return "bad_request";
  if (!matches(SHA_RE, input.message_sha)) return "bad_request";
  if (!matches(ISO_RE, input.confirmed_at) || !Number.isFinite(Date.parse(input.confirmed_at))) return "bad_request";
  // The older path never made a draft claim. A hand-off message may be one: a place shared with another company takes only a draft.
  return hand ? placeRefusal(input, HAND_PLACES, true) : placeRefusal(input, PLACES_ON);
}

/** SL11: null when Confirm was long enough ago and not too long ago. A Confirm in the future means the clock moved, so it counts as expired. */
export function timeRefusal(confirmedAt, now) {
  const age = now - confirmedAt;
  if (age < -60 * SEC || age > CLAIM_MAX_MS) return "expired";
  return age < CLAIM_MIN_MS ? "too_early" : null;
}

/** H5: the runner may take a claim only within a minute of it. A claim from the future (the clock was set back) is not taken either. */
export const inTakeTime = (claimedAt, now) => now - claimedAt <= TAKE_MS && now - claimedAt >= -CLOCK_SLACK_MS;

/** SL25: Slack's own page for this very channel, or null. It comes from a model's session and a click goes there. */
export function draftLink(link, channelId) {
  if (typeof link !== "string" || typeof channelId !== "string") return null;
  const m = /^https:\/\/app\.slack\.com\/client\/[TE][A-Z0-9]{2,20}\/([A-Z0-9]{2,20})$/.exec(link);
  return m && m[1] === channelId ? link : null;
}

const WORKSPACE = "https:\\/\\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.slack\\.com\\/archives\\/([A-Z0-9]{2,20})";
const PLACE_LINK_RE = new RegExp(`^${WORKSPACE}(?:\\/p\\d{16}(?:\\?thread_ts=\\d{6,12}\\.\\d{6}&cid=[A-Z0-9]{2,20})?)?$`);
/** A hand-off message's own link, or the place its draft is in: Slack's own address for the claimed place, or null. A click goes there. */
export function handLink(link, claim) {
  const m = typeof link === "string" ? PLACE_LINK_RE.exec(link) : null;
  if (!m) return null;
  return claim.place === "dm" ? (m[1].startsWith("D") ? link : null) : m[1] === claim.channel_id ? link : null;
}

// The runner's answers that say "nothing went out", which count only while its ledger holds no entry for the send.
const RUNNER_NOT_SENT = ["not_connected", "external", "timeout", "error", "mismatch", "draft_exists", "not_there"];
// Refusals from before the runner takes a claim. They prove nothing by themselves (H3): the send must still be voidable.
const REFUSALS = ["no_claim", "place_off", "place_not_checked"];
// The only words from an answer that are ever stored. Anything else is kept as "error", so no text can reach the record.
const KNOWN_CODES = [...RUNNER_NOT_SENT, ...REFUSALS, "busy", "runner_stale", "runner_unavailable", "forbidden", "unpaired", "bad_request", "too_big", "not_found", "sign_in_required", "local_not_yet"];

/**
 * What came back from /runner/send, as one of:
 *   { as: "sent", ts } and { as: "drafted", link }   it went out
 *   { as: "not_sent", code }                         the runner says nothing went out: holds only with no ledger entry
 *   { as: "void", code }                             no proof either way: not sent only if the claim can still be voided
 *   { as: "unknown" }                                the runner answered that it doesn't know
 *   { as: "unsure" }                                 anything else
 *   { as: "member_not_sent" }, { as: "draft_deleted" } and { as: "draft_sent" }   the member's own buttons
 */
export function readAnswer(status, body, claim) {
  const code = isObject(body) ? body.code : undefined;
  if (status === 0 && (code === "member_not_sent" || code === "draft_deleted" || (code === "draft_sent" && claim.hand_send === true))) return { as: code };
  if (status !== 200) {
    const word = isObject(body) ? [body.code, body.error].find((w) => typeof w === "string") : undefined;
    return { as: "void", code: word === undefined ? "no_answer" : KNOWN_CODES.includes(word) ? word : "error" };
  }
  if (!isObject(body)) return { as: "unsure" };
  if (code === undefined) {
    if (claim.kind === "post" && typeof body.user_id === "string" && (claim.to_user_id === null || body.user_id === claim.to_user_id) && (body.ts === null || matches(TS_RE, body.ts))) return { as: "sent", ts: body.ts, ...(claim.hand_send ? { link: handLink(body.link, claim) } : {}) };
    if (claim.kind === "draft" && body.drafted === true) return { as: "drafted", link: claim.hand_send ? handLink(body.link, claim) : draftLink(body.link, claim.channel_id) };
    return { as: "unsure" };
  }
  if (RUNNER_NOT_SENT.includes(code)) return { as: "not_sent", code };
  if (REFUSALS.includes(code)) return { as: "void", code };
  return { as: code === "unknown" ? "unknown" : "unsure" };
}

/**
 * SL13 with N4: one send's state from what is on disk.
 *   facts.handed   null | { how: "forwarded" | "void", at, code } | "unreadable"
 *   facts.result   null | { state, code, at, link } | "unreadable"
 *   facts.closed   null | { code, at } | "unreadable"
 *   facts.ledger   null | "started" | "sent" | "unknown" | "mismatch" | "unreadable"
 * Answers { state, code, at, link } with todo: "void" (try to void it) or "keep_sent" (write down what the ledger knows), or nothing to do.
 */
export function stateOf(claim, facts, now) {
  const { handed, result, closed, ledger } = facts;
  // marked: the member called this one not sent, and it turned out sent.
  const is = (state, code = null, at = claim.at, link = null, todo = null) => ({ state, code, at, link, todo, ...(state === "sent" && closed ? { marked: true } : {}) });
  const open = (from) => is(now - from < POSTING_MS ? "still_posting" : "unclear");
  // An entry that says "I don't know" is an answer already. "started", or an entry caught half written, is a run that may still be going.
  const byLedger = () => (ledger === "unknown" || ledger === "mismatch" ? is("unclear") : open(isObject(handed) ? handed.at : claim.at));
  const readable = isObject(result);

  // The runner's own "sent" beats everything, the member's Mark as not sent too.
  if (ledger === "sent" && claim.kind === "post") return readable && result.state === "sent" ? is("sent", null, result.at, result.link) : is("sent", null, claim.at, null, result === null ? "keep_sent" : null);
  if (readable && result.state === "sent") return is("sent", null, result.at, result.link);
  if (handed === "unreadable" || result === "unreadable" || closed === "unreadable") return is("unclear", "record_unreadable");
  // The member sent the draft themselves in Slack and said so: that is a message that went out.
  if (closed && closed.code === "draft_sent") return { ...is("sent", "draft_sent", closed.at, readable ? result.link : null), marked: undefined };
  if (closed) return is("not_sent", closed.code, closed.at);
  if (result && result.state === "drafted") return is("drafted", null, result.at, result.link);
  if (result) return ledger === null ? is("not_sent", result.code, result.at) : byLedger();
  if (handed && handed.how === "void") return ledger === null ? is("not_sent", handed.code, handed.at) : byLedger();
  if (ledger !== null) return byLedger();
  // The ledger isn't fsynced, so a taken send with no entry proves nothing after a power cut.
  if (handed) return open(handed.at);
  return inTakeTime(claim.at, now) ? is("still_posting") : { ...open(claim.at), todo: "void" };
}

/** The codes of a claim that lost to another send of its card: nothing about it is worth showing. */
export const BEATEN = Object.freeze(["still_posting", "may_have_posted", "already_drafted", "already_posted"]);

const facts = (send) => ({ send_id: send.claim.send_id, at: new Date(send.now.at).toISOString(), channel_name: send.claim.channel_name });

/**
 * SL4 with A2.4, N3 and A8.2: whether a card's sends so far allow this new claim. sends: [{ claim, now: stateOf(...) }], newest first.
 * Answers null when they do, else the refusal's body.
 */
export function cardRefusal(input, sends) {
  const going = sends.find((s) => s.now.state === "still_posting");
  if (going) return { code: "still_posting" };
  const unclear = sends.find((s) => s.now.state === "unclear");
  if (unclear) return { code: "may_have_posted", ...facts(unclear) };
  const newest = sends.find((s) => s.now.state !== "not_sent");
  if (!newest) return null;
  const posted = (s) => ({ code: "already_posted", ...facts(s), link: s.now.link });
  // A standing draft holds the card whatever `after` says: the member could still press send on it in Slack.
  const draft = sends.find((s) => s.now.state === "drafted");
  if (draft) return { code: "already_drafted", ...facts(draft), link: draft.now.link };
  if (input.after !== null) return input.after === newest.claim.send_id ? null : posted(newest);
  // The member believes that nothing went out, so even another text waits until they have seen this one.
  if (sends.some((s) => s.now.state === "sent" && s.now.marked)) return posted(newest);
  const same = sends.find((s) => s.now.state === "sent" && s.claim.message_sha === input.message_sha && samePlace(s.claim, input));
  return same ? posted(same) : null;
}
