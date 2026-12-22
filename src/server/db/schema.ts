/**
 * Database schema.
 *
 * OWNERSHIP RULE — the core invariant of this app:
 *   [X] exchange-owned: written ONLY by sync/reconstruction. Never editable in the UI.
 *   [U] user-owned:     written ONLY by the user. Sync never touches these.
 * A re-sync (any range, any number of times) must never overwrite a [U] field.
 *
 * Conventions (kept Postgres-portable): text ids (nanoid), integer ms timestamps (UTC),
 * REAL for computed money, raw Hyperliquid numeric strings kept verbatim as TEXT,
 * booleans as integer {mode:"boolean"}, JSON as text {mode:"json"}.
 */
import { sql } from "drizzle-orm";
import { index, integer, primaryKey, real, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { nanoid } from "nanoid";

const id = () =>
  text("id")
    .primaryKey()
    .$defaultFn(() => nanoid());
const createdAt = () =>
  integer("created_at", { mode: "number" })
    .notNull()
    .$defaultFn(() => Date.now());
const updatedAt = () =>
  integer("updated_at", { mode: "number" })
    .notNull()
    .$defaultFn(() => Date.now())
    .$onUpdateFn(() => Date.now());

// ─── Enumerations (fixed by the app; user-editable lists live in vocab_items) ───────
import {
  ACCOUNT_TYPES,
  WALLET_KINDS,
  EXCHANGES,
  TRADE_SOURCES,
  TRADE_STATUSES,
  DIRECTIONS,
  MARKET_TYPES,
  GRADES,
  TIMEFRAME_CLASSES,
  TIMEFRAMES,
  HTF_TIMEFRAMES,
  MARKET_CONDITIONS,
  TRADE_TYPES,
  RULES_FOLLOWED,
  SIZE_MODES,
  VOCAB_KINDS,
  type VocabKind,
} from "../../lib/enums";
import type { RulesCheck } from "../../lib/rules-check";
import { ENTRY_APPROACHES, ORDER_TYPES, TRADE_STYLES } from "../../lib/criteria";
import { PREP_STATUSES } from "../../lib/prep";

export {
  ACCOUNT_TYPES,
  WALLET_KINDS,
  EXCHANGES,
  TRADE_SOURCES,
  TRADE_STATUSES,
  DIRECTIONS,
  MARKET_TYPES,
  GRADES,
  TIMEFRAME_CLASSES,
  TIMEFRAMES,
  HTF_TIMEFRAMES,
  MARKET_CONDITIONS,
  TRADE_TYPES,
  RULES_FOLLOWED,
  SIZE_MODES,
  VOCAB_KINDS,
};
export type { VocabKind };

// ─── [U] settings ───────────────────────────────────────────────────────────────────
export const settings = sqliteTable("settings", {
  key: text("key").primaryKey(),
  value: text("value", { mode: "json" }).notNull(),
  updatedAt: updatedAt(),
});

// ─── [U] accounts ───────────────────────────────────────────────────────────────────
export const accounts = sqliteTable("accounts", {
  id: id(),
  name: text("name").notNull(),
  type: text("type", { enum: ACCOUNT_TYPES }).notNull().default("crypto"),
  startingBalance: real("starting_balance").notNull().default(0),
  standardRiskPct: real("standard_risk_pct").notNull().default(1),
  currency: text("currency").notNull().default("USD"),
  /** "Journal starts on": views hide trades opened before this (UTC ms) unless set to All time; null = no floor */
  journalStart: integer("journal_start"),
  /** Risk rules (null = off): stop for the day at this realised loss ($), after this many trades, or this many losses in a row */
  dailyLossLimit: real("daily_loss_limit"),
  maxTradesPerDay: integer("max_trades_per_day"),
  maxLossStreak: integer("max_loss_streak"),
  /** Monthly goals (null = off): realised net target ($), most trades to open, share of closed trades reviewed (%) */
  goalMonthlyNet: real("goal_monthly_net"),
  goalMonthlyTrades: integer("goal_monthly_trades"),
  goalReviewPct: integer("goal_review_pct"),
  archived: integer("archived", { mode: "boolean" }).notNull().default(false),
  sort: integer("sort").notNull().default(0),
  createdAt: createdAt(),
});

// ─── [U+X] wallets ──────────────────────────────────────────────────────────────────
export const wallets = sqliteTable(
  "wallets",
  {
    id: id(),
    // [U]
    accountId: text("account_id")
      .notNull()
      .references(() => accounts.id),
    address: text("address").notNull(), // lowercase; stored in DB only, never in code
    exchange: text("exchange", { enum: EXCHANGES }).notNull().default("hyperliquid"),
    /** Lighter account index (a wallet can hold several); always 0 for Hyperliquid, so the unique index holds */
    accountIndex: integer("account_index").notNull().default(0),
    label: text("label").notNull().default("Main"),
    kind: text("kind", { enum: WALLET_KINDS }).notNull().default("main"),
    enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
    autoSync: integer("auto_sync", { mode: "boolean" }).notNull().default(true),
    createdAt: createdAt(),
    // [X] sync bookkeeping
    lastFillTime: integer("last_fill_time"),
    oldestFillTime: integer("oldest_fill_time"),
    backfillCursor: integer("backfill_cursor"), // resumable chunked backfill
    backfillCompletedAt: integer("backfill_completed_at"),
    lastSyncedAt: integer("last_synced_at"),
    lastSuccessAt: integer("last_success_at"),
    lastFundingTime: integer("last_funding_time"), // funding sync cursor, saved after every page
    // [X] non-funding ledger cursor (saved after every page) and the account mode it was classified under
    lastLedgerTime: integer("last_ledger_time"),
    /** set once the ledger backfill has reached the present: the balance view needs the full history */
    ledgerCompletedAt: integer("ledger_completed_at"),
    /** set once the funding backfill has reached the present (the balance view needs every payment) */
    fundingCompletedAt: integer("funding_completed_at"),
    accountMode: text("account_mode"), // e.g. "unifiedAccount" (spot stablecoins are the perp collateral)
    historyTruncated: integer("history_truncated", { mode: "boolean" }).notNull().default(false),
  },
  // one address can trade on several exchanges, and hold several Lighter accounts
  (t) => [uniqueIndex("wallets_exchange_address_uq").on(t.exchange, t.address, t.accountIndex)],
);

// ─── [X] sync_runs ──────────────────────────────────────────────────────────────────
export const syncRuns = sqliteTable(
  "sync_runs",
  {
    id: id(),
    walletId: text("wallet_id")
      .notNull()
      .references(() => wallets.id),
    trigger: text("trigger", { enum: ["manual", "auto", "cron", "range", "backfill"] }).notNull(),
    rangeStart: integer("range_start"),
    rangeEnd: integer("range_end"),
    startedAt: integer("started_at").notNull(),
    finishedAt: integer("finished_at"),
    status: text("status", { enum: ["running", "success", "partial", "error"] }).notNull(),
    pages: integer("pages").notNull().default(0),
    fillsFetched: integer("fills_fetched").notNull().default(0),
    fillsNew: integer("fills_new").notNull().default(0),
    tradesTouched: integer("trades_touched").notNull().default(0),
    gapsDetected: integer("gaps_detected").notNull().default(0),
    done: integer("done", { mode: "boolean" }).notNull().default(true),
    error: text("error"),
  },
  (t) => [index("sync_runs_wallet_started_idx").on(t.walletId, t.startedAt)],
);

// ─── [X] fills (raw Hyperliquid fills; never deleted) ───────────────────────────────
export const fills = sqliteTable(
  "fills",
  {
    walletId: text("wallet_id")
      .notNull()
      .references(() => wallets.id),
    tid: integer("tid").notNull(),
    coin: text("coin").notNull(),
    dex: text("dex").notNull().default(""),
    marketType: text("market_type", { enum: MARKET_TYPES }).notNull(),
    px: text("px").notNull(),
    sz: text("sz").notNull(),
    side: text("side", { enum: ["B", "A"] }).notNull(),
    time: integer("time").notNull(),
    startPosition: text("start_position").notNull(),
    dir: text("dir").notNull(),
    closedPnl: text("closed_pnl").notNull(),
    fee: text("fee").notNull(),
    feeToken: text("fee_token").notNull(),
    builderFee: text("builder_fee"),
    hash: text("hash").notNull(),
    oid: integer("oid").notNull(),
    crossed: integer("crossed", { mode: "boolean" }).notNull(),
    liquidation: text("liquidation", { mode: "json" }),
    twapId: integer("twap_id"),
    raw: text("raw", { mode: "json" }).notNull(),
    ingestedAt: integer("ingested_at")
      .notNull()
      .$defaultFn(() => Date.now()),
  },
  (t) => [
    primaryKey({ columns: [t.walletId, t.tid] }),
    index("fills_wallet_coin_time_idx").on(t.walletId, t.coin, t.time),
    index("fills_wallet_time_idx").on(t.walletId, t.time),
  ],
);

// ─── [X] funding_events (raw; attributed to trades in Phase 2) ──────────────────────
// `hash` is kept for reference only; it is the all-zero hash in practice.
export const fundingEvents = sqliteTable(
  "funding_events",
  {
    walletId: text("wallet_id")
      .notNull()
      .references(() => wallets.id),
    hash: text("hash").notNull(),
    coin: text("coin").notNull(),
    time: integer("time").notNull(),
    usdc: text("usdc").notNull(),
    szi: text("szi").notNull(),
    fundingRate: text("funding_rate").notNull(),
    tradeId: text("trade_id"),
  },
  // Keyed by (wallet, coin, time): Hyperliquid returns the all-zero hash on every funding row (verified
  // live 2026-11), so the hash cannot identify a payment. Funding is paid at most once per coin per time.
  (t) => [primaryKey({ columns: [t.walletId, t.coin, t.time] })],
);

// ─── [X] orders (Hyperliquid order history, one row per order id; never deleted) ─────
// historicalOrders returns one row per status change (an "open" snapshot when placed, then e.g. "canceled"
// or "triggered"), so rows are merged per oid: placed_at = first placement, status = latest change.
export const ORDER_PROTECTION_SOURCES = ["auto", "user"] as const;
export type ProtectionSource = (typeof ORDER_PROTECTION_SOURCES)[number];

export const orders = sqliteTable(
  "orders",
  {
    walletId: text("wallet_id")
      .notNull()
      .references(() => wallets.id),
    oid: integer("oid").notNull(),
    coin: text("coin").notNull(),
    side: text("side", { enum: ["B", "A"] }).notNull(),
    orderType: text("order_type").notNull(), // "Market", "Limit", "Stop Market", "Take Profit Limit", …
    isTrigger: integer("is_trigger", { mode: "boolean" }).notNull(),
    triggerPx: real("trigger_px"),
    triggerCondition: text("trigger_condition"),
    limitPx: real("limit_px"),
    reduceOnly: integer("reduce_only", { mode: "boolean" }).notNull(),
    isPositionTpsl: integer("is_position_tpsl", { mode: "boolean" }).notNull(),
    origSz: real("orig_sz"), // 0 for position TP/SL (whole position)
    placedAt: integer("placed_at").notNull(),
    status: text("status").notNull(),
    statusAt: integer("status_at").notNull(),
    /** when the order stopped being live (cancelled, triggered, filled, …); null while open */
    endedAt: integer("ended_at"),
    raw: text("raw", { mode: "json" }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.walletId, t.oid] }),
    index("orders_wallet_coin_placed_idx").on(t.walletId, t.coin, t.placedAt),
  ],
);

