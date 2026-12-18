// Issue 2180 piece 3: local server for the Chief of Staff bundle.
// Serves three bundled files on 127.0.0.1 only. Plain ESM, Node built-ins only.
// Spec 2277: it also signs the window in with the member's passkey (a loopback PKCE flow against the hosted authorize page),
// holds the hosted tokens in memory only, forwards the three Chief of Staff routes, and reaches the local runner for Run now.
// Nothing is written to disk: the only reads are the bundle, the plugin manifest (for the hosted origin) and the runner record.

import http from "node:http";
import https from "node:https";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";

const PORTS = [47823, 47824, 47825, 47826, 47827, 47828, 47829, 47830, 47831, 47832];
const CSP =
  "default-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

const STATIC_ROUTES = new Map([
  ["/", { name: "index.html", type: "text/html; charset=utf-8" }],
  ["/index.html", { name: "index.html", type: "text/html; charset=utf-8" }],
  ["/app.js", { name: "app.js", type: "text/javascript; charset=utf-8" }],
  ["/app.css", { name: "app.css", type: "text/css; charset=utf-8" }],
]);

const BUNDLE_NAMES = ["index.html", "app.js", "app.css"];

const bundleFiles = new Map();

// Spec 2277 L3: the hosted origin is fixed in code. Production, or the dev host when this plugin's own manifest points at it
// (the bp-dev build rewrites mcpServers.hosted.url; cos-runner.mjs and cos-open.mjs pick their origin the same way).
// Never from a request or the environment.
const HOSTS = ["https://www.buildpartner.ai", "https://dev.buildpartner.ai"];
const HOSTED = (() => {
  try {
    const manifest = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", ".claude-plugin", "plugin.json");
    const origin = new URL(JSON.parse(fs.readFileSync(manifest, "utf8")).mcpServers.hosted.url).origin;
    if (HOSTS.includes(origin)) return origin;
  } catch {
    // fall through to production
  }
  return HOSTS[0];
})();
// A test stands a loopback stub in for the hosted origin; nothing else is accepted.
const TEST_UPSTREAM = /^http:\/\/127\.0\.0\.1:(\d{1,5})$/;
// A loopback stub on a real port only (1 to 65535): a base the URL parser rejects is refused up front, never built into a Location.
const testUpstream = (s) => {
  const m = TEST_UPSTREAM.exec(s);
  return !!m && Number(m[1]) >= 1 && Number(m[1]) <= 65535;
};

const COS_ROUTES = new Set(["/api/cos/items", "/api/cos/rules", "/api/cos/team"]);
// Spec 2277 Amendment 4: exactly the runner routes the page calls (local-ai.tsx), each with the methods it uses there.
const RUNNER_ROUTES = new Map([
  ["/runner/v1/hello", ["GET"]],
  ["/runner/v1/run", ["GET", "POST"]],
  ["/runner/v1/run/stop", ["POST"]],
  ["/runner/v1/send", ["POST"]],
  ["/runner/v1/lookup", ["POST"]],
  ["/runner/v1/channels", ["POST"]],
  ["/runner/v1/ask", ["POST"]],
  ["/runner/v1/recheck", ["POST"]],
]);
const TOKEN_PATH = "/api/buildpartner/cos-local/token";
const AUTHORIZE_PATH = "/cos-local/authorize";
const STATE_MS = 10 * 60 * 1000; // a sign-in started and not finished within 10 minutes is dropped
const ACCESS_MAX_S = 3600;
const REFRESH_MS = 12 * 60 * 60 * 1000; // spec 2277 Amendment 1: 12 h from the passkey sign-in, whatever later refreshes return
const ACCESS_MARGIN_MS = 30_000;
const MAX_PENDING = 16;
const MAX_SESSIONS = 8;
const MAX_PAGE_BODY = 1024 * 1024;
const MAX_UPSTREAM_BODY = 8 * 1024 * 1024;
const UPSTREAM_TIMEOUT_MS = 20_000;
// Ask, Re-check, lookup, channels and send each run Claude on the runner for up to 120 s after its version and guard checks. The wait
// must outlast that: a send cut off here could still post, and the page would release and retry it.
const RUNNER_TIMEOUT_MS = 180_000;
const RUNNER_COOKIE = "bp_runner";
const SAFE_QUERY = /^[A-Za-z0-9\-._~%!$&'()*+,;=:@/?]*$/;
const SESSION_ID = /^[A-Za-z0-9_-]{43}$/;
const STATE_RE = /^[A-Za-z0-9_-]{43}$/;
const CODE_RE = /^[A-Za-z0-9._~-]{1,4096}$/;
const TOKEN_RE = /^[A-Za-z0-9._~+/=-]{1,8192}$/;
const SIGN_IN_REQUIRED = '{"code":"sign_in_required"}';

// Write the line, then exit once it is flushed: on a macOS pipe a write is async, and exiting at once can drop it.
function writeThenExit(stream, line, code) {
  stream.write(line, () => process.exit(code));
}

function send(res, isHead, status, type, body, extra = {}) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body), "utf8");
  res.writeHead(status, {
    "Content-Security-Policy": CSP,
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Cache-Control": "no-store",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Content-Type": type,
    "Content-Length": String(buf.length),
    ...extra,
  });
  if (isHead) res.end();
  else res.end(buf);
}

