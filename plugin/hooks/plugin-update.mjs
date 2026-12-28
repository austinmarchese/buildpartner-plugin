import fs from "fs";
import { spawn, spawnSync } from "child_process";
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

const checkedLately = () => fs.existsSync(THROTTLE_FILE) && Date.now() - fs.statSync(THROTTLE_FILE).mtimeMs < THROTTLE_MS;

// "ours", "theirs" (another session is asking), or "none": the lock can't be
// made or an old one can't be removed, and then the update goes on without it.
function takeLock() {
  const make = () => {
    try {
      fs.closeSync(fs.openSync(LOCK_FILE, "wx"));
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
    fs.unlinkSync(LOCK_FILE);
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
  const home = process.env.HOME || "";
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
  if (process.platform === "win32") {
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
  // The command records the check only once a claude is found, so without one
  // the next session start looks again at once.
  const cmd = updateCommand(
    claudeCandidates({ home, platform: process.platform, desktopVersions, desktopBuilds, desktop }),
    THROTTLE_FILE,
    locked ? LOCK_FILE : undefined,
  );
  // Test seam: BP_UPDATE_WAIT=1 waits for the child so a test can read its log.
  if (process.env.BP_UPDATE_WAIT === "1") {
    // windowsHide: a console window would flash on Windows.
    if (spawnSync("sh", ["-c", cmd], { stdio: "ignore", windowsHide: true }).error) giveBack();
    process.exit(0);
  }
  const child = spawn("sh", ["-c", cmd], {
    detached: true,
    stdio: "ignore",
    // windowsHide: a console window would flash on Windows.
    windowsHide: true,
  });
  // No sh on this computer: Node says so here, not by throwing.
  child.on("error", giveBack);
  child.unref();
} catch {
  giveBack();
  // never crash
}
