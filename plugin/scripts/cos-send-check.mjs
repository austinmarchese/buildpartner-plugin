#!/usr/bin/env node
// Spec 2251 (S12): PreToolUse hook for the Slack send tool in a runner send run.
// Usage: node cos-send-check.mjs <expected-file>
// stdin: the Claude Code PreToolUse hook JSON { hook_event_name, tool_name, tool_input }.
// The expected file is JSON { channel_id, message } (with optional mode "send") for a send run,
// { mode: "lookup", to_handle } for a lookup run, { mode: "channels", query } for a channels run,
// { mode: "chats" } for a list of the member's one-to-one chats, or { mode: "draft", chat_id, message } for one saved draft (issue 1877).
// For a hand-off message: { mode: "reads", calls: [{ tool, inputs }] } while the place is looked for (each call once, and only tools that read),
// and { mode: "deliver", kind, input } for the one post or draft the member confirmed.
// Exit 0 allows the tool call; exit 2 blocks it.
// Amendment 14 (S43): the matcher matches every tool. ToolSearch is always allowed and uses no slot.
// Every other tool name is denied except the one approved call for the run's mode.
// A rejection prints one fixed reason and never prints the message text.
import { closeSync, openSync, readFileSync, realpathSync } from "node:fs";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";

const SEND_TOOL = "mcp__claude_ai_Slack__slack_send_message";
const LOOKUP_TOOL = "mcp__claude_ai_Slack__slack_search_users";
const CHANNELS_TOOL = "mcp__claude_ai_Slack__slack_search_channels";
const CHATS_TOOL = "mcp__claude_ai_Slack__slack_list_user_channels";
const DRAFT_TOOL = "mcp__claude_ai_Slack__slack_send_message_draft";
const MEMBERS_TOOL = "mcp__claude_ai_Slack__slack_list_channel_members";
const SEARCH_TOOL = "mcp__claude_ai_Slack__slack_search_public_and_private";
/** The only tools a run that looks for the place may use. None of them can write anything in Slack. */
export const PLACE_READ_TOOLS = Object.freeze([CHATS_TOOL, SEARCH_TOOL, LOOKUP_TOOL, MEMBERS_TOOL]);
const CHANNEL_ID_RE = /^C[A-Z0-9]{8,12}$/;
/** A one-to-one chat. A group chat or a channel has another first letter. */
export const CHAT_ID_RE = /^D[A-Z0-9]{8,12}$/;
const SEND_USER_ID_RE = /^[UW][A-Z0-9]{2,30}$/;
const SEND_MENTION_RE = /^<@([UW][A-Z0-9]{2,30})> /;
export const DENY_REASON = "cos-send-check: refused the Slack tool call because it did not match the approved call for this run.";

// Spec 2539: Slack's connector takes a search in one of two forms, { query } or { keywords, natural_language_query }, depending on the
// account. The check and the runner judge both with the functions below, so they can't disagree about which call was the approved one.
const has = (input, key) => Object.prototype.hasOwnProperty.call(input, key);

/** K3: in the keywords form a word that starts with "-" means "exclude" and a double quote starts a phrase, so such a value can't be searched. */
export function isSearchable(value) {
  return typeof value === "string" && value !== "" && !value.includes('"') && !value.split(/\s+/).some((word) => word.startsWith("-"));
}

/** K1 / K2: the search term is exactly the confirmed value, in one form and never a mix: the query, or one keywords entry holding the value, plain or in one pair of double quotes. */
function searchTermMatches(input, value) {
  if (typeof value !== "string" || value === "") return false;
  if (has(input, "query")) return input.query === value && !has(input, "keywords") && !has(input, "natural_language_query");
  if (!isSearchable(value)) return false;
  if (!Array.isArray(input.keywords) || input.keywords.length !== 1) return false;
  if (input.keywords[0] !== value && input.keywords[0] !== `"${value}"`) return false;
  return !has(input, "natural_language_query") || input.natural_language_query === "" || input.natural_language_query === value;
}

const onlyKeys = (input, keys) => Object.keys(input).every((key) => keys.includes(key));
const isInput = (input) => !!input && typeof input === "object" && !Array.isArray(input);
const limitOk = (limit) => limit === undefined || (typeof limit === "number" && Number.isInteger(limit) && limit >= 1 && limit <= 20);

/** The exact input a lookup run may search people with. Amendment 24 G4: besides the term, only response_format and a limit up to 20. */
export function lookupSearchInputMatches(input, handle) {
  if (!isInput(input) || !onlyKeys(input, ["query", "keywords", "natural_language_query", "response_format", "limit"])) return false;
  if (input.response_format !== undefined && input.response_format !== "concise" && input.response_format !== "detailed") return false;
  return searchTermMatches(input, handle) && limitOk(input.limit);
}

