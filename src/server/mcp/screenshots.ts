/**
 * The Claude connector's chart screenshots: preview an image (nothing stored), attach it to a trade's Screenshots
 * (stored exactly like the site's uploads: src/server/screenshots.ts), list a trade's screenshots, remove one. Every
 * attach and remove is logged in mcp_writes (kind "screenshot", target = the screenshot id) and can be undone.
 *
 * SOURCES (nothing else is ever fetched):
 *  - TradingView snapshots: tradingview.com/x/<id>/ pages or s3.tradingview.com/snapshots/… images. The server builds
 *    the PNG address itself from the validated id (src/server/tradingview.ts), refuses redirects, caps the size.
 *  - The journal's own uploads: /api/files/screenshots/… on this journal's address, read straight from storage.
 * The bytes must be a PNG, JPEG, WebP or GIF (magic bytes), whatever the address says.
 */
import { and, asc, eq, inArray, isNull, lt, sql } from "drizzle-orm";
import type { DB } from "../db/client";
import * as s from "../db/schema";
import { addScreenshot, MAX_BYTES, pngSize, sniffImage, ScreenshotError } from "../screenshots";
import { assertSafeKey, type BlobStorage } from "../storage";
import { fetchSnapshot, parseSnapshotLink, snapshotPageUrl } from "../tradingview";
import { MAX_SCREENSHOTS } from "../../lib/journal-options";
import { RETENTION_MS, ToolError } from "./journal";

export type ShotCtx = {
  storage: BlobStorage;
  /** this journal's origin (https://…), to recognise its own upload links and to make absolute URLs */
  origin: string;
  /** TradingView download (tests replace it) */
  fetchSnapshot?: (id: string) => Promise<Uint8Array>;
};

type Source = { kind: "tradingview"; id: string } | { kind: "journal"; key: string };

const FILES = "/api/files/";
/** image bytes one tool reply may carry (base64 makes it a third bigger; the host refuses replies over 4.5 MB) */
export const MAX_IMAGE_BYTES = 2_500_000;