const sendJson = (res, status, body) => send(res, false, status, "application/json", body);
const signInRequired = (res) => sendJson(res, 401, SIGN_IN_REQUIRED);
const b64url = (n) => randomBytes(n).toString("base64url");

// Issue 2212 W1: build the request handler per server, closed over that server's own port and bundle.
// Spec 2277: each handler also owns its sign-ins in progress, its window sessions and its runner pairing, all in memory.
export function makeHandler(state = {}) {
  // Issue 2212 W1b: validate the port once; an invalid one fails closed with the same 421 the gate sends.
  const rawPort = state ? state.port : undefined;
  const port = Number.isInteger(rawPort) && rawPort >= 1 && rawPort <= 65535 ? rawPort : null;
  const rawUpstream = state ? state.upstream : undefined;
  const upstream = rawUpstream === undefined ? HOSTED : typeof rawUpstream === "string" && (HOSTS.includes(rawUpstream) || testUpstream(rawUpstream)) ? rawUpstream : null;
  if (port === null || upstream === null) {
    return function rejectInvalidPort(req, res) {
      send(res, req.method === "HEAD", 421, "text/plain; charset=utf-8", "misdirected");
    };
  }
  const ctx = {
    port,
    upstream,
    files: state.bundleFiles ?? bundleFiles,
    cookieName: `bp_cos_local_${port}`,
    pending: new Map(), // state -> { verifier, at }
    sessions: new Map(), // window id -> { access, accessExp, refresh, refreshExp, refreshing }
    runner: null, // { pid, port, proof, secret }
  };
  return function handleRequest(req, res) {
    handleRequestWith(req, res, ctx).catch(() => {
      try {
        if (!res.headersSent) sendJson(res, 500, '{"code":"error"}');
        else res.destroy();
      } catch {
        // the response is already gone
      }
    });
  };
}