// ─── [X] ledger_events: deposits, withdrawals, transfers, vault flows (never deleted) ─────
// Keyed by a digest of (time, hash, delta): hashes repeat across entries of one transaction.
export const ledgerEvents = sqliteTable(
  "ledger_events",
  {
    walletId: text("wallet_id")
      .notNull()
      .references(() => wallets.id),
    uid: text("uid").notNull(),
    time: integer("time").notNull(),
    hash: text("hash").notNull(),
    type: text("type").notNull(),
    delta: text("delta", { mode: "json" }).notNull(),
    /** classification for the wallet's account mode (see src/server/hyperliquid/ledger.ts) */
    kind: text("kind").notNull(),
    /** signed effect on the trading collateral, USD */
    usd: real("usd").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.walletId, t.uid] }),
    index("ledger_wallet_time_idx").on(t.walletId, t.time),
  ],
);

// ─── [X] Lighter sync state (src/server/lighter): one row per Lighter wallet ─────────
export const lighterState = sqliteTable("lighter_state", {
  walletId: text("wallet_id")
    .primaryKey()
    .references(() => wallets.id),
  /** read-only API token, AES-256-GCM (key derived from AUTH_SECRET); null once removed */
  tokenEnc: text("token_enc"),
  tokenExpiresAt: integer("token_expires_at"),
  /** newest fill time of the last pass that ran to its end: everything up to here is stored */
  fillsThrough: integer("fills_through"),
  /** a pass in progress: the API's opaque cursor, and what fillsThrough becomes when the pass ends */
  fillsCursor: text("fills_cursor"),
  passThrough: integer("pass_through"),
  /** inactive-order window end (ms) of the last complete order pass */
  ordersThrough: integer("orders_through"),
  /** an order pass in progress: its cursor, window start and the time it began */
  ordersCursor: text("orders_cursor"),
  ordersPassSince: integer("orders_pass_since"),
  ordersPassStart: integer("orders_pass_start"),
  /** set while the stored ledger + P&L + funding matches the exchange's collateral; the balance view needs it */
  reconciledAt: integer("reconciled_at"),
});

