// Issue 2437 (slice S2a, A4): the routine's Chief of Staff tools, answered on this Mac. A stdio MCP server run by bin/bp-node as the plugin's
// mcpServers entry "cos". Plain ESM, Node built-ins only. It makes no network call: its only connection is the unix socket the Command Center
// window's server listens on (server.sock in the store folder, socket.mjs), and it reads two small files in that folder, settings.json and claude-changes-on.json.
// In local mode it also asks may-change.mjs whether this session started a due routine, which reads the notes in routine-sessions there.
// It reads no account key and no token file, and it holds no data of the member's: every answer is the window server's own text.
//
// Off (settings.json local_only not exactly true): tools/list is empty and every call answers "Local mode is off.". On: it lists cos_read,
// cos_save_items and cos_save_brief, with the descriptions and input schemas of the hosted tools (cos-tool-defs.mjs, built from lib/cos/tool-defs.ts).
// With the flag cos_claude_changes on for this Mac (settings.json new_features, read at every list and call), it also lists cos_change (directive 2671),
// which starts no run and no server: with the window closed, nothing is changed. Signed in, with local mode off, cos_change is the one tool there is,
// while claude-changes-on.json in that folder says the flag is on (slice S); the open window then asks the member.
// With cos_send_to_claude on, found the same way (send-to-claude-on.json signed in), it also lists cos_card (directives 2861 and 2865): the one card
// the member sent to this session. It starts no run and no server either, and the window decides whether this process may read the card.
// cos_card_done ends the work on that card: it closes it, or says where the session stopped.
// The first call starts a run on the socket and the token it gets is reused for the life of the process (one session is one run). When stdin
// closes, or it is told to stop, it ends that run, waiting at most 1 second.

