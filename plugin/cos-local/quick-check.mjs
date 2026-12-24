// Issue 1903: a quick check for new items every 10 minutes while the Command Center's runner is up, and after a Run now. On this Mac only, in local mode.
// The runner (scripts/cos-runner.mjs) keeps the timer and starts Claude. The socket marks the run it makes as quick. This file holds the rules.
//   quick.json        { on: true }                      the member's switch
//   quick-last.json   { at, ok, added, fails }          how the last one ended
//   quick-limit.json  { resets_at }                   Claude's usage limit was used up: no check before this time
//   quick-owed.json   { day }                           a daily run that a check got in the way of, until it runs
//   quick-day.json    { day, at, checks, measured, ... } the last start, and what the checks of its day used: numbers only
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { randomBytes } from "node:crypto";

/** Off for everyone until what a check costs is known from a real account. */
export const QUICK_CHECK_ON = false;
export const QUICK_MS = 10 * 60_000;
/** How often the runner looks whether one is due. */
export const LOOK_MS = 60_000;
/** How often the runner looks, while a check is going, whether it has to give way. */
export const WATCH_MS = 1_000;
/** No check from 22:00 to 7:00 on this Mac's clock. */
export const QUIET_FROM = 22;
export const QUIET_TO = 7;
/** At most this many in a day, the stopped and failed ones too: 15 hours of 6. */
export const DAY_MAX = 90;
const LONGEST_MS = 60 * 60_000;
/** The guard lets another run take the marker over after this long without a call (MARKER_MAX_AGE_MS in hooks/cos-guard.mjs). */
const MARKER_MS = 30 * 60_000;
/** In the session's instructions. The chief-of-staff skill reads it ("A quick check"). */
export const QUICK_LINE = "BuildPartner.ai: this is a quick check.";

