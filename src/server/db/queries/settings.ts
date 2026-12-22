import { normalizeSessions, type SessionDef } from "../../../lib/sessions";
import { asc, eq } from "drizzle-orm";
import { cookies } from "next/headers";
import { getDb } from "../client";
import * as s from "../schema";
import type { AccountScope } from "./scope";
import { type Floor, hasJournalStart } from "../../../lib/journal-start";

export const ACTIVE_ACCOUNT_COOKIE = "tj_account";
/** The wallet chosen in the sidebar switcher; absent (or not on the active account) = all wallets. */
export const ACTIVE_WALLET_COOKIE = "tj_wallet";

export async function listAccounts() {
  return getDb()
    .select()
    .from(s.accounts)
    .where(eq(s.accounts.archived, false))
    .orderBy(asc(s.accounts.sort), asc(s.accounts.createdAt));
}

/** The sidebar's "Combined" choice: every live account together (stored in the account cookie). */
export const COMBINED = "combined";

/**
 * The account chosen in the sidebar switcher (cookie), falling back to the first account. In Combined (with two or
 * more accounts) `active` is null and `combined` is true: views use getActiveScope(), writes use writeAccount().
 */
export async function getActiveAccount() {
  const all = await listAccounts();
  const chosen = (await cookies()).get(ACTIVE_ACCOUNT_COOKIE)?.value;
  const combined = chosen === COMBINED && all.length > 1;
  return { accounts: all, combined, active: combined ? null : (all.find((a) => a.id === chosen) ?? all[0] ?? null) };
}

export type WalletOption = { id: string; label: string; kind: string; enabled: boolean };
type Account = Awaited<ReturnType<typeof listAccounts>>[number];

/**
 * What every page shows: one account (with the wallet scope inside it), or Combined (every live account, no wallet
 * scope). `ids` goes to the queries; `journalStart` is one time, or a time per account in Combined, so each trade keeps
 * its own account's start. `walletId` is null for "All wallets", and always belongs to the active account (a stale
 * cookie from another account, or a moved wallet, reads as all).
 */
export async function getActiveScope() {
  const { accounts, active, combined } = await getActiveAccount();
  const wallets: WalletOption[] = active
    ? await getDb()
        .select({ id: s.wallets.id, label: s.wallets.label, kind: s.wallets.kind, enabled: s.wallets.enabled })
        .from(s.wallets)
        .where(eq(s.wallets.accountId, active.id))
        .orderBy(asc(s.wallets.createdAt), asc(s.wallets.id))
    : [];
  const chosen = (await cookies()).get(ACTIVE_WALLET_COOKIE)?.value;
  const wallet = wallets.length > 1 ? (wallets.find((w) => w.id === chosen) ?? null) : null;
  const ids: AccountScope | null = combined ? accounts.map((a) => a.id) : (active?.id ?? null);
  const journalStart: Floor = combined
    ? Object.fromEntries(accounts.map((a) => [a.id, a.journalStart]))
    : (active?.journalStart ?? null);
  return {
    accounts,
    active,
    combined,
    /** the accounts in view (null: no account yet) */
    ids,
    journalStart,
    hasStart: hasJournalStart(journalStart),
    /** "Combined" or the account's name */
    name: combined ? "Combined" : (active?.name ?? ""),
    /** account names by id, for labelling trades in Combined */
    accountNames: Object.fromEntries(accounts.map((a) => [a.id, a.name])) as Record<string, string>,
    wallets,
    wallet,
    walletId: wallet?.id ?? null,
  };
}
export type ActiveScope = Awaited<ReturnType<typeof getActiveScope>>;
export type { Account };

/**
 * The account a write about one trade (or a note) goes to. One account: that account, as before (a trade of another
 * account isn't found). Combined: the trade's own account, when it's live; without a trade (a new note), the first
 * account. null: nothing to write to.
 */
export async function writeAccount(tradeId?: string): Promise<string | null> {
  const { accounts, active, combined } = await getActiveAccount();
  if (!combined) return active?.id ?? null;
  if (tradeId === undefined) return accounts[0]?.id ?? null;
  const row = await getDb().query.trades.findFirst({ where: eq(s.trades.id, tradeId), columns: { accountId: true } });
  return row && accounts.some((a) => a.id === row.accountId) ? row.accountId : null;
}

/** The accounts a write may touch (bulk actions, notes): the active account, or every live one in Combined. */
export async function writeScope(): Promise<AccountScope | null> {
  const { accounts, active, combined } = await getActiveAccount();
  return combined ? accounts.map((a) => a.id) : (active?.id ?? null);
}

export async function getSetting<T>(key: string, fallback: T): Promise<T> {
  const row = await getDb().query.settings.findFirst({ where: eq(s.settings.key, key) });
  return (row?.value as T | undefined) ?? fallback;
}

/** Session definitions, normalised (old fixed-UTC shapes read as UTC; untouched old defaults upgraded). */
export async function getSessions(): Promise<SessionDef[]> {
  return normalizeSessions(await getSetting<unknown>("sessions", null));
}

export async function setSetting(key: string, value: unknown) {
  await getDb()
    .insert(s.settings)
    .values({ key, value })
    .onConflictDoUpdate({ target: s.settings.key, set: { value, updatedAt: Date.now() } });
}

export async function listVocab(kind: s.VocabKind) {
  const db = getDb();
  const [categories, items] = await Promise.all([
    db
      .select()
      .from(s.vocabCategories)
      .where(eq(s.vocabCategories.kind, kind))
      .orderBy(asc(s.vocabCategories.sort), asc(s.vocabCategories.name)),
    db
      .select()
      .from(s.vocabItems)
      .where(eq(s.vocabItems.kind, kind))
      .orderBy(asc(s.vocabItems.sort), asc(s.vocabItems.label)),
  ]);
  return { categories, items };
}

export type VocabList = Awaited<ReturnType<typeof listVocab>>;
