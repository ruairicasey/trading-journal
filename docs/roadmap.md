# Roadmap

Phase 1 (MVP, **done**) is the sync, the trades list, the Edit Trade form, screenshots, backups and the dashboard, with a
Cloudflare Worker cron trigger as the primary sync scheduler (moved up from Phase 2 because GitHub's schedule kept missing runs).

## Phase 2: analytics and quality

- ~~Deposits and withdrawals from Hyperliquid (`userNonFundingLedgerUpdates`), so the equity curve tracks the real account
  balance~~ **done**: with full fill, funding and ledger history, the $ curve is the account balance (ledger flows + every
  fill's realised P&L − fee + funding), stepped at each event, with a dashed net-deposited line.
- ~~Analytics page: setup, timing, risk and execution, and behaviour sections, with show/hide widgets~~ **done**.
- ~~Drawdown tracker and weekly reflection card on the dashboard~~ **done**.
- ~~Auto-detect SL/TP from trigger orders~~ **done**: stop loss, take profit, TP ladders and stop moves from `historicalOrders`,
  never overwriting values you entered.
- ~~Funding attribution to trades~~ **done**; deposits, withdrawals and transfers are stored and drive the balance view.
- ~~Stop-move history~~ **done**: your own stop moves alongside the ones read from exchange orders, each move classed
  (tightened, widened, to breakeven, trailing in profit) with the R it locks, and Analytics → Behaviour → Stop management.
- ~~Multiple wallets per account in the UI~~ **done**: a wallet picker scopes the dashboard, trades, analytics, search and
  balance view to one wallet (transfers between your own wallets fold away in "All wallets"); wallet cards can be
  renamed, retyped and moved to another account with their trades.
- ~~Non-Hyperliquid accounts: a prop-firm account on cTrader~~ **built, awaiting real data**: Settings → cTrader connects
  through the cTrader Open API with view-only (`accounts`) access, refresh token encrypted at rest; discovers each account
  (demo host for challenge accounts, live host for live ones) as a prop journal account; syncs deals hourly on the
  existing cron in short WebSocket sessions (one trade per cTrader position); imports cTrader's history CSV as a backup,
  with a preview. Built against the documented messages with synthetic fixtures; verify with `npm run debug:ctrader`
  once the first real trade closes (commission semantics, JSON encoding, the CSV's exact headers). Non-USD accounts
  aren't converted to USD yet. **Verified on real data (9 Dec)**: 5 FTMO trades, net and balance chain 100%. Stops and
  targets now come from each closed position's order history (deals carry none): the opening order's stop or target,
  else a filled stop/target order (a stop only counts as the initial one when it's a real risk stop); a different stop
  that filled is one auto stop move. Never replaces a value you typed or cleared. "Sync now" no longer reports "more to
  fetch" on every run (the window loop chased a moving clock).
- ~~Lighter~~ **built, awaiting real data**: Settings → Wallets → Add wallet → Lighter takes a read-only token (encrypted at
  rest) and syncs that account's perp fills, stop and take-profit orders, funding, deposits, withdrawals and transfers on
  the existing cron, as another wallet of the account (migration 0016). Built from the published schemas with synthetic
  fixtures; verify with `npm run debug:lighter` after the first real trade (docs/lighter.md lists what is assumed).
- ~~Bulk select actions and custom saved filters on the Trades page; TradingView snapshot-link import~~ **done**: select rows,
  a page or every matching trade, then add a tag, set grade or strategy, or delete with Undo; save the current filters
  as a chip; paste a `tradingview.com/x/…` link to store the chart as a screenshot.
- Importer for Hyperliquid's trade-history CSV (the API only serves the 10,000 most recent fills). **Parked until
  needed**: sync flags a wallet as truncated when it hits that window. Building it needs a real export file, because the
  CSV lacks the fill id, order id, hash and start position that trade reconstruction uses; it must only add fills older
  than the earliest API fill.
- ~~CSV export; full-text search~~ **done**: CSV export lives on the Reports page; search matches every word across
  pair, notes, reflection, tags, strategy, confluences, mistakes, reasons, emotions, captions and stop-move notes, with
  highlighted snippets.

- ~~Journal start date~~ **done**: Settings → Accounts → "Journal starts on". Every view uses only trades opened on or after
  it (the new "Since start" period is Analytics' default); "All time" looks further back. Nothing is deleted; sync is
  unaffected; the balance curve starts at the real balance on that date.

- Redesign (light theme), in cycles. Cycle 1 design tokens **done**: palette, type scale (IBM Plex), focus ring and link
  style as tokens; light mode; hard-coded colours moved onto tokens; red/green kept for realised money, gold for warnings.
  Cycle 2a shell **done**: inset white sheet on the ground, sidebar with logo, white-pill current page, account block and
  sync status in the footer (top bar on phones, icon when collapsed; one sync loop in a provider).
  Cycle 2b dashboard **done**: a hero (balance or what the curve shows, period net, net deposits, open positions, the
  curve), a ruled figures strip, then the calendar and week beside leaks, scores and recent trades; risk and drawdown
  below. Calendar keeps its week totals, so it takes the wide column.
  Cycle 2c spec fixes **done**: balance chart scaled to the balance (net deposits drawn when in range, else behind a
  toggle; no fill); red/green only for realised money; no middle-dot labels or link arrows; direction as an arrow and
  word; risk and drawdown moved to Analytics → Risk; no desktop top bar (search and privacy in the sidebar).
  Cycle 3 Trades **done**: underlined status tabs, search and chips, a table (pair, side, opened, stop, review, return,
  net) that stacks below 1024px, "Showing N of M" footer, an "Export closed trades" link. HIP-3 pairs read
  "SPX/USD (xyz)" (migration 0011 rewrites the stored labels). Manual "Add trade" is now built (see below).
  Cycle 4 trade detail **done**: header with pair, direction, status pill, source and the net figure; underlined
  Basic / Analysis / Notes tabs in a one-row sticky bar with Save; form sections on hairline rules; plain fills table.
  Every $ hint in the form now blurs in privacy mode.
  Cycle 5 Analytics **done**: underlined section tabs, widgets on hairline rules, plain risk and scores, insights as
  ruled rows with a leak bar scaled to the worst pattern (dashboard and Reports too); no sideways scroll on phones.
  Cycle 6 Reports **done**: report title and meta, a ruled figures strip (one row in print), plain risk, scores and
  leaks, tables on hairline rules; Print / Save as PDF still prints just the report on white.
  Cycle 7 Settings and login **done**: settings aligned with the other pages, underlined section tabs (the current
  one kept in view on phones), journal lists without sideways scroll, softer card rings; login with the logo on the
  ground. The redesign is complete.

## Phase 3: insights and reports

- ~~Rule-based insights (revenge trades, tilt, worst hour/day, missing stops…) ranked by $ impact~~ **done**: Analytics →
  Insights and a Top leaks card on the dashboard; nine rules, judged on what you knew at entry; `npm run debug:insights`.
- ~~Discipline, review-coverage, compliance and mistake-cost scores~~ **done**: a Scores card on the dashboard and atop
  Analytics → Insights; discipline uses the Insights habits, coverage the weekly card's "Not reviewed" definition.
- ~~Risk-adjusted metrics~~ **done**: Sharpe, Sortino, time-weighted return, drawdowns, Calmar, recovery factor,
  expectancy, payoff and SQN in Analytics → Risk and Reports (moved off the dashboard in redesign cycle 2c); daily returns net of deposits/withdrawals.
- ~~Exportable reports (CSV/PDF)~~ **done**: Reports page (KPIs, scores, top leaks, by month / pair / direction, every
  trade) with Print / Save as PDF, and trades and monthly CSVs pinned to the moment the page was built.
- ~~Weekly review flow~~ **done**: `/review` steps through closed, unreviewed trades one at a time, oldest first (chart,
  key figures, grade, strategy, emotions, exit reason, mistakes, notes), with ← / → and ⌘↵ / ⌘S. Opened from the week
  card's "Review the N unreviewed trades" and a Reviews callout on the dashboard for the current period. Saving writes
  only the review fields you changed and marks the trade reviewed, so edits made elsewhere survive.
- ~~Manual trade entry~~ **done**: Trades → Add trade (`/trades/new`) for a trade sync can't see: pair, direction, status
  (closed, open or planned), prices, size, stop, times in your timezone and fees, with a live net figure; then the full
  Edit form for setup, review and screenshots. Crypto accounts use Hyperliquid's names (BTC, kPEPE, xyz:SPX); prop and
  other accounts store cTrader-style CFD symbols (EURUSD), reusing a spelling the account already has. Manual trades
  belong to no wallet (they show under All wallets) and count in P&L, but not in the balance curve.
- ~~Risk rules~~ **done**: Settings → Accounts → Risk rules: a daily loss limit ($), max trades a day and stop after N
  losses in a row, each off until set. Days are local, midnight to midnight; a trade breaks a rule when you opened it
  after that day's realised loss reached the limit (in cents), beyond the cap (open trades count), or after N losses in a
  row that day. Judged over the whole account, whatever wallet is picked. A Today card on the dashboard (within / close /
  stop for today), a "Past your limits" insight, and "Within your limits" in discipline (only when a rule is set, so the
  score is unchanged otherwise). `npm run debug:insights` prints the breach counts.
- ~~Strategy playbook~~ **done**: `/playbook` (sidebar) shows one card per strategy for the period: what it is, its
  written rules (one per line, edited in place), trades, win rate, net, avg trade and avg R, and rules followed (yes 1,
  partial ½, no 0 over marked trades) with net split followed / partly or not / not marked. A "No strategy" card means
  the cards add up to the period's closed trades. Counted by exit over whole local days, so each card's "View N trades"
  link opens exactly its trades. Archived strategies show only with trades. `npm run debug:playbook` reconciles it.
- ~~Rules in the review flow~~ **done**: once a trade has a strategy, "Rules followed?" (review flow and the trade's
  Notes tab) lists its playbook rules with Kept / Broke for each (click again to unmark). Only marked rules are stored,
  as a snapshot on the journal (migration 0014 `rules_check`); once every rule is marked the answer follows (all kept
  Yes, none No, else Partial), and Yes / Partial / No can still be picked by hand. Changing a trade's strategy drops the
  old check and the answer it gave; a check left by a bulk retag is ignored and never erases an answer. The Playbook
  shows "kept X of Y" for each rule over the period.
- ~~Monthly goals~~ **done**: Settings → Accounts → Monthly goals: a net target ($), most trades a month and a review
  target (%), each off until set (migration 0015). A dashboard card for this month: net against the target with a pace
  mark (met / on pace / behind), trades opened against the cap (open trades count), reviewed share of closed trades,
  days left, and how many of the last six full months hit each goal (none before the journal start or the first trade).
  Calendar months in your timezone, over the whole account. `npm run debug:insights` prints the states and counts.

## Phase 4: my own trading system

Personalising the journal to one trading system, item by item, in this order.

1. ~~Trade criteria on every trade~~ **done**: A Tier Criteria (six fixed options; the generic checklist only shows on
   trades that already have ticks), trade type (Scalp, MTF, HTF swing, Generational; planned / reactive stays), reacting
   or predicting, order type (Limit or Market from the opening fill's maker/taker flag, editable), which rule broke, 2R
   minimum (planned reward:risk ≥ 2 from entry, stop and target), stop loss set (a stop exists) and sizing (manual). Auto
   values never get stored: your answer wins and "Use auto" hands back. Edit form (Basic → A Tier setup, Notes → Rules)
   and review flow write only what you changed (lists as additions and removals). Rules followed is never changed for
   you; it warns when it says Yes but a rule is marked broken. Search by label, eight Trades filters, Setup and Risk
   breakdowns, CSV columns, `npm run debug:criteria` (migration 0017, add-only). Duplicate copies the setup fields.
2. ~~Daily prep page~~ **done**: `/prep` (sidebar, ⌘K), one entry per local day and not tied to an account (migration
   0018 `prep_entries`, date unique). BTC (HTF VWAP, MTF VWAP, HTF Range Levels, Flow, A Tier Setups), Alts / TradFi
   Spaghetti, On Chain, then "Set Alerts + Journal if you haven't yet"; each section one bullet per line. Status Not
   started / In progress / Done (typing moves Not started on). Autosaves, saves at once when you leave the day or the
   page is hidden, and writes only the fields changed since it loaded (phone and desktop don't overwrite each other).
   "Copy <previous day>" starts from the newest earlier entry; past entries list with A Tier setup counts; a
   "Today's prep" status on the dashboard.
3. ~~Automatic setup tier~~ **done**: worked out from the A Tier Criteria ticked, never stored: 3+ = A+, 2 = A, fewer =
   "Not A tier". A trade with none ticked that was opened before you first saved any criteria (a per-account
   `criteria_since` setting, set once) is "Not assessed", so older history isn't flagged; trades opened after that with none count as not
   A tier. Ticking an old trade later moves nothing. The manual grade stays as it was: grade is how well
   you executed, tier is the setup's quality, side by side. On the trade (next to the criteria), the review flow, the
   Trades list (a column from xl, else on the row's second line), a `tier` filter, Analytics → Setup "By setup tier"
   and the CSV.
4. ~~Was it in the prep~~ **done**: each trade is linked to the prep for the local day it was opened (worked out from
   the entry time, not stored). On the trade and in the review flow, pick which of that day's A Tier Setups it was, or
   "Not in prep" (migration 0019: trade_journal.in_prep, prep_setup). Unplanned trades get a "Not in prep" badge in the
   Trades list; `inPrep` filter; Analytics → Setup "In the prep vs not" (count, win rate, net, adds up); CSV columns;
   the Prep page lists the day's trades with their marking.
5. ~~Generational thesis gate~~ **done**: a Generational trade with nothing written under "Why did you take this
   trade?" is missing its thesis. Your answers are never changed, but Analytics, scores, the playbook and insights read
   Rules followed Yes as Partial and Process compliant Yes as No until it's written. Warnings next to Trade type, at the
   rationale and in Rules (Edit form) and in the review flow; a "No thesis" badge in the Trades list, a `thesis=missing`
   filter and a CSV column.
6. ~~Breakeven at 1.5R~~ **done**: from the recorded max R reached (Analysis tab) and the stop-move history (yours and
   your exchange orders'). "1.5R without breakeven": max R 1.5+ and no stop move ever put the stop within the breakeven
   band or past entry. "Winners that closed as losers": max R 1+ then a loss outside the breakeven band,
   with the stop never at breakeven (a breakeven stop-out that only lost its fees doesn't count). Both are
   insights (shown, like every insight, when the pattern lost money over 3+ trades), a hint on the trade next to Max R
   reached, and a Trades filter (`mgmt`). Limits: max R reached is typed in by you (none recorded on 8 Dec), and the
   price path isn't stored, so whether the stop moved before or after 1.5R isn't checked.

Not wanted: automatic sizing checks by trade type, trade source or copy-trading tracking, prop firm drawdown guardrails,
stop distance checks, anything for on-chain trades.

7. Claude connector for journaling by chat or voice: a remote MCP server on the journal, so "journal my trades" in the
   Claude app (text or voice) walks through each trade that isn't journaled yet, asks about it and writes the answers.
   Tools to (a) list closed trades that are unreviewed or missing the criteria, oldest first, with what Claude needs to
   describe them (pair, direction, open and close times, entry, exit, stop, result in R); (b) read one trade's journal
   fields and that day's prep with its A Tier Setups; (c) write journal fields only (A Tier Criteria, trade type,
   reacting or predicting, in the prep, which rule broke, sizing, max R reached, grade, emotions, exit reason, mistakes,
   rationale, notes) and mark it reviewed; (d) read and write the daily prep. Never writes exchange-owned fields; writes
   only the fields answered, with the forms' diff-only saving; every write logged and undoable. Owner-only
   authentication; nothing sensitive in the repo, logs or error messages. **Built** (docs/claude-connector.md):
   `/api/mcp`, OAuth 2.1 with PKCE behind the journal login, six tools, a write log with undo, Settings → Claude.
   Off until MCP_ENABLED=true. **Nudge built:** the journal sends nothing. A scheduled wake-up of the
   owner's Claude chat runs a check and Claude replies there (a routine's own push never reached the phone in testing).
   Tools `list_trades_to_nudge`, `get_nudge_questions`, `record_nudge`; migration 0024 `trade_nudges` (notified,
   skipped, answered), apart from the journal. Only trades closed after the first check's cut-off; older ones never.
   Never dollar amounts, P&L, balances or account names; the list has no prices, and the setup options are the owner's
   own prep wording.

8. ~~Structured prep for drafting posts outside the journal~~ **done**: a skill in the Claude app reads a finished prep
   through the connector and drafts posts, which the owner publishes by hand. The journal never posts anywhere and stores
   no social-media credentials. Migration 0022, add-only: A Tier Setups as rows (`prep_setups`: level or zone, direction,
   notes, in order), beside the older text, which is never converted, changed or dropped; `prep_setup_trades` links an
   open trade, also one held from an earlier day, to a setup; `prep_entries.done_at`; on the trade, `prep_setup_id` (the
   row picked, so rewording it keeps the link) and `add_rest_at`. Rows save change by change and removed ones are kept
   hidden. Read-only tool `get_prep_for_post`: date, Draft or Done, section text, setups with their open trades (entry,
   target, stop, relative size, where the rest would be added); never dollar sizes, P&L, balances, leverage or account
   names. `update_prep` writes rows, with undo. Limits: section text comes back as typed; an open cTrader trade has no
   stop or target unless typed in (sync reads them after the close).

- ~~Passkey sign-in and longer sessions~~ **done**: sign in with a passkey (WebAuthn: Touch ID, Face ID), added per device
  under Settings → Sign-in from a signed-in session only (migration 0023: `passkeys`, public keys only, removed ones
  kept as a record; `webauthn_challenges`, one-time and five minutes). The password stays as a fallback. Sessions last
  a year and are rolling: middleware renews the cookie at most once a day on a visit. Production still fails closed,
  failures are rate-limited per IP, and the Claude connector's OAuth flow is unchanged. Adding a passkey once one exists
  needs a sign-in from the last ten minutes. `AUTH_SESSION_EPOCH` signs every device out.

- ~~Combined account view~~ **done**: the sidebar's account picker is now always-visible boxes (Combined, then each
  account), one click to switch, also on phones under the top bar. Combined shows every live account together on the
  trades list, dashboard, analytics, reports, review, playbook, prep and exports, each trade labelled with its account
  and judged by its own account's journal start and criteria start. Money: trade counts, win rate, R and $ P&L are
  pooled; there's no combined balance (the $ curve is realised P&L from $0), and the % figures (return, Sharpe, drawdown)
  average each account's own daily % return with equal weight, so a large prop balance never swamps a small personal
  one. Risk rules and monthly goals stay per account (hidden in Combined). Writes from Combined go to the trade's own
  account; a new note goes to the first account; Add trade asks which account.

- ~~Chart screenshots through the connector~~ **done**: `preview_screenshot`, `add_trade_screenshot`,
  `list_trade_screenshots`, `remove_trade_screenshot`; `get_trade` lists screenshots. Claude shows the image and waits for
  your OK before attaching. Only TradingView snapshots and the journal's own screenshot links; every attach or remove is
  logged and undoable (Settings → Claude).

## Journalling process backlog

Status: **built**, **partly built** (what exists today in brackets), **in progress**, **queued** (asked for, next up)
or **to do** (not started).

| # | Feature | What it is | Status |
|---|---|---|---|
| 1 | Entry plan at entry | Stop, target, invalidation, add levels and early-exit conditions captured when the trade opens, by voice or chat through Claude, so the review compares against the plan. | to do |
| 2 | Stop and target prompt | Ask for the stop and target at entry when a synced trade has none (FTMO cTrader trades sync without a stop). | to do (the nudge asks after the close) |
| 3 | Entry and exit screenshots | Chart captured at entry and at exit through Claude in Chrome, kept pending until you approve it in chat. | in progress (screenshot tools built; automatic capture next) |
| 4 | Trade management log | A one-line note with the reason for each stop move, add or partial. | partly built (stop moves with a note; adds and partials not yet) |
| 5 | Decision vs outcome grade | Grade the decision separately from the result, or "would I take this exact trade again?" yes/no. | to do (one grade today) |
| 6 | Exit quality | Automatic max favourable and adverse excursion in R, and where price went 24–72 h after the exit, to see whether invalidation exits help or cost. | to do (max R reached is typed by hand) |
| 7 | Missed trade log | Prep setups that triggered but weren't taken, with their hypothetical result. | to do |
| 8 | Prep hit rate and criteria stats | How many A Tier setups triggered, were taken and how they did; results by criteria combination (e.g. A+ with vs without HVBs). | partly built (results by setup tier and by criterion; no prep hit rate or combinations) |
| 9 | Legacy trades | Mark trades from before the current system as legacy so they're out of the stats; journal from the current rules' start. | partly built ("Journal starts on" leaves older trades out of every default view) |
| 10 | A+ playbook library | The playbook's A+ trades with their screenshots, as examples. | partly built (playbook of strategies and rules; no example library) |
| 11 | Weekly "one change" | Pick one change in the weekly review and track it over the next ~20 trades. | to do |
| 12 | Linked Main / FTMO copies | Link the copies of the same trade so one review covers both. | to do |
| 13 | Trader Confluence traders | Pick which traders (XO, Morin, Hedgedhog, C2M; editable) under Trader Confluence. | in progress |
| 14 | Review video | A review-video link (unlisted YouTube or Google Drive, embedded where possible) on each trade and on the weekly reflection, plus a connector tool that fills journal fields from its transcript after you confirm. | queued |