const fileOf = (name) => path.join(os.homedir(), ".buildpartner", "cos", name);
function readObject(name) {
  try {
    const v = JSON.parse(fs.readFileSync(fileOf(name), "utf8"));
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

/** The member's switch. Off unless the file holds on exactly true. */
export const isOn = () => QUICK_CHECK_ON && readObject("quick.json")?.on === true;

/**
 * Whether a check starts now: `hour` is this Mac's, `today` how many the day had. Each failure in a row doubles the wait, up to an hour. Checks
 * missed while the Mac slept are one check.
 */
export function nextCheck({ now, on, busy, lastAt, fails, hour, today }) {
  if (!on || busy || hour >= QUIET_FROM || hour < QUIET_TO || today >= DAY_MAX) return false;
  const wait = Math.min(QUICK_MS * 2 ** Math.min(fails, 10), LONGEST_MS);
  return now < lastAt || now - lastAt >= wait;
}

/** The notification a check ends with: its new items, also when it failed after saving them. Nothing new says nothing. */
export const endWord = (added) => (added > 0 ? "items" : null);

export function readLast() {
  const v = readObject("quick-last.json");
  const at = Date.parse(v?.at);
  return Number.isFinite(at) ? { at, fails: Number.isInteger(v.fails) && v.fails > 0 ? v.fails : 0 } : null;
}
export const writeLast = (last) => write("quick-last.json", last);
function remove(file) {
  try {
    fs.rmSync(file, { force: true });
  } catch {
    // the folder can't be used
  }
}
function write(name, value) {
  const file = fileOf(name), aside = `${file}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(aside, JSON.stringify(value), { mode: 0o600, flag: "wx" });
    fs.renameSync(aside, file);
  } catch {
    remove(aside);
  }
}

export const dayOf = (now) => {
  const d = new Date(now);
  return `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
};
const USED = ["measured", "turns", "tokens_in", "tokens_cached", "tokens_out", "usd"];
const amount = (v) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);

/** The day of `now` so far, from quick-day.json. On another day only the last start counts. */
export function readDay(now) {
  const v = readObject("quick-day.json"), day = dayOf(now), same = v?.day === day, at = Date.parse(v?.at);
  return { day, at: Number.isFinite(at) ? at : 0, checks: same ? amount(v.checks) : 0, ...Object.fromEntries(USED.map((k) => [k, same ? amount(v[k]) : 0])) };
}
export const writeDay = (d) => write("quick-day.json", { ...d, at: new Date(d.at).toISOString() });

/** Adds what Claude Code said at its end that a check used. The price is its own estimate, also on a plan. */
export function addUsed(d, result) {
  const u = result?.usage;
  if (!u || typeof u !== "object") return d;
  const more = { measured: 1, turns: result.num_turns, tokens_in: amount(u.input_tokens) + amount(u.cache_creation_input_tokens), tokens_cached: u.cache_read_input_tokens, tokens_out: u.output_tokens, usd: result.total_cost_usd };
  return { ...d, ...Object.fromEntries(USED.map((k) => [k, d[k] + amount(more[k])])) };
}

/**
 * The Chief of Staff run that holds the guard's marker now, or null: { session, turnedAway }. Only one run at a time may read, so a daily run that
 * starts beside a check is turned away and listed there as a guest. The marker is only read here.
 */
export function readingNow(now) {
  const file = path.join(os.homedir(), ".buildpartner", "cos-run.json");
  try {
    const st = fs.lstatSync(file);
    if (!st.isFile() || Math.abs(now - st.mtimeMs) > MARKER_MS) return null;
  } catch {
    return null;
  }
  const m = readObject("../cos-run.json");
  return { session: typeof m?.session_id === "string" ? m.session_id : null, turnedAway: Array.isArray(m?.guests) && m.guests.length > 0 };
}

/** No plan's limit resets later than this. */
export const LIMIT_MAX_MS = 32 * 24 * 60 * 60_000;
/** Whether Claude's usage limit holds a check back now. A time that is over, or that no plan has (the clock was set back), doesn't. */
export const limitHolds = (until, now) => until > now && until - now <= LIMIT_MAX_MS;
/** When Claude's usage limit resets, in ms, or 0. */
export function readLimit(now) {
  const at = Date.parse(readObject("quick-limit.json")?.resets_at);
  return limitHolds(at, now) ? at : 0;
}
export function writeLimit(at) {
  if (at) write("quick-limit.json", { resets_at: new Date(at).toISOString() });
  else remove(fileOf("quick-limit.json"));
}

/** Keeps, or with false forgets, that a check got in the way of today's daily run. */
export function writeOwed(now, owed) {
  if (owed) write("quick-owed.json", { day: dayOf(now) });
  else remove(fileOf("quick-owed.json"));
}
export const readOwed = (now) => readObject("quick-owed.json")?.day === dayOf(now);

const savedAny = (r) => Object.values(r.saved).some((n) => n > 0);
/** The runs without the checks that never said they ended. One that said what it read was done, one with a save ended, and any other goes. Its start is the only time known. */
export const endLeft = (runs) => runs.flatMap((r) => {
  if (r.quick !== true || r.status !== "running") return [r];
  return r.sources || savedAny(r) ? [{ ...r, status: r.sources ? "done" : "ended", finished_at: r.started_at }] : [];
});

const FOUND_KEPT = 10;
/**
 * The run history keeps 30 runs and one day can hold 90 checks. So of the checks that ended, it keeps the newest 10 that changed something, and for
 * each source the newest that read it in full, by the rule of localReports (lib/cos/run-sources.ts): the next check starts from there.
 */
export function keepRuns(runs) {
  const read = new Set();
  let found = 0;
  return [...runs].reverse().filter((r) => {
    if (r.quick !== true || r.status === "running") return true;
    const full = r.status === "done" && r.asked_at && r.saved.rejected === 0 ? Object.entries(r.sources ?? {}).filter(([k, v]) => v === "read" && !read.has(k)) : [];
    for (const [k] of full) read.add(k);
    const changed = r.saved.inserted + r.saved.updated > 0 && ++found <= FOUND_KEPT;
    return changed || full.length > 0;
  }).reverse();
}
