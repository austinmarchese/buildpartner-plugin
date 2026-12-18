#!/usr/bin/env node
// Spec 1571 Amendment 1 (B1): PreToolUse hook for the runner's Run now session.
// Usage: node cos-run-now-check.mjs   (no arguments: nothing from the page or the request reaches this hook)
// stdin: the Claude Code PreToolUse hook JSON { hook_event_name, tool_name, tool_input }.
// Run now lists run_plan in --allowedTools, so a call to it never meets a human. This hook lets run_plan through only
// when its input is a plain object whose action is exactly "start" or "finish". consent, any other action and any
// malformed input are refused with one fixed reason, so consent never lands from Run now.
// Every other tool is left to the normal flow (cos-guard, the allow and deny lists): exit 0 with no output.
// Exit 2 blocks the tool call. Unreadable input blocks too.
import { readFileSync, realpathSync } from "node:fs";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";

export const RUN_NOW_DENY_REASON = "cos-run-now-check: Run now only starts and finishes the routine, so this run_plan call was refused. Run it from Claude Code instead.";
const ALLOWED_RUN_PLAN_ACTIONS = new Set(["start", "finish"]);
// run_plan under any server name, so a renamed or second server never slips past.
const RUN_PLAN_RE = /(^|__)run_plan$/;

function deny() {
  try {
    process.stderr.on("error", () => {});
    process.stderr.write(RUN_NOW_DENY_REASON + "\n");
  } catch {
    // A closed or unwritable stderr must not stop the deny from blocking the tool call.
  }
  process.exit(2);
}

/** The verdict for one hook input: true allows (no decision), false refuses. Exported for the tests. */
export function runNowAllows(hook) {
  if (!hook || typeof hook !== "object" || Array.isArray(hook)) return false;
  if (typeof hook.tool_name !== "string" || hook.tool_name === "") return false;
  if (!RUN_PLAN_RE.test(hook.tool_name)) return true;
  const input = hook.tool_input;
  if (input === null || typeof input !== "object" || Array.isArray(input)) return false;
  return typeof input.action === "string" && ALLOWED_RUN_PLAN_ACTIONS.has(input.action);
}

function main() {
  let hook = null;
  try {
    hook = JSON.parse(readFileSync(0, "utf8"));
  } catch {
    deny();
  }
  if (!runNowAllows(hook)) deny();
  process.exit(0);
}

// Tests import this module, so main runs only when this file is the entry point.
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
} else if (basename(process.argv[1] ?? "") === "cos-run-now-check.mjs") {
  // main was not reached even though this file is the hook entry point, so refuse rather than allow.
  deny();
}
