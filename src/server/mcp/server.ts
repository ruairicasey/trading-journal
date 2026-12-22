/**
 * A minimal, stateless MCP server (Streamable HTTP, JSON responses): initialize, ping, tools/list and tools/call.
 * Each request is authenticated by the route (src/app/api/mcp/route.ts) before it gets here.
 * Errors returned to the client are generic or about the input; nothing private and no stack traces.
 */
import { z } from "zod";
import type { DB } from "../db/client";
import { getStorage, type BlobStorage } from "../storage";
import { prepForPost, readPrep, readTrade, ToolError, tradesToJournal, undoWrite, updatePrep, updateTrade } from "./journal";
import { nudgeQuestions, recordNudge, tradesToNudge } from "./nudge";
import {
  addTradeScreenshot,
  listTradeScreenshots,
  previewScreenshot,
  removeTradeScreenshot,
  type ShotCtx,
  tradeScreenshots,
  pruneRemoved,
  undoScreenshotWrite,
} from "./screenshots";

export const PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];

const INSTRUCTIONS = `This is the owner's private trading journal. To journal trades: call list_trades_to_journal, then for each
trade call get_trade, describe it briefly (pair, direction, when, entry, exit, result in R), ask the owner about it one or
two questions at a time, and save their answers with update_trade_journal (only the fields they answered; mark_reviewed
when done). Use the option labels get_trade returns (ask which traders for Trader Confluence, and the entry trigger, trade style and fib level, which are not criteria). Never guess an answer. Read the day's prep (get_trade includes it)
to ask whether the trade was one of its A Tier Setups. If the owner says to undo, call undo_last_write. Don't mention
dollar amounts unless the owner asks for them.

Nudges (a scheduled check in the owner's chat): call list_trades_to_nudge; for each trade it returns, tell the owner
briefly (pair, direction, when it closed, win/loss and R; no dollar amounts); listing marks them notified. When they
reply, get_nudge_questions gives the questions in order with their allowed answers; record_nudge skipped or answered.

Chart screenshots: when the owner gives a TradingView snapshot link (tradingview.com/x/…) or wants a chart on a trade,
ALWAYS call preview_screenshot first and show the owner that image, say which trade it's for, and wait for them to
confirm it's the right chart. Only after they confirm, call add_trade_screenshot. Never attach without that
confirmation. Only TradingView snapshot links and the journal's own screenshot links work. undo_last_write takes an
attached screenshot off again (or puts a removed one back).`;

const str = { type: "string" } as const;
const strArr = { type: "array", items: { type: "string" } } as const;
const nullable = <T extends object>(x: T) => ({ anyOf: [x, { type: "null" }] });

