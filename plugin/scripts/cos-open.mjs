#!/usr/bin/env node
// Issue 2128: opens the hosted Chief of Staff board in the member's own browser, as a normal tab (directive 2275: never an app window).
// A pure planner plus a thin runner. No credential, no file written, no shell string, and no call but to 127.0.0.1.
// With the local runner (cos-runner.mjs) it opens the runner's pair url, which sets the pairing cookie and redirects to the board.
import { spawn } from "node:child_process";
import { readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ask, challenge, ensureRunner as sharedEnsureRunner, macOk } from "./cos-run-shared.mjs";

const HOSTS = ["https://www.buildpartner.ai", "https://dev.buildpartner.ai"];
const BOARD_PATH = "/dashboard/chief-of-staff";
const LOOP = "http://127.0.0.1";

// Issue 2128: strict check. Either https, an allowlisted host and the exact board path, or the runner's pair url on loopback
// (a port, /pair, one nonce). Nothing else.
function checkUrl(u) {
  if (typeof u !== "string") throw new Error("bad url");
  for (const h of HOSTS) if (u === h + BOARD_PATH) return u;
  if (u.startsWith(LOOP + ":") && /^\d{4,5}\/pair\?n=[A-Za-z0-9_-]{43,64}$/.test(u.slice(LOOP.length + 1))) return u;
  throw new Error("bad url");
}

// Kept as an export for its parser tests. Since directive 2275 the launcher no longer calls it: every plan is a normal tab.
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

/**
 * Directive 2275: the board, or the runner's pair url, always opens as a normal tab of the default browser. Never an app window.
 * defaultBrowser and exists are accepted and ignored, so callers written for the old planner still work.
 */
export function planLaunch({ platform, boardUrl }) {
  const url = checkUrl(boardUrl);
  if (platform === "darwin") return { kind: "default", argv: ["open", url] };
  if (platform === "win32") return { kind: "default", argv: ["rundll32", "url.dll,FileProtocolHandler", url] };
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
const RUNNER_SCRIPT = "scripts/cos-runner.mjs";
const RUNNER_RECORD = join(".buildpartner", "cos", "runner.json");

/**
 * Directive 2275 N10: a live runner of this plugin's version, or a freshly started one. Resolves its record, or null.
 * cos-app.mjs calls it too, so the local window's launcher starts the runner the same way.
 */
export async function ensureRunner(root) {
  return sharedEnsureRunner(root, { runnerScript: join(root, RUNNER_SCRIPT), recordPath: join(homedir(), RUNNER_RECORD) });
}

/** The pair url for a live or freshly started runner, or null (the caller then falls back to printing the board url). */
async function pairUrl(root) {
  const rec = await ensureRunner(root);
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
  let p;
  try {
    p = planLaunch({ platform, boardUrl: target });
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
