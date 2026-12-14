/**
 * Adding a passkey is a key to the journal, so a session alone isn't enough once a passkey exists: the sign-in behind
 * it must be recent (a password or passkey sign-in in the last ten minutes). Otherwise a copied session cookie could
 * plant its own passkey and keep access after you sign out or the secret changes. The very first passkey is allowed
 * from any signed-in session (there's nothing to confirm with yet).
 */
import type { DB } from "../db/client";
import { readAuthEnv } from "./env";
import { passkeyCount } from "./passkeys";
import { readSessionToken, recentlyAuthenticated, SESSION_COOKIE } from "./session";

/** the session cookie's value from a request's Cookie header */
export function sessionCookieOf(req: Request) {
  for (const part of (req.headers.get("cookie") ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === SESSION_COOKIE) return v.join("=");
  }
  return undefined;
}

export async function canAddPasskey(db: DB, req: Request, now = Date.now()): Promise<"ok" | "sign-in" | "confirm"> {
  const env = readAuthEnv();
  if (!env.authEnabled) return "ok"; // local, without a login
  if (env.misconfigured) return "sign-in";
  const session = await readSessionToken(sessionCookieOf(req), env.secret, now, env.sessionEpoch);
  if (!session) return "sign-in";
  if ((await passkeyCount(db)) === 0 || recentlyAuthenticated(session, now)) return "ok";
  return "confirm";
}
