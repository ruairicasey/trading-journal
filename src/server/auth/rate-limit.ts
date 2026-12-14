/**
 * Login rate limiting stored in the database (works across serverless instances).
 * Keyed by HMAC(AUTH_SECRET, client IP): raw IPs are never stored.
 */
import { createHmac } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import type { DB } from "../db/client";
import * as s from "../db/schema";

export const MAX_ATTEMPTS = 8;
export const WINDOW_MS = 15 * 60_000;
export const LOCK_MS = 15 * 60_000;

export function attemptKey(ip: string, secret: string) {
  return createHmac("sha256", secret).update(`login:${ip}`).digest("base64url");
}

/** Returns ms until the caller may try again (0 = allowed now). */
export async function lockedFor(db: DB, key: string, now = Date.now()) {
  const row = await db.query.authAttempts.findFirst({ where: eq(s.authAttempts.key, key) });
  return row?.lockedUntil && row.lockedUntil > now ? row.lockedUntil - now : 0;
}

/** Counts one more in the key's window, atomically (one upsert), so parallel requests can't all read the same count. */
async function bump(db: DB, key: string, windowMs: number, now: number, lockAt?: number) {
  const t = s.authAttempts;
  const expired = sql`(${now} - ${t.windowStart} > ${windowMs})`;
  const next = sql`(CASE WHEN ${expired} THEN 1 ELSE ${t.count} + 1 END)`;
  const firstLock = lockAt !== undefined && lockAt <= 1 ? now + LOCK_MS : null;
  const [row] = await db
    .insert(t)
    .values({ key, count: 1, windowStart: now, lockedUntil: firstLock })
    .onConflictDoUpdate({
      target: t.key,
      set: {
        count: next,
        windowStart: sql`(CASE WHEN ${expired} THEN ${now} ELSE ${t.windowStart} END)`,
        ...(lockAt !== undefined
          ? { lockedUntil: sql`(CASE WHEN ${next} >= ${lockAt} THEN ${now + LOCK_MS} ELSE NULL END)` }
          : {}),
      },
    })
    .returning({ count: t.count, lockedUntil: t.lockedUntil });
  return row;
}

export async function recordFailure(db: DB, key: string, now = Date.now()) {
  const row = await bump(db, key, WINDOW_MS, now, MAX_ATTEMPTS);
  return { count: row.count, locked: row.lockedUntil !== null };
}

/**
 * Counts an attempt BEFORE it is checked (then clearFailures on success), so a burst of parallel guesses can't all
 * pass a read-only lock check: at most MAX_ATTEMPTS per window are ever checked. Returns ms to wait (0 = go ahead).
 */
export async function takeAttempt(db: DB, key: string, now = Date.now()) {
  const wait = await lockedFor(db, key, now);
  if (wait > 0) return wait;
  const row = await bump(db, key, WINDOW_MS, now, MAX_ATTEMPTS);
  if (row.count <= MAX_ATTEMPTS) return 0;
  return Math.max(1, (row.lockedUntil ?? now + LOCK_MS) - now);
}

export async function clearFailures(db: DB, key: string) {
  await db.delete(s.authAttempts).where(eq(s.authAttempts.key, key));
}

/** A plain request counter per key (a keyed hash, never the raw IP): true while under `max` in the current window. */
export async function underLimit(db: DB, key: string, max: number, windowMs: number, now = Date.now()) {
  const row = await bump(db, key, windowMs, now);
  return row.count <= max;
}
