/**
 * OAuth 2.1 for the Claude connector (remote MCP). Owner-only: the consent screen sits behind the journal's own login,
 * so only someone with the journal password can approve a client. Public clients (no secret) with PKCE (S256), dynamic
 * client registration limited to Claude's redirect URIs, short-lived access tokens and rotating refresh tokens. Only the
 * SHA-256 of a code or token is stored; nothing secret is ever logged or returned in an error.
 */
import { createHash, createHmac, randomBytes } from "node:crypto";
import { and, desc, eq, isNotNull, isNull, lt, sql } from "drizzle-orm";
import { z } from "zod";
import type { DB } from "../db/client";
import * as s from "../db/schema";
import { readAuthEnv } from "../auth/env";

/** Claude's OAuth callbacks (claude.ai and claude.com). Nothing else can receive a code. */
export const ALLOWED_REDIRECTS = ["https://claude.ai/api/mcp/auth_callback", "https://claude.com/api/mcp/auth_callback"];
export const ACCESS_TTL_MS = 60 * 60_000;
export const REFRESH_TTL_MS = 30 * 24 * 60 * 60_000;
export const CODE_TTL_MS = 5 * 60_000;
/** a registered client must be approved this soon (you press Connect, then Allow), else it's refused and dropped */
export const PENDING_CLIENT_MS = 10 * 60_000;
/** at most this many unapproved clients are kept (the oldest is dropped), and this many approved ones */
const MAX_PENDING = 10;
const MAX_CLIENTS = 20;
/** a refresh token used again this soon after it was replaced is a retry (a lost response), not theft */
const REFRESH_GRACE_MS = 60_000;

export const sha256 = (v: string) => createHash("sha256").update(v).digest("base64url");
const randomToken = () => randomBytes(32).toString("base64url");

/** The connector is on only when MCP_ENABLED=true and the journal's login is properly set up (never on previews). */
export function mcpEnabled(env: Record<string, string | undefined> = process.env) {
  const a = readAuthEnv(env);
  return env.MCP_ENABLED === "true" && a.authEnabled && !a.misconfigured && !a.isPreview && !!a.secret;
}

/** Rate-limit key for the OAuth endpoints: a keyed hash of the client IP, never the IP. */
export function oauthAttemptKey(ip: string) {
  return createHmac("sha256", readAuthEnv().secret ?? "dev").update(`oauth:${ip}`).digest("base64url");
}

export function metadata(origin: string) {
  return {
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/api/oauth/token`,
    registration_endpoint: `${origin}/api/oauth/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    scopes_supported: ["journal"],
  };
}

export const resourceMetadata = (origin: string) => ({
  resource: `${origin}/api/mcp`,
  authorization_servers: [origin],
  scopes_supported: ["journal"],
  bearer_methods_supported: ["header"],
});

const RegisterBody = z.object({
  redirect_uris: z.array(z.string().max(500)).min(1).max(5),
  client_name: z.string().trim().max(100).optional(),
});

export type OAuthError = { error: string; error_description?: string };

export async function registerClient(db: DB, raw: unknown, now = Date.now()) {
  const p = RegisterBody.safeParse(raw);
  if (!p.success) return { error: "invalid_client_metadata" } as OAuthError;
  if (!p.data.redirect_uris.every((u) => ALLOWED_REDIRECTS.includes(u)))
    return { error: "invalid_redirect_uri", error_description: "Only Claude's redirect URIs are accepted" } as OAuthError;
  // unapproved clients: stale ones go, and the oldest go when there are too many (so registrations can't lock you out)
  await db.delete(s.oauthClients).where(and(isNull(s.oauthClients.approvedAt), lt(s.oauthClients.createdAt, now - PENDING_CLIENT_MS)));
  const pending = await db
    .select({ id: s.oauthClients.id })
    .from(s.oauthClients)
    .where(isNull(s.oauthClients.approvedAt))
    .orderBy(desc(s.oauthClients.createdAt));
  for (const c of pending.slice(MAX_PENDING - 1)) await db.delete(s.oauthClients).where(eq(s.oauthClients.id, c.id));
  const [{ n }] = await db
    .select({ n: sql<number>`count(*)` })
    .from(s.oauthClients)
    .where(and(isNull(s.oauthClients.revokedAt), isNotNull(s.oauthClients.approvedAt)));
  if (Number(n) >= MAX_CLIENTS) return { error: "temporarily_unavailable", error_description: "Too many connected clients" } as OAuthError;
  const id = `mcp_${randomBytes(12).toString("base64url")}`;
  const name = (p.data.client_name || "Claude").replace(/[^\p{L}\p{N} .,_()-]/gu, "").slice(0, 100) || "Claude";
  await db.insert(s.oauthClients).values({ id, name, redirectUris: p.data.redirect_uris, createdAt: now });
  return {
    client_id: id,
    client_name: name,
    redirect_uris: p.data.redirect_uris,
    token_endpoint_auth_method: "none",
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
  };
}

