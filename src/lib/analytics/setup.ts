/** Analytics → Setup: what you trade and how you set it up. Pure functions over closed trades. */
import { GRADES, HTF_TIMEFRAMES } from "../enums";
import {
  A_TIER_CRITERIA,
  A_TIER_LABEL,
  ENTRY_APPROACH_LABEL,
  ENTRY_APPROACHES,
  ORDER_TYPE_LABEL,
  ORDER_TYPES,
  SETUP_TIER_LABEL,
  SETUP_TIERS,
  TRADE_STYLE_LABEL,
  TRADE_STYLES,
} from "../criteria";
import { groupBy } from "./group";
import type { AnalyticsTrade, Breakdown } from "./types";

const UNSET = { key: "__none", label: "Not set" };

export type SetupWidgetId =
  | "pair"
  | "tier"
  | "in-prep"
  | "a-tier"
  | "a-tier-count"
  | "style"
  | "setup-style"
  | "fib-level"
  | "approach"
  | "order-type"
  | "direction"
  | "trade-type"
  | "grade"
  | "strategy"
  | "confluence-count"
  | "confluence"
  | "htf-count"
  | "htf"
  | "htf-combo";

export const SETUP_WIDGETS: { id: SetupWidgetId; title: string; description: string }[] = [
  { id: "pair", title: "By pair", description: "Which markets pay you" },
  { id: "direction", title: "Long vs short", description: "Is one side your edge?" },
  { id: "tier", title: "By setup tier", description: "A+ (3+ criteria), A (2) and not A tier, from the criteria you ticked" },
  { id: "in-prep", title: "In the prep vs not", description: "Trades you marked as one of the day's prep A Tier Setups, against unplanned ones" },
  { id: "a-tier", title: "By A Tier criterion", description: "Each criterion's record (a trade counts once per criterion ticked)" },
  { id: "a-tier-count", title: "By number of A Tier criteria", description: "Do more criteria mean better trades?" },
  { id: "style", title: "By trade type", description: "Scalp, MTF, HTF swing or generational" },
  { id: "setup-style", title: "Mean reversion vs momentum", description: "Your Trade style on each trade" },
  { id: "fib-level", title: "By fib level", description: "Each Fibonacci level traded, against No fib level (and trades not answered yet)" },
  { id: "approach", title: "Reacting vs predicting", description: "Entries reacting to price against entries predicting it" },
  { id: "order-type", title: "Limit vs market", description: "Your order type, else the opening fill (maker = limit, taker = market)" },
  { id: "trade-type", title: "Planned vs reactive", description: "Setups you planned against trades taken on the fly" },
  { id: "grade", title: "By grade", description: "Do your A+ setups really outperform?" },
  { id: "strategy", title: "By strategy", description: "Each strategy's record" },
  { id: "confluence-count", title: "By number of confluences", description: "Does more confluence mean better trades?" },
  { id: "confluence", title: "By confluence", description: "Each confluence's record (a trade counts once per confluence)" },
  { id: "htf-count", title: "By number of HTF confluences", description: "How many higher timeframes agreed" },
  { id: "htf", title: "By HTF timeframe", description: "Which higher timeframes matter (a trade counts once per HTF)" },
  { id: "htf-combo", title: "Best HTF combinations", description: "Exact sets of higher timeframes, most traded first" },
];

const countLabel = (n: number, cap: number, unit: string) => (n >= cap ? `${cap}+ ${unit}` : `${n} ${unit}`);

