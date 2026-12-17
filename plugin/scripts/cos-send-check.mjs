#!/usr/bin/env node
// Spec 2251 (S12): PreToolUse hook for the Slack send tool in a runner send run.
// Usage: node cos-send-check.mjs <expected-file>
// stdin: the Claude Code PreToolUse hook JSON { hook_event_name, tool_name, tool_input }.
// The expected file is JSON { channel_id, message } (with optional mode "send") for a send run,
// { mode: "lookup", to_handle } for a lookup run, or { mode: "channels", query } for a channels run.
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
const CHANNEL_ID_RE = /^C[A-Z0-9]{8,12}$/;
const SEND_USER_ID_RE = /^[UW][A-Z0-9]{2,30}$/;
const SEND_MENTION_RE = /^<@([UW][A-Z0-9]{2,30})> /;
export const DENY_REASON = "cos-send-check: refused the Slack tool call because it did not match the approved call for this run.";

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
function claimSlot(expectedPath) {
  let markerFd = -1;
  try {
    markerFd = openSync(expectedPath + ".used", "wx", 0o600);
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
    if (hook.tool_name !== LOOKUP_TOOL) deny();
    const input = hook.tool_input;
    if (!input || typeof input !== "object" || Array.isArray(input)) deny();
    // Amendment 24 G4: lookup input allows only query, response_format and limit.
    for (const key of Object.keys(input)) {
      if (key === "query" || key === "response_format" || key === "limit") continue;
      deny();
    }
    if (typeof input.query !== "string" || input.query !== expected.to_handle) deny();
    if (input.response_format !== undefined && input.response_format !== "concise" && input.response_format !== "detailed") deny();
    if (input.limit !== undefined) {
      if (typeof input.limit !== "number" || !Number.isInteger(input.limit) || input.limit < 1 || input.limit > 20) deny();
    }
    claimSlot(expectedPath);
  }

  if (mode === "channels") {
    if (hook.tool_name !== CHANNELS_TOOL) deny();
    const input = hook.tool_input;
    if (!input || typeof input !== "object" || Array.isArray(input)) deny();
    for (const key of Object.keys(input)) {
      if (key === "query" || key === "channel_types" || key === "response_format" || key === "limit") continue;
      deny();
    }
    if (typeof input.query !== "string" || input.query !== expected.query) deny();
    if (input.channel_types !== "public_channel") deny();
    if (input.response_format !== "concise") deny();
    if (input.limit !== undefined) {
      if (typeof input.limit !== "number" || !Number.isInteger(input.limit) || input.limit < 1 || input.limit > 20) deny();
    }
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

// The runner imports DENY_REASON from this module, so main runs only when this file is the entry point.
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
