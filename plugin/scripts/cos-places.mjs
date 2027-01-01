// Where a hand-off message goes (cos_hand_to_send). Pure functions: no file, no network, no clock.
//
// The runner asks Slack through fixed read calls and gives what the tools answered to the functions here. Nothing that Claude says is ever read,
// and text found in Slack only decides which of the member's own places are put forward. The member picks one, reads it and presses.
// Any answer without the recorded form gives null, which reads as "we couldn't look", never as "nothing there".

const PLACE_ID_RE = /^[CDG][A-Z0-9]{8,12}$/;
const USER_ID_RE = /^[UW][A-Z0-9]{2,30}$/;
const TS_RE = /^\d{6,12}\.\d{6}$/;
const LIST_LIMIT = 200;
const SEARCH_LIMIT = 20;
const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

/** Names that look the same are the same name: width and accent forms, invisible characters, spaces and case don't count. */
export const nameKey = (name) => String(name).replace(/\p{Default_Ignorable_Code_Point}/gu, "").normalize("NFKC").replace(/\s+/g, " ").trim().toLowerCase();

const asDoc = (source) => {
  try {
    const v = JSON.parse(source);
    return isObject(v) ? v : null;
  } catch {
    return null;
  }
};
const linesOf = (source, key) => {
  const doc = asDoc(source);
  if (doc && typeof doc[key] !== "string") return null;
  return (doc ? doc[key] : String(source || "")).split("\n").map((raw) => raw.trimEnd());
};

// ------------------------------------------------------------------------------------------------------------------ what Slack answered
/**
 * Every place in the list tool's answer: { places: [{ id, type, name, shared, user_id }], more }. type is public, private, group or dm.
 * A topic may hold anything, a heading or a line that looks like a field too, so a place with two IDs or types is left out, and one that says
 * "Slack Connect" anywhere but for a plain No counts as shared. more: there are places that aren't in here.
 */
export function placesOf(source) {
  const lines = linesOf(source, "result");
  if (!lines) return null;
  const at = lines.findIndex((l) => l.trim() !== "");
  const head = /^## My Channels \(showing (\d{1,6})(?: of (\d{1,6}) total|, more results available)\)$/.exec(at < 0 ? "" : lines[at].trim());
  if (!head) return null;
  const shown = Number(head[1]);
  // An entry is a heading with its ID right under it. Any other heading is text in a topic.
  // An ID outside every entry belongs to a heading that can't be read. Then the count proves nothing, so there is no answer.
  // closedOnly: an entry ends with its Archived line, after the topic, so one that starts before that line is text in a topic too.
  const entriesOf = (closedOnly) => {
    const blocks = [];
    let open = false;
    let lost = false;
    lines.slice(at + 1).forEach((line, i, rest) => {
      const title = /^### ([^\n]+)$/.exec(line);
      if (title && /^- \*\*ID:\*\*/.test(rest[i + 1] ?? "") && !(closedOnly && open)) {
        blocks.push({ title: title[1].trim(), fields: [] });
        open = true;
        return;
      }
      const field = /^- \*\*([^*]+):\*\*\s*(.*)$/.exec(line);
      if (!field) return;
      if (field[1].trim() === "ID" && !open) lost = true;
      if (!blocks.length) return;
      blocks[blocks.length - 1].fields.push([field[1].trim(), field[2].trim()]);
      if (field[1].trim() === "Archived") open = false;
    });
    return lost ? null : blocks;
  };
  let blocks = entriesOf(false);
  if (blocks && blocks.length > shown) blocks = entriesOf(true);
  // Still too many: a topic holds a whole entry, end line included, and nobody can say which one is real.
  if (!blocks || blocks.length > shown) return null;
  const places = [];
  const seen = new Set();
  const twice = new Set();
  for (const { title, fields } of blocks) {
    const all = (key) => fields.filter(([k]) => k === key).map(([, v]) => v);
    const [ids, types, users] = [all("ID"), all("Type"), all("User ID")];
    if (ids.length !== 1 || types.length !== 1 || !PLACE_ID_RE.test(ids[0])) continue;
    const id = ids[0];
    if (seen.has(id)) twice.add(id);
    seen.add(id);
    const shared = fields.some(([k, v]) => k === "Slack Connect" && !/^no\b/i.test(v));
    const type = { "Public Channel": "public", "Private Channel": "private", "Group DM": "group", "Direct Message": "dm" }[types[0]];
    if (!type || (type === "dm") !== id.startsWith("D")) continue;
    if (type === "dm") {
      const who = /^DM with (.+)$/.exec(title);
      if (!who || users.length !== 1 || !USER_ID_RE.test(users[0])) continue;
      places.push({ id, type, name: who[1], shared, user_id: users[0] });
    } else if (type === "group") {
      if (all("Members").length > 1) continue;
      // Only a line above the first field a person can edit is Slack's own: Topic, Purpose or any other text field can hold one too.
      const fixed = new Set(["ID", "Type", "User ID", "Members", "Archived", "Slack Connect"]);
      const textAt = fields.findIndex(([k]) => !fixed.has(k));
      const members = (textAt < 0 ? fields : fields.slice(0, textAt)).find(([k]) => k === "Members")?.[1] ?? "";
      const names = [...members.matchAll(/@([^\s,]+)/g)].map((m) => m[1]);
      places.push({ id, type, name: names.length ? names.join(", ").slice(0, 100) : "a group chat", shared, user_id: null });
    } else {
      const name = /^#(\S+)$/.exec(title);
      if (name && name[1].length <= 80) places.push({ id, type, name: name[1], shared, user_id: null });
    }
  }
  const sure = places.filter((p) => !twice.has(p.id));
  return { places: sure, more: shown !== Number(head[2]) || shown >= LIST_LIMIT || sure.length !== shown };
}

