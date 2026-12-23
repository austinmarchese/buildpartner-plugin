// Issue 2180 piece 3: local server for the Chief of Staff bundle.
// Serves the bundled files (page, script, style, two fonts and the icon) on 127.0.0.1 only. Plain ESM, Node built-ins only.
// Spec 2277: it also signs the window in with the member's passkey (a loopback PKCE flow against the hosted authorize page),
// holds the hosted tokens in memory, forwards the three Chief of Staff routes, and reaches the local runner for Run now.
// This file writes nothing to disk: it reads the bundle, the plugin manifest (for the hosted origin) and the runner record. One helper,
// session-file.mjs, keeps a sealed copy of the sign-in so a restart does not ask for it again.
// Local slice 1b: a local window (settings.json local_only) also has launch.mjs write window.json (0600), holding only its mint secret, and remove it on shutdown.

import http from "node:http";
import https from "node:https";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";

const PORTS = [47823, 47824, 47825, 47826, 47827, 47828, 47829, 47830, 47831, 47832];
const CSP =
  "default-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

const STATIC_ROUTES = new Map([
  ["/", { name: "index.html", type: "text/html; charset=utf-8" }],
  ["/index.html", { name: "index.html", type: "text/html; charset=utf-8" }],
  ["/app.js", { name: "app.js", type: "text/javascript; charset=utf-8" }],
  ["/app.css", { name: "app.css", type: "text/css; charset=utf-8" }],
  ["/bricolage-grotesque.woff2", { name: "bricolage-grotesque.woff2", type: "font/woff2" }],
  ["/inter.woff2", { name: "inter.woff2", type: "font/woff2" }],
  ["/bp-icon.png", { name: "bp-icon.png", type: "image/png" }],
]);

const BUNDLE_NAMES = ["index.html", "app.js", "app.css", "bricolage-grotesque.woff2", "inter.woff2", "bp-icon.png"];

// The window's rail links. The bundle names no host: it links to /go/<name> here, which redirects to one fixed page on the hosted
// origin. Exact paths only, and nothing from the request goes on. A department is a view of the Command Center.
const department = (id) => `/dashboard/executive?part=command-center&view=dept%3A${id}`;
const GO_ROUTES = new Map([
  ["/go/marketing", department("marketing")],
  ["/go/sales", department("sales")],
  ["/go/operations", department("operations")],
  ["/go/leadership", department("leadership")],
  ["/go/social-tools", "/dashboard/social"],
  ["/go/web-research", "/dashboard/web"],
  ["/go/warm-outreach", "/dashboard/warm-outreach"],
  ["/go/buildpad", "/dashboard/build-pad"],
  ["/go/expert-advice", "/dashboard/expert-advice"],
]);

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
// Issue 2437 F6: the origin the plugin's manifest names, only when it is exactly the production or dev host. Anything else (another domain, a lookalike,
// http, the apex, a subdomain, no URL, no manifest) is null, and the routine socket is not started.
const MANIFEST_ORIGIN = (() => {
  try {
    const manifest = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", ".claude-plugin", "plugin.json");
    const origin = new URL(JSON.parse(fs.readFileSync(manifest, "utf8")).mcpServers.hosted.url).origin;
    return HOSTS.includes(origin) ? origin : null;
  } catch {
    return null;
  }
})();
// A test stands a loopback stub in for the hosted origin; nothing else is accepted.
const TEST_UPSTREAM = /^http:\/\/127\.0\.0\.1:(\d{1,5})$/;
// A loopback stub on a real port only (1 to 65535): a base the URL parser rejects is refused up front, never built into a Location.
const testUpstream = (s) => {
  const m = TEST_UPSTREAM.exec(s);
  return !!m && Number(m[1]) >= 1 && Number(m[1]) <= 65535;
};