/** The exact input a channels run may search with: the term, public_channel, concise, and an optional limit up to 20. */
export function channelsSearchInputMatches(input, query) {
  if (!isInput(input) || !onlyKeys(input, ["query", "keywords", "natural_language_query", "channel_types", "response_format", "limit"])) return false;
  if (input.channel_types !== "public_channel" || input.response_format !== "concise") return false;
  return searchTermMatches(input, query) && limitOk(input.limit);
}

/** Issue 1877: the one input a chats run may list with. No other key, not even an empty one. */
export const CHATS_INPUT = Object.freeze({ types: "im", exclude_archived: true, limit: 200 });
const exactly = (input, wanted) => isInput(input) && Object.keys(input).length === Object.keys(wanted).length && Object.keys(wanted).every((key) => has(input, key) && input[key] === wanted[key]);
export const chatsInputMatches = (input) => exactly(input, CHATS_INPUT);
/** Issue 1877: the one input a draft run may save: this chat and this text to the byte, and no other key (a thread or a file would change where or what it is). */
export const draftInputMatches = (input, chatId, message) => typeof chatId === "string" && typeof message === "string" && exactly(input, { channel_id: chatId, message });

const sameValue = (a, b) => (Array.isArray(b) ? Array.isArray(a) && a.length === b.length && a.every((v, i) => v === b[i]) : a === b);
const wholeInput = (input, wanted) => isInput(input) && Object.keys(input).length === Object.keys(wanted).length && Object.keys(wanted).every((key) => has(input, key) && sameValue(input[key], wanted[key]));
/** Which approved read this call is, or -1. inputs: the same call in each form that Slack's connector may take. */
export const readCallIndex = (calls, tool, input) => calls.findIndex((c) => c.tool === tool && PLACE_READ_TOOLS.includes(c.tool) && c.inputs.some((wanted) => wholeInput(input, wanted)));

const PLACE_ID_RE = /^[CDGUW][A-Z0-9]{2,30}$/;
const THREAD_TS_RE = /^\d{6,12}\.\d{6}$/;
const deliverTool = (kind) => (kind === "post" ? SEND_TOOL : kind === "draft" ? DRAFT_TOOL : null);
/** What a deliver run may be started with: one kind, one place, one text, and nothing beside them. */
export function deliverExpectedOk(expected) {
  if (!isInput(expected) || !onlyKeys(expected, ["mode", "kind", "input"]) || deliverTool(expected.kind) === null || !isInput(expected.input)) return false;
  const { input } = expected;
  if (!onlyKeys(input, ["channel_id", "message", "thread_ts"]) || typeof input.channel_id !== "string" || !PLACE_ID_RE.test(input.channel_id)) return false;
  if (has(input, "thread_ts") && (typeof input.thread_ts !== "string" || !THREAD_TS_RE.test(input.thread_ts))) return false;
  if (typeof input.message !== "string") return false;
  // One mention at the start at most, and no other angle bracket: those are how Slack writes @channel and hidden links.
  const body = input.message.replace(SEND_MENTION_RE, "");
  return body.trim() !== "" && !/[<>]/.test(body);
}
/** The very call the member confirmed. A post may also say unfurl_app_links: false, which is what Slack does anyway. */
export function deliverInputMatches(input, kind, wanted) {
  if (!isInput(input)) return false;
  if (kind !== "post" || input.unfurl_app_links !== false) return wholeInput(input, wanted);
  const { unfurl_app_links: _same, ...rest } = input;
  return wholeInput(rest, wanted);
}

function deny() {
  try {
    process.stderr.on("error", () => {});
    process.stderr.write(DENY_REASON + "\n");
  } catch {
    // A closed or unwritable stderr must not stop the deny from blocking the tool call.
  }
  process.exit(2);
}

/** S20: at most one allowed call per run. The marker sits next to the expected file and is created exclusively. */
function claimSlot(expectedPath, slot = "") {
  let markerFd = -1;
  try {
    markerFd = openSync(expectedPath + ".used" + slot, "wx", 0o600);
  } catch {
    deny();
  }
  closeSync(markerFd);
  process.exit(0);
}

