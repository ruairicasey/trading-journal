import { beforeAll, beforeEach, describe, expect, test } from "vitest";
import { eq } from "drizzle-orm";
import { useTempDb } from "./helpers/db";
import { getDb } from "@/server/db/client";
import { runMigrations, seedDefaults } from "@/server/db/bootstrap";
import * as s from "@/server/db/schema";
import { insertFills, rebuildTrades } from "@/server/reconstruct/persist";
import { loadTradeForEdit, saveTradeBasic, type BasicInput, type SystemFields } from "@/server/trades/journal";
import { saveTradeReview, type ReviewFields } from "@/server/trades/review";
import { listTrades } from "@/server/db/queries/trades";
import { analyticsTrades } from "@/server/db/queries/analytics";
import { parseFilters } from "@/server/trades/filters";
import { setupBreakdowns } from "@/lib/analytics/setup";
import { riskBreakdowns } from "@/lib/analytics/risk";
import {
  autoTwoR,
  cleanKeys,
  impliedBreaks,
  keysMatching,
  plannedRR,
  RULE_BREAKS,
  rulesConflicts,
  systemFilterLabel,
  gateCompliance,
  setupTier,
  thesisMissing,
  TRADE_STYLE_LABEL,
} from "@/lib/criteria";
import { DEMO_WALLET, resetTids, sim } from "./fixtures/fills";
import { savePrep, tradesOnDay } from "@/server/prep/prep";
import { emptyPrep } from "@/lib/prep";
import { dayBoundsLocal, localDateKey } from "@/lib/periods";

describe("criteria helpers", () => {
  test("2R minimum from entry, stop and target", () => {
    expect(plannedRR("long", 100, 95, 110)).toBe(2);
    expect(autoTwoR(plannedRR("long", 100, 95, 110))).toBe(true);
    expect(autoTwoR(plannedRR("short", 100, 105, 91))).toBe(false); // 1.8R
    expect(autoTwoR(plannedRR("long", 100, null, 110))).toBeNull();
    expect(autoTwoR(plannedRR("long", 100, 105, 110))).toBeNull(); // stop on the wrong side
    // float noise just under 2 still counts
    expect(autoTwoR(plannedRR("long", 0.3, 0.2, 0.5))).toBe(true);
  });

  test("No answers imply broken rules; Yes with a break is flagged, never changed", () => {
    expect(impliedBreaks({ twoR: false, stopSet: true, sizingOk: false })).toEqual(["two_r", "sizing"]);
    expect(impliedBreaks({ twoR: null, stopSet: null, sizingOk: null })).toEqual([]);
    const base = { rulesBroken: [], twoR: true, stopSet: true, sizingOk: true } as const;
    expect(rulesConflicts({ ...base, rulesFollowed: "yes" })).toEqual([]);
    expect(rulesConflicts({ ...base, rulesFollowed: "yes", stopSet: false })).toEqual(["Stop Loss"]);
    expect(rulesConflicts({ ...base, rulesFollowed: "yes", rulesBroken: ["a_tier_setup"] })).toEqual([
      "A Tier Setup (at least 2 criteria)",
    ]);
    expect(rulesConflicts({ ...base, rulesFollowed: "partial", rulesBroken: ["sizing"] })).toEqual([]);
  });

  test("search keys, cleaning and filter labels", () => {
    expect(keysMatching(TRADE_STYLE_LABEL, "SWING")).toEqual(["htf_swing"]);
    expect(cleanKeys(RULE_BREAKS, ["sizing", "gone", "two_r", "sizing"])).toEqual(["two_r", "sizing"]);
    expect(systemFilterLabel("broke", "sizing")).toBe("Broke: Sizing");
    expect(systemFilterLabel("twoR", "no")).toBe("2R minimum: No");
    expect(systemFilterLabel("crit", "hvb")).toBe("HVBs (legacy, timeframe not recorded)");
    expect(systemFilterLabel("crit", "hvb_1h")).toBe("1H+ HVB at the level");
    expect(systemFilterLabel("grade", "A")).toBeNull();
  });
});