export const AuthorizeParams = z.object({
  response_type: z.literal("code"),
  client_id: z.string().min(1).max(100),
  redirect_uri: z.string().max(500),
  code_challenge: z.string().min(43).max(128).regex(/^[A-Za-z0-9_-]+$/),
  code_challenge_method: z.literal("S256"),
  state: z.string().max(1000).optional(),
  scope: z.string().max(200).optional(),
  resource: z.string().max(500).optional(),
});
export type AuthorizeRequest = z.infer<typeof AuthorizeParams>;

/** Validate an authorize request against the registered client. null = refuse without redirecting anywhere. */
export async function checkAuthorize(db: DB, raw: Record<string, unknown>, now = Date.now()) {
  const p = AuthorizeParams.safeParse(raw);
  if (!p.success) return null;
  const client = await db.query.oauthClients.findFirst({ where: eq(s.oauthClients.id, p.data.client_id) });
  if (!client || client.revokedAt || !client.redirectUris.includes(p.data.redirect_uri)) return null;
  // a client you never approved must be one you just added (you press Connect, Claude registers it, you land here)
  if (!client.approvedAt && now - client.createdAt > PENDING_CLIENT_MS) return null;
  if (!ALLOWED_REDIRECTS.includes(p.data.redirect_uri)) return null;
  return { req: p.data, client };
}

/** After you approve on the consent screen: a single-use code bound to the client, redirect URI and PKCE challenge. */
export async function issueCode(db: DB, req: AuthorizeRequest, now = Date.now()) {
  const code = randomToken();
  await db.insert(s.oauthCodes).values({
    hash: sha256(code),
    clientId: req.client_id,
    redirectUri: req.redirect_uri,
    codeChallenge: req.code_challenge,
    expiresAt: now + CODE_TTL_MS,
  });
  await db.update(s.oauthClients).set({ approvedAt: now }).where(eq(s.oauthClients.id, req.client_id));
  // expired codes are of no use to anyone
  await db.delete(s.oauthCodes).where(lt(s.oauthCodes.expiresAt, now - CODE_TTL_MS));
  return code;
}

async function issueTokens(db: DB, clientId: string, now: number) {
  const access = randomToken();
  const refresh = randomToken();
  await db.insert(s.oauthTokens).values([
    { hash: sha256(access), kind: "access", clientId, expiresAt: now + ACCESS_TTL_MS, createdAt: now },
    { hash: sha256(refresh), kind: "refresh", clientId, expiresAt: now + REFRESH_TTL_MS, createdAt: now },
  ]);
  await db.delete(s.oauthTokens).where(lt(s.oauthTokens.expiresAt, now - 24 * 60 * 60_000));
  return {
    access_token: access,
    token_type: "Bearer",
    expires_in: Math.round(ACCESS_TTL_MS / 1000),
    refresh_token: refresh,
    scope: "journal",
  };
}

const TokenBody = z.discriminatedUnion("grant_type", [
  z.object({
    grant_type: z.literal("authorization_code"),
    code: z.string().min(1).max(200),
    redirect_uri: z.string().max(500),
    client_id: z.string().min(1).max(100),
    code_verifier: z.string().min(43).max(128).regex(/^[A-Za-z0-9._~-]+$/),
  }),
  z.object({
    grant_type: z.literal("refresh_token"),
    refresh_token: z.string().min(1).max(200),
    client_id: z.string().min(1).max(100).optional(),
  }),
]);

export async function revokeClient(db: DB, clientId: string, now = Date.now()) {
  await db.update(s.oauthClients).set({ revokedAt: now }).where(eq(s.oauthClients.id, clientId));
  await db.update(s.oauthTokens).set({ revokedAt: now }).where(and(eq(s.oauthTokens.clientId, clientId), isNull(s.oauthTokens.revokedAt)));
}