import fs, { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import http from "node:http";
import os, { homedir } from "node:os";
import path, { join } from "node:path";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { COS_CARD_DONE_TOOL_DEF, COS_CARD_TOOL_DEF, COS_CHANGE_TOOL_DEF, COS_TOOL_DEFS } from "./cos-tool-defs.mjs";

const OFF_LINE = "Local mode is off.";
const LONG_LINE = "Chief of Staff can't run on this Mac, because the path to your home folder is too long. Nothing was read or saved.";
const DOWN_LINE = "Your Chief of Staff on this Mac isn't running. Open Command Center, then run this again.";
const BUSY_LINE = "Your Chief of Staff on this Mac is busy. Try again in a minute.";
const REFUSED_LINE = "Your Chief of Staff on this Mac could not take that. Try again in a minute.";
const CODE_LINES = {
  store_corrupt: "Your Chief of Staff's saved list on this Mac can't be read, so it was left as it is.",
  schema_newer: "This list was saved by a newer BuildPartner.ai plugin. Update the plugin, then run this again.",
  store_busy: BUSY_LINE,
};
/** Issue 1833: what to do about a damaged list, for the file the server named. */
const mendLine = (file) => {
  const kind = /^(items|rules|team|runs|brief|goals)\.json$/.exec(file ?? "")?.[1];
  return kind ? ` The damaged file is ~/.buildpartner/cos/${file}. Rename it, copy the newest ${kind}-<number>.json from the snapshots folder next to it back as ${file}, then run this again. If there is no copy, that list starts empty.` : "";
};
const ROUTES = { cos_read: "/cos_read", cos_save_items: "/cos_save_items", cos_save_brief: "/cos_save_brief" };
const CHANGE = "cos_change";
const CARD = "cos_card";
const CARD_DONE = "cos_card_done";
/** Each flag, and the file a signed-in window leaves its answer in. */
const FLAGS = { [CHANGE]: ["cos_claude_changes", "claude-changes-on.json"], [CARD]: ["cos_send_to_claude", "send-to-claude-on.json"], [CARD_DONE]: ["cos_send_to_claude", "send-to-claude-on.json"] };
/** This process, for cos_card: the window binds the card to it. */
const PROC = randomBytes(32).toString("hex");
const PRESS_LINE = "Press Send to Claude on the card again.";
const DONE_NOWHERE_LINE = "The card couldn't be closed from here, so nothing was changed. Tell the member what you did, and don't do any of it again.";
const NO_WINDOW_LINE = `Your Chief of Staff window is closed. Type /buildpartner:cos to open it. ${PRESS_LINE}`;
const DONE_CLOSED_LINE = "Your Chief of Staff window is closed, so the card is still In progress. Ask the member to type /buildpartner:cos to open it, then call this again.";
const DONE_LOST_LINE = "Your Chief of Staff window stopped answering, so it isn't known whether the card was closed. Call this again with the same words.";
const CLOSED_LINE = "Your Chief of Staff window is closed, so nothing was changed. Type /buildpartner:cos to open it, then ask again.";
const OLDER_LINE = "Your Chief of Staff window is older than the plugin, so nothing was changed. Close it, type /buildpartner:cos to open it, then ask again.";
const NEED_YOU_LINE = "Changes to your Chief of Staff need you there. Nothing was changed.";
const LOST_LINE = "Your Chief of Staff window stopped answering, so it isn't known whether this was saved. Look in the window before you ask again.";
// ENOTSOCK is macOS's answer for a plain file at the socket path, where Linux says ECONNREFUSED.
const GONE_CODES = ["ENOENT", "ECONNREFUSED", "ENOTSOCK"];
const FINISH_CAP_MS = 1000;
const CALL_CAP_MS = 60_000;
const START_WAIT_MS = 5000;

const folder = path.join(os.homedir(), ".buildpartner", "cos");
const sockPath = path.join(folder, "server.sock");
/** Issue 1831: no server can listen there (the limit is socket.mjs's own), so none is started. */
const tooLong = Buffer.byteLength(sockPath) > (process.platform === "darwin" ? 103 : 107);

/**
 * Whether local mode is on: "on", "off" or "unreadable", read with the guard's rules. This function is byte-equal to localModeOn in
 * plugin/hooks/cos-guard.mjs (a test pins them equal): the guard runs from plugin/hooks copied alone, so it cannot import a shared module,
 * and the two copies are the one reader.
 * Writers rule: any writer writes a temp file in the same folder and renames it over settings.json.
 */
function localModeOn() {
  try {
    const dir = join(process.env.HOME || homedir(), ".buildpartner", "cos");
    let d;
    try {
      d = lstatSync(dir);
    } catch (e) {
      return e && e.code === "ENOENT" ? "off" : "unreadable";
    }
    if (!d.isDirectory()) return "unreadable";
    const file = join(dir, "settings.json");
    let f;
    try {
      f = lstatSync(file);
    } catch (e) {
      return e && e.code === "ENOENT" ? "off" : "unreadable";
    }
    if (!f.isFile() || f.size > 65536) return "unreadable";
    let fd;
    try {
      fd = openSync(file, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0) | (fsConstants.O_NONBLOCK || 0));
    } catch {
      return "unreadable";
    }
    let text;
    try {
      const st = fstatSync(fd);
      if (!st.isFile() || st.size > 65536) return "unreadable";
      const buf = Buffer.alloc(st.size);
      let n = 0;
      while (n < st.size) {
        const r = readSync(fd, buf, n, st.size - n, n);
        if (r <= 0) break;
        n += r;
      }
      text = buf.subarray(0, n).toString("utf8");
    } finally {
      closeSync(fd);
    }
    let v;
    try {
      v = JSON.parse(text);
    } catch {
      return "unreadable";
    }
    if (v === null || typeof v !== "object" || Array.isArray(v)) return "unreadable";
    return v.local_only === true ? "on" : "off";
  } catch {
    return "unreadable";
  }
}

/** Read once at start; it decides the tool list. The headless start reads it again just before it spawns. */
const on = localModeOn() === "on";

/** Whether one of the tools in FLAGS is there: local mode on and its flag in new_features (true, or a list that names it). Anything unsure is off. */
function toolOn(name) {
  const [flag, note] = FLAGS[name];
  const mode = localModeOn();
  if (!on && mode === "off") return signedInOn(note);
  if (!on || mode !== "on") return false;
  try {
    const v = JSON.parse(fs.readFileSync(path.join(process.env.HOME || homedir(), ".buildpartner", "cos", "settings.json"), "utf8")).new_features;
    return v === true || (Array.isArray(v) && v.includes(flag));
  } catch {
    return false;
  }
}