describe("Generational thesis gate", () => {
  test("missing only for Generational with a blank rationale; Yes reads as Partial and process as No", () => {
    expect(thesisMissing("generational", null)).toBe(true);
    expect(thesisMissing("generational", "   \n")).toBe(true);
    expect(thesisMissing("generational", "BTC to 250k on the cycle")).toBe(false);
    expect(thesisMissing("mtf", null)).toBe(false);
    expect(gateCompliance({ rulesFollowed: "yes", processCompliant: true }, true)).toEqual({ rulesFollowed: "partial", processCompliant: false });
    expect(gateCompliance({ rulesFollowed: "no", processCompliant: null }, true)).toEqual({ rulesFollowed: "no", processCompliant: null });
    expect(gateCompliance({ rulesFollowed: "yes", processCompliant: true }, false)).toEqual({ rulesFollowed: "yes", processCompliant: true });
  });
});

describe("setup tier", () => {
  test("3+ is A+, 2 is A, 1 is not A tier; none is not assessed before you started ticking", () => {
    expect(setupTier(4, 100, null)).toBe("a_plus");
    expect(setupTier(3, 100, 500)).toBe("a_plus");
    expect(setupTier(2, 100, 500)).toBe("a");
    expect(setupTier(1, 100, 500)).toBe("not_a");
    expect(setupTier(0, 100, null)).toBe("unassessed");
    expect(setupTier(0, 499, 500)).toBe("unassessed");
    expect(setupTier(0, 500, 500)).toBe("not_a");
    expect(setupTier(0, null, 500)).toBe("not_a"); // planned, not entered yet
  });
});