async function handleRequestWith(req, res, ctx) {
  const isHead = req.method === "HEAD";
  const activePort = ctx.port;
  const url = String(req.url || "");
  const q = url.indexOf("?");
  const pathname = q < 0 ? url : url.slice(0, q);
  const rawQuery = q < 0 ? "" : url.slice(q + 1);
  const method = req.method || "GET";

  // Gate first, before any routing, static read or health answer.
  const host = req.headers.host;
  if (host !== `127.0.0.1:${activePort}`) {
    req.resume();
    send(res, isHead, 421, "text/plain; charset=utf-8", "misdirected");
    return;
  }
  const origin = req.headers.origin;
  if (origin !== undefined && origin !== `http://127.0.0.1:${activePort}`) {
    req.resume();
    send(res, isHead, 403, "text/plain; charset=utf-8", "forbidden");
    return;
  }
  const site = req.headers["sec-fetch-site"];
  // Spec 2277 A2.2: the one exception. The hosted authorize page sends the browser back to /callback, which arrives cross-site,
  // so a cross-site GET to /callback passes only as a top-level navigation. Every other cross-site request is refused as before.
  const topNav = method === "GET" && site === "cross-site" && req.headers["sec-fetch-mode"] === "navigate" && req.headers["sec-fetch-dest"] === "document";
  const callbackNav = topNav && pathname === "/callback";
  // Spec 2277 A6.1: /callback answers 302 to /, and the browser carries the cross-site initiator through that redirect. So exactly
  // GET / with no query also passes as a top-level navigation. It is only the static index under the same CSP, and sets no cookie.
  const landingNav = topNav && url === "/";
  if (site !== undefined && site !== "same-origin" && site !== "none" && !callbackNav && !landingNav) {
    req.resume();
    send(res, isHead, 403, "text/plain; charset=utf-8", "forbidden");
    return;
  }

  if (pathname.startsWith("/api/cos/")) return cosApi(req, res, ctx, pathname, rawQuery, method);
  if (pathname.startsWith("/runner/")) return runnerApi(req, res, ctx, pathname, rawQuery, method);
  if (pathname === "/signin" || pathname === "/callback") {
    if (method !== "GET") {
      req.resume();
      send(res, isHead, 405, "text/plain; charset=utf-8", "method not allowed");
      return;
    }
    if (pathname === "/signin") return startSignIn(res, ctx);
    return finishSignIn(res, ctx, rawQuery);
  }
  if (method !== "GET" && method !== "HEAD") {
    req.resume();
    send(res, isHead, 405, "text/plain; charset=utf-8", "method not allowed");
    return;
  }
  if (pathname === "/__cos_local/health" && method === "GET") {
    send(res, isHead, 200, "application/json", '{"app":"bp-cos-local","v":1}');
    return;
  }
  const route = STATIC_ROUTES.get(pathname);
  if (route) {
    const file = ctx.files.get(route.name);
    if (!file) {
      send(res, isHead, 404, "text/plain; charset=utf-8", "not found");
      return;
    }
    send(res, isHead, 200, route.type, file);
    return;
  }
  send(res, isHead, 404, "text/plain; charset=utf-8", "not found");
}

// ------------------------------------------------------------------------------------------------------------------ sign-in
/** GET /signin: a fresh state and PKCE verifier, held in memory only, then the window goes to the hosted authorize page. */
function startSignIn(res, ctx) {
  const now = Date.now();
  for (const [s, p] of ctx.pending) if (now - p.at > STATE_MS) ctx.pending.delete(s);
  while (ctx.pending.size >= MAX_PENDING) ctx.pending.delete(ctx.pending.keys().next().value);
  const st = b64url(32);
  const verifier = b64url(32);
  const challenge = createHash("sha256").update(verifier, "ascii").digest("base64url");
  ctx.pending.set(st, { verifier, at: now });
  const query = new URLSearchParams({ redirect_uri: `http://127.0.0.1:${ctx.port}/callback`, state: st, code_challenge: challenge });
  send(res, false, 302, "text/plain; charset=utf-8", "", { Location: `${ctx.upstream}${AUTHORIZE_PATH}?${query}` });
}

function signInFailed(res, status) {
  send(res, false, status, "text/html; charset=utf-8", '<!doctype html><html><body><p>Sign-in didn\'t finish.</p><p><a href="/">Try again</a></p></body></html>\n');
}

