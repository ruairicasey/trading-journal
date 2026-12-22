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
    expect(r.journal.traders).toEqual([]);
  });

  test("setting traders ticks Trader Confluence, keeps other criteria, logs, and a bad name is refused", async () => {
    const db = getDb();
    await db.insert(s.tradeJournal).values({ tradeId: a, aTierCriteria: ["hvb"], rationale: "mine" });
    const w = await updateTrade(db, "c1", a, { traders: ["xo", "Morin", "Hedgedhog"] }, false);
    expect(w.changed.sort()).toEqual(["a_tier_criteria", "traders"]);
    const r = await readTrade(db, a, false);
    expect(r.journal).toMatchObject({ traders: ["XO", "Morin", "Hedgedhog"], a_tier_criteria: ["HVBs", "Trader Confluence"], rationale: "mine" });
    expect(r.journal.setup_tier).toBe("A");
    await expect(updateTrade(db, "c1", a, { traders: ["Nobody"] }, false)).rejects.toBeInstanceOf(ToolError);
    // the criterion taken off clears the traders
    await updateTrade(db, "c1", a, { a_tier_criteria: ["HVBs"] }, false);
    expect((await readTrade(db, a, false)).journal).toMatchObject({ traders: [], a_tier_criteria: ["HVBs"] });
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
    expect((await readTrade(db, a, false)).journal).toMatchObject({ a_tier_criteria: ["HVBs"], traders: [] });
  });
});
