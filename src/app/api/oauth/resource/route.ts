import { NextResponse } from "next/server";
import { mcpEnabled, resourceMetadata } from "@/server/mcp/oauth";
import { notFound, originOf } from "@/server/mcp/http";

export const dynamic = "force-dynamic";

/** OAuth protected resource metadata (served at /.well-known/oauth-protected-resource). */
export function GET(req: Request) {
  if (!mcpEnabled()) return notFound();
  return NextResponse.json(resourceMetadata(originOf(req)));
}