/** GET /callback?code=&state=: the state is taken once (before any await, so two callbacks race safely), then the code is exchanged server to server. */
async function finishSignIn(res, ctx, rawQuery) {
  const params = new URLSearchParams(rawQuery);
  const st = params.get("state") || "";
  const code = params.get("code") || "";
  if (!STATE_RE.test(st) || !CODE_RE.test(code)) return signInFailed(res, 400);
  const entry = ctx.pending.get(st);
  if (!entry) return signInFailed(res, 400);
  ctx.pending.delete(st);
  const started = Date.now();
  if (started - entry.at > STATE_MS) return signInFailed(res, 400);
  const got = await tokenCall(ctx.upstream, { grant_type: "authorization_code", code, code_verifier: entry.verifier, redirect_uri: `http://127.0.0.1:${ctx.port}/callback` });
  if (!got || typeof got.refresh_token !== "string" || !TOKEN_RE.test(got.refresh_token)) return signInFailed(res, 400);
  const now = Date.now();
  const id = b64url(32);
  while (ctx.sessions.size >= MAX_SESSIONS) ctx.sessions.delete(ctx.sessions.keys().next().value);
  ctx.sessions.set(id, { access: got.access, accessExp: got.accessExp, refresh: got.refresh_token, refreshExp: now + REFRESH_MS, refreshing: null });
  send(res, false, 302, "text/plain; charset=utf-8", "", {
    Location: "/",
    "Set-Cookie": `${ctx.cookieName}=${id}; HttpOnly; SameSite=Strict; Path=/`,
  });
}

/** The token route, server to server. Resolves { access, accessExp, refresh_token? } on a 200 with an access token, else null. */
async function tokenCall(base, payload) {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  const r = await outbound(base, "POST", TOKEN_PATH, { Accept: "application/json", "Content-Type": "application/json", "Content-Length": String(body.length) }, body, 64 * 1024, UPSTREAM_TIMEOUT_MS);
  if (!r || r.status !== 200) return null;
  let data;
  try {
    data = JSON.parse(r.buf.toString("utf8"));
  } catch {
    return null;
  }
  if (!data || typeof data.access_token !== "string" || !TOKEN_RE.test(data.access_token)) return null;
  const life = Number.isFinite(data.expires_in) && data.expires_in > 0 ? Math.min(data.expires_in, ACCESS_MAX_S) : ACCESS_MAX_S;
  return { access: data.access_token, accessExp: Date.now() + life * 1000, refresh_token: data.refresh_token };
}

/** This window's live session from its cookie, or null. A session past its 12 h ends here. */
function sessionOf(req, ctx) {
  for (const part of String(req.headers.cookie || "").split(";")) {
    const i = part.indexOf("=");
    if (i < 0 || part.slice(0, i).trim() !== ctx.cookieName) continue;
    const id = part.slice(i + 1).trim();
    if (!SESSION_ID.test(id)) continue;
    const sess = ctx.sessions.get(id);
    if (!sess) continue;
    if (Date.now() >= sess.refreshExp) {
      ctx.sessions.delete(id);
      continue;
    }
    return { id, sess };
  }
  return null;
}

/** One refresh at a time per window. Resolves the new access token, or null after ending the session. */
function refreshSession(ctx, id, sess) {
  if (!sess.refreshing) {
    sess.refreshing = (async () => {
      try {
        if (Date.now() >= sess.refreshExp) return null;
        const got = await tokenCall(ctx.upstream, { grant_type: "refresh_token", refresh_token: sess.refresh });
        if (!got) return null;
        sess.access = got.access;
        sess.accessExp = got.accessExp;
        if (typeof got.refresh_token === "string" && TOKEN_RE.test(got.refresh_token)) sess.refresh = got.refresh_token;
        return sess.access;
      } finally {
        sess.refreshing = null;
      }
    })().then((tok) => {
      if (!tok) ctx.sessions.delete(id);
      return tok;
    });
  }
  return sess.refreshing;
}

