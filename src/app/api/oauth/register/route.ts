import { NextResponse } from "next/server";
import { getDb } from "@/server/db/client";
import { lockedFor, recordFailure } from "@/server/auth/rate-limit";
import { mcpEnabled, oauthAttemptKey, registerClient, REGISTRATIONS_PER_HOUR, underLimit } from "@/server/mcp/oauth";
import { clientIp, noStore, notFound, readBody } from "@/server/mcp/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Dynamic client registration (Claude registers itself when you add the connector). Rate-limited per IP. */
export async function POST(req: Request) {
  if (!mcpEnabled()) return notFound();
  const db = getDb();
  const key = oauthAttemptKey(clientIp(req));
  if (await lockedFor(db, key)) return NextResponse.json({ error: "slow_down" }, { status: 429, headers: noStore });
  // and a generous cap on all registrations per IP, so a flood can't keep evicting the client you're connecting
  if (!(await underLimit(db, oauthAttemptKey(`reg:${clientIp(req)}`), REGISTRATIONS_PER_HOUR, 60 * 60_000)))
    return NextResponse.json({ error: "slow_down" }, { status: 429, headers: noStore });
  // only bad registrations count towards the per-IP limit: Claude registers from shared servers, so counting every
  // registration would let anyone lock the owner out (unapproved clients are capped and expire instead)
  const res = await registerClient(db, await readBody(req));
  if ("error" in res) {
    await recordFailure(db, key);
    return NextResponse.json(res, { status: 400, headers: noStore });
  }
  return NextResponse.json(res, { status: 201, headers: noStore });
}
