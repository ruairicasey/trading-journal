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
import { and, asc, desc, eq, isNull, lt, ne, or, sql } from "drizzle-orm";
import { z } from "zod";
import type { DB } from "../db/client";
import * as s from "../db/schema";
import { getConfig } from "../config";
import {
  A_TIER_CRITERIA,
  A_TIER_LABEL,
  ACTIVE_CRITERIA,
  isRetiredCriterion,
  type ATierCriterion,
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
import { nanoid } from "nanoid";
import {
  bullets,
  copyFrom,
  emptyPrep,
  hasContent,
  isBlankSetup,
  isDate,
  MAX_LEVEL_CHARS,
  MAX_SETUPS,
  PREP_KEYS,
  PREP_SECTIONS,
  PREP_STATUS_LABEL,
  setupOptions,
  type PrepDraft,
  type SetupOption,
  type SetupRow,
} from "../../lib/prep";
import { criteriaSince, markCriteriaStarted } from "../db/queries/trades";
import {
  doneAtFor,
  getPrep,
  getSetups,
  openTradesForPrep,
  orderSetups,
  PrepInputSchema,
  previousPrep,
  setupLinks,
  writeSetups,
} from "../prep/prep";

export class ToolError extends Error {}

export const RETENTION_MS = 90 * 24 * 60 * 60_000;

export async function timezone(db: DB) {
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

/** Not reviewed, or reviewed without the answers that always have one (shared with the nudge check). */
export const needsJournal = sql`(${j.reviewedAt} is null or ${j.tradeStyle} is null or ${j.entryApproach} is null or ${j.inPrep} is null)`;

/** Closed trades that need journaling (not reviewed, or missing the criteria), oldest first, since each account's start. */
export async function tradesToJournal(db: DB, o: { limit: number; includeAmounts: boolean }) {
  const tz = await timezone(db);
  const accounts = await db.select().from(s.accounts).where(eq(s.accounts.archived, false));
  // not reviewed, or reviewed without the answers that always have one (none of the A Tier Criteria met is a valid
  // answer, so an empty list alone doesn't keep a reviewed trade in the queue)
  const needs = needsJournal;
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

export function missing(jr: typeof j.$inferSelect | null) {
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
  const [traders, triggers, styles, fibs, emotions, exits, mistakes, links, firstFill, since] = await Promise.all([
    vocab(db, "trader"),
    vocab(db, "entry_trigger"),
    vocab(db, "setup_style"),
    vocab(db, "fib_level"),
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
  const setups = day ? setupOptions(await getSetups(db, day), prep?.aTierSetups) : [];
  return {
    ...summary(tr, jr, tz, includeAmounts),
    journal: {
      a_tier_criteria: crit.map((k) => A_TIER_LABEL[k]),
      // Trader Confluence's traders ([] with the criterion ticked = not recorded)
      traders: (jr?.traderIds ?? []).map((id) => label(traders, id)).filter(Boolean),
      // what set off the entry; not a criterion (doesn't change the setup tier)
      entry_trigger: label(triggers, jr?.entryTriggerId),
      // mean reversion or momentum; not a criterion
      trade_style: label(styles, jr?.setupStyleId),
      // the Fibonacci level traded, if any; not a criterion
      fib_level: label(fibs, jr?.fibLevelId),
      setup_tier: SETUP_TIER_LABEL[setupTier(crit.length, tr.entryTime, since)],
      trade_type: jr?.tradeStyle ? TRADE_STYLE_LABEL[jr.tradeStyle] : null,
      reacting_or_predicting: jr?.entryApproach ? ENTRY_APPROACH_LABEL[jr.entryApproach] : null,
      in_prep: jr?.inPrep ?? null,
      // a picked row shows its current wording
      prep_setup: jr?.inPrep ? (setups.find((x) => x.id && x.id === jr.prepSetupId)?.label ?? jr.prepSetup ?? null) : null,
      add_rest_at: jr?.addRestAt ?? null,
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
          a_tier_setups: setups.map((x) => x.label),
        }
      : null,
    options: {
      a_tier_criteria: ACTIVE_CRITERIA.map((k) => A_TIER_LABEL[k]),
      traders: traders.filter((e) => !e.archived).map((e) => e.label),
      entry_trigger: triggers.filter((e) => !e.archived).map((e) => e.label),
      trade_style: styles.filter((e) => !e.archived).map((e) => e.label),
      fib_level: fibs.filter((e) => !e.archived).map((e) => e.label),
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
    a_tier_criteria: z.array(z.string().max(100)).max(A_TIER_CRITERIA.length),
    traders: z.array(z.string().max(100)).max(50),
    entry_trigger: z.string().max(100).nullable(),
    trade_style: z.string().max(100).nullable(),
    fib_level: z.string().max(100).nullable(),
    trade_type: z.string().max(50).nullable(),
    reacting_or_predicting: z.string().max(50).nullable(),
    in_prep: z.boolean().nullable(),
    prep_setup: z.string().trim().max(500).nullable(),
    add_rest_at: z.string().trim().max(120).nullable(),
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
  | "traderIds"
  | "entryTriggerId"
  | "setupStyleId"
  | "fibLevelId"
  | "tradeStyle"
  | "entryApproach"
  | "inPrep"
  | "prepSetup"
  | "prepSetupId"
  | "addRestAt"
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
async function resolve(db: DB, p: TradePatchInput, daySetups: SetupOption[]): Promise<Values> {
  const v: Values = {};
  // the wording given → that day's setup row when it names one (so rewording the row keeps the link), else just the text
  const setup = (label: string | null | undefined) => {
    const hit = label ? daySetups.find((x) => norm(x.label) === norm(label)) : undefined;
    return { prepSetup: hit?.label ?? (label || null), prepSetupId: hit?.id ?? null };
  };
  if (p.a_tier_criteria)
    v.aTierCriteria = cleanKeys(
      A_TIER_CRITERIA,
      p.a_tier_criteria.map((x) => {
        const n = norm(x);
        const hit = A_TIER_CRITERIA.find((k) => norm(k) === n || norm(A_TIER_LABEL[k]) === n);
        // the options offered are today's; a retired one is only accepted on a trade that already has it
        if (!hit) throw new ToolError(`Unknown A Tier criterion "${x.slice(0, 60)}". Options: ${ACTIVE_CRITERIA.map((k) => A_TIER_LABEL[k]).join("; ")}`);
        return hit;
      }),
    );
  if (p.traders) {
    const items = await vocab(db, "trader");
    const ids = new Set(p.traders.map((x) => vocabId(items, x, "trader")));
    v.traderIds = items.filter((i) => ids.has(i.id)).map((i) => i.id); // in the list's order
  }
  if (p.entry_trigger !== undefined)
    v.entryTriggerId = p.entry_trigger === null ? null : vocabId(await vocab(db, "entry_trigger"), p.entry_trigger, "entry trigger");
  if (p.trade_style !== undefined)
    v.setupStyleId = p.trade_style === null ? null : vocabId(await vocab(db, "setup_style"), p.trade_style, "trade style");
  if (p.fib_level !== undefined)
    v.fibLevelId = p.fib_level === null ? null : vocabId(await vocab(db, "fib_level"), p.fib_level, "fib level");
  if (p.trade_type !== undefined) v.tradeStyle = p.trade_type === null ? null : pick(TRADE_STYLE_LABEL, p.trade_type, "trade type");
  if (p.reacting_or_predicting !== undefined)
    v.entryApproach = p.reacting_or_predicting === null ? null : pick(ENTRY_APPROACH_LABEL, p.reacting_or_predicting, "reacting or predicting");
  // in_prep and prep_setup change only when given: "in the prep" alone keeps the setup line stored; "not in prep" clears
  // it (a line only goes with yes); a setup line means it was in the prep; clearing the line leaves the yes/no as it is
  if (p.in_prep !== undefined) {
    v.inPrep = p.in_prep;
    if (p.in_prep !== true) Object.assign(v, setup(null));
    else if (p.prep_setup !== undefined) Object.assign(v, setup(p.prep_setup));
  } else if (p.prep_setup !== undefined) {
    if (p.prep_setup) v.inPrep = true;
    Object.assign(v, setup(p.prep_setup));
  }
  if (p.add_rest_at !== undefined) v.addRestAt = p.add_rest_at || null;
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
    else if (k === "traderIds") cur[k] = jr?.traderIds ?? [];
    else if (k === "rulesBroken") cur[k] = cleanKeys(RULE_BREAKS, jr?.rulesBroken);
    else cur[k] = jr?.[k] ?? null;
  }
  return { exists: !!jr, cur };
}

/** "In the prep" is one answer in three columns: logged and undone together, or not at all. */
const PREP_ANSWER = ["inPrep", "prepSetup", "prepSetupId"] as const;
const isPrepAnswer = (k: string) => (PREP_ANSWER as readonly string[]).includes(k);
/** Trader Confluence and its traders are one answer too (a trader picked ticks the criterion) */
const TRADER_ANSWER = ["aTierCriteria", "traderIds"] as const;
const isTraderAnswer = (k: string) => (TRADER_ANSWER as readonly string[]).includes(k);

/** Write values (already resolved) diff-only, in one transaction. Returns what changed. */
async function writeTrade(db: DB, tradeId: string, accountId: string, given: Values, now: number) {
  const next: Values = Object.keys(given).some(isPrepAnswer)
    ? { ...(await currentValues(db, tradeId, [...PREP_ANSWER])).cur, ...given }
    : given;
  const { exists, cur } = await currentValues(db, tradeId, Object.keys(next) as (Col | "mistakes")[]);
  const changed = (Object.keys(next) as (Col | "mistakes")[]).filter((k) => !same(cur[k], next[k]));
  if (!changed.length) return { changed, before: {}, after: {}, created: false };
  const logged = [
    ...new Set([...changed, ...(changed.some(isPrepAnswer) ? PREP_ANSWER : []), ...(changed.some(isTraderAnswer) ? TRADER_ANSWER : [])]),
  ];
  if (logged.some(isTraderAnswer)) Object.assign(cur, (await currentValues(db, tradeId, [...TRADER_ANSWER])).cur);
  for (const k of TRADER_ANSWER) if (logged.includes(k) && next[k] === undefined) next[k] = cur[k];
  const before = Object.fromEntries(logged.map((k) => [k, cur[k] ?? null]));
  const after = Object.fromEntries(logged.map((k) => [k, next[k] ?? null]));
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
  // screenshot writes are trimmed by src/server/mcp/screenshots.ts, which deletes their kept files first
  await db.delete(s.mcpWrites).where(and(lt(s.mcpWrites.at, now - RETENTION_MS), ne(s.mcpWrites.kind, "screenshot")));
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
  let daySetups: SetupOption[] = [];
  if (p.data.prep_setup && tr.entryTime) {
    const day = localDateKey(tr.entryTime, await timezone(db));
    const entry = await db.query.prepEntries.findFirst({ where: eq(s.prepEntries.date, day) });
    daySetups = setupOptions(await getSetups(db, day), entry?.aTierSetups);
  }
  const next = await resolve(db, p.data, daySetups);
  // Trader Confluence: any trader ticks the criterion; the criterion taken off clears the traders
  if (next.aTierCriteria !== undefined || next.traderIds !== undefined) {
    const { cur } = await currentValues(db, tradeId, ["aTierCriteria", "traderIds"]);
    // a retired criterion stays on the trades that have it, but can't be ticked again
    if (next.aTierCriteria !== undefined) {
      const added = (next.aTierCriteria as string[]).filter((k) => isRetiredCriterion(k) && !(cur.aTierCriteria as string[]).includes(k));
      if (added.length)
        throw new ToolError(`Retired criterion, kept only on older trades: ${added.map((k) => A_TIER_LABEL[k as ATierCriterion]).join("; ")}`);
    }
    const crit = (next.aTierCriteria ?? cur.aTierCriteria) as ATierCriterion[];
    const traders = (next.traderIds ?? cur.traderIds) as string[];
    if (traders.length && !crit.includes("trader")) {
      if (next.aTierCriteria !== undefined && next.traderIds === undefined) next.traderIds = [];
      else next.aTierCriteria = cleanKeys(A_TIER_CRITERIA, [...crit, "trader"]);
    }
  }
  if (markReviewed) {
    const jr = await db.query.tradeJournal.findFirst({ where: eq(j.tradeId, tradeId) });
    if (!jr?.reviewedAt) next.reviewedAt = now;
  }
  if (!Object.keys(next).length) throw new ToolError("Nothing to write: give at least one field, or mark_reviewed");
  const w = await writeTrade(db, tradeId, tr.accountId, next, now);
  if (!w.changed.length) return { trade_id: tradeId, changed: [], write_id: null, note: "Nothing changed: those values were already set" };
  const writeId = await logWrite(db, { clientId, tool: "update_trade_journal", kind: "trade", target: tradeId, before: w.before, after: w.after, created: w.created }, now);
  return { trade_id: tradeId, changed: fieldNames(w.changed), write_id: writeId };
}

const FIELD_NAME: Record<string, string> = {
  aTierCriteria: "a_tier_criteria",
  traderIds: "traders",
  entryTriggerId: "entry_trigger",
  setupStyleId: "trade_style",
  fibLevelId: "fib_level",
  tradeStyle: "trade_type",
  entryApproach: "reacting_or_predicting",
  inPrep: "in_prep",
  prepSetup: "prep_setup",
  prepSetupId: "prep_setup",
  addRestAt: "add_rest_at",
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
const fieldNames = (ks: string[]) => [...new Set(ks.map(fieldName))];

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
const sectionName = (k: string) =>
  k === "alertsDone" ? "alerts_and_journal_done" : (Object.entries(SECTION_KEY).find(([, v]) => v === k)?.[0] ?? k);

/** what a setup row holds, for the write log (null = not there, or removed) */
type SetupValue = Pick<SetupRow, "level" | "direction" | "notes"> | null;
const setupValue = (r: SetupRow | undefined): SetupValue =>
  r ? { level: r.level, direction: r.direction, notes: r.notes } : null;
const setupOut = (r: SetupRow) => ({ setup_id: r.id, level: r.level.trim() || null, direction: r.direction, notes: bullets(r.notes) });

export async function readPrep(db: DB, rawDate: string | undefined) {
  const tz = await timezone(db);
  const date = rawDate ?? localDateKey(Date.now(), tz);
  if (!isDate(date)) throw new ToolError("Date must be YYYY-MM-DD");
  const row = await getPrep(db, date);
  const prev = await db
    .select({ date: s.prepEntries.date })
    .from(s.prepEntries)
    .where(lt(s.prepEntries.date, date))
    .orderBy(desc(s.prepEntries.date))
    .limit(1);
  const d: PrepDraft = row ?? emptyPrep();
  const bounds = dayBoundsLocal(date, tz);
  const dayTrades = bounds
    ? await db
        .select({ id: t.id, pair: t.displayPair, direction: t.direction, inPrep: j.inPrep, prepSetup: j.prepSetup, setupId: j.prepSetupId })
        .from(t)
        .leftJoin(j, eq(j.tradeId, t.id))
        .where(
          and(
            isNull(t.deletedAt),
            sql`coalesce(json_extract(${t.flags}, '$.superseded'), 0) = 0`,
            sql`${t.entryTime} >= ${bounds.start}`,
            sql`${t.entryTime} < ${bounds.end}`,
          ),
        )
    : [];
  return {
    date,
    timezone: tz,
    exists: !!row,
    status: PREP_STATUS_LABEL[d.status],
    sections: Object.fromEntries(PREP_SECTIONS.map((x) => [
        sectionName(x.key),
        { label: x.key === "aTierSetups" ? "A Tier Setups written as text (older)" : x.label, bullets: bullets(d[x.key]) },
      ])),
    a_tier_setups: d.setups.filter((r) => !isBlankSetup(r)).map(setupOut),
    alerts_and_journal_done: d.alertsDone,
    previous_entry_date: prev[0]?.date ?? null,
    trades_opened_that_day: dayTrades.map((x) => ({
      trade_id: x.id,
      pair: x.pair,
      direction: x.direction,
      in_prep: x.inPrep ?? null,
      prep_setup: x.inPrep
        ? (setupOptions(d.setups, null).find((o) => o.id === x.setupId)?.label ?? x.prepSetup)
        : null,
    })),
  };
}

// ─── prep, for drafting a post ──────────────────────────────────────────────────────

const relativeSize = (m: number | null) =>
  m === null ? null : m === 1 ? "full size" : m === 0.5 ? "half size" : m === 0.25 ? "quarter size" : `${m}x standard size`;

/**
 * A day's prep in structured form, for drafting a post from. READ-ONLY, and built field by field so nothing else can
 * ride along: no dollar size, P&L, balance, leverage, fee, account, wallet or trade id. The owner's own words (sections
 * and notes) come back as typed.
 */
export async function prepForPost(db: DB, rawDate: string | undefined) {
  const tz = await timezone(db);
  const date = rawDate ?? localDateKey(Date.now(), tz);
  if (!isDate(date)) throw new ToolError("Date must be YYYY-MM-DD");
  const entry = await db.query.prepEntries.findFirst({ where: eq(s.prepEntries.date, date) });
  const setups = entry ? (await getSetups(db, date)).filter((r) => !isBlankSetup(r)) : [];
  const open = setups.length ? await openTradesForPrep(db) : [];
  const links = await setupLinks(db, setups.map((r) => r.id), open);
  const unstructured = bullets(entry?.aTierSetups);
  return {
    date,
    exists: !!entry,
    status: entry?.status === "done" ? "Done" : "Draft",
    marked_done_at: entry?.status === "done" && entry.doneAt ? new Date(entry.doneAt).toISOString() : null,
    sections: PREP_SECTIONS.filter((x) => x.key !== "aTierSetups").map((x) => ({ label: x.label, text: (entry?.[x.key] ?? "").trim() })),
    a_tier_setups: setups.map((r) => {
      const l = links.get(r.id)!;
      const on = open.filter((x) => l.picked.includes(x.id) || l.linked.includes(x.id));
      return {
        level: r.level.trim() || null,
        direction: r.direction,
        notes: bullets(r.notes),
        active: on.length > 0,
        open_trades: on.map((x) => ({
          pair: x.displayPair,
          direction: x.direction,
          entry: round(x.avgEntry),
          target: round(x.takeProfit),
          stop: round(x.stopLoss),
          relative_size: relativeSize(x.riskMultiplier),
          add_rest_at: x.addRestAt,
        })),
      };
    }),
    ...(unstructured.length
      ? {
          unstructured_a_tier_lines: unstructured,
          unstructured_note:
            "Older free-text lines. Which are setups and which are notes isn't known: ask the owner, don't guess a level or direction.",
        }
      : {}),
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
    /** setups as rows: without setup_id it's added at the end; with one, only the fields given change */
    a_tier_setups: z
      .array(
        z
          .object({
            setup_id: z.string().max(64).optional(),
            level: z.string().trim().max(MAX_LEVEL_CHARS).nullable().optional(),
            direction: z.enum(["long", "short"]).nullable().optional(),
            notes: z.array(z.string().max(500)).max(20).optional(),
          })
          .strict(),
      )
      .max(MAX_SETUPS)
      .optional(),
    remove_setup_ids: z.array(z.string().max(64)).max(MAX_SETUPS).optional(),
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
  const row = await getPrep(db, date);
  const cur: PrepDraft = row
    ? {
        status: row.status,
        alertsDone: row.alertsDone,
        setups: row.setups,
        ...(Object.fromEntries(PREP_KEYS.map((k) => [k, row[k]])) as Record<(typeof PREP_KEYS)[number], string>),
      }
    : emptyPrep();
  let next: PrepDraft = { ...cur };
  if (p.data.copy_previous) {
    if (hasContent({ ...cur, alertsDone: false }) && p.data.mode !== "replace")
      throw new ToolError("That day's prep already has content: say mode replace to overwrite it with the previous entry");
    const prev = await previousPrep(db, date);
    if (!prev) throw new ToolError("No earlier prep entry to copy");
    next = { ...copyFrom(prev, nanoid, cur.aTierSetups), alertsDone: cur.alertsDone, status: cur.status === "not_started" ? "in_progress" : cur.status };
  }
  for (const [name, lines] of Object.entries(p.data.sections ?? {})) {
    const key = SECTION_KEY[name] ?? PREP_SECTIONS.find((x) => norm(x.label) === norm(name))?.key;
    if (!key) throw new ToolError(`Unknown section "${name.slice(0, 60)}". Sections: ${Object.keys(SECTION_KEY).join(", ")}`);
    const add = lines.map((l) => l.trim()).filter(Boolean).join("\n");
    next[key] = p.data.mode === "replace" ? add : [next[key].trim(), add].filter(Boolean).join("\n");
  }
  const gone = p.data.remove_setup_ids ?? [];
  for (const id of [...gone, ...(p.data.a_tier_setups ?? []).flatMap((x) => x.setup_id ?? [])])
    if (!next.setups.some((r) => r.id === id)) throw new ToolError("Unknown setup_id for that day: read the prep again");
  next.setups = next.setups.filter((r) => !gone.includes(r.id));
  for (const x of p.data.a_tier_setups ?? []) {
    const given = {
      ...(x.level === undefined ? {} : { level: x.level ?? "" }),
      ...(x.direction === undefined ? {} : { direction: x.direction }),
      ...(x.notes === undefined ? {} : { notes: x.notes.map((l) => l.trim()).filter(Boolean).join("\n") }),
    };
    if (x.setup_id) next.setups = next.setups.map((r) => (r.id === x.setup_id ? { ...r, ...given } : r));
    else {
      const added = { id: nanoid(), level: "", direction: null, notes: "", ...given };
      if (isBlankSetup(added)) throw new ToolError("A new setup needs a level, a direction or a note");
      next.setups = [...next.setups, added];
    }
  }
  if (p.data.alerts_and_journal_done !== undefined) next.alertsDone = p.data.alerts_and_journal_done;
  if (p.data.status !== undefined) next.status = pick(PREP_STATUS_LABEL, p.data.status.replace(/ /g, "_"), "status") as PrepDraft["status"];
  else if (next.status === "not_started" && hasContent({ ...next, alertsDone: false })) next.status = "in_progress";
  const valid = PrepInputSchema.safeParse(next);
  if (!valid.success) throw new ToolError("A section is too long, or there are too many setups");
  const { setups: nextSetups, removedSetups: _r, ...entry } = { ...valid.data, setups: next.setups };
  void _r;
  const keys = (["status", "alertsDone", ...PREP_KEYS] as const).filter((k) => !same(cur[k], next[k]));
  const setupIds = [...new Set([...cur.setups, ...nextSetups].map((r) => r.id))].filter(
    (id) => !same(setupValue(cur.setups.find((r) => r.id === id)), setupValue(nextSetups.find((r) => r.id === id))),
  );
  if (!keys.length && !setupIds.length) return { date, changed: [], write_id: null, note: "Nothing changed" };
  const set = Object.fromEntries(keys.map((k) => [k, next[k]]));
  const done = doneAtFor(row ? cur.status : null, next.status, now);
  await db.transaction(async (tx) => {
    await tx
      .insert(s.prepEntries)
      .values({ date, ...entry, ...done, createdAt: now, updatedAt: now })
      .onConflictDoUpdate({ target: s.prepEntries.date, set: { ...set, ...done, updatedAt: now } });
    await writeSetups(tx, date, nextSetups, cur.setups, now);
  });
  const rowsOf = (rows: SetupRow[]) =>
    setupIds.length ? {
          setups: Object.fromEntries(setupIds.map((id) => [id, setupValue(rows.find((r) => r.id === id))])),
          setupOrder: rows.map((r) => r.id),
        }
      : {};
  const writeId = await logWrite(
    db,
    {
      clientId,
      tool: "update_prep",
      kind: "prep",
      target: date,
      before: { ...Object.fromEntries(keys.map((k) => [k, cur[k]])), ...rowsOf(cur.setups) },
      after: { ...set, ...rowsOf(nextSetups) },
      created: !row,
    },
    now,
  );
  return {
    date,
    changed: [...keys.map(sectionName), ...(setupIds.length ? ["a_tier_setup_rows"] : [])],
    write_id: writeId,
    a_tier_setups: nextSetups.map(setupOut),
  };
}

/** `live` as it is now, with the ids of `order` it lacks put back after the neighbour they had there. */
function placeInto(live: string[], order: string[]) {
  const out = [...live];
  for (const [i, id] of order.entries()) {
    if (out.includes(id)) continue;
    const before = order.slice(0, i).reverse().find((x) => out.includes(x));
    out.splice(before ? out.indexOf(before) + 1 : 0, 0, id);
  }
  return out;
}

// ─── undo ───────────────────────────────────────────────────────────────────────────

/** Undo one logged write (the latest not undone, or a given one). A field changed again since is left alone. */
export async function undoWrite(
  db: DB,
  clientId: string | null,
  writeId: string | undefined,
  now = Date.now(),
  /** screenshot writes (src/server/mcp/screenshots.ts undoScreenshotWrite, which needs storage) */
  undoShot?: (w: typeof s.mcpWrites.$inferSelect) => Promise<{ restored: string[]; skipped: string[] }>,
) {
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
  if (w.kind === "screenshot") {
    if (!undoShot) throw new ToolError("Can't undo that here");
    const r = await undoShot(w);
    restored.push(...r.restored);
    skipped.push(...r.skipped);
  } else if (w.kind === "trade") {
    const tr = await db.query.trades.findFirst({ where: eq(t.id, w.target) });
    if (!tr) throw new ToolError("Trade not found");
    const keys = Object.keys(w.after) as (Col | "mistakes")[];
    const { cur } = await currentValues(db, w.target, keys);
    const back: Values = {};
    const prepChanged = keys.some((k) => isPrepAnswer(k) && !same(cur[k], w.after[k]));
    const tradersChanged = keys.some((k) => isTraderAnswer(k) && !same(cur[k], w.after[k]));
    for (const k of keys) {
      if (same(cur[k], w.after[k]) && !(prepChanged && isPrepAnswer(k)) && !(tradersChanged && isTraderAnswer(k))) {
        back[k] = w.before[k];
        restored.push(fieldName(k));
      } else skipped.push(fieldName(k));
    }
    if (Object.keys(back).length) await writeTrade(db, w.target, tr.accountId, back, now);
  } else {
    const row = await db.query.prepEntries.findFirst({ where: eq(s.prepEntries.date, w.target) });
    const set: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(w.after)) {
      if (k === "setups" || k === "setupOrder") continue;
      if (row && same((row as Record<string, unknown>)[k], v)) {
        set[k] = w.before[k];
        restored.push(sectionName(k));
      } else skipped.push(sectionName(k));
    }
    if (row && set.status !== undefined) Object.assign(set, doneAtFor(row.status, set.status as PrepDraft["status"], now));
    // setup rows, one by one: a row changed again since is left alone
    const was = (w.before.setups ?? {}) as Record<string, SetupValue>;
    const rowsNow = await getSetups(db, w.target);
    const back: { id: string; to: SetupValue }[] = [];
    for (const [id, v] of Object.entries((w.after.setups ?? {}) as Record<string, SetupValue>)) {
      if (same(setupValue(rowsNow.find((r) => r.id === id)), v)) back.push({ id, to: was[id] ?? null });
      else if (!skipped.includes("a_tier_setup_rows")) skipped.push("a_tier_setup_rows");
    }
    if (back.length) restored.push("a_tier_setup_rows");
    await db.transaction(async (tx) => {
      if (Object.keys(set).length) await tx.update(s.prepEntries).set({ ...set, updatedAt: now }).where(eq(s.prepEntries.date, w.target));
      for (const b of back)
        await tx
          .update(s.prepSetups)
          .set(b.to ? { ...b.to, deletedAt: null, updatedAt: now } : { deletedAt: now, updatedAt: now })
          .where(and(eq(s.prepSetups.id, b.id), eq(s.prepSetups.date, w.target)));
      // back in the order they had, unless you've rearranged them since (then only the returned rows find their place)
      const order = (w.before.setupOrder ?? []) as string[];
      const rearranged = !same(rowsNow.map((r) => r.id), w.after.setupOrder ?? []);
      if (back.length) await orderSetups(tx, w.target, rearranged ? placeInto(rowsNow.map((r) => r.id), order) : order);
    });
  }
  await db.update(s.mcpWrites).set({ undoneAt: now }).where(eq(s.mcpWrites.id, w.id));
  return {
    undone_write_id: w.id,
    tool: w.tool,
    target: w.target,
    restored: [...new Set(restored)],
    left_alone: [...new Set(skipped)],
    ...(skipped.length ? { note: "Fields changed again since that write were left as they are" } : {}),
  };
}

/** For the settings page: the latest writes. */
export async function recentWrites(db: DB, limit = 50) {
  return db.select().from(s.mcpWrites).orderBy(desc(s.mcpWrites.at)).limit(limit);
}
