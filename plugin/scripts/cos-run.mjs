#!/usr/bin/env node
// Spec 2492: starts a Chief of Staff run on the local runner, so the member's own session never reads the mail.
// Finds or starts the runner, pairs with it server to server, and asks it to start one run.
// Prints exactly one word and exits 0: started, busy or unavailable. It prints no secret and reads only runner.json.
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
