/** Daily prep entries (src/lib/prep.ts): load a day, the latest earlier one, the list, and save. User-owned only. */
import { and, asc, desc, eq, gte, inArray, isNull, lt, sql } from "drizzle-orm";
import { z } from "zod";
import type { DB } from "../db/client";
import { accountIn, type AccountScope } from "../db/queries/scope";
import * as s from "../db/schema";
import {
  bullets,
  hasContent,
  isBlankSetup,
  isDate,
  MAX_LEVEL_CHARS,
  MAX_SECTION_CHARS,
  MAX_SETUP_NOTES_CHARS,
  MAX_SETUPS,
  PREP_KEYS,
  PREP_STATUSES,
  setupLabel,
  type PrepDraft,
  type SetupRow,
} from "../../lib/prep";

const section = z.string().max(MAX_SECTION_CHARS);
export const SetupRowSchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
  level: z.string().max(MAX_LEVEL_CHARS),
  direction: z.enum(s.DIRECTIONS).nullable(),
  notes: z.string().max(MAX_SETUP_NOTES_CHARS),
});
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
  /** the A Tier Setup rows, in order; absent = leave them alone */
  setups: z
    .array(SetupRowSchema)
    .max(MAX_SETUPS)
    .refine((xs) => new Set(xs.map((x) => x.id)).size === xs.length, "Repeated setup")
    .optional(),
  /** rows taken off the page that the server may hold although the page never got confirmation (a lost response) */
  removedSetups: z.array(SetupRowSchema.shape.id).max(200).optional(),
});

type Row = typeof s.prepEntries.$inferSelect;
const toDraft = (r: Row, setups: SetupRow[]): PrepDraft => ({
  status: r.status,
  ...(Object.fromEntries(PREP_KEYS.map((k) => [k, r[k]])) as Record<(typeof PREP_KEYS)[number], string>),
  alertsDone: r.alertsDone,
  setups,
});

type Tx = Parameters<Parameters<DB["transaction"]>[0]>[0];

/** A day's setup rows in order (removed ones left out). */
export async function getSetups(db: DB | Tx, date: string): Promise<SetupRow[]> {
  const p = s.prepSetups;
  return db
    .select({ id: p.id, level: p.level, direction: p.direction, notes: p.notes })
    .from(p)
    .where(and(eq(p.date, date), isNull(p.deletedAt)))
    .orderBy(asc(p.sort), asc(p.createdAt), asc(p.id));
}

export async function getPrep(db: DB, date: string) {
  if (!isDate(date)) return null;
  const row = await db.query.prepEntries.findFirst({ where: eq(s.prepEntries.date, date) });
  return row ? { date: row.date, updatedAt: row.updatedAt, ...toDraft(row, await getSetups(db, date)) } : null;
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
  return row ? { date: row.date, ...toDraft(row, await getSetups(db, row.date)) } : null;
}

/** Past entries, newest first: date, status, how many A Tier setups were listed (rows and older text lines). */
export async function listPrep(db: DB, limit = 60) {
  const rows = await db
    .select({ date: s.prepEntries.date, status: s.prepEntries.status, aTierSetups: s.prepEntries.aTierSetups })
    .from(s.prepEntries)
    .orderBy(desc(s.prepEntries.date))
    .limit(limit);
  const dates = rows.map((r) => r.date);
  const setups = dates.length
    ? await db
        .select()
        .from(s.prepSetups)
        .where(and(inArray(s.prepSetups.date, dates), isNull(s.prepSetups.deletedAt)))
    : [];
  return rows.map(({ aTierSetups, ...r }) => ({
    ...r,
    setupCount: bullets(aTierSetups).length + setups.filter((x) => x.date === r.date && !isBlankSetup(x)).length,
  }));
}

export type PrepSaveResult = { ok: true; savedAt: number } | { ok: false; error: string };

class BadSetup extends Error {}

/**
 * Write setup rows change by change against `base` (the rows the page loaded or last saved): only the fields that differ,
 * new rows added, rows taken off the page marked removed. Rows added or edited elsewhere in the meantime survive. Editing
 * a row that was removed elsewhere brings it back. A row id always belongs to one day.
 */
