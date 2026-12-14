import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import { createHash } from "node:crypto";
import { useTempDb } from "./helpers/db";
import { getDb } from "@/server/db/client";
import { runMigrations, seedDefaults } from "@/server/db/bootstrap";
import { POST as register } from "@/app/api/oauth/register/route";
import { POST as approve } from "@/app/api/oauth/approve/route";
import { POST as token } from "@/app/api/oauth/token/route";
import { GET as asMeta } from "@/app/api/oauth/metadata/route";
import { POST as mcp, GET as mcpGet } from "@/app/api/mcp/route";

const O = "https://journal.example";
const REDIRECT = "https://claude.ai/api/mcp/auth_callback";
const verifier = "q".repeat(60);
const challenge = createHash("sha256").update(verifier).digest("base64url");

beforeAll(async () => {
  useTempDb();
  await runMigrations(getDb());
  await seedDefaults(getDb());
  vi.stubEnv("AUTH_PASSWORD_HASH", "scrypt:test");
  vi.stubEnv("AUTH_SECRET", "s".repeat(40));
  vi.stubEnv("MCP_ENABLED", "true");
});
afterAll(() => vi.unstubAllEnvs());

const json = (url: string, body: unknown, headers: Record<string, string> = {}) =>
  new Request(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

describe("the connector's routes end to end", () => {
  test("register → approve (same-origin only) → token → MCP; no token, a bad token or the switch off are refused", async () => {
    expect((await asMeta(new Request(`${O}/api/oauth/metadata`))).status).toBe(200);
    const reg = await register(json(`${O}/api/oauth/register`, { redirect_uris: [REDIRECT], client_name: "Claude" }));
    expect(reg.status).toBe(201);
    const { client_id } = (await reg.json()) as { client_id: string };

    const form = new URLSearchParams({
      response_type: "code",
      client_id,
      redirect_uri: REDIRECT,
      code_challenge: challenge,
      code_challenge_method: "S256",
      state: "xyz",
      decision: "approve",
    });
    const post = (headers: Record<string, string>) =>
      approve(new Request(`${O}/api/oauth/approve`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...headers }, body: form }));
    expect((await post({ "sec-fetch-site": "cross-site" })).status).toBe(403);
    expect((await post({ origin: "https://evil.example" })).status).toBe(403);
    const ok = await post({ "sec-fetch-site": "same-origin" });
    expect(ok.status).toBe(303);
    const loc = new URL(ok.headers.get("location")!);
    expect(loc.origin + loc.pathname).toBe(REDIRECT);
    expect(loc.searchParams.get("state")).toBe("xyz");
    const code = loc.searchParams.get("code")!;

    const tokRes = await token(
      new Request(`${O}/api/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id, code_verifier: verifier }),
      }),
    );
    expect(tokRes.status).toBe(200);
    expect(tokRes.headers.get("cache-control")).toBe("no-store");
    const { access_token } = (await tokRes.json()) as { access_token: string };

    const none = await mcp(json(`${O}/api/mcp`, { jsonrpc: "2.0", id: 1, method: "tools/list" }));
    expect(none.status).toBe(401);
    expect(none.headers.get("www-authenticate")).toContain(`${O}/.well-known/oauth-protected-resource`);
    expect((await mcp(json(`${O}/api/mcp`, { jsonrpc: "2.0", id: 1, method: "tools/list" }, { authorization: "Bearer wrongwrongwrongwrongwrong" }))).status).toBe(401);
    const list = await mcp(json(`${O}/api/mcp`, { jsonrpc: "2.0", id: 1, method: "tools/list" }, { authorization: `Bearer ${access_token}` }));
    expect(list.status).toBe(200);
    expect(((await list.json()) as { result: { tools: unknown[] } }).result.tools).toHaveLength(10);
    expect((await mcp(json(`${O}/api/mcp`, { jsonrpc: "2.0", method: "notifications/initialized" }, { authorization: `Bearer ${access_token}` }))).status).toBe(202);
    expect(mcpGet().status).toBe(405);

    // a flood of registrations from one IP is throttled
    let last = 0;
    for (let i = 0; i < 31; i++)
      last = (await register(json(`${O}/api/oauth/register`, { redirect_uris: [REDIRECT] }, { "x-forwarded-for": "203.0.113.9" }))).status;
    expect(last).toBe(429);

    vi.stubEnv("MCP_ENABLED", "false");
    expect((await mcp(json(`${O}/api/mcp`, { jsonrpc: "2.0", id: 1, method: "tools/list" }, { authorization: `Bearer ${access_token}` }))).status).toBe(404);
    expect((await register(json(`${O}/api/oauth/register`, { redirect_uris: [REDIRECT] }))).status).toBe(404);
    vi.stubEnv("MCP_ENABLED", "true");
  });
});
