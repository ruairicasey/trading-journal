/**
 * The Claude connector's journal reads and writes (src/server/mcp/tools.ts calls these).
 *
 * WRITE RULES:
 *  - Only the journal fields listed in TradePatch / PrepPatch can be written. Exchange-owned trade columns (prices,
 *    sizes, times, P&L) aren't in the schema at all, so no request can reach them.
 *  - Only the fields in the request are touched, and only when the value actually changes (diff-only, like the forms).
 *  - Every write is logged in mcp_writes with each changed field's value before and after, so it can be undone.
 * Values are given as the labels you see in the app (criteria, trade types, emotions, mistakes…) or their keys.
 */
import { and, asc, desc, eq, isNull, lt, or, sql } from "drizzle-orm";
import { z } from "zod";
import type { DB } from "../db/client";
import * as s from "../db/schema";
import { getConfig } from "../config";
import {
  A_TIER_CRITERIA,
  A_TIER_LABEL,
  autoTwoR,
  cleanKeys,
  ENTRY_APPROACH_LABEL,
  ENTRY_APPROACHES,
  ORDER_TYPE_LABEL,
  orderTypeFromCrossed,
  plannedRR,
  RULE_BREAK_LABEL,
  RULE_BREAKS,
  SETUP_TIER_LABEL,
  setupTier,
  thesisMissing,
  TRADE_STYLE_LABEL,
  TRADE_STYLES,
} from "../../lib/criteria";
import { GRADES } from "../../lib/enums";
import { fmtDateTime } from "../../lib/format";
import { journalFloor, SINCE_START } from "../../lib/journal-start";
import { outcomeOf, rMultiple } from "../../lib/outcome";
import { dayBoundsLocal, localDateKey } from "../../lib/periods";
import { bullets, emptyPrep, isDate, PREP_KEYS, PREP_SECTIONS, PREP_STATUS_LABEL, type PrepDraft } from "../../lib/prep";
import { criteriaSince, markCriteriaStarted } from "../db/queries/trades";
import { PrepInputSchema } from "../prep/prep";

export class ToolError extends Error {}

const RETENTION_MS = 90 * 24 * 60 * 60_000;

async function timezone(db: DB) {
  const row = await db.query.settings.findFirst({ where: eq(s.settings.key, "timezone") });
  return (row?.value as string | undefined) ?? getConfig().timezone;
}

const norm = (v: string) => v.trim().toLowerCase().replace(/\s+/g, " ");
/** a label or key → key, or throw listing the options */
function pick<K extends string>(labels: Record<K, string>, v: string, what: string): K {
  const n = norm(v);
  const hit = (Object.keys(labels) as K[]).find((k) => norm(k) === n || norm(labels[k]) === n);
  if (!hit) throw new ToolError(`Unknown ${what} "${v.slice(0, 60)}". Options: ${Object.values(labels).join("; ")}`);
  return hit;
}

/** the account's live vocab of one kind, archived items only when already used */
async function vocab(db: DB, kind: s.VocabKind) {
  return db
    .select({ id: s.vocabItems.id, label: s.vocabItems.label, archived: s.vocabItems.archived })
    .from(s.vocabItems)
    .where(eq(s.vocabItems.kind, kind))
    .orderBy(asc(s.vocabItems.sort), asc(s.vocabItems.label));
}
function vocabId(items: { id: string; label: string; archived: boolean }[], v: string, what: string) {
  const n = norm(v);
  const hit = items.find((i) => norm(i.label) === n && !i.archived) ?? items.find((i) => norm(i.label) === n);
  if (!hit)
    throw new ToolError(
      `Unknown ${what} "${v.slice(0, 60)}". Options: ${items.filter((i) => !i.archived).map((i) => i.label).join("; ")}`,
    );
  return hit.id;
}

// ─── reading ────────────────────────────────────────────────────────────────────────

const t = s.trades;
const j = s.tradeJournal;

