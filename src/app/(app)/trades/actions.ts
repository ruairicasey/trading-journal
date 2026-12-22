"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { getConfig } from "@/server/config";
import { getDb } from "@/server/db/client";
import { getActiveScope, getSetting, writeAccount, writeScope } from "@/server/db/queries/settings";
import { matchingTradeIds, searchEverything } from "@/server/db/queries/trades";
import * as bulk from "@/server/trades/bulk";
import { parseFilters } from "@/server/trades/filters";
import * as saved from "@/server/trades/saved-filters";
import * as m from "@/server/trades/mutations";
import type { AccountScope } from "@/server/db/queries/scope";

const id = z.string().min(1).max(64);

/** The accounts a write may touch: the active one, or every live account in Combined. */
async function accountScope() {
  const scope = await writeScope();
  if (!scope) throw new Error("No account");
  return scope;
}
/** The one account a write goes to: the active one, or (Combined) the trade's own account (the first, for a new note). */
async function accountFor(tradeId?: string) {
  const acc = await writeAccount(tradeId);
  if (!acc) throw new Error("No account");
  return acc;
}

function done() {
  revalidatePath("/trades");
  revalidatePath("/dashboard");
}

export async function deleteTradeAction(tradeId: string) {
  const ok = await m.softDeleteTrade(getDb(), await accountScope(), id.parse(tradeId));
  done();
  return ok;
}

export async function restoreTradeAction(tradeId: string) {
  const ok = await m.restoreTrade(getDb(), await accountScope(), id.parse(tradeId));
  done();
  return ok;
}

export async function duplicateTradeAction(tradeId: string) {
  const tid = id.parse(tradeId);
  const newId = await m.duplicateAsPlanned(getDb(), await accountFor(tid), tid);
  done();
  return newId;
}

const Note = z.object({
  title: z.string().trim().max(200).nullish(),
  body: z.string().max(20_000),
  date: z.number().int().min(0),
});

export async function saveNoteAction(input: { id?: string } & z.input<typeof Note>) {
  const { id: noteId, ...rest } = input;
  const p = Note.parse(rest);
  if (noteId) await m.updateNote(getDb(), await accountScope(), id.parse(noteId), p);
  else await m.createNote(getDb(), await accountFor(), p);
  done();
}

export async function deleteNoteAction(noteId: string) {
  await m.deleteNote(getDb(), await accountScope(), id.parse(noteId));
  done();
}

export async function commandSearchAction(q: string) {
  const query = z.string().trim().max(100).parse(q);
  const tz = await getSetting("timezone", getConfig().timezone);
  const { ids, walletId } = await getActiveScope();
  if (!ids) throw new Error("No account");
  return searchEverything(getDb(), ids, query, { tz, walletId });
}

// ─── bulk actions ─────────────────────────────────────────────────────────────────────
const ids = z.array(id).max(bulk.BULK_MAX);
export type BulkResult = { ok: true; n: number; ids?: string[] } | { ok: false; error: string };

async function runBulk(fn: (acc: AccountScope) => Promise<number | string[]>): Promise<BulkResult> {
  try {
    const out = await fn(await accountScope());
    done();
    revalidatePath("/analytics");
    return Array.isArray(out) ? { ok: true, n: out.length, ids: out } : { ok: true, n: out };
  } catch (e) {
    if (e instanceof bulk.BulkError || e instanceof z.ZodError)
      return { ok: false, error: e instanceof z.ZodError ? "Invalid selection" : e.message };
    throw e;
  }
}

export async function bulkAddTagAction(tradeIds: string[], tag: string) {
  return runBulk((acc) => bulk.bulkAddTag(getDb(), acc, ids.parse(tradeIds), z.string().max(60).parse(tag)));
}
export async function bulkSetGradeAction(tradeIds: string[], grade: string | null) {
  return runBulk((acc) =>
    bulk.bulkSetGrade(getDb(), acc, ids.parse(tradeIds), grade as Parameters<typeof bulk.bulkSetGrade>[3]),
  );
}
export async function bulkSetStrategyAction(tradeIds: string[], strategyId: string | null) {
  return runBulk((acc) =>
    bulk.bulkSetStrategy(
      getDb(),
      acc,
      ids.parse(tradeIds),
      strategyId === null ? null : id.parse(strategyId),
    ),
  );
}
export async function bulkDeleteAction(tradeIds: string[]) {
  return runBulk((acc) => bulk.bulkSoftDelete(getDb(), acc, ids.parse(tradeIds)));
}
export async function bulkRestoreAction(tradeIds: string[]) {
  return runBulk((acc) => bulk.bulkRestore(getDb(), acc, ids.parse(tradeIds)));
}

/** "Select all N matching": the ids for the current filters and wallet, across pages (capped at BULK_MAX + 1 so the UI can say "too many"). */
export async function matchingTradeIdsAction(params: Record<string, string>) {
  const tz = await getSetting("timezone", getConfig().timezone);
  const { ids, walletId, journalStart } = await getActiveScope();
  if (!ids) throw new Error("No account");
  const f = parseFilters(z.record(z.string(), z.string().max(200)).parse(params));
  return matchingTradeIds(getDb(), ids, { ...f, page: 1 }, { tz, walletId, limit: bulk.BULK_MAX + 1, journalStart });
}

// ─── saved filters ────────────────────────────────────────────────────────────────────
export async function saveFilterAction(
  name: string,
  params: Record<string, string>,
): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    await saved.saveFilter(
      getDb(),
      z.string().max(60).parse(name),
      parseFilters(z.record(z.string(), z.string().max(200)).parse(params)),
    );
    revalidatePath("/trades");
    return { ok: true };
  } catch (e) {
    if (e instanceof saved.SavedFilterError) return { ok: false, error: e.message };
    throw e;
  }
}

export async function deleteSavedFilterAction(filterId: string) {
  const ok = await saved.deleteSavedFilter(getDb(), id.parse(filterId));
  revalidatePath("/trades");
  return ok;
}
