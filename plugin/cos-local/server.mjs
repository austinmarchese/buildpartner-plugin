// Issue 2180 piece 3: local server for the Chief of Staff bundle.
// Serves three bundled files on 127.0.0.1 only. Holds no credential.
// Plain ESM, Node built-ins only.

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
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

// Write the line, then exit once it is flushed: on a macOS pipe a write is async, and exiting at once can drop it.
function writeThenExit(stream, line, code) {
  stream.write(line, () => process.exit(code));
}

function send(res, isHead, status, type, body) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body), "utf8");
  res.writeHead(status, {
    "Content-Security-Policy": CSP,
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "Cache-Control": "no-store",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Content-Type": type,
    "Content-Length": String(buf.length),
  });
  if (isHead) res.end();
  else res.end(buf);
}

// Issue 2212 W1: build the request handler per server, closed over that server's own port and bundle.
export function makeHandler(state = {}) {
  // Issue 2212 W1b: validate the port once; an invalid one fails closed with the same 421 the gate sends.
  const rawPort = state ? state.port : undefined;
  const port = Number.isInteger(rawPort) && rawPort >= 1 && rawPort <= 65535 ? rawPort : null;
  if (port === null) {
    return function rejectInvalidPort(req, res) {
      send(res, req.method === "HEAD", 421, "text/plain; charset=utf-8", "misdirected");
    };
  }
  const files = state.bundleFiles ?? bundleFiles;
  return function handleRequest(req, res) {
    return handleRequestWith(req, res, port, files);
  };
}

function handleRequestWith(req, res, activePort, files) {
  const isHead = req.method === "HEAD";

  // Gate first, before any routing, static read or health answer.
  const host = req.headers.host;
  if (host !== `127.0.0.1:${activePort}`) {
    send(res, isHead, 421, "text/plain; charset=utf-8", "misdirected");
    return;
  }
  const origin = req.headers.origin;
  if (origin !== undefined && origin !== `http://127.0.0.1:${activePort}`) {
    send(res, isHead, 403, "text/plain; charset=utf-8", "forbidden");
    return;
  }
  const site = req.headers["sec-fetch-site"];
  if (site !== undefined && site !== "same-origin" && site !== "none") {
    send(res, isHead, 403, "text/plain; charset=utf-8", "forbidden");
    return;
  }

  const pathname = String(req.url || "").split("?")[0];
  const method = req.method || "GET";

  if (pathname.startsWith("/api/cos/")) {
    send(res, isHead, 401, "application/json", '{"error":"sign_in_required"}');
    return;
  }
  if (method !== "GET" && method !== "HEAD") {
    send(res, isHead, 405, "text/plain; charset=utf-8", "method not allowed");
    return;
  }
  if (pathname === "/__cos_local/health" && method === "GET") {
    send(res, isHead, 200, "application/json", '{"app":"bp-cos-local","v":1}');
    return;
  }
  const route = STATIC_ROUTES.get(pathname);
  if (route) {
    const file = files.get(route.name);
    if (!file) {
      send(res, isHead, 404, "text/plain; charset=utf-8", "not found");
      return;
    }
    send(res, isHead, 200, route.type, file);
    return;
  }
  send(res, isHead, 404, "text/plain; charset=utf-8", "not found");
}

// The only outbound request: a loopback health probe to find a running instance.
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
