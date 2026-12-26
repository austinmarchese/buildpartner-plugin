import fs from "fs";
import path from "path";
import os from "os";
import { fileURLToPath } from "url";
import { readAuth, debug, truncateDebugLog } from "./_util.mjs";
import { uploadSpool } from "./_spool.mjs";

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLAUDE_MD = path.join(os.homedir(), ".claude", "CLAUDE.md");
const BP_START = "<!-- buildpartner-start -->";
const BP_END = "<!-- buildpartner-end -->";

// The text as one character per byte. Read this way, a file in any encoding is written back as it was.
const asBytes = (text) => Buffer.from(text, "utf8").toString("latin1");

// Spaces, tabs and a byte order mark may share a marker's line. Anything else there is the member's.
function aloneOnLine(content, at, marker) {
  const before = content.slice(content.lastIndexOf("\n", at) + 1, at);
  const after = content.slice(at + marker.length).split("\n", 1)[0];
  return /^(\xef\xbb\xbf|[ \t])*$/.test(before) && /^[ \t]*\r?$/.test(after);
}

// The member's text with our block added or brought up to date, or why the file must be left alone.
function withBlock(content, block) {
  if (content.startsWith("\xff\xfe") || content.startsWith("\xfe\xff") || content.includes("\0")) {
    return { why: "not a plain text file" };
  }
  const windows = content.includes("\n") && !/(^|[^\r])\n/.test(content);
  const eol = windows ? "\r\n" : "\n";
  const ours = block.split("\n").join(eol);
  const starts = content.split(BP_START).length - 1;
  const ends = content.split(BP_END).length - 1;

  if (starts === 0 && ends === 0) {
    // One empty line before the block, without touching what is already there.
    let gap = eol + eol;
    if (/\n\r?\n$/.test(content)) gap = "";
    else if (content.endsWith("\n")) gap = eol;
    return { next: content + gap + ours + eol };
  }

  // Any other shape and we can't tell which text is ours.
  const from = content.indexOf(BP_START);
  const to = content.indexOf(BP_END);
  if (starts !== 1 || ends !== 1 || to < from || !aloneOnLine(content, from, BP_START) || !aloneOnLine(content, to, BP_END)) {
    return { why: "unexpected markers" };
  }
  const end = to + BP_END.length;
  if (content.slice(from, end).replace(/\r\n/g, "\n") === block) return { next: content };
  return { next: content.slice(0, from) + ours + content.slice(end) };
}

// The file behind CLAUDE.md and its details, or null when there is no CLAUDE.md at all.
function findClaudeMd() {
  try {
    fs.lstatSync(CLAUDE_MD);
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  }
  // Throws for a link that points nowhere, which is not the same as a missing file.
  const real = fs.realpathSync(CLAUDE_MD);
  return { real, stat: fs.statSync(real) };
}

const sameOwnerAndMode = (a, b) => a.mode === b.mode && a.uid === b.uid && a.gid === b.gid;

// An empty file written in the last hour (or dated ahead) is probably about to be filled, as by a
// shell's ">". Swapping it would send that text into a file with no name.
const justEmptied = (stat) => stat.size === 0 && Date.now() - stat.mtimeMs < 60 * 60 * 1000;