/** The messages in a search's answer, best first: { channel_id, ts, thread_ts, text }, or null. thread_ts is the message its thread hangs under. */
export function messagesOf(source) {
  const lines = linesOf(source, "results");
  if (!lines) return null;
  const said = lines.filter((l) => l.trim() !== "");
  if (said.length === 2 && said[0].startsWith("# Search Results for:") && said[1].trim() === "No results found.") return [];
  const header = lines.findIndex((l) => /^## Messages \(\d{1,6} results?\)$/.test(l));
  if (header < 0) return null;
  const found = [];
  let cur = null;
  for (const line of lines.slice(header + 1)) {
    // A message's own lines all start with ">", so none of them can pass for a header.
    if (/^### Result \d+ of \d+$/.test(line)) found.push((cur = { text: [] }));
    else if (!cur) continue;
    else if (line.startsWith(">")) cur.text.push(line.slice(1).trim());
    else if (/^Channel: /.test(line)) cur.channel_id = / \(ID: ([A-Z0-9]+)\)$/.exec(line)?.[1];
    else if (/^Message_ts: /.test(line)) cur.ts = line.slice(12).trim();
    else if (/^Permalink: /.test(line)) cur.thread_ts = /[?&]thread_ts=(\d+\.\d+)/.exec(line)?.[1];
  }
  return found
    .filter((m) => PLACE_ID_RE.test(m.channel_id ?? "") && TS_RE.test(m.ts ?? ""))
    .map((m) => ({ channel_id: m.channel_id, ts: m.ts, thread_ts: TS_RE.test(m.thread_ts ?? "") ? m.thread_ts : m.ts, text: m.text.join("\n") }));
}

/** A channel's members: { ids, whole }, or null. whole only when Slack says that this page is the last and every line was read. */
export function membersOf(source) {
  const doc = asDoc(source);
  const lines = linesOf(source, "members");
  const head = /^# Channel Members \((\d{1,6})\)$/.exec((lines?.find((l) => l.trim() !== "") ?? "").trim());
  if (!head) return null;
  const ids = lines.map((l) => l.trim()).filter((l) => USER_ID_RE.test(l));
  const end = doc && typeof doc.pagination_info === "string" ? /^No more members/i.test(doc.pagination_info.trim()) : false;
  return { ids, whole: end && ids.length === Number(head[1]) };
}

// ------------------------------------------------------------------------------------------------------------------ what to ask Slack
const TOOL = "mcp__claude_ai_Slack__slack_";
export const LIST_TOOL = `${TOOL}list_user_channels`;
export const SEARCH_TOOL = `${TOOL}search_public_and_private`;
export const USERS_TOOL = `${TOOL}search_users`;
export const MEMBERS_TOOL = `${TOOL}list_channel_members`;

/** One search in both of the connector's forms: with a keywords field, or with one query field. */
const search = (keywords, filters) => {
  const rest = { include_context: false, content_types: "messages", limit: SEARCH_LIMIT };
  return [
    { keywords, ...(filters ? { filters } : {}), natural_language_query: "", ...rest },
    { query: [...keywords, ...(filters ? [filters] : [])].join(" "), ...rest },
  ];
};

const COMMON = new Set("a about after again all also an and any are ask at back be before but by can card check claude confirm do does done finish fix follow for from get give go has have he her him his how if in into is it its let look make me message more my need new next no not now of off on one or our out over please question read reply review see send set she should so some start still than that the their them then there these they thing this to today tomorrow up update us use was we week what when where which who will with work write you your".split(" "));
/** The two or three words of a card's title that say what it is about, or none: one common word would find anything. */
export function topicWords(title, person) {
  const theirs = new Set(nameKey(person).split(" "));
  const words = [];
  for (const raw of String(title).normalize("NFKC").split(/[^\p{L}\p{N}]+/u)) {
    const w = raw.toLowerCase();
    if (w.length < 3 || COMMON.has(w) || theirs.has(w) || words.some((x) => x.toLowerCase() === w)) continue;
    words.push(raw);
  }
  return words.length >= 2 ? words.slice(0, 3) : [];
}

export function firstReads({ name, title }) {
  const words = topicWords(title, name);
  return [
    { key: "list", tool: LIST_TOOL, inputs: [{ types: "public_channel,private_channel,im,mpim", exclude_archived: true, limit: LIST_LIMIT }] },
    ...(words.length ? [{ key: "topic", tool: SEARCH_TOOL, inputs: search(words) }] : []),
  ];
}
export const personRead = (name) => ({ key: "users", tool: USERS_TOOL, inputs: [{ keywords: [/\s/.test(name) ? `"${name}"` : name], natural_language_query: "" }, { query: name }] });
export const historyRead = (userId) => ({ key: "history", tool: SEARCH_TOOL, inputs: search([], `from:me with:<@${userId}>`) });
export const membersRead = (channelId) => ({ key: `members:${channelId}`, tool: MEMBERS_TOOL, inputs: [{ channel_id: channelId, response_format: "ids_only" }] });

// ------------------------------------------------------------------------------------------------------------------ who, and where
/** The one-to-one chats whose name is this one, or begins with it when it is one word. Never the other way round: a chat called "Jordan" need not be "Jordan Reyes". */
export function chatsWith(places, name) {
  const asked = nameKey(name);
  return places.filter((p) => p.type === "dm" && calledSo(p.name, asked));
}
/** Whether somebody with this full name may be meant by what was asked: the same name, or the one word asked is their first name. */
export const calledSo = (full, asked) => asked !== "" && (nameKey(full) === asked || (!asked.includes(" ") && nameKey(full).split(" ")[0] === asked));

/** The channels whose members are worth a look: where the card came from, then where its subject came up. */
export function toCheck({ places, source, topic }) {
  const open = new Map(places.map((p) => [p.id, p]));
  const ids = [source?.id, ...(topic ?? []).map((m) => m.channel_id)].filter((id) => id && open.has(id) && open.get(id).type !== "dm");
  return [...new Set(ids)].slice(0, 3);
}

const talkedIn = (history) => {
  const talked = new Map();
  for (const m of history ?? []) talked.set(m.channel_id, (talked.get(m.channel_id) ?? 0) + 1);
  return talked;
};
/** The channels with the most messages with this person whose members weren't asked for yet. They may have left one since. */
export function toCheckLater({ places, history, asked }) {
  const open = new Map(places.map((p) => [p.id, p]));
  const size = { dm: 0, group: 1, private: 2, public: 3 };
  return [...talkedIn(history)].filter(([id]) => open.has(id) && open.get(id).type !== "dm" && !asked.includes(id)).sort((a, b) => b[1] - a[1] || size[open.get(a[0]).type] - size[open.get(b[0]).type]).slice(0, 3).map(([id]) => id);
}
/** The card came from Slack and not from an open channel, or its place can't be told: nothing more public is put forward. */
export const isClosed = ({ places, source, fromSlack }) => fromSlack && places.find((p) => p.id === source?.id)?.type !== "public";

/**
 * The places for one message, the best first: { offers, suggested }. suggested is how many at the start are put forward, the rest are to pick from.
 *   person  { user_id, name }       source  { id, ts } | null, the Slack thread the card came from
 *   topic, history  messagesOf(...) or null      members  Map(channel id -> membersOf(...) or null)
 * fromSlack: the card came from Slack, also when its place can't be told. Unless that place is an open channel, only the same place and the
 * person's own chat are put forward, and every other place carries a word of caution.
 */
export function rankPlaces({ places, person, source, fromSlack, topic, history, members }) {
  const byId = new Map(places.map((p) => [p.id, p]));
  const talked = talkedIn(history);
  /** true or false when it is known whether they are in this place, else null. Old messages don't tell: people leave. */
  const isIn = (p) => {
    if (p.type === "dm") return p.user_id === person.user_id;
    const seen = members.get(p.id);
    if (seen?.ids.includes(person.user_id)) return true;
    return seen?.whole ? false : null;
  };
  const from = source ? byId.get(source.id) ?? null : null;
  const closed = isClosed({ places, source, fromSlack });
  const theirChat = (p) => p.type === "dm" && p.user_id === person.user_id;
  const offer = (p, why, ts = null) => ({
    place: ts ? "thread" : p.type === "dm" ? "dm" : "channel",
    id: p.id, thread_ts: ts, to_user_id: person.user_id, type: p.type, name: p.name, shared: p.shared,
    kind: p.shared ? "draft" : "post",
    why, inside: isIn(p), people: p.type === "dm" ? null : members.get(p.id)?.whole ? members.get(p.id).ids.length : null,
    caution: closed && p.id !== source?.id && !theirChat(p),
  });
  const offers = [];
  const add = (o) => { if (!offers.some((x) => x.id === o.id && x.thread_ts === o.thread_ts)) offers.push(o); };
  // A one-to-one chat with somebody else is never a place for this message, even when the card came from there.
  const possible = (p) => p.type !== "dm" || theirChat(p);

  if (from && possible(from) && isIn(from) !== false) add(offer(from, "source", source.ts));
  if (!closed) {
    const about = (topic ?? []).find((m) => { const p = byId.get(m.channel_id); return p && possible(p) && (isIn(p) ?? talked.has(p.id)) && !(source && m.channel_id === source.id && m.thread_ts === source.ts); });
    if (about) add(offer(byId.get(about.channel_id), "topic", about.thread_ts));
    // The most messages wins. As many in two places: the smaller audience, their own chat first.
    const size = { dm: 0, group: 1, private: 2, public: 3 };
    const most = [...talked].map(([id, n]) => ({ p: byId.get(id), n })).filter(({ p }) => p && possible(p) && isIn(p) !== false).sort((a, b) => b.n - a.n || size[a.p.type] - size[b.p.type])[0];
    if (most) add(offer(most.p, "most"));
  }
  const chat = places.find(theirChat);
  if (chat) add(offer(chat, "chat"));
  // No open chat yet: Slack opens one with the first message. Whether they are at another company isn't known then, and Slack refuses if so.
  else add({ place: "dm", id: null, thread_ts: null, to_user_id: person.user_id, type: "dm", name: person.name, shared: false, kind: "post", why: "chat", inside: true, people: null, caution: false });
  const suggested = offers.length;
  // The rest, to pick from. A place they are known not to be in would tell them nothing.
  if (from && possible(from) && isIn(from) !== false) add(offer(from, "other"));
  for (const p of places) if (possible(p) && isIn(p) !== false) add(offer(p, "other"));
  return { offers, suggested };
}
