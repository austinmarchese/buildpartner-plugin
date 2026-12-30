#!/usr/bin/env node
// Spec 2492: starts a Chief of Staff run on the local runner, so the member's own session never reads the mail.
// Finds or starts the runner, pairs with it server to server, and asks it to start one run.
// Prints exactly one word and exits 0: started, busy or unavailable, or why it was refused (issues 1918 and 1923): company, settings, no-claude, signed-out (issue 2264) or no-git.
// It prints no secret and reads only runner.json.
import { realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ask, ensureRunner, originFor, pairRunner } from "./cos-run-shared.mjs";

const RUN_TIMEOUT_MS = 14_000;

function done(word) {
  process.stdout.write(word + "\n");
  process.exit(0);
}

function isStopped(body) {
  try {
    const j = JSON.parse(body);
    return !!j && j.error === "stopped";
  } catch {
    return false;
  }
}

/** The word for a refused start. A reason this file doesn't know is "unavailable". */
function refusedWord(body) {
  try {
    const { reason } = JSON.parse(body);
    if (["company_hooks_off", "company_hooks_only", "company_plugin_off"].includes(reason)) return "company";
    if (reason === "settings_unreadable") return "settings";
    if (reason === "no_claude") return "no-claude";
    if (reason === "signed_out") return "signed-out";
    if (reason === "no_git") return "no-git";
  } catch {
    // no reason given
  }
  return "unavailable";
}

async function main() {
  const deadline = Date.now() + RUN_TIMEOUT_MS;
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  let rec = null;
  try {
    rec = await ensureRunner(root);
  } catch {
    rec = null;
  }
  if (!rec) return "unavailable";
  let secret = null;
  try {
    secret = await pairRunner(rec);
  } catch {
    secret = null;
  }
  if (!secret) return "unavailable";
  const left = Math.max(1, deadline - Date.now());
  const r = await ask(rec.port, "POST", "/v1/run", {}, { Origin: originFor(root), "X-BP-Runner": "1", Cookie: `bp_runner=${secret}` }, left);
  if (r && r.status === 202) return "started";
  if (r && r.status === 409) return isStopped(r.body) ? "unavailable" : "busy";
  if (r && r.status === 503) return refusedWord(r.body);
  return "unavailable";
}

let direct = false;
try {
  direct = !!process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
} catch {
  // imported
}
if (direct) {
  const guard = setTimeout(() => done("unavailable"), RUN_TIMEOUT_MS);
  main().then(
    (word) => {
      clearTimeout(guard);
      done(word);
    },
    () => {
      clearTimeout(guard);
      done("unavailable");
    },
  );
}