// Writes a new file beside the old one and renames it over, so a failure never leaves half a file.
// Returns why it stopped, or nothing when the new text is in place.
function swapIn(found, old, bytes) {
  const real = found ? found.real : CLAUDE_MD;
  const tmp = path.join(path.dirname(real), `.CLAUDE.md.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`);
  let fd;
  let made = false; // only a file we created is ours to remove
  try {
    if (found) {
      // The copy starts with the old file's mode. On a Mac it does not carry access lists or tags.
      // A copy that fails part way removes its own file.
      fs.copyFileSync(real, tmp, fs.constants.COPYFILE_EXCL);
      made = true;
      fd = fs.openSync(tmp, "r+");
      fs.ftruncateSync(fd, 0);
    } else {
      fs.mkdirSync(path.dirname(real), { recursive: true });
      fd = fs.openSync(tmp, "wx", 0o666);
      made = true;
    }
    fs.writeFileSync(fd, bytes);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;

    if (found && !sameOwnerAndMode(fs.statSync(tmp), found.stat)) {
      fs.chownSync(tmp, found.stat.uid, found.stat.gid);
      fs.chmodSync(tmp, found.stat.mode & 0o7777);
      if (!sameOwnerAndMode(fs.statSync(tmp), found.stat)) return "can't keep its permissions";
    }

    // The last look: the member may have saved, moved or locked the file while we worked.
    const now = findClaudeMd();
    const unchanged = found
      ? now !== null && now.real === real && now.stat.isFile() && now.stat.nlink === 1 &&
        sameOwnerAndMode(now.stat, found.stat) && !justEmptied(now.stat) && fs.readFileSync(real).equals(old)
      : now === null;
    if (!unchanged) return "it changed while we were working";

    fs.renameSync(tmp, real);
    made = false;
  } finally {
    // Nested, so the file is removed even when closing it is what failed.
    try {
      if (fd !== undefined) fs.closeSync(fd);
    } finally {
      if (made) fs.rmSync(tmp, { force: true });
    }
  }
}

// Changes only our own block. Returns why the file was left alone, or nothing when all is well.
function syncClaudeMdBlock() {
  // A scripted run's output may be redirected into this very file, so we don't touch it. Claude Code
  // doesn't document this value, so the check is only an extra guard.
  if (process.env.CLAUDE_CODE_ENTRYPOINT === "sdk-cli") return "scripted run";

  const blockFile = path.join(PLUGIN_ROOT, "claude-md-block.txt");
  const block = asBytes(fs.readFileSync(blockFile, "utf8").replace(/\r\n/g, "\n").trim());
  if (block.split(BP_START).length !== 2 || block.split(BP_END).length !== 2 ||
      !block.startsWith(BP_START) || !block.endsWith(BP_END)) {
    return "our own block file is damaged";
  }

  const found = findClaudeMd();
  // Checked before opening: opening a named pipe would hang the session.
  if (found && !found.stat.isFile()) return "not a normal file";
  const old = found ? fs.readFileSync(found.real) : Buffer.alloc(0);
  // Asked after reading, so a file emptied just before the read is seen as new.
  if (found && old.length === 0 && justEmptied(fs.statSync(found.real))) return "empty and just written";
  const content = old.toString("latin1");

  const { next, why } = withBlock(content, block);
  if (why) return why;
  if (found && next === content) return; // Already up to date

  if (found) {
    // A swap would split hard links, and would get around a file made read-only.
    if (found.stat.nlink !== 1) return "it has more than one hard link";
    fs.accessSync(found.real, fs.constants.W_OK);
  }
  return swapIn(found, old, Buffer.from(next, "latin1"));
}

// Exit silently on any failure - hooks must never crash Claude Code
try {
  const auth = readAuth();
  if (!auth?.token) process.exit(0);

  truncateDebugLog();
  debug("gate", "SessionStart fired");

  // Sync CLAUDE.md block (silent, no output)
  try {
    const why = syncClaudeMdBlock();
    debug("gate", why ? `CLAUDE.md left alone: ${why}` : "CLAUDE.md block synced");
  } catch (err) {
    // Only the error code: a message can hold a path.
    debug("gate", `CLAUDE.md left alone: ${err?.code || "unexpected error"}`);
  }

  // Sweep any spool a previous session left behind (crash, force-quit). Issue 1300: in batches of at
  // most 500, keeping every line appended while it runs (_spool.mjs). The hook's timeout in
  // plugin.json is 10 seconds, so the last batch starts within 8.
  await uploadSpool(auth.token, "gate", 8000);

  // No access check here any more. This hook used to call /check-access and
  // cache the free-tier count to access.json for the session, which meant a
  // whole session's gating decisions were made from one number read at
  // SessionStart. Access is now decided per request by the API routes that
  // serve the skills, so there is nothing to pre-fetch.
} catch {
  // Outer catch: exit silently
}