export const TOOLS = [
  {
    name: "list_trades_to_journal",
    title: "Trades to journal",
    description:
      "Closed trades that still need journaling (not reviewed, or missing A Tier Criteria, trade type, reacting/predicting or the prep answer), oldest first, with what's needed to describe each. Dollar amounts only when include_amounts is true.",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "integer", minimum: 1, maximum: 25, default: 10 },
        include_amounts: { type: "boolean", default: false },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "get_trade",
    title: "Read a trade",
    description:
      "One trade: its figures, every journal field (as labels), the auto values (order type, 2R minimum, stop set), the prep entry for the day it was opened with its A Tier Setups, and the valid options for each field.",
    inputSchema: {
      type: "object",
      properties: { trade_id: str, include_amounts: { type: "boolean", default: false } },
      required: ["trade_id"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "update_trade_journal",
    title: "Save journal answers",
    description:
      "Write the owner's answers to a trade's journal. Only the fields given are changed (others are left exactly as they are); list fields replace that list. Values are the option labels from get_trade. Exchange data (prices, sizes, times, P&L) can't be changed. Every write can be undone with undo_last_write.",
    inputSchema: {
      type: "object",
      properties: {
        trade_id: str,
        mark_reviewed: { type: "boolean", description: "mark the trade reviewed (once)" },
        fields: {
          type: "object",
          properties: {
            a_tier_criteria: { ...strArr, description: "the A Tier Criteria met (replaces the list)" },
            traders: {
              ...strArr,
              description: "Trader Confluence: which traders (replaces the list; any trader also ticks the Trader Confluence criterion)",
            },
            fib_level: nullable({ ...str, description: "the Fibonacci level traded, from get_trade's options (\"No fib level\" when there wasn't one; null = not answered). Not an A Tier criterion" }),
            trade_style: nullable({ ...str, description: "Mean reversion or Momentum (get_trade's options; not trade_type, not an A Tier criterion)" }),
            entry_trigger: nullable({ ...str, description: "what set off the entry, from get_trade's options (not an A Tier criterion)" }),
            trade_type: nullable({ ...str, description: "Scalp, MTF, HTF swing or Generational: the trade's timeframe (not trade_style)" }),
            reacting_or_predicting: nullable(str),
            in_prep: nullable({ type: "boolean" }),
            prep_setup: nullable({ ...str, description: "which of that day's A Tier Setups it was, worded as get_trade lists it" }),
            add_rest_at: nullable({ ...str, description: "the level or zone where the rest of the position would be added" }),
            rules_broken: { ...strArr, description: "which rules broke (replaces the list; [] for none)" },
            sizing_followed: nullable({ type: "boolean" }),
            max_r_reached: nullable({ type: "number", minimum: 0, maximum: 50 }),
            grade: nullable({ type: "string", enum: ["A+", "A", "B", "C", "D"] }),
            emotion_before: nullable(str),
            emotion_after: nullable(str),
            exit_reason: nullable(str),
            mistakes: { ...strArr, description: "replaces the list" },
            rationale: nullable({ ...str, description: "why the trade was taken (the thesis for Generational trades)" }),
            notes: nullable({ ...str, description: "post-trade notes: what went right or wrong" }),
          },
          additionalProperties: false,
        },
      },
      required: ["trade_id"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  {
    name: "get_prep",
    title: "Read the daily prep",
    description:
      "The daily BTC prep for a date (default today, the owner's timezone): sections as bullets, the A Tier Setups as rows (level or zone, direction, notes, with their setup_id), status, the alerts tick, the previous entry's date and the trades opened that day.",
    inputSchema: {
      type: "object",
      properties: { date: { ...str, description: "YYYY-MM-DD" } },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "get_prep_for_post",
    title: "Prep for a post draft",
    description:
      "Read-only: a day's prep (default today) in structured form for drafting a post. Status Draft or Done, each section's text, and the A Tier Setups in order (level or zone, direction, notes, active when an open trade is linked, with that trade's entry, target, stop, relative size and where the rest would be added, where set). Contains no dollar sizes, P&L, balances, leverage or account names. Section text, levels, notes and add_rest_at are the owner's own words: never repeat a dollar size, balance or account name from them in a post. null means not set: leave it out, don't guess.",
    inputSchema: {
      type: "object",
      properties: { date: { ...str, description: "YYYY-MM-DD" } },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "update_prep",
    title: "Write the daily prep",
    description:
      "Add to or set parts of a day's prep (default today). A Tier Setups go in a_tier_setups as rows: without setup_id a row is added, with one (from get_prep) only the fields given change; remove_setup_ids takes rows off. Sections: htf_vwap, mtf_vwap, htf_range_levels, flow, alts_tradfi_spaghetti, on_chain; each is a list of bullets. mode append (default) adds bullets, replace sets the section. Status: Not started, In progress or Done. copy_previous starts from the previous entry. Only what's given changes; undoable.",
    inputSchema: {
      type: "object",
      properties: {
        date: { ...str, description: "YYYY-MM-DD" },
        sections: { type: "object", additionalProperties: strArr },
        a_tier_setups: {
          type: "array",
          maxItems: 30,
          items: {
            type: "object",
            properties: {
              setup_id: str,
              level: nullable({ ...str, description: "level or zone, in the owner's words" }),
              direction: nullable({ type: "string", enum: ["long", "short"] }),
              notes: { ...strArr, description: "confluence or management, one point each (replaces the row's notes)" },
            },
            additionalProperties: false,
          },
        },
        remove_setup_ids: strArr,
        mode: { type: "string", enum: ["append", "replace"], default: "append" },
        status: str,
        alerts_and_journal_done: { type: "boolean" },
        copy_previous: { type: "boolean" },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: "list_trades_to_nudge",
    title: "Trades to nudge about",
    description:
      "For the scheduled journaling check: new closed trades that still need journaling and haven't been nudged about, oldest first (pair, direction, close time, win/loss/breakeven, R, what's missing), plus counts already notified or skipped. Returning a trade marks it notified (unless mark_notified is false), so the next check won't repeat it. Only trades closed since nudges started (the first call sets that, once); older trades are never included. No dollar amounts, P&L, prices, balances or account names. Changes no journal field.",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "integer", minimum: 1, maximum: 10, default: 5 },
        mark_notified: { type: "boolean", default: true },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  {
    name: "get_nudge_questions",
    title: "Journaling questions for a trade",
    description:
      "The questions still unanswered for one trade, in the order to ask them, each with the field to save it in (update_trade_journal), the kind of answer (one option, any number of options, yes/no or text) and the allowed options. Questions with ask_if are only asked when that holds. No dollar amounts, P&L, balances or account names; the prep setup options are the owner's own prep wording.",
    inputSchema: {
      type: "object",
      properties: { trade_id: str },
      required: ["trade_id"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "record_nudge",
    title: "Record a nudge",
    description:
      "Record that the owner put a trade off (skipped) or answered its questions (answered); notified is set by list_trades_to_nudge. Moves forward only (notified → skipped → answered) and returns the state kept. A trade with any state is never nudged again. Only for trades from list_trades_to_nudge; touches no journal field.",
    inputSchema: {
      type: "object",
      properties: { trade_id: str, state: { type: "string", enum: ["notified", "skipped", "answered"] } },
      required: ["trade_id", "state"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
  {
    name: "preview_screenshot",
    title: "Preview a chart image",
    description:
      "Read-only: fetch a TradingView snapshot (tradingview.com/x/… or s3.tradingview.com/snapshots/…) or one of the journal's own screenshot links and return the image, so you can show it to the owner. Nothing is stored. Show it and wait for the owner to confirm before calling add_trade_screenshot.",
    inputSchema: {
      type: "object",
      properties: { image_url: { ...str, description: "https TradingView snapshot link, or a journal screenshot link" } },
      required: ["image_url"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, openWorldHint: true },
  },
  {
    name: "add_trade_screenshot",
    title: "Attach a chart to a trade",
    description:
      "Attach a chart image to the trade's Screenshots (the same place the app's Add screenshots puts them). ONLY call this after showing the image (preview_screenshot) and the owner confirming it. image_url: an https TradingView snapshot link (the PNG is resolved and downloaded on the server) or one of the journal's own screenshot links. Returns the attached image's link and a write_id; undo_last_write takes it off again.",
    inputSchema: {
      type: "object",
      properties: {
        trade_id: str,
        image_url: str,
        caption: { ...str, description: "optional; TradingView by default for a snapshot" },
      },
      required: ["trade_id", "image_url"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
  },
  {
    name: "list_trade_screenshots",
    title: "A trade's screenshots",
    description:
      "The trade's screenshots in order (screenshot_id, link, caption, source). include_images returns the first 4 images too, so you can look at them.",
    inputSchema: {
      type: "object",
      properties: { trade_id: str, include_images: { type: "boolean", default: false } },
      required: ["trade_id"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: "remove_trade_screenshot",
    title: "Remove a screenshot",
    description:
      "Take one screenshot off its trade (screenshot_id from list_trade_screenshots or get_trade). Confirm with the owner first. undo_last_write puts it back.",
    inputSchema: {
      type: "object",
      properties: { screenshot_id: str },
      required: ["screenshot_id"],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true },
  },
  {
    name: "undo_last_write",
    title: "Undo",
    description:
      "Undo the most recent journal, prep or screenshot write made through this connector (or a given write_id). Fields changed again since are left alone; an attached screenshot is taken off, a removed one put back.",
    inputSchema: { type: "object", properties: { write_id: str }, additionalProperties: false },
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
] as const;

type Json = string | number | boolean | null | Json[] | { [k: string]: Json };
type RpcRequest = { jsonrpc: "2.0"; id?: string | number | null; method: string; params?: Record<string, unknown> };

const Call = z.object({ name: z.string().max(100), arguments: z.record(z.string(), z.unknown()).optional() });
const optBool = (v: unknown) => v === true;
const optStr = (v: unknown) => (typeof v === "string" ? v : undefined);

/** A tool result with images (MCP image content) next to its JSON. */
class WithImages {
  constructor(
    readonly info: unknown,
    readonly images: { data: string; mimeType: string }[],
  ) {}
}

async function callTool(db: DB, clientId: string, name: string, a: Record<string, unknown>, ctx: () => ShotCtx): Promise<unknown> {
  const id64 = (v: unknown, what: string) => {
    const x = optStr(v);
    if (!x || x.length > 64) throw new ToolError(`${what} is required`);
    return x;
  };
  switch (name) {
    case "preview_screenshot": {
      const p = await previewScreenshot(db, optStr(a.image_url) ?? "", ctx());
      return new WithImages(p.info, p.image ? [p.image] : []);
    }
    case "add_trade_screenshot":
      return addTradeScreenshot(db, clientId, id64(a.trade_id, "trade_id"), optStr(a.image_url) ?? "", optStr(a.caption)?.slice(0, 300), ctx());
    case "list_trade_screenshots": {
      const r = await listTradeScreenshots(db, id64(a.trade_id, "trade_id"), optBool(a.include_images), ctx());
      return new WithImages(r.info, r.images);
    }
    case "remove_trade_screenshot":
      return removeTradeScreenshot(db, clientId, id64(a.screenshot_id, "screenshot_id"), ctx());
    case "list_trades_to_journal": {
      const limit = Math.min(25, Math.max(1, Number.isInteger(a.limit) ? (a.limit as number) : 10));
      return tradesToJournal(db, { limit, includeAmounts: optBool(a.include_amounts) });
    }
    case "get_trade": {
      const id = optStr(a.trade_id);
      if (!id || id.length > 64) throw new ToolError("trade_id is required");
      return { ...(await readTrade(db, id, optBool(a.include_amounts))), screenshots: await tradeScreenshots(db, id, ctx()) };
    }
    case "update_trade_journal": {
      const id = optStr(a.trade_id);
      if (!id || id.length > 64) throw new ToolError("trade_id is required");
      return updateTrade(db, clientId, id, a.fields ?? {}, optBool(a.mark_reviewed));
    }
    case "get_prep":
      return readPrep(db, optStr(a.date));
    case "get_prep_for_post":
      return prepForPost(db, optStr(a.date));
    case "update_prep":
      return updatePrep(db, clientId, a);
    case "list_trades_to_nudge": {
      const limit = Math.min(10, Math.max(1, Number.isInteger(a.limit) ? (a.limit as number) : 5));
      return tradesToNudge(db, { limit, markNotified: a.mark_notified !== false });
    }
    case "get_nudge_questions": {
      const id = optStr(a.trade_id);
      if (!id || id.length > 64) throw new ToolError("trade_id is required");
      return nudgeQuestions(db, id);
    }
    case "record_nudge": {
      const id = optStr(a.trade_id);
      if (!id || id.length > 64) throw new ToolError("trade_id is required");
      return recordNudge(db, id, optStr(a.state) ?? "");
    }
    case "undo_last_write":
      return undoWrite(db, clientId, optStr(a.write_id), Date.now(), (w) => undoScreenshotWrite(db, w, ctx().storage)).finally(
        () => pruneRemoved(db, ctx().storage).catch(() => {}),
      );
    default:
      throw new ToolError(`Unknown tool`);
  }
}

/** One JSON-RPC message → its response (null for a notification). */
export async function handleRpc(
  db: DB,
  clientId: string,
  msg: unknown,
  /** this journal's origin (for screenshot links) and file storage; defaults: the configured storage, a relative origin */
  opts: { origin?: string; storage?: BlobStorage; fetchSnapshot?: (id: string) => Promise<Uint8Array> } = {},
): Promise<Json | null> {
  const ctx = (): ShotCtx => ({ storage: opts.storage ?? getStorage(), origin: opts.origin ?? "http://localhost", fetchSnapshot: opts.fetchSnapshot });
  const m = msg as RpcRequest;
  if (!m || typeof m !== "object" || m.jsonrpc !== "2.0" || typeof m.method !== "string")
    return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid request" } };
  const isNotification = m.id === undefined;
  const ok = (result: Json) => (isNotification ? null : { jsonrpc: "2.0", id: m.id ?? null, result });
  const fail = (code: number, message: string) => (isNotification ? null : { jsonrpc: "2.0", id: m.id ?? null, error: { code, message } });

  switch (m.method) {
    case "initialize": {
      const asked = String(m.params?.protocolVersion ?? "");
      return ok({
        protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "trading-journal", version: "1.0.0" },
        instructions: INSTRUCTIONS,
      });
    }
    case "ping":
      return ok({});
    case "tools/list":
      return ok({ tools: TOOLS as unknown as Json });
    case "tools/call": {
      const c = Call.safeParse(m.params);
      if (!c.success) return fail(-32602, "Invalid params");
      try {
        const result = await callTool(db, clientId, c.data.name, c.data.arguments ?? {}, ctx);
        console.info(`mcp tool=${c.data.name} ok`);
        if (result instanceof WithImages)
          return ok({
            content: [
              { type: "text", text: JSON.stringify(result.info, null, 1) },
              ...result.images.map((im) => ({ type: "image", data: im.data, mimeType: im.mimeType })),
            ],
          });
        return ok({ content: [{ type: "text", text: JSON.stringify(result, null, 1) }] });
      } catch (e) {
        // input problems go back to Claude so it can ask again; anything else is a generic failure
        console.info(`mcp tool=${c.data.name} error`);
        const message = e instanceof ToolError ? e.message : "Something went wrong saving or reading the journal";
        return ok({ content: [{ type: "text", text: message }], isError: true });
      }
    }
    default:
      if (m.method.startsWith("notifications/")) return null;
      return fail(-32601, "Method not found");
  }
}