// ─── [X] cTrader Open API (src/server/ctrader) ──────────────────────────────────────
// One OAuth grant, "accounts" (view-only) scope. Tokens are encrypted at rest (AES-256-GCM, CTRADER_TOKEN_KEY).
export const ctraderConnections = sqliteTable("ctrader_connections", {
  id: id(),
  accessTokenEnc: text("access_token_enc").notNull(),
  refreshTokenEnc: text("refresh_token_enc").notNull(),
  accessExpiresAt: integer("access_expires_at").notNull(),
  /** a refresh in progress until this time (refresh tokens rotate: two concurrent refreshes would lose one) */
  refreshingUntil: integer("refreshing_until"),
  lastError: text("last_error"),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const ctraderAccounts = sqliteTable("ctrader_accounts", {
  /** cTrader's ctidTraderAccountId */
  ctid: integer("ctid").primaryKey(),
  connectionId: text("connection_id").references(() => ctraderConnections.id),
  // [U] which journal account its trades go to, and whether to sync it
  accountId: text("account_id")
    .notNull()
    .references(() => accounts.id),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
  // [X] from the API
  isLive: integer("is_live", { mode: "boolean" }).notNull(),
  traderLogin: integer("trader_login"),
  broker: text("broker"),
  currency: text("currency"),
  moneyDigits: integer("money_digits"),
  registeredAt: integer("registered_at"),
  /** deals are fully fetched up to this time (cursor, saved after every window) */
  dealsSyncedTo: integer("deals_synced_to"),
  lastSyncedAt: integer("last_synced_at"),
  lastSuccessAt: integer("last_success_at"),
  lastError: text("last_error"),
  /** the journal account discovery created for it, and whether its starting balance still awaits the first full
   *  history read (sync only ever fills that one account's starting balance, once) */
  createdAccountId: text("created_account_id"),
  startingBalancePending: integer("starting_balance_pending", { mode: "boolean" }).notNull().default(false),
  createdAt: createdAt(),
});

/** Raw cTrader deals (executions); never deleted. Money already divided by 10^moneyDigits. */
export const ctraderDeals = sqliteTable(
  "ctrader_deals",
  {
    ctid: integer("ctid").notNull(),
    dealId: integer("deal_id").notNull(),
    positionId: integer("position_id").notNull(),
    orderId: integer("order_id").notNull(),
    symbolId: integer("symbol_id").notNull(),
    symbol: text("symbol").notNull(),
    side: text("side", { enum: ["B", "S"] }).notNull(),
    status: integer("status").notNull(),
    volume: real("volume").notNull(), // filled units (API cents ÷ 100)
    price: real("price"),
    time: integer("time").notNull(), // executionTimestamp
    commission: real("commission").notNull().default(0),
    baseToUsd: real("base_to_usd"),
    /** closing deals only: realised gross, swap, commission, conversion fee, closed units, balance after */
    close: text("close", { mode: "json" }).$type<{
      entryPrice: number;
      gross: number;
      swap: number;
      commission: number;
      conversionFee: number;
      units: number;
      balance: number;
    }>(),
    raw: text("raw", { mode: "json" }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.ctid, t.dealId] }), index("ctrader_deals_position_idx").on(t.ctid, t.positionId)],
);

