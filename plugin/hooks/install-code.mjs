// SessionStart hook: sign a fresh install in from its install code.
//
// The install command on buildpartner.ai can carry a one-time code:
//   claude plugin install <plugin> --marketplace <catalog> --config install_code=<code>
// Claude Code hands that option to every hook as CLAUDE_PLUGIN_OPTION_INSTALL_CODE
// (userConfig in .claude-plugin/plugin.json). On the first session start this
// trades the code for the login at POST /api/buildpartner/login/poll, the same
// route the email login uses, which hands the login out exactly once.
//
// Does nothing when no code was given. When this machine already has a login (an
// existing member who ran the /mods setup prompt) the code is still used up, so
// /mods/setup sees the plugin connected and moves on instead of waiting until the
// prompt expires; the login already on this machine stays as it is. Never crashes
// Claude Code.
//
// What the server answered about a code is kept under the SHA-256 of it (never the code), in
// ~/.buildpartner/signin/<sha256>, and shared with self-improving.tsx: .refused is the first "expired"
// (its time counts), .final a second one a day or more later (the code is not asked about again),
// .done a code that signed this computer in, or that a login was seen beside. The checksum stands in
// the names, so their folder is the member's alone. This script never says anything about it.

import fs from "fs";
import path from "path";
import { createHash } from "crypto";
import { AUTH_FILE, BP_DIR, readAuth, debug } from "./_util.mjs";

// One "expired" can be a mistake of the server's, so it counts only when it says it again this much later.
const SURE_AFTER_MS = 24 * 60 * 60 * 1000;
const MEMORY_DIR = path.join(BP_DIR, "signin");

const PROD_BASE = "https://www.buildpartner.ai";

/** Which server this copy of the plugin belongs to: bp-dev talks to dev. */
function apiBase() {
  if (process.env.BP_API_BASE) return process.env.BP_API_BASE;
  try {
    const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
    const manifest = JSON.parse(fs.readFileSync(path.join(root, ".claude-plugin", "plugin.json"), "utf8"));
    if (manifest.name === "bp-dev") return "https://dev.buildpartner.ai";
  } catch {}
  return PROD_BASE;
}

// A folder we make is the member's alone; one that is already there keeps its mode. Made before
// anything else here can make it with the default mode.
function makeFolder() {
  try {
    fs.mkdirSync(BP_DIR, { recursive: true, mode: 0o700 });
  } catch {
    // Can't be made: then nothing is kept, and we ask again next time.
  }
}

function isFile(file) {
  try {
    return fs.lstatSync(file).isFile();
  } catch {
    return false;
  }
}

// Made 700, and put back to 700 if it has been opened since.
function lockMemoryFolder() {
  try {
    fs.mkdirSync(MEMORY_DIR, { mode: 0o700 });
  } catch {
    // Already there, or it can't be made.
  }
  try {
    fs.chmodSync(MEMORY_DIR, 0o700);
  } catch {
    // Not ours, or not there: the write below says the rest.
  }
}

function keep(file) {
  lockMemoryFolder();
  try {
    fs.writeFileSync(file, "", { flag: "wx", mode: 0o600 });
  } catch {
    // Already there, or it can't be written.
  }
}

function heardNo(memory) {
  if (readAuth()?.token) return keep(`${memory}.done`);
  let first;
  try {
    first = fs.lstatSync(`${memory}.refused`).mtimeMs;
  } catch {
    return keep(`${memory}.refused`);
  }
  if (Date.now() - first >= SURE_AFTER_MS) keep(`${memory}.final`);
}

// Trades the code for the login, unless this code is finished with.
async function signIn(code, base, memory, hasLogin) {
  if (isFile(`${memory}.done`)) return;
  if (isFile(`${memory}.final`)) {
    // A login beside a given-up code finishes it: no line after a later logout.
    if (hasLogin) keep(`${memory}.done`);
    return;
  }
  const res = await fetch(`${base}/api/buildpartner/login/poll`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ login_id: code }),
    signal: AbortSignal.timeout(6000),
  });
  const data = await res.json().catch(() => ({}));
  if (data.status !== "approved" || !data.token) {
    debug("install-code", `install code not accepted (${data.status || res.status})`);
    // Only this answer is a definite no. Anything else may be different next time.
    if (res.status === 200 && data.status === "expired") heardNo(memory);
    return;
  }
  // Already signed in here: the code is used up (the setup page goes on), the login stays.
  if (hasLogin) {
    keep(`${memory}.done`);
    debug("install-code", "already signed in on this machine; install code used up, login kept");
    return;
  }

  makeFolder();
  const auth = {
    email: data.email,
    username: data.username,
    token: data.token,
    profile_url: data.profile_url,
    created_at: new Date().toISOString(),
    // Same rule as `buildpartner login`: only non-prod persists its server.
    ...(base === PROD_BASE ? {} : { api_base: base }),
  };
  fs.writeFileSync(AUTH_FILE, JSON.stringify(auth, null, 2) + "\n", { mode: 0o600 });
  keep(`${memory}.done`);
  debug("install-code", `signed in as ${data.email}`);

  // Same event install.sh sends, so the dashboard's install step ticks.
  await fetch(`${base}/api/buildpartner/ingest`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${data.token}` },
    body: JSON.stringify({ events: [{ event: "install.completed" }] }),
    signal: AbortSignal.timeout(3000),
  }).catch(() => {});
}

try {
  const code = (process.env.CLAUDE_PLUGIN_OPTION_INSTALL_CODE || "").trim();
  if (!code) process.exit(0);
  makeFolder();
  const hasLogin = !!readAuth()?.token;
  if (!/^[a-f0-9]{64}$/.test(code)) {
    debug("install-code", "install code has the wrong shape, skipped");
    process.exit(0);
  }

  const base = apiBase();
  const memory = path.join(MEMORY_DIR, createHash("sha256").update(code).digest("hex"));
  await signIn(code, base, memory, hasLogin);
} catch (err) {
  // A short code only: a message can hold a path, the code or its checksum.
  const short = typeof err?.code === "string" ? err.code : err?.name;
  try { debug("install-code", `error: ${short || "unknown"}`); } catch {}
}
process.exit(0);
