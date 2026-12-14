import { NextResponse } from "next/server";
import { PasskeyError, registrationOptions } from "@/server/auth/passkeys";
import { sameOrigin } from "@/server/auth/same-origin";
import { canAddPasskey } from "@/server/auth/step-up";
import { getDb } from "@/server/db/client";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const noStore = { "Cache-Control": "no-store" };

/** Adding a passkey: behind the middleware's session check (not a public path), from this site's own pages only. */
export async function POST(req: Request) {
  if (!sameOrigin(req)) return NextResponse.json({ error: "Forbidden" }, { status: 403, headers: noStore });
  const allowed = await canAddPasskey(getDb(), req);
  if (allowed === "sign-in") return NextResponse.json({ error: "Sign in first" }, { status: 401, headers: noStore });
  if (allowed === "confirm")
    return NextResponse.json(
      { error: "Confirm it's you with a passkey you already have, then try again", confirm: true },
      { status: 403, headers: noStore },
    );
  try {
    return NextResponse.json(await registrationOptions(getDb(), req), { headers: noStore });
  } catch (e) {
    return NextResponse.json({ error: e instanceof PasskeyError ? e.message : "Couldn't start" }, { status: 400, headers: noStore });
  }
}
