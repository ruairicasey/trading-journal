/**
 * Stop loss and take profit for cTrader trades, from each position's order history (read per position once it has
 * closed). cTrader deals carry no stop or target, and a position's later stop amendments aren't kept, so what can be
 * known is:
 *  - the opening order's stop loss / take profit (absolute, or relative in 1/100000 of a price unit from its fill);
 *  - a FILLED stop-loss/take-profit order (type STOP_LOSS_TAKE_PROFIT): the stop or target that closed the trade.
 * The stop is the opening one when set. Without one, the stop that closed the trade is used only when it was a real
 * risk stop (beyond breakeven on the losing side); a stop already moved to breakeven or into profit would distort R,
 * so then the stop stays empty. When the opening stop and the one that closed it differ, the stop was moved: that's one
 * auto stop move, timed when the stop filled (when it was moved isn't known).
 *
 * Writes follow the Hyperliquid rule (src/server/protection/apply.ts): a field is written only when its source is
 * "auto", or it's empty with no source. A value you typed or cleared ("user") is never touched.
 */
import { and, eq, inArray, sql } from "drizzle-orm";
import type { DB } from "../db/client";
import * as s from "../db/schema";
import { ORDER_STATUS, ORDER_TYPE, type RawOrder } from "./protocol";
import { STOP_BE_PCT } from "../../lib/stop-moves";
import { ctraderKey } from "./positions";

export type StoredOrder = Omit<typeof s.ctraderOrders.$inferInsert, "raw">;

export function toStoredOrder(ctid: number, o: RawOrder): StoredOrder {
  return {
    ctid,
    orderId: o.orderId,
    positionId: o.positionId ?? null,
    orderType: o.orderType ?? null,
    orderStatus: o.orderStatus ?? null,
    closing: o.closingOrder ?? false,
    // a stop/target order is created when the stop is set and matters when it fills: time it by its last update
    time:
      (o.orderType === ORDER_TYPE.STOP_LOSS_TAKE_PROFIT
        ? (o.utcLastUpdateTimestamp ?? o.tradeData?.openTimestamp)
        : (o.tradeData?.openTimestamp ?? o.utcLastUpdateTimestamp)) ?? 0,
    executionPrice: o.executionPrice ?? null,
    stopPrice: o.stopPrice ?? null,
    limitPrice: o.limitPrice ?? null,
    stopLoss: o.stopLoss ?? null,
    takeProfit: o.takeProfit ?? null,
    relativeStopLoss: o.relativeStopLoss ?? null,
    relativeTakeProfit: o.relativeTakeProfit ?? null,
  };
}

export async function saveOrders(db: DB, rows: (StoredOrder & { raw: unknown })[]) {
  const x = (col: string) => sql.raw(`excluded.${col}`);
  for (let i = 0; i < rows.length; i += 100) {
    await db
      .insert(s.ctraderOrders)
      .values(rows.slice(i, i + 100))
      .onConflictDoUpdate({
        target: [s.ctraderOrders.ctid, s.ctraderOrders.orderId],
        set: {
          positionId: x("position_id"),
          orderType: x("order_type"),
          orderStatus: x("order_status"),
          closing: x("closing"),
          time: x("time"),
          executionPrice: x("execution_price"),
          stopPrice: x("stop_price"),
          limitPrice: x("limit_price"),
          stopLoss: x("stop_loss"),
          takeProfit: x("take_profit"),
          relativeStopLoss: x("relative_stop_loss"),
          relativeTakeProfit: x("relative_take_profit"),
          raw: x("raw"),
        },
      });
  }
}

export type CtraderProtection = {
  stopLoss: number | null;
  takeProfit: number | null;
  /** a stop move, when the stop that closed the trade isn't the one it opened with */
  stopMove: { time: number; price: number } | null;
};

const REL = 100_000;

