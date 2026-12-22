/**
 * Edit Trade: load + save (Basic, Analysis and Notes tabs; one autosave payload).
 *
 * OWNERSHIP: for exchange-synced trades the server IGNORES every exchange-owned field in the payload
 * (pair, direction, status, prices, size, times, fees) even if a client sends them. Only journal data
 * (and which account the trade belongs to) can change. Manual trades are fully user-owned, so their
 * metrics are recomputed here from the entered values.
 */
import { RulesCheckSchema } from "../../lib/rules-check";
import { A_TIER_CRITERIA, cleanKeys, withoutNewRetired, ENTRY_APPROACHES, ORDER_TYPES, orderTypeFromCrossed, RULE_BREAKS, TRADE_STYLES } from "../../lib/criteria";
import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { z } from "zod";
import type { DB } from "../db/client";
import * as s from "../db/schema";
import { manualMetrics, sizeFromRisk, totalSize, tpAllocation, weightedAvg } from "../../lib/trade-math";
import { MAX_TAGS, REFLECTION_PROMPTS } from "../../lib/journal-options";
import { detectForTrade } from "../protection/apply";
import { criteriaSince, markCriteriaStarted } from "../db/queries/trades";
import { getConfig } from "../config";
import { localDateKey } from "../../lib/periods";
import { setupOptions } from "../../lib/prep";
import { getSetups } from "../prep/prep";
import { resolveMarket } from "./manual";

const num = z.number().finite();
const price = num.positive().max(1e12);
const id = z.string().min(1).max(64);

/** Your system's criteria (src/lib/criteria.ts). Shared by the Edit form and the review flow. */
export const SystemFieldsSchema = z.object({
  aTierCriteria: z.array(z.enum(A_TIER_CRITERIA)).max(A_TIER_CRITERIA.length),
  tradeStyle: z.enum(TRADE_STYLES).nullable(),
  entryApproach: z.enum(ENTRY_APPROACHES).nullable(),
  /** null = from the fills */
  orderType: z.enum(ORDER_TYPES).nullable(),
  rulesBroken: z.array(z.enum(RULE_BREAKS)).max(RULE_BREAKS.length),
  /** null = not answered (the auto value shows instead) */
  twoROk: z.boolean().nullable(),
  stopSet: z.boolean().nullable(),
  sizingOk: z.boolean().nullable(),
  /** one of that day's prep A Tier Setups? (null = not marked; absent from an older page = not marked) and which line */
  inPrep: z.boolean().nullable().default(null),
  prepSetup: z.string().trim().max(500).nullable().default(null),
  /** the prep_setups row picked (null = a line of the older text, or none) */
  prepSetupId: id.nullable().default(null),
  /** Trader Confluence: which traders (Traders list ids); absent from an older page = what's stored stays */
  traderIds: z.array(id).max(50).default([]),
  /** what triggered the entry (Entry triggers list id); not a criterion. Absent from an older page = stays */
  entryTriggerId: id.nullable().default(null),
  /** "Trade style" (mean reversion / momentum; Trade styles list id); not a criterion. Absent from an older page = stays */
  setupStyleId: id.nullable().default(null),
  /** the Fibonacci level traded (Fib levels list id), if any; not a criterion. Absent from an older page = stays */
  fibLevelId: id.nullable().default(null),
});
export type SystemFields = z.infer<typeof SystemFieldsSchema>;

export const BasicInputSchema = z.object({
  accountId: id,
  strategyId: id.nullable(),
  stopLoss: price.nullable(),
  takeProfit: price.nullable(),
  sizeMode: z.enum(s.SIZE_MODES),
  plannedRiskUsd: num.min(0).max(1e9).nullable(),
  leverageOverride: num.min(0).max(1000).nullable(),
  session: z.string().trim().max(40).nullable(),
  tradeType: z.enum(s.TRADE_TYPES).nullable(),
  feeOverride: num.min(-1e6).max(1e6).nullable(),
  checklist: z.array(id).max(100),
  tpPartials: z.array(z.object({ price, pct: num.gt(0).max(100) })).max(20),
  manual: z
    .object({
      coin: z.string().trim().min(1).max(40),
      direction: z.enum(s.DIRECTIONS),
      status: z.enum(s.TRADE_STATUSES),
      entry: price.nullable(),
      exit: price.nullable(),
      size: num.positive().max(1e15).nullable(),
      entryTime: z.number().int().min(0).nullable(),
      exitTime: z.number().int().min(0).nullable(),
      dca: z.array(z.object({ price, size: num.positive().max(1e15) })).max(50),
    })
    .optional(),
  analysis: z
    .object({
      entryTimeframe: z.enum(s.TIMEFRAMES).nullable(),
      timeframeClass: z.enum(s.TIMEFRAME_CLASSES).nullable(),
      marketCondition: z.enum(s.MARKET_CONDITIONS).nullable(),
      htfTimeframes: z.array(z.enum(s.HTF_TIMEFRAMES)).max(s.HTF_TIMEFRAMES.length),
      emotionBeforeId: id.nullable(),
      grade: z.enum(s.GRADES).nullable(),
      entryRetests: z.number().int().min(0).max(20).nullable(),
      maxRReached: num.min(0).max(50).nullable(),
      riskMultiplier: num.min(0.05).max(10).nullable(),
      /** absent from an older page: what's stored stays */
      addRestAt: z.string().trim().max(120).nullable().optional(),
      confluences: z.array(id).max(200),
      slReasons: z.array(id).max(100),
      tpReasons: z.array(id).max(100),
    })
    .optional(),
  notes: z
    .object({
      rationale: z.string().max(20_000).nullable(),
      postNotes: z.string().max(20_000).nullable(),
      reflection: z.partialRecord(z.enum(REFLECTION_PROMPTS.map((p) => p.key) as [string, ...string[]]), z.string().max(5_000)),
      tags: z.array(z.string().trim().min(1).max(40)).max(MAX_TAGS),
      rulesFollowed: z.enum(s.RULES_FOLLOWED).nullable(),
      rulesCheck: RulesCheckSchema.nullable().optional(),
      exitReasonId: id.nullable(),
      emotionAfterId: id.nullable(),
      processCompliant: z.boolean().nullable(),
      mistakes: z.array(id).max(100),
    })
    .optional(),
  /** absent from an older client: what's stored stays */
  system: SystemFieldsSchema.optional(),
});
export type BasicInput = z.infer<typeof BasicInputSchema>;


