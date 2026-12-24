#!/usr/bin/env node
// Issue 2209: opens the local Chief of Staff app in its own window.
// Starts the bundled local server on 127.0.0.1, reads its URL line, and opens that address with openAppWindow.
// No credential, no shell string, and no network call of its own. The only files written are a local window's launch file (below) and, for a list
// kept on this Mac, the Dock app's 7-day mark (issue 1924).
// Directive 2275 N10: it also starts the local runner through cos-open's ensureRunner. The window never waits on it,
// so a runner that fails or is slow never stops the window from opening.
// Local slice 1c K1 and K8: a local window's line carries a one-time code. That code never reaches a command line or this
// launcher's output: launch.mjs writes it into a 0600 launch file in a 0700 folder, and the browser is handed that file's URL.
import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
// The hosted window's bare root, or a local window's one-time launch URL (local slice 1b K3), nothing else.
const URL_RE = /^COS_LOCAL_URL=(http:\/\/127\.0\.0\.1:(4782[3-9]|4783[0-2])\/(?:__cos_local\/open\?code=[0-9a-f]{64})?)$/;
const OPEN_RE = /^http:\/\/127\.0\.0\.1:(\d+)\/__cos_local\/open\?code=([0-9a-f]{64})$/;

/** The URL to open: the hosted root unchanged, or for a local window the file URL of a fresh launch file. Null when that file can't be written. */
async function launchTarget(url) {
  const m = OPEN_RE.exec(url);
  if (!m) return url;
  try {
    const mod = await import(pathToFileURL(join(ROOT, "cos-local", "launch.mjs")).href);
    const f = mod.writeLaunchFile(join(homedir(), ".buildpartner", "cos"), Number(m[1]), m[2]);
    return f && typeof f.url === "string" ? f.url : null;
  } catch {
    return null;
  }
}
const TIMEOUT_MS = 5000;

function stopChild(child) {
  try {
    child.kill("SIGKILL");
  } catch {
    // already gone
  }
}

function releaseChild(child) {
  try {
    if (child.stdout) child.stdout.destroy();
  } catch {
    // already gone
  }
  try {
    if (child.stderr) child.stderr.destroy();
  } catch {
    // already gone
  }
  try {
    child.unref();
  } catch {
    // already gone
  }
}

function startServer(serverPath, bundleDir) {
  return new Promise((resolveWait) => {
    let done = false;
    let timer = null;
    let child;
    const finish = (result) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      resolveWait(result);
    };
    try {
      child = spawn(process.execPath, [serverPath, "--dir", bundleDir], {
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
        shell: false,
      });
    } catch {
      finish({ reason: "no-node" });
      return;
    }
    child.on("error", () => finish({ reason: "no-node" }));
    let buf = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("error", () => {});
    child.stderr.on("error", () => {});
    child.stderr.resume();
    child.stdout.on("data", (chunk) => {
      if (done) return;
      buf += chunk;
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      const first = buf.slice(0, nl).replace(/\r$/, "");
      const m = URL_RE.exec(first);
      if (!m) {
        stopChild(child);
        finish({ reason: "no-url" });
        return;
      }
      releaseChild(child);
      finish({ reason: "ok", url: m[1] });
    });
    child.on("close", (code) => {
      if (done) return;
      finish({ reason: "server-exit-" + (code === null ? 1 : code) });
    });
    timer = setTimeout(() => {
      stopChild(child);
      finish({ reason: "no-url" });
    }, TIMEOUT_MS);
  });
}

/**
 * Issue 2209: waits for the browser child to start. Resolves "ok" on its spawn event,
 * and "open-failed" on its error event, on a throw, or when the timeout runs out.
 */
export function openAndWait(url, openAppWindow, spawnImpl, timeoutMs = 2000) {
  return new Promise((resolveWait) => {
    let done = false;
    let timer = null;
    const finish = (value) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      resolveWait(value);
    };
    const wrapped = (...args) => {
      const child = spawnImpl(...args);
      if (child && typeof child.once === "function") {
        child.once("error", () => finish("open-failed"));
        child.once("spawn", () => finish("ok"));
      } else if (child && typeof child.on === "function") {
        child.on("error", () => finish("open-failed"));
        child.on("spawn", () => finish("ok"));
      }
      return child;
    };
    try {
      openAppWindow(url, { spawn: wrapped });
    } catch {
      finish("open-failed");
      return;
    }
    timer = setTimeout(() => finish("open-failed"), timeoutMs);
  });
}

