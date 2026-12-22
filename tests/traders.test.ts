import { beforeAll, beforeEach, describe, expect, test } from "vitest";
import { eq } from "drizzle-orm";
import { useTempDb } from "./helpers/db";
import { getDb } from "@/server/db/client";
import { runMigrations, seedDefaults } from "@/server/db/bootstrap";
import * as s from "@/server/db/schema";
import { insertFills, rebuildTrades } from "@/server/reconstruct/persist";
import { DEMO_WALLET, resetTids, sim } from "./fixtures/fills";
import { systemChanges, systemFieldsOf, systemSet, traderRule, type SystemFields } from "@/server/trades/journal";
import { readTrade, ToolError, undoWrite, updateTrade } from "@/server/mcp/journal";
import { setupTier } from "@/lib/criteria";
import { nudgeQuestions } from "@/server/mcp/nudge";
import { listTrades } from "@/server/db/queries/trades";
import { analyticsTrades } from "@/server/db/queries/analytics";
import { setupBreakdowns } from "@/lib/analytics/setup";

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

describe("Trader Confluence rules", () => {
  test("picking a trader ticks the criterion; taking the criterion off clears the traders", () => {
    expect(systemChanges({ ...none, traderIds: ["x"] }, none, none)).toEqual({ traderIds: ["x"], aTierCriteria: ["trader"] });
    const ticked = { ...none, aTierCriteria: ["hvb", "trader"] as SystemFields["aTierCriteria"], traderIds: ["x", "y"] };
    expect(systemChanges({ ...ticked, aTierCriteria: ["hvb"] }, ticked, ticked)).toEqual({ aTierCriteria: ["hvb"], traderIds: [] });
    // an older page that doesn't know traders (base and next both []) changes none of them
    expect(systemChanges({ ...ticked, traderIds: [], tradeStyle: "scalp" }, { ...ticked, traderIds: [] }, ticked)).toEqual({ tradeStyle: "scalp" });
    expect(traderRule({ aTierCriteria: [], traderIds: ["x"] })).toEqual({ aTierCriteria: ["trader"], traderIds: ["x"] });
    expect(traderRule({ aTierCriteria: ["sr"], traderIds: ["x"] })).toEqual({ aTierCriteria: ["sr", "trader"], traderIds: ["x"] });
    expect(systemSet({ ...none, traderIds: ["x", "x"] }).traderIds).toEqual(["x"]);
  });

  test("an older trade with the criterion and no traders still counts (traders unknown)", () => {
    const old = systemFieldsOf({ aTierCriteria: ["sr", "trader"] });
    expect(old).toMatchObject({ aTierCriteria: ["sr", "trader"], traderIds: [] });
    expect(setupTier(old.aTierCriteria.length, Date.now(), null)).toBe("a");
  });
});