const COS_ROUTES = new Set(["/api/cos/items", "/api/cos/rules", "/api/cos/team"]);
// Issue 2437 L-P2 and L-P3: the local window also serves the Run history list and the goals writer. The hosted proxy above keeps its three.
const LOCAL_ROUTES = new Set([...COS_ROUTES, "/api/cos/runs", "/api/cos/goals"]);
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
// Spec 2462 Amendment 1, plus Ask: in local mode only these runner routes are forwarded to the local runner, with no session and no hosted call.
const LOCAL_RUNNER_ROUTES = new Map([
  ["/runner/v1/hello", ["GET"]],
  ["/runner/v1/run", ["GET", "POST"]],
  ["/runner/v1/run/stop", ["POST"]],
  ["/runner/v1/ask", ["POST"]],
]);
const TOKEN_PATH = "/api/buildpartner/cos-local/token";
const AUTHORIZE_PATH = "/cos-local/authorize";
const STATE_MS = 10 * 60 * 1000; // a sign-in started and not finished within 10 minutes is dropped
const ACCESS_MAX_S = 3600;
const REFRESH_MS = 30 * 24 * 60 * 60 * 1000; // 30 days from the passkey sign-in, whatever later refreshes return. The hosted grant is the real limit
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
// The window's questions, so a reloaded page finds their answers. In memory only: never written to disk or to a log.
const JOB_KEY = /^[a-z0-9-]{1,80}$/;
const JOB_ROUTES = new Set(["/runner/v1/ask", "/runner/v1/recheck", "/runner/v1/lookup"]);
const MAX_JOBS = 20;
const JOB_MS = 30 * 60 * 1000; // forgotten this long after it ended
const LOCAL_OWNER = "local";
// Runs that failed, kept until the member dismisses them: the runner forgets a finished run after ten minutes. In memory only, and only
// our own fixed words: a status, a reason from this list, source names from this list, counts and times. Never the runner's text.
const RUN_ID_RE = /^[A-Za-z0-9-]{1,80}$/;
const RUN_ERRORS = new Set(["guard_unavailable", "run_timeout", "run_failed", "spawn_failed", "runner_stale"]);
const RUN_SOURCES = new Set(["Gmail", "Google Calendar", "Slack", "Google Drive", "Notion", "Granola"]);
const MAX_FAILED = 5;
const WATCH_MS = 60 * 1000; // how often a run this window started is asked about while it goes
const WATCH_LIMIT_MS = 2 * 60 * 60 * 1000;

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
    ended: new Set(), // window ids whose sign-in is over
    jobs: new Map(), // job key -> { owner, key, kind, started_at, status, request, answer?, code?, ended?, timer? }
    failed: new Map(), // run id -> { owner, status }, oldest first
    dismissed: new Set(), // run ids the member dismissed
    watched: new Map(), // run id -> { owner, timer, since }
    kept: state.kept && typeof state.kept.open === "function" ? state.kept : null, // session-file.mjs, or null: in memory only
    runner: null, // { pid, port, proof, secret }
    // Local mode (settings.json local_only, read at start by main): the list comes from the member's own folder and nothing is hosted.
    local: state.local && typeof state.local.readItems === "function" && typeof state.local.localItemsResponse === "function" ? state.local : null,
    launch: null,
  };
  // Local slice 1b K1: a local window always holds a per-launch secret. One made by tryListen is shared, so it can print the first code.
  if (ctx.local) ctx.launch = isLaunch(state.launch) ? state.launch : makeLaunch(ttlOf(ctx.local));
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

  if (ctx.local) {
    // Local slice 1b K2 and K4: the launch routes, behind the gate above, so a gated-out request never takes or makes a code.
    if (pathname === OPEN_PATH) return openLaunch(req, res, ctx, method, origin);
    if (pathname === MINT_PATH) return mintLaunch(req, res, ctx, method);
    if (pathname.startsWith("/api/cos/") || pathname.startsWith("/runner/")) {
      // 1c K4: the X-BP-Window key first, before routing and before any store read (the Cookie header is ignored). A write also needs this window's exact Origin.
      if (!hasWindowKey(req, ctx)) {
        req.resume();
        return sendJson(res, 401, NO_LAUNCH);
      }
      if (method !== "GET" && method !== "HEAD" && origin !== `http://127.0.0.1:${activePort}`) {
        req.resume();
        return send(res, isHead, 403, "text/plain; charset=utf-8", "forbidden");
      }
    }
    // Local mode (spec local slice 1a, D5 and D7): no sign-in, no token, no hosted call and no runner. Nothing below this block runs for these paths.
    if (pathname === "/api/cos/jobs") return jobsApi(req, res, ctx, method, LOCAL_OWNER);
    if (pathname.startsWith("/api/cos/")) return localCosApi(req, res, ctx, pathname, rawQuery, method);
    if (pathname.startsWith("/runner/")) return localRunnerApi(req, res, ctx, pathname, rawQuery, method);
    if (pathname === "/signin" || pathname === "/callback") {
      req.resume();
      return send(res, isHead, 404, "text/plain; charset=utf-8", "not found");
    }
  }
  if (pathname === "/api/cos/jobs") return signedInJobsApi(req, res, ctx, method);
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
  if (pathname === "/__cos_local/mode" && method === "GET") {
    send(res, isHead, 200, "application/json", ctx.local ? '{"local":true}' : '{"local":false}');
    return;
  }
  const go = method === "GET" ? GO_ROUTES.get(pathname) : undefined;
  if (go) {
    send(res, isHead, 302, "text/plain; charset=utf-8", "", { Location: `${HOSTED}${go}` });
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

// ------------------------------------------------------------------------------------------------------------------ local mode
const LOCAL_NOT_YET = '{"code":"local_not_yet"}';

/** Spec 2462 Amendment 1: in local mode, forward only hello, run, run/stop and ask to the local runner through the shared forwarding. Any other runner path stays 501 local_not_yet. */
async function localRunnerApi(req, res, ctx, pathname, rawQuery, method) {
  const methods = LOCAL_RUNNER_ROUTES.get(pathname);
  if (!methods || !methods.includes(method)) {
    req.resume();
    return sendJson(res, 501, LOCAL_NOT_YET);
  }
  if (!SAFE_QUERY.test(rawQuery)) {
    req.resume();
    return sendJson(res, 400, '{"code":"bad_request"}');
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
  return forwardToRunner(res, ctx, pathname, rawQuery, method, body, runHook(ctx, LOCAL_OWNER, pathname, method) ?? startJob(req, ctx, LOCAL_OWNER, pathname, method, body));
}
// The hosted rules route's empty default (keep_days is its COS_HIDDEN_KEEP_DAYS); set_up is false because no rule can be made here yet.
const LOCAL_RULES = { rules: [], hidden: [], recent: [], hidden_count: 0, keep_days: 14, set_up: false };

// ------------------------------------------------------------------------------------------------------------------ the per-launch secret
// Local slices 1b and 1c. Threat model, stated plainly:
//   COVERED. A web page on any other site, in any browser on this Mac (CSRF, DNS rebinding, a cross-site fetch or form post to
//   127.0.0.1): the Host, Origin and Sec-Fetch checks refuse it before any route, and the key is never in a cookie.
//   COVERED (1c, issue 1666). Another user on this Mac running a loopback listener on another 127.0.0.1 port. The key travels only
//   in the X-BP-Window header the window's own fetches send to its own origin, and lives in that origin's sessionStorage, so a
//   link to another port carries nothing. The launch code reaches the browser through a 0600 launch file (launch.mjs), never a
//   command line, and then the URL fragment, which no browser sends to a server.
//   OUT OF SCOPE. A program running as this same user: it can read the store folder directly, so no secret here adds anything.
//   key   (K1) 32 random bytes, hex, in memory only. The window gets it once, from POST /__cos_local/open, and sends it as X-BP-Window.
//   mint  (K4) 32 random bytes, hex, separate from the key. Its only copy on disk is window.json (0600), for a later launch.
//   codes (K2) one-time launch codes, 32 random bytes, hex, each good once and for the TTL. The printed URL carries one; only the
//         launcher reads that line, through its own pipe, and writes it into a launch file.
// None of the three is ever logged.
const OPEN_PATH = "/__cos_local/open";
const MINT_PATH = "/__cos_local/mint";
const NO_LAUNCH = '{"code":"no_launch"}';
const MAX_OPEN_BODY = 1024;
const HEX64 = /^[0-9a-f]{64}$/;
const CODE_TTL_MS = 60_000;
const MAX_CODES = 16;

function makeLaunch(ttl) {
  return { key: randomBytes(32).toString("hex"), mint: randomBytes(32).toString("hex"), codes: new Map(), ttl };
}

function isLaunch(v) {
  return !!v && typeof v.key === "string" && HEX64.test(v.key) && typeof v.mint === "string" && HEX64.test(v.mint) && v.codes instanceof Map && Number.isInteger(v.ttl) && v.ttl > 0;
}

/** Constant-time compare of two strings. A length mismatch is a refusal, before timingSafeEqual (which throws on it). */
function sameSecret(given, want) {
  if (typeof given !== "string" || typeof want !== "string") return false;
  const a = Buffer.from(given, "utf8");
  const b = Buffer.from(want, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/** A fresh one-time launch code, held until it is used or its TTL passes. At most MAX_CODES wait at once (the oldest goes). */
function issueCode(launch) {
  const now = Date.now();
  for (const [c, exp] of launch.codes) if (now >= exp) launch.codes.delete(c);
  while (launch.codes.size >= MAX_CODES) launch.codes.delete(launch.codes.keys().next().value);
  const code = randomBytes(32).toString("hex");
  launch.codes.set(code, now + launch.ttl);
  return code;
}

/** Takes a live code that matches, once. Every waiting code is compared in constant time; expired ones are dropped. */
function takeCode(launch, given) {
  const now = Date.now();
  let hit = null;
  for (const [c, exp] of launch.codes) {
    if (now >= exp) {
      launch.codes.delete(c);
      continue;
    }
    if (sameSecret(given, c)) hit = c;
  }
  if (hit === null) return false;
  launch.codes.delete(hit);
  return true;
}

/** 1c K4: the request carries X-BP-Window holding this window's key. Cookies are never read here. */
function hasWindowKey(req, ctx) {
  const given = req.headers["x-bp-window"];
  return typeof given === "string" && sameSecret(given, ctx.launch.key);
}

/** The JSON body of a small request, or null for a wrong type, a body past max, bad JSON, or a dropped connection. */
function readJsonBody(req, max) {
  const type = String(req.headers["content-type"] || "");
  if (!/^application\/json\s*(;|$)/i.test(type)) {
    req.resume();
    return Promise.resolve(null);
  }
  return readBody(req, max).then((got) => {
    if (!got || got.over) return null;
    try {
      return JSON.parse(got.buf.toString("utf8"));
    } catch {
      return null;
    }
  });
}

/**
 * 1c K3: POST /__cos_local/open with JSON {"code":"<64 hex>"} and this window's exact Origin swaps a good unused code for the key:
 * 200 {"key"}, no-store, no cookie. Anything else is 403 and burns nothing. The 1b GET form is gone (404).
 */
async function openLaunch(req, res, ctx, method, origin) {
  if (method === "GET" || method === "HEAD") {
    req.resume();
    return send(res, method === "HEAD", 404, "text/plain; charset=utf-8", "not found");
  }
  if (method !== "POST" || origin !== `http://127.0.0.1:${ctx.port}`) {
    req.resume();
    return send(res, false, 403, "text/plain; charset=utf-8", "forbidden");
  }
  const body = await readJsonBody(req, MAX_OPEN_BODY);
  const given = body && typeof body === "object" && !Array.isArray(body) ? body.code : undefined;
  if (typeof given !== "string" || !HEX64.test(given) || !takeCode(ctx.launch, given)) return send(res, false, 403, "text/plain; charset=utf-8", "forbidden");
  return sendJson(res, 200, JSON.stringify({ key: ctx.launch.key }));
}

/** K4: POST /__cos_local/mint with X-BP-Mint: <mint> and no Origin (only the launcher calls it, never a page). Answers a fresh code. */
function mintLaunch(req, res, ctx, method) {
  req.resume();
  if (method !== "POST") return send(res, method === "HEAD", 405, "text/plain; charset=utf-8", "method not allowed");
  if (req.headers.origin !== undefined || !sameSecret(req.headers["x-bp-mint"], ctx.launch.mint)) {
    return send(res, false, 403, "text/plain; charset=utf-8", "forbidden");
  }
  sweepLaunch(ctx.local);
  return sendJson(res, 200, JSON.stringify({ code: issueCode(ctx.launch) }));
}

const storeFolder = () => path.join(os.homedir(), ".buildpartner", "cos");

/** The launch file helpers (launch.mjs), loaded with the local modules in local mode only. */
const launchIo = (local) => (local && local.launchIo && typeof local.launchIo.writeWindowFile === "function" ? local.launchIo : null);
/** 1c K1: drop launch files older than the code TTL (at start and at each mint). Their codes are dead by then anyway. */
const sweepLaunch = (local) => {
  const io = launchIo(local);
  if (io && typeof io.sweepLaunchFiles === "function") io.sweepLaunchFiles(storeFolder(), ttlOf(local));
};
const ttlOf = (local) => {
  const io = launchIo(local);
  const n = io && typeof io.codeTtl === "function" ? io.codeTtl() : CODE_TTL_MS;
  return Number.isInteger(n) && n >= 1 && n <= CODE_TTL_MS ? n : CODE_TTL_MS;
};

/**
 * K4: a later local launch reuses the running local window on `port`. Reads <storeDir>/window.json, checks it names this port,
 * asks the window to mint a code, and resolves the open URL. Resolves null on any miss (so the launch binds a fresh window); never throws.
 */
export async function reuseLocalWindow(port, storeDir) {
  try {
    if (!Number.isInteger(port) || port < 1 || port > 65535 || typeof storeDir !== "string") return null;
    const io = await import("./launch.mjs");
    const rec = io.readWindowRecord(storeDir);
    if (!rec || rec.port !== port) return null;
    const r = await outbound(`http://127.0.0.1:${port}`, "POST", MINT_PATH, { "X-BP-Mint": rec.mint, "Content-Length": "0" }, null, 1024, 2000);
    if (!r || r.status !== 200 || r.over) return null;
    const got = JSON.parse(r.buf.toString("utf8"));
    if (!got || typeof got.code !== "string" || !HEX64.test(got.code)) return null;
    return `http://127.0.0.1:${port}${OPEN_PATH}?code=${got.code}`;
  } catch {
    return null;
  }
}

/** The answer for a store file that cannot be read: 503 with its code, and nothing is written. */
const storeDown = (res, code) => sendJson(res, 503, JSON.stringify({ code: code === "schema_newer" ? "schema_newer" : "store_corrupt" }));
const WRITE_KINDS = { "/api/cos/items": ["items"], "/api/cos/rules": ["items", "rules"], "/api/cos/team": ["team"] };

/** /api/cos/* in local mode: GET and POST on the three routes from the member's own folder, 404 for any other path. Nothing here opens a connection. */
async function localCosApi(req, res, ctx, pathname, rawQuery, method) {
  if (!LOCAL_ROUTES.has(pathname)) {
    req.resume();
    return send(res, false, 404, "text/plain; charset=utf-8", "not found");
  }
  const L = ctx.local;
  const canWrite = typeof L.update === "function" && typeof L.planItems === "function" && typeof L.planRules === "function" && typeof L.planTeam === "function";
  if (pathname === "/api/cos/goals" && method === "POST") return typeof L.planGoals === "function" && typeof L.update === "function" ? goalsWrite(req, res, L) : (req.resume(), sendJson(res, 501, LOCAL_NOT_YET));
  if (method === "POST") {
    if (pathname === "/api/cos/runs") {
      req.resume();
      return send(res, false, 405, "text/plain; charset=utf-8", "method not allowed");
    }
    if (!canWrite) {
      req.resume();
      return sendJson(res, 501, LOCAL_NOT_YET);
    }
    return localWrite(req, res, ctx, pathname);
  }
  if (method !== "GET") {
    req.resume();
    return sendJson(res, 501, LOCAL_NOT_YET);
  }
  req.resume();
  const now = Date.now();
  if (pathname === "/api/cos/team") {
    if (typeof L.readTeam !== "function") return sendJson(res, 200, '{"people":[]}');
    const t = L.readTeam();
    if (!t || typeof t.code === "string" || !Array.isArray(t.people)) return storeDown(res, t && t.code);
    return sendJson(res, 200, JSON.stringify(L.teamResponse(t.people)));
  }
  if (pathname === "/api/cos/runs") {
    const r = typeof L.readRuns === "function" ? L.readRuns() : { runs: [] };
    if (!r || typeof r.code === "string" || !Array.isArray(r.runs)) return storeDown(res, r && r.code);
    return sendJson(res, 200, JSON.stringify({ runs: L.runsList(r.runs) }));
  }
  if (pathname === "/api/cos/goals") {
    const g = typeof L.readGoals === "function" ? L.readGoals() : { goals: [] };
    if (!g || typeof g.code === "string" || !Array.isArray(g.goals)) return storeDown(res, g && g.code);
    return sendJson(res, 200, JSON.stringify(L.goalsResponse(g.goals)));
  }
  const stored = L.readItems();
  if (!stored || typeof stored.code === "string" || !Array.isArray(stored.items)) return storeDown(res, stored && stored.code);
  if (pathname === "/api/cos/rules") {
    if (typeof L.readRules !== "function" || typeof L.rulesResponse !== "function") return sendJson(res, 200, JSON.stringify(LOCAL_RULES));
    const r = L.readRules();
    if (!r || typeof r.code === "string" || !Array.isArray(r.rules)) return storeDown(res, r && r.code);
    return sendJson(res, 200, JSON.stringify(L.rulesResponse(stored.items, r.rules, new Date(now))));
  }
  // The list is read with the rules file when it can be read; a rules file that cannot be read never hides the list.
  let rules = [];
  if (typeof L.readRules === "function") {
    const r = L.readRules();
    if (r && Array.isArray(r.rules)) rules = r.rules;
  }
  // Runs and goals feed the header fields; a file that cannot be read never hides the list (those fields fall to their empty values).
  const runs = typeof L.readRuns === "function" ? L.readRuns() : null;
  const goals = typeof L.readGoals === "function" ? L.readGoals() : null;
  const extra = { runs: runs && Array.isArray(runs.runs) ? runs.runs : [], goals: goals && Array.isArray(goals.goals) ? goals.goals : [] };
  return sendJson(res, 200, JSON.stringify({ ...L.localItemsResponse(stored.items, now, rules, new URLSearchParams(rawQuery).get("tab") || "needs_you", extra), local_only: true, local_ai: true, last_run: lastRun(L) }));
}

/** Issue 2437 A3: the newest finished run of the routine (status done, failed or ended, with a finish time), or null. Never a token. */
function lastRun(L) {
  if (typeof L.readRuns !== "function") return null;
  const r = L.readRuns();
  if (!r || !Array.isArray(r.runs)) return null;
  let best = null;
  for (const run of r.runs) if (run && run.status !== "running" && typeof run.finished_at === "string" && (!best || run.finished_at > best.finished_at)) best = run;
  return best;
}

/** POST /api/cos/goals: goal_saved or goal_removed, one locked read-modify-write of goals.json planned by the pure core. */
async function goalsWrite(req, res, L) {
  const body = await readJsonBody(req, 64 * 1024);
  if (!body || typeof body !== "object" || Array.isArray(body)) return sendJson(res, 400, '{"error":"Send a JSON object.","code":"bad_request"}');
  let out;
  try {
    out = await L.update(["goals"], ({ goals }) => {
      const plan = L.planGoals({ goals, now: new Date(), uuid: () => randomUUID() }, body);
      return { result: plan, goals: plan.goals, goalsEvent: plan.goalsEvent };
    });
  } catch (e) {
    if (e && e.code === "store_locked") return sendJson(res, 503, '{"code":"store_busy"}');
    return sendJson(res, 500, '{"code":"error"}');
  }
  if (out.code) return storeDown(res, out.code);
  return sendJson(res, out.result.status, JSON.stringify(out.result.body));
}

/** POST on one of the three routes: one locked read-modify-write in the store, planned by the pure core. */
async function localWrite(req, res, ctx, pathname) {
  const L = ctx.local;
  const body = await readJsonBody(req, 64 * 1024);
  if (!body || typeof body !== "object" || Array.isArray(body)) return sendJson(res, 400, '{"error":"Send a JSON object.","code":"bad_request"}');
  const kinds = [...WRITE_KINDS[pathname]];
  if (pathname === "/api/cos/items" && body.action === "hand_to") kinds.push("team");
  let out;
  try {
    out = await L.update(kinds, ({ items, rules, team }) => {
      const c = { items, rules, people: team, now: new Date(), uuid: () => randomUUID() };
      const plan = pathname === "/api/cos/items" ? L.planItems(c, body) : pathname === "/api/cos/rules" ? L.planRules(c, body) : L.planTeam(c, body);
      return { result: plan, items: plan.items, itemsEvent: plan.itemsEvent, rules: plan.rules, rulesEvent: plan.rulesEvent, people: plan.people, teamEvent: plan.teamEvent };
    });
  } catch (e) {
    if (e && e.code === "store_locked") return sendJson(res, 503, '{"code":"store_busy"}');
    return sendJson(res, 500, '{"code":"error"}');
  }
  if (out.code) return storeDown(res, out.code);
  return sendJson(res, out.result.status, JSON.stringify(out.result.body));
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
  if (!got || got.refused || typeof got.refresh_token !== "string" || !TOKEN_RE.test(got.refresh_token)) return signInFailed(res, 400);
  const now = Date.now();
  const id = b64url(32);
  while (ctx.sessions.size >= MAX_SESSIONS) ctx.sessions.delete(ctx.sessions.keys().next().value);
  forgetJobs(ctx);
  ctx.sessions.set(id, { access: got.access, accessExp: got.accessExp, refresh: got.refresh_token, refreshExp: now + REFRESH_MS, refreshing: null });
  if (ctx.kept) ctx.kept.keep(id, got.refresh_token, now + REFRESH_MS);
  send(res, false, 302, "text/plain; charset=utf-8", "", {
    Location: "/",
    "Set-Cookie": `${ctx.cookieName}=${id}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${REFRESH_MS / 1000}`,
  });
}

/** True only when the token route itself said this grant is over. An outage, a rate limit or a firewall page is not that. */
function grantRefused(r) {
  if (r.status !== 400 || r.over) return false;
  try {
    return JSON.parse(r.buf.toString("utf8")).error === "invalid_grant";
  } catch {
    return false;
  }
}

/** The token route, server to server. Resolves { access, accessExp, refresh_token? } on a 200 with an access token, { refused: true } when the grant is over, else null. */
async function tokenCall(base, payload) {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  const r = await outbound(base, "POST", TOKEN_PATH, { Accept: "application/json", "Content-Type": "application/json", "Content-Length": String(body.length) }, body, 64 * 1024, UPSTREAM_TIMEOUT_MS);
  if (!r) return null;
  if (grantRefused(r)) return { refused: true };
  if (r.status !== 200) return null;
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

// After a failed refresh the next try waits 5 s, then 10, 20, up to 3 minutes, so a long outage stays under the token route's rate limit.
const RETRY_FIRST_MS = 5000;
const RETRY_MAX_MS = 180 * 1000;

/** Ends a window's sign-in here and in the kept file. The id is remembered as ended, so a file that could not be rewritten never brings it back. */
function endSession(ctx, id) {
  forgetJobs(ctx, id);
  ctx.sessions.delete(id);
  ctx.ended.add(id);
  if (ctx.ended.size > 200) ctx.ended.delete(ctx.ended.values().next().value);
  if (ctx.kept) ctx.kept.drop(id);
}

/** A sign-in kept from before a restart, back in memory with no access token yet, so its first use asks BuildPartner.ai for one. */
function restoreSession(ctx, id) {
  const was = ctx.kept && !ctx.ended.has(id) ? ctx.kept.open(id) : null;
  if (!was || !TOKEN_RE.test(was.refresh)) return null;
  const sess = { access: "", accessExp: 0, refresh: was.refresh, refreshExp: was.exp, refreshing: null };
  while (ctx.sessions.size >= MAX_SESSIONS) ctx.sessions.delete(ctx.sessions.keys().next().value);
  ctx.sessions.set(id, sess);
  return sess;
}

/**
 * This window's live session from its cookie, or null. A session past its 30 days ends here. Browsers send every port's cookie to every
 * port, so only the cookie named for this port counts: another port's may be another account's, and is never used in its place.
 */
function sessionOf(req, ctx) {
  for (const part of String(req.headers.cookie || "").split(";")) {
    const i = part.indexOf("=");
    if (i < 0 || part.slice(0, i).trim() !== ctx.cookieName) continue;
    const id = part.slice(i + 1).trim();
    if (!SESSION_ID.test(id)) continue;
    const sess = ctx.sessions.get(id) || restoreSession(ctx, id);
    if (!sess) continue;
    if (Date.now() >= sess.refreshExp) {
      endSession(ctx, id);
      continue;
    }
    return { id, sess };
  }
  return null;
}

/** One refresh at a time per window. Resolves the new access token, or null: the session is then ended if the grant is over, and kept if BuildPartner.ai could not be reached. */
function refreshSession(ctx, id, sess) {
  if (!sess.refreshing) {
    if (Date.now() < (sess.retryAt || 0)) return Promise.resolve(null);
    sess.refreshing = (async () => {
      try {
        const got = Date.now() >= sess.refreshExp ? { refused: true } : await tokenCall(ctx.upstream, { grant_type: "refresh_token", refresh_token: sess.refresh });
        if (!got) {
          sess.retryWait = Math.min((sess.retryWait || RETRY_FIRST_MS / 2) * 2, RETRY_MAX_MS);
          sess.retryAt = Date.now() + sess.retryWait;
          return null;
        }
        sess.retryAt = sess.retryWait = 0;
        if (got.refused) {
          endSession(ctx, id);
          return null;
        }
        // Ended while this was on its way (a refusal on another call): the new token is dropped, never saved again.
        if (ctx.ended.has(id)) return null;
        sess.access = got.access;
        sess.accessExp = got.accessExp;
        if (typeof got.refresh_token === "string" && TOKEN_RE.test(got.refresh_token) && got.refresh_token !== sess.refresh) {
          sess.refresh = got.refresh_token;
          if (ctx.kept) ctx.kept.keep(id, sess.refresh, sess.refreshExp);
        }
        return sess.access;
      } finally {
        sess.refreshing = null;
      }
    })();
  }
  return sess.refreshing;
}

/** The answer when there is no access token: sign in again when the session ended, else a passing 502 that keeps it. */
const noAccess = (res, ctx, id) => (ctx.sessions.has(id) ? relay(res, null) : signInRequired(res));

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
  if (!token) return noAccess(res, ctx, id);
  let r = await call(token);
  if (tokenRefused(r)) {
    // The access token was refused before its hour (revoked, or the clocks differ): one refresh, then one retry. A refusal did no work upstream.
    const next = sess.access !== token ? sess.access : await refreshSession(ctx, id, sess);
    if (!next || !ctx.sessions.has(id)) return noAccess(res, ctx, id);
    token = next;
    r = await call(token);
    if (tokenRefused(r)) {
      endSession(ctx, id);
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
  if (!(await accessFor(ctx, found.id, found.sess)) || !ctx.sessions.has(found.id)) return noAccess(res, ctx, found.id);
  return forwardToRunner(res, ctx, pathname, rawQuery, method, body, runHook(ctx, found.id, pathname, method) ?? startJob(req, ctx, found.id, pathname, method, body));
}

/**
 * Spec 2277 L4 and Amendment 4, shared with the local window (spec 2462 Amendment 1): forward one validated runner request to the
 * local runner through its pairing cookie. Reads the runner record, pairs as needed, sends the same headers, re-pairs once on a
 * cached 403, and answers 503 runner_unavailable with no record or a failed pair.
 */
async function forwardToRunner(res, ctx, pathname, rawQuery, method, body, done = () => undefined) {
  const got = await askRunner(ctx, pathname, rawQuery, method, body);
  if (!got) {
    done(null);
    return sendJson(res, 503, '{"code":"runner_unavailable"}');
  }
  // done may give the answer the page gets instead of the runner's.
  return relay(res, done(got.r) ?? got.r);
}

/** One call to the runner, paired as needed. null: no runner to call. { r: null }: it did not answer. */
async function askRunner(ctx, pathname, rawQuery, method, body) {
  const rec = readRunnerRecord();
  if (!rec) return null;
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
  if (!secret) return null;
  ctx.runner = { pid: rec.pid, port: rec.port, proof: rec.proof, secret };
  let r = await call(secret);
  if (r && r.status === 403 && cached) {
    // The runner let the old pairing go (it keeps a few): pair once more. A 403 did no work on the runner.
    ctx.runner = null;
    secret = await pairRunner(rec);
    if (!secret) return null;
    ctx.runner = { pid: rec.pid, port: rec.port, proof: rec.proof, secret };
    r = await call(secret);
  }
  return { r };
}

function runData(r) {
  if (!r || r.over) return null;
  try {
    return JSON.parse(r.buf.toString("utf8"));
  } catch {
    return null;
  }
}

/** A failed run in our own words only, or null when this status is no failure. A run that read nothing is a failure too. */
function failedRun(data) {
  if (!data || typeof data.run_id !== "string" || !RUN_ID_RE.test(data.run_id)) return null;
  const count = (v) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0);
  const time = (v) => (typeof v === "string" && Number.isFinite(Date.parse(v)) ? new Date(Date.parse(v)).toISOString() : null);
  const sources = Array.isArray(data.sources_read) ? data.sources_read.filter((x) => RUN_SOURCES.has(x)) : [];
  const counts = { new: count(data.counts?.new), updated: count(data.counts?.updated) };
  const readNothing = data.status === "done" && Array.isArray(data.sources_read) && data.sources_read.length === 0 && !counts.new && !counts.updated && data.brief_saved !== true;
  if (data.status !== "failed" && !readNothing) return null;
  return {
    run_id: data.run_id,
    status: data.status,
    step: null,
    sources_read: sources,
    counts,
    started_at: time(data.started_at),
    ended_at: time(data.ended_at),
    error: RUN_ERRORS.has(data.error) ? data.error : null,
  };
}

function keepRun(ctx, owner, data) {
  const status = failedRun(data);
  if (!status || ctx.dismissed.has(status.run_id) || ctx.failed.has(status.run_id)) return;
  ctx.failed.set(status.run_id, { owner, status });
  while (ctx.failed.size > MAX_FAILED) ctx.failed.delete(ctx.failed.keys().next().value);
}

function unwatch(ctx, id) {
  clearTimeout(ctx.watched.get(id)?.timer);
  ctx.watched.delete(id);
}

/** A run this window passed on is asked about until it ends, also with no page open. One watcher a run. */
function watchRun(ctx, owner, id) {
  if (ctx.watched.has(id)) return;
  const watch = { owner, timer: null, since: Date.now() };
  ctx.watched.set(id, watch);
  const next = () => {
    watch.timer = setTimeout(async () => {
      const got = await askRunner(ctx, "/runner/v1/run", `run_id=${id}`, "GET", null).catch(() => null);
      if (ctx.watched.get(id) !== watch) return;
      const data = runData(got?.r);
      // No answer at all: the runner may be busy, so ask again. An answer about no run, or another one: it no longer knows this one.
      const going = !got?.r || (got.r.status === 200 && data?.run_id === id && data.status === "running");
      if (going && Date.now() - watch.since < WATCH_LIMIT_MS) return next();
      unwatch(ctx, id);
      if (got?.r?.status === 200 && data?.run_id === id) keepRun(ctx, owner, data);
    }, WATCH_MS);
    watch.timer.unref?.();
  };
  next();
}

/** What the window does with the runner's answer about a Run now, or undefined for other routes. */
function runHook(ctx, owner, pathname, method) {
  if (pathname !== "/runner/v1/run") return undefined;
  return (r) => {
    const data = runData(r);
    if (method === "POST") {
      if (r && r.status >= 200 && r.status < 300 && typeof data?.run_id === "string" && RUN_ID_RE.test(data.run_id)) watchRun(ctx, owner, data.run_id);
      return undefined;
    }
    const shown = r?.status === 200 && typeof data?.run_id === "string" ? data : null;
    if (shown && shown.status !== "running") {
      unwatch(ctx, shown.run_id);
      keepRun(ctx, owner, shown);
    }
    // Where the runner has nothing to show (or only a row the member dismissed), the newest kept failure stands in.
    const nothing = (r?.status === 404 && data?.code === "no_run") || (r?.status === 200 && data?.status === "idle") || (!!shown && ctx.dismissed.has(shown.run_id));
    const kept = nothing ? [...ctx.failed.values()].reverse().find((f) => f.owner === owner) : null;
    return kept ? { status: 200, type: "application/json", over: false, buf: Buffer.from(JSON.stringify(kept.status)) } : undefined;
  };
}

// ------------------------------------------------------------------------------------------------------------------ the questions
function forgetJob(ctx, key) {
  const job = ctx.jobs.get(key);
  if (job) clearTimeout(job.timer);
  ctx.jobs.delete(key);
}

/** Forgets every question, or one window's. */
function forgetJobs(ctx, owner) {
  for (const [key, job] of ctx.jobs) if (owner === undefined || job.owner === owner) forgetJob(ctx, key);
  for (const [id, run] of ctx.failed) if (owner === undefined || run.owner === owner) ctx.failed.delete(id);
  for (const [id, watch] of ctx.watched) if (owner === undefined || watch.owner === owner) unwatch(ctx, id);
}

/**
 * Keeps one question the page named with X-Cos-Job. Gives back what to call with the runner's answer, whether or not the page is
 * still there to read it: the runner's own time limit ends the question. A question forgotten on the way stays forgotten.
 */
function startJob(req, ctx, owner, pathname, method, body) {
  const key = req.headers["x-cos-job"];
  if (method !== "POST" || !JOB_ROUTES.has(pathname) || typeof key !== "string" || !JOB_KEY.test(key) || !body) return undefined;
  let request;
  try {
    const { cards, ...rest } = JSON.parse(body.toString("utf8"));
    request = rest;
  } catch {
    return undefined;
  }
  forgetJob(ctx, key);
  while (ctx.jobs.size >= MAX_JOBS) forgetJob(ctx, ctx.jobs.keys().next().value);
  const job = { owner, key, kind: pathname.slice(pathname.lastIndexOf("/") + 1), started_at: new Date().toISOString(), status: "running", request };
  ctx.jobs.set(key, job);
  return (r) => {
    if (ctx.jobs.get(key) !== job) return;
    let data = null;
    try {
      data = JSON.parse(r.buf.toString("utf8"));
    } catch {
      // no answer to read
    }
    const answered = !!r && r.status === 200 && !r.over && !!data && (job.kind === "lookup" || typeof data.answer === "string");
    job.status = answered ? "done" : "failed";
    if (answered && typeof data.answer === "string") job.answer = data.answer;
    if (!answered) job.code = data && typeof data.code === "string" ? data.code : "unreachable";
    job.ended = Date.now();
    job.timer = setTimeout(() => forgetJob(ctx, key), JOB_MS);
    job.timer.unref?.();
  };
}

/** GET lists this window's questions; POST { key } forgets one. */
async function jobsApi(req, res, ctx, method, owner) {
  for (const [key, job] of ctx.jobs) if (job.ended && Date.now() - job.ended >= JOB_MS) forgetJob(ctx, key);
  if (method === "POST") {
    const body = await readJsonBody(req, 4096);
    // { run }: the member dismissed a run's row.
    if (body && typeof body.run === "string" && RUN_ID_RE.test(body.run)) {
      ctx.dismissed.add(body.run);
      if (ctx.dismissed.size > 100) ctx.dismissed.delete(ctx.dismissed.values().next().value);
      if (ctx.failed.get(body.run)?.owner === owner) ctx.failed.delete(body.run);
      return sendJson(res, 200, '{"ok":true}');
    }
    if (!body || typeof body.key !== "string") return sendJson(res, 400, '{"code":"bad_request"}');
    if (ctx.jobs.get(body.key)?.owner === owner) forgetJob(ctx, body.key);
    return sendJson(res, 200, '{"ok":true}');
  }
  req.resume();
  if (method !== "GET") return send(res, false, 405, "text/plain; charset=utf-8", "method not allowed");
  const jobs = [];
  for (const job of ctx.jobs.values()) {
    if (job.owner !== owner) continue;
    const { owner: _owner, ended: _ended, timer: _timer, ...shown } = job;
    jobs.push(shown);
  }
  return sendJson(res, 200, JSON.stringify({ jobs }));
}

/** The same sign-in the other window routes need. */
async function signedInJobsApi(req, res, ctx, method) {
  const found = sessionOf(req, ctx);
  if (!found) {
    req.resume();
    return signInRequired(res);
  }
  if (!(await accessFor(ctx, found.id, found.sess)) || !ctx.sessions.has(found.id)) {
    req.resume();
    return noAccess(res, ctx, found.id);
  }
  return jobsApi(req, res, ctx, method, found.id);
}

// A running window is reusable only when it is ours, speaks version 1 and runs in the same mode. A missing local field is an older, hosted window.
export function reusableWindow(healthInfo, wantLocal) {
  if (!healthInfo || healthInfo.app !== "bp-cos-local" || healthInfo.v !== 1) return false;
  return (healthInfo.local === true) === !!wantLocal;
}

// A loopback probe to find a running instance: reads health, then (only when health is ours) the mode. Resolves the health info with local set from /mode's boolean, local missing when /mode is not a 200 with a boolean (an older window, counted as hosted), or null.
async function probePort(port) {
  const info = await probeJson(port, "/__cos_local/health");
  if (!info || info.app !== "bp-cos-local" || info.v !== 1) return info;
  const mode = await probeJson(port, "/__cos_local/mode");
  if (mode && typeof mode.local === "boolean") return { ...info, local: mode.local };
  return info;
}

function probeJson(port, probePath) {
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const finish = (info) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(info);
    };
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: probePath,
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
            finish(null);
            return;
          }
          body += chunk;
        });
        res.on("end", () => {
          if (bytes > 1024 || res.statusCode !== 200) {
            finish(null);
            return;
          }
          try {
            const info = JSON.parse(body);
            finish(info && typeof info === "object" ? info : null);
          } catch {
            finish(null);
          }
        });
        res.on("error", () => finish(null));
      }
    );
    timer = setTimeout(() => {
      try {
        req.destroy();
      } catch {
        // already gone
      }
      finish(null);
    }, 1000);
    req.on("timeout", () => {
      try {
        req.destroy();
      } catch {
        // already gone
      }
      finish(null);
    });
    req.on("error", () => finish(null));
    req.end();
  });
}

