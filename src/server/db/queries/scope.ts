/**
 * Which accounts a view or a write covers: one account (its id) or several (the "Combined" view: every live account).
 * Per-account settings (the journal start, when criteria ticking began) become a map by account id in Combined, so each
 * trade is still judged by its own account's setting.
 */
import { eq, inArray, sql, type SQL, type SQLWrapper } from "drizzle-orm";

export type AccountScope = string | readonly string[];
/** A per-account value: one value for one account, or a value per account id (Combined). */
export type PerAccount<T> = T | Readonly<Record<string, T>>;

export const scopeIds = (s: AccountScope): string[] => (typeof s === "string" ? [s] : [...s]);

/** `col` is one of the scope's accounts */
export function accountIn(col: SQLWrapper, s: AccountScope): SQL {
  if (typeof s === "string") return eq(col as never, s);
  return s.length ? inArray(col as never, [...s]) : sql`0`;
}

export const isPerAccountMap = <T>(v: PerAccount<T>): v is Readonly<Record<string, T>> =>
  v !== null && typeof v === "object";

/** The value that applies to one account. */
export function valueFor<T>(v: PerAccount<T>, accountId: string | undefined, fallback: T): T {
  if (!isPerAccountMap(v)) return v;
  return accountId !== undefined && accountId in v ? v[accountId] : fallback;
}

/** A per-account number in SQL (null where unset), keyed on `col` (the row's account id). */
export function perAccountSql(v: PerAccount<number | null>, col: SQLWrapper): SQL {
  if (!isPerAccountMap(v)) return v === null ? sql`null` : sql`${v}`;
  const set = Object.entries(v).filter(([, x]) => x !== null);
  if (!set.length) return sql`null`;
  return sql`(case ${col} ${sql.join(
    set.map(([id, x]) => sql`when ${id} then ${x}`),
    sql` `,
  )} else null end)`;
}
