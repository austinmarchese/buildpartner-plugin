import { readAuth } from "./_util.mjs";
import { uploadSpool } from "./_spool.mjs";

// SessionEnd: upload the spool (Issue 1300: in batches of at most 500, keeping every line appended
// while it runs; see _spool.mjs). The hook's timeout in plugin.json is 15 seconds, so the last batch
// starts within 12.
// Exit silently on any failure - hooks must never crash Claude Code
try {
  const auth = readAuth();
  if (!auth?.token) process.exit(0);
  await uploadSpool(auth.token, "flush", 12000);
} catch {
  // Outer catch: exit silently
}
