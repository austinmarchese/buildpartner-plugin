// Issue 2180 piece 3: opens the local Chief of Staff window in its own Chrome window.
// Plain ESM, Node built-ins only. Spawns with argument arrays and shell false.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn as spawnProcess } from "node:child_process";

const URL_RE = /^http:\/\/127\.0\.0\.1:(4782[3-9]|4783[0-2])\/$/;
const MAC_CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const LINUX_CHROME_NAMES = ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"];

function launch(spawn, command, args) {
  const child = spawn(command, args, { detached: true, stdio: "ignore", shell: false });
  // Issue 2212 W4: swallow a spawn error such as a missing binary so it cannot throw.
  if (child && typeof child.on === "function") child.on("error", () => {});
  child.unref();
  return child;
}

export function openAppWindow(url, deps = {}) {
  if (typeof url !== "string" || !URL_RE.test(url)) {
    throw new Error("invalid cos-local url");
  }
  const platform = deps.platform ?? process.platform;
  const existsSync = deps.existsSync ?? fs.existsSync;
  const spawn = deps.spawn ?? spawnProcess;
  const env = deps.env ?? process.env;

  if (platform === "darwin") {
    if (existsSync(MAC_CHROME)) {
      launch(spawn, MAC_CHROME, ["--app=" + url]);
      return { browser: "chrome" };
    }
    launch(spawn, "open", [url]);
    return { browser: "default" };
  }

  if (platform === "linux") {
    // Issue 2212 W3: only absolute PATH entries count, so ".", "" or "bin" are skipped.
    const dirs = String(env.PATH || "").split(":").filter((dir) => dir && path.isAbsolute(dir));
    for (const name of LINUX_CHROME_NAMES) {
      for (const dir of dirs) {
        const candidate = path.join(dir, name);
        if (existsSync(candidate)) {
          launch(spawn, candidate, ["--app=" + url]);
          return { browser: "chrome" };
        }
      }
    }
    launch(spawn, "xdg-open", [url]);
    return { browser: "default" };
  }

  if (platform === "win32") {
    const roots = [env.ProgramFiles, env["ProgramFiles(x86)"], env.LocalAppData];
    for (const root of roots) {
      if (!root) continue;
      const candidate = path.join(root, "Google", "Chrome", "Application", "chrome.exe");
      if (existsSync(candidate)) {
        launch(spawn, candidate, ["--app=" + url]);
        return { browser: "chrome" };
      }
    }
    launch(spawn, "explorer.exe", [url]);
    return { browser: "default" };
  }

  launch(spawn, "xdg-open", [url]);
  return { browser: "default" };
}

const invokedPath = process.argv[1];
let direct = false;
try { direct = !!invokedPath && fs.realpathSync(invokedPath) === fs.realpathSync(fileURLToPath(import.meta.url)); } catch { direct = false; }
if (direct) {
  try {
    openAppWindow(process.argv[2]);
  } catch (err) {
    process.stderr.write("cos-local: " + String(err && err.message ? err.message : err) + "\n");
    process.exitCode = 1;
  }
}