/** Signed in, only the website knows whether the flag is on. The window's server leaves its answer in the store folder (claude-asks.mjs); one that is
 *  missing, damaged, more than a week old or from the future is off. */
function signedInOn(note) {
  let fd = null;
  try {
    fd = fs.openSync(path.join(folder, note), fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > 1024) return false;
    const v = JSON.parse(fs.readFileSync(fd, "utf8"));
    const age = Date.now() - Date.parse(v.at);
    return v.schema === 1 && v.on === true && age >= 0 && age <= 7 * 86_400_000;
  } catch {
    return false;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

// ------------------------------------------------------------------------------------------------------------------ the socket
/** One JSON request on the socket. Resolves { status, json }, { gone: true } when nothing listens there (no file, a refused connect, or a file that is
 *  not a socket), or { slow: true } for anything else: a timeout, a reset, an answer that is not JSON. Only gone may start a server (issue 1752). */
function sock(method, route, body, capMs, again, undone) {
  return new Promise((resolve) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const headers = { Connection: "close", ...(again ? { "X-BP-Try": again } : {}), ...(undone ? { "X-BP-Undone": "1" } : {}) };
    if (payload !== undefined) { headers["Content-Type"] = "application/json"; headers["Content-Length"] = String(Buffer.byteLength(payload)); }
    let settled = false;
    const done = (v) => { if (!settled) { settled = true; clearTimeout(timer); resolve(v); } };
    const timer = setTimeout(() => { done({ slow: true }); try { req.destroy(); } catch { /* gone */ } }, capMs);
    const req = http.request({ socketPath: sockPath, method, path: route, headers }, (res) => {
      let text = "";
      res.setEncoding("utf8");
      res.on("data", (d) => { text += d; });
      res.on("end", () => {
        try { done({ status: res.statusCode, json: JSON.parse(text) }); } catch { done({ slow: true }); }
      });
      res.on("error", () => done({ slow: true }));
    });
    req.on("error", (e) => done(e && GONE_CODES.includes(e.code) ? { gone: true } : { slow: true }));
    req.end(payload);
  });
}

/** Starts the window's server with no window (the way the Command Center launcher does) and waits up to 5 seconds for the socket to answer /health. */
async function startServer() {
  if (process.env.COS_TOOLS_NO_AUTOSTART === "1") return false;
  // Local mode may have been turned off since this process started: then nothing is spawned.
  if (localModeOn() !== "on") return false;
  const here = path.dirname(fileURLToPath(import.meta.url));
  try {
    const child = spawn(process.execPath, [path.join(here, "server.mjs"), "--dir", path.join(here, "bundle"), "--routine"], { detached: true, stdio: "ignore", shell: false, cwd: os.tmpdir() });
    child.on("error", () => {});
    child.unref();
  } catch {
    return false;
  }
  const end = Date.now() + START_WAIT_MS;
  while (Date.now() < end) {
    const h = await sock("GET", "/health", undefined, 1000);
    if (h.status === 200) return true;
    await new Promise((r) => setTimeout(r, 150));
  }
  return false;
}

// ------------------------------------------------------------------------------------------------------------------ the run
let token = null;
let starting = null;
// Spec 2539 N5: the run in hand, and the one the window's server forgot, so a Run now or a routine stays one run for notifications.
let runId = null;
let lostRunId = null;
let lastStartTry = 0;
// Spec 2539 E7: names the run being asked for, the same on every try, so a slow answer never makes a second run.
let startId = null;

/** The line for a request the socket did not answer with a 200. The "isn't running" line is for gone only. */
const lineFor = (r) => {
  if (r.gone) return DOWN_LINE;
  if (r.slow) return BUSY_LINE;
  const code = r.status === 503 && r.json ? r.json.code : null;
  if (code === "store_corrupt") return CODE_LINES.store_corrupt + mendLine(r.json.file);
  return typeof code === "string" && Object.hasOwn(CODE_LINES, code) ? CODE_LINES[code] : REFUSED_LINE;
};

/** The run's { token }: started on the first call and kept. { line } when there is none (after one try at starting the server when it is gone). */
async function runToken() {
  if (token) return { token };
  starting ??= (async () => {
    startId ??= randomBytes(16).toString("hex");
    // Spec 2539 E2: the session Claude Code runs this server for goes to the local socket only, to be compared with the run marker's.
    const session = process.env.CLAUDE_CODE_SESSION_ID;
    const body = { start: startId, ...(session ? { session } : {}), ...(lostRunId ? { previous: lostRunId } : {}) };
    let r = await sock("POST", "/run_start", body, 5000);
    if (r.gone && Date.now() - lastStartTry > 30_000) {
      lastStartTry = Date.now();
      if (await startServer()) r = await sock("POST", "/run_start", body, 5000);
    }
    if (r.status !== 200 || !r.json || typeof r.json.token !== "string") return { line: lineFor(r) };
    token = r.json.token;
    runId = r.json.run_id;
    startId = null;
    return { token };
  })();
  try { return await starting; } finally { starting = null; }
}

const text = (t, isError, data) => ({ content: [{ type: "text", text: t }], ...(data && typeof data === "object" && !Array.isArray(data) ? { structuredContent: data } : {}), ...(isError ? { isError: true } : {}) });

async function callTool(name, args) {
  for (let attempt = 0; attempt < 2; attempt++) {
    const { token: t, line } = await runToken();
    if (!t) return text(line, true);
    const body = name === "cos_save_brief" ? { token: t, brief: args } : { ...args, token: t };
    const r = await sock("POST", ROUTES[name], body, CALL_CAP_MS);
    // The window's server was restarted and no longer knows this run: start one and send the call again, once. Or it died: the next run_start
    // finds it gone too and starts it (issue 1841), and a second time is the "isn't running" line.
    if ((r.status === 409 && r.json && r.json.code === "no_run") || (r.gone && attempt === 0)) {
      // Another call may have started the next run by now (issue 1756).
      if (token === t) { lostRunId = runId; token = null; }
      continue;
    }
    if (r.status !== 200 || !r.json || typeof r.json.text !== "string") return text(lineFor(r), true);
    return text(r.json.text, r.json.ok === false, r.json.data);
  }
  return text(REFUSED_LINE, true);
}

/** Issue 2112: the changes whose next try shares a name, by what they were: { id, lost }. lost: the answer never came. Otherwise it came and part of
 *  it was refused as undone, which the window is told, so that it makes that part. Headers, so an older window takes them. */
const unsure = new Map();
const UNSURE_KEPT = 50;
function keepTry(key, id, lost) {
  unsure.set(key, { id, lost });
  if (unsure.size > UNSURE_KEPT) unsure.delete(unsure.keys().next().value);
}
const inOrder = (v) => (Array.isArray(v) ? v.map(inOrder) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, inOrder(v[k])])) : v);

