#!/usr/bin/env node
// Issue 2209: opens the local Chief of Staff app in its own window.
// Starts the bundled local server on 127.0.0.1, reads its URL line, and opens that address with openAppWindow.
// No credential, no file written, no shell string, and no network call of its own.
// Directive 2275 N10: it also starts the local runner through cos-open's ensureRunner. The window never waits on it,
// so a runner that fails or is slow never stops the window from opening.
import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const URL_RE = /^COS_LOCAL_URL=(http:\/\/127\.0\.0\.1:(4782[3-9]|4783[0-2])\/)$/;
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

async function main() {
  startRunnerInBackground();
  const serverPath = join(ROOT, "cos-local", "server.mjs");
  const bundleDir = join(ROOT, "cos-local", "bundle");
  const started = await startServer(serverPath, bundleDir);
  if (started.reason !== "ok") {
    emit("FAILED " + started.reason, 1);
    return;
  }
  let line;
  try {
    line = await openWindow(started.url);
  } catch {
    emit("FAILED open-failed", 1);
    return;
  }
  if (line.startsWith("FAILED")) {
    emit(line, 1);
    return;
  }
  emit(line, 0);
}

let direct = false;
try {
  direct = !!process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
} catch {
  // imported
}
if (direct) void main();