export async function writeSetups(tx: Tx, date: string, next: SetupRow[], base: SetupRow[], now: number, removed: string[] = []) {
  const p = s.prepSetups;
  const ids = [...new Set([...next, ...base].map((r) => r.id))];
  if (!ids.length && !removed.length) return;
  const stored = await tx.select({ id: p.id, date: p.date }).from(p).where(inArray(p.id, ids));
  if (stored.some((r) => r.date !== date)) throw new BadSetup();
  const known = new Set(stored.map((r) => r.id));
  for (const [sort, r] of next.entries()) {
    const at = base.findIndex((b) => b.id === r.id);
    const was = base[at];
    if (!was && isBlankSetup(r) && !known.has(r.id)) continue; // an empty row just added: nothing to keep yet
    const content = {
      ...(!was || was.level !== r.level ? { level: r.level } : {}),
      ...(!was || was.direction !== r.direction ? { direction: r.direction } : {}),
      ...(!was || was.notes !== r.notes ? { notes: r.notes } : {}),
    };
    const edited = Object.keys(content).length > 0;
    if (!edited && at === sort) continue;
    const set = { ...content, ...(at === sort ? {} : { sort }), updatedAt: now, ...(edited ? { deletedAt: null } : {}) };
    if (known.has(r.id)) await tx.update(p).set(set).where(eq(p.id, r.id));
    else if (!isBlankSetup(r)) await tx.insert(p).values({ ...r, date, sort, createdAt: now, updatedAt: now });
  }
  const gone = [...base.map((b) => b.id), ...removed].filter((id) => !next.some((r) => r.id === id));
  if (gone.length)
    await tx
      .update(p)
      .set({ deletedAt: now, updatedAt: now })
      .where(and(inArray(p.id, gone), eq(p.date, date), isNull(p.deletedAt)));
}

/** Renumber a day's rows into `order` (ids not listed keep their place after their current neighbour). */
export async function orderSetups(tx: Tx, date: string, order: string[]) {
  const live = (await getSetups(tx, date)).map((r) => r.id);
  const out = order.filter((id) => live.includes(id));
  for (const [i, id] of live.entries()) {
    if (out.includes(id)) continue;
    const before = live.slice(0, i).reverse().find((x) => out.includes(x));
    out.splice(before ? out.indexOf(before) + 1 : 0, 0, id);
  }
  for (const [sort, id] of out.entries()) await tx.update(s.prepSetups).set({ sort }).where(eq(s.prepSetups.id, id));
}

/** done_at follows the status: stamped when it becomes Done, cleared when it stops being Done. */
export const doneAtFor = (from: PrepDraft["status"] | null, to: PrepDraft["status"], now: number) =>
  from === to ? {} : { doneAt: to === "done" ? now : null };

