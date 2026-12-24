// Shared runner helpers for cos-open.mjs (opens the board) and cos-run.mjs (asks the runner to start a Chief of Staff run).
// No credential, no file written, no shell string, and no call but to 127.0.0.1.
import { spawn } from "node:child_process";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { request } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

const HOSTS = ["https://www.buildpartner.ai", "https://dev.buildpartner.ai"];
const LOOP_HOST = "127.0.0.1";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const defaultRecordPath = () => join(homedir(), ".buildpartner", "cos", "runner.json");

/** One request to the runner on loopback. Resolves { status, body, headers } or null on any failure. */
export function ask(port, method, path, payload, extraHeaders = {}, timeoutMs = 2000) {
  return new Promise((done) => {
    const data = payload === undefined ? null : JSON.stringify(payload);
    const headers = { ...extraHeaders };
    if (data !== null) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = Buffer.byteLength(data);
    }
    const rq = request({ host: LOOP_HOST, port, method, path, headers, agent: false, timeout: timeoutMs }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (d) => {
        if (body.length < 4096) body += d;
      });
      res.on("end", () => done({ status: res.statusCode, body, headers: res.headers }));
      res.on("error", () => done(null));
    });
    rq.on("timeout", () => rq.destroy());
    rq.on("error", () => done(null));
    rq.end(data === null ? undefined : data);
  });
}

/** The runner.json record ({ pid, port, version, proof }) when it is well formed, else null. */
export function readRecord(recordPath = defaultRecordPath()) {
  try {
    const j = JSON.parse(readFileSync(recordPath, "utf8"));
    const ok = Number.isInteger(j.pid) && j.pid > 1 && Number.isInteger(j.port) && j.port >= 1024 && j.port <= 65535 && typeof j.version === "string" && /^[0-9a-f]{64}$/.test(j.proof);
    return ok ? { pid: j.pid, port: j.port, version: j.version, proof: j.proof } : null;
  } catch {
    return null;
  }
}

export function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return !!e && e.code === "EPERM";
  }
}

/** This plugin's version, or "" when plugin.json cannot be read (then no runner counts as the same version). */
export function ownVersion(root) {
  try {
    return String(JSON.parse(readFileSync(join(root, ".claude-plugin", "plugin.json"), "utf8")).version || "");
  } catch {
    return "";
  }
}

/** The board's origin: the plugin's own hosted host when it is one of ours (a dev build points at dev), else production. */
export function originFor(root) {
  try {
    const j = JSON.parse(readFileSync(join(root, ".claude-plugin", "plugin.json"), "utf8"));
    const origin = new URL(j.mcpServers.hosted.url).origin;
    if (HOSTS.includes(origin)) return origin;
  } catch {
    // fall back to prod
  }
  return HOSTS[0];
}

const hmac = (proof, message) => createHmac("sha256", proof).update(message).digest("hex");

/** A fresh challenge for one request: { c, body }, body = { c, auth }, auth = HMAC-SHA256(key = the proof, route + "|" + c). The proof itself never leaves runner.json. */
export function challenge(proof, route) {
  const c = randomBytes(32).toString("hex");
  return { c, body: { c, auth: hmac(proof, `${route}|${c}`) } };
}

/** The nonce answer is trusted only when its mac is HMAC-SHA256(proof, "reply|" + c + "|" + nonce) for the c this launcher sent. */
export function macOk(proof, c, nonce, mac) {
  if (typeof mac !== "string" || !/^[0-9a-f]{64}$/.test(mac)) return false;
  const want = hmac(proof, `reply|${c}|${nonce}`);
  return timingSafeEqual(Buffer.from(want), Buffer.from(mac));
}

/**
 * A live runner of this plugin's version: its pid is alive and a bare GET /v1/hello from loopback answers 401 (alive, not paired for this request).
 * A live runner of another version is stopped (POST /v1/stop { proof }) and null is returned, so a fresh one is started.
 */
export async function liveRunner(root, { recordPath = defaultRecordPath() } = {}) {
  const rec = readRecord(recordPath);
  if (!rec || !pidAlive(rec.pid)) return null;
  const r = await ask(rec.port, "GET", "/v1/hello");
  if (!r || r.status !== 401) return null;
  if (rec.version === ownVersion(root) && rec.version !== "") return rec;
  await ask(rec.port, "POST", "/v1/stop", challenge(rec.proof, "stop").body);
  for (let i = 0; i < 60 && pidAlive(rec.pid); i++) await sleep(50);
  return null;
}

/**
 * Starts a runner, detached, and waits for it to write its own runner.json. Returns the record or null. A runner that finds another one started in the
 * same moment ends itself (issue 1924), and then that one's record is the answer.
 */
export async function startRunner(root, { recordPath = defaultRecordPath(), runnerScript = join(root, "scripts", "cos-runner.mjs") } = {}) {
  const child = spawn(process.execPath, [runnerScript], { detached: true, stdio: "ignore", cwd: tmpdir() });
  let failed = false;
  let ended = false;
  child.on("error", () => {
    failed = true;
  });
  child.on("exit", () => {
    ended = true;
  });
  child.unref();
  for (let i = 0; i < 100 && !failed; i++) {
    await sleep(50);
    const rec = readRecord(recordPath);
    if (rec && (rec.pid === child.pid || (ended && rec.version === ownVersion(root) && pidAlive(rec.pid)))) return rec;
  }
  return null;
}

/** A live runner of this plugin's version, or a freshly started one. Resolves its record, or null. */
export async function ensureRunner(root, opts = {}) {
  return (await liveRunner(root, opts)) || (await startRunner(root, opts));
}

/**
 * Pairs with a runner server to server and returns its cookie secret, or null.
 * POST /v1/nonce with the proof challenge, check the reply mac, then GET /pair?n= and read the bp_runner cookie.
 */
export async function pairRunner(rec) {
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
  const p = await ask(rec.port, "GET", `/pair?n=${nonce}`);
  if (!p || p.status !== 302) return null;
  const raw = p.headers["set-cookie"];
  for (const line of Array.isArray(raw) ? raw : raw ? [raw] : []) {
    const m = /^bp_runner=([0-9a-f]{64});/.exec(String(line));
    if (m) return m[1];
  }
  return null;
}
