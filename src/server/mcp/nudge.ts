/**
 * Journaling nudges, delivered as a reply in the owner's own Claude chat (a scheduled wake-up of that chat calls these
 * tools; the journal itself sends nothing).
 *
 * RULES:
 *  - Only trades closed at or after the cut-off are ever nudged. The cut-off (settings key `nudge_since`) is stored by
 *    the first check and never moves, so the older un-journaled trades are left alone.
 *  - Nudge state lives in trade_nudges, apart from the journal: recording a nudge never touches what the owner typed.
 *  - Nothing here returns dollar amounts, P&L, balances or account names. The list has no prices either; the questions
 *    name that day's A Tier Setups in the owner's own prep wording (which can include a level), so he can pick one.
 */
import { and, asc, eq, isNull, notExists, sql } from "drizzle-orm";
import type { DB } from "../db/client";
import * as s from "../db/schema";
import { fmtDateTime } from "../../lib/format";
import { outcomeOf, rMultiple } from "../../lib/outcome";
import { missing, needsJournal, readTrade, timezone, ToolError } from "./journal";

export const NUDGE_SINCE_KEY = "nudge_since";
const t = s.trades;
const j = s.tradeJournal;
const n = s.tradeNudges;

export async function nudgeSince(db: DB): Promise<number | null> {
  const row = await db.query.settings.findFirst({ where: eq(s.settings.key, NUDGE_SINCE_KEY) });
  return typeof row?.value === "number" ? row.value : null;
}

/** The cut-off, stored on the first check (later calls keep the first value). */
async function startNudges(db: DB, now: number) {
  await db.insert(s.settings).values({ key: NUDGE_SINCE_KEY, value: now }).onConflictDoNothing();
  return (await nudgeSince(db))!;
}

/** Closed, live trades on live accounts that closed at or after the cut-off. */
const covered = (since: number) =>
  and(
    isNull(t.deletedAt),
    sql`coalesce(json_extract(${t.flags}, '$.superseded'), 0) = 0`,
    eq(t.status, "closed"),
    sql`${t.exitTime} >= ${since}`,
    sql`${t.accountId} in (select ${s.accounts.id} from ${s.accounts} where ${s.accounts.archived} = 0)`,
  );

/**
 * New trades to tell the owner about: closed since the cut-off, still needing journaling, never nudged. Oldest first.
 * Also how many were already notified (and still need journaling) or skipped.
 */
export async function tradesToNudge(db: DB, o: { limit: number; markNotified?: boolean }, now = Date.now()) {
  const since = await startNudges(db, now);
  const tz = await timezone(db);
  const neverNudged = notExists(db.select({ x: sql`1` }).from(n).where(eq(n.tradeId, t.id)));
  const rows = await db
    .select({ t, j })
    .from(t)
    .leftJoin(j, eq(j.tradeId, t.id))
    .where(and(covered(since), needsJournal, neverNudged))
    .orderBy(asc(t.exitTime), asc(t.id))
    .limit(o.limit + 1);
  const counts = await db
    .select({ state: n.state, c: sql<number>`count(*)` })
    .from(n)
    .innerJoin(t, eq(t.id, n.tradeId))
    .leftJoin(j, eq(j.tradeId, t.id))
    .where(and(covered(since), needsJournal))
    .groupBy(n.state);
  const count = (st: s.NudgeState) => Number(counts.find((c) => c.state === st)?.c ?? 0);
  const listed = rows.slice(0, o.limit);
  // the list is the claim: once returned, a trade is notified, so a check that fails after replying can't repeat it
  if (o.markNotified !== false && listed.length)
    await db
      .insert(n)
      .values(listed.map((r) => ({ tradeId: r.t.id, state: "notified" as const, notifiedAt: now, updatedAt: now })))
      .onConflictDoNothing();
  return {
    nudges_since: new Date(since).toISOString(),
    timezone: tz,
    more: rows.length > o.limit,
    waiting_notified: count("notified"),
    skipped: count("skipped"),
    marked_notified: o.markNotified !== false,
    trades: listed.map(({ t: tr, j: jr }) => {
      const r = rMultiple({ netPnl: tr.netPnl, avgEntry: tr.avgEntry, sizeUnits: tr.sizeUnits, stopLoss: jr?.stopLoss ?? null });
      return {
        trade_id: tr.id,
        pair: tr.displayPair,
        direction: tr.direction,
        closed: fmtDateTime(tr.exitTime, tz),
        result: outcomeOf(tr.netPnl, tr.notionalUsd) ?? null,
        result_r: r === null ? null : Math.round(r * 100) / 100,
        missing: missing(jr),
      };
    }),
  };
}

type Question = {
  key: string;
  field: string;
  question: string;
  answer: "one" | "any" | "yes_no" | "text";
  options?: string[];
  ask_if?: string;
};