/**
 * Save the day's entry. With `base` (the values the page loaded or last saved), only the fields you changed since are
 * written, so an edit made on another device in the meantime survives. Without it, the whole entry is written (setup
 * rows are then added or updated, never removed).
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
  const { setups, removedSetups, ...v } = parsed.data;
  const base = rawBase === undefined ? null : PrepInputSchema.safeParse(rawBase);
  if (base && !base.success) return { ok: false, error: "Invalid base" };
  const { removedSetups: _r, setups: baseSetups, ...b } = base?.data ?? { ...v, setups: undefined, removedSetups: undefined };
  void _r;
  const changed = base
    ? (Object.fromEntries(
        (Object.keys(v) as (keyof typeof v)[]).filter((k) => v[k] !== b[k]).map((k) => [k, v[k]]),
      ) as Partial<typeof v>)
    : v;
  try {
    await db.transaction(async (tx) => {
      const [was] = await tx.select({ status: s.prepEntries.status }).from(s.prepEntries).where(eq(s.prepEntries.date, date));
      // nothing written yet and nothing to keep: the day stays without an entry
      if (!was && v.status === "not_started" && !hasContent({ ...v, setups: setups ?? [] })) return;
      const done = changed.status || !was ? doneAtFor(was?.status ?? null, v.status, now) : {};
      await tx
        .insert(s.prepEntries)
        .values({ date, ...v, ...done, createdAt: now, updatedAt: now })
        .onConflictDoUpdate({ target: s.prepEntries.date, set: { ...changed, ...done, updatedAt: now } });
      if (setups) await writeSetups(tx, date, setups, baseSetups ?? [], now, removedSetups);
    });
  } catch (e) {
    if (e instanceof BadSetup) return { ok: false, error: "That setup belongs to another day" };
    throw e;
  }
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
export async function tradesOnDay(db: DB, accountId: AccountScope, start: number, end: number, walletId: string | null = null) {
  const t = s.trades;
  const j = s.tradeJournal;
  const p = s.prepSetups;
  const rows = await db
    .select({
      id: t.id,
      displayPair: t.displayPair,
      direction: t.direction,
      status: t.status,
      netPnl: t.netPnl,
      entryTime: t.entryTime,
      inPrep: j.inPrep,
      prepSetup: j.prepSetup,
      setup: { level: p.level, direction: p.direction, notes: p.notes },
    })
    .from(t)
    .leftJoin(j, eq(j.tradeId, t.id))
    .leftJoin(p, eq(p.id, j.prepSetupId))
    .where(
      and(
        accountIn(t.accountId, accountId),
        ...(walletId ? [eq(t.walletId, walletId)] : []),
        isNull(t.deletedAt),
        sql`coalesce(json_extract(${t.flags}, '$.superseded'), 0) = 0`,
        gte(t.entryTime, start),
        lt(t.entryTime, end),
      ),
    )
    .orderBy(asc(t.entryTime));
  // a picked row shows its current wording, else the wording kept when it was picked
  return rows.map(({ setup, ...r }) => ({ ...r, prepSetup: (setup && setupLabel(setup)) || r.prepSetup }));
}

/** Open trades on every account in use (the prep isn't tied to one), for linking to a day's setups. */
export async function openTradesForPrep(db: DB) {
  const t = s.trades;
  const j = s.tradeJournal;
  return db
    .select({
      id: t.id,
      displayPair: t.displayPair,
      direction: t.direction,
      avgEntry: t.avgEntry,
      entryTime: t.entryTime,
      stopLoss: j.stopLoss,
      takeProfit: j.takeProfit,
      riskMultiplier: j.riskMultiplier,
      addRestAt: j.addRestAt,
      inPrep: j.inPrep,
      prepSetupId: j.prepSetupId,
    })
    .from(t)
    .innerJoin(s.accounts, and(eq(s.accounts.id, t.accountId), eq(s.accounts.archived, false)))
    .leftJoin(j, eq(j.tradeId, t.id))
    .where(
      and(
        eq(t.status, "open"),
        isNull(t.deletedAt),
        sql`coalesce(json_extract(${t.flags}, '$.superseded'), 0) = 0`,
      ),
    )
    .orderBy(asc(t.entryTime), asc(t.id));
}
export type OpenPrepTrade = Awaited<ReturnType<typeof openTradesForPrep>>[number];

/** Which open trades belong to each setup: the one picked on the trade itself, and those linked on the Prep page. */
export async function setupLinks(db: DB, setupIds: string[], open: OpenPrepTrade[]) {
  const linked = setupIds.length
    ? await db.select().from(s.prepSetupTrades).where(inArray(s.prepSetupTrades.setupId, setupIds))
    : [];
  return new Map(
    setupIds.map((id) => [
      id,
      {
        picked: open.filter((x) => x.inPrep === true && x.prepSetupId === id).map((x) => x.id),
        linked: open.filter((x) => linked.some((l) => l.setupId === id && l.tradeId === x.id)).map((x) => x.id),
      },
    ]),
  );
}

/** Link an open trade to a setup, or take the link off. Only writes the link: never the trade or its journal. */
export async function linkSetupTrade(
  db: DB,
  setupId: string,
  tradeId: string,
  on: boolean,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const l = s.prepSetupTrades;
  if (!on) {
    await db.delete(l).where(and(eq(l.setupId, setupId), eq(l.tradeId, tradeId)));
    return { ok: true };
  }
  const setup = await db.query.prepSetups.findFirst({ where: and(eq(s.prepSetups.id, setupId), isNull(s.prepSetups.deletedAt)) });
  if (!setup) return { ok: false, error: "Save the setup first" };
  if (!(await openTradesForPrep(db)).some((x) => x.id === tradeId)) return { ok: false, error: "That trade isn't open" };
  await db.insert(l).values({ setupId, tradeId }).onConflictDoNothing();
  return { ok: true };
}