export function setupBreakdowns(trades: AnalyticsTrade[], opts: { minN?: number; topN?: number } = {}): Record<SetupWidgetId, Breakdown> {
  const minN = opts.minN ?? 5;
  const topN = opts.topN ?? 12;
  const total = trades.length;
  const bd = (id: SetupWidgetId, buckets: Breakdown["buckets"]): Breakdown => ({ id, buckets, total, minN });
  const g = <K>(fn: (t: AnalyticsTrade) => K, o: Parameters<typeof groupBy>[2] = {}) =>
    groupBy(trades, fn as never, { minN, ...o });

  const confCount = (t: AnalyticsTrade) => Math.min(t.confluences.length, 5);
  const htfCount = (t: AnalyticsTrade) => Math.min(t.htf.length, 4);
  const htfOrder = (a: string, b: string) => HTF_TIMEFRAMES.indexOf(a as never) - HTF_TIMEFRAMES.indexOf(b as never);

  return {
    pair: bd("pair", g((t) => ({ key: t.coin, label: t.displayPair })).slice(0, topN)),
    tier: bd(
      "tier",
      g((t) => {
        const k = t.tier ?? "unassessed";
        return { key: k, label: SETUP_TIER_LABEL[k] };
      }, { order: [...SETUP_TIERS] }),
    ),
    "in-prep": bd(
      "in-prep",
      g(
        (t) =>
          t.inPrep == null
            ? { key: UNSET.key, label: "Not marked" }
            : t.inPrep
              ? { key: "yes", label: "In the prep" }
              : { key: "no", label: "Not in prep" },
        { order: ["yes", "no", UNSET.key] },
      ),
    ),
    "a-tier": bd(
      "a-tier",
      g((t) => (t.aTierCriteria ?? []).map((c) => ({ key: c, label: A_TIER_LABEL[c] })), { order: [...A_TIER_CRITERIA] }),
    ),
    "a-tier-count": bd(
      "a-tier-count",
      g(
        (t) => {
          const n = (t.aTierCriteria ?? []).length;
          return { key: String(n), label: n === 1 ? "1 criterion" : `${n} criteria` };
        },
        { order: ["0", "1", "2", "3", "4", "5", "6"] },
      ),
    ),
    style: bd(
      "style",
      g((t) => (t.tradeStyle ? { key: t.tradeStyle, label: TRADE_STYLE_LABEL[t.tradeStyle] } : UNSET), {
        order: [...TRADE_STYLES, UNSET.key],
      }),
    ),
    "setup-style": bd(
      "setup-style",
      g((t) => (t.setupStyleId ? { key: t.setupStyleId, label: t.setupStyle ?? "Trade style" } : UNSET)),
    ),
    "fib-level": bd(
      "fib-level",
      // "No fib level" is a list answer; empty means not answered yet
      g((t) => (t.fibLevelId ? { key: t.fibLevelId, label: t.fibLevel ?? "Fib level" } : { key: UNSET.key, label: "Not recorded" })),
    ),
    approach: bd(
      "approach",
      g((t) => (t.entryApproach ? { key: t.entryApproach, label: ENTRY_APPROACH_LABEL[t.entryApproach] } : UNSET), {
        order: [...ENTRY_APPROACHES, UNSET.key],
      }),
    ),
    "order-type": bd(
      "order-type",
      g((t) => (t.orderType ? { key: t.orderType, label: ORDER_TYPE_LABEL[t.orderType] } : { key: UNSET.key, label: "Not known" }), {
        order: [...ORDER_TYPES, UNSET.key],
      }),
    ),
    direction: bd("direction", g((t) => ({ key: t.direction, label: t.direction === "long" ? "Long" : "Short" }), { order: ["long", "short"] })),
    "trade-type": bd(
      "trade-type",
      g((t) => (t.tradeType ? { key: t.tradeType, label: t.tradeType === "planned" ? "Planned" : "Reactive" } : UNSET), {
        order: ["planned", "reactive", UNSET.key],
      }),
    ),
    grade: bd("grade", g((t) => (t.grade ? { key: t.grade, label: t.grade } : UNSET), { order: [...GRADES, UNSET.key] })),
    strategy: bd("strategy", g((t) => (t.strategyId ? { key: t.strategyId, label: t.strategy ?? "Strategy" } : UNSET)).slice(0, topN)),
    "confluence-count": bd(
      "confluence-count",
      g((t) => ({ key: String(confCount(t)), label: countLabel(confCount(t), 5, "confluences").replace(/^1 confluences/, "1 confluence") }), {
        order: ["0", "1", "2", "3", "4", "5"],
      }),
    ),
    confluence: bd("confluence", g((t) => t.confluences.map((c) => ({ key: c.id, label: c.label }))).slice(0, topN)),
    "htf-count": bd(
      "htf-count",
      g((t) => ({ key: String(htfCount(t)), label: countLabel(htfCount(t), 4, "HTFs").replace(/^1 HTFs/, "1 HTF") }), { order: ["0", "1", "2", "3", "4"] }),
    ),
    htf: bd("htf", g((t) => t.htf.map((h) => ({ key: h, label: h })), { order: [...HTF_TIMEFRAMES] })),
    "htf-combo": bd(
      "htf-combo",
      g((t) => {
        if (!t.htf.length) return null;
        const set = [...new Set(t.htf)].sort(htfOrder);
        return { key: set.join("+"), label: set.join(" + ") };
      }).slice(0, topN),
    ),
  };
}
