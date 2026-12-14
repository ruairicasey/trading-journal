import { NextResponse } from "next/server";
import { readAuthEnv } from "@/server/auth/env";
import { authenticationOptions, PasskeyError } from "@/server/auth/passkeys";
import { attemptKey, lockedFor, underLimit } from "@/server/auth/rate-limit";
import { sameOrigin } from "@/server/auth/same-origin";
import { getDb } from "@/server/db/client";
import { clientIp } from "@/server/mcp/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const noStore = { "Cache-Control": "no-store" };
/** sign-in challenges per IP per 15 minutes (each one is one Face ID / Touch ID prompt) */
const OPTIONS_PER_WINDOW = 20;

/** Step 1 of signing in with a passkey: a one-time challenge for this site. */
export async function POST(req: Request) {
  const env = readAuthEnv();
  if (env.misconfigured) return NextResponse.json({ error: "Server misconfigured" }, { status: 503, headers: noStore });
  if (!sameOrigin(req)) return NextResponse.json({ error: "Forbidden" }, { status: 403, headers: noStore });
  const db = getDb();
  const wait = await lockedFor(db, attemptKey(`passkey:${clientIp(req)}`, env.secret ?? "dev"));
  if (wait > 0)
    return NextResponse.json({ error: `Too many attempts. Try again in ${Math.ceil(wait / 60_000)} min.` }, { status: 429, headers: noStore });
  // every challenge counts, so one address can't keep the open-challenge cap full for everyone
  if (!(await underLimit(db, attemptKey(`passkey-options:${clientIp(req)}`, env.secret ?? "dev"), OPTIONS_PER_WINDOW, 15 * 60_000)))
    return NextResponse.json({ error: "Too many attempts. Try again in a few minutes." }, { status: 429, headers: noStore });
  try {
    return NextResponse.json(await authenticationOptions(db, req), { headers: noStore });
  } catch (e) {
    const msg = e instanceof PasskeyError ? e.message : "Couldn't start passkey sign-in";
    return NextResponse.json({ error: msg }, { status: 429, headers: noStore });
  }
}