/** Closed trades that need journaling (not reviewed, or missing the criteria), oldest first, since each account's start. */
export async function tradesToJournal(db: DB, o: { limit: number; includeAmounts: boolean }) {
  const tz = await timezone(db);
  const accounts = await db.select().from(s.accounts).where(eq(s.accounts.archived, false));
  // not reviewed, or reviewed without the answers that always have one (none of the A Tier Criteria met is a valid
  // answer, so an empty list alone doesn't keep a reviewed trade in the queue)
  const needs = sql`(${j.reviewedAt} is null or ${j.tradeStyle} is null or ${j.entryApproach} is null or ${j.inPrep} is null)`;
  const out: Record<string, unknown>[] = [];
  let remaining = 0;
  for (const a of accounts) {
    const floor = journalFloor(a.journalStart, SINCE_START);
    const where = and(
      eq(t.accountId, a.id),
      isNull(t.deletedAt),
      sql`coalesce(json_extract(${t.flags}, '$.superseded'), 0) = 0`,
      eq(t.status, "closed"),
      ...(floor === null ? [] : [sql`${t.entryTime} >= ${floor}`]),
      needs,
    );
    const [{ n }] = await db.select({ n: sql<number>`count(*)` }).from(t).leftJoin(j, eq(j.tradeId, t.id)).where(where);
    remaining += Number(n);
    const rows = await db
      .select({ t, j })
      .from(t)
      .leftJoin(j, eq(j.tradeId, t.id))
      .where(where)
      .orderBy(asc(t.exitTime), asc(t.id))
      .limit(o.limit);
    for (const r of rows) out.push({ ...summary(r.t, r.j, tz, o.includeAmounts), account: a.name, missing: missing(r.j) });
  }
  out.sort((x, y) => String(x.closed_utc).localeCompare(String(y.closed_utc)));
  return { timezone: tz, remaining, trades: out.slice(0, o.limit) };
}

function missing(jr: typeof j.$inferSelect | null) {
  return [
    ...(!jr?.reviewedAt ? ["review"] : []),
    ...(!jr?.reviewedAt && !jr?.aTierCriteria?.length ? ["A Tier Criteria"] : []),
    ...(!jr?.tradeStyle ? ["trade type"] : []),
    ...(!jr?.entryApproach ? ["reacting or predicting"] : []),
    ...(jr?.inPrep == null ? ["in the prep"] : []),
  ];
}

const round = (x: number | null | undefined, d = 6) => (x == null ? null : Number(x.toPrecision(d)));

function summary(tr: typeof t.$inferSelect, jr: typeof j.$inferSelect | null, tz: string, amounts: boolean) {
  const r = rMultiple({ netPnl: tr.netPnl, avgEntry: tr.avgEntry, sizeUnits: tr.sizeUnits, stopLoss: jr?.stopLoss ?? null });
  return {
    trade_id: tr.id,
    pair: tr.displayPair,
    direction: tr.direction,
    status: tr.status,
    opened: fmtDateTime(tr.entryTime, tz),
    closed: tr.status === "closed" ? fmtDateTime(tr.exitTime, tz) : null,
    closed_utc: tr.exitTime ? new Date(tr.exitTime).toISOString() : null,
    entry: round(tr.avgEntry),
    exit: round(tr.avgExit),
    stop: round(jr?.stopLoss ?? null),
    target: round(jr?.takeProfit ?? null),
    result_r: r === null ? null : Math.round(r * 100) / 100,
    result: tr.status === "closed" ? (outcomeOf(tr.netPnl, tr.notionalUsd) ?? null) : null,
    ...(amounts ? { net_pnl_usd: round(tr.netPnl, 8) } : {}),
  };
}

