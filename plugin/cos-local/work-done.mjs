// Directive 2865: cos_card_done, the end of the work on the one card a press on Send to Claude started a session for. Plain ESM, no network of its
// own. Which card a session may close is never the session's to say: liveWork(caller) in work.mjs knows it from the tools server's own process.
//
// Local mode closes the card in one store.update (planWorkDone). Signed in, the website holds the list, so the window's server makes the same
// moves a click makes there, through `site`, which it hands in.

const ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEYS = ["id", "result", "says", "link", "follow_ups", "proc", "pid", "session", "taint", "run", "local"];
export const SAID = {
  unread: "That could not be read. Nothing was changed.",
  notYours: "This session can't close that card, so nothing was changed. Tell the member what you did, and don't do any of it again.",
  moved: "The member has moved this card since, so it was left as it is. Tell them here what you did.",
  over: "This card's work has already ended, so nothing was changed.",
  notSaved: "That didn't save, so the card is still In progress. Try again.",
  half: "The card is marked done but isn't closed yet. Try again with the same words.",
  unknown: "The Chief of Staff didn't answer, so it isn't known whether the card was closed. Try again with the same words.",
  noted: "Noted.",
  stopped: "Noted. The card stays In progress and says where you stopped.",
};
/** A card that is closed, or marked done on the way there. */
const ENDED = ["done_claimed", "closed_unverified", "verified"];
/** On a second try: the follow-ups that are on the list by now, and the titles of the others. */
function already(cards, report) {
  const same = (v) => String(v ?? "").replace(/\s+/g, " ").trim().toLowerCase();
  const found = report.follow_ups.map((f) => cards.find((c) => ![...ENDED, "dropped", "expired", "hidden"].includes(c.state) && same(c.title) === same(f.title)));
  return { there: found.flatMap((c, i) => (c ? [{ id: String(c.id), title: report.follow_ups[i].title }] : [])), missing: report.follow_ups.filter((_, i) => !found[i]).map((f) => f.title) };
}
const no = (text) => ({ ok: false, text });

/** The answer for a card that closed, with what became of the follow-ups. */
function closedText(added, leftOut, proven = false) {
  const lines = [proven ? "This card had already closed by itself, on proof that it was done, so your line isn't on it. Tell the member here what you did." : "Closed. The member sees your line on the card."];
  if (added.length) lines.push(`${added.length} new ${added.length === 1 ? "card is" : "cards are"} on the member's list.`);
  if (leftOut.length) lines.push(`${leftOut.length} of your follow_ups may not be on the list. Tell the member about ${leftOut.length === 1 ? "it" : "them"} here.`);
  return lines.join(" ");
}

/**
 * One call at a time for a card, so that two answers to one end never both add cards.
 * W: { liveWork, setWork, readReport, close(work, report) } where close answers { ok: true, added, leftOut, proven }, { moved: true }, { half: true }, { unknown: true }
 * or {}. close gets a third argument, whether the card is still this press's, asked right before the close goes out. work.closing: this session's close went out and its end isn't known, also after a restart, so a card found closed was closed by it.
 */
/**
 * POST /cos_card_done on the socket. place: { local, has(owner), readReport, close }, from the server that holds the socket. The same callers are
 * refused as for cos_card, and so is a card that is on another list than this server's.
 */
export async function reportCard(body, place) {
  const { mayChange } = await import("./may-change.mjs");
  if (!mayChange({ session: body?.session, taint: body?.taint, run: body?.run, local: place.local })) return no(SAID.notYours);
  const { liveWork, setWork, holds } = await import("./work.mjs");
  const mine = async (caller) => {
    const work = await liveWork(caller);
    return work && place.has(work.owner) ? work : null;
  };
  return cardDone({ liveWork: mine, setWork, readReport: place.readReport, close: (work, report) => place.close(work, report, () => holds(work)) }, body);
}

const ending = new Map();
export async function cardDone(W, body) {
  if (!body || Object.keys(body).some((k) => !KEYS.includes(k)) || typeof body.id !== "string" || !ID_RE.test(body.id) || (body.result !== "done" && body.result !== "stopped")) return no(SAID.unread);
  const id = body.id.toLowerCase();
  const before = ending.get(id) ?? Promise.resolve();
  const mine = before.catch(() => {}).then(() => end(W, body, id));
  ending.set(id, mine);
  try {
    return await mine;
  } finally {
    if (ending.get(id) === mine) ending.delete(id);
  }
}