/** The stored system fields as the forms edit them (unknown keys from an older list are dropped). */
export function systemFieldsOf(j: Partial<typeof s.tradeJournal.$inferSelect> | null | undefined): SystemFields {
  return {
    aTierCriteria: cleanKeys(A_TIER_CRITERIA, j?.aTierCriteria),
    tradeStyle: j?.tradeStyle ?? null,
    entryApproach: j?.entryApproach ?? null,
    orderType: j?.orderType ?? null,
    rulesBroken: cleanKeys(RULE_BREAKS, j?.rulesBroken),
    twoROk: j?.twoROk ?? null,
    stopSet: j?.stopSet ?? null,
    sizingOk: j?.sizingOk ?? null,
    inPrep: j?.inPrep ?? null,
    prepSetup: j?.inPrep ? (j?.prepSetup ?? null) : null,
    prepSetupId: j?.inPrep ? (j?.prepSetupId ?? null) : null,
    traderIds: [...new Set(j?.traderIds ?? [])],
    entryTriggerId: j?.entryTriggerId ?? null,
    setupStyleId: j?.setupStyleId ?? null,
    fibLevelId: j?.fibLevelId ?? null,
  };
}

/**
 * What a save should write for the system fields: only what you changed against the values the page loaded (`base`).
 * Lists apply your additions and removals to what's stored now, so a tick made elsewhere in the meantime survives.
 */
export function systemChanges(next: SystemFields, base: SystemFields, stored: SystemFields): Partial<SystemFields> {
  const n = systemSet(next);
  const b = systemSet(base);
  const out: Partial<SystemFields> = {};
  const merge = <K extends string>(list: readonly K[], nv: K[], bv: K[], sv: K[]) => {
    const removed = new Set(bv.filter((x) => !nv.includes(x)));
    return cleanKeys(list, [...sv.filter((x) => !removed.has(x)), ...nv.filter((x) => !bv.includes(x))]);
  };
  if (JSON.stringify(n.aTierCriteria) !== JSON.stringify(b.aTierCriteria))
    out.aTierCriteria = merge(A_TIER_CRITERIA, n.aTierCriteria, b.aTierCriteria, stored.aTierCriteria);
  if (JSON.stringify(n.rulesBroken) !== JSON.stringify(b.rulesBroken))
    out.rulesBroken = merge(RULE_BREAKS, n.rulesBroken, b.rulesBroken, stored.rulesBroken);
  for (const k of ["tradeStyle", "entryApproach", "orderType", "twoROk", "stopSet", "sizingOk", "inPrep", "entryTriggerId", "setupStyleId", "fibLevelId"] as const) {
    if (n[k] !== b[k]) (out as Record<string, unknown>)[k] = n[k];
  }
  // the setup picked is one answer in two columns (its row and its wording): written together
  if (n.prepSetup !== b.prepSetup || n.prepSetupId !== b.prepSetupId) Object.assign(out, { prepSetup: n.prepSetup, prepSetupId: n.prepSetupId });
  if (JSON.stringify(n.traderIds) !== JSON.stringify(b.traderIds)) {
    const removed = new Set(b.traderIds.filter((x) => !n.traderIds.includes(x)));
    out.traderIds = [...new Set([...stored.traderIds.filter((x) => !removed.has(x)), ...n.traderIds.filter((x) => !b.traderIds.includes(x))])];
  }
  // picking a trader IS Trader Confluence; taking the criterion off clears the traders
  const crit = out.aTierCriteria ?? stored.aTierCriteria;
  const traders = out.traderIds ?? stored.traderIds;
  if (traders.length && !crit.includes("trader")) {
    if (b.aTierCriteria.includes("trader") && !n.aTierCriteria.includes("trader")) out.traderIds = [];
    else out.aTierCriteria = cleanKeys(A_TIER_CRITERIA, [...crit, "trader"]);
  }
  return out;
}