/** False when this session started a due routine and may-change.mjs, which decides, allows none of these changes. One that is allowed goes to the
 *  window, which decides for each. Every other session is the window's alone to ask about. */
async function mayBeSent(session, changes) {
  try {
    const may = await import("./may-change.mjs");
    if (!may.routineNoted(session)) return true;
    const caller = { session, taint: !!process.env.BP_COS_TAINT, run: process.env.BP_COS_RUN !== undefined, local: true };
    for (const c of changes) if ((await may.mayChange(caller, c)) === true) return true;
    return false;
  } catch {
    return false;
  }
}

/**
 * Directive 2671: one request, and no run. The window's server decides whether this session may change anything, so it is told the session, whether
 * it is Ask or Let AI (BP_COS_TAINT) and whether the runner started it (BP_COS_RUN). A server that isn't there is never started.
 */
async function callChange(args) {
  if (Object.keys(args).some((k) => k !== "changes")) return text("Unknown field. Nothing was changed.", true);
  const { changes } = args;
  if (!Array.isArray(changes) || changes.length < 1 || changes.length > 50) return text("Send 1 to 50 changes. Nothing was changed.", true);
  const session = process.env.CLAUDE_CODE_SESSION_ID;
  const key = JSON.stringify(inOrder(changes));
  // Issue 2112: a window left open from before knows no routine's note, so in local mode a noted session is refused here, before anything is sent.
  if (on && !(await mayBeSent(session, changes))) return unsure.get(key)?.lost ? text(LOST_LINE, true) : text(changes.map(() => NEED_YOU_LINE).join("\n"), false);
  const was = unsure.get(key);
  const again = was?.id ?? randomBytes(16).toString("hex");
  const r = await sock("POST", "/cos_change", { changes, ...(session ? { session } : {}), taint: !!process.env.BP_COS_TAINT, run: process.env.BP_COS_RUN !== undefined, local: on }, CALL_CAP_MS, again, was?.lost === false);
  // No whole answer, or an error from a window that had already saved part of it: the next try of the same changes is the same try.
  if (r.slow || (r.status >= 500 && r.json?.partly === true)) {
    keepTry(key, again, true);
    return text(LOST_LINE, true);
  }
  // Issue 2117 point 25: the window couldn't look up what an earlier try did. While that is unknown, the name and its mark stay.
  if (r.json?.unread === true && unsure.get(key)?.lost) return text(LOST_LINE, true);
  // A signed-in window whose page is closed still holds the request, so the name stays for when it is open again.
  if (r.status === 200 && r.json?.text !== CLOSED_LINE) {
    if (r.json?.undone === true) keepTry(key, again, false);
    else unsure.delete(key);
  }
  // While what an earlier try did is unknown, "nothing was changed" can't be said.
  if (r.gone || r.status === 404) return text(unsure.get(key)?.lost ? LOST_LINE : r.gone ? CLOSED_LINE : OLDER_LINE, true);
  if (r.status !== 200 || !r.json || typeof r.json.text !== "string") return text(lineFor(r), true);
  return text(r.json.text, r.json.ok === false);
}