/** One trade: its summary, every journal field (as labels), the auto values, that day's prep and the options. */
export async function readTrade(db: DB, tradeId: string, includeAmounts: boolean) {
  const tz = await timezone(db);
  const tr = await db.query.trades.findFirst({ where: and(eq(t.id, tradeId), isNull(t.deletedAt)) });
  if (!tr) throw new ToolError("Trade not found");
  const jr = (await db.query.tradeJournal.findFirst({ where: eq(j.tradeId, tradeId) })) ?? null;
  const [emotions, exits, mistakes, links, firstFill, since] = await Promise.all([
    vocab(db, "emotion"),
    vocab(db, "exit_reason"),
    vocab(db, "mistake"),
    db.select().from(s.tradeVocab).where(and(eq(s.tradeVocab.tradeId, tradeId), eq(s.tradeVocab.kind, "mistake"))),
    db
      .select({ crossed: s.fills.crossed })
      .from(s.tradeFills)
      .innerJoin(s.fills, and(eq(s.fills.walletId, s.tradeFills.walletId), eq(s.fills.tid, s.tradeFills.tid)))
      .where(and(eq(s.tradeFills.tradeId, tradeId), eq(s.tradeFills.role, "entry")))
      .orderBy(asc(s.tradeFills.time), asc(s.tradeFills.tid))
      .limit(1),
    criteriaSince(db, tr.accountId),
  ]);
  const label = (items: { id: string; label: string }[], id: string | null | undefined) =>
    id ? (items.find((i) => i.id === id)?.label ?? null) : null;
  const crit = cleanKeys(A_TIER_CRITERIA, jr?.aTierCriteria);
  const rr = plannedRR(tr.direction, tr.avgEntry, jr?.stopLoss ?? null, jr?.takeProfit ?? null);
  const detectedOrder = orderTypeFromCrossed(firstFill[0]?.crossed);
  const day = tr.entryTime ? localDateKey(tr.entryTime, tz) : null;
  const prep = day ? await db.query.prepEntries.findFirst({ where: eq(s.prepEntries.date, day) }) : null;
  return {
    ...summary(tr, jr, tz, includeAmounts),
    journal: {
      a_tier_criteria: crit.map((k) => A_TIER_LABEL[k]),
      setup_tier: SETUP_TIER_LABEL[setupTier(crit.length, tr.entryTime, since)],
      trade_type: jr?.tradeStyle ? TRADE_STYLE_LABEL[jr.tradeStyle] : null,
      reacting_or_predicting: jr?.entryApproach ? ENTRY_APPROACH_LABEL[jr.entryApproach] : null,
      in_prep: jr?.inPrep ?? null,
      prep_setup: jr?.inPrep ? (jr.prepSetup ?? null) : null,
      rules_broken: cleanKeys(RULE_BREAKS, jr?.rulesBroken).map((k) => RULE_BREAK_LABEL[k]),
      sizing_followed: jr?.sizingOk ?? null,
      max_r_reached: jr?.maxRReached ?? null,
      grade: jr?.grade ?? null,
      emotion_before: label(emotions, jr?.emotionBeforeId),
      emotion_after: label(emotions, jr?.emotionAfterId),
      exit_reason: label(exits, jr?.exitReasonId),
      mistakes: links.map((l) => label(mistakes, l.itemId)).filter(Boolean),
      rationale: jr?.rationale ?? null,
      notes: jr?.postNotes ?? null,
      reviewed: !!jr?.reviewedAt,
    },
    auto: {
      order_type: (jr?.orderType ?? detectedOrder) ? ORDER_TYPE_LABEL[(jr?.orderType ?? detectedOrder)!] : null,
      two_r_minimum: jr?.twoROk ?? autoTwoR(rr),
      stop_loss_set: jr?.stopSet ?? jr?.stopLoss != null,
      generational_thesis_missing: thesisMissing(jr?.tradeStyle, jr?.rationale),
    },
    prep: day
      ? {
          date: day,
          exists: !!prep,
          status: prep ? PREP_STATUS_LABEL[prep.status] : null,
          a_tier_setups: bullets(prep?.aTierSetups),
        }
      : null,
    options: {
      a_tier_criteria: A_TIER_CRITERIA.map((k) => A_TIER_LABEL[k]),
      trade_type: TRADE_STYLES.map((k) => TRADE_STYLE_LABEL[k]),
      reacting_or_predicting: ENTRY_APPROACHES.map((k) => ENTRY_APPROACH_LABEL[k]),
      rules_broken: RULE_BREAKS.map((k) => RULE_BREAK_LABEL[k]),
      grade: [...GRADES],
      emotions: emotions.filter((e) => !e.archived).map((e) => e.label),
      exit_reasons: exits.filter((e) => !e.archived).map((e) => e.label),
      mistakes: mistakes.filter((e) => !e.archived).map((e) => e.label),
    },
  };
}