/** Which allowed source a link is, or a ToolError saying what's allowed. */
export function resolveSource(raw: string, origin: string): Source {
  const link = String(raw ?? "").trim().slice(0, 500);
  const id = parseSnapshotLink(link);
  if (id && /^https:\/\//i.test(link)) return { kind: "tradingview", id };
  let u: URL | null = null;
  try {
    u = new URL(link, origin);
  } catch {
    u = null;
  }
  const own = new URL(origin);
  if (u && u.origin === own.origin && u.pathname.startsWith(FILES)) {
    const key = u.pathname.slice(FILES.length);
    if (key.startsWith("screenshots/")) {
      try {
        assertSafeKey(key);
        return { kind: "journal", key };
      } catch {
        /* fall through */
      }
    }
  }
  throw new ToolError(
    "Only https TradingView snapshot links (tradingview.com/x/… or s3.tradingview.com/snapshots/…) or this journal's own screenshot links can be used",
  );
}

/** The image's bytes and type, from an allowed source. */
async function loadImage(db: DB, src: Source, ctx: ShotCtx) {
  let bytes: Uint8Array;
  try {
    if (src.kind === "tradingview") bytes = await (ctx.fetchSnapshot ?? ((id) => fetchSnapshot(id)))(src.id);
    else {
      // only a screenshot that's on a live trade of a live account (not one removed and kept for undo, not a
      // deleted trade's, not an archived account's)
      const row = await db.query.screenshots.findFirst({ where: eq(s.screenshots.storageKey, src.key) });
      if (!row?.tradeId || !(await liveTradeOrNull(db, row.tradeId))) throw new ToolError("That journal screenshot doesn't exist");
      const obj = await ctx.storage.get(src.key);
      if (!obj) throw new ToolError("That journal screenshot doesn't exist");
      bytes = obj.body;
    }
  } catch (e) {
    if (e instanceof ScreenshotError) throw new ToolError(e.message);
    throw e;
  }
  if (bytes.byteLength > MAX_BYTES) throw new ToolError("Image is larger than 4 MB");
  const type = sniffImage(bytes);
  if (!type) throw new ToolError("That address didn't return a PNG, JPEG, WebP or GIF image");
  return { bytes, mime: type.mime };
}

const fileUrl = (ctx: ShotCtx, key: string) => `${ctx.origin}${FILES}${key}`;

/** Read-only: the image, for Claude to show the owner before attaching. Nothing is stored. */
export async function previewScreenshot(db: DB, rawUrl: string, ctx: ShotCtx, now = Date.now()) {
  const src = resolveSource(rawUrl, ctx.origin);
  const img = await loadImage(db, src, ctx);
  await pruneRemoved(db, ctx.storage, now);
  const fits = img.bytes.byteLength <= MAX_IMAGE_BYTES;
  return {
    image: fits ? { data: Buffer.from(img.bytes).toString("base64"), mimeType: img.mime } : null,
    info: {
      ...(fits ? {} : { not_shown: "too large to show here; ask the owner to open the link and check it" }),
      source: src.kind === "tradingview" ? snapshotPageUrl(src.id) : fileUrl(ctx, src.key),
      bytes: img.bytes.byteLength,
      ...(pngSize(img.bytes) ?? {}),
      next: "Show this image to the owner and attach it with add_trade_screenshot only after they confirm it's right.",
    },
  };
}

/** A live trade (not deleted) of a live account (not archived), or null. */
async function liveTradeOrNull(db: DB, tradeId: string) {
  const tr = await db.query.trades.findFirst({ where: and(eq(s.trades.id, tradeId), isNull(s.trades.deletedAt)) });
  if (!tr) return null;
  const acc = await db.query.accounts.findFirst({ where: eq(s.accounts.id, tr.accountId) });
  return acc && !acc.archived ? tr : null;
}
async function liveTrade(db: DB, tradeId: string) {
  const tr = await liveTradeOrNull(db, tradeId);
  if (!tr) throw new ToolError("Trade not found");
  return tr;
}

async function log(
  db: DB,
  w: { clientId: string | null; tool: string; target: string; before: object; after: object; created: boolean },
  now: number,
) {
  const [row] = await db
    .insert(s.mcpWrites)
    .values({ ...w, kind: "screenshot", before: w.before as Record<string, unknown>, after: w.after as Record<string, unknown>, at: now })
    .returning({ id: s.mcpWrites.id });
  return row.id;
}

/**
 * Files kept for undo after a remove: once that write is past the 90-day log (or the remove can no longer be undone)
 * and no screenshot points at the file, it's deleted.
 */
export async function pruneRemoved(db: DB, storage: BlobStorage, now = Date.now()) {
  const old = await db
    .select()
    .from(s.mcpWrites)
    .where(and(eq(s.mcpWrites.kind, "screenshot"), lt(s.mcpWrites.at, now - RETENTION_MS)));
  const keys = old
    .filter((w) => w.after.removed === true && w.undoneAt === null)
    .map((w) => String(w.before.storageKey ?? ""))
    .filter(Boolean);
  if (keys.length) {
  const used = new Set(
    (await db.select({ k: s.screenshots.storageKey }).from(s.screenshots).where(inArray(s.screenshots.storageKey, keys))).map((r) => r.k),
  );
  for (const k of keys) if (!used.has(k)) await storage.delete(k).catch(() => {});
  }
  // the log's own 90-day trim leaves screenshot writes to this, so their files are dealt with first
  if (old.length) await db.delete(s.mcpWrites).where(inArray(s.mcpWrites.id, old.map((w) => w.id)));
}

/** Attach the image to the trade's Screenshots (only after the owner confirmed it in chat). */
export async function addTradeScreenshot(
  db: DB,
  clientId: string | null,
  tradeId: string,
  rawUrl: string,
  caption: string | undefined,
  ctx: ShotCtx,
  now = Date.now(),
) {
  const tr = await liveTrade(db, tradeId);
  const src = resolveSource(rawUrl, ctx.origin);
  const img = await loadImage(db, src, ctx);
  let shot: Awaited<ReturnType<typeof addScreenshot>>;
  try {
    shot = await addScreenshot(db, ctx.storage, {
      accountId: tr.accountId,
      tradeId,
      bytes: img.bytes,
      ...(pngSize(img.bytes) ?? {}),
      caption: caption?.trim() ? caption : src.kind === "tradingview" ? "TradingView" : null,
      sourceUrl: src.kind === "tradingview" ? snapshotPageUrl(src.id) : null,
    });
  } catch (e) {
    if (e instanceof ScreenshotError) throw new ToolError(e.message);
    throw e;
  }
  const row = (await db.query.screenshots.findFirst({ where: eq(s.screenshots.id, shot.id) }))!;
  const writeId = await log(
    db,
    { clientId, tool: "add_trade_screenshot", target: shot.id, before: {}, after: { ...row, tradeId }, created: true },
    now,
  );
  await pruneRemoved(db, ctx.storage, now);
  return { trade_id: tradeId, screenshot_id: shot.id, url: fileUrl(ctx, row.storageKey), caption: row.caption, write_id: writeId };
}

/** The trade's screenshots, in their order. */
export async function tradeScreenshots(db: DB, tradeId: string, ctx: Pick<ShotCtx, "origin">) {
  const rows = await db
    .select()
    .from(s.screenshots)
    .where(eq(s.screenshots.tradeId, tradeId))
    .orderBy(asc(s.screenshots.sort), asc(s.screenshots.createdAt));
  return rows.map((r) => ({
    screenshot_id: r.id,
    url: `${ctx.origin}${FILES}${r.storageKey}`,
    caption: r.caption,
    source: r.sourceUrl,
    width: r.width,
    height: r.height,
  }));
}

/** list_trade_screenshots: the list, and (with include_images) up to 4 of the images themselves for Claude to see. */
export async function listTradeScreenshots(db: DB, tradeId: string, includeImages: boolean, ctx: ShotCtx) {
  await liveTrade(db, tradeId);
  const list = await tradeScreenshots(db, tradeId, ctx);
  const images: { data: string; mimeType: string }[] = [];
  const notShown: string[] = [];
  let budget = MAX_IMAGE_BYTES; // one response must stay well under the host's 4.5 MB (base64 is a third bigger)
  if (includeImages)
    for (const sh of list.slice(0, 4)) {
      const key = sh.url.slice(`${ctx.origin}${FILES}`.length);
      const obj = await ctx.storage.get(key).catch(() => null);
      const type = obj && sniffImage(obj.body);
      if (!obj || !type) continue;
      if (obj.body.byteLength > budget) {
        notShown.push(sh.screenshot_id);
        continue;
      }
      budget -= obj.body.byteLength;
      images.push({ data: Buffer.from(obj.body).toString("base64"), mimeType: type.mime });
    }
  await pruneRemoved(db, ctx.storage);
  return {
    info: {
      trade_id: tradeId,
      screenshots: list,
      max: MAX_SCREENSHOTS,
      ...(notShown.length ? { not_shown: { ids: notShown, why: "too large for one reply; open the links" } } : {}),
    },
    images,
  };
}

/** Take a screenshot off its trade. The file is kept so the remove can be undone. */
export async function removeTradeScreenshot(
  db: DB,
  clientId: string | null,
  screenshotId: string,
  ctx: ShotCtx,
  now = Date.now(),
) {
  const row = await db.query.screenshots.findFirst({ where: eq(s.screenshots.id, screenshotId) });
  if (!row || !row.tradeId) throw new ToolError("Screenshot not found");
  await liveTrade(db, row.tradeId);
  await db.delete(s.screenshots).where(eq(s.screenshots.id, screenshotId));
  const writeId = await log(
    db,
    { clientId, tool: "remove_trade_screenshot", target: screenshotId, before: row, after: { removed: true, tradeId: row.tradeId }, created: false },
    now,
  );
  await pruneRemoved(db, ctx.storage, now);
  return { trade_id: row.tradeId, removed: screenshotId, write_id: writeId, note: "Undo with undo_last_write" };
}

/** Undo of an attach (take it off again and delete the file) or of a remove (put it back where it was). */
export async function undoScreenshotWrite(db: DB, w: typeof s.mcpWrites.$inferSelect, storage: BlobStorage) {
  if (w.after.removed === true) {
    const b = w.before as typeof s.screenshots.$inferSelect;
    if (await db.query.screenshots.findFirst({ where: eq(s.screenshots.id, b.id) })) return { restored: [], skipped: ["screenshot"] };
    // for good: the trade (or its account) is gone, or the file is: nothing to put back, so this write is done with
    if (!b.tradeId || !(await liveTradeOrNull(db, b.tradeId))) return { restored: [], skipped: ["screenshot"] };
    if (!(await storage.get(b.storageKey))) return { restored: [], skipped: ["screenshot"] };
    const [{ n }] = await db
      .select({ n: sql<number>`count(*)` })
      .from(s.screenshots)
      .where(eq(s.screenshots.tradeId, b.tradeId!));
    if (Number(n) >= MAX_SCREENSHOTS) throw new ToolError(`A trade can have up to ${MAX_SCREENSHOTS} screenshots`);
    await db.insert(s.screenshots).values({ ...b, createdAt: b.createdAt });
    return { restored: ["screenshot"], skipped: [] };
  }
  const a = w.after as typeof s.screenshots.$inferSelect;
  const cur = await db.query.screenshots.findFirst({ where: eq(s.screenshots.id, w.target) });
  if (!cur) return { restored: [], skipped: ["screenshot"] }; // already removed (in the app or by a later write)
  // changed since (e.g. a caption typed in the app): left alone, like any field changed again since
  if (cur.caption !== a.caption) return { restored: [], skipped: ["screenshot"] };
  await db.delete(s.screenshots).where(eq(s.screenshots.id, w.target));
  await storage.delete(a.storageKey ?? cur.storageKey).catch(() => {});
  return { restored: ["screenshot"], skipped: [] };
}
