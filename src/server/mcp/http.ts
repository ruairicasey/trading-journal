/** Small helpers shared by the connector's routes. */
import { NextResponse } from "next/server";

export const noStore = { "Cache-Control": "no-store" };
export const originOf = (req: Request) => new URL(req.url).origin;
export const notFound = () => new NextResponse("Not found", { status: 404, headers: noStore });
export function clientIp(req: Request) {
  return (req.headers.get("x-forwarded-for")?.split(",")[0] ?? req.headers.get("x-real-ip") ?? "local").trim();
}
/** form-encoded or JSON body as a plain object (never throws) */
export async function readBody(req: Request): Promise<Record<string, unknown>> {
  const type = req.headers.get("content-type") ?? "";
  try {
    if (type.includes("application/json")) return ((await req.json()) ?? {}) as Record<string, unknown>;
    return Object.fromEntries(new URLSearchParams(await req.text()));
  } catch {
    return {};
  }
}