// ─── writing a trade's journal ──────────────────────────────────────────────────────

const text = z.string().max(20_000).nullable();
export const TradePatch = z
  .object({
    a_tier_criteria: z.array(z.string().max(100)).max(6),
    trade_type: z.string().max(50).nullable(),
    reacting_or_predicting: z.string().max(50).nullable(),
    in_prep: z.boolean().nullable(),
    prep_setup: z.string().trim().max(500).nullable(),
    rules_broken: z.array(z.string().max(100)).max(5),
    sizing_followed: z.boolean().nullable(),
    max_r_reached: z.number().finite().min(0).max(50).nullable(),
    grade: z.enum(GRADES).nullable(),
    emotion_before: z.string().max(100).nullable(),
    emotion_after: z.string().max(100).nullable(),
    exit_reason: z.string().max(100).nullable(),
    mistakes: z.array(z.string().max(100)).max(30),
    rationale: text,
    notes: text,
  })
  .partial()
  .strict();
export type TradePatchInput = z.infer<typeof TradePatch>;

/** stored journal columns the connector can write (mistakes live in trade_vocab) */
type Col =
  | "aTierCriteria"
  | "tradeStyle"
  | "entryApproach"
  | "inPrep"
  | "prepSetup"
  | "rulesBroken"
  | "sizingOk"
  | "maxRReached"
  | "grade"
  | "emotionBeforeId"
  | "emotionAfterId"
  | "exitReasonId"
  | "rationale"
  | "postNotes"
  | "reviewedAt";
type Values = Partial<Record<Col | "mistakes", unknown>>;

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

/** Resolve a patch into stored values (labels → keys / vocab ids). Throws on an unknown option. */
async function resolve(db: DB, p: TradePatchInput): Promise<Values> {
  const v: Values = {};
  if (p.a_tier_criteria) v.aTierCriteria = cleanKeys(A_TIER_CRITERIA, p.a_tier_criteria.map((x) => pick(A_TIER_LABEL, x, "A Tier criterion")));
  if (p.trade_type !== undefined) v.tradeStyle = p.trade_type === null ? null : pick(TRADE_STYLE_LABEL, p.trade_type, "trade type");
  if (p.reacting_or_predicting !== undefined)
    v.entryApproach = p.reacting_or_predicting === null ? null : pick(ENTRY_APPROACH_LABEL, p.reacting_or_predicting, "reacting or predicting");
  // in_prep and prep_setup change only when given: "in the prep" alone keeps the setup line stored; "not in prep" clears
  // it (a line only goes with yes); a setup line means it was in the prep; clearing the line leaves the yes/no as it is
  if (p.in_prep !== undefined) {
    v.inPrep = p.in_prep;
    if (p.in_prep !== true) v.prepSetup = null;
    else if (p.prep_setup !== undefined) v.prepSetup = p.prep_setup || null;
  } else if (p.prep_setup !== undefined) {
    if (p.prep_setup) {
      v.inPrep = true;
      v.prepSetup = p.prep_setup;
    } else v.prepSetup = null;
  }
  if (p.rules_broken) v.rulesBroken = cleanKeys(RULE_BREAKS, p.rules_broken.map((x) => pick(RULE_BREAK_LABEL, x, "rule")));
  if (p.sizing_followed !== undefined) v.sizingOk = p.sizing_followed;
  if (p.max_r_reached !== undefined) v.maxRReached = p.max_r_reached;
  if (p.grade !== undefined) v.grade = p.grade;
  if (p.emotion_before !== undefined || p.emotion_after !== undefined) {
    const emotions = await vocab(db, "emotion");
    if (p.emotion_before !== undefined) v.emotionBeforeId = p.emotion_before === null ? null : vocabId(emotions, p.emotion_before, "emotion");
    if (p.emotion_after !== undefined) v.emotionAfterId = p.emotion_after === null ? null : vocabId(emotions, p.emotion_after, "emotion");
  }
  if (p.exit_reason !== undefined)
    v.exitReasonId = p.exit_reason === null ? null : vocabId(await vocab(db, "exit_reason"), p.exit_reason, "exit reason");
  if (p.mistakes) {
    const items = await vocab(db, "mistake");
    v.mistakes = [...new Set(p.mistakes.map((x) => vocabId(items, x, "mistake")))].sort();
  }
  if (p.rationale !== undefined) v.rationale = p.rationale?.trim() ? p.rationale : null;
  if (p.notes !== undefined) v.postNotes = p.notes?.trim() ? p.notes : null;
  return v;
}

