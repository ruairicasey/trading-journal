import { NextResponse } from "next/server";
import { safeNext } from "@/server/auth/access";
import { readAuthEnv } from "@/server/auth/env";
import { verifyAuthentication } from "@/server/auth/passkeys";
import { attemptKey, clearFailures, takeAttempt } from "@/server/auth/rate-limit";
import { sameOrigin } from "@/server/auth/same-origin";
import { createSessionToken, SESSION_COOKIE, sessionCookieOptions } from "@/server/auth/session";
import { getDb } from "@/server/db/client";
import { clientIp } from "@/server/mcp/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const noStore = { "Cache-Control": "no-store" };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Step 2: the device's signed answer. A registered passkey for this site starts the session, like the password. */
export async function POST(req: Request) {
  const env = readAuthEnv();
  if (env.misconfigured) return NextResponse.json({ error: "Server misconfigured" }, { status: 503, headers: noStore });
  if (!sameOrigin(req)) return NextResponse.json({ error: "Forbidden" }, { status: 403, headers: noStore });
  const body = (await req.json().catch(() => null)) as { response?: unknown; next?: unknown } | null;
  const db = getDb();
  const key = attemptKey(`passkey:${clientIp(req)}`, env.secret ?? "dev");
  const wait = await takeAttempt(db, key); // counted before checking: see takeAttempt
  if (wait > 0)
    return NextResponse.json({ error: `Too many attempts. Try again in ${Math.ceil(wait / 60_000)} min.` }, { status: 429, headers: noStore });
  if (!body || !(await verifyAuthentication(db, req, body.response))) {
    await sleep(300 + Math.random() * 300);
    return NextResponse.json({ error: "That passkey isn't registered here, or the request expired" }, { status: 401, headers: noStore });
  }
  await clearFailures(db, key);
  const res = NextResponse.json({ ok: true, next: safeNext(typeof body.next === "string" ? body.next : undefined) }, { headers: noStore });
  if (env.authEnabled && env.secret)
    res.cookies.set(SESSION_COOKIE, await createSessionToken(env.secret, Date.now(), { epoch: env.sessionEpoch }), sessionCookieOptions(env.production));
  return res;
}