async function accessFor(ctx, id, sess) {
  if (sess.refreshing) return sess.refreshing;
  if (Date.now() < sess.accessExp - ACCESS_MARGIN_MS) return sess.access;
  return refreshSession(ctx, id, sess);
}

// ------------------------------------------------------------------------------------------------------------------ the proxy
/** Spec 2277 L3: /api/cos/{items,rules,team} only, forwarded with the window's Bearer and nothing else from the page. */
async function cosApi(req, res, ctx, pathname, rawQuery, method) {
  if (!COS_ROUTES.has(pathname)) {
    req.resume();
    return send(res, false, 404, "text/plain; charset=utf-8", "not found");
  }
  if (method !== "GET" && method !== "POST") {
    req.resume();
    return send(res, false, 405, "text/plain; charset=utf-8", "method not allowed");
  }
  if (!SAFE_QUERY.test(rawQuery)) {
    req.resume();
    return sendJson(res, 400, '{"code":"bad_request"}');
  }
  const found = sessionOf(req, ctx);
  if (!found) {
    req.resume();
    return signInRequired(res);
  }
  let body = null;
  if (method === "POST") {
    const got = await readBody(req, MAX_PAGE_BODY);
    if (!got) return;
    if (got.over) return sendJson(res, 413, '{"code":"too_big"}');
    body = got.buf;
  } else {
    req.resume();
  }
  const target = `/api/buildpartner/cos/${pathname.slice("/api/cos/".length)}${rawQuery ? `?${rawQuery}` : ""}`;
  const call = (token) => {
    const headers = { Accept: "application/json", Authorization: `Bearer ${token}` };
    if (body) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = String(body.length);
    }
    return outbound(ctx.upstream, method, target, headers, body, MAX_UPSTREAM_BODY, UPSTREAM_TIMEOUT_MS);
  };
  const { id, sess } = found;
  let token = await accessFor(ctx, id, sess);
  if (!token) return signInRequired(res);
  let r = await call(token);
  if (tokenRefused(r)) {
    // The access token was refused before its hour (revoked, or the clocks differ): one refresh, then one retry. A refusal did no work upstream.
    const next = sess.access !== token ? sess.access : await refreshSession(ctx, id, sess);
    if (!next || !ctx.sessions.has(id)) return signInRequired(res);
    token = next;
    r = await call(token);
    if (tokenRefused(r)) {
      ctx.sessions.delete(id);
      return signInRequired(res);
    }
  }
  return relay(res, r);
}

// Spec 2277 A6.2: lib/auth.ts answers a cos_local token that fails its checks (revoked, expired, unknown) like a forged one, with exactly
// this body and a 404. Only that 404 counts as a refused token; a 404 with any other body is the route's own answer and is relayed as is.
const USER_NOT_FOUND = '{"error":"User not found"}';

/** True when the upstream refused the access token itself: a 401, or the 404 that lib/auth.ts sends for a token it does not accept. */
function tokenRefused(r) {
  if (!r) return false;
  if (r.status === 401) return true;
  return r.status === 404 && !r.over && r.buf.toString("utf8").trim() === USER_NOT_FOUND;
}

/** The upstream status and JSON body, under this server's own headers. No upstream header (Set-Cookie included) comes through. */
function relay(res, r) {
  if (!r) return sendJson(res, 502, '{"code":"upstream_unreachable"}');
  if (r.over || !/^application\/json\b/i.test(r.type)) return sendJson(res, 502, '{"code":"upstream_error"}');
  return send(res, false, r.status, "application/json", r.buf);
}

/** The page's request body, or { over: true } past max (the rest is drained), or null when the connection died. */
function readBody(req, max) {
  return new Promise((resolveBody) => {
    const parts = [];
    let size = 0;
    let over = false;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > max) {
        over = true;
        parts.length = 0;
      } else if (!over) {
        parts.push(chunk);
      }
    });
    req.on("end", () => resolveBody(over ? { over: true } : { buf: Buffer.concat(parts) }));
    req.on("error", () => resolveBody(null));
    req.on("aborted", () => resolveBody(null));
  });
}

