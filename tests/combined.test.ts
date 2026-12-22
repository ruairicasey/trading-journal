import { beforeAll, beforeEach, describe, expect, test } from "vitest";
import { sql } from "drizzle-orm";
import { useTempDb } from "./helpers/db";
import { getDb } from "@/server/db/client";
import { runMigrations, seedDefaults } from "@/server/db/bootstrap";
import * as s from "@/server/db/schema";
import { insertFills, rebuildTrades } from "@/server/reconstruct/persist";
import { DEMO_WALLET, resetTids, sim } from "./fixtures/fills";
import { combineDailyReturns, computeRiskCombined, type DayReturn } from "@/lib/risk";
import { baseAtFloor, clampStart, fromFloor, hasJournalStart, journalFloor } from "@/lib/journal-start";
import { closedTrades } from "@/server/db/queries/dashboard";
import { listTrades } from "@/server/db/queries/trades";
import { analyticsTrades } from "@/server/db/queries/analytics";

const day = (date: string, capital: number, pnl: number): DayReturn => ({ date, capital, pnl, r: pnl / capital });

describe("combined returns", () => {
  test("each account's own % is averaged with equal weight: a big balance doesn't swamp a small one", () => {
    const small = [day("2026-12-01", 1_000, 100)]; // +10%
    const big = [day("2026-12-01", 100_000, -1_000)]; // −1%
    const [d] = combineDailyReturns([small, big]);
    expect(d.r).toBeCloseTo((0.1 - 0.01) / 2); // +4.5%, not (100 − 1000) / 101,000 ≈ −0.9%
    expect(d).toMatchObject({ capital: 101_000, pnl: -900 });
  });

  test("a day only one account traded or existed counts that account alone", () => {
    const a = [day("2026-12-01", 1_000, 10), day("2026-12-02", 1_010, 0)];
    const b = [day("2026-12-02", 50_000, 500)];
    expect(combineDailyReturns([a, b]).map((x) => [x.date, Number(x.r.toFixed(4))])).toEqual([
      ["2026-12-01", 0.01],
      ["2026-12-02", 0.005],
    ]);
  });

  test("computeRiskCombined pools trades for expectancy and labels the basis", () => {
    const t0 = Date.UTC(2026, 11, 1, 2);
    const trade = (id: string, accountId: string, exit: number, net: number) => ({
      id,
      accountId,
      displayPair: "BTC-PERP",
      direction: "long" as const,
      netPnl: net,
      fees: 0,
      notionalUsd: 10_000,
      entryTime: exit - 60_000,
      exitTime: exit,
      r: net > 0 ? 1 : -1,
    });
    const m = computeRiskCombined(
      [
        { all: [trade("a", "A", t0, 100)], bal: null, startingBalance: 1_000 },
        { all: [trade("b", "B", t0 + 1000, -1_000)], bal: null, startingBalance: 100_000 },
      ],
      { from: null, to: null, tz: "UTC", now: t0 + 86_400_000 },
    );
    expect(m.basis).toBe("combined");
    expect(m.trades).toBe(2);
    expect(m.pnl).toBe(-900);
    expect(m.totalReturn).toBeCloseTo(0.045, 3);
  });
});

test("each account's returns start at its own journal start: history before it never counts", () => {
  const t0 = Date.UTC(2026, 0, 1, 2);
  const D = 86_400_000;
  const trade = (id: string, accountId: string, exit: number, net: number) => ({
    id,
    accountId,
    displayPair: "BTC-PERP",
    direction: "long" as const,
    netPnl: net,
    fees: 0,
    notionalUsd: 1_000,
    entryTime: exit - 60_000,
    exitTime: exit,
    r: null,
  });
  // A: a ledger account whose start is day 10; a huge loss on day 2 (before it) must not count
  const ledger = { flows: [{ t: t0 - D, usd: 10_000 }], cash: [{ t: t0 + D, usd: -5_000 }, { t: t0 + 11 * D, usd: 100 }] };
  // B: no journal start, trades only
  const parts = [
    { all: [trade("a", "A", t0 + 11 * D, 100)], bal: ledger, startingBalance: 0, from: t0 + 10 * D, name: "A" },
    { all: [trade("b", "B", t0 + 11 * D, 50)], bal: null, startingBalance: 1_000, from: null, name: "B" },
    { all: [trade("c", "C", t0 + 11 * D, 5)], bal: null, startingBalance: 0, from: null, name: "C" },
  ];
  const m = computeRiskCombined(parts, { from: null, to: null, tz: "UTC", now: t0 + 12 * D });
  expect(m.maxDrawdown === null || m.maxDrawdown > -0.1).toBe(true); // A's −50% day is before its start
  expect(m.days.every((d) => d.date >= "2026-01-02")).toBe(true);
  expect(m.noCapital).toEqual(["C"]); // no ledger, no starting balance: only in the trade stats
  expect(m.trades).toBe(3);
});

