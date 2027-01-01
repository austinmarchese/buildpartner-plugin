import fs from "fs";
import path from "path";
import { sanitize, API_BASE, BP_DIR, SPOOL_FILE, debug } from "./_util.mjs";

// Uploads ~/.buildpartner/spool.ndjson to /api/buildpartner/ingest, for flush.mjs (SessionEnd) and
// gate.mjs (SessionStart). Issue 1300:
//
// 1. No line appended during an upload is lost. The guard (cos-guard.sh, bp-node) and emit.mjs append
//    to the spool at any time, so the spool is first renamed to a private file and only that file is
//    read and uploaded. New lines start a new spool. Whatever was not uploaded, plus any line that
//    reached the private file after it was read, goes back in front of the new spool (putBack). The
//    private file is removed only once that has landed, so a failure at any point leaves every line
//    on disk; a file left by a hook that was killed is uploaded by the next run (takeOrphans).
// 2. Ingest takes at most 500 events a call, so the spool goes up in batches of at most 500, in order.
//    The first batch that fails ends the run, and every line after the last uploaded batch stays,
//    byte for byte. A spool past 500 lines therefore drains instead of being refused forever.
//
// Lines that are not JSON are dropped once a later batch is uploaded, as before. Nothing here
// changes what a line holds: each event goes through sanitize as before.

const BATCH_MAX = 500;
const PRIVATE_RE = /^spool\.ndjson\.(\d+)\.[0-9a-z]+\.(send|back|take)$/;
const ORPHAN_AGE_MS = 10 * 60 * 1000;

const privateName = (kind) => path.join(BP_DIR, `spool.ndjson.${process.pid}.${Math.random().toString(36).slice(2, 10)}.${kind}`);
const withNewline = (s) => (s === "" || s.endsWith("\n") ? s : s + "\n");
const quietUnlink = (p) => {
  try {
    fs.unlinkSync(p);
  } catch {
    /* gone */
  }
};

/**
 * Rename `from` to a new private file of this process and date it now. A rename keeps the old mtime,
 * so without the touch a spool last written long ago would look like an orphan the moment a live
 * hook took it, and a second hook would take it too and send it twice (Issue 1300 review).
 */
function claim(from, kind) {
  const to = privateName(kind);
  fs.renameSync(from, to);
  try {
    // lutimes dates the name itself: if a symlink ever got here, its target's mtime is not changed.
    const now = new Date();
    fs.lutimesSync(to, now, now);
  } catch {
    /* the pid check still protects it */
  }
  return to;
}

/** Whether two stats are the same file (a hard link of one inode under two names). */
const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino;

function pidAlive(pid) {
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === "EPERM";
  }
}

/**
 * Put the file at `file` back as the spool, in front of any spool started since. Hard links make it
 * exact: linking only succeeds while no spool exists, so a newer spool is first taken (renamed away)
 * and appended to `file`, and the link is tried again. Where the file system has no hard links, the
 * lines are appended to the spool instead (nothing is lost; only their order differs). `file` is
 * removed only after its lines are in the spool. Throws on an unexpected error, leaving `file` on disk.
 */
function putBack(file) {
  for (let i = 0; i < 50; i++) {
    try {
      fs.linkSync(file, SPOOL_FILE);
      quietUnlink(file);
      return;
    } catch (e) {
      if (e?.code !== "EEXIST") {
        let mine = "";
        try {
          mine = fs.readFileSync(SPOOL_FILE, "utf8");
        } catch {
          /* no spool yet */
        }
        if (mine !== "" && !mine.endsWith("\n")) fs.appendFileSync(SPOOL_FILE, "\n", "utf8");
        fs.appendFileSync(SPOOL_FILE, withNewline(fs.readFileSync(file, "utf8")), "utf8");
        quietUnlink(file);
        return;
      }
    }
    // Already the spool under another name (a hook killed between linking and unlinking): its lines
    // are in the spool, so only the extra name goes. Appending would send every line twice.
    try {
      if (sameFile(fs.lstatSync(file), fs.lstatSync(SPOOL_FILE))) {
        quietUnlink(file);
        return;
      }
    } catch {
      /* the spool went in between: the next pass links */
    }
    // Only a regular file is taken as the newer spool. A symlink (or anything else) at the spool's
    // name is the member's, and is never moved, read through or dated: `file` stays for a later run.
    let spoolSt;
    try {
      spoolSt = fs.lstatSync(SPOOL_FILE);
    } catch (e) {
      if (e?.code === "ENOENT") continue; // the spool went since the link failed: link again
      throw e;
    }
    if (!spoolSt.isFile()) throw new Error("the spool is not a regular file");
    let take;
    try {
      take = claim(SPOOL_FILE, "take");
    } catch (e) {
      if (e?.code === "ENOENT") continue;
      throw e;
    }
    const mine = fs.readFileSync(file, "utf8");
    if (mine !== "" && !mine.endsWith("\n")) fs.appendFileSync(file, "\n", "utf8");
    fs.appendFileSync(file, withNewline(fs.readFileSync(take, "utf8")), "utf8");
    quietUnlink(take);
  }
  throw new Error("spool kept changing");
}

/**
 * Private files whose run ended without finishing (a hook killed mid-upload): claim each one, to be
 * uploaded like the spool. Uploading them directly, rather than first putting them back into the
 * spool, also works when the spool's name is a symlink, which is never written through.
 */