/**
 * One outbound request with exactly the headers given (Node adds Host and Connection). node:https for the hosted origin,
 * node:http only for a loopback origin. Resolves { status, type, headers, buf, over } or null on any failure.
 */
function outbound(base, method, target, headers, body, maxBytes, timeoutMs) {
  return new Promise((resolveOut) => {
    let settled = false;
    // Spec 2277 A9.4: declared before any early done(null), so a throw while building the request resolves null, never a ReferenceError.
    let timer = null;
    const done = (v) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolveOut(v);
    };
    let u;
    try {
      u = new URL(base);
    } catch {
      done(null);
      return;
    }
    const lib = u.protocol === "https:" ? https : u.protocol === "http:" && u.hostname === "127.0.0.1" ? http : null;
    if (!lib) {
      done(null);
      return;
    }
    let rq;
    try {
      rq = lib.request({ protocol: u.protocol, hostname: u.hostname, port: u.port || undefined, method, path: target, headers, agent: false }, (up) => {
        const parts = [];
        let size = 0;
        let over = false;
        up.on("data", (chunk) => {
          size += chunk.length;
          if (size > maxBytes) {
            over = true;
            parts.length = 0;
            try { up.destroy(); } catch { /* already gone */ }
            done({ status: up.statusCode || 0, type: "", headers: up.headers, buf: Buffer.alloc(0), over: true });
          } else if (!over) {
            parts.push(chunk);
          }
        });
        up.on("end", () => done({ status: up.statusCode || 0, type: String(up.headers["content-type"] || ""), headers: up.headers, buf: Buffer.concat(parts), over }));
        up.on("error", () => done(null));
      });
    } catch {
      done(null);
      return;
    }
    timer = setTimeout(() => {
      try { rq.destroy(); } catch { /* already gone */ }
      done(null);
    }, timeoutMs);
    rq.on("error", () => done(null));
    rq.end(body || undefined);
  });
}

// ------------------------------------------------------------------------------------------------------------------ the runner
/** The runner record, read at request time under this user's home, read only. Well formed (as cos-open.mjs checks it) or null. */
function readRunnerRecord() {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(os.homedir(), ".buildpartner", "cos", "runner.json"), "utf8"));
    const ok = Number.isInteger(j.pid) && j.pid > 1 && Number.isInteger(j.port) && j.port >= 1024 && j.port <= 65535 && typeof j.proof === "string" && /^[0-9a-f]{64}$/.test(j.proof);
    return ok ? { pid: j.pid, port: j.port, proof: j.proof } : null;
  } catch {
    return null;
  }
}

const hmac = (proof, message) => createHmac("sha256", proof).update(message).digest("hex");

/**
 * Pair with the runner as the launcher does (cos-open.mjs): POST /v1/nonce with { c, auth = HMAC(proof, "nonce|" + c) }, check the
 * reply's mac, then GET /pair?n=<nonce> for the runner's cookie secret. The proof never leaves the record; the secret stays in memory.
 */
async function pairRunner(rec) {
  const base = `http://127.0.0.1:${rec.port}`;
  const c = randomBytes(32).toString("hex");
  const ask = Buffer.from(JSON.stringify({ c, auth: hmac(rec.proof, `nonce|${c}`) }), "utf8");
  const r = await outbound(base, "POST", "/v1/nonce", { "Content-Type": "application/json", "Content-Length": String(ask.length) }, ask, 4096, 5000);
  if (!r || r.status !== 200) return null;
  let nonce = null;
  let mac = null;
  try {
    ({ nonce, mac } = JSON.parse(r.buf.toString("utf8")));
  } catch {
    return null;
  }
  if (typeof nonce !== "string" || !/^[A-Za-z0-9_-]{43,64}$/.test(nonce) || typeof mac !== "string" || !/^[0-9a-f]{64}$/.test(mac)) return null;
  if (!timingSafeEqual(Buffer.from(hmac(rec.proof, `reply|${c}|${nonce}`)), Buffer.from(mac))) return null;
  const p = await outbound(base, "GET", `/pair?n=${nonce}`, {}, null, 4096, 5000);
  if (!p || p.status !== 302) return null;
  const raw = p.headers["set-cookie"];
  for (const line of Array.isArray(raw) ? raw : raw ? [raw] : []) {
    const m = new RegExp(`^${RUNNER_COOKIE}=([0-9a-f]{64});`).exec(String(line));
    if (m) return m[1];
  }
  return null;
}

