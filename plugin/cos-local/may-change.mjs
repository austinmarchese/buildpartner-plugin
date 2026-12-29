// Directive 2671: who may change the member's Chief of Staff through cos_change. This one file decides, once per change, so a later answer
// changes it here only. Plain ESM, Node built-ins only. It writes nothing.

import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ownsMarker } from "./notify.mjs";

const NOTE_MS = 400 * 86_400_000;

/**
 * Issue 2112: whether this session started a due routine, by the note run_plan left. Anything unsure is yes; no notes folder at all means no.
 * The note is written by the npm package, which holds the other copy of the folder, the name and the form: noteRoutine() in
 * packages/cli/src/mcp/server.ts.
 */
export function routineNoted(session) {
  const folder = path.join(os.homedir(), ".buildpartner", "cos", "routine-sessions");
  let fd = null;
  try {
    if (!fs.lstatSync(folder).isDirectory()) return true;
  } catch (e) {
    return e?.code !== "ENOENT";
  }
  try {
    fs.readdirSync(folder);
    if (typeof session !== "string" || !session) return true;
    const name = createHash("sha256").update(session).digest("hex");
    try {
      fd = fs.openSync(path.join(folder, name), fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    } catch (e) {
      return e?.code !== "ENOENT";
    }
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > 1024) return true;
    const note = JSON.parse(fs.readFileSync(fd, "utf8"));
    // Only this session's own note that has run out lets it through; one dated in the future has not.
    return !(note.session === name && Date.now() - Date.parse(note.at) >= NOTE_MS);
  } catch {
    return true;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

/**
 * caller: { session, taint, run }, as tools-server.mjs sent it, and local: true from a local-only window (signed in, the member's click decides,
 * so a routine's note doesn't count there). False for Ask and Let AI (taint: BP_COS_TAINT), for every session the runner starts (run:
 * BP_COS_RUN), for the routine's own marker's session, which is only looked at, never taken, and in local mode for a session that started a due
 * routine. Anything not plainly false refuses. The guard is the other protection: the marker's session id goes stale after /clear.
 * change: not looked at yet. A later release lets an unattended run make some changes.
 */
export function mayChange(caller, change) {
  return caller?.taint === false && caller.run === false && !ownsMarker(caller.session) && !(caller.local === true && routineNoted(caller.session));
}