/** What the window's server goes by for the card this session has: this process, never anything Claude says. */
const caller = () => {
  const session = process.env.CLAUDE_CODE_SESSION_ID;
  return { proc: PROC, pid: process.pid, ...(session ? { session } : {}), taint: !!process.env.BP_COS_TAINT, run: process.env.BP_COS_RUN !== undefined, local: on };
};
/** Send to Claude: one request, and no run. The window's server decides whether this process may read the card. */
async function callCard(args) {
  if (typeof args.id !== "string" || !/^[0-9a-f]{32}$/.test(typeof args.code === "string" ? args.code : "") || Object.keys(args).length !== 2) return text(PRESS_LINE, true);
  const r = await sock("POST", "/cos_card", { id: args.id, code: args.code, ...caller() }, CALL_CAP_MS);
  if (r.gone) return text(NO_WINDOW_LINE, true);
  if (r.status === 404) return text(PRESS_LINE, true);
  if (r.status !== 200 || !r.json || typeof r.json.text !== "string") return text(lineFor(r), true);
  return text(r.json.text, r.json.ok === false);
}

/** The end of the work on that card. The answer can be lost after the card was closed, so that is said apart from "nothing happened". */
async function callCardDone(args) {
  // Who calls is this process's to say, so no such field is taken from Claude.
  if (Object.keys(args).some((k) => !["id", "result", "says", "link", "follow_ups"].includes(k))) return text("Unknown field. Nothing was changed.", true);
  const r = await sock("POST", "/cos_card_done", { ...args, ...caller() }, CALL_CAP_MS);
  if (r.gone) return text(DONE_CLOSED_LINE, true);
  if (r.slow || r.status >= 500) return text(DONE_LOST_LINE, true);
  if (r.status === 404) return text(DONE_NOWHERE_LINE, true);
  if (r.status !== 200 || !r.json || typeof r.json.text !== "string") return text(lineFor(r), true);
  return text(r.json.text, r.json.ok === false);
}

