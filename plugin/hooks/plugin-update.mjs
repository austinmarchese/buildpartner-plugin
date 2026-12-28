import fs from "fs";
import os from "os";
import { randomUUID } from "crypto";
import { spawn, spawnSync } from "child_process";
import { fileURLToPath } from "url";
import { BP_DIR, ensureDir } from "./_util.mjs";
import { claudeCandidates, newestFirst, updateCommand } from "./update-plan.mjs";

const THROTTLE_MS = 60 * 60 * 1000; // 1 hour
const THROTTLE_FILE = `${BP_DIR}/last-update-check`;
// A member who wants to pin their version (e.g. a client-work machine) creates
// this file. While it exists the plugin never updates itself; they update by
// hand with `claude plugin marketplace update buildpartner` then
// `claude plugin update buildpartner@buildpartner`. Delete it to resume.
const PIN_FILE = `${BP_DIR}/no-auto-update`;
// Held from just before the sh text starts until it has noted the check, so two
// sessions that start together ask once.
const LOCK_FILE = `${BP_DIR}/update-check.lock`;
const LOCK_MS = 5 * 60 * 1000; // 5 minutes
// Written into our lock, so that only its owner removes it.
const WORD = randomUUID();

const checkedLately = () => fs.existsSync(THROTTLE_FILE) && Date.now() - fs.statSync(THROTTLE_FILE).mtimeMs < THROTTLE_MS;

// "ours", "theirs" (another session is asking), or "none": the lock can't be
// made or an old one can't be removed, and then the update goes on without it.
function takeLock() {
  const make = () => {
    try {
      const fd = fs.openSync(LOCK_FILE, "wx");
      try {
        fs.writeSync(fd, WORD);
      } finally {
        fs.closeSync(fd);
      }
      return "ours";
    } catch (e) {
      return e.code === "EEXIST" ? "theirs" : "none";
    }
  };
  const first = make();
  if (first !== "theirs") return first;
  try {
    // Older than that is a session that crashed. More than 10 seconds ahead is a clock that was moved.
    const age = Date.now() - fs.lstatSync(LOCK_FILE).mtimeMs;
    if (age <= LOCK_MS && age >= -10_000) return "theirs";
    fs.unlinkSync(LOCK_FILE);
  } catch (e) {
    if (e.code !== "ENOENT") return "none";
  }
  return make();
}

let locked = false;
function giveBack() {
  if (!locked) return;
  locked = false;
  try {
    // Not ours any more when another session took over an old one.
    if (fs.readFileSync(LOCK_FILE, "utf8") === WORD) fs.unlinkSync(LOCK_FILE);
  } catch {
    // Already gone, or it counts as old in 5 minutes.
  }
}

try {
  if (fs.existsSync(PIN_FILE)) process.exit(0);

  if (checkedLately()) process.exit(0);

  ensureDir();

  // Spawn detached background update.
  //
  // update-plan.mjs builds the command. Team and dev plugins are updated only
  // when already installed (grep-gated), never added, so a non-org install
  // stays byte-identical. Our steps are independent: a failing marketplace
  // never skips the plugin update.
  //
  // `claude` is resolved rather than trusted to be on PATH. A Claude Code
  // started from the Claude Desktop app does not get the member's shell PATH,
  // and a Desktop-only Mac keeps its own copy under Application Support.
  // update-plan.mjs lists those places. If none exists, do nothing: the hook
  // must never fail a session.
  const win = process.platform === "win32";
  // PowerShell on Windows gives no HOME.
  const home = process.env.HOME || (win ? os.homedir() : "");
  let desktopVersions = [];
  const desktopBuilds = {};
  if (process.platform === "darwin") {
    const root = `${home}/Library/Application Support/Claude/claude-code`;
    try {
      desktopVersions = fs.readdirSync(root);
    } catch {
      desktopVersions = [];
    }
    for (const v of newestFirst(desktopVersions)) {
      try {
        desktopBuilds[v] = fs.readdirSync(`${root}/${v}`);
      } catch {
        // No builds known for this version; only its legacy path is tried.
      }
    }
  }
  const desktop = [];
  let shExe;
  if (win) {
    // Git's sh by its full path. A program named without its folder is looked for in the member's project first.
    shExe = String(process.env.PATH || "")
      .split(";")
      .map((d) => d.replace(/^"(.*)"$/, "$1"))
      .filter((d) => /^([A-Za-z]:[\\/]|[\\/]{2}[^\\/])/.test(d))
      .map((d) => `${d.replace(/[\\/]+$/, "")}\\sh.exe`)
      .find((f) => fs.existsSync(f));
    // Loaded here, so no other computer's update depends on it.
    const { windowsDesktopRoots } = await import("../scripts/cos-win.mjs");
    for (const root of windowsDesktopRoots()) {
      try {
        desktop.push({ root, versions: fs.readdirSync(root) });
      } catch {
        // The desktop app isn't installed that way.
      }
    }
  }
  const lock = takeLock();
  if (lock === "theirs") process.exit(0);
  locked = lock === "ours";
  // Another session may have noted its check and given its lock back in between.
  if (checkedLately()) {
    giveBack();
    process.exit(0);
  }
  const candidates = claudeCandidates({ home, platform: process.platform, desktopVersions, desktopBuilds, desktop });
  // windowsHide: a console window would flash on Windows.
  const how = { stdio: "ignore", windowsHide: true };
  // sh runs where the session is, so a plugin installed for this project only is updated too. Without a full
  // path on Windows it's started from the home folder, never the member's project.
  const shHow = win && !shExe ? { ...how, cwd: os.homedir() } : how;
  const runnerHow = { ...how, cwd: os.homedir() };
  // The command records the check only once a claude is found, so without one
  // the next session start looks again at once.
  const sh = [shExe || "sh", ["-c", updateCommand(candidates, THROTTLE_FILE, locked ? LOCK_FILE : undefined)]];
  // Windows without Git has no sh to start: update-run.mjs does the same steps (issue 2154).
  const noSh = (e) => win && e.code === "ENOENT";
  const runner = () => [
    process.execPath,
    [
      fileURLToPath(new URL("./update-run.mjs", import.meta.url)),
      // Windows starts no file without an extension, so a plain `claude` is no claude here.
      JSON.stringify({ candidates: candidates.filter((c) => !/\/claude$/.test(c)), mark: THROTTLE_FILE, lock: LOCK_FILE, word: WORD }),
    ],
  ];
  // Test seam: BP_UPDATE_WAIT=1 waits for the child so a test can read its log.
  if (process.env.BP_UPDATE_WAIT === "1") {
    let { error } = spawnSync(...sh, shHow);
    if (error && noSh(error)) ({ error } = spawnSync(...runner(), runnerHow));
    if (error) giveBack();
    process.exit(0);
  }
  const start = (what, options, failed) => {
    const child = spawn(...what, { detached: true, ...options });
    // No such program on this computer: Node says so here, not by throwing.
    child.on("error", failed);
    child.unref();
  };
  start(sh, shHow, (e) => {
    try {
      if (noSh(e)) start(runner(), runnerHow, giveBack);
      else giveBack();
    } catch {
      giveBack();
    }
  });
} catch {
  giveBack();
  // never crash
}