async function currentValues(db: DB, tradeId: string, keys: (Col | "mistakes")[]) {
  const jr = await db.query.tradeJournal.findFirst({ where: eq(j.tradeId, tradeId) });
  const cur: Values = {};
  for (const k of keys) {
    if (k === "mistakes")
      cur.mistakes = (
        await db.select({ id: s.tradeVocab.itemId }).from(s.tradeVocab).where(and(eq(s.tradeVocab.tradeId, tradeId), eq(s.tradeVocab.kind, "mistake")))
      )
        .map((r) => r.id)
        .sort();
    else if (k === "aTierCriteria") cur[k] = cleanKeys(A_TIER_CRITERIA, jr?.aTierCriteria);
    else if (k === "rulesBroken") cur[k] = cleanKeys(RULE_BREAKS, jr?.rulesBroken);
    else cur[k] = jr?.[k] ?? null;
  }
  return { exists: !!jr, cur };
}

/** Write values (already resolved) diff-only, in one transaction. Returns what changed. */
async function writeTrade(db: DB, tradeId: string, accountId: string, next: Values, now: number) {
  const { exists, cur } = await currentValues(db, tradeId, Object.keys(next) as (Col | "mistakes")[]);
  const changed = (Object.keys(next) as (Col | "mistakes")[]).filter((k) => !same(cur[k], next[k]));
  if (!changed.length) return { changed, before: {}, after: {}, created: false };
  const before = Object.fromEntries(changed.map((k) => [k, cur[k] ?? null]));
  const after = Object.fromEntries(changed.map((k) => [k, next[k] ?? null]));
  const cols = Object.fromEntries(changed.filter((k) => k !== "mistakes").map((k) => [k, next[k] ?? null])) as Partial<typeof j.$inferInsert>;
  await db.transaction(async (tx) => {
    if (Object.keys(cols).length || !exists) {
      const set = { ...cols, updatedAt: now };
      await tx.insert(j).values({ tradeId, ...set }).onConflictDoUpdate({ target: j.tradeId, set });
    }
    if (changed.includes("mistakes")) {
      await tx.delete(s.tradeVocab).where(and(eq(s.tradeVocab.tradeId, tradeId), eq(s.tradeVocab.kind, "mistake")));
      const ids = (next.mistakes as string[]) ?? [];
      if (ids.length) await tx.insert(s.tradeVocab).values(ids.map((itemId) => ({ tradeId, itemId, kind: "mistake" as const })));
    }
    if (Array.isArray(cols.aTierCriteria) && cols.aTierCriteria.length) await markCriteriaStarted(tx, accountId, now);
  });
  return { changed, before, after, created: !exists };
}