/** Raw cTrader orders (stop loss / take profit detection, src/server/ctrader/protection.ts); never deleted. */
export const ctraderOrders = sqliteTable(
  "ctrader_orders",
  {
    ctid: integer("ctid").notNull(),
    orderId: integer("order_id").notNull(),
    positionId: integer("position_id"),
    orderType: integer("order_type"),
    /** ProtoOAOrderStatus: 2 = filled, 5 = cancelled, … */
    orderStatus: integer("order_status"),
    closing: integer("closing", { mode: "boolean" }).notNull().default(false),
    time: integer("time").notNull(),
    executionPrice: real("execution_price"),
    stopPrice: real("stop_price"),
    limitPrice: real("limit_price"),
    stopLoss: real("stop_loss"),
    takeProfit: real("take_profit"),
    relativeStopLoss: integer("relative_stop_loss"),
    relativeTakeProfit: integer("relative_take_profit"),
    raw: text("raw", { mode: "json" }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.ctid, t.orderId] }), index("ctrader_orders_position_idx").on(t.ctid, t.positionId)],
);

/** Which closed positions' orders have been read, up to which close (a newer close makes it unread again). */
export const ctraderPositionsRead = sqliteTable(
  "ctrader_positions_read",
  {
    ctid: integer("ctid").notNull(),
    positionId: integer("position_id").notNull(),
    /** time of the latest close deal the read covered (null = only tried, it failed) */
    readThrough: integer("read_through"),
    triedAt: integer("tried_at").notNull(),
    /** error code of the last failed try, else null */
    error: text("error"),
  },
  (t) => [primaryKey({ columns: [t.ctid, t.positionId] })],
);

// ─── trades ([X] for source=hyperliquid|lighter|ctrader; [U] for source=manual) ──────────────
export type TradeFlags = {
  partialHistory?: boolean;
  gap?: boolean;
  superseded?: boolean;
  nonUsdcFee?: boolean;
  liquidated?: boolean;
  liquidationCounterparty?: boolean;
  entryImplied?: boolean;
  /** imported from a cTrader history file; the API replaces it on the next sync */
  imported?: boolean;
};

export const trades = sqliteTable(
  "trades",
  {
    id: id(),
    accountId: text("account_id")
      .notNull()
      .references(() => accounts.id),
    walletId: text("wallet_id").references(() => wallets.id),
    source: text("source", { enum: TRADE_SOURCES }).notNull(),
    externalKey: text("external_key"), // walletId:coin:firstTid — stable identity across rebuilds
    coin: text("coin").notNull(),
    displayPair: text("display_pair").notNull(),
    dex: text("dex").notNull().default(""),
    marketType: text("market_type", { enum: MARKET_TYPES }).notNull().default("perp"),
    direction: text("direction", { enum: DIRECTIONS }).notNull(),
    status: text("status", { enum: TRADE_STATUSES }).notNull(),
    avgEntry: real("avg_entry"),
    avgExit: real("avg_exit"),
    sizeUnits: real("size_units"), // max |position| held
    entryUnitsTotal: real("entry_units_total"),
    exitUnitsTotal: real("exit_units_total"),
    notionalUsd: real("notional_usd"),
    grossPnl: real("gross_pnl"),
    fees: real("fees"),
    funding: real("funding").notNull().default(0),
    netPnl: real("net_pnl"),
    returnPct: real("return_pct"),
    entryTime: integer("entry_time"),
    exitTime: integer("exit_time"),
    durationMs: integer("duration_ms"),
    fillCount: integer("fill_count").notNull().default(0),
    leverage: real("leverage"),
    liqPx: real("liq_px"),
    flags: text("flags", { mode: "json" }).$type<TradeFlags>().notNull().default({}),
    reconstructedAt: integer("reconstructed_at"),
    deletedAt: integer("deleted_at"), // soft delete: re-sync never resurrects
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("trades_external_key_uq").on(t.externalKey),
    index("trades_account_entry_idx").on(t.accountId, t.entryTime),
    index("trades_account_status_idx").on(t.accountId, t.status),
  ],
);