// ------------------------------------------------------------------------------------------------------------------ MCP over stdio
const send = (msg) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...msg }) + "\n");
const fail = (id, code, message) => send({ id, error: { code, message } });
const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const DEFS = on ? COS_TOOL_DEFS : [];

/** The tools with a flag, as the last list Claude Code was given had them. Null until it asks for one. */
const EXTRA = [COS_CHANGE_TOOL_DEF, COS_CARD_TOOL_DEF, COS_CARD_DONE_TOOL_DEF];
const extraNow = () => EXTRA.filter((d) => toolOn(d.name));
const namesOf = (defs) => defs.map((d) => d.name).join();
let listed = null;
/** The window is often opened after the session that wants to change a card, and Claude Code asks for the list only once. So it is told when
 *  one of them comes or goes: a few small files are read, nothing leaves this computer, and it ends with the process. */
const LOOK_MS = 2000;
setInterval(() => {
  if (listed === null) return;
  const now = namesOf(extraNow());
  if (now === listed) return;
  listed = now;
  send({ method: "notifications/tools/list_changed" });
}, LOOK_MS).unref();

async function handle(msg) {
  const { id, method, params } = msg;
  if (typeof method !== "string") return;
  if (id === undefined || id === null) return; // a notification takes no answer
  if (method === "initialize") {
    const want = isObj(params) && typeof params.protocolVersion === "string" ? params.protocolVersion : "2025-06-18";
    return send({ id, result: { protocolVersion: want, capabilities: { tools: { listChanged: true } }, serverInfo: { name: "cos", version: "1" } } });
  }
  if (method === "ping") return send({ id, result: {} });
  // A long list goes over the 50,000 characters Claude Code shows whole, unless the tool declares more (directive 2809).
  if (method === "tools/list") {
    const extra = extraNow();
    listed = namesOf(extra);
    return send({ id, result: { tools: [...DEFS, ...extra].map((d) => ({ name: d.name, description: d.description, inputSchema: d.inputSchema, ...(d.name === "cos_read" ? { _meta: { "anthropic/maxResultSizeChars": 300_000 } } : {}) })) } });
  }
  if (method === "tools/call") {
    if (!isObj(params) || typeof params.name !== "string") return fail(id, -32602, "A tool call needs a name.");
    const name = params.name;
    const extra = Object.hasOwn(FLAGS, name) && toolOn(name);
    if (!extra && !Object.hasOwn(ROUTES, name)) return fail(id, -32602, `Unknown tool: ${name}`);
    if (!on && !extra) return send({ id, result: text(OFF_LINE, true) });
    const args = params.arguments === undefined ? {} : params.arguments;
    if (!isObj(args)) return send({ id, result: text("The arguments must be an object.", true) });
    if (tooLong) return send({ id, result: text(LONG_LINE, true) });
    const call = !extra ? callTool(name, args) : name === CHANGE ? callChange(args) : name === CARD ? callCard(args) : callCardDone(args);
    out.add(call);
    try { return send({ id, result: await call }); } finally { out.delete(call); }
  }
  return fail(id, -32601, `Method not found: ${method}`);
}

/** The calls the window's server hasn't answered yet. */
const out = new Set();
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    let msg;
    try { msg = JSON.parse(line); } catch { continue; }
    if (isObj(msg)) handle(msg).catch(() => { if (msg.id !== undefined && msg.id !== null) fail(msg.id, -32603, "Internal error"); });
  }
});
let ending = false;
async function end() {
  if (ending) return;
  ending = true;
  // Ending the run first would turn away a save that is still waiting for the store. One that takes longer than this is left to finish, and the run
  // is ended when the window's server next starts.
  const until = Date.now() + FINISH_CAP_MS;
  while (out.size > 0 && Date.now() < until) await Promise.race([Promise.allSettled([...out]), new Promise((r) => setTimeout(r, until - Date.now()))]);
  if (token && out.size === 0) await sock("POST", "/run_finish", { token, status: "ended" }, FINISH_CAP_MS);
  process.exit(0);
}
process.stdin.on("end", end);
for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, end);