async function end(W, body, id) {
  const work = await W.liveWork({ proc: body.proc, pid: body.pid, session: body.session, taint: body.taint, run: body.run });
  if (!work || work.id.toLowerCase() !== id) return no(SAID.notYours);
  if (work.state === "done") return no(SAID.over);
  if (work.over || work.shut) return no(SAID.moved);
  const stopped = body.result === "stopped";
  if (stopped && Array.isArray(body.follow_ups) && body.follow_ups.length) return no("follow_ups go with done only. Nothing was changed.");
  const report = W.readReport(body);
  if (typeof report === "string") return no(report);
  if (stopped) {
    await W.setWork(id, { state: "stopped", line: report.says, link: report.link }, work);
    // A close went out before this and its end isn't known, so nothing is said about where the card is.
    return { ok: true, text: work.closing ? SAID.noted : SAID.stopped };
  }
  await W.setWork(id, { closing: true }, work);
  const got = await W.close(work, report);
  if (!got.ok && !got.half && !got.unknown) await W.setWork(id, { closing: false }, work);
  if (got.moved) return no(SAID.moved);
  if (got.half) return no(SAID.half);
  if (got.unknown) return no(SAID.unknown);
  if (!got.ok) return no(SAID.notSaved);
  await W.setWork(id, { state: "done", line: report.says, link: report.link, follow_ups: got.added, closing: false }, work);
  return { ok: true, text: closedText(got.added, got.leftOut, got.proven) };
}

/** Local mode: the close and the new cards are one write. */
export const closeLocal = ({ update, planWorkDone, uuid }) => async (work, report, holds = () => true) => {
  let plan = null;
  try {
    const got = await update(["items", "rules", "team"], ({ items, rules, team }) => {
      if (!holds()) { plan = { status: 409 }; return { result: null }; }
      // The close and its cards were written, and only this session's record of it is behind.
      const card = work.closing ? items.find((r) => String(r.id).toLowerCase() === work.id.toLowerCase()) : null;
      if (card && ENDED.includes(card.state) && card.state_reason !== "auto_closed") {
        const { there, missing } = already(items, report);
        plan = { items, added: there, left_out: missing };
        return { result: null };
      }
      plan = planWorkDone({ items, rules, people: team, now: new Date(), uuid }, { id: work.id, report });
      if (plan.proven && !plan.added.length) return { result: null };
      return plan.items ? { result: null, items: plan.items, itemsEvent: plan.itemsEvent } : { result: null };
    });
    if (got.code || !plan) return {};
  } catch {
    return {};
  }
  return plan.items ? { ok: true, added: plan.added, leftOut: plan.left_out, proven: plan.proven === true } : { moved: plan.status === 409 || plan.status === 404 };
};

/**
 * Signed in. site: { list() → the member's cards from every tab, or null when they can't be read; post(body) → { status, body }, or null without an answer }.
 * The close comes first. A follow-up that doesn't save is said and never keeps the card open.
 * A card with `proof` was closed by the website itself, before this close or in the middle of it: it stays as it is and only gets its follow-ups.
 */
export const closeOnSite = ({ site, doneCalls, bringBack, tz }) => async (work, report, holds = () => true) => {
  const find = (cards) => cards?.find((c) => String(c.id).toLowerCase() === work.id.toLowerCase()) ?? null;
  const cards = await site.list();
  if (!cards) return work.closing ? { unknown: true } : {};
  const card = find(cards);
  // The member can have moved the card, or pressed again, while the list was read.
  if (!holds()) return { moved: true };
  if (!card) return { moved: true };
  const byProof = (c) => c?.state === "verified" && !!c.proof;
  let proven = byProof(card);
  const mine = proven || (work.closing === true && ENDED.includes(card.state));
  const calls = doneCalls(mine ? { ...card, state: "in_progress" } : card, cards, report);
  if (!calls.close) return { moved: true };
  // The website closes a card in two moves, so one that failed in between is marked done and still has to be closed.
  const finish = async () => {
    const r = await site.post({ ...calls.close, only_from: "done_claimed" });
    if (r?.status === 200) return null;
    if (r?.status === 409 && byProof(find(await site.list()))) { proven = true; return null; }
    return { half: true };
  };
  if (mine) {
    const left = card.state === "done_claimed" ? await finish() : null;
    if (left) return left;
  } else {
    const closed = await site.post(calls.close);
    if (!closed || closed.status >= 500) return { unknown: true };
    if (closed.status === 409) {
      // signal_changed: the first move was made. Anything else: the member moved it, or its proof just closed it.
      const now = find(await site.list());
      proven = byProof(now);
      if (!proven) {
        if (closed.body?.code !== "signal_changed") return { moved: true };
        if (now?.state !== "done_claimed") return { half: true };
        calls.close = doneCalls({ ...now, state: "in_progress" }, [], report).close;
        const left = await finish();
        if (left) return left;
      }
    } else if (closed.status === 404) return { moved: true };
    else if (closed.status !== 200) return {};
  }
  const added = work.closing === true && mine ? already(cards, report).there : [], leftOut = [];
  for (const create of calls.creates) {
    const made = await site.post(create);
    const id = made?.status === 200 ? made.body?.card?.id : null;
    if (typeof id !== "string") { leftOut.push(create.title); continue; }
    added.push({ id, title: create.title });
    if (!create.due_at) for (const step of bringBack(id, tz)) if ((await site.post(step))?.status !== 200) break;
  }
  return { ok: true, added, leftOut, proven };
};