// ─── [X] trade_fills — fill legs; one fill can belong to two trades (a flip) ────────
export const tradeFills = sqliteTable(
  "trade_fills",
  {
    tradeId: text("trade_id")
      .notNull()
      .references(() => trades.id, { onDelete: "cascade" }),
    walletId: text("wallet_id").notNull(),
    tid: integer("tid").notNull(),
    role: text("role", { enum: ["entry", "exit"] }).notNull(),
    sz: real("sz").notNull(),
    px: real("px").notNull(),
    fee: real("fee").notNull(),
    closedPnl: real("closed_pnl").notNull(),
    time: integer("time").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.tradeId, t.walletId, t.tid, t.role] }),
    index("trade_fills_fill_idx").on(t.walletId, t.tid),
  ],
);

// ─── [U] vocab: one editable table for every journal list ──────────────────────────
export const vocabCategories = sqliteTable(
  "vocab_categories",
  {
    id: id(),
    kind: text("kind", { enum: VOCAB_KINDS }).notNull(),
    name: text("name").notNull(),
    sort: integer("sort").notNull().default(0),
    isCustom: integer("is_custom", { mode: "boolean" }).notNull().default(false),
    archived: integer("archived", { mode: "boolean" }).notNull().default(false),
  },
  (t) => [index("vocab_categories_kind_idx").on(t.kind, t.sort)],
);