/** A save payload's system fields, normalised (list order, no repeats). */
export function systemSet(v: SystemFields) {
  return {
    ...v,
    aTierCriteria: cleanKeys(A_TIER_CRITERIA, v.aTierCriteria),
    rulesBroken: cleanKeys(RULE_BREAKS, v.rulesBroken),
    // a setup line only goes with "in the prep"
    prepSetup: v.inPrep ? v.prepSetup || null : null,
    prepSetupId: v.inPrep ? (v.prepSetupId ?? null) : null,
    traderIds: [...new Set(v.traderIds ?? [])],
  };
}

/** Keeps only ids on the Traders list (a stale or made-up id is dropped, never stored). */
export async function knownTraders(db: Pick<DB, "select">, ids: string[], kind: s.VocabKind = "trader") {
  if (!ids.length) return [];
  const rows = await db
    .select({ id: s.vocabItems.id })
    .from(s.vocabItems)
    .where(and(eq(s.vocabItems.kind, kind), inArray(s.vocabItems.id, ids)));
  const ok = new Set(rows.map((r) => r.id));
  return ids.filter((x) => ok.has(x));
}

/** Picking a trader ticks Trader Confluence; without the criterion there are no traders. */
export function traderRule(v: Pick<SystemFields, "aTierCriteria" | "traderIds">) {
  const ids = [...new Set(v.traderIds ?? [])];
  const crit = cleanKeys(A_TIER_CRITERIA, v.aTierCriteria);
  if (ids.length && !crit.includes("trader")) return { traderIds: ids, aTierCriteria: cleanKeys(A_TIER_CRITERIA, [...crit, "trader"]) };
  return { traderIds: crit.includes("trader") ? ids : [], aTierCriteria: crit };
}

/**
 * What the form last loaded/saved for the auto-detectable fields. A field counts as edited by the user
 * (and becomes theirs: source "user", never touched by sync again) only when the payload differs from this
 * baseline, so a page left open can't clobber a value that sync updated in the meantime.
 */
export const ProtectionBaseSchema = z.object({
  stopLoss: num.nullable(),
  takeProfit: num.nullable(),
  tpPartials: z.array(z.object({ price: num, pct: num })).max(20),
  /** the system fields as the page loaded them: only the ones you changed are written */
  system: SystemFieldsSchema.optional(),
  /** the Analysis and Notes tabs as the page loaded them: likewise, so an answer saved elsewhere (the review flow, the
   *  Claude connector) isn't put back by a page left open */
  analysis: BasicInputSchema.shape.analysis,
  notes: BasicInputSchema.shape.notes,
});
export type ProtectionBase = z.infer<typeof ProtectionBaseSchema>;
export const TradeInputSchema = BasicInputSchema;
export type TradeInput = BasicInput;

const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
const sameSet = (a: string[], b: string[]) => same([...new Set(a)].sort(), [...new Set(b)].sort());
/** journal columns the Analysis / Notes tabs write, named as in the payload */
const ANALYSIS_COLS = [
  "entryTimeframe",
  "timeframeClass",
  "marketCondition",
  "htfTimeframes",
  "emotionBeforeId",
  "grade",
  "entryRetests",
  "maxRReached",
  "riskMultiplier",
  "addRestAt",
] as const;
const NOTES_COLS = ["rationale", "postNotes", "reflection", "exitReasonId", "emotionAfterId", "processCompliant"] as const;
/** the base's ids for a linked vocab kind, or null without that tab's base */
function baseLinks(base: ProtectionBase, kind: s.VocabKind): string[] | null {
  if (kind === "mistake") return base.notes?.mistakes ?? null;
  const a = base.analysis;
  if (!a) return null;
  return kind === "confluence" ? a.confluences : kind === "sl_reason" ? a.slReasons : kind === "tp_reason" ? a.tpReasons : null;
}

/** Vocab kinds the Analysis/Notes tabs manage, mapped from payload keys. */
const LINKED_KINDS = { confluences: "confluence", slReasons: "sl_reason", tpReasons: "tp_reason", mistakes: "mistake" } as const;

export type SaveResult =
  | { ok: true; savedAt: number }
  | { ok: false; errors: Partial<Record<"tpPartials" | "manual" | "accountId" | "strategyId" | "form", string>> };

