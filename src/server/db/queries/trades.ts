/**
 * Trades list / notes / search queries for the Trades page and ⌘K.
 * Scoped to one account, or several in the Combined view (AccountScope), and always excludes soft-deleted and
 * superseded trades.
 */
import { and, asc, desc, eq, gte, isNull, lt, or, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { BE_MIN_USD, BE_NOTIONAL_FRACTION } from "../../../lib/outcome";
import { MISSING_KINDS, type MissingKind } from "../../../lib/missing";
import { dayBoundsLocal, periodRange } from "../../../lib/periods";
import { PAGE_SIZE, type TradeFilters } from "../../trades/filters";
import { parseSearch } from "../../../lib/search";
import { type Floor, journalFloor, SINCE_START } from "../../../lib/journal-start";
import { accountIn, type AccountScope, type PerAccount, perAccountSql, scopeIds, valueFor } from "./scope";
import { BE_TRIGGER_R, GAVE_BACK_R } from "../../../lib/breakeven";
import { STOP_BE_PCT } from "../../../lib/stop-moves";
import {
  A_TIER_CRITERIA,
  A_TIER_LABEL,
  ENTRY_APPROACH_LABEL,
  keysMatching,
  MIN_RR,
  ORDER_TYPE_LABEL,
  RULE_BREAK_LABEL,
  setupTier,
  TRADE_STYLE_LABEL,
} from "../../../lib/criteria";
import type { DB } from "../client";
import * as s from "../schema";

const t = s.trades;
const j = s.tradeJournal;
const strategy = alias(s.vocabItems, "strategy");

/** R = net / (|entry − stop| × size); null without a stop. Mirrors rMultiple() in src/lib/outcome.ts. */
export const rExpr = sql<number | null>`case when ${j.stopLoss} is not null and ${t.avgEntry} is not null
  and abs(${t.avgEntry} - ${j.stopLoss}) * ${t.sizeUnits} > 0
  then ${t.netPnl} / (abs(${t.avgEntry} - ${j.stopLoss}) * ${t.sizeUnits}) end`;

/** Breakeven band, mirrors beBand(). (SQLite's 2-arg max() is scalar; Postgres would use greatest().) */
const band = sql`max(${sql.raw(String(BE_MIN_USD))}, abs(coalesce(${t.notionalUsd}, 0)) * ${sql.raw(String(BE_NOTIONAL_FRACTION))})`;

/** Order type the first entry fill implies (taker → market, maker → limit); null without fills (manual, cTrader). */
export const detectedOrderExpr = sql<"limit" | "market" | null>`(select case when f.crossed then 'market' else 'limit' end
  from ${s.tradeFills} tf join ${s.fills} f on f.wallet_id = tf.wallet_id and f.tid = tf.tid
  where tf.trade_id = ${t.id} and tf.role = 'entry' order by tf.time, tf.tid limit 1)`;
/** Your order type, else the fills' */
export const orderTypeExpr = sql<"limit" | "market" | null>`coalesce(${j.orderType}, ${detectedOrderExpr})`;
const sgn = sql`(case when ${t.direction} = 'long' then 1 else -1 end)`;
/** 2R minimum: your answer, else planned reward:risk ≥ 2 from entry, stop and target (mirrors autoTwoR) */
export const twoRExpr = sql<number | null>`coalesce(${j.twoROk}, case when ${j.stopLoss} is not null
  and ${j.takeProfit} is not null and ${t.avgEntry} is not null and (${t.avgEntry} - ${j.stopLoss}) * ${sgn} > 0
  then (${j.takeProfit} - ${t.avgEntry}) / (${t.avgEntry} - ${j.stopLoss}) >= ${sql.raw(String(MIN_RR - 1e-9))} end)`;
/** Stop loss set: your answer, else whether the trade has a stop */
export const stopSetExpr = sql<number>`coalesce(${j.stopSet}, ${j.stopLoss} is not null)`;

/** How many of the A Tier Criteria are ticked: known keys only, each once (as cleanKeys() counts them); 0 without a
 *  journal row */
export const criteriaCountExpr = sql<number>`(select count(distinct je.value) from json_each(coalesce(${j.aTierCriteria}, '[]')) je
  where je.value in ${sql`(${sql.join(A_TIER_CRITERIA.map((k) => sql`${k}`), sql`, `)})`})`;

/** Settings key, per account: when you first saved one of its trades with A Tier Criteria ticked (UTC ms). */
export const criteriaSinceKey = (accountId: string) => `criteria_since:${accountId}`;

/** When you started ticking criteria (null = never). Trades opened before it with none ticked aren't assessed; see
 *  setupTier() in src/lib/criteria.ts. It's the moment of that first save, so ticking an old trade later moves nothing. */
export async function criteriaSince(db: DB, accountId: string): Promise<number | null> {
  const row = await db.query.settings.findFirst({ where: eq(s.settings.key, criteriaSinceKey(accountId)) });
  return typeof row?.value === "number" ? row.value : null;
}

/** criteriaSince for a scope: one value for one account, a value per account in Combined. */
export async function criteriaSinceFor(db: DB, scope: AccountScope): Promise<PerAccount<number | null>> {
  if (typeof scope === "string") return criteriaSince(db, scope);
  const ids = scopeIds(scope);
  const vals = await Promise.all(ids.map((id) => criteriaSince(db, id)));
  return Object.fromEntries(ids.map((id, i) => [id, vals[i]]));
}

/** Record that you've started ticking criteria (once; later calls change nothing). */
export async function markCriteriaStarted(db: Pick<DB, "insert">, accountId: string, now: number) {
  await db.insert(s.settings).values({ key: criteriaSinceKey(accountId), value: now }).onConflictDoNothing();
}

/** setupTier() in SQL, for the tier filter */
function tierExpr(since: PerAccount<number | null>): SQL {
  const at = perAccountSql(since, t.accountId);
  const after = since === null ? sql`0` : sql`(${at} is not null and (${t.entryTime} is null or ${t.entryTime} >= ${at}))`;
  return sql`(case when ${criteriaCountExpr} >= 3 then 'a_plus' when ${criteriaCountExpr} = 2 then 'a'
    when ${criteriaCountExpr} = 1 then 'not_a' when ${after} then 'not_a' else 'unassessed' end)`;
}

/** Null or only whitespace (spaces, tabs, newlines), like JS trim() === "" */
export const blankExpr = (col: SQLWrapper) =>
  sql`trim(coalesce(${col}, ''), ' ' || char(9) || char(10) || char(13)) = ''`;

/** Generational with no written thesis (thesisMissing in src/lib/criteria.ts) */
export const thesisMissingExpr = sql<number>`coalesce(${j.tradeStyle} = 'generational' and ${blankExpr(j.rationale)}, 0)`;

/** stopReachedBE() in SQL: some stop move put the stop within STOP_BE_PCT of entry, or past it on the profit side */
const stopAtBEExpr = sql`exists (select 1 from ${s.stopMoves} sm where sm.trade_id = ${t.id}
  and ((${t.avgEntry} - sm.price) / ${t.avgEntry}) * 100 * ${sgn} < ${sql.raw(String(STOP_BE_PCT))})`;
/** beMissed / gaveBack (src/lib/breakeven.ts), for the Trades filter */
function mgmtCondition(kind: "be-missed" | "gave-back"): SQL {
  return kind === "be-missed"
    ? sql`${t.status} = 'closed' and ${j.maxRReached} >= ${BE_TRIGGER_R} and ${j.stopLoss} is not null
        and coalesce(${t.avgEntry}, 0) <> 0 and not ${stopAtBEExpr}`
    : sql`${t.status} = 'closed' and ${j.maxRReached} >= ${GAVE_BACK_R} and ${t.netPnl} < -${band}
        and not (${j.stopLoss} is not null and coalesce(${t.avgEntry}, 0) <> 0 and ${stopAtBEExpr})`;
}

const inList = (keys: readonly string[]) => sql`(${sql.join(keys.map((k) => sql`${k}`), sql`, `)})`;
const jsonHasAny = (col: SQLWrapper, keys: readonly string[]) =>
  sql`exists (select 1 from json_each(${col}) je where je.value in ${inList(keys)})`;

/** One search term against your system's option labels (stored by key): criteria, trade type, reacting/predicting,
 *  order type and the rules you marked broken. */
function systemTextMatch(term: string): SQL[] {
  const c: SQL[] = [];
  const crit = keysMatching(A_TIER_LABEL, term);
  if (crit.length) c.push(jsonHasAny(j.aTierCriteria, crit));
  const style = keysMatching(TRADE_STYLE_LABEL, term);
  if (style.length) c.push(sql`${j.tradeStyle} in ${inList(style)}`);
  const approach = keysMatching(ENTRY_APPROACH_LABEL, term);
  if (approach.length) c.push(sql`${j.entryApproach} in ${inList(approach)}`);
  const order = keysMatching(ORDER_TYPE_LABEL, term);
  if (order.length) c.push(sql`${orderTypeExpr} in ${inList(order)}`);
  const broke = keysMatching(RULE_BREAK_LABEL, term);
  if (broke.length) c.push(jsonHasAny(j.rulesBroken, broke));
  return c;
}

const likePattern = (q: string) => `%${q.toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
const like = (col: SQLWrapper, p: string) => sql`lower(coalesce(${col}, '')) like ${p} escape '\\'`;

/** One search term against every text a trade carries: pair, journal notes and reflection, strategy, session, tags,
 * every linked vocab label (confluences, reasons, mistakes, checklist), exit reason and emotions, screenshot captions
 * and stop-move notes. Case folding is SQLite's (ASCII only: "über" won't find "Über"). */
function tradeTextMatch(p: string): SQL {
  return or(
    like(t.displayPair, p),
    like(t.coin, p),
    like(sql`${j.rationale}`, p),
    like(sql`${j.postNotes}`, p),
    like(sql`${j.session}`, p),
    like(sql`${strategy.label}`, p),
    sql`exists (select 1 from json_each(${j.reflection}) je where lower(je.value) like ${p} escape '\\')`,
    sql`exists (select 1 from ${s.tradeTags} tt join ${s.tags} g on g.id = tt.tag_id
      where tt.trade_id = ${t.id} and lower(g.name) like ${p} escape '\\')`,
    sql`exists (select 1 from ${s.tradeVocab} tv join ${s.vocabItems} vi on vi.id = tv.item_id
      where tv.trade_id = ${t.id} and lower(vi.label) like ${p} escape '\\')`,
    sql`exists (select 1 from ${s.vocabItems} vi where vi.id in (${j.exitReasonId}, ${j.emotionBeforeId}, ${j.emotionAfterId})
      and lower(vi.label) like ${p} escape '\\')`,
    sql`exists (select 1 from ${s.screenshots} sc where sc.trade_id = ${t.id} and lower(coalesce(sc.caption, '')) like ${p} escape '\\')`,
    sql`exists (select 1 from ${s.stopMoves} sm where sm.trade_id = ${t.id} and lower(coalesce(sm.note, '')) like ${p} escape '\\')`,
  )!;
}

const tagNames = sql<string | null>`(select group_concat(g.name, ',') from ${s.tradeTags} tt
  join ${s.tags} g on g.id = tt.tag_id where tt.trade_id = ${t.id})`;

/** Journal gaps on a closed trade (LEFT JOINed journal: no journal row = everything missing). */
export function missingCondition(kind: MissingKind): SQL {
  switch (kind) {
    case "review":
      return sql`${j.reviewedAt} is null`;
    case "stop":
      return sql`${j.stopLoss} is null`;
    case "process":
      return sql`${j.processCompliant} is null`;
    case "exit":
      return sql`${j.exitReasonId} is null`;
    case "mistakes":
      return sql`${j.rulesFollowed} in ('partial', 'no') and not exists (select 1 from ${s.tradeVocab} tv
        where tv.trade_id = ${t.id} and tv.kind = 'mistake')`;
    case "emotions":
      return sql`(${j.emotionBeforeId} is null or ${j.emotionAfterId} is null)`;
  }
}

/** Per-kind missing-context counts over closed trades that EXITED in [start, end). */
export async function missingCounts(
  db: DB,
  accountId: AccountScope,
  start: number,
  end: number,
  walletId: string | null = null,
  /** the journal start's floor: trades opened before it don't count (same rule as the stats) */
  floor: Floor = null,
) {
  const cols = Object.fromEntries(
    MISSING_KINDS.map((k) => [
      k,
      sql<number>`coalesce(sum(case when ${missingCondition(k)} then 1 else 0 end), 0)`,
    ]),
  ) as Record<MissingKind, SQL<number>>;
  const [row] = await db
    .select({ total: sql<number>`count(*)`, ...cols })
    .from(t)
    .leftJoin(j, eq(j.tradeId, t.id))
    .where(
      and(
        ...baseConditions(accountId, walletId),
        eq(t.status, "closed"),
        gte(t.exitTime, start),
        lt(t.exitTime, end),
        ...(floor === null ? [] : [floorCondition(floor, true)]),
      ),
    );
  return Object.fromEntries(Object.entries(row).map(([k, v]) => [k, Number(v ?? 0)])) as Record<
    MissingKind | "total",
    number
  >;
}

/**
 * Opened at or after the floor (per account in Combined). `closedOnly`: every trade must have an entry; otherwise
 * not-yet-closed trades without an entry stay (planned setups), as on the Trades page.
 */
function floorCondition(floor: Floor, closedOnly = false): SQL {
  const at = typeof floor === "number" ? sql`${floor}` : perAccountSql(floor as PerAccount<number | null>, t.accountId);
  const after = sql`(${at} is null or ${t.entryTime} >= ${at})`;
  return closedOnly ? after : or(sql`(${at} is not null and ${t.entryTime} is null and ${t.status} <> 'closed')`, after)!;
}

function baseConditions(accountId: AccountScope, walletId: string | null = null): SQL[] {
  return [
    accountIn(t.accountId, accountId),
    ...(walletId ? [eq(t.walletId, walletId)] : []),
    isNull(t.deletedAt),
    sql`coalesce(json_extract(${t.flags}, '$.superseded'), 0) = 0`,
  ];
}

/** All non-tab filter conditions. `journalStart`: the account's floor (see src/lib/journal-start.ts); it's ignored
 *  only when the filter asks for All time (dates combine with it). Planned trades (no entry yet) are kept. */
function filterConditions(
  f: TradeFilters,
  tz: string,
  now: number,
  journalStart: Floor = null,
  since: PerAccount<number | null> = null,
): SQL[] {
  const c: SQL[] = [];
  if (f.tier) c.push(sql`${tierExpr(since)} = ${f.tier}`);
  if (f.mgmt) c.push(mgmtCondition(f.mgmt));
  if (f.thesis) c.push(sql`${thesisMissingExpr} = 1`);
  if (f.inPrep) c.push(f.inPrep === "unmarked" ? sql`${j.inPrep} is null` : eq(j.inPrep, f.inPrep === "yes"));
  const floor = journalFloor(journalStart, f.period ?? SINCE_START);
  // same rule as the stats (fromFloor): opened at or after the floor; only not-yet-closed trades without an entry stay
  if (floor !== null) c.push(floorCondition(floor));
  if (f.pair) c.push(eq(t.coin, f.pair));
  if (f.dir) c.push(eq(t.direction, f.dir));
  if (f.strategy) c.push(eq(j.strategyId, f.strategy));
  if (f.tstyle) c.push(eq(j.setupStyleId, f.tstyle));
  if (f.fib) c.push(f.fib === "unset" ? isNull(j.fibLevelId) : eq(j.fibLevelId, f.fib));
  if (f.grade) c.push(eq(j.grade, f.grade));
  if (f.session) c.push(eq(j.session, f.session));
  if (f.type) c.push(eq(j.tradeType, f.type));
  if (f.crit) c.push(jsonHasAny(j.aTierCriteria, [f.crit]));
  if (f.style) c.push(eq(j.tradeStyle, f.style));
  if (f.approach) c.push(eq(j.entryApproach, f.approach));
  if (f.order) c.push(sql`${orderTypeExpr} = ${f.order}`);
  if (f.broke) c.push(jsonHasAny(j.rulesBroken, [f.broke]));
  if (f.twoR) c.push(sql`${twoRExpr} = ${f.twoR === "yes" ? 1 : 0}`);
  if (f.stopSet) c.push(sql`${stopSetExpr} = ${f.stopSet === "yes" ? 1 : 0}`);
  if (f.sizing) c.push(eq(j.sizingOk, f.sizing === "yes"));
  if (f.period) {
    const r = periodRange(f.period, now, tz);
    if (r.from !== null) c.push(gte(t.entryTime, r.from));
  }
  const dateCol = f.dateBy === "exit" ? t.exitTime : t.entryTime;
  if (f.from) {
    const b = dayBoundsLocal(f.from, tz);
    if (b) c.push(gte(dateCol, b.start));
  }
  if (f.to) {
    const b = dayBoundsLocal(f.to, tz);
    if (b) c.push(lt(dateCol, b.end));
  }
  if (f.outcome) {
    c.push(eq(t.status, "closed"));
    if (f.outcome === "win") c.push(sql`${t.netPnl} > ${band}`);
    if (f.outcome === "loss") c.push(sql`${t.netPnl} < -${band}`);
    if (f.outcome === "be") c.push(sql`abs(${t.netPnl}) <= ${band}`);
  }
  if (f.missing) c.push(eq(t.status, "closed"), missingCondition(f.missing));
  if (f.minR !== undefined) c.push(sql`${rExpr} >= ${f.minR}`);
  if (f.maxR !== undefined) c.push(sql`${rExpr} <= ${f.maxR}`);
  // full-text: every term must appear in some field (see src/lib/search.ts)
  for (const term of parseSearch(f.q)) c.push(or(tradeTextMatch(likePattern(term)), ...systemTextMatch(term))!);
  return c;
}

const tabCondition = (tab: TradeFilters["tab"]): SQL[] =>
  tab === "planned" || tab === "open" || tab === "closed" ? [eq(t.status, tab)] : [];

export type TradeRow = Awaited<ReturnType<typeof listTrades>>["rows"][number];

export async function listTrades(
  db: DB,
  accountId: AccountScope,
  f: TradeFilters,
  opts: { tz: string; now?: number; walletId?: string | null; journalStart?: Floor },
) {
  const now = opts.now ?? Date.now();
  const since = await criteriaSinceFor(db, accountId);
  const common = [
    ...baseConditions(accountId, opts.walletId ?? null),
    ...filterConditions(f, opts.tz, now, opts.journalStart ?? null, since),
  ];
  const from = () =>
    db
      .select({
        id: t.id,
        accountId: t.accountId,
        source: t.source,
        walletId: t.walletId,
        coin: t.coin,
        displayPair: t.displayPair,
        marketType: t.marketType,
        direction: t.direction,
        status: t.status,
        avgEntry: t.avgEntry,
        avgExit: t.avgExit,
        sizeUnits: t.sizeUnits,
        notionalUsd: t.notionalUsd,
        grossPnl: t.grossPnl,
        fees: t.fees,
        funding: t.funding,
        netPnl: t.netPnl,
        returnPct: t.returnPct,
        entryTime: t.entryTime,
        exitTime: t.exitTime,
        durationMs: t.durationMs,
        fillCount: t.fillCount,
        leverage: t.leverage,
        flags: t.flags,
        stopLoss: j.stopLoss,
        takeProfit: j.takeProfit,
        grade: j.grade,
        session: j.session,
        tradeType: j.tradeType,
        entryTimeframe: j.entryTimeframe,
        timeframeClass: j.timeframeClass,
        rationale: j.rationale,
        postNotes: j.postNotes,
        reflection: j.reflection,
        manualEntry: j.manualEntry,
        reviewedAt: j.reviewedAt,
        strategyLabel: strategy.label,
        tags: tagNames,
        r: rExpr,
        criteriaCount: criteriaCountExpr,
        inPrep: j.inPrep,
        thesisMissing: thesisMissingExpr,
      })
      .from(t)
      .leftJoin(j, eq(j.tradeId, t.id))
      .leftJoin(strategy, eq(strategy.id, j.strategyId));

  const where = and(...common, ...tabCondition(f.tab));
  const page = f.page;
  const [rows, totalRow, statusCounts] = await Promise.all([
    from()
      .where(where)
      .orderBy(desc(sql`coalesce(${t.entryTime}, ${t.createdAt})`), desc(t.id))
      .limit(PAGE_SIZE)
      .offset((page - 1) * PAGE_SIZE),
    db
      .select({ n: sql<number>`count(*)` })
      .from(t)
      .leftJoin(j, eq(j.tradeId, t.id))
      .leftJoin(strategy, eq(strategy.id, j.strategyId))
      .where(where),
    db
      .select({ status: t.status, n: sql<number>`count(*)` })
      .from(t)
      .leftJoin(j, eq(j.tradeId, t.id))
      .leftJoin(strategy, eq(strategy.id, j.strategyId))
      .where(and(...common))
      .groupBy(t.status),
  ]);
  const by = Object.fromEntries(statusCounts.map((r) => [r.status, Number(r.n)]));
  return {
    rows: rows.map(({ criteriaCount, thesisMissing, ...r }) => ({
      ...r,
      thesisMissing: !!thesisMissing,
      tags: r.tags ? r.tags.split(",").sort() : [],
      tier: setupTier(Number(criteriaCount ?? 0), r.entryTime, valueFor(since, r.accountId, null)),
    })),
    total: Number(totalRow[0]?.n ?? 0),
    page,
    pageSize: PAGE_SIZE,
    counts: {
      all: (by.planned ?? 0) + (by.open ?? 0) + (by.closed ?? 0),
      planned: by.planned ?? 0,
      open: by.open ?? 0,
      closed: by.closed ?? 0,
    },
  };
}

/** Every trade id the filters match (all pages, current tab), newest first, for "select all matching". */
export async function matchingTradeIds(
  db: DB,
  accountId: AccountScope,
  f: TradeFilters,
  opts: { tz: string; now?: number; walletId?: string | null; limit: number; journalStart?: Floor },
) {
  const since = await criteriaSinceFor(db, accountId);
  const rows = await db
    .select({ id: t.id })
    .from(t)
    .leftJoin(j, eq(j.tradeId, t.id))
    .leftJoin(strategy, eq(strategy.id, j.strategyId))
    .where(
      and(
        ...baseConditions(accountId, opts.walletId ?? null),
        ...filterConditions(f, opts.tz, opts.now ?? Date.now(), opts.journalStart ?? null, since),
        ...tabCondition(f.tab),
      ),
    )
    .orderBy(desc(sql`coalesce(${t.entryTime}, ${t.createdAt})`), desc(t.id))
    .limit(opts.limit);
  return rows.map((r) => r.id);
}

export async function listNotes(db: DB, accountId: AccountScope, f: Pick<TradeFilters, "q" | "page">) {
  const n = s.notes;
  const c: SQL[] = [or(accountIn(n.accountId, accountId), isNull(n.accountId))!];
  for (const term of parseSearch(f.q)) {
    const p = likePattern(term);
    c.push(or(like(sql`${n.title}`, p), like(sql`${n.body}`, p))!);
  }
  const page = f.page ?? 1;
  const [rows, total] = await Promise.all([
    db
      .select()
      .from(n)
      .where(and(...c))
      .orderBy(desc(n.date), desc(n.createdAt))
      .limit(PAGE_SIZE)
      .offset((page - 1) * PAGE_SIZE),
    db
      .select({ n: sql<number>`count(*)` })
      .from(n)
      .where(and(...c)),
  ]);
  return { rows, total: Number(total[0]?.n ?? 0), page, pageSize: PAGE_SIZE };
}

export async function countNotes(db: DB, accountId: AccountScope, q?: string) {
  return (await listNotes(db, accountId, { q, page: 1 })).total;
}

/** Options for the filter panel, from the account's own data. */
export async function filterOptions(db: DB, accountId: AccountScope, walletId: string | null = null) {
  const [pairs, strategies, setupStyles, fibLevels] = await Promise.all([
    db
      .selectDistinct({ coin: t.coin, displayPair: t.displayPair })
      .from(t)
      .where(and(...baseConditions(accountId, walletId)))
      .orderBy(asc(t.displayPair)),
    db
      .select({ id: s.vocabItems.id, label: s.vocabItems.label })
      .from(s.vocabItems)
      .where(and(eq(s.vocabItems.kind, "strategy"), eq(s.vocabItems.archived, false)))
      .orderBy(asc(s.vocabItems.sort)),
    db
      .select({ id: s.vocabItems.id, label: s.vocabItems.label })
      .from(s.vocabItems)
      .where(eq(s.vocabItems.kind, "setup_style"))
      .orderBy(asc(s.vocabItems.sort)),
    db
      .select({ id: s.vocabItems.id, label: s.vocabItems.label })
      .from(s.vocabItems)
      .where(eq(s.vocabItems.kind, "fib_level"))
      .orderBy(asc(s.vocabItems.sort)),
  ]);
  return { pairs, strategies, setupStyles, fibLevels };
}

/** ⌘K live results. */
export async function searchEverything(
  db: DB,
  accountId: AccountScope,
  q: string,
  opts: { tz: string; walletId?: string | null },
) {
  if (!q.trim()) return { trades: [], notes: [] };
  const base = { tab: "all" as const, page: 1, q };
  const [tr, no] = await Promise.all([
    listTrades(db, accountId, base, { tz: opts.tz, walletId: opts.walletId ?? null }),
    listNotes(db, accountId, { q, page: 1 }),
  ]);
  return {
    trades: tr.rows.slice(0, 6).map((r) => ({
      id: r.id,
      displayPair: r.displayPair,
      direction: r.direction,
      status: r.status,
      entryTime: r.entryTime,
      netPnl: r.netPnl,
    })),
    notes: no.rows.slice(0, 3).map((r) => ({ id: r.id, title: r.title, date: r.date })),
  };
}