export const vocabItems = sqliteTable(
  "vocab_items",
  {
    id: id(),
    kind: text("kind", { enum: VOCAB_KINDS }).notNull(),
    categoryId: text("category_id").references(() => vocabCategories.id),
    label: text("label").notNull(),
    description: text("description"),
    /** strategies only: the playbook's written rules, one per line (src/app/(app)/playbook) */
    rules: text("rules"),
    favorite: integer("favorite", { mode: "boolean" }).notNull().default(false),
    sort: integer("sort").notNull().default(0),
    archived: integer("archived", { mode: "boolean" }).notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [index("vocab_items_kind_idx").on(t.kind, t.categoryId, t.sort)],
);

// ─── [U] trade_journal — 1:1 with trades; the user's half of every trade ───────────
export const tradeJournal = sqliteTable("trade_journal", {
  tradeId: text("trade_id")
    .primaryKey()
    .references(() => trades.id),
  // Basic
  strategyId: text("strategy_id").references(() => vocabItems.id),
  stopLoss: real("stop_loss"),
  takeProfit: real("take_profit"),
  // Who set stop_loss / take_profit / the TP partials: "auto" (detected from your exchange orders; sync may
  // update it) or "user" (typed or cleared by you; sync never touches it). null = never set.
  stopLossSource: text("stop_loss_source", { enum: ORDER_PROTECTION_SOURCES }),
  takeProfitSource: text("take_profit_source", { enum: ORDER_PROTECTION_SOURCES }),
  tpPartialsSource: text("tp_partials_source", { enum: ORDER_PROTECTION_SOURCES }),
  sizeMode: text("size_mode", { enum: SIZE_MODES }).notNull().default("position"),
  plannedRiskUsd: real("planned_risk_usd"),
  leverageOverride: real("leverage_override"),
  session: text("session"),
  tradeType: text("trade_type", { enum: TRADE_TYPES }),
  feeOverride: real("fee_override"),
  // Analysis
  entryTimeframe: text("entry_timeframe", { enum: TIMEFRAMES }),
  timeframeClass: text("timeframe_class", { enum: TIMEFRAME_CLASSES }),
  marketCondition: text("market_condition", { enum: MARKET_CONDITIONS }),
  htfTimeframes: text("htf_timeframes", { mode: "json" }).$type<string[]>().notNull().default([]),
  emotionBeforeId: text("emotion_before_id").references(() => vocabItems.id),
  grade: text("grade", { enum: GRADES }),
  entryRetests: integer("entry_retests"),
  maxRReached: real("max_r_reached"),
  riskMultiplier: real("risk_multiplier"),
  // Notes / review
  rationale: text("rationale"),
  postNotes: text("post_notes"),
  reflection: text("reflection", { mode: "json" }).$type<Record<string, string>>().notNull().default({}),
  rulesFollowed: text("rules_followed", { enum: RULES_FOLLOWED }),
  /** which playbook rules you kept (src/lib/rules-check.ts); null = not ticked */
  rulesCheck: text("rules_check", { mode: "json" }).$type<RulesCheck>(),
  exitReasonId: text("exit_reason_id").references(() => vocabItems.id),
  emotionAfterId: text("emotion_after_id").references(() => vocabItems.id),
  processCompliant: integer("process_compliant", { mode: "boolean" }),
  // Your system's criteria (src/lib/criteria.ts), stored by key. The yes/no answers are yours only: null = not answered,
  // and the form then shows the auto value (2R from entry/stop/target, stop set from the stop loss).
  aTierCriteria: text("a_tier_criteria", { mode: "json" }).$type<string[]>().notNull().default([]),
  /** Trader Confluence: which traders (vocab_items kind "trader" ids). Any one also ticks the "trader" criterion; the
   *  criterion ticked with none picked = traders unknown (older trades). */
  traderIds: text("trader_ids", { mode: "json" }).$type<string[]>().notNull().default([]),
  /** what triggered the entry (vocab_items kind "entry_trigger"); not a criterion, so not in the setup tier */
  entryTriggerId: text("entry_trigger_id"),
  /** "Trade style" on screen: mean reversion or momentum (vocab_items kind "setup_style"; the column trade_style is the
   *  older "Trade type"). Informational, not in the setup tier. */
  setupStyleId: text("setup_style_id"),
  /** the Fibonacci level traded, if any (vocab_items kind "fib_level"); informational, not in the setup tier */
  fibLevelId: text("fib_level_id"),
  /** "Trade type": scalp / MTF / HTF swing / generational (tradeType above is planned vs reactive) */
  tradeStyle: text("trade_style", { enum: TRADE_STYLES }),
  entryApproach: text("entry_approach", { enum: ENTRY_APPROACHES }),
  /** your pick; null = from the fills (first entry fill maker → limit, taker → market) */
  orderType: text("order_type", { enum: ORDER_TYPES }),
  rulesBroken: text("rules_broken", { mode: "json" }).$type<string[]>().notNull().default([]),
  twoROk: integer("two_r_ok", { mode: "boolean" }),
  stopSet: integer("stop_set", { mode: "boolean" }),
  sizingOk: integer("sizing_ok", { mode: "boolean" }),
  /** was it one of the A Tier Setups in the prep for the day you opened it (null = not marked), and which line */
  inPrep: integer("in_prep", { mode: "boolean" }),
  prepSetup: text("prep_setup"),
  /** the prep_setups row it was (null = a line of the older text, or none); prep_setup keeps its wording when picked */
  prepSetupId: text("prep_setup_id"),
  /** where the rest of the position would be added: a level or zone, in your words */
  addRestAt: text("add_rest_at"),
  // Manual-trade inputs (source=manual only)
  manualEntry: real("manual_entry"),
  manualExit: real("manual_exit"),
  manualSize: real("manual_size"),
  manualEntryTime: integer("manual_entry_time"),
  manualExitTime: integer("manual_exit_time"),
  reviewedAt: integer("reviewed_at"),
  updatedAt: updatedAt(),
});

// [U] many-to-many: confluences, SL/TP reasons, ticked checklist items, mistakes
export const tradeVocab = sqliteTable(
  "trade_vocab",
  {
    tradeId: text("trade_id")
      .notNull()
      .references(() => trades.id),
    itemId: text("item_id")
      .notNull()
      .references(() => vocabItems.id),
    kind: text("kind", { enum: VOCAB_KINDS }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.tradeId, t.itemId] }), index("trade_vocab_item_idx").on(t.itemId)],
);

export const tradePartials = sqliteTable("trade_partials", {
  id: id(),
  tradeId: text("trade_id")
    .notNull()
    .references(() => trades.id),
  kind: text("kind", { enum: ["entry", "tp"] }).notNull(),
  price: real("price").notNull(),
  sizeUnits: real("size_units"),
  pct: real("pct"),
  sort: integer("sort").notNull().default(0),
});

export const stopMoves = sqliteTable(
  "stop_moves",
  {
    id: id(),
    tradeId: text("trade_id")
      .notNull()
      .references(() => trades.id),
    time: integer("time").notNull(),
    price: real("price").notNull(),
    note: text("note"),
    /** "auto" rows mirror your exchange stop orders and are rebuilt by sync; "user" rows are yours */
    source: text("source", { enum: ORDER_PROTECTION_SOURCES }).notNull().default("user"),
    oid: integer("oid"),
  },
  // per-trade lookups (analytics, search) without scanning every move
  (t) => [index("stop_moves_trade_idx").on(t.tradeId)],
);

export const notes = sqliteTable(
  "notes",
  {
    id: id(),
    accountId: text("account_id").references(() => accounts.id),
    date: integer("date").notNull(),
    title: text("title"),
    body: text("body").notNull().default(""),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("notes_account_date_idx").on(t.accountId, t.date)],
);

