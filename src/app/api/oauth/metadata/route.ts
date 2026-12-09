import { NextResponse } from "next/server";
import { mcpEnabled, metadata } from "@/server/mcp/oauth";
import { notFound, originOf } from "@/server/mcp/http";

export const dynamic = "force-dynamic";

/** OAuth authorization server metadata (served at /.well-known/oauth-authorization-server). */
export function GET(req: Request) {
  if (!mcpEnabled()) return notFound();
  return NextResponse.json(metadata(originOf(req)));
}