/**
 * Spec 2277 L4 and Amendment 4: the runner routes the page uses (RUNNER_ROUTES), through this server, for a signed-in window only.
 * The call to the runner is server to server and carries the runner's own pairing cookie, never a hosted token or the window cookie.
 * Every other /runner path is 404, and a listed path with a method the page never uses is 405.
 */
async function runnerApi(req, res, ctx, pathname, rawQuery, method) {
  const methods = RUNNER_ROUTES.get(pathname);
  if (!methods) {
    req.resume();
    return send(res, false, 404, "text/plain; charset=utf-8", "not found");
  }
  if (!methods.includes(method)) {
    req.resume();
    return send(res, false, 405, "text/plain; charset=utf-8", "method not allowed");
  }
  if (!SAFE_QUERY.test(rawQuery)) {
    req.resume();
    return sendJson(res, 400, '{"code":"bad_request"}');
  }
  const found = sessionOf(req, ctx);
  if (!found) {
    req.resume();
    return signInRequired(res);
  }
  let body = null;
  if (method === "POST") {
    const got = await readBody(req, 64 * 1024);
    if (!got) return;
    if (got.over) return sendJson(res, 413, '{"code":"too_big"}');
    body = got.buf;
  } else {
    req.resume();
  }
  // Spec 2277 A9.1: the same live grant the /api/cos proxy needs. An expired access is refreshed first; a refused refresh ends the
  // window session (refreshSession drops it) and answers sign_in_required, so a revoked grant stops runner calls within the hour.
  // The access token itself never goes to the runner.
  if (!(await accessFor(ctx, found.id, found.sess)) || !ctx.sessions.has(found.id)) return signInRequired(res);
  const rec = readRunnerRecord();
  if (!rec) return sendJson(res, 503, '{"code":"runner_unavailable"}');
  const target = `${pathname.slice("/runner".length)}${rawQuery ? `?${rawQuery}` : ""}`;
  const call = (secret) => {
    const headers = { Accept: "application/json", Origin: HOSTED, "X-BP-Runner": "1", Cookie: `${RUNNER_COOKIE}=${secret}` };
    if (body) {
      // A POST with no body (run/stop) goes on with none and no Content-Type, as the page sends it.
      if (body.length) headers["Content-Type"] = "application/json";
      headers["Content-Length"] = String(body.length);
    }
    return outbound(`http://127.0.0.1:${rec.port}`, method, target, headers, body, MAX_UPSTREAM_BODY, RUNNER_TIMEOUT_MS);
  };
  const cached = ctx.runner && ctx.runner.pid === rec.pid && ctx.runner.port === rec.port && ctx.runner.proof === rec.proof ? ctx.runner.secret : null;
  let secret = cached || (await pairRunner(rec));
  if (!secret) return sendJson(res, 503, '{"code":"runner_unavailable"}');
  ctx.runner = { pid: rec.pid, port: rec.port, proof: rec.proof, secret };
  let r = await call(secret);
  if (r && r.status === 403 && cached) {
    // The runner let the old pairing go (it keeps a few): pair once more. A 403 did no work on the runner.
    ctx.runner = null;
    secret = await pairRunner(rec);
    if (!secret) return sendJson(res, 503, '{"code":"runner_unavailable"}');
    ctx.runner = { pid: rec.pid, port: rec.port, proof: rec.proof, secret };
    r = await call(secret);
  }
  return relay(res, r);
}

