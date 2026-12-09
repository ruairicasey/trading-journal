import { NextResponse } from "next/server";
import { getDb } from "@/server/db/client";
import { checkAuthorize, issueCode, mcpEnabled } from "@/server/mcp/oauth";
import { noStore, notFound, originOf, readBody } from "@/server/mcp/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * The consent screen's answer. Behind the journal login (middleware; the session cookie is SameSite=Lax, so it isn't
 * sent on another site's form post), and only from this site's own page: Sec-Fetch-Site must say same-origin, or,
 * from a browser that doesn't send it, Origin must be this site (or "null": this site sends no referrer).
 */
export async function POST(req: Request) {
  if (!mcpEnabled()) return notFound();
  const site = req.headers.get("sec-fetch-site");
  const origin = req.headers.get("origin");
  const sameSite = site ? site === "same-origin" : origin === originOf(req) || origin === "null";
  if (!sameSite) return new NextResponse("Forbidden", { status: 403, headers: noStore });
  const body = await readBody(req);
  const db = getDb();
  const ok = await checkAuthorize(db, body);
  if (!ok) return new NextResponse("Invalid request", { status: 400, headers: noStore });
  const to = new URL(ok.req.redirect_uri);
  if (ok.req.state) to.searchParams.set("state", ok.req.state);
  if (body.decision !== "approve") {
    to.searchParams.set("error", "access_denied");
    return NextResponse.redirect(to, { status: 303, headers: noStore });
  }
  to.searchParams.set("code", await issueCode(db, ok.req));
  return NextResponse.redirect(to, { status: 303, headers: noStore });
}