export async function loadTradeForEdit(db: DB, accountId: string, tradeId: string) {
  const trade = await db.query.trades.findFirst({
    where: and(eq(s.trades.id, tradeId), eq(s.trades.accountId, accountId), isNull(s.trades.deletedAt)),
  });
  if (!trade) return null;
  const [journal, vocab, partials, entryLegs, strategies, checklistItems, recent] = await Promise.all([
    db.query.tradeJournal.findFirst({ where: eq(s.tradeJournal.tradeId, tradeId) }),
    db.select().from(s.tradeVocab).where(eq(s.tradeVocab.tradeId, tradeId)),
    db.select().from(s.tradePartials).where(eq(s.tradePartials.tradeId, tradeId)).orderBy(asc(s.tradePartials.sort)),
    db
      .select()
      .from(s.tradeFills)
      .where(and(eq(s.tradeFills.tradeId, tradeId), eq(s.tradeFills.role, "entry")))
      .orderBy(asc(s.tradeFills.time)),
    db
      .select({ id: s.vocabItems.id, label: s.vocabItems.label, archived: s.vocabItems.archived, rules: s.vocabItems.rules })
      .from(s.vocabItems)
      .where(eq(s.vocabItems.kind, "strategy"))
      .orderBy(asc(s.vocabItems.sort)),
    db
      .select({ id: s.vocabItems.id, label: s.vocabItems.label, archived: s.vocabItems.archived })
      .from(s.vocabItems)
      .where(eq(s.vocabItems.kind, "checklist"))
      .orderBy(asc(s.vocabItems.sort)),
    db
      .select({ coin: s.trades.coin, last: sql<number>`max(coalesce(${s.trades.entryTime}, ${s.trades.createdAt}))` })
      .from(s.trades)
      .where(and(eq(s.trades.accountId, accountId), isNull(s.trades.deletedAt)))
      .groupBy(s.trades.coin)
      .orderBy(desc(sql`2`))
      .limit(8),
  ]);
  const checked = new Set(vocab.filter((v) => v.kind === "checklist").map((v) => v.itemId));
  const selectedBy = (kind: s.VocabKind) => vocab.filter((v) => v.kind === kind).map((v) => v.itemId);
  const [allVocab, categories, tagRows, allTags, shots] = await Promise.all([
    db
      .select({
        id: s.vocabItems.id,
        kind: s.vocabItems.kind,
        label: s.vocabItems.label,
        categoryId: s.vocabItems.categoryId,
        favorite: s.vocabItems.favorite,
        archived: s.vocabItems.archived,
      })
      .from(s.vocabItems)
      .where(inArray(s.vocabItems.kind, ["confluence", "sl_reason", "tp_reason", "mistake", "emotion", "exit_reason", "trader", "entry_trigger", "setup_style", "fib_level"]))
      .orderBy(asc(s.vocabItems.sort), asc(s.vocabItems.label)),
    db
      .select({ id: s.vocabCategories.id, kind: s.vocabCategories.kind, name: s.vocabCategories.name, archived: s.vocabCategories.archived })
      .from(s.vocabCategories)
      .orderBy(asc(s.vocabCategories.sort)),
    db
      .select({ name: s.tags.name })
      .from(s.tradeTags)
      .innerJoin(s.tags, eq(s.tags.id, s.tradeTags.tagId))
      .where(eq(s.tradeTags.tradeId, tradeId)),
    db
      .select({ name: s.tags.name, n: sql<number>`count(${s.tradeTags.tradeId})` })
      .from(s.tags)
      .leftJoin(s.tradeTags, eq(s.tradeTags.tagId, s.tags.id))
      .groupBy(s.tags.id)
      .orderBy(desc(sql`2`), asc(s.tags.name))
      .limit(200),
    db.select().from(s.screenshots).where(eq(s.screenshots.tradeId, tradeId)).orderBy(asc(s.screenshots.sort), asc(s.screenshots.createdAt)),
  ]);
  const [detected, moves, firstEntry] = await Promise.all([
    detectForTrade(db, trade),
    db.select().from(s.stopMoves).where(eq(s.stopMoves.tradeId, tradeId)).orderBy(asc(s.stopMoves.time), asc(s.stopMoves.id)),
    db
      .select({ crossed: s.fills.crossed })
      .from(s.tradeFills)
      .innerJoin(s.fills, and(eq(s.fills.walletId, s.tradeFills.walletId), eq(s.fills.tid, s.tradeFills.tid)))
      .where(and(eq(s.tradeFills.tradeId, tradeId), eq(s.tradeFills.role, "entry")))
      .orderBy(asc(s.tradeFills.time), asc(s.tradeFills.tid))
      .limit(1),
  ]);
  const used = new Set(vocab.map((v) => v.itemId));
  for (const k of ["emotionBeforeId", "emotionAfterId", "exitReasonId"] as const) if (journal?.[k]) used.add(journal[k]!);
  for (const x of journal?.traderIds ?? []) used.add(x);
  if (journal?.entryTriggerId) used.add(journal.entryTriggerId);
  if (journal?.setupStyleId) used.add(journal.setupStyleId);
  if (journal?.fibLevelId) used.add(journal.fibLevelId);
  const vocabByKind = (kind: s.VocabKind) => allVocab.filter((v) => v.kind === kind && (!v.archived || used.has(v.id)));
  return {
    vocab: {
      confluence: vocabByKind("confluence"),
      sl_reason: vocabByKind("sl_reason"),
      tp_reason: vocabByKind("tp_reason"),
      mistake: vocabByKind("mistake"),
      emotion: vocabByKind("emotion"),
      exit_reason: vocabByKind("exit_reason"),
      trader: vocabByKind("trader"),
      entry_trigger: vocabByKind("entry_trigger"),
      setup_style: vocabByKind("setup_style"),
      fib_level: vocabByKind("fib_level"),
    },
    categories: categories.filter((c) => !c.archived),
    selected: {
      confluences: selectedBy("confluence"),
      slReasons: selectedBy("sl_reason"),
      tpReasons: selectedBy("tp_reason"),
      mistakes: selectedBy("mistake"),
    },
    tags: tagRows.map((t) => t.name).sort((a, b) => a.localeCompare(b)),
    tagSuggestions: allTags.map((t) => t.name),
    screenshots: shots.map((x) => ({ id: x.id, url: `/api/files/${x.storageKey}`, caption: x.caption, width: x.width, height: x.height })),
    trade,
    journal: journal ?? null,
    system: systemFieldsOf(journal),
    /** the prep entry for the local day you opened the trade (src/lib/prep.ts), with its A Tier Setups */
    prep: await prepForTrade(db, trade.entryTime),
    /** when you started ticking criteria (setup tier of a trade with none: src/lib/criteria.ts setupTier) */
    criteriaSince: await criteriaSince(db, accountId),
    /** order type implied by the first entry fill; null for manual and cTrader trades */
    detectedOrderType: orderTypeFromCrossed(firstEntry[0]?.crossed),
    checklistIds: [...checked],
    tpPartials: partials.filter((p) => p.kind === "tp").map((p) => ({ price: p.price, pct: p.pct ?? 0 })),
    dca: partials.filter((p) => p.kind === "entry").map((p) => ({ price: p.price, size: p.sizeUnits ?? 0 })),
    entryLegs: entryLegs.map((l) => ({ time: l.time, price: l.px, size: l.sz })),
    // keep archived items only if this trade already uses them
    strategies: strategies.filter((x) => !x.archived || x.id === journal?.strategyId),
    checklistItems: checklistItems.filter((x) => !x.archived || checked.has(x.id)),
    recentPairs: recent.map((r) => r.coin),
    protection: {
      sources: {
        stopLoss: journal?.stopLossSource ?? null,
        takeProfit: journal?.takeProfitSource ?? null,
        tpPartials: journal?.tpPartialsSource ?? null,
      },
      detected: detected
        ? {
            stopLoss: detected.stopLoss,
            takeProfit: detected.takeProfit,
            tpPartials: detected.tpPartials.map((p) => ({ price: p.price, pct: p.pct })),
          }
        : null,
      stopMoves: moves.map((m) => ({ id: m.id, time: m.time, price: m.price, source: m.source, note: m.note })),
    },
  };
}

