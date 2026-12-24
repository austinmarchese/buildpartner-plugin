// L-P1 (P6): --mark-ok. Every file write for the Dock gate lives here, as the Dock app's writes live in cos-app-make.mjs.
import { chmodSync, mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * P6: --mark-ok records that the gate said yes and the window opened. The Dock app tests this file's age (under 7 days) before it
 * launches anything, so a plan that has lapsed stops opening a signed-in window from the Dock. For a list kept on this Mac no gate is asked, and
 * cos-app.mjs renews the mark on each open (issue 1924). It runs no tool and makes no network call.
 * Prints MARKED, or FAILED mark-failed.
 */
export function markOk() {
  try {
    const dir = join(homedir(), ".buildpartner", "cos");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, "app-ok");
    writeFileSync(file, new Date().toISOString() + "\n", { mode: 0o600 });
    chmodSync(file, 0o600);
    const now = new Date();
    utimesSync(file, now, now);
    return "MARKED";
  } catch {
    return "FAILED mark-failed";
  }
}
