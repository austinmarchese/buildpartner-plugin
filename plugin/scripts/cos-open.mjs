#!/usr/bin/env node
// Issue 2128: opens the hosted Chief of Staff board in an app window of the member's own browser.
// A pure planner plus a thin runner. No credential, no file written, no network, no shell string.
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HOSTS = ["https://www.buildpartner.ai", "https://dev.buildpartner.ai"];
const BOARD_PATH = "/dashboard/chief-of-staff";

// Issue 2128: strict check, https, an allowlisted host, the exact path, nothing else.
function checkUrl(u) {
  if (typeof u !== "string") throw new Error("bad url");
  for (const h of HOSTS) if (u === h + BOARD_PATH) return u;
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

function main() {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const boardUrl = boardHost(root) + BOARD_PATH;
  const platform = process.platform;
  const run = (cmd, args) => {
    const r = spawnSync(cmd, args, { encoding: "utf8", timeout: 5000 });
    if (r.error) throw r.error;
    return { status: r.status, stdout: String(r.stdout || "") };
  };
  let p;
  try {
    p = planLaunch({ platform, defaultBrowser: detectDefaultBrowser(platform, run), boardUrl, exists: existsSync });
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