async function openWindow(url) {
  const mod = await import(pathToFileURL(join(ROOT, "cos-local", "open-window.mjs")).href);
  if (process.env.COS_APP_DRY_RUN === "1") {
    let command = null;
    let args = null;
    const recordingSpawn = (cmd, argv) => {
      command = cmd;
      args = argv;
      return { unref() {} };
    };
    mod.openAppWindow(url, { spawn: recordingSpawn });
    return "OPENED " + url + " DRY " + JSON.stringify({ command, args });
  }
  const outcome = await openAndWait(url, mod.openAppWindow, spawn);
  if (outcome !== "ok") return "FAILED open-failed";
  return "OPENED " + url;
}

function emit(line, code) {
  process.stdout.write(line + "\n", () => {
    const grace = new Promise((done) => setTimeout(done, RUNNER_GRACE_MS));
    Promise.race([runnerSettled, grace]).then(() => process.exit(code));
  });
}

// Directive 2275 N10: how long the process may stay up after its one line, so a runner start already under way gets to spawn its
// detached child. The window and the line never wait on it.
const RUNNER_GRACE_MS = 2000;
let runnerSettled = Promise.resolve();

/**
 * Starts the runner once, in the background, through cos-open's ensureRunner. Loaded on demand, so a copy of this launcher
 * without cos-open.mjs still opens the window. A throw, a rejection or a missing module is dropped; a dry run starts nothing.
 */
function startRunnerInBackground() {
  if (process.env.COS_APP_DRY_RUN === "1") return;
  runnerSettled = import("./cos-open.mjs").then((mod) => mod.ensureRunner(ROOT)).then(() => {}, () => {});
}

/**
 * Directive 2539 (LM12, LM13): the member's local-only setting, read by the guard's rules: "on", "off" or "unreadable". Loaded on demand, like
 * the runner, so a copy of this launcher without cos-local-mode.mjs still opens the window; null then.
 */
async function localMode() {
  try {
    return (await import("./cos-local-mode.mjs")).localModeOn();
  } catch {
    return null;
  }
}

/**
 * Issue 1924: the window opened, so the Dock app's 7-day mark starts again. Only for a list kept on this Mac, where the cos-app command asks no
 * server before it marks either. For a signed-in window the mark stands for the server's yes, which only that command asks for.
 */
async function renewMark() {
  if (process.platform === "win32" || process.env.COS_APP_DRY_RUN === "1") return;
  try {
    (await import("./cos-app-mark.mjs")).markOk();
  } catch {
    // the mark stays as it was
  }
}

async function main() {
  if (process.argv.includes("--mark-ok")) {
    const { markOk } = await import("./cos-app-mark.mjs");
    const line = markOk();
    process.stdout.write(line + "\n", () => process.exit(line.startsWith("FAILED") ? 1 : 0));
    return;
  }
  // D7b: --make-app builds the Dock launcher and does nothing else: no server, no window, no runner.
  if (process.argv.includes("--make-app")) {
    const { makeApp } = await import("./cos-app-make.mjs");
    const line = makeApp();
    process.stdout.write(line + "\n", () => process.exit(line.startsWith("FAILED") ? 1 : 0));
    return;
  }
  // LM12: --if-local is the open skills' first step. Off prints OFF and opens nothing. A setting that can't be read never opens a hosted window.
  const ifLocal = process.argv.includes("--if-local");
  const mode = await localMode();
  if (mode === "unreadable" || (ifLocal && mode === null)) {
    process.stdout.write("FAILED settings\n", () => process.exit(1));
    return;
  }
  if (ifLocal && mode === "off") {
    process.stdout.write("OFF\n", () => process.exit(0));
    return;
  }
  startRunnerInBackground();
  const serverPath = join(ROOT, "cos-local", "server.mjs");
  const bundleDir = join(ROOT, "cos-local", "bundle");
  const started = await startServer(serverPath, bundleDir);
  if (started.reason !== "ok") {
    emit("FAILED " + started.reason, 1);
    return;
  }
  const target = await launchTarget(started.url);
  if (!target) {
    emit("FAILED open-failed", 1);
    return;
  }
  let line;
  try {
    line = await openWindow(target);
  } catch {
    emit("FAILED open-failed", 1);
    return;
  }
  if (line.startsWith("FAILED")) {
    emit(line, 1);
    return;
  }
  if (mode === "on") await renewMark();
  emit(line, 0);
}

let direct = false;
try {
  direct = !!process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
} catch {
  // imported
}
if (direct) void main();