describe("criteria on trades", () => {
  let accountId: string;
  let walletId: string;
  const TZ = "Australia/Melbourne";

  beforeAll(async () => {
    useTempDb();
    const db = getDb();
    await runMigrations(db);
    await seedDefaults(db);
    accountId = (await db.select().from(s.accounts))[0].id;
  });

  beforeEach(async () => {
    resetTids();
    const db = getDb();
    for (const t of [s.tradePartials, s.tradeVocab, s.tradeJournal, s.tradeFills, s.trades, s.fills, s.wallets]) await db.delete(t);
    [{ id: walletId }] = await db.insert(s.wallets).values({ accountId, address: DEMO_WALLET }).returning({ id: s.wallets.id });
  });

  const base = (over: Partial<BasicInput> = {}): BasicInput => ({
    accountId,
    strategyId: null,
    stopLoss: null,
    takeProfit: null,
    sizeMode: "position",
    plannedRiskUsd: null,
    leverageOverride: null,
    session: null,
    tradeType: null,
    feeOverride: null,
    checklist: [],
    tpPartials: [],
    ...over,
  });
  const none: SystemFields = {
    aTierCriteria: [],
    tradeStyle: null,
    entryApproach: null,
    orderType: null,
    rulesBroken: [],
    twoROk: null,
    stopSet: null,
    sizingOk: null,
    inPrep: null,
    prepSetup: null,
    prepSetupId: null,
    traderIds: [],
    entryTriggerId: null,
    setupStyleId: null,
    fibLevelId: null,
  };

  /** two closed BTC longs: the first opened with a maker (limit) fill, the second with a taker (market) fill */
  async function twoTrades() {
    const db = getDb();
    await insertFills(db, walletId, [
      ...sim("BTC").buy("0.5", 60000, 0, { fee: "-0.5" }).sell("0.5", 61000, 30).fills,
      ...sim("BTC").buy("0.5", 60000, 60).sell("0.5", 59000, 90).fills,
    ]);
    await rebuildTrades(db, { walletId, accountId });
    const rows = await db.select().from(s.trades).orderBy(s.trades.entryTime);
    return rows.map((r) => r.id);
  }
  const ids = async (p: Record<string, string>) =>
    (await listTrades(getDb(), accountId, parseFilters(p), { tz: TZ })).rows.map((r) => r.id).sort();

  test("a retired criterion stays on a trade that has it, counts, and can't be ticked on another", async () => {
    const db = getDb();
    const [x, y] = await twoTrades();
    await db.insert(s.tradeJournal).values({ tradeId: x, aTierCriteria: ["sr", "hvb"] }).onConflictDoUpdate({ target: s.tradeJournal.tradeId, set: { aTierCriteria: ["sr", "hvb"] } });
    const kept = await loadTradeForEdit(db, accountId, x);
    expect(kept!.system.aTierCriteria).toEqual(["sr", "hvb"]);
    // a save that only adds Daily EMAs keeps both retired ones (3 = A+)
    await saveTradeBasic(db, accountId, x, { ...base(), system: { ...kept!.system, aTierCriteria: ["sr", "hvb", "daily_ema"] } }, { system: kept!.system });
    expect((await db.query.tradeJournal.findFirst({ where: eq(s.tradeJournal.tradeId, x) }))!.aTierCriteria).toEqual(["sr", "hvb", "daily_ema"]);
    // another trade can't get a retired one
    await saveTradeBasic(db, accountId, y, { ...base(), system: { ...none, aTierCriteria: ["sr", "hvb", "daily_ema"] } });
    expect((await db.query.tradeJournal.findFirst({ where: eq(s.tradeJournal.tradeId, y) }))!.aTierCriteria).toEqual(["daily_ema"]);
  });

  test("saves and loads; order type from the first entry fill; an older client leaves them alone", async () => {
    const db = getDb();
    const [limitTrade, marketTrade] = await twoTrades();
    const sys: SystemFields = {
      ...none,
      aTierCriteria: ["weekly_ema", "key_level", "weekly_ema"],
      tradeStyle: "mtf",
      entryApproach: "reacting",
      rulesBroken: ["sizing"],
      sizingOk: false,
    };
    expect((await saveTradeBasic(db, accountId, limitTrade, { ...base(), system: sys })).ok).toBe(true);
    const loaded = (await loadTradeForEdit(db, accountId, limitTrade))!;
    expect(loaded.system).toEqual({ ...sys, aTierCriteria: ["key_level", "weekly_ema"] }); // list order, no repeats
    expect(loaded.detectedOrderType).toBe("limit");
    expect((await loadTradeForEdit(db, accountId, marketTrade))!.detectedOrderType).toBe("market");
    // a save without `system` (an older page) keeps what's stored
    await saveTradeBasic(db, accountId, limitTrade, base({ session: "London" }));
    expect((await loadTradeForEdit(db, accountId, limitTrade))!.system.tradeStyle).toBe("mtf");
  });

  test("filters, search and breakdowns use your answer, else the auto value", async () => {
    const db = getDb();
    const [a, b] = await twoTrades();
    // a: 2R planned (stop 59500, target 61000), criteria, generational; b: 1R planned, no stop answer → auto "has stop"
    await saveTradeBasic(db, accountId, a, {
      ...base({ stopLoss: 59500, takeProfit: 61000 }),
      system: { ...none, aTierCriteria: ["hvb_1h", "trader"], tradeStyle: "generational" },
    });
    await saveTradeBasic(db, accountId, b, {
      ...base({ stopLoss: 59000, takeProfit: 61000 }),
      system: { ...none, orderType: "limit", rulesBroken: ["two_r"], sizingOk: true },
    });
    expect(await ids({ twoR: "yes" })).toEqual([a]);
    expect(await ids({ twoR: "no" })).toEqual([b]);
    expect(await ids({ stopSet: "yes" })).toEqual([a, b].sort());
    expect(await ids({ crit: "hvb_1h" })).toEqual([a]);
    expect(await ids({ style: "generational" })).toEqual([a]);
    expect(await ids({ order: "limit" })).toEqual([a, b].sort()); // a from its maker fill, b your answer
    expect(await ids({ broke: "two_r" })).toEqual([b]);
    expect(await ids({ sizing: "yes" })).toEqual([b]);
    expect(await ids({ q: "1H+ HVB" })).toEqual([a]);
    expect(await ids({ q: "generational" })).toEqual([a]);
    expect(await ids({ q: "2R minimum" })).toEqual([b]);

    // overriding the auto value
    await saveTradeBasic(db, accountId, a, {
      ...base({ stopLoss: 59500, takeProfit: 61000 }),
      system: { ...none, aTierCriteria: ["hvb_1h", "trader"], tradeStyle: "generational", twoROk: false, stopSet: false },
    });
    expect(await ids({ twoR: "no" })).toEqual([a, b].sort());
    expect(await ids({ stopSet: "no" })).toEqual([a]);

    const trades = await analyticsTrades(db, accountId);
    const setup = setupBreakdowns(trades, { minN: 1 });
    expect(setup["a-tier"].buckets.map((x) => [x.key, x.n])).toEqual([["hvb_1h", 1], ["trader", 1]]);
    expect(setup["a-tier-count"].buckets.map((x) => [x.key, x.n])).toEqual([["0", 1], ["2", 1]]);
    expect(setup["order-type"].buckets.map((x) => [x.key, x.n])).toEqual([["limit", 2]]);
    const risk = riskBreakdowns(trades, { minN: 1 }).breakdowns;
    expect(risk["two-r"].buckets.map((x) => [x.key, x.n])).toEqual([["no", 2]]);
    expect(risk["stop-set"].buckets.map((x) => [x.key, x.n])).toEqual([["yes", 1], ["no", 1]]);
    expect(risk["rule-broken"].buckets.map((x) => [x.key, x.n])).toEqual([["two_r", 1], ["__none", 1]]);
    // single-answer breakdowns add up to the total in count and net
    for (const bd of [setup.style, setup.approach, setup["order-type"], setup["a-tier-count"], risk["two-r"], risk["stop-set"], risk.sizing]) {
      expect(bd.buckets.reduce((n, x) => n + x.n, 0)).toBe(trades.length);
      expect(bd.buckets.reduce((n, x) => n + x.net, 0)).toBeCloseTo(trades.reduce((n, t) => n + t.netPnl, 0), 6);
    }
  });

  test("entry trigger: saved from the list only; an unknown id keeps what's stored; an older page leaves it; review strips a new retired criterion", async () => {
    const db = getDb();
    const [a] = await twoTrades();
    const triggers = await db.select().from(s.vocabItems).where(eq(s.vocabItems.kind, "entry_trigger"));
    const t1 = triggers.find((x) => x.label === "1H SFP")!.id;
    const trader = (await db.select().from(s.vocabItems).where(eq(s.vocabItems.kind, "trader")))[0].id;
    await saveTradeBasic(db, accountId, a, { ...base(), system: { ...none, entryTriggerId: t1 } });
    const j = async () => (await db.query.tradeJournal.findFirst({ where: eq(s.tradeJournal.tradeId, a) }))!;
    expect((await j()).entryTriggerId).toBe(t1);
    // an id that isn't on the Entry triggers list (made up, or another list's) keeps the stored one
    await saveTradeBasic(db, accountId, a, { ...base(), system: { ...none, entryTriggerId: trader } }, { stopLoss: null, takeProfit: null, tpPartials: [], system: { ...none, entryTriggerId: t1 } });
    expect((await j()).entryTriggerId).toBe(t1);
    // an older page (no entryTriggerId in either) changes nothing
    await saveTradeBasic(db, accountId, a, { ...base(), system: { ...none, entryTriggerId: null, tradeStyle: "mtf" } }, { stopLoss: null, takeProfit: null, tpPartials: [], system: { ...none, entryTriggerId: null } });
    expect(await j()).toMatchObject({ entryTriggerId: t1, tradeStyle: "mtf" });
    // the review flow: a retired criterion the trade doesn't have is taken out; an unknown trigger keeps the stored one
    const empty: ReviewFields = {
      grade: null,
      strategyId: null,
      emotionBeforeId: null,
      emotionAfterId: null,
      exitReasonId: null,
      mistakes: [],
      postNotes: null,
      rulesFollowed: null,
      rulesCheck: null,
    };
    const loaded = { ...none, tradeStyle: "mtf" as const, entryTriggerId: t1 };
    await saveTradeReview(db, accountId, a, { ...empty, system: { ...loaded, aTierCriteria: ["sr", "key_level"], entryTriggerId: "nope" } }, { ...empty, system: loaded });
    expect(await j()).toMatchObject({ aTierCriteria: ["key_level"], entryTriggerId: t1 });
  });

  test("review flow writes only the system fields you changed", async () => {
    const db = getDb();
    const [a] = await twoTrades();
    await saveTradeBasic(db, accountId, a, { ...base(), system: { ...none, tradeStyle: "scalp", sizingOk: true } });
    const empty: ReviewFields = {
      grade: null,
      strategyId: null,
      emotionBeforeId: null,
      emotionAfterId: null,
      exitReasonId: null,
      mistakes: [],
      postNotes: null,
      rulesFollowed: null,
      rulesCheck: null,
    };
    // the flow loaded the trade before the Edit form changed trade type to scalp: base still says null
    const flowBase = { ...empty, system: none };
    const res = await saveTradeReview(db, accountId, a, { ...flowBase, system: { ...none, entryApproach: "predicting" } }, flowBase);
    expect(res.ok).toBe(true);
    const j = (await db.query.tradeJournal.findFirst({ where: eq(s.tradeJournal.tradeId, a) }))!;
    expect(j).toMatchObject({ tradeStyle: "scalp", sizingOk: true, entryApproach: "predicting" });
    // an older page (no system at all) changes none of them
    await saveTradeReview(db, accountId, a, { ...empty, grade: "B" }, empty);
    expect((await db.query.tradeJournal.findFirst({ where: eq(s.tradeJournal.tradeId, a) }))!.entryApproach).toBe("predicting");
  });

  test("a stale page writes only what it changed; list ticks made elsewhere survive", async () => {
    const db = getDb();
    const [a] = await twoTrades();
    const loaded = { ...none, aTierCriteria: ["daily_ema"] } as SystemFields;
    await saveTradeBasic(db, accountId, a, { ...base(), system: loaded });
    // elsewhere (the review flow) sets trade type and ticks HVBs
    const empty: ReviewFields = {
      grade: null,
      strategyId: null,
      emotionBeforeId: null,
      emotionAfterId: null,
      exitReasonId: null,
      mistakes: [],
      postNotes: null,
      rulesFollowed: null,
      rulesCheck: null,
    };
    await saveTradeReview(
      db,
      accountId,
      a,
      { ...empty, system: { ...loaded, tradeStyle: "scalp", aTierCriteria: ["hvb_1h", "daily_ema"] } },
      { ...empty, system: loaded },
    );
    // the Edit form, still on what it loaded, changes the stop and adds Weekly EMAs
    const res = await saveTradeBasic(
      db,
      accountId,
      a,
      { ...base({ stopLoss: 59000 }), system: { ...loaded, aTierCriteria: ["daily_ema", "weekly_ema"] } },
      { stopLoss: null, takeProfit: null, tpPartials: [], system: loaded },
    );
    expect(res.ok).toBe(true);
    const j = (await db.query.tradeJournal.findFirst({ where: eq(s.tradeJournal.tradeId, a) }))!;
    expect(j.tradeStyle).toBe("scalp");
    expect(j.aTierCriteria).toEqual(["hvb_1h", "daily_ema", "weekly_ema"]);
    // removing one keeps the others
    await saveTradeBasic(
      db,
      accountId,
      a,
      { ...base({ stopLoss: 59000 }), system: { ...loaded, aTierCriteria: [] } },
      { stopLoss: 59000, takeProfit: null, tpPartials: [], system: loaded },
    );
    expect((await db.query.tradeJournal.findFirst({ where: eq(s.tradeJournal.tradeId, a) }))!.aTierCriteria).toEqual([
      "hvb_1h",
      "weekly_ema",
    ]);
  });

  test("tier in the list, the filter and the breakdown; trades before the first ticked one aren't assessed", async () => {
    const db = getDb();
    const [older, newer] = await twoTrades();
    const list = async (p: Record<string, string> = {}) =>
      (await listTrades(db, accountId, parseFilters(p), { tz: TZ })).rows;
    // nothing ticked anywhere: nothing is assessed
    expect((await list()).map((r) => r.tier)).toEqual(["unassessed", "unassessed"]);
    // the newer trade gets 3 criteria: the older one (opened before) stays not assessed
    await saveTradeBasic(db, accountId, newer, { ...base(), system: { ...none, aTierCriteria: ["key_level", "hvb_1h", "daily_ema"] } });
    const tierOf = async (id: string) => (await list()).find((r) => r.id === id)!.tier;
    expect(await tierOf(newer)).toBe("a_plus");
    expect(await tierOf(older)).toBe("unassessed");
    expect((await list({ tier: "a_plus" })).map((r) => r.id)).toEqual([newer]);
    expect((await list({ tier: "unassessed" })).map((r) => r.id)).toEqual([older]);
    // one criterion on the older trade: it's flagged, and the newer one is unaffected
    await saveTradeBasic(db, accountId, older, { ...base(), system: { ...none, aTierCriteria: ["trader"] } });
    expect(await tierOf(older)).toBe("not_a");
    expect((await list({ tier: "not_a" })).map((r) => r.id)).toEqual([older]);
    // the breakdown agrees and adds up
    const trades = await analyticsTrades(db, accountId);
    const bd = setupBreakdowns(trades, { minN: 1 }).tier;
    expect(bd.buckets.map((b) => [b.key, b.n])).toEqual([["a_plus", 1], ["not_a", 1]]);
    expect(bd.buckets.reduce((n, b) => n + b.n, 0)).toBe(trades.length);
    // clearing every tick: the newer trade (after nothing) is not assessed again
    await saveTradeBasic(db, accountId, older, { ...base(), system: none });
    await saveTradeBasic(db, accountId, newer, { ...base(), system: none });
    expect((await list()).map((r) => r.tier)).toEqual(["unassessed", "unassessed"]);
  });

  test("the cutoff is when you started ticking: ticking an old trade later doesn't flag the ones after it", async () => {
    const db = getDb();
    const [older, newer] = await twoTrades();
    await db.delete(s.settings).where(eq(s.settings.key, `criteria_since:${accountId}`));
    const tiers = async () =>
      Object.fromEntries(
        (await listTrades(db, accountId, parseFilters({}), { tz: TZ })).rows.map((r) => [r.id, r.tier]),
      );
    // ticking one criterion on the older trade today: the newer, untouched trade stays not assessed
    await saveTradeBasic(db, accountId, older, { ...base(), system: { ...none, aTierCriteria: ["key_level"] } });
    expect(await tiers()).toEqual({ [older]: "not_a", [newer]: "unassessed" });
    const since = (await db.query.settings.findFirst({ where: eq(s.settings.key, `criteria_since:${accountId}`) }))!.value as number;
    expect(since).toBeGreaterThan(Date.now() - 60_000);
    // a later save doesn't move it
    await saveTradeBasic(db, accountId, newer, { ...base(), system: { ...none, aTierCriteria: ["key_level", "hvb_1h"] } });
    expect((await db.query.settings.findFirst({ where: eq(s.settings.key, `criteria_since:${accountId}`) }))!.value).toBe(since);
    // had you started before the newer trade opened, it would count as not A tier with nothing ticked
    const newerEntry = (await db.query.trades.findFirst({ where: eq(s.trades.id, newer) }))!.entryTime!;
    await db.update(s.settings).set({ value: newerEntry }).where(eq(s.settings.key, `criteria_since:${accountId}`));
    await saveTradeBasic(db, accountId, newer, { ...base(), system: none });
    expect(await tiers()).toEqual({ [older]: "not_a", [newer]: "not_a" });
    expect((await listTrades(db, accountId, parseFilters({ tier: "not_a" }), { tz: TZ })).total).toBe(2);
    await db.delete(s.settings).where(eq(s.settings.key, `criteria_since:${accountId}`));
  });

  test("in the prep: linked to the day's prep, normalised, filtered and broken down", async () => {
    const db = getDb();
    const [a, b] = await twoTrades();
    await db.delete(s.prepEntries);
    const ta = (await db.query.trades.findFirst({ where: eq(s.trades.id, a) }))!;
    const day = localDateKey(ta.entryTime!, "Australia/Melbourne");
    await db.insert(s.settings).values({ key: "timezone", value: "Australia/Melbourne" }).onConflictDoNothing();
    // no prep that day yet
    expect((await loadTradeForEdit(db, accountId, a))!.prep).toEqual({ date: day, exists: false, status: null, setups: [] });
    await savePrep(db, day, { ...emptyPrep(), aTierSetups: "- Long 98k reclaim\nShort 104k sweep" });
    expect((await loadTradeForEdit(db, accountId, a))!.prep).toMatchObject({ exists: true, setups: [{ id: null, label: "Long 98k reclaim" }, { id: null, label: "Short 104k sweep" }] });

    await saveTradeBasic(db, accountId, a, { ...base(), system: { ...none, inPrep: true, prepSetup: "Long 98k reclaim" } });
    // "not in prep" drops any line sent with it
    await saveTradeBasic(db, accountId, b, { ...base(), system: { ...none, inPrep: false, prepSetup: "stray" } });
    expect((await loadTradeForEdit(db, accountId, a))!.system).toMatchObject({ inPrep: true, prepSetup: "Long 98k reclaim" });
    expect((await db.query.tradeJournal.findFirst({ where: eq(s.tradeJournal.tradeId, b) }))!).toMatchObject({ inPrep: false, prepSetup: null });
    expect(await ids({ inPrep: "yes" })).toEqual([a]);
    expect(await ids({ inPrep: "no" })).toEqual([b]);
    expect(await ids({ inPrep: "unmarked" })).toEqual([]);
    const trades = await analyticsTrades(db, accountId);
    const bd = setupBreakdowns(trades, { minN: 1 })["in-prep"];
    expect(bd.buckets.map((x) => [x.key, x.n])).toEqual([["yes", 1], ["no", 1]]);
    expect(bd.buckets.reduce((n, x) => n + x.net, 0)).toBeCloseTo(trades.reduce((n, t) => n + t.netPnl, 0), 6);
    // the prep page's list of that day's trades
    const bounds = dayBoundsLocal(day, "Australia/Melbourne")!;
    const onDay = await tradesOnDay(db, accountId, bounds.start, bounds.end);
    expect(onDay.find((x) => x.id === a)).toMatchObject({ inPrep: true, prepSetup: "Long 98k reclaim" });
    await db.delete(s.prepEntries);
  });

  test("thesis gate: list flag, filter, analytics read Yes as Partial, the stored answer is untouched", async () => {
    const db = getDb();
    const [a, b] = await twoTrades();
    const notes = (rationale: string | null) => ({
      rationale,
      postNotes: null,
      reflection: {},
      tags: [],
      rulesFollowed: "yes" as const,
      rulesCheck: null,
      exitReasonId: null,
      emotionAfterId: null,
      processCompliant: true,
      mistakes: [],
    });
    await saveTradeBasic(db, accountId, a, { ...base(), notes: notes(null), system: { ...none, tradeStyle: "generational" } });
    await saveTradeBasic(db, accountId, b, { ...base(), notes: notes("Cycle thesis"), system: { ...none, tradeStyle: "generational" } });
    expect(await ids({ thesis: "missing" })).toEqual([a]);
    const rows = (await listTrades(db, accountId, parseFilters({}), { tz: TZ })).rows;
    expect(rows.find((r) => r.id === a)!.thesisMissing).toBe(true);
    expect(rows.find((r) => r.id === b)!.thesisMissing).toBe(false);
    const at = (await analyticsTrades(db, accountId)).find((t) => t.id === a)!;
    expect(at).toMatchObject({ thesisMissing: true, rulesFollowed: "partial", processCompliant: false });
    expect((await db.query.tradeJournal.findFirst({ where: eq(s.tradeJournal.tradeId, a) }))!).toMatchObject({
      rulesFollowed: "yes",
      processCompliant: true,
    });
    // a rationale of only tabs and newlines (stored by something other than the form) still counts as missing
    await db.update(s.tradeJournal).set({ rationale: "\n\t \r\n" }).where(eq(s.tradeJournal.tradeId, b));
    expect(await ids({ thesis: "missing" })).toEqual([a, b].sort());
    expect((await analyticsTrades(db, accountId)).find((t) => t.id === b)!.thesisMissing).toBe(true);
    expect((await listTrades(db, accountId, parseFilters({}), { tz: TZ })).rows.find((r) => r.id === b)!.thesisMissing).toBe(true);
    await db.update(s.tradeJournal).set({ rationale: "Cycle thesis" }).where(eq(s.tradeJournal.tradeId, b));
    // writing the thesis lifts it
    await saveTradeBasic(db, accountId, a, { ...base(), notes: notes("Long-term: halving cycle"), system: { ...none, tradeStyle: "generational" } });
    expect(await ids({ thesis: "missing" })).toEqual([]);
    expect((await analyticsTrades(db, accountId)).find((t) => t.id === a)!.rulesFollowed).toBe("yes");
  });
});
