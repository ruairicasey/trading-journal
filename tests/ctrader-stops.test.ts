import { beforeAll, beforeEach, describe, expect, test } from "vitest";
import { eq } from "drizzle-orm";
import { useTempDb } from "./helpers/db";
import { getDb } from "@/server/db/client";
import { runMigrations, seedDefaults } from "@/server/db/bootstrap";
import * as s from "@/server/db/schema";
import { discoverAccounts, saveConnection, syncCtrader } from "@/server/ctrader/sync";
import { detectCtraderProtection, type StoredOrder } from "@/server/ctrader/protection";
import { PT } from "@/server/ctrader/protocol";
import { CFG, deal, fakeTransport, serverState, type ServerState } from "./fixtures/ctrader";

const DAY = 86_400_000;
const T0 = Date.UTC(2026, 10, 20, 12);
const noSleep = async () => {};

const order = (o: Partial<StoredOrder> & { orderId: number; time: number }): StoredOrder => ({
  ctid: 1,
  positionId: 1,
  orderType: 1,
  orderStatus: 2,
  closing: false,
  executionPrice: null,
  stopPrice: null,
  limitPrice: null,
  stopLoss: null,
  takeProfit: null,
  relativeStopLoss: null,
  relativeTakeProfit: null,
  ...o,
});

describe("detecting a cTrader trade's stop and target", () => {
  test("relative stop on the opening market order; the stop that filled differs: a move, timed when it filled", () => {
    const d = detectCtraderProtection("short", 95_000, [
      order({ orderId: 1, time: 1, executionPrice: 95_000, relativeStopLoss: 150_000_000, relativeTakeProfit: 300_000_000 }),
      order({ orderId: 2, time: 9, orderType: 4, orderStatus: 2, stopPrice: 95_000, executionPrice: 95_000 }),
    ]);
    expect(d).toEqual({ stopLoss: 96_500, takeProfit: 92_000, stopMove: { time: 9, price: 95_000 } });
  });
  test("no stop on entry: the stop that filled, but only if it was a real risk stop", () => {
    const filled = (stopPrice: number) => order({ orderId: 2, time: 5, orderType: 4, orderStatus: 2, stopPrice });
    expect(detectCtraderProtection("long", 2000, [order({ orderId: 1, time: 1, executionPrice: 2000 }), filled(1980)])).toEqual({
      stopLoss: 1980,
      takeProfit: null,
      stopMove: null,
    });
    // moved to breakeven, or trailed into profit, before it filled: not an initial stop (it would distort R)
    expect(detectCtraderProtection("long", 2000, [order({ orderId: 1, time: 1 }), filled(2000.5)]).stopLoss).toBeNull();
    expect(detectCtraderProtection("long", 2000, [order({ orderId: 1, time: 1 }), filled(2050)]).stopLoss).toBeNull();
  });
  test("a cancelled stop closed nothing; an order with both prices is read by where it filled", () => {
    expect(
      detectCtraderProtection("long", 1.1, [
        order({ orderId: 1, time: 1, executionPrice: 1.1 }),
        order({ orderId: 2, time: 5, orderType: 4, orderStatus: 5, stopPrice: 1.09, closing: true }),
      ]),
    ).toEqual({ stopLoss: null, takeProfit: null, stopMove: null });
    expect(
      detectCtraderProtection("long", 1.1, [
        order({ orderId: 1, time: 1, orderType: 2, executionPrice: 1.1, stopLoss: 1.09 }),
        order({ orderId: 2, time: 5, orderType: 4, orderStatus: 2, stopPrice: 1.09, limitPrice: 1.13, executionPrice: 1.1301 }),
      ]),
    ).toEqual({ stopLoss: 1.09, takeProfit: 1.13, stopMove: null });
  });
});