function takeOrphans() {
  const out = [];
  let names = [];
  try {
    names = fs.readdirSync(BP_DIR);
  } catch {
    return out;
  }
  for (const name of names) {
    const m = PRIVATE_RE.exec(name);
    if (!m) continue;
    const p = path.join(BP_DIR, name);
    try {
      // Only a regular file is ours: a symlink (to the spool, to a file elsewhere, or to nothing) or
      // anything else under that name is left alone, never read, moved or written through.
      const st = fs.lstatSync(p);
      if (!st.isFile()) continue;
      // A live hook dates its private files when it takes them (claim), so a young one with a live
      // pid is in use. The age covers a pid that was reused by another process.
      if (pidAlive(Number(m[1])) && Date.now() - st.mtimeMs < ORPHAN_AGE_MS) continue;
      if (st.nlink > 1) {
        // The spool's own inode under a second name (a hook killed between linking it back and
        // removing its private name): the lines are already in the spool, so only the name goes.
        let spool = null;
        try {
          spool = fs.lstatSync(SPOOL_FILE);
        } catch {
          /* no spool */
        }
        if (spool && spool.isFile() && sameFile(st, spool)) quietUnlink(p);
        // Any other hard link points at a file that is not ours (it lives elsewhere too): left alone.
        // Accepted as narrow: a hook killed between linking its file back and unlinking the private
        // name, with the spool then replaced by overlapping runs, leaves lines a later run skips here.
        continue;
      }
      // Rename first, so two runs never both take the same file.
      out.push(claim(p, "send"));
      debug("spool", "taking up lines a stopped run left");
    } catch {
      /* someone else took it, or it can't be moved: a later run tries again */
    }
  }
  return out;
}

/** POST one batch. true on a 2xx; false on any other status, a network error or the time running out. */
async function post(token, events, budgetEnd) {
  const left = budgetEnd - performance.now();
  if (left < 500) return false;
  try {
    const res = await fetch(`${API_BASE}/api/buildpartner/ingest`, {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ events }),
      signal: AbortSignal.timeout(Math.floor(Math.min(10000, left))),
    });
    if (!res.ok) debug("spool", `server returned ${res.status}, keeping the rest of the spool`);
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Upload one private file (the claimed spool, or a stopped run's file) in batches, then put back
 * what was not uploaded. Throws only when the put-back fails, leaving the file for a later run.
 */
async function uploadFile(token, hook, budgetMs, send) {
  // `cut` is how much of the private file is done with: everything before it was uploaded (or
  // was a line that is not JSON, ahead of an uploaded one). Only lines ending in a newline count:
  // a last line without one may be a writer caught mid-line, so it stays for the next run.
  let cut = 0;
  try {
    const raw = fs.readFileSync(send, "utf8");
    const items = [];
    let pos = 0;
    while (pos < raw.length) {
      const nl = raw.indexOf("\n", pos);
      if (nl === -1) break;
      const end = nl + 1;
      const line = raw.slice(pos, nl);
      pos = end;
      if (!line.trim()) continue;
      try {
        items.push({ end, event: sanitize(JSON.parse(line)) });
      } catch {
        /* not JSON: dropped */
      }
    }
    let sent = 0;
    let failed = false;
    for (let i = 0; i < items.length; i += BATCH_MAX) {
      const batch = items.slice(i, i + BATCH_MAX);
      if (!(await post(token, batch.map((x) => x.event), budgetMs))) {
        failed = true;
        break;
      }
      sent += batch.length;
      cut = batch[batch.length - 1].end;
    }
    if (!failed) cut = raw.lastIndexOf("\n") + 1;
    debug(hook, failed ? `flushed ${sent} of ${items.length} events, kept the rest` : `flushed ${sent} events to server`);
  } catch {
    /* read failed: the whole file goes back */
  }

  // Lines a writer added to the private file after it was read, and a last line with no newline,
  // are past the cut, so they are kept along with everything not uploaded.
  let rest;
  try {
    rest = fs.readFileSync(send, "utf8").slice(cut);
  } catch {
    rest = null; // can't read it now: put the whole file back unread
    cut = 0;
  }
  if (rest !== null && rest.trim() === "") {
    quietUnlink(send);
    return;
  }
  // Nothing cut: the file goes back as it is, a torn last line included and not ended (D4.only),
  // because a live writer may still finish that line through its fd on this same inode.
  if (cut === 0) {
    putBack(send);
    return;
  }
  const back = privateName("back");
  // Ended with a newline: a torn last line that is never finished then reads as one garbage line
  // and is dropped next run, instead of gluing itself to the next good line (Issue 1300 round 2).
  // A line a writer finishes through its own fd reaches the private file before this read, so it
  // is already whole here.
  fs.writeFileSync(back, withNewline(rest), { encoding: "utf8", mode: 0o600 });
  // `back` now holds every line not uploaded, and is itself a private file a later run takes up, so
  // `send` goes before the put-back: a put-back that throws then leaves only the unsent lines once.
  quietUnlink(send);
  putBack(back);
}

/**
 * Upload the spool, after any private file a stopped run left. `hook` names the caller in
 * debug.log; `budgetMs` is how long after the process started the last batch may still be sent,
 * inside the hook's timeout in plugin.json. Never throws.
 */
export async function uploadSpool(token, hook, budgetMs) {
  for (const orphan of takeOrphans()) {
    try {
      await uploadFile(token, hook, budgetMs, orphan);
    } catch {
      // Whatever is left on disk is taken up by a later run.
    }
  }
  try {
    let st;
    try {
      st = fs.lstatSync(SPOOL_FILE);
    } catch {
      return; // no spool: nothing to upload
    }
    if (!st.isFile()) return; // a link or anything else is not ours to move
    if (st.size === 0) {
      debug(hook, "empty spool, nothing to flush");
      return;
    }
    let send;
    try {
      send = claim(SPOOL_FILE, "send");
    } catch {
      return;
    }
    await uploadFile(token, hook, budgetMs, send);
  } catch {
    // Whatever is left on disk is taken up by a later run.
  }
}