async function logWrite(
  db: DB,
  w: { clientId: string | null; tool: string; kind: "trade" | "prep"; target: string; before: object; after: object; created: boolean },
  now: number,
) {
  const [row] = await db
    .insert(s.mcpWrites)
    .values({ ...w, before: w.before as Record<string, unknown>, after: w.after as Record<string, unknown>, at: now })
    .returning({ id: s.mcpWrites.id });
  await db.delete(s.mcpWrites).where(lt(s.mcpWrites.at, now - RETENTION_MS));
  return row.id;
}

export async function updateTrade(
  db: DB,
  clientId: string | null,
  tradeId: string,
  rawPatch: unknown,
  markReviewed: boolean,
  now = Date.now(),
) {
  const p = TradePatch.safeParse(rawPatch ?? {});
  if (!p.success) {
    const i = p.error.issues[0];
    throw new ToolError(`Invalid ${i.path.join(".") || "fields"}: ${i.message}`);
  }
  const tr = await db.query.trades.findFirst({ where: and(eq(t.id, tradeId), isNull(t.deletedAt)) });
  if (!tr) throw new ToolError("Trade not found");
  const next = await resolve(db, p.data);
  if (markReviewed) {
    const jr = await db.query.tradeJournal.findFirst({ where: eq(j.tradeId, tradeId) });
    if (!jr?.reviewedAt) next.reviewedAt = now;
  }
  if (!Object.keys(next).length) throw new ToolError("Nothing to write: give at least one field, or mark_reviewed");
  const w = await writeTrade(db, tradeId, tr.accountId, next, now);
  if (!w.changed.length) return { trade_id: tradeId, changed: [], write_id: null, note: "Nothing changed: those values were already set" };
  const writeId = await logWrite(db, { clientId, tool: "update_trade_journal", kind: "trade", target: tradeId, before: w.before, after: w.after, created: w.created }, now);
  return { trade_id: tradeId, changed: w.changed.map(fieldName), write_id: writeId };
}

const FIELD_NAME: Record<string, string> = {
  aTierCriteria: "a_tier_criteria",
  tradeStyle: "trade_type",
  entryApproach: "reacting_or_predicting",
  inPrep: "in_prep",
  prepSetup: "prep_setup",
  rulesBroken: "rules_broken",
  sizingOk: "sizing_followed",
  maxRReached: "max_r_reached",
  grade: "grade",
  emotionBeforeId: "emotion_before",
  emotionAfterId: "emotion_after",
  exitReasonId: "exit_reason",
  mistakes: "mistakes",
  rationale: "rationale",
  postNotes: "notes",
  reviewedAt: "reviewed",
};
const fieldName = (k: string) => FIELD_NAME[k] ?? k;

// ─── prep ───────────────────────────────────────────────────────────────────────────

const SECTION_KEY: Record<string, (typeof PREP_KEYS)[number]> = {
  htf_vwap: "htfVwap",
  mtf_vwap: "mtfVwap",
  htf_range_levels: "htfRange",
  flow: "flow",
  a_tier_setups: "aTierSetups",
  alts_tradfi_spaghetti: "alts",
  on_chain: "onChain",
};
const sectionName = (k: string) => Object.entries(SECTION_KEY).find(([, v]) => v === k)?.[0] ?? k;