describe("sync reads orders for stops", () => {
  let st: ServerState;
  let clock = T0;
  // a real clock moves: every call is a millisecond later
  const deps = () => ({ cfg: CFG, transport: fakeTransport(st), sleep: noSleep, now: () => (clock += 1), budgetMs: 40_000 });

  beforeAll(async () => {
    useTempDb();
    await runMigrations(getDb());
    await seedDefaults(getDb());
  });
  beforeEach(async () => {
    const db = getDb();
    for (const t of [s.stopMoves, s.tradeJournal, s.trades, s.ctraderDeals, s.ctraderOrders, s.ctraderPositionsRead, s.ctraderAccounts, s.ctraderConnections])
      await db.delete(t);
    clock = T0;
    st = serverState({ registeredAt: T0 - 20 * DAY });
    await saveConnection(db, CFG, { accessToken: "AT-1", refreshToken: "RT-1", expiresAt: T0 + 30 * DAY });
    await discoverAccounts(db, deps());
  });

  const d0 = T0 - 10 * DAY;
  const twoPositions = () => {
    st.deals = [
      deal({ id: 1, pos: 100, side: "SELL", units: 1, price: 95_000, t: d0, commission: -3 }),
      deal({ id: 2, pos: 100, side: "BUY", units: 1, price: 95_000, t: d0 + 3_600_000, close: { entry: 95_000, gross: 0, commission: -3, balance: 99_994 } }),
      deal({ id: 3, pos: 101, side: "BUY", units: 1, price: 96_000, t: d0 + DAY, commission: -3 }),
      deal({ id: 4, pos: 101, side: "SELL", units: 1, price: 97_000, t: d0 + DAY + 60_000, close: { entry: 96_000, gross: 1000, commission: -3, balance: 100_988 } }),
    ];
    st.orders = [
      { orderId: 11, positionId: "100", orderType: "MARKET", tradeData: { tradeSide: "SELL", openTimestamp: d0 }, executionPrice: 95_000, relativeStopLoss: "150000000" },
      // the stop order exists from entry (pending) and fills an hour later
      { orderId: 12, positionId: "100", orderType: "STOP_LOSS_TAKE_PROFIT", orderStatus: "ORDER_STATUS_FILLED", closingOrder: true, tradeData: { openTimestamp: d0 }, utcLastUpdateTimestamp: d0 + 3_600_000, stopPrice: 95_000, executionPrice: 95_000 },
      { orderId: 13, positionId: "101", orderType: 1, tradeData: { openTimestamp: d0 + DAY }, executionPrice: 96_000 },
      { orderId: 14, positionId: "101", orderType: 4, orderStatus: 2, closingOrder: true, tradeData: { openTimestamp: d0 + DAY }, utcLastUpdateTimestamp: d0 + DAY + 60_000, limitPrice: 97_000 },
    ];
  };
  const journalOf = async (pos: number) => {
    const t = (await getDb().select().from(s.trades)).find((x) => x.externalKey?.endsWith(`:${pos}`))!;
    return {
      j: await getDb().query.tradeJournal.findFirst({ where: eq(s.tradeJournal.tradeId, t.id) }),
      moves: await getDb().select().from(s.stopMoves).where(eq(s.stopMoves.tradeId, t.id)),
    };
  };

  test("finishes with a moving clock (no endless 'more to fetch'); stops, targets and the move are written", async () => {
    twoPositions();
    const r = await syncCtrader(getDb(), deps());
    expect(r.done).toBe(true);
    expect(r.results[0]).toMatchObject({ status: "success", dealsFetched: 4 });
    // weekly windows over ~20 days: a handful of requests, not a loop until the time budget
    expect(st.log.filter((l) => l.payloadType === PT.DEAL_LIST_REQ).length).toBeLessThan(6);
    const a = await journalOf(100);
    expect(a.j).toMatchObject({ stopLoss: 96_500, stopLossSource: "auto" });
    expect(a.moves.map((m) => [m.time, m.price, m.source])).toEqual([[d0 + 3_600_000, 95_000, "auto"]]);
    const b = await journalOf(101);
    expect(b.j).toMatchObject({ stopLoss: null, takeProfit: 97_000, takeProfitSource: "auto" });
    // a second run: nothing new, still done, nothing duplicated
    const r2 = await syncCtrader(getDb(), deps());
    expect(r2.done).toBe(true);
    expect((await journalOf(100)).moves).toHaveLength(1);
  });

  test("a stop you typed is never replaced", async () => {
    twoPositions();
    await syncCtrader(getDb(), deps());
    const { j } = await journalOf(100);
    await getDb().update(s.tradeJournal).set({ stopLoss: 96_000, stopLossSource: "user" }).where(eq(s.tradeJournal.tradeId, j!.tradeId));
    await getDb().delete(s.ctraderOrders); // read again
    await getDb().delete(s.ctraderPositionsRead);
    await syncCtrader(getDb(), deps());
    expect(await getDb().select().from(s.ctraderOrders)).not.toHaveLength(0);
    expect((await journalOf(100)).j).toMatchObject({ stopLoss: 96_000, stopLossSource: "user" });
  });

  test("an order-history failure doesn't fail the deal sync; it's reported", async () => {
    twoPositions();
    st.orderListError = "SOME_ERROR";
    const r = await syncCtrader(getDb(), deps());
    expect(r.results[0]).toMatchObject({ status: "success", dealsFetched: 4, done: true });
    expect((await getDb().select().from(s.trades)).length).toBe(2);
    const [a] = await getDb().select().from(s.ctraderAccounts);
    expect(a.lastError).toBe("Stops not read for some trades: SOME_ERROR");
    expect(await getDb().select().from(s.ctraderOrders)).toHaveLength(0);
    // fixed next time
    st.orderListError = undefined;
    await syncCtrader(getDb(), deps());
    expect((await getDb().select().from(s.ctraderAccounts))[0].lastError).toBeNull();
    expect((await journalOf(100)).j?.stopLoss).toBe(96_500);
  });

  test("one position's failure doesn't stop the others, and it's tried again next run", async () => {
    twoPositions();
    st.orderErrorPositions = ["100"];
    const r = await syncCtrader(getDb(), deps());
    expect(r.results[0]).toMatchObject({ status: "success", done: true });
    expect((await journalOf(101)).j).toMatchObject({ takeProfit: 97_000 });
    expect((await journalOf(100)).j?.stopLoss ?? null).toBeNull();
    st.orderErrorPositions = [];
    await syncCtrader(getDb(), deps());
    expect((await journalOf(100)).j).toMatchObject({ stopLoss: 96_500 });
    // both read now: a third run asks for neither
    const before = st.log.filter((l) => l.payloadType === PT.ORDER_LIST_BY_POSITION_ID_REQ).length;
    await syncCtrader(getDb(), deps());
    expect(st.log.filter((l) => l.payloadType === PT.ORDER_LIST_BY_POSITION_ID_REQ).length).toBe(before);
  });

  test("a position read after a partial close is read again after its final close", async () => {
    st.deals = [
      deal({ id: 1, pos: 300, side: "BUY", units: 2, price: 96_000, t: d0, commission: -3 }),
      deal({ id: 2, pos: 300, side: "SELL", units: 1, price: 97_000, t: d0 + 60_000, close: { entry: 96_000, gross: 1000, commission: -3, balance: 100_994 } }),
    ];
    st.orders = [
      { orderId: 31, positionId: 300, orderType: 1, orderStatus: 2, tradeData: { openTimestamp: d0 }, executionPrice: 96_000 },
      { orderId: 32, positionId: 300, orderType: 4, orderStatus: 1, tradeData: { openTimestamp: d0 }, stopPrice: 95_000 },
    ];
    await syncCtrader(getDb(), deps());
    clock += 2 * DAY;
    st.deals.push(deal({ id: 3, pos: 300, side: "SELL", units: 1, price: 95_000, t: clock - DAY, close: { entry: 96_000, gross: -1000, commission: -3, balance: 99_991 } }));
    st.orders[1] = { ...st.orders[1], orderStatus: 2, closingOrder: true, utcLastUpdateTimestamp: clock - DAY, executionPrice: 95_000 };
    await syncCtrader(getDb(), deps());
    expect((await journalOf(300)).j).toMatchObject({ stopLoss: 95_000 });
  });

  test("order status arrives as the proto's prefixed name, its short name or a number", async () => {
    const { Order } = await import("@/server/ctrader/protocol");
    for (const v of ["ORDER_STATUS_FILLED", "FILLED", 2]) expect(Order.parse({ orderId: 1, orderStatus: v }).orderStatus).toBe(2);
    expect(Order.parse({ orderId: 1, orderStatus: "SOMETHING_NEW" }).orderStatus).toBeUndefined();
  });

  test("a position held across runs: its stop, pending at entry, is read once it closes", async () => {
    // run 1: open only, the stop order pending
    st.deals = [deal({ id: 1, pos: 200, side: "BUY", units: 1, price: 96_000, t: d0, commission: -3 })];
    st.orders = [
      { orderId: 21, positionId: 200, orderType: 1, orderStatus: 2, tradeData: { openTimestamp: d0 }, executionPrice: 96_000 },
      { orderId: 22, positionId: 200, orderType: 4, orderStatus: 1, tradeData: { openTimestamp: d0 }, stopPrice: 95_000 },
    ];
    await syncCtrader(getDb(), deps());
    expect((await journalOf(200)).j?.stopLoss ?? null).toBeNull();
    // days later the stop fills and the position closes
    clock += 5 * DAY;
    st.deals.push(
      deal({ id: 2, pos: 200, side: "SELL", units: 1, price: 95_000, t: clock - DAY, close: { entry: 96_000, gross: -1000, commission: -3, balance: 98_994 } }),
    );
    st.orders[1] = { ...st.orders[1], orderStatus: 2, closingOrder: true, utcLastUpdateTimestamp: clock - DAY, executionPrice: 95_000 };
    const r = await syncCtrader(getDb(), deps());
    expect(r.done).toBe(true);
    expect((await journalOf(200)).j).toMatchObject({ stopLoss: 95_000, stopLossSource: "auto" });
  });
});
