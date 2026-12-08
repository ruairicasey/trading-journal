import { beforeAll, beforeEach, describe, expect, test } from "vitest";
import { useTempDb } from "./helpers/db";
import { getDb } from "@/server/db/client";
import { runMigrations, seedDefaults } from "@/server/db/bootstrap";
import * as s from "@/server/db/schema";
import { insertFills, rebuildTrades } from "@/server/reconstruct/persist";
import { listTrades } from "@/server/db/queries/trades";
import { analyticsTrades } from "@/server/db/queries/analytics";
import { parseFilters } from "@/server/trades/filters";
import { insights } from "@/lib/analytics/insights";
import { beMissed, gaveBack, stopReachedBE } from "@/lib/breakeven";
import { outcomeOf } from "@/lib/outcome";
import { atr } from "./fixtures/analytics";
import { DEMO_WALLET, resetTids, sim, T0 } from "./fixtures/fills";

describe("breakeven helpers", () => {
  test("stop at breakeven or better: within the band or past entry, at any point", () => {
    expect(stopReachedBE("long", 100, 95, [])).toBe(false);
    expect(stopReachedBE("long", 100, 95, [{ time: 1, price: 97 }])).toBe(false); // tightened only
    expect(stopReachedBE("long", 100, 95, [{ time: 1, price: 99.97 }])).toBe(true); // within 0.05%
    expect(stopReachedBE("long", 100, 95, [{ time: 1, price: 101 }, { time: 2, price: 96 }])).toBe(true); // later widened
    expect(stopReachedBE("short", 100, 105, [{ time: 1, price: 99 }])).toBe(true);
    expect(stopReachedBE("short", 100, 105, [{ time: 1, price: 102 }])).toBe(false);
    expect(stopReachedBE("long", 100, null, [])).toBeNull();
    expect(beMissed(1.5, false)).toBe(true);
    expect(beMissed(1.49, false)).toBe(false);
    expect(beMissed(2, true)).toBe(false);
    expect(beMissed(2, null)).toBe(false); // no stop: R isn't defined
    expect(gaveBack(1, "loss", false)).toBe(true);
    expect(gaveBack(1, "loss", null)).toBe(true); // no stop at all
    expect(gaveBack(1, "be", false)).toBe(false);
    expect(gaveBack(2, "loss", true)).toBe(false); // stopped at breakeven and lost the fees: the rule working
    expect(gaveBack(0.5, "loss", false)).toBe(false);
    expect(gaveBack(null, "loss", false)).toBe(false);
  });

  test("both insights pick the right trades and report only when they lost", () => {
    const missed = [1, 2, 3].map(() => atr(-50, { maxRReached: 2, stopAtBE: false, r: -0.5 }));
    const gave = [1, 2, 3].map(() => atr(-80, { maxRReached: 1.2, stopAtBE: null }));
    const fine = [
      atr(200, { maxRReached: 3, stopAtBE: true }),
      atr(-60, { maxRReached: 0.5, stopAtBE: false }),
      atr(-40, { maxRReached: 2, stopAtBE: true }), // stopped at breakeven, lost the fees
    ];
    const all = [...missed, ...gave, ...fine];
    const list = insights(all, all, "UTC").list;
    const ids = (id: string) => list.find((i) => i.id === id)?.ids.sort() ?? [];
    expect(ids("be-missed")).toEqual(missed.map((t) => t.id).sort());
    expect(ids("gave-back")).toEqual([...missed, ...gave].map((t) => t.id).sort());
  });
});

describe("breakeven filters agree with the insights", () => {
  let accountId: string;
  let walletId: string;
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
    for (const t of [s.stopMoves, s.tradeJournal, s.tradeFills, s.trades, s.fills, s.wallets]) await db.delete(t);
    [{ id: walletId }] = await db.insert(s.wallets).values({ accountId, address: DEMO_WALLET }).returning({ id: s.wallets.id });
  });

  test("be-missed and gave-back", async () => {
    const db = getDb();
    await insertFills(db, walletId, [
      ...sim("BTC").buy("1", 60000, 0).sell("1", 59000, 30).fills, // loss, reached 2R, stop never to BE
      ...sim("BTC").buy("1", 60000, 60).sell("1", 60300, 90).fills, // a winner, stop moved to BE, reached 2R
      ...sim("BTC").buy("1", 60000, 120).sell("1", 59500, 150).fills, // loss after 1.2R
      ...sim("BTC").buy("1", 60000, 180).sell("1", 59990, 210).fills, // stopped at breakeven: loses fees, beyond the band
    ]);
    await rebuildTrades(db, { walletId, accountId });
    const [a, b, c, d] = (await db.select().from(s.trades).orderBy(s.trades.entryTime)).map((t) => t.id);
    await db.insert(s.tradeJournal).values([
      { tradeId: a, stopLoss: 59000, maxRReached: 2 },
      { tradeId: b, stopLoss: 59000, maxRReached: 2 },
      { tradeId: c, stopLoss: 59000, maxRReached: 1.2 },
      { tradeId: d, stopLoss: 59000, maxRReached: 2 },
    ]);
    await db.insert(s.stopMoves).values([
      { tradeId: a, time: T0 + 5 * 60_000, price: 59500 },
      { tradeId: b, time: T0 + 65 * 60_000, price: 60000 },
      { tradeId: d, time: T0 + 185 * 60_000, price: 59990 },
    ]);
    const ids = async (mgmt: string) =>
      (await listTrades(db, accountId, parseFilters({ mgmt }), { tz: "UTC" })).rows.map((r) => r.id).sort();
    expect(await ids("be-missed")).toEqual([a]);
    expect(await ids("gave-back")).toEqual([a, c].sort());
    const trades = await analyticsTrades(db, accountId);
    expect(trades.filter((t) => beMissed(t.maxRReached, t.stopAtBE)).map((t) => t.id)).toEqual([a]);
    expect(trades.find((t) => t.id === b)!.stopAtBE).toBe(true);
    expect(trades.find((t) => t.id === c)!.stopAtBE).toBe(false);
    const dt = trades.find((t) => t.id === d)!;
    expect(dt.netPnl).toBeLessThan(-Math.max(1, dt.notionalUsd! * 0.0005)); // a loss outside the band
    expect(dt.stopAtBE).toBe(true);
    expect(trades.filter((t) => gaveBack(t.maxRReached, outcomeOf(t.netPnl, t.notionalUsd), t.stopAtBE)).map((t) => t.id).sort()).toEqual(
      [a, c].sort(),
    );
  });
});
