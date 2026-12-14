/** Signed session cookie (HS256 JWT via jose). Edge-safe: used by middleware and Node routes. */
import { jwtVerify, SignJWT } from "jose";

export const SESSION_COOKIE = "tj_session";
/** A session lasts a year from your last visit: middleware renews the cookie at most once a day (rolling). */
export const SESSION_TTL_SECONDS = 60 * 60 * 24 * 365;
export const SESSION_RENEW_AFTER_SECONDS = 60 * 60 * 24;

const key = (secret: string) => new TextEncoder().encode(secret);

/**
 * `authAt`: when you actually signed in (password or passkey), carried over unchanged when the session is renewed, so a
 * sensitive step (adding a passkey) can ask for a recent sign-in. `epoch`: AUTH_SESSION_EPOCH when set; changing it
 * signs every device out without touching AUTH_SECRET.
 */
export async function createSessionToken(
  secret: string,
  now = Date.now(),
  o: { authAt?: number; epoch?: string } = {},
): Promise<string> {
  const iat = Math.floor(now / 1000);
  return new SignJWT({ sub: "owner", auth_at: Math.floor(o.authAt ?? iat), ...(o.epoch ? { ep: o.epoch } : {}) })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt(iat)
    .setExpirationTime(iat + SESSION_TTL_SECONDS)
    .setAudience("trading-journal")
    .sign(key(secret));
}

export type Session = { iat: number; authAt: number };

/** A valid, unexpired owner session of the current epoch (seconds), or null. */
export async function readSessionToken(
  token: string | undefined,
  secret: string | undefined,
  now = Date.now(),
  epoch?: string,
): Promise<Session | null> {
  if (!token || !secret) return null;
  try {
    const { payload } = await jwtVerify(token, key(secret), {
      algorithms: ["HS256"],
      audience: "trading-journal",
      currentDate: new Date(now),
    });
    if (payload.sub !== "owner" || typeof payload.iat !== "number") return null;
    if ((epoch || undefined) !== (typeof payload.ep === "string" ? payload.ep : undefined)) return null;
    return { iat: payload.iat, authAt: typeof payload.auth_at === "number" ? payload.auth_at : payload.iat };
  } catch {
    return null;
  }
}

/** Signed in recently enough for a sensitive step? */
export const RECENT_AUTH_SECONDS = 10 * 60;
export const recentlyAuthenticated = (s: Session, now = Date.now()) => now / 1000 - s.authAt <= RECENT_AUTH_SECONDS;

/** Renew when the session is more than a day old (so a visit keeps it alive for another year). */
export const sessionNeedsRenewal = (iat: number, now = Date.now()) => now / 1000 - iat > SESSION_RENEW_AFTER_SECONDS;

export async function verifySessionToken(token: string | undefined, secret: string | undefined, now = Date.now(), epoch?: string) {
  if (!token || !secret) return false;
  if ((await readSessionToken(token, secret, now, epoch)) === null) return false;
  try {
    const { payload } = await jwtVerify(token, key(secret), {
      algorithms: ["HS256"],
      audience: "trading-journal",
      currentDate: new Date(now),
    });
    return payload.sub === "owner";
  } catch {
    return false;
  }
}

export function sessionCookieOptions(production: boolean) {
  return {
    httpOnly: true,
    secure: production,
    sameSite: "lax" as const,
    path: "/",
    maxAge: SESSION_TTL_SECONDS,
  };
}
