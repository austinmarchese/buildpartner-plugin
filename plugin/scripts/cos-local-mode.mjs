#!/usr/bin/env node
// Spec 2539: what /buildpartner:cos-local runs. It turns the local-only Chief of Staff on and off, and it is the only writer of the settings file.
// It takes nothing, on, off, on --yes or off --yes. Only --yes writes. The first line of the answer is one word (STATE, ASK, ALREADY, DONE, BUSY or
// FAILED) and the rest is the text for the member. It makes no request and starts no process.
import { closeSync, constants as fsConstants, fchmodSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, realpathSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// A byte copy of the guard's read of the setting (hooks/cos-guard.mjs), so both always agree. Writers rule: temp file, then rename.
function localModeOn() {
  try {
    const dir = join(process.env.HOME || homedir(), ".buildpartner", "cos");
    let d;
    try {
      d = lstatSync(dir);
    } catch (e) {
      return e && e.code === "ENOENT" ? "off" : "unreadable";
    }
    if (!d.isDirectory()) return "unreadable";
    const file = join(dir, "settings.json");
    let f;
    try {
      f = lstatSync(file);
    } catch (e) {
      return e && e.code === "ENOENT" ? "off" : "unreadable";
    }
    if (!f.isFile() || f.size > 65536) return "unreadable";
    let fd;
    try {
      fd = openSync(file, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0) | (fsConstants.O_NONBLOCK || 0));
    } catch {
      return "unreadable";
    }
    let text;
    try {
      const st = fstatSync(fd);
      if (!st.isFile() || st.size > 65536) return "unreadable";
      const buf = Buffer.alloc(st.size);
      let n = 0;
      while (n < st.size) {
        const r = readSync(fd, buf, n, st.size - n, n);
        if (r <= 0) break;
        n += r;
      }
      text = buf.subarray(0, n).toString("utf8");
    } finally {
      closeSync(fd);
    }
    let v;
    try {
      v = JSON.parse(text);
    } catch {
      return "unreadable";
    }
    if (v === null || typeof v !== "object" || Array.isArray(v)) return "unreadable";
    return v.local_only === true ? "on" : "off";
  } catch {
    return "unreadable";
  }
}

export { localModeOn };

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// Command names come from the plugin's own manifest name, as cos-runner does, so the dev plugin prints commands that exist.
function pluginName() {
  try {
    const name = JSON.parse(readFileSync(join(ROOT, ".claude-plugin", "plugin.json"), "utf8")).name;
    if (typeof name === "string" && name) return name;
  } catch {
    // fall through to the published name
  }
  return "buildpartner";
}
const NAME = pluginName();

const BASE = () => join(process.env.HOME || homedir(), ".buildpartner");
const STORE = () => join(BASE(), "cos");