function main() {
  const expectedPath = process.argv[2];
  if (typeof expectedPath !== "string" || expectedPath === "") deny();
  let expected = null;
  try {
    expected = JSON.parse(readFileSync(expectedPath, "utf8"));
  } catch {
    deny();
  }
  if (!expected || typeof expected !== "object" || Array.isArray(expected)) deny();
  const mode = expected.mode === undefined ? "send" : expected.mode;
  if (mode === "lookup") {
    if (typeof expected.to_handle !== "string" || expected.to_handle === "") deny();
  } else if (mode === "channels") {
    if (typeof expected.query !== "string" || expected.query === "") deny();
  } else if (mode === "chats") {
    if (!exactly(expected, { mode: "chats" })) deny();
  } else if (mode === "draft") {
    if (!exactly(expected, { mode: "draft", chat_id: expected.chat_id, message: expected.message })) deny();
    if (typeof expected.chat_id !== "string" || !CHAT_ID_RE.test(expected.chat_id)) deny();
    if (typeof expected.message !== "string" || expected.message.trim() === "") deny();
  } else if (mode === "reads") {
    if (!onlyKeys(expected, ["mode", "calls"]) || !Array.isArray(expected.calls) || expected.calls.length === 0) deny();
    if (!expected.calls.every((c) => isInput(c) && PLACE_READ_TOOLS.includes(c.tool) && Array.isArray(c.inputs) && c.inputs.length > 0 && c.inputs.every(isInput))) deny();
  } else if (mode === "deliver") {
    if (!deliverExpectedOk(expected)) deny();
  } else if (mode === "send") {
    // S55: the send-mode expected file carries exactly channel_id and message, plus mode when present.
    for (const key of Object.keys(expected)) {
      if (key === "channel_id" || key === "message" || key === "mode") continue;
      deny();
    }
    if (typeof expected.channel_id !== "string" || !CHANNEL_ID_RE.test(expected.channel_id)) deny();
    if (typeof expected.message !== "string") deny();
    const mention = SEND_MENTION_RE.exec(expected.message);
    if (!mention || !SEND_USER_ID_RE.test(mention[1])) deny();
    // Amendment 24 G2: the body after the mention is never empty or whitespace only and holds no angle brackets.
    const body = expected.message.slice(mention[0].length);
    if (body.trim().length === 0 || body.includes("<") || body.includes(">")) deny();
  } else {
    deny();
  }

  let hook = null;
  try {
    hook = JSON.parse(readFileSync(0, "utf8"));
  } catch {
    deny();
  }
  if (!hook || typeof hook !== "object" || Array.isArray(hook)) deny();
  if (typeof hook.tool_name !== "string" || hook.tool_name === "") deny();

  // S43: ToolSearch lets deferred MCP tools load. It is allowed in both modes, every time, and never uses the slot.
  if (hook.tool_name === "ToolSearch") process.exit(0);

  if (mode === "lookup") {
    if (hook.tool_name !== LOOKUP_TOOL || !lookupSearchInputMatches(hook.tool_input, expected.to_handle)) deny();
    claimSlot(expectedPath);
  }

  if (mode === "channels") {
    if (hook.tool_name !== CHANNELS_TOOL || !channelsSearchInputMatches(hook.tool_input, expected.query)) deny();
    claimSlot(expectedPath);
  }

  if (mode === "chats") {
    if (hook.tool_name !== CHATS_TOOL || !chatsInputMatches(hook.tool_input)) deny();
    claimSlot(expectedPath);
  }

  if (mode === "draft") {
    if (hook.tool_name !== DRAFT_TOOL || !draftInputMatches(hook.tool_input, expected.chat_id, expected.message)) deny();
    claimSlot(expectedPath);
  }

  if (mode === "reads") {
    const at = readCallIndex(expected.calls, hook.tool_name, hook.tool_input);
    if (at < 0) deny();
    claimSlot(expectedPath, `.${at}`);
  }

  if (mode === "deliver") {
    if (hook.tool_name !== deliverTool(expected.kind) || !deliverInputMatches(hook.tool_input, expected.kind, expected.input)) deny();
    claimSlot(expectedPath);
  }

  if (hook.tool_name !== SEND_TOOL) deny();

  const input = hook.tool_input;
  if (!input || typeof input !== "object" || Array.isArray(input)) deny();
  if (typeof input.channel_id !== "string" || input.channel_id !== expected.channel_id) deny();
  if (typeof input.message !== "string" || input.message !== expected.message) deny();
  for (const key of Object.keys(input)) {
    if (key === "channel_id" || key === "message") continue;
    if (key === "unfurl_app_links" && input.unfurl_app_links === false) continue;
    deny();
  }

  // A denied call returns above and never reaches this slot.
  claimSlot(expectedPath);
}

// The runner imports from this module, so main runs only when this file is the entry point.
// S27: compare real paths on both sides so a symlink still runs main, and never exit 0 when an expected-file argument was passed.
function isEntryPoint() {
  try {
    if (typeof process.argv[1] !== "string" || process.argv[1] === "") return false;
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) {
  try {
    main();
  } catch {
    deny();
  }
} else if (basename(process.argv[1] ?? "") === "cos-send-check.mjs") {
  // S28: main was not reached even though this file is the hook entry point, so refuse rather than allow.
  // Importing this module from another script never exits the importer.
  deny();
}
