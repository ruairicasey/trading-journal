/**
 * Your trading system's per-trade criteria (Phase 4, item 1). Fixed option lists, stored on the journal by key so a
 * label can be reworded without touching old trades. No DB imports: shared by the schema, server code and the forms.
 *
 * Auto values never get written by sync. 2R minimum and stop loss set are worked out from the trade when you haven't
 * answered (null = auto); order type comes from the first entry fill (maker = Limit, taker = Market) unless you pick one.
 */
import { rewardRisk } from "./trade-math";

/**
 * Every criterion a trade can have ticked, in display order. To add one (e.g. a range criterion), add its key here,
 * its label below, and leave it out of RETIRED_CRITERIA. Every ticked key counts towards the setup tier.
 */
export const A_TIER_CRITERIA = ["sr", "range", "key_level", "hvb", "hvb_1h", "daily_ema", "weekly_ema", "trader"] as const;
export type ATierCriterion = (typeof A_TIER_CRITERIA)[number];
export const A_TIER_LABEL: Record<ATierCriterion, string> = {
  sr: "Long Support or Short Resistance (retired)",
  range: "Long Range Low or Short Range High",
  key_level: "Key Level Confluence",
  hvb: "HVBs (legacy, timeframe not recorded)",
  hvb_1h: "1H+ HVB at the level",
  daily_ema: "Daily EMAs",
  weekly_ema: "Weekly EMAs",
  trader: "Trader Confluence",
};
/**
 * No longer offered for new picks. Past trades that have one keep it (it still counts, so their setup tier doesn't
 * change) and can untick it, but nothing can tick it again.
 */
export const RETIRED_CRITERIA: readonly ATierCriterion[] = ["sr", "hvb"];
/** what you can pick today */
export const ACTIVE_CRITERIA = A_TIER_CRITERIA.filter((k) => !RETIRED_CRITERIA.includes(k));
export const isRetiredCriterion = (k: string) => (RETIRED_CRITERIA as readonly string[]).includes(k);
/** A list about to be saved, with any retired criterion the trade didn't already have taken out. */
export function withoutNewRetired<K extends string>(next: readonly K[], stored: readonly string[]): K[] {
  return next.filter((k) => !isRetiredCriterion(k) || stored.includes(k));
}

/** "Trade type" in the UI (the older planned / reactive field is a different thing and stays). */
export const TRADE_STYLES = ["scalp", "mtf", "htf_swing", "generational"] as const;
export type TradeStyle = (typeof TRADE_STYLES)[number];
export const TRADE_STYLE_LABEL: Record<TradeStyle, string> = {
  scalp: "Scalp",
  mtf: "MTF",
  htf_swing: "HTF swing",
  generational: "Generational",
};

export const ENTRY_APPROACHES = ["reacting", "predicting"] as const;
export type EntryApproach = (typeof ENTRY_APPROACHES)[number];
export const ENTRY_APPROACH_LABEL: Record<EntryApproach, string> = { reacting: "Reacting", predicting: "Predicting" };

export const ORDER_TYPES = ["limit", "market"] as const;
export type OrderType = (typeof ORDER_TYPES)[number];
export const ORDER_TYPE_LABEL: Record<OrderType, string> = { limit: "Limit", market: "Market" };

export const RULE_BREAKS = ["two_r", "a_tier_criteria", "a_tier_setup", "sizing", "stop_loss"] as const;
export type RuleBreak = (typeof RULE_BREAKS)[number];
export const RULE_BREAK_LABEL: Record<RuleBreak, string> = {
  two_r: "2R Minimum",
  a_tier_criteria: "A Tier Criteria",
  a_tier_setup: "A Tier Setup (at least 2 criteria)",
  sizing: "Sizing",
  stop_loss: "Stop Loss",
};

export const MIN_RR = 2;

/** Planned reward ÷ risk from entry, stop and target (null unless all three exist and the stop is on the losing side). */
export const plannedRR = rewardRisk;

/** 2R minimum met, worked out (null when it can't be: no entry, stop or target). A tiny tolerance absorbs float noise. */
export const autoTwoR = (rr: number | null) => (rr === null ? null : rr >= MIN_RR - 1e-9);

/** Your answer wins; otherwise the auto value. */
export const effective = <T>(override: T | null | undefined, auto: T | null): T | null => override ?? auto;

/** The order type the opening fill implies: a taker fill (crossed the book) is Market, a maker fill Limit. */
export const orderTypeFromCrossed = (crossed: boolean | number | null | undefined): OrderType | null =>
  crossed == null ? null : crossed ? "market" : "limit";

/** Yes/no answers that mean a rule broke, mapped to the "Which rule broke" option they imply. */
export function impliedBreaks(v: { twoR: boolean | null; stopSet: boolean | null; sizingOk: boolean | null }): RuleBreak[] {
  return [
    ...(v.twoR === false ? (["two_r"] as const) : []),
    ...(v.sizingOk === false ? (["sizing"] as const) : []),
    ...(v.stopSet === false ? (["stop_loss"] as const) : []),
  ];
}

/**
 * Why "All rules followed: Yes" disagrees with the fields above it (empty when it doesn't, or isn't Yes).
 * Only flags; it never changes your answer.
 */