// ─── [U] prep_entries — daily prep (src/lib/prep.ts), one per local day; not tied to an account ───
export const prepEntries = sqliteTable(
  "prep_entries",
  {
    id: id(),
    /** local day "YYYY-MM-DD" in your timezone */
    date: text("date").notNull(),
    status: text("status", { enum: PREP_STATUSES }).notNull().default("not_started"),
    htfVwap: text("htf_vwap").notNull().default(""),
    mtfVwap: text("mtf_vwap").notNull().default(""),
    htfRange: text("htf_range").notNull().default(""),
    flow: text("flow").notNull().default(""),
    aTierSetups: text("a_tier_setups").notNull().default(""),
    alts: text("alts").notNull().default(""),
    onChain: text("on_chain").notNull().default(""),
    alertsDone: integer("alerts_done", { mode: "boolean" }).notNull().default(false),
    /** when the status last became Done (null = not done, or marked before this was recorded) */
    doneAt: integer("done_at"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex("prep_entries_date_uq").on(t.date)],
);

// ─── [U] prep_setups — a day's A Tier Setups as rows (level or zone, direction, notes), beside prep_entries'
//     a_tier_setups text, which is never converted. Removed rows are kept (deleted_at), so trades keep their link.
export const prepSetups = sqliteTable(
  "prep_setups",
  {
    id: id(),
    /** local day "YYYY-MM-DD", as prep_entries.date */
    date: text("date").notNull(),
    sort: integer("sort").notNull().default(0),
    level: text("level").notNull().default(""),
    direction: text("direction", { enum: DIRECTIONS }),
    /** one point per line */
    notes: text("notes").notNull().default(""),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    deletedAt: integer("deleted_at"),
  },
  (t) => [index("prep_setups_date_idx").on(t.date, t.sort)],
);

// ─── [U] prep_setup_trades — trades you linked to a setup on the Prep page (e.g. one still open from an earlier day).
//     The setup a trade was when you opened it is trade_journal.prep_setup_id.
export const prepSetupTrades = sqliteTable(
  "prep_setup_trades",
  {
    setupId: text("setup_id").notNull(),
    tradeId: text("trade_id").notNull(),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.setupId, t.tradeId] }), index("prep_setup_trades_trade_idx").on(t.tradeId)],
);

export const screenshots = sqliteTable(
  "screenshots",
  {
    id: id(),
    tradeId: text("trade_id").references(() => trades.id),
    noteId: text("note_id").references(() => notes.id),
    storageKey: text("storage_key").notNull(),
    sourceUrl: text("source_url"),
    caption: text("caption"),
    width: integer("width"),
    height: integer("height"),
    bytes: integer("bytes"),
    sort: integer("sort").notNull().default(0),
    createdAt: createdAt(),
  },
  (t) => [index("screenshots_trade_idx").on(t.tradeId, t.sort)],
);

export const tags = sqliteTable(
  "tags",
  {
    id: id(),
    name: text("name").notNull(),
  },
  (t) => [uniqueIndex("tags_name_uq").on(sql`lower(${t.name})`)],
);

export const tradeTags = sqliteTable(
  "trade_tags",
  {
    tradeId: text("trade_id")
      .notNull()
      .references(() => trades.id),
    tagId: text("tag_id")
      .notNull()
      .references(() => tags.id),
  },
  (t) => [primaryKey({ columns: [t.tradeId, t.tagId] })],
);

export const savedFilters = sqliteTable("saved_filters", {
  id: id(),
  name: text("name").notNull(),
  query: text("query", { mode: "json" }).$type<Record<string, unknown>>().notNull(),
  builtin: integer("builtin", { mode: "boolean" }).notNull().default(false),
  sort: integer("sort").notNull().default(0),
});

// ─── [X] auth_attempts — login rate limiting (keyed by a keyed hash of the client IP, never the IP) ─
export const authAttempts = sqliteTable("auth_attempts", {
  key: text("key").primaryKey(),
  count: integer("count").notNull().default(0),
  windowStart: integer("window_start").notNull(),
  lockedUntil: integer("locked_until"),
});


// ─── [X] Claude connector (remote MCP, src/server/mcp): OAuth clients, codes, tokens and the write log ──────────
/** Registered OAuth clients (dynamic client registration; redirect URIs limited to Claude's). Public: no secret. */
export const oauthClients = sqliteTable("oauth_clients", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  redirectUris: text("redirect_uris", { mode: "json" }).$type<string[]>().notNull(),
  createdAt: createdAt(),
  /** when you approved it on the consent screen (null = registered, never approved) */
  approvedAt: integer("approved_at"),
  lastUsedAt: integer("last_used_at"),
  revokedAt: integer("revoked_at"),
});

/** Authorization codes: SHA-256 of the code, single use, short-lived, bound to client, redirect URI and PKCE. */
export const oauthCodes = sqliteTable("oauth_codes", {
  hash: text("hash").primaryKey(),
  clientId: text("client_id").notNull(),
  redirectUri: text("redirect_uri").notNull(),
  codeChallenge: text("code_challenge").notNull(),
  expiresAt: integer("expires_at").notNull(),
  usedAt: integer("used_at"),
});