describe("traders through the connector", () => {
  let a: string;
  beforeAll(async () => {
    useTempDb();
    await runMigrations(getDb());
    await seedDefaults(getDb());
  });
  beforeEach(async () => {
    resetTids();
    const db = getDb();
    for (const t of [s.mcpWrites, s.tradeVocab, s.tradeJournal, s.tradeFills, s.trades, s.fills, s.wallets]) await db.delete(t);
    const accountId = (await db.select().from(s.accounts))[0].id;
    const [{ id: walletId }] = await db.insert(s.wallets).values({ accountId, address: DEMO_WALLET }).returning({ id: s.wallets.id });
    await insertFills(db, walletId, sim("BTC").buy("0.5", 60000, 0).sell("0.5", 61000, 30).fills);
    await rebuildTrades(db, { walletId, accountId });
    a = (await db.select().from(s.trades))[0].id;
  });

  test("the Traders list is there (XO, Morin, Hedgedhog, C2M) and get_trade offers it", async () => {
    const labels = (await getDb().select().from(s.vocabItems).where(eq(s.vocabItems.kind, "trader"))).map((v) => v.label);
    expect(labels.sort()).toEqual(["C2M", "Hedgedhog", "Morin", "XO"]);
    const r = await readTrade(getDb(), a, false);
    expect(r.options.traders).toEqual(["XO", "Morin", "Hedgedhog", "C2M"]);
    expect(r.options.a_tier_criteria).toEqual([
      "Long Range Low or Short Range High",
      "Key Level Confluence",
      "1H+ HVB at the level",
      "Daily EMAs",
      "Weekly EMAs",
      "Trader Confluence",
    ]);
    expect(r.options.trade_style).toEqual(["Mean reversion", "Momentum"]);
    expect(r.options.fib_level).toEqual(["Long 0.786", "Short 0.236", "No fib level"]);
    expect(r.options.entry_trigger).toEqual(["5m HVB SFP", "15m HVB SFP", "30m HVB SFP", "1H HVB SFP", "1H SFP", "4H SFP", "12H SFP", "Daily SFP", "Weekly SFP"]);
    expect(r.journal.traders).toEqual([]);
  });

  test("setting traders ticks Trader Confluence, keeps other criteria, logs, and a bad name is refused", async () => {
    const db = getDb();
    await db.insert(s.tradeJournal).values({ tradeId: a, aTierCriteria: ["hvb"], rationale: "mine" });
    const w = await updateTrade(db, "c1", a, { traders: ["xo", "Morin", "Hedgedhog"] }, false);
    expect(w.changed.sort()).toEqual(["a_tier_criteria", "traders"]);
    const r = await readTrade(db, a, false);
    expect(r.journal).toMatchObject({ traders: ["XO", "Morin", "Hedgedhog"], a_tier_criteria: ["HVBs (legacy, timeframe not recorded)", "Trader Confluence"], rationale: "mine" });
    expect(r.journal.setup_tier).toBe("A");
    await expect(updateTrade(db, "c1", a, { traders: ["Nobody"] }, false)).rejects.toBeInstanceOf(ToolError);
    // the criterion taken off clears the traders
    await updateTrade(db, "c1", a, { a_tier_criteria: ["hvb"] }, false); // a retired one it already has is fine
    await expect(updateTrade(db, "c1", a, { a_tier_criteria: ["hvb", "sr"] }, false)).rejects.toThrow(/Retired/);
    expect((await readTrade(db, a, false)).journal).toMatchObject({ traders: [], a_tier_criteria: ["HVBs (legacy, timeframe not recorded)"] });
  });

  test("entry trigger: set by label, not counted in the tier, refused when unknown", async () => {
    const db = getDb();
    await db.insert(s.tradeJournal).values({ tradeId: a, aTierCriteria: ["key_level", "daily_ema"] });
    await updateTrade(db, "c1", a, { entry_trigger: "4H SFP" }, false);
    const r = await readTrade(db, a, false);
    expect(r.journal).toMatchObject({ entry_trigger: "4H SFP", setup_tier: "A" });
    await expect(updateTrade(db, "c1", a, { entry_trigger: "Vibes" }, false)).rejects.toBeInstanceOf(ToolError);
    await updateTrade(db, "c1", a, { entry_trigger: null }, false);
    expect((await readTrade(db, a, false)).journal.entry_trigger).toBeNull();
  });

  test("trade style: set by label, not in the tier, asked in the questions, filters the trades and analytics", async () => {
    const db = getDb();
    await db.insert(s.tradeJournal).values({ tradeId: a, aTierCriteria: ["range", "key_level"] });
    expect((await readTrade(db, a, false)).journal.setup_tier).toBe("A"); // the range criterion counts
    const q0 = await nudgeQuestions(db, a);
    expect(q0.questions.map((x) => x.key)).toContain("trade_style");
    await updateTrade(db, "c1", a, { trade_style: "momentum" }, false);
    expect((await readTrade(db, a, false)).journal).toMatchObject({ trade_style: "Momentum", setup_tier: "A" });
    expect((await nudgeQuestions(db, a)).questions.map((x) => x.key)).not.toContain("trade_style");
    await expect(updateTrade(db, "c1", a, { trade_style: "Scalping" }, false)).rejects.toBeInstanceOf(ToolError);
    const accountId = (await db.select().from(s.accounts))[0].id;
    const momentum = (await db.select().from(s.vocabItems).where(eq(s.vocabItems.kind, "setup_style"))).find((v) => v.label === "Momentum")!.id;
    const list = await listTrades(db, accountId, { tab: "all", page: 1, period: "all", tstyle: momentum }, { tz: "UTC" });
    expect(list.rows.map((r) => r.id)).toEqual([a]);
    const meanRev = (await db.select().from(s.vocabItems).where(eq(s.vocabItems.kind, "setup_style"))).find((v) => v.label === "Mean reversion")!.id;
    expect((await listTrades(db, accountId, { tab: "all", page: 1, period: "all", tstyle: meanRev }, { tz: "UTC" })).rows).toEqual([]);
    const bd = setupBreakdowns(await analyticsTrades(db, accountId), { minN: 1 })["setup-style"];
    expect(bd.buckets.map((x) => [x.label, x.n])).toEqual([["Momentum", 1]]);
  });

  test("fib level: set by label, not in the tier, asked, filterable with and without, broken down with a no-fib bucket", async () => {
    const db = getDb();
    await db.insert(s.tradeJournal).values({ tradeId: a, aTierCriteria: ["range", "key_level"] });
    expect((await nudgeQuestions(db, a)).questions.map((x) => x.key)).toContain("fib_level");
    await updateTrade(db, "c1", a, { fib_level: "long 0.786" }, false);
    expect((await readTrade(db, a, false)).journal).toMatchObject({ fib_level: "Long 0.786", setup_tier: "A" });
    await expect(updateTrade(db, "c1", a, { fib_level: "0.5" }, false)).rejects.toBeInstanceOf(ToolError);
    const accountId = (await db.select().from(s.accounts))[0].id;
    const fib = (await db.select().from(s.vocabItems).where(eq(s.vocabItems.kind, "fib_level"))).find((v) => v.label === "Long 0.786")!.id;
    const ids = async (f: Record<string, string>) => (await listTrades(db, accountId, { tab: "all", page: 1, period: "all", ...f }, { tz: "UTC" })).rows.map((r) => r.id);
    expect(await ids({ fib })).toEqual([a]);
    expect(await ids({ fib: "unset" })).toEqual([]);
    expect(await ids({ crit: "range" })).toEqual([a]);
    const bd = setupBreakdowns(await analyticsTrades(db, accountId), { minN: 1 })["fib-level"];
    expect(bd.buckets.map((x) => [x.label, x.n])).toEqual([["Long 0.786", 1]]);
    // "No fib level" is an answer: the question stops, and it's its own bucket, apart from not recorded
    await updateTrade(db, "c1", a, { fib_level: "No fib level" }, false);
    expect((await nudgeQuestions(db, a)).questions.map((x) => x.key)).not.toContain("fib_level");
    expect(await ids({ fib: "fib-none" })).toEqual([a]);
    expect(setupBreakdowns(await analyticsTrades(db, accountId), { minN: 1 })["fib-level"].buckets.map((x) => x.label)).toEqual(["No fib level"]);
    await updateTrade(db, "c1", a, { fib_level: null }, false);
    expect(await ids({ fib: "unset" })).toEqual([a]);
    expect(setupBreakdowns(await analyticsTrades(db, accountId), { minN: 1 })["fib-level"].buckets.map((x) => x.label)).toEqual(["Not recorded"]);
  });

  test("undo treats the criterion and its traders as one answer", async () => {
    const db = getDb();
    await db.insert(s.tradeJournal).values({ tradeId: a, aTierCriteria: ["hvb"] });
    await updateTrade(db, "c1", a, { traders: ["XO"] }, false);
    // you then add Morin in the app: undo leaves both alone (nothing half-undone)
    const ids = (await db.select().from(s.vocabItems).where(eq(s.vocabItems.kind, "trader"))).map((v) => v.id);
    const jr = (await db.query.tradeJournal.findFirst({ where: eq(s.tradeJournal.tradeId, a) }))!;
    await db.update(s.tradeJournal).set({ traderIds: [...jr.traderIds, ids.find((x) => !jr.traderIds.includes(x))!] }).where(eq(s.tradeJournal.tradeId, a));
    const u = await undoWrite(db, "c1", undefined);
    expect(u.restored).toEqual([]);
    expect((await readTrade(db, a, false)).journal.a_tier_criteria).toContain("Trader Confluence");
    // untouched since: undo restores both
    await db.update(s.tradeJournal).set({ aTierCriteria: ["hvb"], traderIds: [] }).where(eq(s.tradeJournal.tradeId, a));
    await updateTrade(db, "c1", a, { traders: ["XO"] }, false);
    await undoWrite(db, "c1", undefined);
    expect((await readTrade(db, a, false)).journal).toMatchObject({ a_tier_criteria: ["HVBs (legacy, timeframe not recorded)"], traders: [] });
  });
});
