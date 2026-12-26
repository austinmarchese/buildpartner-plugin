// Directive 2671: who may change the member's Chief of Staff through cos_change. This one function decides, once per change, so a later answer
// changes it here only. Plain ESM, Node built-ins only. It reads and writes nothing of its own.

import { ownsMarker } from "./notify.mjs";

/**
 * caller: { session, taint, run }, as tools-server.mjs sent it. False for Ask and Let AI (taint: BP_COS_TAINT), for every session the runner
 * starts (run: BP_COS_RUN) and for the routine's own marker's session, which is only looked at, never taken. Anything not plainly false refuses.
 * The guard is the other protection: the marker's session id goes stale after /clear, so it is an extra one.
 * change: not looked at yet. A later release lets an unattended run make some changes.
 */
export function mayChange(caller, change) {
  return caller?.taint === false && caller.run === false && !ownsMarker(caller.session);
}