/** Access and refresh tokens: only their SHA-256 is stored. A refresh token is replaced each time it's used. */
export const oauthTokens = sqliteTable(
  "oauth_tokens",
  {
    hash: text("hash").primaryKey(),
    kind: text("kind", { enum: ["access", "refresh"] }).notNull(),
    clientId: text("client_id").notNull(),
    expiresAt: integer("expires_at").notNull(),
    revokedAt: integer("revoked_at"),
    createdAt: createdAt(),
  },
  (t) => [index("oauth_tokens_client_idx").on(t.clientId)],
);

/** [U] Every write the connector makes, with each field's value before and after (for undo); kept 90 days. */
export const mcpWrites = sqliteTable(
  "mcp_writes",
  {
    id: id(),
    at: integer("at").notNull(),
    clientId: text("client_id"),
    tool: text("tool").notNull(),
    /** "trade" (target = trade id), "prep" (target = date) or "screenshot" (target = screenshot id) */
    kind: text("kind", { enum: ["trade", "prep", "screenshot"] }).notNull(),
    target: text("target").notNull(),
    before: text("before", { mode: "json" }).$type<Record<string, unknown>>().notNull(),
    after: text("after", { mode: "json" }).$type<Record<string, unknown>>().notNull(),
    /** "row": the write created the journal row / prep entry (undo then restores the empty values) */
    created: integer("created", { mode: "boolean" }).notNull().default(false),
    undoneAt: integer("undone_at"),
  },
  (t) => [index("mcp_writes_at_idx").on(t.at)],
);

// ─── [U] passkeys — WebAuthn credentials for signing in (src/server/auth/passkeys.ts). Only the public key is stored. ─
export const passkeys = sqliteTable("passkeys", {
  /** the credential id (base64url) */
  id: text("id").primaryKey(),
  /** COSE public key, base64url */
  publicKey: text("public_key").notNull(),
  counter: integer("counter").notNull().default(0),
  transports: text("transports", { mode: "json" }).$type<string[]>().notNull().default([]),
  /** your name for the device ("MacBook", "iPhone") */
  name: text("name").notNull(),
  /** the site it was made for: a passkey only works on that host */
  rpId: text("rp_id").notNull(),
  deviceType: text("device_type"),
  backedUp: integer("backed_up", { mode: "boolean" }).notNull().default(false),
  createdAt: createdAt(),
  lastUsedAt: integer("last_used_at"),
  /** removed in Settings: kept for the record, never accepted again */
  removedAt: integer("removed_at"),
});

/** [X] One-time WebAuthn challenges (SHA-256 only), each used once within a few minutes. */
export const webauthnChallenges = sqliteTable("webauthn_challenges", {
  hash: text("hash").primaryKey(),
  purpose: text("purpose", { enum: ["register", "login"] }).notNull(),
  expiresAt: integer("expires_at").notNull(),
});

// ─── [U] nudges — journaling reminders sent as a reply in the owner's Claude chat (src/server/mcp/nudge.ts) ─────────
/**
 * One row per trade the chat's check has told the owner about. Only trades closed after the nudge cut-off (settings key
 * `nudge_since`, set by the first check) ever get a row. Kept apart from trade_journal so a nudge never touches what the
 * owner typed.
 */
export const NUDGE_STATES = ["notified", "skipped", "answered"] as const;
export type NudgeState = (typeof NUDGE_STATES)[number];
export const tradeNudges = sqliteTable("trade_nudges", {
  tradeId: text("trade_id")
    .primaryKey()
    .references(() => trades.id, { onDelete: "cascade" }),
  state: text("state", { enum: NUDGE_STATES }).notNull(),
  notifiedAt: integer("notified_at"),
  updatedAt: integer("updated_at").notNull(),
});

// ─── [U] capture jobs — entry and exit chart screenshots taken by Claude in Chrome (src/server/mcp/captures.ts) ────
/**
 * One job per trade and kind (entry when it opens, exit when it closes), only for trades past the cut-off (settings
 * `capture_since`, set by the first check) unless queued by hand. A capture is stored as PENDING (its file under
 * screenshots/pending/…) and only becomes one of the trade's Screenshots when the owner approves it; a rejected one's
 * file is deleted. Kept apart from `screenshots`, so a pending image never shows on the trade.
 */
export const CAPTURE_KINDS = ["entry", "exit"] as const;
export const CAPTURE_STATES = ["queued", "pending", "approved", "rejected", "failed"] as const;
export type CaptureState = (typeof CAPTURE_STATES)[number];
export const screenshotJobs = sqliteTable(
  "screenshot_jobs",
  {
    id: id(),
    tradeId: text("trade_id")
      .notNull()
      .references(() => trades.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: CAPTURE_KINDS }).notNull(),
    state: text("state", { enum: CAPTURE_STATES }).notNull(),
    storageKey: text("storage_key"),
    sourceUrl: text("source_url"),
    /** the screenshot it became once approved */
    screenshotId: text("screenshot_id"),
    attempts: integer("attempts").notNull().default(0),
    error: text("error"),
    createdAt: createdAt(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [uniqueIndex("screenshot_jobs_trade_kind").on(t.tradeId, t.kind), index("screenshot_jobs_state_idx").on(t.state)],
);
