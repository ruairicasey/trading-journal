/**
 * Guards EVERY page and API route (see src/server/auth/access.ts for the rules).
 * Public code, private data: anyone can read these routes on GitHub, so nothing is reachable without a session.
 */
import { NextResponse, type NextRequest } from "next/server";
import { decideAccess } from "@/server/auth/access";
import { readAuthEnv } from "@/server/auth/env";
import {
  createSessionToken,
  readSessionToken,
  SESSION_COOKIE,
  sessionCookieOptions,
  sessionNeedsRenewal,
} from "@/server/auth/session";

export async function middleware(req: NextRequest) {
  const env = readAuthEnv();
  const { pathname, search } = req.nextUrl;
  const session =
    env.authEnabled && !env.misconfigured
      ? await readSessionToken(req.cookies.get(SESSION_COOKIE)?.value, env.secret, Date.now(), env.sessionEpoch)
      : null;
  const hasSession = session !== null;
  const d = decideAccess({ pathname, search, hasSession, env });

  switch (d.action) {
    case "allow": {
      const res = NextResponse.next();
      // rolling session: opening a page renews it for another year (at most once a day). Only on page loads, so a
      // background request still in flight when you sign out can't put the cookie back
      const pageLoad = req.method === "GET" && req.headers.get("sec-fetch-mode") === "navigate";
      if (session && env.secret && pageLoad && sessionNeedsRenewal(session.iat))
        res.cookies.set(
          SESSION_COOKIE,
          await createSessionToken(env.secret, Date.now(), { authAt: session.authAt, epoch: env.sessionEpoch }),
          sessionCookieOptions(env.production),
        );
      return res;
    }
    case "redirect":
      return NextResponse.redirect(new URL(d.to, req.url));
    case "unauthorized":
      return NextResponse.json({ error: "Unauthorized" }, { status: 401, headers: { "Cache-Control": "no-store" } });
    case "unavailable":
      if (pathname.startsWith("/api/")) return NextResponse.json({ error: d.reason }, { status: 503 });
      return new NextResponse(
        `<!doctype html><meta charset="utf-8"><meta name="robots" content="noindex"><title>Unavailable</title>` +
          `<body style="background:#f2f3ef;color:#15181c;font:14px system-ui;display:grid;place-items:center;height:100vh;margin:0">` +
          `<div style="max-width:28rem;text-align:center"><h1 style="font-size:16px">Trading Journal is unavailable</h1>` +
          `<p style="color:#5e6560">${d.reason.replace(/[<>&]/g, "")}</p></div>`,
        { status: 503, headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } },
      );
  }
}

export const config = {
  // Everything except Next's static assets.
  matcher: ["/((?!_next/static|_next/image).*)"],
};
