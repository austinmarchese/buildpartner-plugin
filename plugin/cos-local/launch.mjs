// Local Chief of Staff slices 1b and 1c: the file and environment side of the per-launch secret. Plain ESM, Node built-ins only.
// server.mjs loads this file only when settings.json holds local_only true (as it loads store.mjs), so a hosted window never
// reads the environment or writes a file. The secrets themselves (the cookie key, the mint, the launch codes) are made and
// compared in server.mjs and never pass through here, except the mint, whose one copy on disk is window.json (0600).

import fs from "node:fs";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { pathToFileURL } from "node:url";

export const CODE_TTL_MS = 60_000;
const WINDOW_FILE = "window.json";
const HEX64 = /^[0-9a-f]{64}$/;
const LAUNCH_DIR = "launch";
const LAUNCH_NAME = /^[0-9a-f]{32}\.html$/;

/** COS_LOCAL_CODE_TTL_MS (test only), read once at start: a whole number of milliseconds that can only shorten the 60 s. */
export function codeTtl() {
  const raw = process.env.COS_LOCAL_CODE_TTL_MS;
  if (typeof raw !== "string" || !/^[0-9]{1,9}$/.test(raw)) return CODE_TTL_MS;
  const n = Number(raw);
  return n >= 1 && n < CODE_TTL_MS ? n : CODE_TTL_MS;
}

/** window.json (0600) in the store folder, written atomically: a private temp file, then a rename over the old one. Never throws. */
export function writeWindowFile(dir, port, mint) {
  if (typeof mint !== "string" || !HEX64.test(mint)) return false;
  const tmp = path.join(dir, `.${WINDOW_FILE}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`);
  const record = JSON.stringify({ v: 1, port, pid: process.pid, mint });
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(tmp, record, { mode: 0o600, flag: "wx" });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, path.join(dir, WINDOW_FILE));
    return true;
  } catch {
    try { fs.unlinkSync(tmp); } catch { /* never made */ }
    return false;
  }
}

/** window.json as { v, port, pid, mint } when it is well formed, else null. Never throws. */
export function readWindowRecord(dir) {
  try {
    const rec = JSON.parse(fs.readFileSync(path.join(dir, WINDOW_FILE), "utf8"));
    if (!rec || rec.v !== 1 || !Number.isInteger(rec.port) || typeof rec.mint !== "string" || !HEX64.test(rec.mint)) return null;
    return rec;
  } catch {
    return null;
  }
}

/** On shutdown: removes window.json only when `ours(mint)` says it still holds this server's mint (a newer window's file stays). */
export function removeWindowFile(dir, ours) {
  const rec = readWindowRecord(dir);
  if (!rec || typeof ours !== "function" || !ours(rec.mint)) return;
  try { fs.unlinkSync(path.join(dir, WINDOW_FILE)); } catch { /* already gone */ }
}

/**
 * 1c K1: the launch file. <storeDir>/launch/<32 random hex>.html, the folder 0700 (tightened when it exists wider) and the file 0600,
 * written with wx (an existing name is never followed or overwritten) and then renamed into place. It holds a fixed, script-free page:
 * a meta refresh to http://127.0.0.1:<port>/#code=<code> and the same URL as a plain link. The browser is handed only this file's
 * path, which other users cannot read, so no code ever goes on a command line. Returns { path, url } or null; never throws.
 */
export function writeLaunchFile(storeDir, port, code) {
  if (typeof storeDir !== "string" || !Number.isInteger(port) || port < 1 || port > 65535 || typeof code !== "string" || !HEX64.test(code)) return null;
  const dir = path.join(storeDir, LAUNCH_DIR);
  const name = `${randomBytes(16).toString("hex")}.html`;
  const file = path.join(dir, name);
  const tmp = path.join(dir, `.${name}.${process.pid}.tmp`);
  const target = `http://127.0.0.1:${port}/#code=${code}`;
  const page = `<!doctype html>\n<html><head><meta charset="utf-8"><meta http-equiv="refresh" content="0;url=${target}"><title>Command Center</title></head>\n<body><p><a href="${target}">Open your Chief of Staff</a></p></body></html>\n`;
  try {
    fs.mkdirSync(storeDir, { recursive: true, mode: 0o700 });
    try {
      fs.mkdirSync(dir, { mode: 0o700 });
    } catch (e) {
      if (!e || e.code !== "EEXIST") return null;
    }
    const st = fs.lstatSync(dir);
    if (!st.isDirectory() || st.isSymbolicLink()) return null;
    fs.chmodSync(dir, 0o700);
    fs.writeFileSync(tmp, page, { mode: 0o600, flag: "wx" });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
    return { path: file, url: pathToFileURL(file).href };
  } catch {
    try { fs.unlinkSync(tmp); } catch { /* never made */ }
    return null;
  }
}

/** 1c K1: removes launch files (named <32 hex>.html only) older than ttlMs from <storeDir>/launch. Nothing else is touched; never throws. */
export function sweepLaunchFiles(storeDir, ttlMs) {
  const dir = path.join(storeDir, LAUNCH_DIR);
  try {
    const st = fs.lstatSync(dir);
    if (!st.isDirectory() || st.isSymbolicLink()) return;
  } catch {
    return;
  }
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return; }
  const now = Date.now();
  for (const n of names) {
    if (!LAUNCH_NAME.test(n)) continue;
    const f = path.join(dir, n);
    try {
      const st = fs.lstatSync(f);
      if (st.isFile() && now - st.mtimeMs > ttlMs) fs.unlinkSync(f);
    } catch {
      // gone already
    }
  }
}