export function rulesConflicts(v: {
  rulesFollowed: "yes" | "partial" | "no" | null;
  rulesBroken: readonly RuleBreak[];
  twoR: boolean | null;
  stopSet: boolean | null;
  sizingOk: boolean | null;
}): string[] {
  if (v.rulesFollowed !== "yes") return [];
  const broken = new Set<RuleBreak>([...v.rulesBroken, ...impliedBreaks(v)]);
  return RULE_BREAKS.filter((r) => broken.has(r)).map((r) => RULE_BREAK_LABEL[r]);
}

/** Option keys whose label contains the search term (case-insensitive), for full-text search. */
export function keysMatching<K extends string>(labels: Record<K, string>, term: string): K[] {
  const q = term.toLowerCase();
  return (Object.keys(labels) as K[]).filter((k) => labels[k].toLowerCase().includes(q));
}

/** Keep only known keys, de-duplicated, in the list's own order (stored arrays may predate a list change). */
export function cleanKeys<K extends string>(list: readonly K[], raw: readonly string[] | null | undefined): K[] {
  const set = new Set(raw ?? []);
  return list.filter((k) => set.has(k));
}

/** Trades filter pills and the filter panel: the system filters' names and option labels. */
export const SYSTEM_FILTERS = {
  crit: { label: "A Tier criterion", options: A_TIER_LABEL },
  style: { label: "Trade type", options: TRADE_STYLE_LABEL },
  approach: { label: "Reacting or predicting", options: ENTRY_APPROACH_LABEL },
  order: { label: "Order type", options: ORDER_TYPE_LABEL },
  broke: { label: "Rule broken", options: RULE_BREAK_LABEL },
  twoR: { label: "2R minimum", options: { yes: "Yes", no: "No" } },
  stopSet: { label: "Stop loss set", options: { yes: "Yes", no: "No" } },
  sizing: { label: "Sizing rules followed", options: { yes: "Yes", no: "No" } },
  mgmt: {
    label: "Breakeven rule",
    options: { "be-missed": "1.5R without breakeven", "gave-back": "Winner closed as loser" },
  },
  thesis: { label: "Generational thesis", options: { missing: "Missing" } },
  inPrep: { label: "In the prep", options: { yes: "In the prep", no: "Not in prep", unmarked: "Not marked" } },
  tier: {
    label: "Setup tier",
    options: { a_plus: "A+", a: "A", not_a: "Not A tier", unassessed: "Not assessed" },
  },
} as const satisfies Record<string, { label: string; options: Record<string, string> }>;
export type SystemFilterKey = keyof typeof SYSTEM_FILTERS;

/** "Broke: Sizing", "2R minimum: No"… for a filter pill; null for other filters. */
export function systemFilterLabel(k: string, v: unknown): string | null {
  if (!(k in SYSTEM_FILTERS)) return null;
  const f = SYSTEM_FILTERS[k as SystemFilterKey];
  const opt = (f.options as Record<string, string>)[String(v)] ?? String(v);
  if (k === "mgmt") return opt;
  if (k === "thesis") return "No Generational thesis";
  if (k === "inPrep") return v === "unmarked" ? "Prep not marked" : opt;
  if (k === "tier") return v === "a_plus" || v === "a" ? `${opt} setups` : opt;
  return k === "broke" ? `Broke: ${opt}` : k === "crit" || k === "style" || k === "approach" || k === "order" ? opt : `${f.label}: ${opt}`;
}

/**
 * Setup tier (Phase 4, item 3), worked out from the A Tier Criteria ticked and never stored: 3+ is A+, 2 is A, fewer is
 * "Not A tier". A trade with none ticked is "Not assessed" if it was opened before you started ticking criteria
 * (`since`: when you first saved a trade with any, a setting), so older trades aren't all flagged; trades opened after
 * that with none ticked count as not A tier. A trade not entered yet (planned) counts as after. The manual grade is separate.
 */
export const SETUP_TIERS = ["a_plus", "a", "not_a", "unassessed"] as const;
export type SetupTier = (typeof SETUP_TIERS)[number];
export const SETUP_TIER_LABEL: Record<SetupTier, string> = {
  a_plus: "A+",
  a: "A",
  not_a: "Not A tier",
  unassessed: "Not assessed",
};

export function setupTier(count: number, entryTime: number | null, since: number | null): SetupTier {
  if (count >= 3) return "a_plus";
  if (count === 2) return "a";
  if (count === 1) return "not_a";
  return since !== null && (entryTime === null || entryTime >= since) ? "not_a" : "unassessed";
}

/**
 * Generational thesis gate (Phase 4, item 5): a Generational trade needs a written thesis in its rationale ("Why did
 * you take this trade?") before it can count as rule-compliant. Your answers are never changed; Analytics and scores
 * read "Rules followed: Yes" as Partial and "Process compliant: Yes" as No while the thesis is missing.
 */
export const thesisMissing = (tradeStyle: string | null | undefined, rationale: string | null | undefined) =>
  tradeStyle === "generational" && !(rationale ?? "").trim();

export function gateCompliance<R extends "yes" | "partial" | "no" | null>(
  v: { rulesFollowed: R; processCompliant: boolean | null },
  missing: boolean,
) {
  if (!missing) return v;
  return {
    rulesFollowed: (v.rulesFollowed === "yes" ? "partial" : v.rulesFollowed) as R | "partial",
    processCompliant: v.processCompliant === true ? false : v.processCompliant,
  };
}