/** The questions still unanswered for one trade, in the order to ask them, with the answers update_trade_journal takes. */
export async function nudgeQuestions(db: DB, tradeId: string) {
  const tr = await readTrade(db, tradeId, false);
  const jr = tr.journal;
  const qs: Question[] = [];
  if (!jr.trade_type)
    qs.push({ key: "trade_type", field: "trade_type", question: "What type of trade was it?", answer: "one", options: tr.options.trade_type });
  if (!jr.reacting_or_predicting)
    qs.push({
      key: "reacting_or_predicting",
      field: "reacting_or_predicting",
      question: "Were you reacting or predicting?",
      answer: "one",
      options: tr.options.reacting_or_predicting,
    });
  if (!jr.entry_trigger && tr.options.entry_trigger.length)
    qs.push({
      key: "entry_trigger",
      field: "entry_trigger",
      question: "What triggered the entry?",
      answer: "one",
      options: tr.options.entry_trigger,
    });
  if (!jr.trade_style && tr.options.trade_style.length)
    qs.push({ key: "trade_style", field: "trade_style", question: "Mean reversion or momentum?", answer: "one", options: tr.options.trade_style });
  if (!jr.fib_level && tr.options.fib_level.length)
    qs.push({
      key: "fib_level",
      field: "fib_level",
      question: "Was it at a fib level? (\"No fib level\" is one of the answers)",
      answer: "one",
      options: tr.options.fib_level,
    });
  if (jr.in_prep === null) {
    qs.push({ key: "in_prep", field: "in_prep", question: "Was it in the prep?", answer: "yes_no" });
    if (tr.prep?.a_tier_setups.length)
      qs.push({
        key: "prep_setup",
        field: "prep_setup",
        question: "Which of that day's A Tier Setups was it?",
        answer: "one",
        options: tr.prep.a_tier_setups,
        ask_if: "in_prep is yes",
      });
  }
  if (!jr.reviewed && jr.a_tier_criteria.length === 0)
    qs.push({
      key: "a_tier_criteria",
      field: "a_tier_criteria",
      question: "Which A Tier Criteria did it meet? (none is a valid answer)",
      answer: "any",
      options: tr.options.a_tier_criteria,
    });
  if (!jr.rationale && (jr.trade_type === "Generational" || !jr.trade_type))
    qs.push({
      key: "rationale",
      field: "rationale",
      question: "What's the thesis?",
      answer: "text",
      ask_if: jr.trade_type ? undefined : "trade_type is Generational",
    });
  const nudge = await db.query.tradeNudges.findFirst({ where: eq(n.tradeId, tradeId) });
  return {
    trade_id: tr.trade_id,
    pair: tr.pair,
    direction: tr.direction,
    opened: tr.opened,
    closed: tr.closed,
    result: tr.result,
    result_r: tr.result_r,
    reviewed: jr.reviewed,
    nudge: nudge?.state ?? null,
    questions: qs,
    then:
      "Save the answers with update_trade_journal (only what was answered; never guess). When they're all answered, " +
      "set mark_reviewed and call record_nudge with answered. If the owner says later or skip, call record_nudge with skipped.",
  };
}

/** Record that a trade was notified about, skipped or answered. Only for trades closed since the cut-off. */
export async function recordNudge(db: DB, tradeId: string, state: string, now = Date.now()) {
  if (!(s.NUDGE_STATES as readonly string[]).includes(state)) throw new ToolError("state must be notified, skipped or answered");
  const since = await nudgeSince(db);
  if (since === null) throw new ToolError("Nudges haven't started: call list_trades_to_nudge first");
  const [tr] = await db.select({ id: t.id }).from(t).where(and(eq(t.id, tradeId), covered(since)));
  if (!tr) throw new ToolError("No closed trade with that id since nudges started (older trades are never nudged)");
  const st = state as s.NudgeState;
  // forward only: notified → skipped → answered (a later "notified" or "skipped" never undoes an answer)
  const rank = (x: string) => s.NUDGE_STATES.indexOf(x as s.NudgeState);
  await db
    .insert(n)
    .values({ tradeId, state: st, notifiedAt: st === "notified" ? now : null, updatedAt: now })
    .onConflictDoUpdate({
      target: n.tradeId,
      set: { state: st, updatedAt: now },
      setWhere: sql`(case ${n.state} when 'notified' then 0 when 'skipped' then 1 else 2 end) < ${rank(st)}`,
    });
  const row = (await db.query.tradeNudges.findFirst({ where: eq(n.tradeId, tradeId) }))!;
  return { trade_id: tradeId, nudge: row.state };
}

/** For Settings → Claude: the cut-off and counts (no trade details). */
export async function nudgeStatus(db: DB) {
  const since = await nudgeSince(db);
  if (since === null) return null;
  const rows = await db
    .select({ state: n.state, c: sql<number>`count(*)` })
    .from(n)
    .innerJoin(t, eq(t.id, n.tradeId))
    .where(covered(since))
    .groupBy(n.state);
  const c = (st: s.NudgeState) => Number(rows.find((r) => r.state === st)?.c ?? 0);
  return { since, notified: c("notified"), skipped: c("skipped"), answered: c("answered") };
}
