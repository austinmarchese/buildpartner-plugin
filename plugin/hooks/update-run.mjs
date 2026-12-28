// The hourly plugin update where there is no sh: Windows without Git (issue 2154). plugin-update.mjs starts this
// detached and hidden. It does what updateCommand()'s sh text does, and starts every claude by its full path with
// a list of arguments, never through a shell: the member's project folder is not trusted.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { killTree, startable } from "../scripts/cos-win.mjs";
import { STEPS } from "./update-plan.mjs";

const LIMIT_MS = 5 * 60 * 1000;
// A full drive or UNC path. Anything else on PATH would be looked for from the current folder.
const FULL = /^([A-Za-z]:[\\/]|[\\/]{2}[^\\/])/;

/** The claude to start: the first one on PATH, else the first candidate that is there. Null when there is none. */
export function findClaude({ candidates, platform = process.platform, env = process.env, exists = fs.existsSync }) {
  const win = platform === "win32";
  const P = win ? path.win32 : path.posix;
  const onPath = String(env.PATH || "")
    .split(win ? ";" : ":")
    .map((d) => d.replace(/^"(.*)"$/, "$1"))
    .filter((d) => (win ? FULL.test(d) : P.isAbsolute(d)))
    .flatMap((d) => [P.join(d, "claude.exe"), P.join(d, "claude.cmd")]);
  for (const file of [...onPath, ...candidates.filter((c) => P.isAbsolute(c))]) {
    const found = exists(file) ? startable(file, exists) : null;
    if (found) return found;
  }
  return null;
}

/** One claude command. Resolves to what it printed when `read`; a failure of any kind resolves too. */
function ask(claude, args, read) {
  return new Promise((resolve) => {
    let out = "";
    let limit;
    const done = () => {
      clearTimeout(limit);
      resolve(out);
    };
    try {
      const child = spawn(claude, args, { stdio: ["ignore", read ? "pipe" : "ignore", "ignore"], windowsHide: true, timeout: LIMIT_MS, cwd: os.homedir() });
      // A moment before Node's own limit, which would stop claude alone and leave what it started running.
      limit = setTimeout(() => killTree(child), LIMIT_MS - 2000);
      child.stdout?.on("data", (b) => (out += b));
      child.on("error", done);
      child.on("close", done);
      // Something claude left running can hold the output open: don't wait for it.
      child.on("exit", () => {
        clearTimeout(limit);
        setTimeout(() => {
          child.stdout?.destroy();
          done();
        }, 2000).unref();
      });
    } catch {
      done();
    }
  });
}

async function installed(claude, ids) {
  for (const id of ids) if ((await ask(claude, ["plugin", "list"], true)).includes(id)) return true;
  return false;
}

async function runSteps(claude, steps) {
  for (const step of steps) {
    if (step.run) await ask(claude, step.run.split(" "), false);
    else if (await installed(claude, step.has)) await runSteps(claude, step.steps);
  }
}

async function main() {
  const { candidates, mark, lock, word } = JSON.parse(process.argv[2]);
  // Removes the lock only while it is still ours: a later session may have taken it over.
  const giveBack = () => {
    try {
      if (fs.readFileSync(lock, "utf8") === word) fs.unlinkSync(lock);
    } catch {
      // Already gone, or it counts as old in 5 minutes.
    }
  };
  let claude = null;
  try {
    claude = findClaude({ candidates });
    // The check is noted only once a claude is found, so without one the next session start looks again.
    if (claude) fs.writeFileSync(mark, "1");
  } catch {
    // Not noted: no step runs, or every session start would ask again.
    claude = null;
  }
  giveBack();
  if (claude) await runSteps(claude, STEPS);
}

// Only when started as a program: importing the file runs nothing.
if (path.basename(process.argv[1] || "") === "update-run.mjs") main().catch(() => {});