const NOTHING = "Nothing changed.";
const FOLDER = "The Chief of Staff folder on this Mac points somewhere else, so we won't write to it.";
const CANT_WRITE = `${NOTHING} We couldn't save the setting on this Mac.`;
const NOT_MAC = `${NOTHING} This works on a Mac only for now.`;
const BUSY = `Your Chief of Staff is in the middle of something. ${NOTHING} Try again when it's done, or in 30 minutes if it was interrupted.`;
const UNCONFIRMED = `We saved the setting, but couldn't confirm it. Run /${NAME}:cos-local to see where your Chief of Staff keeps its list.`;
const NOT_PUT_BACK = `We couldn't save the setting, and couldn't put the old one back. Run /${NAME}:cos-local to see where your Chief of Staff keeps its list.`;
const BROKEN_STATE = `The settings file on this Mac can't be read, so your Chief of Staff is stopped. Run /${NAME}:cos-local on or /${NAME}:cos-local off to fix it.`;
const BROKEN_ASK = "The settings file on this Mac can't be read, so your Chief of Staff is stopped. If you go on, we keep the old file under a new name and make a new one.";
const STATE = {
  on: `Your Chief of Staff keeps its list on this Mac. To keep it on buildpartner.ai instead, run /${NAME}:cos-local off.`,
  off: `Your Chief of Staff keeps its list on buildpartner.ai. To keep it on this Mac instead, run /${NAME}:cos-local on.`,
  unreadable: BROKEN_STATE,
};
// Keeping the list on the computer is Mac only (NOT_MAC), so on Windows it isn't offered.
if (process.platform === "win32") STATE.off = "Your Chief of Staff keeps its list on buildpartner.ai. Keeping it on your own computer works on a Mac only for now.";
const ALREADY = {
  on: `It's already on this Mac. ${NOTHING}`,
  off: `It's already on buildpartner.ai. ${NOTHING}`,
};
const askOn = (hasList) =>
  [
    "**Keep your Chief of Staff on this Mac?**",
    "- **On this Mac:** new items, goals, rules, team and briefs are saved here, not on buildpartner.ai. Claude still reads your email, messages and calendar to make the list, as it does now.",
    "- **On your phone and on buildpartner.ai:** your list there stays as it is and gets nothing new from runs on this Mac.",
    "- **Sending to Slack from a card** doesn't work on this Mac yet.",
    `- **Nothing is moved or deleted.** Your list on this Mac ${hasList ? "picks up where you left it" : "starts empty"}.`,
    "- **Still connected:** each Claude session with this plugin still connects to buildpartner.ai with your account, so we can see that you connected and when. Your daily run still asks there what's due, so keep sharing turned on there or it stops.",
    "- **Your teammates** see what they saw before.",
    "",
    "Type yes to keep it on this Mac.",
  ].join("\n");
const ASK_OFF = [
  "**Keep your Chief of Staff on buildpartner.ai again?**",
  "- **New runs** save to your list on buildpartner.ai, where you can see it on your phone. Sharing has to be turned on there.",
  "- **Your list on this Mac stays here.** Nothing in it is sent, moved or deleted. It's here if you turn this back on.",
  "- **The two lists stay separate.** Something you finished in one can still be open in the other.",
  "",
  "Type yes to use buildpartner.ai again.",
].join("\n");
const DONE = {
  on: `Done. Your Chief of Staff now keeps its list on this Mac. Close any open Chief of Staff window, start a new Claude session, then run /${NAME}:cos. Claude sessions that are already open can't save new items.`,
  off: "Done. New runs save to buildpartner.ai. Close any open Chief of Staff window and start a new Claude session. Sessions that are already open may still save to this Mac.",
};

const lstatOrNull = (p) => {
  try {
    return lstatSync(p);
  } catch (e) {
    if (e && e.code === "ENOENT") return null;
    throw e;
  }
};

const MIN = 60_000;

// A run is going, by the guard's own ages: the marker changed under 30 minutes ago and started under 6 hours ago. One that can't be read as a
// marker counts by its change time. Only read, never removed.
function runIsLive(now) {
  const file = join(BASE(), "cos-run.json");
  let st;
  try {
    st = lstatSync(file);
  } catch {
    return false;
  }
  if (!st.isFile() || Math.abs(now - st.mtimeMs) > 30 * MIN) return false;
  let started = NaN;
  try {
    started = Date.parse(JSON.parse(readFileSync(file, "utf8")).started_at);
  } catch {
    // counts by its change time
  }
  return !Number.isFinite(started) || started > now + MIN || now - started <= 6 * 60 * MIN;
}

// A send from a card is under way: an entry in the sends folder that is "started" and under 5 minutes old.
function sendIsLive(now) {
  const dir = join(STORE(), "sends");
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return false;
  }
  return names.some((n) => {
    try {
      const file = join(dir, n);
      const st = lstatSync(file);
      if (!st.isFile() || st.size > 65536) return false;
      const entry = JSON.parse(readFileSync(file, "utf8"));
      const at = typeof entry.at === "number" ? entry.at : st.mtimeMs;
      return entry.state === "started" && now - at < 5 * MIN;
    } catch {
      return false;
    }
  });
}

function hasLocalList() {
  try {
    const items = JSON.parse(readFileSync(join(STORE(), "items.json"), "utf8")).items;
    return Array.isArray(items) && items.length > 0;
  } catch {
    return false;
  }
}

