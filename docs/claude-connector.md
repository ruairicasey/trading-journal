# Claude connector (journal by chat or voice)

A remote MCP server on the journal. In the Claude app, say "journal my trades": Claude lists the closed trades that
still need journaling, describes each one, asks you about it and saves your answers. It can also read and write the
daily prep, so you can dictate it.

## Turning it on

1. In your host's environment (Vercel → Settings → Environment Variables, Production), add `MCP_ENABLED` = `true`
   and redeploy. It isn't a secret. While it's unset, every connector route answers 404.
2. In Claude (claude.ai → Settings → Connectors → Add custom connector), paste `https://<your journal>/api/mcp`.
   Custom connectors need a paid Claude plan.
3. Press Connect. Your browser opens the journal: log in with your journal password, then press Allow.
4. The connector then works in the Claude apps on your phone too.

Settings → Claude in the journal shows the connector's address, what's connected (with Disconnect) and every write it
made (with Undo).

## Tools

| Tool | What it does |
|---|---|
| `list_trades_to_journal` | Closed trades not reviewed, or missing A Tier Criteria, trade type, reacting/predicting or the prep answer; oldest first. No $ amounts unless asked. |
| `get_trade` | One trade: figures, journal fields as labels, auto values, the prep for its day with the A Tier Setups, and the options. |
| `update_trade_journal` | Writes journal answers: A Tier Criteria, trade type, reacting or predicting, in the prep (and which setup), rules broken, sizing, max R reached, grade, emotions, exit reason, mistakes, rationale, notes, where the rest would be added; marks reviewed. |
| `get_prep` / `update_prep` | Reads or writes a day's prep: A Tier Setups as rows (add, change, remove), sections (append by default, or replace), status, alerts tick, copy the previous day. |
| `get_prep_for_post` | Read-only: a day's prep in structured form for drafting a post. Setups in order with any open trade linked to them (entry, target, stop, relative size, where the rest would be added). No $ sizes, P&L, balances, leverage or account names; your own text comes back as typed. |
| `undo_last_write` | Undoes the latest write (or a given one). Fields changed again since are left alone. |
| `list_trades_to_nudge` | Cheap: new closed trades that need journaling and haven't been nudged about, with counts notified and skipped. Returning a trade marks it notified (`mark_notified: false` to just look). The first call stores the cut-off (`nudge_since`); only trades closed after it are ever included. Pair, direction, close time, win/loss/breakeven, R and what's missing; no $ amounts, prices, balances or account names. |
| `get_nudge_questions` | Read-only: one trade's unanswered questions in order (trade type, reacting or predicting, in the prep, which setup, A Tier Criteria, the Generational thesis), each with its field, kind of answer and allowed options. The setup options are your own prep wording, so they can include a level. |
| `record_nudge` | Marks a trade skipped or answered, forward only (table `trade_nudges`, apart from the journal), so it isn't nudged twice. Only for trades since the cut-off. |
| `preview_screenshot` | Read-only: fetches a TradingView snapshot (or one of the journal's own screenshot links) and returns the image for Claude to show you. Nothing is stored. |
| `add_trade_screenshot` | Attaches the image to the trade's Screenshots (same storage as the app's uploads), only after you've confirmed the preview. Returns its link; undoable. |
| `list_trade_screenshots` | A trade's screenshots in order (link, caption, source); `include_images` returns the first 4 images too. |
| `remove_trade_screenshot` | Takes one screenshot off its trade. The file is kept for 90 days (then deleted by the hourly sync) so `undo_last_write` can put it back. |

`get_trade` also lists the trade's screenshots.

## Chart screenshots

Claude always shows the image (`preview_screenshot`) and waits for your OK before attaching it. The server fetches only
TradingView's snapshot images (a `tradingview.com/x/…` page or an `s3.tradingview.com/snapshots/…` image, rebuilt from
the snapshot id, no redirects, 4 MB at most) and this journal's own `/api/files/screenshots/…` links; the bytes must be a
PNG, JPEG, WebP or GIF. A journal link works only for a screenshot that's on a live trade. An image over 2.5 MB is
attached but not shown in chat (one reply can't carry it); open its link instead. Links Claude returns are the journal's own and open only when you're signed in.

## Nudges

The journal sends nothing. A scheduled wake-up of the owner's own Claude chat runs a check, and Claude replies in that
chat (which reaches the phone as "Claude responded"; a routine's own push didn't arrive in testing). Suggested check:

> Call list_trades_to_nudge. If it returns no trades, reply with nothing more than "No new trades." Otherwise, for each
> trade, say in one line: pair, direction, when it closed, win/loss and R (listing marks them notified). Ask
> whether to journal them now. When I say yes, call get_nudge_questions for each and ask the questions in order, one or
> two at a time, using only the allowed answers; save with update_trade_journal; when all are answered, mark_reviewed
> and record_nudge answered. If I say later or skip, record_nudge skipped. No dollar amounts.

Every check ends in a reply, and every reply notifies, even "No new trades." So pick a check time or two a day rather
than hourly.

Settings → Claude shows when nudges started and how many were told about, skipped and answered.

## Safety

- **Owner only.** OAuth 2.1 with PKCE. The consent screen sits behind the journal login, so only someone with the
  journal password can connect a client. Codes and redirects only go to Claude's callback addresses, or Grok's (`grok.com` / `console.x.ai` `/connectors-oauth-exchange-code/`), so the same connector can also be added in Grok (grok.com/connectors → New Connector → Custom).
- **Tokens.** Access tokens last an hour and refresh tokens 30 days, replaced on each use. A reused refresh token or
  code disconnects that client. Only a SHA-256 of each token is stored.
- **What it can write.** Only the journal fields above, and only the ones in the request, when they change. Prices,
  sizes, times and P&L aren't writable at all.
- **Logged and undoable.** Each write is kept with every changed field's old and new value for 90 days.
- **Nothing sensitive in logs.** Server logs record only a tool's name and whether it worked. Errors are generic.
