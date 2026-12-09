import { NextResponse } from "next/server";
import { getDb } from "@/server/db/client";
import { clearFailures, lockedFor, recordFailure } from "@/server/auth/rate-limit";
import { mcpEnabled, oauthAttemptKey, tokenGrant } from "@/server/mcp/oauth";
import { clientIp, noStore, notFound, readBody } from "@/server/mcp/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Token endpoint: code + PKCE verifier → tokens, or a refresh. Failed attempts are rate-limited per IP. */
export async function POST(req: Request) {
  if (!mcpEnabled()) return notFound();
  const db = getDb();
  const key = oauthAttemptKey(`token:${clientIp(req)}`);
  if (await lockedFor(db, key)) return NextResponse.json({ error: "slow_down" }, { status: 429, headers: noStore });
  const res = await tokenGrant(db, await readBody(req));
  if ("error" in res) {
    await recordFailure(db, key);
    return NextResponse.json(res, { status: 400, headers: noStore });
  }
  await clearFailures(db, key);
  return NextResponse.json(res, { headers: { ...noStore, Pragma: "no-cache" } });
}
