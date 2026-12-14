/**
 * Is this POST from one of the site's own pages? Sec-Fetch-Site must say same-origin, or, from a browser that doesn't
 * send it, Origin must be this site (or "null": the site sends no referrer). Session cookies are SameSite=Lax too.
 */
export function sameOrigin(req: Request) {
  const site = req.headers.get("sec-fetch-site");
  if (site) return site === "same-origin";
  const origin = req.headers.get("origin");
  return origin === new URL(req.url).origin || origin === "null";
}