function syncFolder(dir) {
  // Windows can't open a folder, so there the file's own fsync is all there is.
  if (process.platform === "win32") return;
  const fd = openSync(dir, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

// Makes a new file that must not exist yet, 0600 and synced. `made` is told once it exists, so a failure after that can remove it.
function writeNew(path, data, made) {
  const fd = openSync(path, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW || 0), 0o600);
  made();
  try {
    if (process.platform !== "win32") fchmodSync(fd, 0o600);
    writeFileSync(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

const remove = (path) => {
  try {
    unlinkSync(path);
  } catch {
    // left beside the settings file
  }
};

/**
 * Writes the setting. `broken` keeps the old settings.json, whatever it is, under a new name. A broken file is never "off", not for a moment: a
 * file or a link is copied first and then replaced by one rename, so settings.json is there at every step. Only a folder has to be renamed away.
 * Answers "done", "unwritten" (nothing changed), "stuck" (a folder that couldn't be put back) or "unconfirmed".
 */
function write(value, broken) {
  const dir = STORE();
  const file = join(dir, "settings.json");
  const tmp = join(dir, `settings.json.${randomBytes(8).toString("hex")}.tmp`);
  let made = false;
  let copy = null;
  let moved = null;
  try {
    if (!lstatOrNull(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
    const keep = !broken && lstatOrNull(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
    writeNew(tmp, JSON.stringify({ ...keep, local_only: value }) + "\n", () => (made = true));
    const old = broken ? lstatOrNull(file) : null;
    if (old) {
      const stamp = new Date().toISOString().replace(/[:.]/g, "-");
      const to = join(dir, `settings.broken-${stamp}-${randomBytes(3).toString("hex")}.json`);
      if (old.isFile()) writeNew(to, readFileSync(file), () => (copy = to));
      else if (old.isSymbolicLink()) {
        symlinkSync(readlinkSync(file), to);
        copy = to;
      } else {
        renameSync(file, to);
        moved = to;
      }
      if (copy) syncFolder(dir);
    }
    renameSync(tmp, file);
  } catch {
    if (made) remove(tmp);
    if (copy) remove(copy);
    if (moved) {
      try {
        renameSync(moved, file);
      } catch {
        return "stuck";
      }
    }
    return "unwritten";
  }
  try {
    syncFolder(dir);
  } catch {
    return "unconfirmed";
  }
  return localModeOn() === (value ? "on" : "off") ? "done" : "unconfirmed";
}

/** The answer as [word, text]. */
function answer(args) {
  const [word, yes] = args;
  const known = args.length === 0 || ((word === "on" || word === "off") && (args.length === 1 || (args.length === 2 && yes === "--yes")));
  if (!known) return ["FAILED", NOTHING];
  let folder;
  try {
    folder = lstatOrNull(STORE());
  } catch {
    return ["FAILED", CANT_WRITE];
  }
  if (folder && !folder.isDirectory()) return ["FAILED", word ? `${NOTHING} ${FOLDER}` : FOLDER];
  if (!word) return ["STATE", STATE[localModeOn()]];
  if (word === "on" && process.platform !== "darwin") return ["FAILED", NOT_MAC];
  const now = Date.now();
  if (runIsLive(now) || sendIsLive(now)) return ["BUSY", BUSY];
  const mode = localModeOn();
  if (mode === word) return ["ALREADY", ALREADY[word]];
  const broken = mode === "unreadable";
  if (!yes) {
    const ask = word === "on" ? askOn(hasLocalList()) : ASK_OFF;
    return ["ASK", broken ? `${BROKEN_ASK}\n\n${ask}` : ask];
  }
  const result = write(word === "on", broken);
  if (result === "unwritten") return ["FAILED", CANT_WRITE];
  if (result === "stuck") return ["FAILED", NOT_PUT_BACK];
  if (result === "unconfirmed") return ["FAILED", UNCONFIRMED];
  return ["DONE", DONE[word]];
}

let direct = false;
try {
  direct = !!process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
} catch {
  // imported
}
if (direct) {
  const [first, text] = answer(process.argv.slice(2));
  process.stdout.write(`${first}\n${text}\n`);
  process.exitCode = first === "BUSY" || first === "FAILED" ? 1 : 0;
}