describe("journal start per account", () => {
  const floors = { A: 1_000, B: null };
  const xs = [
    { id: 1, accountId: "A", entryTime: 500, netPnl: -5 },
    { id: 2, accountId: "A", entryTime: 1_500, netPnl: 7 },
    { id: 3, accountId: "B", entryTime: 500, netPnl: 3 },
  ];
  test("each trade keeps its own account's start", () => {
    expect(fromFloor(xs, journalFloor(floors, "start")).map((x) => x.id)).toEqual([2, 3]);
    expect(fromFloor(xs, journalFloor(floors, "all")).map((x) => x.id)).toEqual([1, 2, 3]);
    expect(baseAtFloor(xs, floors, 0)).toBe(-5);
    expect(hasJournalStart(floors)).toBe(true);
    expect(hasJournalStart({ A: null })).toBe(false);
    // the range start moves to a floor only when every account has one
    expect(clampStart(null, floors)).toBeNull();
    expect(clampStart(null, { A: 1_000, B: 2_000 })).toBe(1_000);
    expect(clampStart(1_500, 1_000)).toBe(1_500);
  });
});

describe("queries across accounts", () => {
  let main: string;
  let prop: string;
  beforeAll(async () => {
    useTempDb();
    await runMigrations(getDb());
    await seedDefaults(getDb());
  });
  beforeEach(async () => {
    resetTids();
    const db = getDb();
    for (const t of [s.tradeJournal, s.tradeFills, s.trades, s.fills, s.wallets]) await db.delete(t);
    main = (await db.select().from(s.accounts))[0].id;
    await db.delete(s.accounts).where(sql`id <> ${main}`);
    [{ id: prop }] = await db.insert(s.accounts).values({ name: "Prop", type: "prop", startingBalance: 100_000 }).returning({ id: s.accounts.id });
    const [{ id: w1 }] = await db.insert(s.wallets).values({ accountId: main, address: DEMO_WALLET }).returning({ id: s.wallets.id });
    const [{ id: w2 }] = await db
      .insert(s.wallets)
      .values({ accountId: prop, address: "0x" + "b".repeat(40) })
      .returning({ id: s.wallets.id });
    await insertFills(db, w1, sim("BTC").buy("0.5", 60000, 0).sell("0.5", 61000, 30).fills);
    await insertFills(db, w2, sim("ETH").buy("2", 3000, 60).sell("2", 2950, 90).fills);
    await rebuildTrades(db, { walletId: w1, accountId: main });
    await rebuildTrades(db, { walletId: w2, accountId: prop });
  });

  test("one account sees its own trades; the scope of both sees both, each labelled with its account", async () => {
    const db = getDb();
    const one = await closedTrades(db, main);
    const both = await closedTrades(db, [main, prop]);
    expect(one).toHaveLength(1);
    expect(both).toHaveLength(2);
    expect(new Set(both.map((t) => t.accountId))).toEqual(new Set([main, prop]));
    const net = (xs: { netPnl: number }[]) => xs.reduce((a, t) => a + t.netPnl, 0);
    expect(net(both)).toBeCloseTo(net(one) + net(await closedTrades(db, prop)), 6);
    expect((await analyticsTrades(db, [main, prop])).length).toBe(2);
    expect(await closedTrades(db, [])).toEqual([]);
  });

  test("the trade list applies each account's own journal start", async () => {
    const db = getDb();
    const all = await closedTrades(db, [main, prop]);
    const propTrade = all.find((t) => t.accountId === prop)!;
    // the prop account starts after its trade; main has no start
    const list = await listTrades(db, [main, prop], { tab: "all", page: 1 }, {
      tz: "UTC",
      journalStart: { [main]: null, [prop]: propTrade.entryTime! + 1 },
    });
    expect(list.rows.map((r) => r.accountId)).toEqual([main]);
    const everything = await listTrades(db, [main, prop], { tab: "all", page: 1, period: "all" }, {
      tz: "UTC",
      journalStart: { [main]: null, [prop]: propTrade.entryTime! + 1 },
    });
    expect(everything.counts.all).toBe(2);
  });
});