export async function readPrep(db: DB, rawDate: string | undefined) {
  const tz = await timezone(db);
  const date = rawDate ?? localDateKey(Date.now(), tz);
  if (!isDate(date)) throw new ToolError("Date must be YYYY-MM-DD");
  const row = await db.query.prepEntries.findFirst({ where: eq(s.prepEntries.date, date) });
  const prev = await db
    .select({ date: s.prepEntries.date })
    .from(s.prepEntries)
    .where(lt(s.prepEntries.date, date))
    .orderBy(desc(s.prepEntries.date))
    .limit(1);
  const d: PrepDraft = row ? { ...row } : emptyPrep();
  const bounds = dayBoundsLocal(date, tz);
  const dayTrades = bounds
    ? await db
        .select({ id: t.id, pair: t.displayPair, direction: t.direction, inPrep: j.inPrep, prepSetup: j.prepSetup })
        .from(t)
        .leftJoin(j, eq(j.tradeId, t.id))
        .where(and(isNull(t.deletedAt), sql`${t.entryTime} >= ${bounds.start}`, sql`${t.entryTime} < ${bounds.end}`))
    : [];
  return {
    date,
    timezone: tz,
    exists: !!row,
    status: PREP_STATUS_LABEL[d.status],
    sections: Object.fromEntries(PREP_SECTIONS.map((x) => [sectionName(x.key), { label: x.label, bullets: bullets(d[x.key]) }])),
    alerts_and_journal_done: d.alertsDone,
    previous_entry_date: prev[0]?.date ?? null,
    trades_opened_that_day: dayTrades.map((x) => ({
      trade_id: x.id,
      pair: x.pair,
      direction: x.direction,
      in_prep: x.inPrep ?? null,
      prep_setup: x.inPrep ? x.prepSetup : null,
    })),
  };
}

export const PrepPatch = z
  .object({
    date: z.string().optional(),
    status: z.string().max(30).optional(),
    alerts_and_journal_done: z.boolean().optional(),
    /** section → bullets (one string each). mode "append" adds them to what's there; "replace" sets the section. */
    sections: z.record(z.string(), z.array(z.string().max(1000)).max(50)).optional(),
    mode: z.enum(["append", "replace"]).default("append"),
    copy_previous: z.boolean().optional(),
  })
  .strict();

export async function updatePrep(db: DB, clientId: string | null, raw: unknown, now = Date.now()) {
  const p = PrepPatch.safeParse(raw ?? {});
  if (!p.success) {
    const i = p.error.issues[0];
    throw new ToolError(`Invalid ${i.path.join(".") || "fields"}: ${i.message}`);
  }
  const tz = await timezone(db);
  const date = p.data.date ?? localDateKey(now, tz);
  if (!isDate(date)) throw new ToolError("Date must be YYYY-MM-DD");
  const row = await db.query.prepEntries.findFirst({ where: eq(s.prepEntries.date, date) });
  const cur: PrepDraft = row
    ? { status: row.status, alertsDone: row.alertsDone, ...(Object.fromEntries(PREP_KEYS.map((k) => [k, row[k]])) as Record<(typeof PREP_KEYS)[number], string>) }
    : emptyPrep();
  const next: PrepDraft = { ...cur };
  if (p.data.copy_previous) {
    if (PREP_KEYS.some((k) => cur[k].trim()) && p.data.mode !== "replace")
      throw new ToolError("That day's prep already has content: say mode replace to overwrite it with the previous entry");
    const [prev] = await db.select().from(s.prepEntries).where(lt(s.prepEntries.date, date)).orderBy(desc(s.prepEntries.date)).limit(1);
    if (!prev) throw new ToolError("No earlier prep entry to copy");
    for (const k of PREP_KEYS) next[k] = prev[k];
    if (next.status === "not_started") next.status = "in_progress";
  }
  for (const [name, lines] of Object.entries(p.data.sections ?? {})) {
    const key = SECTION_KEY[name] ?? PREP_SECTIONS.find((x) => norm(x.label) === norm(name))?.key;
    if (!key) throw new ToolError(`Unknown section "${name.slice(0, 60)}". Sections: ${Object.keys(SECTION_KEY).join(", ")}`);
    const add = lines.map((l) => l.trim()).filter(Boolean).join("\n");
    next[key] = p.data.mode === "replace" ? add : [next[key].trim(), add].filter(Boolean).join("\n");
  }
  if (p.data.alerts_and_journal_done !== undefined) next.alertsDone = p.data.alerts_and_journal_done;
  if (p.data.status !== undefined) next.status = pick(PREP_STATUS_LABEL, p.data.status.replace(/ /g, "_"), "status") as PrepDraft["status"];
  else if (next.status === "not_started" && PREP_KEYS.some((k) => next[k].trim())) next.status = "in_progress";
  const valid = PrepInputSchema.safeParse(next);
  if (!valid.success) throw new ToolError("A section is too long");
  const keys = (["status", "alertsDone", ...PREP_KEYS] as const).filter((k) => !same(cur[k], next[k]));
  if (!keys.length) return { date, changed: [], write_id: null, note: "Nothing changed" };
  const set = Object.fromEntries(keys.map((k) => [k, next[k]]));
  await db
    .insert(s.prepEntries)
    .values({ date, ...valid.data, createdAt: now, updatedAt: now })
    .onConflictDoUpdate({ target: s.prepEntries.date, set: { ...set, updatedAt: now } });
  const writeId = await logWrite(
    db,
    {
      clientId,
      tool: "update_prep",
      kind: "prep",
      target: date,
      before: Object.fromEntries(keys.map((k) => [k, cur[k]])),
      after: set,
      created: !row,
    },
    now,
  );
  return { date, changed: keys.map((k) => (k === "alertsDone" ? "alerts_and_journal_done" : sectionName(k))), write_id: writeId };
}

