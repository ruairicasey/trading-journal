/**
 * "Journal starts on": an account setting that hides trades opened before a date from every view by default (stats,
 * scores, insights, calendar, reports, the trade list, the balance curve). The "All time" period ignores it, and so does
 * a custom date range on the dashboard, Analytics and Reports (the Trades page's date filters combine with it). Nothing is deleted or changed, and sync is unaffected: this is purely a view filter.
 *
 * Rule: a trade belongs to the journal when it was OPENED at or after the start (entry time). The period's own range
 * (by exit time) then applies as before, and the balance curve / daily returns start no earlier than the start.
 */

/** The period id that ignores the journal start. */
export const ALL_TIME = "all";
/** The period from the journal start to now (the default where "all" used to be, when a start is set). */
export const SINCE_START = "start";

/**
 * A floor: one time for one account, or a time per account id (the Combined view, where each trade keeps its own
 * account's journal start). null = no floor.
 */
export type Floor = number | null | Readonly<Record<string, number | null>>;
const isMap = (f: Floor): f is Readonly<Record<string, number | null>> => f !== null && typeof f === "object";
/** The floor that applies to a trade of `accountId`. */
export const floorOf = (f: Floor, accountId?: string): number | null =>
  isMap(f) ? (accountId !== undefined ? (f[accountId] ?? null) : null) : f;

/** The floor for a view: the journal start, or null when the view looks past it (All time, a custom range). */
export function journalFloor(journalStart: Floor | undefined, period: string): Floor {
  if (journalStart === null || journalStart === undefined) return null;
  if (period === ALL_TIME || period === "custom") return null;
  if (isMap(journalStart)) return Object.values(journalStart).some((v) => v !== null) ? journalStart : null;
  return journalStart;
}

/** Whether any account in the view has a journal start. */
export const hasJournalStart = (f: Floor | undefined) =>
  f !== null && f !== undefined && (!isMap(f) || Object.values(f).some((v) => v !== null));

/** Keeps trades opened at or after the floor (a trade with no entry time is kept only without a floor). */
export function fromFloor<T extends { entryTime: number | null; accountId?: string }>(xs: T[], floor: Floor): T[] {
  if (floor === null) return xs;
  return xs.filter((t) => {
    const f = floorOf(floor, t.accountId);
    return f === null || (t.entryTime !== null && t.entryTime >= f);
  });
}

/** A range start raised to the floor (Combined: to the earliest account's start, or not at all if one has none). */
export function clampStart(start: number | null, floor: Floor): number | null {
  if (floor === null) return start;
  let f: number | null;
  if (isMap(floor)) {
    const vs = Object.values(floor);
    f = vs.some((v) => v === null) ? null : Math.min(...(vs as number[]));
  } else f = floor;
  if (f === null) return start;
  return start === null ? f : Math.max(start, f);
}

/**
 * The account's balance at the floor when there's no ledger: the starting balance plus the net of every closed trade
 * the floor hides (so the curve, drawdown and daily returns start at the real figure, not the bare starting balance).
 */
// A hidden trade that closes after the floor is booked in the base too (so later balances stay right), at the cost of
// showing its P&L from the start date rather than its exit. Accounts with a ledger use the real balance instead.
export function baseAtFloor(
  all: { entryTime: number | null; netPnl: number; accountId?: string }[],
  floor: Floor,
  startingBalance: number,
): number {
  if (floor === null) return startingBalance;
  return all.reduce((a, t) => {
    const f = floorOf(floor, t.accountId);
    return f === null || (t.entryTime !== null && t.entryTime >= f) ? a : a + t.netPnl;
  }, startingBalance);
}
