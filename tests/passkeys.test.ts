import { afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { NextRequest } from "next/server";
import { useTempDb } from "./helpers/db";
import { SoftAuthenticator } from "./helpers/soft-authenticator";
import { getDb } from "@/server/db/client";
import { runMigrations } from "@/server/db/bootstrap";
import * as s from "@/server/db/schema";
import { decideAccess } from "@/server/auth/access";
import { readAuthEnv } from "@/server/auth/env";
import {
  createSessionToken,
  readSessionToken,
  SESSION_COOKIE,
  SESSION_TTL_SECONDS,
  sessionNeedsRenewal,
} from "@/server/auth/session";
import {
  authenticationOptions,
  listPasskeys,
  registrationOptions,
  removePasskey,
  renamePasskey,
  siteOf,
  verifyAuthentication,
  verifyRegistration,
} from "@/server/auth/passkeys";
import { middleware } from "@/middleware";
import { POST as loginVerify } from "@/app/api/auth/passkey/verify/route";
import { POST as passwordLogin } from "@/app/api/auth/login/route";
import { POST as loginOptions } from "@/app/api/auth/passkey/options/route";
import { POST as addOptions } from "@/app/api/passkeys/register/options/route";
import { POST as addVerify } from "@/app/api/passkeys/register/verify/route";

// placeholders only (not a real hash or secret)
const FAKE_HASH = "scrypt:x";
const FAKE_SECRET = "s".repeat(48);
const SITE = "https://journal.example";
const DAY = 86_400_000;
let ip = 0;
/** a same-site browser request (a fresh IP each time, so rate limits only apply where a test wants them) */
const post = (path: string, o: { body?: unknown; cookie?: string; headers?: Record<string, string> } = {}) =>
  new Request(`${SITE}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "sec-fetch-site": "same-origin",
      "x-forwarded-for": `198.51.100.${++ip % 250}`,
      ...(o.cookie ? { cookie: `${SESSION_COOKIE}=${o.cookie}` } : {}),
      ...o.headers,
    },
    body: o.body === undefined ? undefined : JSON.stringify(o.body),
  });
const cookieOf = (r: Response) => /tj_session=([^;]+)/.exec(r.headers.get("set-cookie") ?? "")?.[1];
const authOn = (extra: Record<string, string> = {}) => {
  vi.stubEnv("AUTH_PASSWORD_HASH", FAKE_HASH);
  vi.stubEnv("AUTH_SECRET", FAKE_SECRET);
  for (const [k, v] of Object.entries(extra)) vi.stubEnv(k, v);
};

beforeAll(async () => {
  useTempDb();
  await runMigrations(getDb());
});
beforeEach(async () => {
  for (const t of [s.passkeys, s.webauthnChallenges, s.authAttempts]) await getDb().delete(t);
});
afterEach(() => vi.unstubAllEnvs());

/** add a passkey through the routes, signed in with `cookie` */
async function addPasskey(dev: SoftAuthenticator, cookie: string, name = "Mac") {
  const o = await addOptions(post("/api/passkeys/register/options", { cookie }));
  if (o.status !== 200) return o;
  return addVerify(post("/api/passkeys/register/verify", { cookie, body: { response: dev.register(await o.json(), SITE), name } }));
}
async function signIn(dev: SoftAuthenticator, o: { userVerified?: boolean } = {}) {
  const opts = await (await loginOptions(post("/api/auth/passkey/options"))).json();
  const response = dev.assert(opts, SITE, o);
  return { res: await loginVerify(post("/api/auth/passkey/verify", { body: { response, next: "/trades" } })), response };
}

describe("sessions", () => {
  test("last a year from the last renewal; renewal keeps when you signed in", async () => {
    expect(SESSION_TTL_SECONDS).toBe(365 * 86_400);
    const now = Date.UTC(2026, 11, 14);
    const t = await createSessionToken(FAKE_SECRET, now, { authAt: now / 1000 - 3600 });
    const session = (await readSessionToken(t, FAKE_SECRET, now))!;
    expect(session).toEqual({ iat: now / 1000, authAt: now / 1000 - 3600 });
    expect(await readSessionToken(t, FAKE_SECRET, now + 364 * DAY)).not.toBeNull();
    expect(await readSessionToken(t, FAKE_SECRET, now + 366 * DAY)).toBeNull();
    expect(sessionNeedsRenewal(session.iat, now + DAY / 2)).toBe(false);
    expect(sessionNeedsRenewal(session.iat, now + DAY + 1000)).toBe(true);
  });

  test("AUTH_SESSION_EPOCH signs every device out when it changes", async () => {
    const t = await createSessionToken(FAKE_SECRET, Date.now(), { epoch: "1" });
    expect(await readSessionToken(t, FAKE_SECRET, Date.now(), "1")).not.toBeNull();
    expect(await readSessionToken(t, FAKE_SECRET, Date.now(), "2")).toBeNull();
    expect(await readSessionToken(t, FAKE_SECRET, Date.now(), undefined)).toBeNull();
    expect(await readSessionToken(await createSessionToken(FAKE_SECRET), FAKE_SECRET, Date.now(), "1")).toBeNull();
  });

  test("middleware renews a day-old session on a page load only, keeping when you signed in", async () => {
    authOn();
    const visit = (path: string, token: string, o: { method?: string; mode?: string } = {}) =>
      middleware(
        new NextRequest(`${SITE}${path}`, {
          method: o.method ?? "GET",
          headers: { cookie: `${SESSION_COOKIE}=${token}`, "sec-fetch-mode": o.mode ?? "navigate" },
        }),
      );
    const signedIn = Date.now() - 40 * DAY;
    const old = await createSessionToken(FAKE_SECRET, Date.now() - 2 * DAY, { authAt: signedIn / 1000 });
    const renewed = (await visit("/dashboard", old)).cookies.get(SESSION_COOKIE)?.value;
    expect(renewed).toBeTruthy();
    const r = (await readSessionToken(renewed, FAKE_SECRET))!;
    expect(r.iat * 1000).toBeGreaterThan(Date.now() - 60_000);
    expect(r.authAt).toBe(Math.floor(signedIn / 1000));
    // not on a fresh session, a fetch, a POST or the way out
    expect((await visit("/dashboard", await createSessionToken(FAKE_SECRET))).cookies.get(SESSION_COOKIE)).toBeUndefined();
    expect((await visit("/api/sync", old, { mode: "cors" })).cookies.get(SESSION_COOKIE)).toBeUndefined();
    expect((await visit("/api/auth/logout", old, { method: "POST", mode: "same-origin" })).cookies.get(SESSION_COOKIE)).toBeUndefined();
    const out = await visit("/dashboard", "nope");
    expect(out.status).toBe(307);
    expect(out.cookies.get(SESSION_COOKIE)).toBeUndefined();
    // adding a passkey needs a session
    const anon = await middleware(new NextRequest(`${SITE}/api/passkeys/register/options`, { method: "POST" }));
    expect(anon.status).toBe(401);
  });
});

describe("access", () => {
  const env = readAuthEnv({ NODE_ENV: "production", AUTH_PASSWORD_HASH: FAKE_HASH, AUTH_SECRET: FAKE_SECRET });
  test("passkey sign-in is public; adding a passkey needs a session; no prefix tricks; fails closed", () => {
    for (const p of ["/api/auth/passkey/options", "/api/auth/passkey/verify"])
      expect(decideAccess({ pathname: p, hasSession: false, env })).toEqual({ action: "allow" });
    for (const p of ["/api/passkeys/register/options", "/api/passkeys/register/verify", "/api/auth/passkeys", "/api/auth/passkeyx"])
      expect(decideAccess({ pathname: p, hasSession: false, env })).toEqual({ action: "unauthorized" });
    expect(decideAccess({ pathname: "/settings/sign-in", hasSession: false, env }).action).toBe("redirect");
    const bad = readAuthEnv({ NODE_ENV: "production" });
    expect(decideAccess({ pathname: "/api/auth/passkey/verify", hasSession: false, env: bad }).action).toBe("unavailable");
  });
});

describe("passkeys", () => {
  test("add one, sign in with it: a session cookie; a replay, a stale challenge or no user verification is refused", async () => {
    authOn();
    const dev = new SoftAuthenticator();
    const session = await createSessionToken(FAKE_SECRET, Date.now() - 30 * DAY); // an old session: fine for the first passkey
    const added = await addPasskey(dev, session, "Test Mac");
    expect(added.status).toBe(200);
    expect(await listPasskeys(getDb())).toEqual([expect.objectContaining({ id: dev.id, name: "Test Mac", rpId: "journal.example" })]);

    const { res, response } = await signIn(dev);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, next: "/trades" });
    const cookie = cookieOf(res);
    expect((await readSessionToken(cookie, FAKE_SECRET))!.authAt).toBeGreaterThan(Date.now() / 1000 - 60);
    expect((await getDb().query.passkeys.findFirst())!.counter).toBe(1);

    // the same answer again: the challenge is spent
    const replay = await loginVerify(post("/api/auth/passkey/verify", { body: { response } }));
    expect(replay.status).toBe(401);
    expect(cookieOf(replay)).toBeUndefined();
    // an answer to a challenge older than five minutes
    const opts = await authenticationOptions(getDb(), post("/x"), Date.now() - 6 * 60_000);
    expect(await verifyAuthentication(getDb(), post("/x"), dev.assert(opts, SITE))).toBe(false);
    // without Face ID / Touch ID / PIN
    expect((await signIn(dev, { userVerified: false })).res.status).toBe(401);
    // signed for another site
    const other = await authenticationOptions(getDb(), post("/x"));
    expect(await verifyAuthentication(getDb(), post("/x"), dev.assert(other, "https://evil.example"))).toBe(false);
    // removed: never again
    await removePasskey(getDb(), dev.id);
    expect((await signIn(dev)).res.status).toBe(401);
  });

  test("a second passkey needs a recent sign-in, so a copied old cookie can't add one", async () => {
    authOn();
    const mac = new SoftAuthenticator();
    const phone = new SoftAuthenticator();
    const stale = await createSessionToken(FAKE_SECRET, Date.now() - 3 * DAY);
    expect((await addPasskey(mac, stale)).status).toBe(200);
    const refused = await addPasskey(phone, stale, "Phone");
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ confirm: true });
    // a fresh sign-in with the first passkey, then it's allowed
    const fresh = cookieOf((await signIn(mac)).res)!;
    expect((await addPasskey(phone, fresh, "Phone")).status).toBe(200);
    expect((await listPasskeys(getDb())).map((p) => p.name)).toEqual(["Mac", "Phone"]);
    // no session at all
    expect((await addOptions(post("/api/passkeys/register/options"))).status).toBe(401);
    // the same device twice: refused, nothing duplicated
    const again = await addPasskey(mac, fresh, "Mac again");
    expect(again.status).not.toBe(200);
    expect(await listPasskeys(getDb())).toHaveLength(2);
  });

  test("options are per site with user verification required; challenges are stored as hashes only", async () => {
    const db = getDb();
    expect(siteOf(post("/x"))).toEqual({ rpID: "journal.example", origin: SITE });
    const login = await authenticationOptions(db, post("/x"));
    expect(login).toMatchObject({ rpId: "journal.example", userVerification: "required" });
    expect(login.allowCredentials ?? []).toEqual([]);
    const reg = await registrationOptions(db, post("/x"));
    expect(reg).toMatchObject({ rp: { id: "journal.example" }, authenticatorSelection: { residentKey: "required", userVerification: "required" } });
    expect((await db.select().from(s.webauthnChallenges)).some((r) => r.hash === login.challenge)).toBe(false);
    await expect(renamePasskey(db, "x", "  ")).rejects.toThrow();
    await expect(verifyRegistration(db, post("/x"), {}, "")).rejects.toThrow(/name/);
  });

  test("other sites are refused; one address is limited without blocking everyone else", async () => {
    authOn();
    const cross = (path: string) =>
      new Request(`${SITE}${path}`, { method: "POST", headers: { "sec-fetch-site": "cross-site" }, body: "{}" });
    expect((await loginOptions(cross("/api/auth/passkey/options"))).status).toBe(403);
    expect((await loginVerify(cross("/api/auth/passkey/verify"))).status).toBe(403);
    const from = (addr: string) =>
      loginOptions(new Request(`${SITE}/api/auth/passkey/options`, { method: "POST", headers: { "sec-fetch-site": "same-origin", "x-forwarded-for": addr } }));
    const statuses = [];
    for (let i = 0; i < 22; i++) statuses.push((await from("203.0.113.9")).status);
    expect(statuses.slice(0, 20).every((x) => x === 200)).toBe(true);
    expect(statuses.at(-1)).toBe(429);
    expect((await from("203.0.113.10")).status).toBe(200);
    // failed answers lock that address, and never set a cookie
    let last: Response | null = null;
    for (let i = 0; i < 9; i++)
      last = await loginVerify(
        new Request(`${SITE}/api/auth/passkey/verify`, {
          method: "POST",
          headers: { "sec-fetch-site": "same-origin", "x-forwarded-for": "203.0.113.11", "content-type": "application/json" },
          body: JSON.stringify({ response: { id: "x" } }),
        }),
      );
    expect(last!.status).toBe(429);
    expect(cookieOf(last!)).toBeUndefined();
  }, 30_000);

  test("a burst of parallel guesses gets at most 8 checked (password and passkey)", async () => {
    authOn();
    const burst = (path: string, handler: (r: Request) => Promise<Response>, body: unknown) =>
      Promise.all(
        Array.from({ length: 30 }, () =>
          handler(
            new Request(`${SITE}${path}`, {
              method: "POST",
              headers: { "sec-fetch-site": "same-origin", "x-forwarded-for": "203.0.113.12", "content-type": "application/json" },
              body: JSON.stringify(body),
            }),
          ).then((r) => r.status),
        ),
      );
    const pw = await burst("/api/auth/login", passwordLogin, { password: "wrong guess" });
    expect(pw.filter((x) => x === 401).length).toBe(8);
    expect(pw.filter((x) => x === 429).length).toBe(22);
    const pk = await burst("/api/auth/passkey/verify", loginVerify, { response: { id: "x" } });
    expect(pk.filter((x) => x === 401).length).toBe(8);
    expect(pk.filter((x) => x === 429).length).toBe(22);
  }, 30_000);
});