// ─── undo ───────────────────────────────────────────────────────────────────────────

/** Undo one logged write (the latest not undone, or a given one). A field changed again since is left alone. */
export async function undoWrite(db: DB, clientId: string | null, writeId: string | undefined, now = Date.now()) {
  const w = writeId
    ? await db.query.mcpWrites.findFirst({ where: eq(s.mcpWrites.id, writeId) })
    : (
        await db
          .select()
          .from(s.mcpWrites)
          .where(and(isNull(s.mcpWrites.undoneAt), clientId ? or(eq(s.mcpWrites.clientId, clientId), isNull(s.mcpWrites.clientId)) : sql`1`))
          .orderBy(desc(s.mcpWrites.at))
          .limit(1)
    )[0];
  if (!w) throw new ToolError(writeId ? "Write not found" : "Nothing to undo");
  if (w.undoneAt) throw new ToolError("That write was already undone");
  const restored: string[] = [];
  const skipped: string[] = [];
  if (w.kind === "trade") {
    const tr = await db.query.trades.findFirst({ where: eq(t.id, w.target) });
    if (!tr) throw new ToolError("Trade not found");
    const keys = Object.keys(w.after) as (Col | "mistakes")[];
    const { cur } = await currentValues(db, w.target, keys);
    const back: Values = {};
    for (const k of keys) {
      if (same(cur[k], w.after[k])) {
        back[k] = w.before[k];
        restored.push(fieldName(k));
      } else skipped.push(fieldName(k));
    }
    if (Object.keys(back).length) await writeTrade(db, w.target, tr.accountId, back, now);
  } else {
    const row = await db.query.prepEntries.findFirst({ where: eq(s.prepEntries.date, w.target) });
    const set: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(w.after)) {
      if (row && same((row as Record<string, unknown>)[k], v)) {
        set[k] = w.before[k];
        restored.push(k === "alertsDone" ? "alerts_and_journal_done" : sectionName(k));
      } else skipped.push(k === "alertsDone" ? "alerts_and_journal_done" : sectionName(k));
    }
    if (Object.keys(set).length) await db.update(s.prepEntries).set({ ...set, updatedAt: now }).where(eq(s.prepEntries.date, w.target));
  }
  await db.update(s.mcpWrites).set({ undoneAt: now }).where(eq(s.mcpWrites.id, w.id));
  return {
    undone_write_id: w.id,
    tool: w.tool,
    target: w.target,
    restored,
    left_alone: skipped,
    ...(skipped.length ? { note: "Fields changed again since that write were left as they are" } : {}),
  };
}

/** For the settings page: the latest writes. */
export async function recentWrites(db: DB, limit = 50) {
  return db.select().from(s.mcpWrites).orderBy(desc(s.mcpWrites.at)).limit(limit);
}
