/**
 * The Combined view's risk inputs: each account's own closed trades (its journal start applied), balance ledger and
 * starting balance, so returns are worked out per account and then combined (src/lib/risk.ts computeRiskCombined).
 */
import type { DB } from "../client";
import type * as s from "../schema";
import { baseAtFloor, clampStart, type Floor, floorOf, fromFloor } from "../../../lib/journal-start";
import type { RiskPart } from "../../../lib/risk";
import { balanceInputs, closedTrades } from "./dashboard";

export async function riskParts(
  db: DB,
  accounts: Pick<typeof s.accounts.$inferSelect, "id" | "name" | "startingBalance">[],
  floor: Floor,
  /** the period's start (each account's own journal start raises it for that account) */
  start: number | null,
): Promise<RiskPart[]> {
  return Promise.all(
    accounts.map(async (a) => {
      const [closedAll, bal] = await Promise.all([closedTrades(db, a.id), balanceInputs(db, a.id)]);
      const f = floorOf(floor, a.id);
      return {
        all: fromFloor(closedAll, f),
        bal,
        startingBalance: baseAtFloor(closedAll, f, a.startingBalance),
        // its returns start at its own journal start, never earlier (as on its own pages)
        from: clampStart(start, f),
        name: a.name,
      };
    }),
  );
}
