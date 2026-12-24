#!/usr/bin/env node
// Spec 2539-3 "Let AI do it" (LA5): PreToolUse hook, matching every tool, for the job's session.
// Usage: node cos-letai-check.mjs <expected-file>
// stdin: the Claude Code PreToolUse hook JSON { hook_event_name, tool_name, tool_input }.
// The expected file is { "tool": "<the one read tool>", "input": { ... } }, or { "tool": null } for a card-only job.
// Exit 0 allows; exit 2 refuses. Only exit 2 blocks a tool call, any other failing code lets it through, so this program starts out
// refusing: exit 0 happens in one place, after every check has passed.
//
// Allowed: ToolSearch, and one call of the expected read with exactly the expected ids. A refused call does not use up the read.
// For each refusal of a tool call one fixed word goes to <expected-file>.refused: fields, other_id, second_read or other_tool.
// Nothing from the call, the card or the file is ever printed or written.
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, writeSync } from "node:fs";

const DENY_REASON = "cos-letai-check: refused, this job may only read the one conversation its card came from, once.";
const GMAIL_TOOL = "mcp__claude_ai_Gmail__get_thread";
const SLACK_TOOL = "mcp__claude_ai_Slack__slack_read_thread";
const EXPECTED_MAX = 4096;
const STDIN_MAX = 1024 * 1024;
// Under the hook's own timeout: a hook that is killed for time may let the call through.
const DEADLINE_MS = 5000;

const isObject = (v) => !!v && typeof v === "object" && !Array.isArray(v);

// Per read tool: the ids that must be there and equal, with their shape, and the fields that may be there.
// Maps, so a field named "constructor" or "__proto__" is just an unknown field.
const READS = new Map([
  [GMAIL_TOOL, {
    ids: new Map([["threadId", /^[A-Za-z0-9_-]{1,64}$/]]),
    optional: new Map([["messageFormat", (v) => v === "PLAIN_TEXT"]]),
  }],
  [SLACK_TOOL, {
    ids: new Map([["channel_id", /^[CDG][A-Z0-9]{8,12}$/], ["message_ts", /^[0-9]{10}\.[0-9]{6}$/]]),
    optional: new Map([
      ["limit", (v) => Number.isInteger(v) && v >= 1 && v <= 100],
      ["response_format", (v) => v === "concise" || v === "detailed"],
    ]),
  }],
]);

function deny() {
  try {
    process.stderr.on("error", () => {});
    process.stderr.write(DENY_REASON + "\n");
  } catch {
    // An unwritable stderr must not stop the deny from blocking the tool call.
  }
  process.exit(2);
}

process.exitCode = 2;
process.on("uncaughtException", deny);
process.on("unhandledRejection", deny);

/** Appends the fixed word, never through a link and never waiting on a pipe, then refuses. */
function refuse(expectedPath, word) {
  try {
    const flags = constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
    const fd = openSync(expectedPath + ".refused", flags, 0o600);
    if (fstatSync(fd).isFile()) writeSync(fd, word + "\n");
    closeSync(fd);
  } catch {
    // The word is only for the count; the refusal stands without it.
  }
  deny();
}

/** The expected call, or a refusal: the file must be an ordinary file of our own, not a link, small and in exactly its form. */
function readExpected(path) {
  if (!lstatSync(path).isFile()) deny();
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  const stat = fstatSync(fd);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > EXPECTED_MAX) deny();
  if (process.platform !== "win32" && (stat.uid !== process.getuid() || (stat.mode & 0o022) !== 0)) deny();
  const buf = Buffer.alloc(EXPECTED_MAX + 1);
  const length = readSync(fd, buf, 0, buf.length, 0);
  closeSync(fd);
  if (length > EXPECTED_MAX) deny();
  const expected = JSON.parse(buf.toString("utf8", 0, length));
  if (!isObject(expected)) deny();
  const keys = Object.keys(expected).sort().join();
  if (expected.tool === null) {
    if (keys !== "tool") deny();
    return expected;
  }
  const shape = READS.get(expected.tool);
  if (!shape || keys !== "input,tool" || !isObject(expected.input)) deny();
  if (Object.keys(expected.input).sort().join() !== [...shape.ids.keys()].sort().join()) deny();
  for (const [name, pattern] of shape.ids) {
    const value = expected.input[name];
    if (typeof value !== "string" || !pattern.test(value)) deny();
  }
  return expected;
}

function judge(expectedPath, expected, text) {
  const hook = JSON.parse(text);
  if (!isObject(hook) || hook.hook_event_name !== "PreToolUse") deny();
  if (typeof hook.tool_name !== "string" || hook.tool_name === "") deny();
  // ToolSearch only loads the read tool. It is allowed every time and uses nothing up.
  if (hook.tool_name === "ToolSearch") process.exit(0);
  if (expected.tool === null || hook.tool_name !== expected.tool) refuse(expectedPath, "other_tool");

  const shape = READS.get(expected.tool);
  const input = hook.tool_input;
  if (!isObject(input)) refuse(expectedPath, "fields");
  for (const [name, value] of Object.entries(input)) {
    if (shape.ids.has(name)) continue;
    if (!shape.optional.get(name)?.(value)) refuse(expectedPath, "fields");
  }
  for (const name of shape.ids.keys()) {
    if (!Object.hasOwn(input, name) || typeof input[name] !== "string") refuse(expectedPath, "fields");
  }
  for (const name of shape.ids.keys()) {
    if (input[name] !== expected.input[name]) refuse(expectedPath, "other_id");
  }

  // One read per job: the marker is created exclusively, so of two calls at once only one gets it.
  let marker;
  try {
    marker = openSync(expectedPath + ".used", "wx", 0o600);
  } catch (e) {
    if (e?.code === "EEXIST") refuse(expectedPath, "second_read");
    deny();
  }
  closeSync(marker);
  process.exit(0);
}

function main() {
  if (process.argv.length !== 3 || process.argv[2] === "") deny();
  const expectedPath = process.argv[2];
  const expected = readExpected(expectedPath);
  const chunks = [];
  let size = 0;
  setTimeout(deny, DEADLINE_MS);
  process.stdin.on("error", deny);
  process.stdin.on("data", (chunk) => {
    size += chunk.length;
    if (size > STDIN_MAX) deny();
    chunks.push(chunk);
  });
  process.stdin.on("end", () => {
    try {
      judge(expectedPath, expected, Buffer.concat(chunks).toString("utf8"));
    } catch {
      deny();
    }
  });
}

try {
  main();
} catch {
  deny();
}