// A loopback health probe to find a running instance.
function probePort(port) {
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(ok);
    };
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: "/__cos_local/health",
        method: "GET",
        headers: { Host: `127.0.0.1:${port}`, Connection: "close" },
        agent: false,
      },
      (res) => {
        let body = "";
        let bytes = 0;
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          bytes += Buffer.byteLength(chunk, "utf8");
          if (bytes > 1024) {
            // Issue 2212 W2: a health body past 1024 bytes is not ours. Drop it and stop reading.
            try { res.destroy(); } catch { /* already gone */ }
            try { req.destroy(); } catch { /* already gone */ }
            finish(false);
            return;
          }
          body += chunk;
        });
        res.on("end", () => {
          if (bytes > 1024 || res.statusCode !== 200) {
            finish(false);
            return;
          }
          try {
            const info = JSON.parse(body);
            finish(!!info && info.app === "bp-cos-local" && info.v === 1);
          } catch {
            finish(false);
          }
        });
        res.on("error", () => finish(false));
      }
    );
    timer = setTimeout(() => {
      try {
        req.destroy();
      } catch {
        // already gone
      }
      finish(false);
    }, 1000);
    req.on("timeout", () => {
      try {
        req.destroy();
      } catch {
        // already gone
      }
      finish(false);
    });
    req.on("error", () => finish(false));
    req.end();
  });
}

function parseDir(argv) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--dir" && i + 1 < argv.length) return argv[i + 1];
  }
  return null;
}

function onReady(server) {
  const shutdown = () => {
    server.close(() => process.exit(0));
    if (typeof server.closeAllConnections === "function") server.closeAllConnections();
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

function tryListen(i) {
  if (i >= PORTS.length) {
    writeThenExit(process.stderr, "cos-local: no free port in 47823-47832\n", 2);
    return;
  }
  const port = PORTS[i];
  // Issue 2212 W1: the handler gates on this server's own port.
  const server = http.createServer(makeHandler({ port, bundleFiles }));
  const onError = (err) => {
    if (err && err.code === "EADDRINUSE") {
      tryListen(i + 1);
      return;
    }
    writeThenExit(process.stderr, "cos-local: listen failed\n", 2);
  };
  server.once("error", onError);
  server.listen(port, "127.0.0.1", () => {
    server.removeListener("error", onError);
    process.stdout.write(`COS_LOCAL_URL=http://127.0.0.1:${port}/\n`);
    onReady(server);
  });
}

async function main() {
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const wanted = parseDir(process.argv.slice(2));
  const bundleDir = wanted ? path.resolve(wanted) : path.resolve(scriptDir, "../../dist/cos-local");

  // Read the three files once. A missing, unreadable or non-file index.html is "bundle not found"; the other two are optional.
  for (const name of BUNDLE_NAMES) {
    const full = path.join(bundleDir, name);
    try {
      if (fs.statSync(full).isFile()) bundleFiles.set(name, fs.readFileSync(full));
    } catch {
      // absent or unreadable
    }
  }
  if (!bundleFiles.has("index.html")) {
    writeThenExit(process.stderr, "cos-local: bundle not found\n", 3);
    return;
  }

  for (const port of PORTS) {
    const existing = await probePort(port);
    if (existing) {
      writeThenExit(process.stdout, `COS_LOCAL_URL=http://127.0.0.1:${port}/\n`, 0);
      return;
    }
  }

  tryListen(0);
}

// Run only when started as a script, so importing this file (as the bundle suite does with every file here) starts nothing.
const invokedPath = process.argv[1];
let direct = false;
try { direct = !!invokedPath && fs.realpathSync(invokedPath) === fs.realpathSync(fileURLToPath(import.meta.url)); } catch { direct = false; }
if (direct) void main();
