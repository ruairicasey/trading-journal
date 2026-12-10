import type { SessionDef } from "@/lib/sessions";
import type { BasicInput, TradeEditData } from "@/server/trades/journal";

/** Editable rows allow blanks while typing; they're validated before saving. */
export type Row<T extends string> = Record<T, number | null>;

export type AnalysisDraft = NonNullable<BasicInput["analysis"]>;
export type NotesDraft = NonNullable<BasicInput["notes"]>;

export type Draft = Omit<BasicInput, "tpPartials" | "manual" | "analysis" | "notes" | "system"> & {
  system: NonNullable<BasicInput["system"]>;
  tpPartials: Row<"price" | "pct">[];
  manual?: Omit<NonNullable<BasicInput["manual"]>, "dca"> & { dca: Row<"price" | "size">[] };
  analysis: AnalysisDraft;
  notes: NotesDraft;
};

export type AccountOpt = { id: string; name: string; startingBalance: number; standardRiskPct: number };

export type FormProps = {
  data: TradeEditData;
  accounts: AccountOpt[];
  sessions: SessionDef[];
  tz: string;
};

export function initialDraft(data: TradeEditData): Draft {
  const { trade, journal } = data;
  const manual = trade.source === "manual";
  return {
    accountId: trade.accountId,
    strategyId: journal?.strategyId ?? null,
    stopLoss: journal?.stopLoss ?? null,
    takeProfit: journal?.takeProfit ?? null,
    sizeMode: journal?.sizeMode ?? "position",
    plannedRiskUsd: journal?.plannedRiskUsd ?? null,
    leverageOverride: journal?.leverageOverride ?? null,
    session: journal?.session ?? null,
    tradeType: journal?.tradeType ?? null,
    feeOverride: journal?.feeOverride ?? null,
    checklist: data.checklistIds,
    system: data.system,
    tpPartials: data.tpPartials,
    analysis: {
      entryTimeframe: journal?.entryTimeframe ?? null,
      timeframeClass: journal?.timeframeClass ?? null,
      marketCondition: journal?.marketCondition ?? null,
      htfTimeframes: (journal?.htfTimeframes ?? []) as AnalysisDraft["htfTimeframes"],
      emotionBeforeId: journal?.emotionBeforeId ?? null,
      grade: journal?.grade ?? null,
      entryRetests: journal?.entryRetests ?? null,
      maxRReached: journal?.maxRReached ?? null,
      riskMultiplier: journal?.riskMultiplier ?? null,
      addRestAt: journal?.addRestAt ?? null,
      confluences: data.selected.confluences,
      slReasons: data.selected.slReasons,
      tpReasons: data.selected.tpReasons,
    },
    notes: {
      rationale: journal?.rationale ?? null,
      postNotes: journal?.postNotes ?? null,
      reflection: (journal?.reflection ?? {}) as NotesDraft["reflection"],
      tags: data.tags,
      rulesFollowed: journal?.rulesFollowed ?? null,
      // a check left from another strategy (e.g. after a bulk retag) doesn't apply
      rulesCheck: journal?.rulesCheck?.strategyId === journal?.strategyId ? (journal?.rulesCheck ?? null) : null,
      exitReasonId: journal?.exitReasonId ?? null,
      emotionAfterId: journal?.emotionAfterId ?? null,
      processCompliant: journal?.processCompliant ?? null,
      mistakes: data.selected.mistakes,
    },
    manual: manual
      ? {
          coin: trade.coin,
          direction: trade.direction,
          status: trade.status,
          entry: journal?.manualEntry ?? trade.avgEntry ?? null,
          exit: journal?.manualExit ?? trade.avgExit ?? null,
          size: journal?.manualSize ?? trade.sizeUnits ?? null,
          entryTime: journal?.manualEntryTime ?? trade.entryTime ?? null,
          exitTime: journal?.manualExitTime ?? trade.exitTime ?? null,
          dca: data.dca,
        }
      : undefined,
  };
}

/** Draft → save payload, or a message explaining what's incomplete. */
export function toPayload(d: Draft): { input: BasicInput | null; error: string | null } {
  const rows = <T extends string>(xs: Row<T>[], keys: T[], what: string) => {
    const kept = xs.filter((r) => keys.some((k) => r[k] !== null));
    if (kept.some((r) => keys.some((k) => r[k] === null))) return { error: `Complete or remove the empty ${what} row` };
    return { rows: kept as Record<T, number>[] };
  };
  const tp = rows(d.tpPartials, ["price", "pct"], "take-profit");
  if ("error" in tp) return { input: null, error: tp.error ?? null };
  let manual: BasicInput["manual"];
  if (d.manual) {
    const dca = rows(d.manual.dca, ["price", "size"], "partial-entry");
    if ("error" in dca) return { input: null, error: dca.error ?? null };
    if (!d.manual.coin.trim()) return { input: null, error: "Enter a pair" };
    manual = { ...d.manual, coin: d.manual.coin.trim(), dca: dca.rows };
  }
  return { input: { ...d, tpPartials: tp.rows, manual }, error: null };
}

export type ProtectionState = TradeEditData["protection"];
export type ProtectionField = "stopLoss" | "takeProfit" | "tpPartials";

/** Baseline of the auto-detectable fields as last loaded/saved (see ProtectionBaseSchema). */
export function protectionBase(
  d: Pick<Draft, "stopLoss" | "takeProfit" | "tpPartials"> & {
    system?: Draft["system"];
    analysis?: Draft["analysis"];
    notes?: Draft["notes"];
  },
) {
  return {
    // the Analysis and Notes tabs too: the server writes only the fields changed since the page loaded
    analysis: d.analysis,
    notes: d.notes,
    // the system fields too: the server writes only the ones changed since (src/server/trades/journal.ts)
    system: d.system,
    stopLoss: d.stopLoss,
    takeProfit: d.takeProfit,
    tpPartials: d.tpPartials.filter((r) => r.price !== null && r.pct !== null) as { price: number; pct: number }[],
  };
}
