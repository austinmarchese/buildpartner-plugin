// Issue 2437 (slice S2a, A3): the routine's socket. With local_only on, the window's server also listens on server.sock in the store folder
// (0600, in the 0700 folder), and the cos tools server (tools-server.mjs) reads and saves through it. It is a separate listener from the window's
// 127.0.0.1 port: this file never serves the window's routes and the window never serves these. Plain ESM, Node built-ins only, no network.
//
// Routes (JSON in and out, a body of at most 1 MB, anything else 404): GET /health, POST /run_start, /cos_read, /cos_save_items, /cos_save_brief,
// /run_finish. A token is 32 random bytes in hex, held in this process's memory and tied to one run. It is bookkeeping, not security (the socket is
// 0600): it ties saves to a run and orders them. An unknown, finished or missing token answers 409 {"code":"no_run"} and writes nothing.
// Every write is one store.update under the store lock, planned by the pure core (core.mjs: localSaveItems, localReadCos, planBrief). It asks the
// store to recover the run and brief history (issue 1753), which the window's own routes never do.

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { randomBytes, randomUUID } from "node:crypto";

const MAX_BODY = 1024 * 1024;
/** What the run says about itself: no item text ever reaches the run list or run_plan (spec B3). */
export const RUN_SUMMARY = "Ran on this Mac.";
const READ_WHATS = ["open_items", "directory", "rules", "decisions", "briefs"];
const MAX_SAVE_ITEMS = 50;
const EMPTY_ITEMS = `items is empty. Send 1 to ${MAX_SAVE_ITEMS} items, or an empty list with a valid run_sources.`;
const TOKEN_RE = /^[0-9a-f]{64}$/;

/** The longest path a unix socket takes: sun_path is 104 bytes on macOS and 108 on Linux, one of them the end mark. */
const maxPath = () => (process.platform === "darwin" ? 103 : 107);

const out = (res, status, body) => {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(text), "Cache-Control": "no-store" });
  res.end(text);
};
const NO_RUN = '{"code":"no_run"}';

/** The JSON object body, with 413 for one past the cap (the rest is read and thrown away so the client can read the answer) and 400 for anything else. */
function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0, over = false;
    req.on("data", (d) => {
      size += d.length;
      if (size > MAX_BODY) { over = true; chunks.length = 0; return; }
      if (!over) chunks.push(d);
    });
    req.on("error", () => resolve({ status: 400 }));
    req.on("end", () => {
      if (over) return resolve({ status: 413 });
      try {
        const v = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        resolve(v && typeof v === "object" && !Array.isArray(v) ? { body: v } : { status: 400 });
      } catch {
        resolve({ status: 400 });
      }
    });
  });
}

const counts = (data) => {
  const c = data && data.counts && typeof data.counts === "object" ? data.counts : {};
  const n = (k) => (Number.isInteger(c[k]) && c[k] > 0 ? c[k] : 0);
  return { inserted: n("inserted"), updated: n("updated"), unchanged: n("unchanged"), rejected: n("rejected") };
};
const withRun = (runs, id, fn) => runs.map((r) => (r.id === id ? fn(r) : r));
/** The save's own answer plus one line saying run_sources was dropped; the results and counts are unchanged (the hosted answer). */
const withRejected = (r, code) => {
  if (!r.data) return { ...r, text: `${r.text} (${code})` };
  const data = { ...r.data, run_sources: { outcome: "rejected", code } };
  return { ...r, data, text: JSON.stringify(data) };
};
const reply = (r) => ({ ok: r.ok, text: r.text, ...(r.data !== undefined ? { data: r.data } : {}), ...(r.kind ? { kind: r.kind } : {}) });

/**
 * L: { update, storeDir, core: { localSaveItems, localReadCos, planBrief, parseRunSources, RUN_SOURCES_REJECTED } } from the window's server. Resolves { close } once listening, or
 * { skipped: why } when it did not (a socket path too long, another live server on it). It never throws.
 */
