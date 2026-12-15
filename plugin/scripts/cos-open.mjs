#!/usr/bin/env node
// Issue 2128: opens the hosted Chief of Staff board in an app window of the member's own browser.
// A pure planner plus a thin runner. No credential, no file written, no shell string, and no call but to 127.0.0.1.
// With the local runner (cos-runner.mjs) it opens the runner's pair url, which sets the pairing cookie and redirects to the board.
import { spawn, spawnSync } from "node:child_process";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { request } from "node:http";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HOSTS = ["https://www.buildpartner.ai", "https://dev.buildpartner.ai"];
const BOARD_PATH = "/dashboard/chief-of-staff";
const LOOP = "http://127.0.0.1";
const LOOP_HOST = "127.0.0.1";

// Issue 2128: strict check. Either https, an allowlisted host and the exact board path, or the runner's pair url on loopback
// (a port, /pair, one nonce). Nothing else.
function checkUrl(u) {
  if (typeof u !== "string") throw new Error("bad url");
  for (const h of HOSTS) if (u === h + BOARD_PATH) return u;
  if (u.startsWith(LOOP + ":") && /^\d{4,5}\/pair\?n=[A-Za-z0-9_-]{43,64}$/.test(u.slice(LOOP.length + 1))) return u;
  throw new Error("bad url");
}

export function detectDefaultBrowser(platform, run) {
  try {
    let out = "";
    if (platform === "darwin") {
      const plist = join(homedir(), "Library/Preferences/com.apple.LaunchServices/com.apple.launchservices.secure.plist");
      const r = run("plutil", ["-convert", "json", "-o", "-", plist]);
      if (!r || r.status !== 0) return "other";
      const j = JSON.parse(r.stdout);
      const h = (j.LSHandlers || []).find((x) => x && String(x.LSHandlerURLScheme || "").toLowerCase() === "https");
      out = String((h && h.LSHandlerRoleAll) || "").toLowerCase();
      if (out === "com.google.chrome") return "chrome";
      if (out === "com.microsoft.edgemac") return "edge";
      return "other";
    }
    if (platform === "win32") {
      const r = run("reg", ["query", "HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\https\\UserChoice", "/v", "ProgId"]);
      if (!r || r.status !== 0) return "other";
      const m = String(r.stdout).match(/ProgId\s+REG_SZ\s+(\S+)/i);
      const id = m ? m[1] : "";
      if (id === "ChromeHTML") return "chrome";
      if (id === "MSEdgeHTM") return "edge";
      return "other";
    }
    if (platform === "linux") {
      const r = run("xdg-settings", ["get", "default-web-browser"]);
      if (!r || r.status !== 0) return "other";
      out = String(r.stdout).trim().toLowerCase();
      if (out === "google-chrome.desktop") return "chrome";
      if (out === "microsoft-edge.desktop") return "edge";
      return "other";
    }
  } catch {
    // fall through
  }
  return "other";
}

export function planLaunch({ platform, defaultBrowser, boardUrl, exists }) {
  const url = checkUrl(boardUrl);
  const app = "--app=" + url;
  const env = process.env;
  const first = (paths) => paths.find((p) => p && exists(p));
  if (platform === "darwin") {
    const name = defaultBrowser === "chrome" ? "Google Chrome" : defaultBrowser === "edge" ? "Microsoft Edge" : null;
    if (name && (exists(`/Applications/${name}.app`) || exists(join(homedir(), "Applications", `${name}.app`)))) {
      return { kind: "app", argv: ["open", "-na", name, "--args", app] };
    }
    return { kind: "default", argv: ["open", url] };
  }
  if (platform === "win32") {
    const j = (base, rel) => (base ? base + "\\" + rel : null);
    let found;
    if (defaultBrowser === "chrome") {
      const rel = "Google\\Chrome\\Application\\chrome.exe";
      found = first([j(env.ProgramFiles, rel), j(env["ProgramFiles(x86)"], rel), j(env.LOCALAPPDATA, rel)]);
    } else if (defaultBrowser === "edge") {
      const rel = "Microsoft\\Edge\\Application\\msedge.exe";
      found = first([j(env["ProgramFiles(x86)"], rel), j(env.ProgramFiles, rel)]);
    }
    if (found) return { kind: "app", argv: [found, app] };
    return { kind: "default", argv: ["rundll32", "url.dll,FileProtocolHandler", url] };
  }
  const names = defaultBrowser === "chrome" ? ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"]
    : defaultBrowser === "edge" ? ["microsoft-edge", "microsoft-edge-stable"] : [];
  const dirs = String(env.PATH || "").split(delimiter).filter(Boolean);
  for (const n of names) {
    const dir = dirs.find((d) => exists(join(d, n)));
    if (dir) return { kind: "app", argv: [join(dir, n), app] };
  }
  return { kind: "default", argv: ["xdg-open", url] };
}

function boardHost(root) {
  try {
    const j = JSON.parse(readFileSync(join(root, ".claude-plugin", "plugin.json"), "utf8"));
    const origin = new URL(j.mcpServers.hosted.url).origin;
    if (HOSTS.includes(origin)) return origin;
  } catch {
    // fall back to prod
  }
  return HOSTS[0];
}

// ---------------------------------------------------------------------------------------------------- the runner
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** One request to the runner on loopback. Resolves { status, body } or null on any failure. */
function ask(port, method, path, payload) {
  return new Promise((done) => {
    const data = payload === undefined ? null : JSON.stringify(payload);
    const headers = data === null ? {} : { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) };
    const rq = request({ host: LOOP_HOST, port, method, path, headers, agent: false, timeout: 2000 }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (d) => {
        if (body.length < 4096) body += d;
      });
      res.on("end", () => done({ status: res.statusCode, body }));
      res.on("error", () => done(null));
    });
    rq.on("timeout", () => rq.destroy());
    rq.on("error", () => done(null));
    rq.end(data === null ? undefined : data);
  });
}

