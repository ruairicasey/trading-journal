/** Daily prep entries (src/lib/prep.ts): load a day, the latest earlier one, the list, and save. User-owned only. */
import { and, asc, desc, eq, gte, isNull, lt, sql } from "drizzle-orm";
import { z } from "zod";
import type { DB } from "../db/client";
import * as s from "../db/schema";
import { isDate, MAX_SECTION_CHARS, PREP_KEYS, PREP_STATUSES, type PrepDraft } from "../../lib/prep";

const section = z.string().max(MAX_SECTION_CHARS);
export const PrepInputSchema = z.object({
  status: z.enum(PREP_STATUSES),
  htfVwap: section,
  mtfVwap: section,
  htfRange: section,
  flow: section,
  aTierSetups: section,
  alts: section,
  onChain: section,
  alertsDone: z.boolean(),
});

type Row = typeof s.prepEntries.$inferSelect;
export const toDraft = (r: Row): PrepDraft => ({
  status: r.status,
  ...(Object.fromEntries(PREP_KEYS.map((k) => [k, r[k]])) as Record<(typeof PREP_KEYS)[number], string>),
  alertsDone: r.alertsDone,
});

export async function getPrep(db: DB, date: string) {
  if (!isDate(date)) return null;
  const row = await db.query.prepEntries.findFirst({ where: eq(s.prepEntries.date, date) });
  return row ? { date: row.date, updatedAt: row.updatedAt, ...toDraft(row) } : null;
}

/** The newest entry before `date` (to copy from), or null. */
export async function previousPrep(db: DB, date: string) {
  if (!isDate(date)) return null;
  const [row] = await db
    .select()
    .from(s.prepEntries)
    .where(lt(s.prepEntries.date, date))
    .orderBy(desc(s.prepEntries.date))
    .limit(1);
  return row ? { date: row.date, ...toDraft(row) } : null;
}

/** Past entries, newest first: date, status, how many A Tier setups were listed. */
export async function listPrep(db: DB, limit = 60) {
  const rows = await db
    .select({ date: s.prepEntries.date, status: s.prepEntries.status, aTierSetups: s.prepEntries.aTierSetups })
    .from(s.prepEntries)
    .orderBy(desc(s.prepEntries.date))
    .limit(limit);
  return rows;
}

export type PrepSaveResult = { ok: true; savedAt: number } | { ok: false; error: string };

/**
 * Save the day's entry. With `base` (the values the page loaded or last saved), only the fields you changed since are
 * written, so an edit made on another device in the meantime survives. Without it, the whole entry is written.
 */
export async function savePrep(
  db: DB,
  date: string,
  raw: unknown,
  rawBase?: unknown,
  now = Date.now(),
): Promise<PrepSaveResult> {
  if (!isDate(date)) return { ok: false, error: "Invalid date" };
  const parsed = PrepInputSchema.safeParse(raw);
  if (!parsed.success) {
    const i = parsed.error.issues[0];
    return { ok: false, error: `${i.path.join(".") || "input"}: ${i.message}` };
  }
  const v = parsed.data;
  const base = rawBase === undefined ? null : PrepInputSchema.safeParse(rawBase);
  if (base && !base.success) return { ok: false, error: "Invalid base" };
  const changed = base
    ? (Object.fromEntries(
        (Object.keys(v) as (keyof typeof v)[]).filter((k) => v[k] !== base.data[k]).map((k) => [k, v[k]]),
      ) as Partial<typeof v>)
    : v;
  await db
    .insert(s.prepEntries)
    .values({ date, ...v, createdAt: now, updatedAt: now })
    .onConflictDoUpdate({ target: s.prepEntries.date, set: { ...changed, updatedAt: now } });
  return { ok: true, savedAt: now };
}

/** Today's status for the dashboard (null = no entry yet). */
export async function prepStatus(db: DB, date: string) {
  const row = await db
    .select({ status: s.prepEntries.status })
    .from(s.prepEntries)
    .where(and(eq(s.prepEntries.date, date)))
    .limit(1);
  return row[0]?.status ?? null;
}

/** Trades of the account opened in [start, end) (one local day): pair, side, result and whether each was in the prep. */
export async function tradesOnDay(db: DB, accountId: string, start: number, end: number, walletId: string | null = null) {
  const t = s.trades;
  const j = s.tradeJournal;
  return db
    .select({
      id: t.id,
      displayPair: t.displayPair,
      direction: t.direction,
      status: t.status,
      netPnl: t.netPnl,
      entryTime: t.entryTime,
      inPrep: j.inPrep,
      prepSetup: j.prepSetup,
    })
    .from(t)
    .leftJoin(j, eq(j.tradeId, t.id))
    .where(
      and(
        eq(t.accountId, accountId),
        ...(walletId ? [eq(t.walletId, walletId)] : []),
        isNull(t.deletedAt),
        sql`coalesce(json_extract(${t.flags}, '$.superseded'), 0) = 0`,
        gte(t.entryTime, start),
        lt(t.entryTime, end),
      ),
    )
    .orderBy(asc(t.entryTime));
}