/** Pure: a position's stop, target and stop move from its orders. `entry` is the trade's average entry. */
export function detectCtraderProtection(
  direction: "long" | "short",
  entry: number | null,
  orders: StoredOrder[],
): CtraderProtection {
  const sign = direction === "long" ? 1 : -1;
  const sorted = [...orders].sort((a, b) => a.time - b.time || a.orderId - b.orderId);
  const open = sorted.find((o) => o.orderType !== ORDER_TYPE.STOP_LOSS_TAKE_PROFIT && !o.closing);
  const exec = open?.executionPrice ?? null;
  const initialSL =
    open?.stopLoss ?? (open?.relativeStopLoss && exec !== null ? exec - (sign * open.relativeStopLoss) / REL : null);
  const initialTP =
    open?.takeProfit ?? (open?.relativeTakeProfit && exec !== null ? exec + (sign * open.relativeTakeProfit) / REL : null);
  // stop/target orders that actually filled (a cancelled one closed nothing); an order with both prices is the one
  // nearer where it filled
  const hits = sorted
    .filter(
      (o) =>
        o.orderType === ORDER_TYPE.STOP_LOSS_TAKE_PROFIT &&
        (o.orderStatus === ORDER_STATUS.FILLED || (o.orderStatus == null && o.closing)),
    )
    .map((o) => {
      const both = o.stopPrice != null && o.limitPrice != null;
      const nearStop =
        both && o.executionPrice != null
          ? Math.abs(o.executionPrice - o.stopPrice!) <= Math.abs(o.executionPrice - o.limitPrice!)
          : o.stopPrice != null;
      return { time: o.time, kind: nearStop ? ("sl" as const) : ("tp" as const), price: nearStop ? o.stopPrice! : o.limitPrice! };
    })
    .filter((h) => h.price != null);
  const slHit = hits.findLast((h) => h.kind === "sl") ?? null;
  const tpHit = hits.findLast((h) => h.kind === "tp") ?? null;
  // risk side, beyond the breakeven band: a usable initial stop
  const riskStop = (p: number) => !!entry && ((entry - p) / entry) * 100 * sign >= STOP_BE_PCT;
  const stopLoss = initialSL ?? (slHit && riskStop(slHit.price) ? slHit.price : null);
  const moved =
    initialSL !== null && slHit !== null && Math.abs(slHit.price - initialSL) > Math.abs(initialSL) * 1e-12;
  return {
    stopLoss,
    takeProfit: initialTP ?? tpHit?.price ?? null,
    stopMove: moved ? { time: slHit!.time, price: slHit!.price } : null,
  };
}

const sameNum = (a: number | null | undefined, b: number | null | undefined) =>
  (a ?? null) === (b ?? null) || (a != null && b != null && Math.abs(a - b) <= Math.abs(b) * 1e-12);
const writable = (source: s.ProtectionSource | null | undefined, value: unknown) =>
  source === "auto" || (!source && (value === null || value === undefined));

/** Detect and write the stop / target of these positions' trades. Returns how many trades changed. */
export async function applyCtraderProtection(
  db: DB,
  acct: Pick<typeof s.ctraderAccounts.$inferSelect, "ctid" | "traderLogin">,
  positionIds: number[],
): Promise<number> {
  if (!positionIds.length) return 0;
  const login = acct.traderLogin ?? acct.ctid;
  let changed = 0;
  for (let i = 0; i < positionIds.length; i += 200) {
    const chunk = positionIds.slice(i, i + 200);
    const orders = await db
      .select()
      .from(s.ctraderOrders)
      .where(and(eq(s.ctraderOrders.ctid, acct.ctid), inArray(s.ctraderOrders.positionId, chunk)));
    const byPos = new Map<number, StoredOrder[]>();
    for (const o of orders) byPos.set(o.positionId!, [...(byPos.get(o.positionId!) ?? []), o]);
    const trades = await db
      .select()
      .from(s.trades)
      .where(and(eq(s.trades.source, "ctrader"), inArray(s.trades.externalKey, chunk.map((p) => ctraderKey(login, p)))));
    for (const t of trades) {
      if (t.deletedAt || t.flags?.superseded) continue;
      const pos = Number(t.externalKey!.split(":").pop());
      const d = detectCtraderProtection(t.direction, t.avgEntry, byPos.get(pos) ?? []);
      const j = await db.query.tradeJournal.findFirst({ where: eq(s.tradeJournal.tradeId, t.id) });
      const set: Partial<typeof s.tradeJournal.$inferInsert> = {};
      if (d.stopLoss !== null && writable(j?.stopLossSource, j?.stopLoss) && !(j?.stopLossSource === "auto" && sameNum(j.stopLoss, d.stopLoss)))
        Object.assign(set, { stopLoss: d.stopLoss, stopLossSource: "auto" as const });
      if (d.takeProfit !== null && writable(j?.takeProfitSource, j?.takeProfit) && !(j?.takeProfitSource === "auto" && sameNum(j.takeProfit, d.takeProfit)))
        Object.assign(set, { takeProfit: d.takeProfit, takeProfitSource: "auto" as const });
      const moves = await db
        .select()
        .from(s.stopMoves)
        .where(and(eq(s.stopMoves.tradeId, t.id), eq(s.stopMoves.source, "auto")));
      const want = d.stopMove ? [d.stopMove] : [];
      const movesChanged =
        moves.length !== want.length || moves.some((m, k) => m.time !== want[k].time || !sameNum(m.price, want[k].price));
      if (!Object.keys(set).length && !movesChanged) continue;
      changed++;
      await db.transaction(async (tx) => {
        if (Object.keys(set).length)
          await tx
            .insert(s.tradeJournal)
            .values({ tradeId: t.id, ...set })
            .onConflictDoUpdate({ target: s.tradeJournal.tradeId, set: { ...set, updatedAt: sql`${s.tradeJournal.updatedAt}` } });
        if (movesChanged) {
          await tx.delete(s.stopMoves).where(and(eq(s.stopMoves.tradeId, t.id), eq(s.stopMoves.source, "auto")));
          if (want.length)
            await tx.insert(s.stopMoves).values(want.map((m) => ({ tradeId: t.id, time: m.time, price: m.price, source: "auto" as const })));
        }
      });
    }
  }
  return changed;
}
