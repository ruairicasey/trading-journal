/** Fixed enumerations shared by the schema, server code and client components (no DB imports). */
export const ACCOUNT_TYPES = ["crypto", "prop", "other"] as const;
export const WALLET_KINDS = ["main", "sub", "vault"] as const;
export const EXCHANGES = ["hyperliquid", "lighter"] as const;
export type Exchange = (typeof EXCHANGES)[number];
export const EXCHANGE_LABEL: Record<Exchange, string> = { hyperliquid: "Hyperliquid", lighter: "Lighter" };
export const isExchangeSource = (s: string | null | undefined): s is Exchange =>
  (EXCHANGES as readonly string[]).includes(s ?? "");
export const TRADE_SOURCES = ["hyperliquid", "lighter", "ctrader", "manual"] as const;
export type TradeSource = (typeof TRADE_SOURCES)[number];
/** "Hyperliquid", "Lighter", "cTrader" or "Manual" */
export const SOURCE_LABEL: Record<TradeSource, string> = { ...EXCHANGE_LABEL, ctrader: "cTrader", manual: "Manual" };
export const TRADE_STATUSES = ["planned", "open", "closed"] as const;
export const DIRECTIONS = ["long", "short"] as const;
export const MARKET_TYPES = ["perp", "hip3", "spot", "cfd"] as const;
export const GRADES = ["A+", "A", "B", "C", "D"] as const;
export const TIMEFRAME_CLASSES = ["LTF", "MTF", "HTF"] as const;
export const TIMEFRAMES = ["1m", "3m", "5m", "15m", "30m", "1H", "2H", "4H", "6H", "12H", "1D", "3D", "1W", "1M"] as const;
export const HTF_TIMEFRAMES = ["30m", "1H", "2H", "4H", "6H", "12H", "1D", "3D", "1W", "1M"] as const;
export const MARKET_CONDITIONS = ["trending", "ranging", "volatile", "choppy"] as const;
export const TRADE_TYPES = ["planned", "reactive"] as const;
export const RULES_FOLLOWED = ["yes", "partial", "no"] as const;
export const SIZE_MODES = ["position", "risk"] as const;
export const VOCAB_KINDS = [
  "strategy",
  "confluence",
  "sl_reason",
  "tp_reason",
  "checklist",
  "exit_reason",
  "mistake",
  "emotion",
  "trader",
  "entry_trigger",
  "setup_style",
  "fib_level",
] as const;
export type VocabKind = (typeof VOCAB_KINDS)[number];