export async function startSocket(L) {
  const dir = L.storeDir();
  const sockPath = path.join(dir, "server.sock");
  if (Buffer.byteLength(sockPath) > maxPath()) return { skipped: `the socket path is ${Buffer.byteLength(sockPath)} bytes and this system takes at most ${maxPath()}` };

  const tokens = new Map();
  const update = (kinds, fn) => L.update(kinds, fn, { recoverHistory: true });
  const storeFail = (res, e) => (e && e.code === "store_locked" ? out(res, 503, '{"code":"store_busy"}') : out(res, 500, '{"code":"error"}'));
  /** A write or read under the store lock for one token's run. `fn` gets the lists and the run and returns the store plan, or null for no_run. */
  async function onRun(res, token, kinds, fn) {
    if (typeof token !== "string" || !TOKEN_RE.test(token) || !tokens.has(token)) return out(res, 409, NO_RUN);
    const runId = tokens.get(token);
    let got;
    try {
      got = await update(kinds, (lists) => {
        const run = kinds.includes("runs") ? lists.runs.find((r) => r.id === runId) : { id: runId, status: "running" };
        if (!run || run.status !== "running") return { result: { noRun: true } };
        return fn(lists, run, new Date());
      });
    } catch (e) { return storeFail(res, e); }
    if (got.code) return out(res, 503, JSON.stringify({ code: got.code }));
    if (got.result && got.result.noRun) { tokens.delete(token); return out(res, 409, NO_RUN); }
    if (got.result && got.result.finished) tokens.delete(token);
    return out(res, 200, got.result && got.result.answer !== undefined ? got.result.answer : '{"ok":true}');
  }

  const routes = {
    async "/run_start"(res) {
      const run = { id: randomUUID(), started_at: new Date().toISOString(), finished_at: null, status: "running", saved: { inserted: 0, updated: 0, unchanged: 0, rejected: 0 }, brief: false, summary: null };
      let got;
      try {
        got = await update(["runs"], ({ runs }) => ({ result: true, runs: [...runs, run], runsEvent: { action: "run_started", id: run.id } }));
      } catch (e) { return storeFail(res, e); }
      if (got.code) return out(res, 503, JSON.stringify({ code: got.code }));
      const token = randomBytes(32).toString("hex");
      tokens.set(token, run.id);
      return out(res, 200, { run_id: run.id, token });
    },
    async "/cos_read"(res, b) {
      if (!READ_WHATS.includes(b.what)) return out(res, 200, reply({ ok: false, text: `what must be one of ${READ_WHATS.join(", ")}.`, kind: "tool_error" }));
      const since = typeof b.since_days === "number" && Number.isFinite(b.since_days) && b.since_days >= 0 ? b.since_days : undefined;
      const kinds = ["items", "rules", "team", ...(b.what === "briefs" ? ["brief"] : [])];
      return onRun(res, b.token, kinds, ({ items, rules, team, briefs }, run, now) => ({
        result: { answer: reply(L.core.localReadCos({ items, rules, people: team, briefs, now, uuid: randomUUID }, b.what, since, now)) },
      }));
    },
    async "/cos_save_items"(res, b) {
      if (!Array.isArray(b.items)) return out(res, 400, '{"code":"bad_request"}');
      if (b.items.length > MAX_SAVE_ITEMS) return out(res, 200, reply({ ok: false, text: `Send at most ${MAX_SAVE_ITEMS} items per call.`, kind: "tool_error" }));
      // run_sources is all or nothing, checked by the same function hosted uses (in the core). A bad one is dropped and the answer says so.
      const sent = b.run_sources !== undefined;
      const parsedSources = sent ? L.core.parseRunSources(b.run_sources) : null;
      const rejected = sent && !parsedSources;
      if (b.items.length === 0 && (!sent || rejected)) return out(res, 200, reply({ ok: false, text: rejected ? `${EMPTY_ITEMS} (${L.core.RUN_SOURCES_REJECTED})` : EMPTY_ITEMS, kind: "tool_error" }));
      return onRun(res, b.token, ["items", "rules", "team", "runs"], ({ items, rules, team, runs }, run, now) => {
        const r = L.core.localSaveItems({ items, rules, people: team, now, uuid: randomUUID }, b.items, now);
        const add = counts(r.data);
        const total = (k) => run.saved[k] + add[k];
        const plan = {
          result: { answer: reply(rejected ? withRejected(r, L.core.RUN_SOURCES_REJECTED) : r) },
          runs: withRun(runs, run.id, (x) => ({ ...x, saved: { inserted: total("inserted"), updated: total("updated"), unchanged: total("unchanged"), rejected: total("rejected") }, ...(parsedSources ? { sources: parsedSources } : {}) })),
          runsEvent: { action: "run_updated", id: run.id },
        };
        if (r.items) { plan.items = r.items; plan.itemsEvent = { action: "saved", id: "" }; }
        return plan;
      });
    },
    async "/cos_save_brief"(res, b) {
      const plan = L.core.planBrief(b.brief, new Date());
      // A brief the pure validator refuses is the hosted answer, and the run stays open.
      const bad = (code) => {
        const data = { saved: false, code };
        return reply({ ok: false, text: JSON.stringify(data), data, kind: "tool_error" });
      };
      return onRun(res, b.token, ["brief", "runs"], ({ briefs, runs }, run, now) => {
        if (!plan.ok) return { result: { answer: bad(plan.code) } };
        const entry = { day: plan.day, saved_at: now.toISOString(), body: plan.text };
        const data = { saved: true };
        return {
          result: { answer: reply({ ok: true, text: JSON.stringify(data), data }), finished: true },
          briefs: [...briefs.filter((x) => x.day !== plan.day), entry],
          briefsEvent: { action: "brief_saved", id: plan.day },
          runs: withRun(runs, run.id, (x) => ({ ...x, brief: true, status: "done", finished_at: now.toISOString(), summary: RUN_SUMMARY })),
          runsEvent: { action: "run_finished", id: run.id },
        };
      });
    },
    async "/run_finish"(res, b) {
      if (typeof b.token !== "string" || !TOKEN_RE.test(b.token) || !tokens.has(b.token)) return out(res, 409, NO_RUN);
      if (b.status !== "done" && b.status !== "ended") return out(res, 400, '{"code":"bad_status"}');
      return onRun(res, b.token, ["runs"], ({ runs }, run, now) => ({
        result: { answer: '{"ok":true}', finished: true },
        // A run that ended with no save and no brief (a session that only read) is dropped, not kept as an empty entry in the run history.
        runs: b.status === "ended" && !run.brief && Object.values(run.saved).every((n) => n === 0)
          ? runs.filter((x) => x.id !== run.id)
          : withRun(runs, run.id, (x) => ({ ...x, status: b.status, finished_at: now.toISOString(), summary: b.status === "done" ? RUN_SUMMARY : x.summary })),
        runsEvent: { action: "run_finished", id: run.id },
      }));
    },
  };

  const server = http.createServer(async (req, res) => {
    try {
      if (req.method === "GET" && req.url === "/health") { req.resume(); return out(res, 200, '{"ok":true}'); }
      const route = req.method === "POST" && typeof req.url === "string" && Object.hasOwn(routes, req.url) ? routes[req.url] : null;
      if (!route) { req.resume(); return out(res, 404, '{"code":"not_found"}'); }
      const got = await readBody(req);
      if (got.status) return out(res, got.status, got.status === 413 ? '{"code":"too_large"}' : '{"code":"bad_request"}');
      return await route(res, got.body);
    } catch {
      if (!res.headersSent) out(res, 500, '{"code":"error"}');
    }
  });

  // A socket file already there is a dead server's (a live window is reused by the launcher and never starts a second one). It is replaced only
  // while this process holds the store lock, so two starts cannot take the path at once. There is no connect probe: this process opens no connection.
  // The server listens on a side path and takes the real path by rename, so Node's own close never unlinks the real path; close() below unlinks it
  // only when it is still the socket this server made (the same inode). A newer server's socket, or any other file, is left alone.
  const side = path.join(L.storeDir(), `.s-${process.pid}`);
  let ino = null;
  try {
    const got = await L.update([], async () => {
      try { fs.rmSync(side, { force: true }); } catch { /* none */ }
      const prev = process.umask(0o177);
      try {
        await new Promise((resolve, reject) => { server.once("error", reject); server.listen(side, () => { server.removeListener("error", reject); resolve(); }); });
      } finally { process.umask(prev); }
      fs.chmodSync(side, 0o600);
      try { if (fs.lstatSync(sockPath).isSocket()) fs.unlinkSync(sockPath); } catch { /* none */ }
      fs.renameSync(side, sockPath);
      ino = fs.lstatSync(sockPath).ino;
      return { result: true };
    });
    if (got.code) return { skipped: `the store could not be read (${got.code})` };
  } catch (e) {
    try { fs.rmSync(side, { force: true }); } catch { /* none */ }
    return { skipped: `it could not listen (${e && e.code ? e.code : "error"})` };
  }
  return {
    close() {
      try { server.close(); if (typeof server.closeAllConnections === "function") server.closeAllConnections(); } catch { /* closed */ }
      try { const st = fs.lstatSync(sockPath); if (st.isSocket() && st.ino === ino) fs.unlinkSync(sockPath); } catch { /* gone */ }
    },
  };
}
