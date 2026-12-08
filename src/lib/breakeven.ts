/**
 * Breakeven at 1.5R (Phase 4, item 6). Pure: no DB, no I/O.
 *
 * The rule: once a trade reaches +1.5R, move the stop to breakeven. Max R reached is the figure you record on the trade
 * (Analysis tab), so these checks only cover trades where it's filled in. "Breakeven or better" means one of the
 * trade's stop moves (yours, or read from your exchange orders) put the stop within STOP_BE_PCT of entry or past it
 * on the profit side at some point; the price path isn't known, so the order of "reached 1.5R" and "moved" isn't checked.
 */
import { classifyStopMoves, STOP_BE_PCT } from "./stop-moves";

export const BE_TRIGGER_R = 1.5;
/** "was a winner": at least this far in profit before it turned */
export const GAVE_BACK_R = 1;

/** Did a stop move ever put the stop at breakeven or better? null without an entry or a stop. */
export function stopReachedBE(
  direction: "long" | "short",
  entry: number | null,
  initialStop: number | null,
  moves: { time: number; price: number; id?: string }[],
): boolean | null {
  if (!entry || initialStop === null) return null;
  return classifyStopMoves(direction, entry, initialStop, moves).moves.some((m) => m.riskPct < STOP_BE_PCT);
}

/** Reached +1.5R (recorded) with a stop that never got to breakeven or better. */
export const beMissed = (maxR: number | null | undefined, stopAtBE: boolean | null | undefined) =>
  maxR != null && maxR >= BE_TRIGGER_R && stopAtBE === false;

/**
 * Was 1R+ in profit (recorded) and still closed as a loss (outside the breakeven band), with a stop that never got to
 * breakeven or better. A trade stopped at breakeven usually loses its fees, which can be more than the band: that's the
 * rule working, not a winner given back.
 */
export const gaveBack = (
  maxR: number | null | undefined,
  outcome: "win" | "loss" | "be" | null,
  stopAtBE: boolean | null | undefined,
) => maxR != null && maxR >= GAVE_BACK_R && outcome === "loss" && stopAtBE !== true;