/** The prep entry for the local day (your timezone) a trade was opened, or just the date when there's none. */
async function prepForTrade(db: DB, entryTime: number | null) {
  if (entryTime === null) return null;
  const tzRow = await db.query.settings.findFirst({ where: eq(s.settings.key, "timezone") });
  const date = localDateKey(entryTime, (tzRow?.value as string | undefined) ?? getConfig().timezone);
  const row = await db.query.prepEntries.findFirst({ where: eq(s.prepEntries.date, date) });
  return { date, exists: !!row, status: row?.status ?? null, setups: setupOptions(await getSetups(db, date), row?.aTierSetups) };
}

export type TradeEditData = NonNullable<Awaited<ReturnType<typeof loadTradeForEdit>>>;

export async function saveTradeBasic(
  db: DB,
  currentAccountId: string,
  tradeId: string,
  raw: unknown,
  rawBase?: unknown,
): Promise<SaveResult> {
  const parsed = BasicInputSchema.safeParse(raw);
  const baseParsed = rawBase === undefined ? null : ProtectionBaseSchema.safeParse(rawBase);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return { ok: false, errors: { form: `${issue.path.join(".") || "input"}: ${issue.message}` } };
  }
  const input = parsed.data;
  const trade = await db.query.trades.findFirst({
    where: and(eq(s.trades.id, tradeId), eq(s.trades.accountId, currentAccountId), isNull(s.trades.deletedAt)),
  });
  if (!trade) return { ok: false, errors: { form: "Trade not found" } };
  const manual = trade.source === "manual";

  // ── validation ──
  const errors: Extract<SaveResult, { ok: false }>["errors"] = {};
  const account = await db.query.accounts.findFirst({ where: eq(s.accounts.id, input.accountId) });
  if (!account || account.archived) errors.accountId = "Unknown account";
  if (input.strategyId) {
    const st = await db.query.vocabItems.findFirst({ where: eq(s.vocabItems.id, input.strategyId) });
    if (!st || st.kind !== "strategy") errors.strategyId = "Unknown strategy";
  }
  if (!tpAllocation(input.tpPartials).valid) errors.tpPartials = "Take-profit allocations must add up to 100%";
  // manual trades: an unchanged pair keeps exactly what's stored (older trades may predate the naming rules); a new
  // one is stored the way the trade's account names markets (src/server/trades/manual.ts)
  const market =
    manual && input.manual && account
      ? input.manual.coin === trade.coin
        ? { coin: trade.coin, displayPair: trade.displayPair, dex: trade.dex, marketType: trade.marketType }
        : await resolveMarket(db, input.accountId, input.manual.coin, account.type)
      : null;
  if (manual && input.manual) {
    const m = input.manual;
    if (!market) errors.manual = "Enter a pair, like BTC or EURUSD";
    if (m.status === "closed" && (m.exit === null || (m.size === null && !m.dca.length && input.sizeMode !== "risk"))) {
      errors.manual = "A closed trade needs an exit price and a size";
    }
    if (m.entryTime && m.exitTime && m.exitTime < m.entryTime) errors.manual = "Exit time is before entry time";
  }
  if (Object.keys(errors).length) return { ok: false, errors };

  const checklist = input.checklist.length
    ? (
        await db
          .select({ id: s.vocabItems.id })
          .from(s.vocabItems)
          .where(and(inArray(s.vocabItems.id, input.checklist), eq(s.vocabItems.kind, "checklist")))
      ).map((r) => r.id)
    : [];

  // Analysis/Notes vocab: keep only ids that really are of the expected kind.
  const linkInput: { kind: s.VocabKind; ids: string[] }[] = [];
  if (input.analysis) {
    linkInput.push({ kind: LINKED_KINDS.confluences, ids: input.analysis.confluences });
    linkInput.push({ kind: LINKED_KINDS.slReasons, ids: input.analysis.slReasons });
    linkInput.push({ kind: LINKED_KINDS.tpReasons, ids: input.analysis.tpReasons });
  }
  if (input.notes) linkInput.push({ kind: LINKED_KINDS.mistakes, ids: input.notes.mistakes });
  const singleIds = [input.analysis?.emotionBeforeId, input.notes?.emotionAfterId, input.notes?.exitReasonId].filter(Boolean) as string[];
  const wanted = [...new Set([...linkInput.flatMap((l) => l.ids), ...singleIds])];
  const kindOf = new Map(
    wanted.length
      ? (await db.select({ id: s.vocabItems.id, kind: s.vocabItems.kind }).from(s.vocabItems).where(inArray(s.vocabItems.id, wanted))).map((r) => [r.id, r.kind])
      : [],
  );
  const validSingle = (v: string | null | undefined, kind: s.VocabKind) => (v && kindOf.get(v) === kind ? v : null);
  const links = linkInput.map((l) => ({ kind: l.kind, ids: [...new Set(l.ids)].filter((i) => kindOf.get(i) === l.kind) }));

  const existingJournal = await db.query.tradeJournal.findFirst({ where: eq(s.tradeJournal.tradeId, tradeId) });
  const now = Date.now();

  // ── which auto-detectable fields did the user actually change? ──
  const existingTp = (
    await db
      .select()
      .from(s.tradePartials)
      .where(and(eq(s.tradePartials.tradeId, tradeId), eq(s.tradePartials.kind, "tp")))
      .orderBy(asc(s.tradePartials.sort))
  ).map((p) => ({ price: p.price, pct: p.pct ?? 0 }));
  const base: ProtectionBase =
    baseParsed?.success
      ? baseParsed.data
      : { stopLoss: existingJournal?.stopLoss ?? null, takeProfit: existingJournal?.takeProfit ?? null, tpPartials: existingTp };
  const slChanged = (input.stopLoss ?? null) !== (base.stopLoss ?? null);
  const tpChanged = (input.takeProfit ?? null) !== (base.takeProfit ?? null);
  const partialsChanged = JSON.stringify(input.tpPartials.map((p) => [p.price, p.pct])) !== JSON.stringify(base.tpPartials.map((p) => [p.price, p.pct]));
  const n = input.notes;
  // a rules check counts only for the trade's strategy. One for another strategy is dropped; when this save changes the
  // strategy, the answer it gave goes too, otherwise (e.g. after a bulk retag) both stay as stored
  const staleCheck = !!n?.rulesCheck && n.rulesCheck.strategyId !== input.strategyId;
  const strategyChanging = (existingJournal?.strategyId ?? null) !== input.strategyId;
  const reviewFilled =
    !!n && (!!n.postNotes?.trim() || n.rulesFollowed !== null || (!!n.rulesCheck && !staleCheck) || n.exitReasonId !== null || n.processCompliant !== null || n.mistakes.length > 0);

  await db.transaction(async (tx) => {
    // account move is allowed for any trade (sync never rewrites account_id on existing trades)
    const tradeSet: Partial<typeof s.trades.$inferInsert> = { accountId: input.accountId };

    let manualJournal: Partial<typeof s.tradeJournal.$inferInsert> = {};
    if (manual && input.manual) {
      const m = input.manual;
      const entry = m.dca.length ? weightedAvg(m.dca) : m.entry;
      let size = m.dca.length ? totalSize(m.dca) : m.size;
      if (input.sizeMode === "risk" && !m.dca.length) size = sizeFromRisk(input.plannedRiskUsd, entry, input.stopLoss) ?? size;
      Object.assign(
        tradeSet,
        {
          ...market,
          direction: m.direction,
          status: m.status,
          fillCount: 0,
          reconstructedAt: null,
        },
        manualMetrics({
          direction: m.direction,
          entry,
          exit: m.exit,
          size,
          fees: input.feeOverride,
          entryTime: m.entryTime,
          exitTime: m.exitTime,
          closed: m.status === "closed",
        }),
      );
      manualJournal = {
        manualEntry: entry,
        manualExit: m.exit,
        manualSize: size,
        manualEntryTime: m.entryTime,
        manualExitTime: m.exitTime,
        feeOverride: input.feeOverride,
      };
    }
    await tx.update(s.trades).set(tradeSet).where(eq(s.trades.id, tradeId));

    const journalSet = {
      strategyId: input.strategyId,
      ...(slChanged ? { stopLoss: input.stopLoss, stopLossSource: "user" as const } : {}),
      ...(tpChanged ? { takeProfit: input.takeProfit, takeProfitSource: "user" as const } : {}),
      ...(partialsChanged ? { tpPartialsSource: "user" as const } : {}),
      sizeMode: input.sizeMode,
      plannedRiskUsd: input.plannedRiskUsd,
      leverageOverride: input.leverageOverride,
      session: input.session || null,
      tradeType: input.tradeType,
      ...manualJournal,
      ...(input.system
        ? base.system
          ? systemChanges(input.system, base.system, systemFieldsOf(existingJournal))
          : { ...systemSet(input.system), ...traderRule(input.system) }
        : {}),
      ...(input.analysis
        ? {
            entryTimeframe: input.analysis.entryTimeframe,
            timeframeClass: input.analysis.timeframeClass,
            marketCondition: input.analysis.marketCondition,
            htfTimeframes: [...new Set(input.analysis.htfTimeframes)],
            emotionBeforeId: validSingle(input.analysis.emotionBeforeId, "emotion"),
            grade: input.analysis.grade,
            entryRetests: input.analysis.entryRetests,
            maxRReached: input.analysis.maxRReached,
            riskMultiplier: input.analysis.riskMultiplier,
            ...(input.analysis.addRestAt === undefined ? {} : { addRestAt: input.analysis.addRestAt || null }),
          }
        : {}),
      ...(n
        ? {
            rationale: n.rationale?.trim() ? n.rationale : null,
            postNotes: n.postNotes?.trim() ? n.postNotes : null,
            reflection: Object.fromEntries(
              Object.entries(n.reflection).filter((e): e is [string, string] => typeof e[1] === "string" && e[1].trim() !== ""),
            ),
            // (rulesCheck undefined: an older client, keep what's stored)
            ...(staleCheck
              ? strategyChanging
                ? { rulesCheck: null, rulesFollowed: null }
                : {}
              : { rulesFollowed: n.rulesFollowed, ...(n.rulesCheck === undefined ? {} : { rulesCheck: n.rulesCheck }) }),
            exitReasonId: validSingle(n.exitReasonId, "exit_reason"),
            emotionAfterId: validSingle(n.emotionAfterId, "emotion"),
            processCompliant: n.processCompliant,
            // first time a review is filled in
            ...(reviewFilled && !existingJournal?.reviewedAt ? { reviewedAt: now } : {}),
          }
        : {}),
      updatedAt: now,
    };
    // with a base, only what you changed on the page is written (a field equal to what the page loaded is left as stored)
    const js = journalSet as Record<string, unknown>;
    if (Array.isArray(js.traderIds)) js.traderIds = await knownTraders(tx, js.traderIds as string[]);
    if (typeof js.entryTriggerId === "string")
      js.entryTriggerId = (await knownTraders(tx, [js.entryTriggerId], "entry_trigger"))[0] ?? existingJournal?.entryTriggerId ?? null;
    if (typeof js.setupStyleId === "string")
      js.setupStyleId = (await knownTraders(tx, [js.setupStyleId], "setup_style"))[0] ?? existingJournal?.setupStyleId ?? null;
    if (typeof js.fibLevelId === "string")
      js.fibLevelId = (await knownTraders(tx, [js.fibLevelId], "fib_level"))[0] ?? existingJournal?.fibLevelId ?? null;
    if (Array.isArray(js.aTierCriteria)) js.aTierCriteria = withoutNewRetired(js.aTierCriteria as string[], existingJournal?.aTierCriteria ?? []);
    if (input.analysis && base.analysis) {
      for (const k of ANALYSIS_COLS) if (same(input.analysis[k], base.analysis[k])) delete js[k];
    }
    if (n && base.notes) {
      for (const k of NOTES_COLS) if (same(n[k], base.notes[k])) delete js[k];
      // the rules answer and its check go together, unless a strategy change cleared both
      if (!strategyChanging && same(n.rulesFollowed, base.notes.rulesFollowed) && same(n.rulesCheck ?? null, base.notes.rulesCheck ?? null)) {
        delete js.rulesFollowed;
        delete js.rulesCheck;
      }
    }
    await tx
      .insert(s.tradeJournal)
      .values({ tradeId, stopLoss: input.stopLoss, takeProfit: input.takeProfit, ...journalSet })
      .onConflictDoUpdate({ target: s.tradeJournal.tradeId, set: journalSet });
    if ((journalSet as { aTierCriteria?: string[] }).aTierCriteria?.length) await markCriteriaStarted(tx, input.accountId, now);

    await tx.delete(s.tradeVocab).where(and(eq(s.tradeVocab.tradeId, tradeId), eq(s.tradeVocab.kind, "checklist")));
    if (checklist.length) {
      await tx.insert(s.tradeVocab).values(checklist.map((itemId) => ({ tradeId, itemId, kind: "checklist" as const })));
    }

    for (const l of links) {
      // with a base: unchanged on the page → left alone; changed → your additions and removals on what's stored now
      const baseIds = baseLinks(base, l.kind);
      let ids = l.ids;
      if (baseIds) {
        if (sameSet(baseIds, l.ids)) continue;
        const stored = (
          await tx
            .select({ id: s.tradeVocab.itemId })
            .from(s.tradeVocab)
            .where(and(eq(s.tradeVocab.tradeId, tradeId), eq(s.tradeVocab.kind, l.kind)))
        ).map((r) => r.id);
        const removed = new Set(baseIds.filter((x) => !l.ids.includes(x)));
        ids = [...new Set([...stored.filter((x) => !removed.has(x)), ...l.ids.filter((x) => !baseIds.includes(x))])];
      }
      await tx.delete(s.tradeVocab).where(and(eq(s.tradeVocab.tradeId, tradeId), eq(s.tradeVocab.kind, l.kind)));
      if (ids.length) await tx.insert(s.tradeVocab).values(ids.map((itemId) => ({ tradeId, itemId, kind: l.kind })));
    }

    if (n && !(base.notes && sameSet(base.notes.tags.map((x) => x.toLowerCase()), n.tags.map((x) => x.toLowerCase())))) {
      // tags: trimmed, de-duplicated case-insensitively, existing tags reused
      const names: string[] = [];
      for (const t of n.tags.map((x) => x.trim()).filter(Boolean)) {
        if (!names.some((x) => x.toLowerCase() === t.toLowerCase())) names.push(t); // first spelling wins
      }
      const tagIds: string[] = [];
      for (const name of names) {
        const found = await tx.query.tags.findFirst({ where: sql`lower(${s.tags.name}) = ${name.toLowerCase()}` });
        if (found) tagIds.push(found.id);
        else tagIds.push((await tx.insert(s.tags).values({ name }).returning({ id: s.tags.id }))[0].id);
      }
      await tx.delete(s.tradeTags).where(eq(s.tradeTags.tradeId, tradeId));
      if (tagIds.length) await tx.insert(s.tradeTags).values(tagIds.map((tagId) => ({ tradeId, tagId })));
    }

    const kinds: ("tp" | "entry")[] = [...(partialsChanged ? (["tp"] as const) : []), ...(manual ? (["entry"] as const) : [])];
    if (kinds.length) await tx.delete(s.tradePartials).where(and(eq(s.tradePartials.tradeId, tradeId), inArray(s.tradePartials.kind, kinds)));
    const partialRows = [
      ...(partialsChanged ? input.tpPartials : []).map((p, i) => ({ tradeId, kind: "tp" as const, price: p.price, pct: p.pct, sort: i })),
      ...(manual && input.manual ? input.manual.dca.map((d, i) => ({ tradeId, kind: "entry" as const, price: d.price, sizeUnits: d.size, sort: i })) : []),
    ];
    if (partialRows.length) await tx.insert(s.tradePartials).values(partialRows);
  });
  return { ok: true, savedAt: now };
}

/** Full save (all tabs). `saveTradeBasic` is kept as the original name. */
export const saveTrade = saveTradeBasic;

export async function createStrategy(db: DB, label: string): Promise<string> {
  const clean = z.string().trim().min(1).max(120).parse(label);
  const existing = await db.query.vocabItems.findFirst({
    where: and(eq(s.vocabItems.kind, "strategy"), sql`lower(${s.vocabItems.label}) = lower(${clean})`),
  });
  if (existing) {
    if (existing.archived) await db.update(s.vocabItems).set({ archived: false }).where(eq(s.vocabItems.id, existing.id));
    return existing.id;
  }
  const [row] = await db
    .select({ n: sql<number>`coalesce(max(${s.vocabItems.sort}), -1) + 1` })
    .from(s.vocabItems)
    .where(eq(s.vocabItems.kind, "strategy"));
  const [ins] = await db
    .insert(s.vocabItems)
    .values({ kind: "strategy", label: clean, sort: Number(row?.n ?? 0) })
    .returning({ id: s.vocabItems.id });
  return ins.id;
}