/** The token endpoint. Errors are the standard codes only. */
export async function tokenGrant(db: DB, raw: unknown, now = Date.now()) {
  const p = TokenBody.safeParse(raw);
  if (!p.success) return { error: "invalid_request" } as OAuthError;
  if (p.data.grant_type === "authorization_code") {
    const b = p.data;
    const hash = sha256(b.code);
    // claim the code atomically: only one redemption can mark it used
    const [row] = await db
      .update(s.oauthCodes)
      .set({ usedAt: now })
      .where(and(eq(s.oauthCodes.hash, hash), isNull(s.oauthCodes.usedAt)))
      .returning();
    if (!row) {
      const used = await db.query.oauthCodes.findFirst({ where: eq(s.oauthCodes.hash, hash) });
      // a code used twice: someone else may hold it, so everything issued to that client goes
      if (used) await revokeClient(db, used.clientId, now);
      return { error: "invalid_grant" } as OAuthError;
    }
    if (row.expiresAt < now || row.clientId !== b.client_id || row.redirectUri !== b.redirect_uri) return { error: "invalid_grant" } as OAuthError;
    if (sha256(b.code_verifier) !== row.codeChallenge) return { error: "invalid_grant" } as OAuthError;
    const client = await db.query.oauthClients.findFirst({ where: eq(s.oauthClients.id, row.clientId) });
    if (!client || client.revokedAt) return { error: "invalid_client" } as OAuthError;
    return issueTokens(db, row.clientId, now);
  }
  const hash = sha256(p.data.refresh_token);
  const old = await db.query.oauthTokens.findFirst({ where: eq(s.oauthTokens.hash, hash) });
  if (!old || old.kind !== "refresh" || old.expiresAt < now || (p.data.client_id && p.data.client_id !== old.clientId))
    return { error: "invalid_grant" } as OAuthError;
  const client = await db.query.oauthClients.findFirst({ where: eq(s.oauthClients.id, old.clientId) });
  if (!client || client.revokedAt) return { error: "invalid_grant" } as OAuthError;
  // claim it atomically: only one refresh can replace this token
  const [claimed] = await db
    .update(s.oauthTokens)
    .set({ revokedAt: now })
    .where(and(eq(s.oauthTokens.hash, hash), isNull(s.oauthTokens.revokedAt)))
    .returning();
  if (!claimed) {
    // used again after it was replaced: a retry within a minute is refused quietly; later it's treated as stolen
    if (old.revokedAt && now - old.revokedAt > REFRESH_GRACE_MS) await revokeClient(db, old.clientId, now);
    return { error: "invalid_grant" } as OAuthError;
  }
  return issueTokens(db, old.clientId, now);
}

/** A request's bearer token → its client id, or null. */
export async function verifyAccessToken(db: DB, header: string | null, now = Date.now()): Promise<string | null> {
  const m = /^Bearer ([A-Za-z0-9_-]{20,200})$/.exec(header ?? "");
  if (!m) return null;
  const row = await db.query.oauthTokens.findFirst({ where: eq(s.oauthTokens.hash, sha256(m[1])) });
  if (!row || row.kind !== "access" || row.revokedAt || row.expiresAt < now) return null;
  const client = await db.query.oauthClients.findFirst({ where: eq(s.oauthClients.id, row.clientId) });
  if (!client || client.revokedAt) return null;
  if (!client.lastUsedAt || now - client.lastUsedAt > 60_000)
    await db.update(s.oauthClients).set({ lastUsedAt: now }).where(eq(s.oauthClients.id, client.id));
  return client.id;
}

/** A plain request counter per key (keyed hash of the IP): true while under `max` in the current window. */
export async function underLimit(db: DB, key: string, max: number, windowMs: number, now = Date.now()) {
  const row = await db.query.authAttempts.findFirst({ where: eq(s.authAttempts.key, key) });
  const fresh = !row || now - row.windowStart > windowMs;
  const count = fresh ? 1 : row.count + 1;
  await db
    .insert(s.authAttempts)
    .values({ key, count, windowStart: fresh ? now : row.windowStart })
    .onConflictDoUpdate({ target: s.authAttempts.key, set: { count, windowStart: fresh ? now : row!.windowStart } });
  return count <= max;
}
export const REGISTRATIONS_PER_HOUR = 30;