/** The runner.json record ({ pid, port, version, proof }) when it is well formed, else null. */
function readRecord() {
  try {
    const j = JSON.parse(readFileSync(join(homedir(), ".buildpartner", "cos", "runner.json"), "utf8"));
    const ok = Number.isInteger(j.pid) && j.pid > 1 && Number.isInteger(j.port) && j.port >= 1024 && j.port <= 65535 && typeof j.version === "string" && /^[0-9a-f]{64}$/.test(j.proof);
    return ok ? { pid: j.pid, port: j.port, version: j.version, proof: j.proof } : null;
  } catch {
    return null;
  }
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return !!e && e.code === "EPERM";
  }
}

/** This plugin's version, or "" when plugin.json cannot be read (then no runner counts as the same version). */
function ownVersion(root) {
  try {
    return String(JSON.parse(readFileSync(join(root, ".claude-plugin", "plugin.json"), "utf8")).version || "");
  } catch {
    return "";
  }
}

/**
 * A live runner of this plugin's version: its pid is alive and a bare GET /v1/hello from loopback answers 401 (alive, not paired for this request).
 * A live runner of another version is stopped (POST /v1/stop { proof }) and null is returned, so a fresh one is started.
 */
async function liveRunner(root) {
  const rec = readRecord();
  if (!rec || !pidAlive(rec.pid)) return null;
  const r = await ask(rec.port, "GET", "/v1/hello");
  if (!r || r.status !== 401) return null;
  if (rec.version === ownVersion(root) && rec.version !== "") return rec;
  await ask(rec.port, "POST", "/v1/stop", challenge(rec.proof, "stop").body);
  for (let i = 0; i < 60 && pidAlive(rec.pid); i++) await sleep(50);
  return null;
}

/** Starts a runner, detached, and waits for it to write its own runner.json. Returns the record or null. */
async function startRunner(root) {
  const child = spawn(process.execPath, [join(root, "scripts", "cos-runner.mjs")], { detached: true, stdio: "ignore", cwd: tmpdir() });
  let failed = false;
  child.on("error", () => {
    failed = true;
  });
  child.unref();
  for (let i = 0; i < 100 && !failed; i++) {
    await sleep(50);
    const rec = readRecord();
    if (rec && rec.pid === child.pid) return rec;
  }
  return null;
}

const hmac = (proof, message) => createHmac("sha256", proof).update(message).digest("hex");

/** A fresh challenge for one request: { c, auth }, auth = HMAC-SHA256(key = the proof, route + "|" + c). The proof itself never leaves runner.json. */
function challenge(proof, route) {
  const c = randomBytes(32).toString("hex");
  return { c, body: { c, auth: hmac(proof, `${route}|${c}`) } };
}

/** The nonce answer is trusted only when its mac is HMAC-SHA256(proof, "reply|" + c + "|" + nonce) for the c this launcher sent. */
function macOk(proof, c, nonce, mac) {
  if (typeof mac !== "string" || !/^[0-9a-f]{64}$/.test(mac)) return false;
  const want = hmac(proof, `reply|${c}|${nonce}`);
  return timingSafeEqual(Buffer.from(want), Buffer.from(mac));
}

/** The pair url for a live or freshly started runner, or null (the caller then falls back to printing the board url). */
async function pairUrl(root) {
  const rec = (await liveRunner(root)) || (await startRunner(root));
  if (!rec) return null;
  const ch = challenge(rec.proof, "nonce");
  const r = await ask(rec.port, "POST", "/v1/nonce", ch.body);
  let nonce = null;
  let mac = null;
  try {
    ({ nonce, mac } = JSON.parse(r && r.status === 200 ? r.body : ""));
  } catch {
    return null;
  }
  if (typeof nonce !== "string" || !/^[A-Za-z0-9_-]{43,64}$/.test(nonce) || !macOk(rec.proof, ch.c, nonce, mac)) return null;
  try {
    return checkUrl(`${LOOP}:${rec.port}/pair?n=${nonce}`);
  } catch {
    return null;
  }
}

async function main() {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const boardUrl = boardHost(root) + BOARD_PATH;
  const target = await pairUrl(root).catch(() => null);
  if (target === null) {
    console.log("FALLBACK " + boardUrl);
    return;
  }
  const platform = process.platform;
  const run = (cmd, args) => {
    const r = spawnSync(cmd, args, { encoding: "utf8", timeout: 5000 });
    if (r.error) throw r.error;
    return { status: r.status, stdout: String(r.stdout || "") };
  };
  let p;
  try {
    p = planLaunch({ platform, defaultBrowser: detectDefaultBrowser(platform, run), boardUrl: target, exists: existsSync });
  } catch {
    console.log("FALLBACK " + boardUrl);
    return;
  }
  let failed = false;
  try {
    const c = spawn(p.argv[0], p.argv.slice(1), { detached: true, stdio: "ignore" });
    c.on("error", () => { failed = true; });
    c.unref();
    // an immediate spawn error arrives on the next tick
    setTimeout(() => {
      console.log(failed ? "FALLBACK " + boardUrl : "OPENED " + p.kind);
      process.exit(0);
    }, 150);
  } catch {
    console.log("FALLBACK " + boardUrl);
  }
}

let direct = false;
try { direct = !!process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { /* imported */ }
if (direct) main();
