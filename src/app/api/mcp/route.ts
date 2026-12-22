import { NextResponse } from "next/server";
import { getDb } from "@/server/db/client";
import { mcpEnabled, verifyAccessToken } from "@/server/mcp/oauth";
import { handleRpc } from "@/server/mcp/server";
import { noStore, notFound, originOf } from "@/server/mcp/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

/** The Claude connector (MCP over HTTP). Every request needs a valid access token from the OAuth flow. */
export async function POST(req: Request) {
  if (!mcpEnabled()) return notFound();
  const db = getDb();
  const clientId = await verifyAccessToken(db, req.headers.get("authorization"));
  if (!clientId)
    return NextResponse.json(
      { error: "invalid_token" },
      {
        status: 401,
        headers: {
          ...noStore,
          "WWW-Authenticate": `Bearer resource_metadata="${originOf(req)}/.well-known/oauth-protected-resource"`,
        },
      },
    );
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, { status: 400, headers: noStore });
  }
  if (Array.isArray(body)) {
    if (body.length > 20) return NextResponse.json({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Batch too large" } }, { status: 400 });
    // one at a time: two writes to one trade must see each other (and undo must find the latest)
    const out = [];
    for (const m of body) {
      const r = await handleRpc(db, clientId, m, { origin: originOf(req) });
      if (r !== null) out.push(r);
    }
    return out.length ? NextResponse.json(out, { headers: noStore }) : new NextResponse(null, { status: 202, headers: noStore });
  }
  const res = await handleRpc(db, clientId, body, { origin: originOf(req) });
  return res === null ? new NextResponse(null, { status: 202, headers: noStore }) : NextResponse.json(res, { headers: noStore });
}

const notAllowed = () => new NextResponse(null, { status: 405, headers: { ...noStore, Allow: "POST" } });
export const GET = () => (mcpEnabled() ? notAllowed() : notFound());
export const DELETE = GET;