/** --port <n>: a whole number from 1 to 65535, else null. Spec local slice 1a: bind exactly that port and skip the probe. */
function parsePort(argv) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--port" && i + 1 < argv.length) {
      const n = Number(argv[i + 1]);
      return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : "bad";
    }
  }
  return null;
}

/** D1: local mode is on only when settings.json in the store folder holds local_only exactly true. Anything else is the hosted window. */
function localOnlyOn() {
  try {
    return JSON.parse(fs.readFileSync(path.join(os.homedir(), ".buildpartner", "cos", "settings.json"), "utf8")).local_only === true;
  } catch {
    return false;
  }
}

function parseDir(argv) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--dir" && i + 1 < argv.length) return argv[i + 1];
  }
  return null;
}

function onReady(server, launch, io, sock) {
  const shutdown = () => {
    if (sock && sock.handle) sock.handle.close();
    if (launch && io) io.removeWindowFile(storeFolder(), (mint) => sameSecret(mint, launch.mint));
    server.close(() => process.exit(0));
    if (typeof server.closeAllConnections === "function") server.closeAllConnections();
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

/** --routine (issue 1752): started by tools-server.mjs for the socket alone, so without one it lets go of its window file and port and exits. */
const ROUTINE = process.argv.slice(2).includes("--routine");
const NO_SOCKET_EXIT = 4;

// The hosted window's saved sign-ins (session-file.mjs), set once by main(). Null in local mode, or without the helper file: in memory only.
let savedSignIns = null;

function tryListen(i, local, only) {
  if (only === undefined && i >= PORTS.length) {
    writeThenExit(process.stderr, "cos-local: no free port in 47823-47832\n", 2);
    return;
  }
  const port = only === undefined ? PORTS[i] : only;
  // Issue 2212 W1: the handler gates on this server's own port. Local slice 1b: a local window's secret is made here, so it can print the first code.
  const launch = local ? makeLaunch(ttlOf(local)) : null;
  const server = http.createServer(makeHandler(launch ? { port, bundleFiles, local, launch } : { port, bundleFiles, local, kept: savedSignIns }));
  const onError = (err) => {
    if (only === undefined && err && err.code === "EADDRINUSE") {
      tryListen(i + 1, local);
      return;
    }
    writeThenExit(process.stderr, "cos-local: listen failed\n", 2);
  };
  server.once("error", onError);
  server.listen(port, "127.0.0.1", () => {
    server.removeListener("error", onError);
    if (launch) {
      if (launchIo(local)) launchIo(local).writeWindowFile(storeFolder(), port, launch.mint);
      sweepLaunch(local);
      process.stdout.write(`COS_LOCAL_URL=http://127.0.0.1:${port}${OPEN_PATH}?code=${issueCode(launch)}\n`);
    } else {
      process.stdout.write(`COS_LOCAL_URL=http://127.0.0.1:${port}/\n`);
    }
    // Issue 2437 A3: a local window also listens on server.sock for the routine's tools. A refusal is one line on stderr and never stops the window.
    const sock = { handle: null };
    if (local && typeof local.startSocket === "function") {
      local.startSocket(local.sock).then((got) => {
        if (got && got.skipped) {
          const line = `cos-local: no routine socket: ${got.skipped}\n`;
          if (!ROUTINE) return void process.stderr.write(line);
          const io = launchIo(local);
          if (io) io.removeWindowFile(storeFolder(), (mint) => sameSecret(mint, launch.mint));
          writeThenExit(process.stderr, line, NO_SOCKET_EXIT);
        } else sock.handle = got;
      });
    }
    onReady(server, launch, launchIo(local), sock);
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

  const argv = process.argv.slice(2);
  const wantedPort = parsePort(argv);
  if (wantedPort === "bad") {
    writeThenExit(process.stderr, "cos-local: --port needs a number from 1 to 65535\n", 2);
    return;
  }

  // D1: the two local modules load only when the switch is on, so the hosted window reads and runs exactly what it did.
  let local = null;
  if (localOnlyOn()) {
    try {
      const [store, core, launchFiles, socketFiles] = await Promise.all([import("./store.mjs"), import("./core.mjs"), import("./launch.mjs"), import("./socket.mjs")]);
      // Issue 2437: the source link rules name the product's own domain, taken here from the manifest's hosted URL (its last two labels).
      if (MANIFEST_ORIGIN) core.setOwnHost(new URL(MANIFEST_ORIGIN).hostname.split(".").slice(-2).join("."));
      else process.stderr.write("cos-local: the plugin's hosted URL is not the product's, so the routine socket is not started\n");
      local = {
        startSocket: MANIFEST_ORIGIN ? socketFiles.startSocket : undefined,
        readItems: store.readItems, localItemsResponse: core.localItemsResponse, launchIo: launchFiles,
        readRules: store.readRules, readTeam: store.readTeam, update: store.update, readRuns: store.readRuns, readGoals: store.readGoals, planGoals: core.planGoals, goalsResponse: core.goalsResponse, runsList: core.runsList,
        sock: { storeDir: store.storeDir, update: store.update, core: { localSaveItems: core.localSaveItems, localReadCos: core.localReadCos, planBrief: core.planBrief, parseRunSources: core.parseRunSources, RUN_SOURCES_REJECTED: core.RUN_SOURCES_REJECTED } },
        planItems: core.planItems, planRules: core.planRules, planTeam: core.planTeam, rulesResponse: core.rulesResponse, teamResponse: core.teamResponse,
      };
    } catch {
      writeThenExit(process.stderr, "cos-local: local mode files not found\n", 3);
      return;
    }
  }

  // Known before a port is taken: a routine start that can have no socket ends here, unless a window below can be reused.
  const noSocket = ROUTINE && !(local && typeof local.startSocket === "function");
  const refuse = () => writeThenExit(process.stderr, "cos-local: no routine socket\n", NO_SOCKET_EXIT);

  // The signed-in window keeps its sign-in across restarts. Without the helper file it still works, in memory only.
  if (!local) {
    try {
      savedSignIns = (await import("./session-file.mjs")).sessionFile(storeFolder(), HOSTED);
    } catch {
      savedSignIns = null;
    }
  }

  if (wantedPort !== null) {
    if (noSocket) refuse();
    else tryListen(0, local, wantedPort);
    return;
  }

  // As before, a window already running on these ports is reused. Local slice 1b K4: a local window only when it mints a launch code
  // through window.json; otherwise this launch goes on to bind a fresh window.
  for (const port of PORTS) {
    const existing = await probePort(port);
    if (reusableWindow(existing, !!local)) {
      if (!local) {
        writeThenExit(process.stdout, `COS_LOCAL_URL=http://127.0.0.1:${port}/\n`, 0);
        return;
      }
      const opened = await reuseLocalWindow(port, storeFolder());
      if (opened) {
        writeThenExit(process.stdout, `COS_LOCAL_URL=${opened}\n`, 0);
        return;
      }
    }
  }

  if (noSocket) refuse();
  else tryListen(0, local);
}

// Run only when started as a script, so importing this file (as the bundle suite does with every file here) starts nothing.
const invokedPath = process.argv[1];
let direct = false;
try { direct = !!invokedPath && fs.realpathSync(invokedPath) === fs.realpathSync(fileURLToPath(import.meta.url)); } catch { direct = false; }
if (direct) void main();
