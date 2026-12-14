import { beforeAll, beforeEach, describe, expect, test } from "vitest";
import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { useTempDb } from "./helpers/db";
import { getDb } from "@/server/db/client";
import { runMigrations, seedDefaults } from "@/server/db/bootstrap";
import * as s from "@/server/db/schema";
import { insertFills, rebuildTrades } from "@/server/reconstruct/persist";
import {
  checkAuthorize,
  issueCode,
  mcpEnabled,
  registerClient,
  tokenGrant,
  verifyAccessToken,
  ACCESS_TTL_MS,
} from "@/server/mcp/oauth";
import { readPrep, readTrade, ToolError, tradesToJournal, undoWrite, updatePrep, updateTrade } from "@/server/mcp/journal";
import { handleRpc, TOOLS } from "@/server/mcp/server";
import { NUDGE_SINCE_KEY, nudgeQuestions, nudgeSince, recordNudge, tradesToNudge } from "@/server/mcp/nudge";
import { decideAccess } from "@/server/auth/access";
import { DEMO_WALLET, resetTids, sim } from "./fixtures/fills";

const REDIRECT = "https://claude.ai/api/mcp/auth_callback";
const verifier = "v".repeat(50);
const challenge = createHash("sha256").update(verifier).digest("base64url");
const T = Date.UTC(2026, 11, 9);
// placeholders only (not a real hash or secret)
const FAKE_HASH = "scrypt:x";
const FAKE_SECRET = "s".repeat(40);

beforeAll(async () => {
  useTempDb();
  await runMigrations(getDb());
  await seedDefaults(getDb());
});

describe("switch and access", () => {
  test("on only with MCP_ENABLED=true and a proper login; never on previews", () => {
    const good = { NODE_ENV: "production", AUTH_PASSWORD_HASH: FAKE_HASH, AUTH_SECRET: FAKE_SECRET, CRON_SECRET: FAKE_SECRET };
    expect(mcpEnabled({ ...good, MCP_ENABLED: "true" })).toBe(true);
    expect(mcpEnabled(good)).toBe(false);
    expect(mcpEnabled({ ...good, MCP_ENABLED: "true", VERCEL_ENV: "preview" })).toBe(false);
    expect(mcpEnabled({ MCP_ENABLED: "true" })).toBe(false); // local without a password
  });
  test("the MCP and token endpoints skip the session check (they check tokens); the consent page doesn't", () => {
    const env = { passwordHash: "scrypt:x", secret: "s".repeat(40), cronSecret: "c", production: true, isPreview: false, authEnabled: true, misconfigured: null };
    expect(decideAccess({ pathname: "/api/mcp", hasSession: false, env })).toEqual({ action: "allow" });
    expect(decideAccess({ pathname: "/api/oauth/token", hasSession: false, env })).toEqual({ action: "allow" });
    expect(decideAccess({ pathname: "/.well-known/oauth-protected-resource/api/mcp", hasSession: false, env })).toEqual({ action: "allow" });
    expect(decideAccess({ pathname: "/oauth/authorize", search: "?client_id=x", hasSession: false, env })).toMatchObject({ action: "redirect" });
    expect(decideAccess({ pathname: "/api/oauth/approve", hasSession: false, env })).toEqual({ action: "unauthorized" });
    expect(decideAccess({ pathname: "/api/oauthx", hasSession: false, env })).toEqual({ action: "unauthorized" });
  });
});

describe("OAuth", () => {
  beforeEach(async () => {
    for (const t of [s.oauthTokens, s.oauthCodes, s.oauthClients]) await getDb().delete(t);
  });

  async function connect() {
    const db = getDb();
    const reg = (await registerClient(db, { redirect_uris: [REDIRECT], client_name: "Claude" }, T)) as { client_id: string };
    const params = {
      response_type: "code",
      client_id: reg.client_id,
      redirect_uri: REDIRECT,
      code_challenge: challenge,
      code_challenge_method: "S256",
      state: "st",
    };
    const ok = (await checkAuthorize(db, params, T))!;
    const code = await issueCode(db, ok.req, T);
    return { clientId: reg.client_id, code };
  }

  test("only Claude's redirect URIs can register", async () => {
    expect(await registerClient(getDb(), { redirect_uris: ["https://evil.example/cb"] })).toMatchObject({ error: "invalid_redirect_uri" });
    expect(await registerClient(getDb(), { redirect_uris: [REDIRECT, "https://evil.example/cb"] })).toMatchObject({ error: "invalid_redirect_uri" });
    expect(await registerClient(getDb(), { redirect_uris: ["https://claude.com/api/mcp/auth_callback"] })).toHaveProperty("client_id");
  });

  test("authorize refuses a redirect the client didn't register, plain PKCE and unknown clients", async () => {
    const db = getDb();
    const reg = (await registerClient(db, { redirect_uris: [REDIRECT] })) as { client_id: string };
    const base = { response_type: "code", client_id: reg.client_id, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: "S256" };
    expect(await checkAuthorize(db, base)).not.toBeNull();
    expect(await checkAuthorize(db, { ...base, redirect_uri: "https://claude.com/api/mcp/auth_callback" })).toBeNull();
    expect(await checkAuthorize(db, { ...base, code_challenge_method: "plain" })).toBeNull();
    expect(await checkAuthorize(db, { ...base, client_id: "nope" })).toBeNull();
  });

  test("code + verifier → tokens; the token works; a wrong verifier, reuse or expiry fails", async () => {
    const db = getDb();
    const { clientId, code } = await connect();
    expect(await tokenGrant(db, { grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: "w".repeat(50) }, T)).toEqual({
      error: "invalid_grant",
    });
    // that attempt used the code: start again
    const second = await connect();
    const tok = (await tokenGrant(
      db,
      { grant_type: "authorization_code", code: second.code, redirect_uri: REDIRECT, client_id: second.clientId, code_verifier: verifier },
      T,
    )) as { access_token: string; refresh_token: string };
    expect(tok.access_token).toBeTruthy();
    expect(await verifyAccessToken(db, `Bearer ${tok.access_token}`, T)).toBe(second.clientId);
    expect(await verifyAccessToken(db, `Bearer ${tok.access_token}`, T + ACCESS_TTL_MS + 1)).toBeNull();
    expect(await verifyAccessToken(db, `Bearer nope-${tok.access_token}`, T)).toBeNull();
    // only hashes are stored
    const rows = await db.select().from(s.oauthTokens);
    expect(rows.some((r) => r.hash === tok.access_token)).toBe(false);
    // the code again: refused, and everything issued to that client is revoked
    expect(await tokenGrant(db, { grant_type: "authorization_code", code: second.code, redirect_uri: REDIRECT, client_id: second.clientId, code_verifier: verifier }, T)).toEqual({
      error: "invalid_grant",
    });
    expect(await verifyAccessToken(db, `Bearer ${tok.access_token}`, T)).toBeNull();
  });

  test("refresh rotates; an old refresh token used again revokes the client", async () => {
    const db = getDb();
    const { clientId, code } = await connect();
    const t1 = (await tokenGrant(db, { grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: verifier }, T)) as {
      access_token: string;
      refresh_token: string;
    };
    const t2 = (await tokenGrant(db, { grant_type: "refresh_token", refresh_token: t1.refresh_token }, T + 1000)) as { access_token: string; refresh_token: string };
    expect(t2.access_token).toBeTruthy();
    expect(await verifyAccessToken(db, `Bearer ${t2.access_token}`, T + 2000)).toBe(clientId);
    // a retry a moment later (a lost response) is refused but disconnects nothing
    expect(await tokenGrant(db, { grant_type: "refresh_token", refresh_token: t1.refresh_token }, T + 3000)).toEqual({ error: "invalid_grant" });
    expect(await verifyAccessToken(db, `Bearer ${t2.access_token}`, T + 4000)).toBe(clientId);
    // much later: treated as stolen, the client is disconnected
    expect(await tokenGrant(db, { grant_type: "refresh_token", refresh_token: t1.refresh_token }, T + 120_000)).toEqual({ error: "invalid_grant" });
    expect(await verifyAccessToken(db, `Bearer ${t2.access_token}`, T + 121_000)).toBeNull();
  });

  test("two refreshes at once: only one gets tokens", async () => {
    const db = getDb();
    const { clientId, code } = await connect();
    const t1 = (await tokenGrant(db, { grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: verifier }, T)) as {
      refresh_token: string;
    };
    const both = await Promise.all([1, 2].map(() => tokenGrant(db, { grant_type: "refresh_token", refresh_token: t1.refresh_token }, T + 1000)));
    expect(both.filter((r) => "access_token" in r)).toHaveLength(1);
  });

  test("unapproved registrations are capped and expire; a stale one can't be approved", async () => {
    const db = getDb();
    for (let i = 0; i < 15; i++) await registerClient(db, { redirect_uris: [REDIRECT] }, T + i);
    expect((await db.select().from(s.oauthClients)).length).toBeLessThanOrEqual(10);
    const reg = (await registerClient(db, { redirect_uris: [REDIRECT] }, T + 100)) as { client_id: string };
    const params = { response_type: "code", client_id: reg.client_id, redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: "S256" };
    expect(await checkAuthorize(db, params, T + 200)).not.toBeNull();
    expect(await checkAuthorize(db, params, T + 11 * 60_000)).toBeNull();
  });
});

describe("journal tools", () => {
  let accountId: string;
  let a: string;
  let b: string;

  beforeEach(async () => {
    resetTids();
    const db = getDb();
    for (const t of [s.mcpWrites, s.prepEntries, s.tradeVocab, s.tradeJournal, s.tradeFills, s.trades, s.fills, s.wallets]) await db.delete(t);
    accountId = (await db.select().from(s.accounts))[0].id;
    const [{ id: walletId }] = await db.insert(s.wallets).values({ accountId, address: DEMO_WALLET }).returning({ id: s.wallets.id });
    await insertFills(db, walletId, [
      ...sim("BTC").buy("0.5", 60000, 0).sell("0.5", 61000, 30).fills,
      ...sim("ETH").buy("2", 3000, 60).sell("2", 2950, 90).fills,
    ]);
    await rebuildTrades(db, { walletId, accountId });
    [a, b] = (await db.select().from(s.trades).orderBy(s.trades.entryTime)).map((t) => t.id);
  });

  test("lists closed trades that need journaling, oldest first, with no amounts unless asked", async () => {
    const r = await tradesToJournal(getDb(), { limit: 10, includeAmounts: false });
    expect(r.remaining).toBe(2);
    expect(r.trades.map((t) => t.trade_id)).toEqual([a, b]);
    expect(r.trades[0]).toMatchObject({ pair: expect.any(String), direction: "long", entry: 60000, exit: 61000 });
    expect(r.trades[0]).not.toHaveProperty("net_pnl_usd");
    expect((await tradesToJournal(getDb(), { limit: 1, includeAmounts: true })).trades[0]).toHaveProperty("net_pnl_usd");
  });

  test("writes only the fields given, by label, logged; unknown labels and exchange fields are refused", async () => {
    const db = getDb();
    await db.insert(s.tradeJournal).values({ tradeId: a, rationale: "typed in the app", grade: "B" });
    const emotions = await db.select().from(s.vocabItems).where(eq(s.vocabItems.kind, "emotion"));
    const r = await updateTrade(db, "c1", a, {
      a_tier_criteria: ["hvbs", "Weekly EMAs"],
      trade_type: "htf swing",
      in_prep: true,
      prep_setup: "Long 98k reclaim",
      sizing_followed: true,
      emotion_before: emotions[0].label,
      max_r_reached: 2,
    }, true, T);
    expect(r.changed.sort()).toEqual(["a_tier_criteria", "emotion_before", "in_prep", "max_r_reached", "prep_setup", "reviewed", "sizing_followed", "trade_type"].sort());
    const j = (await db.query.tradeJournal.findFirst({ where: eq(s.tradeJournal.tradeId, a) }))!;
    expect(j).toMatchObject({
      aTierCriteria: ["hvb", "weekly_ema"],
      tradeStyle: "htf_swing",
      inPrep: true,
      prepSetup: "Long 98k reclaim",
      sizingOk: true,
      maxRReached: 2,
      reviewedAt: T,
      rationale: "typed in the app", // untouched
      grade: "B", // untouched
    });
    const [w] = await db.select().from(s.mcpWrites);
    expect(w).toMatchObject({ tool: "update_trade_journal", kind: "trade", target: a, clientId: "c1" });
    expect(w.before).toMatchObject({ tradeStyle: null, aTierCriteria: [] });
    // the same again changes nothing and logs nothing
    expect((await updateTrade(db, "c1", a, { trade_type: "HTF swing" }, false, T)).changed).toEqual([]);
    expect(await db.select().from(s.mcpWrites)).toHaveLength(1);
    await expect(updateTrade(db, "c1", a, { trade_type: "swingy" }, false)).rejects.toThrow(/Options: Scalp; MTF; HTF swing; Generational/);
    await expect(updateTrade(db, "c1", a, { avg_entry: 1 } as never, false)).rejects.toBeInstanceOf(ToolError);
    await expect(updateTrade(db, "c1", "nope", { grade: "A" }, false)).rejects.toThrow("Trade not found");
    const trade = (await db.query.trades.findFirst({ where: eq(s.trades.id, a) }))!;
    expect(trade.avgEntry).toBe(60000);
  });

  test("in the prep: each answer changes only when given", async () => {
    const db = getDb();
    await updateTrade(db, "c1", a, { prep_setup: "VWAP reclaim" }, false, T);
    let j = (await db.query.tradeJournal.findFirst({ where: eq(s.tradeJournal.tradeId, a) }))!;
    expect(j).toMatchObject({ inPrep: true, prepSetup: "VWAP reclaim" });
    // confirming "in the prep" keeps the line
    await updateTrade(db, "c1", a, { in_prep: true }, false, T);
    j = (await db.query.tradeJournal.findFirst({ where: eq(s.tradeJournal.tradeId, a) }))!;
    expect(j.prepSetup).toBe("VWAP reclaim");
    // "not in prep" clears the line; clearing a line alone keeps a No
    await updateTrade(db, "c1", a, { in_prep: false }, false, T);
    await updateTrade(db, "c1", a, { prep_setup: null }, false, T);
    j = (await db.query.tradeJournal.findFirst({ where: eq(s.tradeJournal.tradeId, a) }))!;
    expect(j).toMatchObject({ inPrep: false, prepSetup: null });
  });

  test("a reviewed trade with no criteria met (a valid answer) leaves the queue", async () => {
    const db = getDb();
    await updateTrade(db, "c1", a, { a_tier_criteria: [], trade_type: "Scalp", reacting_or_predicting: "Reacting", in_prep: false }, true, T);
    const r = await tradesToJournal(db, { limit: 10, includeAmounts: false });
    expect(r.trades.map((x) => x.trade_id)).toEqual([b]);
  });

  test("copying the previous prep onto a day that has content needs mode replace", async () => {
    const db = getDb();
    await updatePrep(db, "c1", { date: "2026-12-08", sections: { flow: ["yesterday"] } }, T);
    await updatePrep(db, "c1", { date: "2026-12-09", sections: { flow: ["today"] } }, T);
    await expect(updatePrep(db, "c1", { date: "2026-12-09", copy_previous: true }, T)).rejects.toThrow(/mode replace/);
    await updatePrep(db, "c1", { date: "2026-12-09", copy_previous: true, mode: "replace" }, T);
    expect((await readPrep(db, "2026-12-09")).sections.flow.bullets).toEqual(["yesterday"]);
  });

  test("undo restores the fields it wrote, but leaves one you changed since", async () => {
    const db = getDb();
    const mistakes = await db.select().from(s.vocabItems).where(eq(s.vocabItems.kind, "mistake"));
    await updateTrade(db, "c1", b, { grade: "C", mistakes: [mistakes[0].label], notes: "chased it" }, false, T);
    // you change the grade in the app afterwards
    await db.update(s.tradeJournal).set({ grade: "D" }).where(eq(s.tradeJournal.tradeId, b));
    const u = await undoWrite(db, "c1", undefined, T + 1);
    expect(u.restored.sort()).toEqual(["mistakes", "notes"]);
    expect(u.left_alone).toEqual(["grade"]);
    const j = (await db.query.tradeJournal.findFirst({ where: eq(s.tradeJournal.tradeId, b) }))!;
    expect(j).toMatchObject({ grade: "D", postNotes: null });
    expect(await db.select().from(s.tradeVocab).where(eq(s.tradeVocab.tradeId, b))).toHaveLength(0);
    await expect(undoWrite(db, "c1", u.undone_write_id)).rejects.toThrow("already undone");
    await expect(undoWrite(db, "c1", undefined)).rejects.toThrow("Nothing to undo");
  });

  test("an Edit page left open doesn't put back what the connector wrote", async () => {
    const db = getDb();
    const { loadTradeForEdit, saveTradeBasic } = await import("@/server/trades/journal");
    const { initialDraft, protectionBase, toPayload } = await import("@/components/trade-form/types");
    const page = (await loadTradeForEdit(db, accountId, a))!;
    const draft = initialDraft(page);
    const base = protectionBase(draft);
    // meanwhile, by voice
    const mistakes = await db.select().from(s.vocabItems).where(eq(s.vocabItems.kind, "mistake"));
    await updateTrade(db, "c1", a, { grade: "A", notes: "dictated", mistakes: [mistakes[0].label] }, false, T);
    // the page saves a change to its session only
    const res = await saveTradeBasic(db, accountId, a, toPayload({ ...draft, session: "London" }).input, base);
    expect(res.ok).toBe(true);
    const j = (await db.query.tradeJournal.findFirst({ where: eq(s.tradeJournal.tradeId, a) }))!;
    expect(j).toMatchObject({ session: "London", grade: "A", postNotes: "dictated" });
    expect((await db.select().from(s.tradeVocab).where(eq(s.tradeVocab.tradeId, a))).map((r) => r.itemId)).toEqual([mistakes[0].id]);
  });

  test("get_trade shows the day's prep with its A Tier Setups and the options", async () => {
    const db = getDb();
    const tr = (await db.query.trades.findFirst({ where: eq(s.trades.id, a) }))!;
    const tz = (await readPrep(db, undefined)).timezone;
    const { localDateKey } = await import("@/lib/periods");
    const day = localDateKey(tr.entryTime!, tz);
    await updatePrep(db, "c1", { date: day, sections: { a_tier_setups: ["Long 98k reclaim", "Short 104k sweep"] } }, T);
    const r = await readTrade(db, a, false);
    expect(r.prep).toMatchObject({ date: day, exists: true, a_tier_setups: ["Long 98k reclaim", "Short 104k sweep"] });
    expect(r.options.trade_type).toContain("Generational");
    expect(r.journal.reviewed).toBe(false);
    expect(r).not.toHaveProperty("net_pnl_usd");
  });

  test("prep: append by default, replace on request, status follows, undoable", async () => {
    const db = getDb();
    const date = "2026-12-09";
    await updatePrep(db, "c1", { date, sections: { flow: ["spot bid"] } }, T);
    await updatePrep(db, "c1", { date, sections: { flow: ["perps flat"], htf_vwap: ["holding 95k"] } }, T + 1);
    let p = await readPrep(db, date);
    expect(p.sections.flow.bullets).toEqual(["spot bid", "perps flat"]);
    expect(p.status).toBe("In progress");
    await updatePrep(db, "c1", { date, mode: "replace", sections: { flow: ["only this"] }, status: "Done", alerts_and_journal_done: true }, T + 2);
    p = await readPrep(db, date);
    expect(p).toMatchObject({ status: "Done", alerts_and_journal_done: true });
    expect(p.sections.flow.bullets).toEqual(["only this"]);
    await undoWrite(db, "c1", undefined, T + 3);
    p = await readPrep(db, date);
    expect(p.status).toBe("In progress");
    expect(p.sections.flow.bullets).toEqual(["spot bid", "perps flat"]);
    await expect(updatePrep(db, "c1", { date, sections: { nonsense: ["x"] } })).rejects.toThrow(/Unknown section/);
  });
});

describe("the MCP protocol", () => {
  test("initialize, tools/list, a tool error that's safe to show, notifications", async () => {
    const db = getDb();
    const init = (await handleRpc(db, "c1", { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } })) as {
      result: { protocolVersion: string; capabilities: object };
    };
    expect(init.result.protocolVersion).toBe("2025-06-18");
    const list = (await handleRpc(db, "c1", { jsonrpc: "2.0", id: 2, method: "tools/list" })) as { result: { tools: { name: string }[] } };
    expect(list.result.tools.map((t) => t.name)).toEqual(TOOLS.map((t) => t.name));
    const bad = (await handleRpc(db, "c1", {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "get_trade", arguments: { trade_id: "nope" } },
    })) as { result: { isError: boolean; content: { text: string }[] } };
    expect(bad.result).toMatchObject({ isError: true, content: [{ text: "Trade not found" }] });
    expect(await handleRpc(db, "c1", { jsonrpc: "2.0", method: "notifications/initialized" })).toBeNull();
    expect(await handleRpc(db, "c1", { jsonrpc: "2.0", id: 4, method: "resources/list" })).toMatchObject({ error: { code: -32601 } });
  });
});

describe("nudges", () => {
  let a: string;
  let b: string;

  beforeEach(async () => {
    resetTids();
    const db = getDb();
    for (const t of [s.tradeNudges, s.mcpWrites, s.tradeVocab, s.tradeJournal, s.tradeFills, s.trades, s.fills, s.wallets]) await db.delete(t);
    await db.delete(s.settings).where(eq(s.settings.key, NUDGE_SINCE_KEY));
    const accountId = (await db.select().from(s.accounts))[0].id;
    const [{ id: walletId }] = await db.insert(s.wallets).values({ accountId, address: DEMO_WALLET }).returning({ id: s.wallets.id });
    await insertFills(db, walletId, [
      ...sim("BTC").buy("0.5", 60000, 0).sell("0.5", 61000, 30).fills,
      ...sim("ETH").buy("2", 3000, 60).sell("2", 2950, 90).fills,
    ]);
    await rebuildTrades(db, { walletId, accountId });
    [a, b] = (await db.select().from(s.trades).orderBy(s.trades.entryTime)).map((t) => t.id);
  });

  /** the cut-off between the two trades' closes: a is older, b is new */
  async function cutBetween() {
    const db = getDb();
    const [ta, tb] = await db.select().from(s.trades).orderBy(s.trades.entryTime);
    const at = Math.floor((ta.exitTime! + tb.exitTime!) / 2);
    expect(at).toBeGreaterThan(ta.exitTime!);
    await db.insert(s.settings).values({ key: NUDGE_SINCE_KEY, value: at });
    return at;
  }

  test("the first check sets the cut-off to now and never includes older trades", async () => {
    const db = getDb();
    const now = Date.now();
    const r = await tradesToNudge(db, { limit: 5 }, now);
    expect(r.trades).toEqual([]);
    expect(r.nudges_since).toBe(new Date(now).toISOString());
    await tradesToNudge(db, { limit: 5 }, now + 60_000);
    expect(await nudgeSince(db)).toBe(now); // never moves
    expect((await tradesToJournal(db, { limit: 10, includeAmounts: false })).remaining).toBe(2); // older ones still listed there
  });

  test("lists new trades only, with no amounts, prices or account names; a nudged trade isn't listed again", async () => {
    const db = getDb();
    await cutBetween();
    const peek = await tradesToNudge(db, { limit: 5, markNotified: false });
    expect(peek.trades.map((t) => t.trade_id)).toEqual([b]);
    expect(await db.select().from(s.tradeNudges)).toHaveLength(0); // just looking marks nothing
    const r = await tradesToNudge(db, { limit: 5 });
    expect(r.trades.map((t) => t.trade_id)).toEqual([b]);
    expect(r.trades[0]).toMatchObject({ direction: "long", result: "loss", missing: expect.arrayContaining(["trade type"]) });
    const text = JSON.stringify(r);
    for (const leak of ["net_pnl", "entry", "exit", "balance", "account", "3000", "2950", "Main"]) expect(text).not.toContain(leak);
    expect((await db.query.tradeNudges.findFirst({ where: eq(s.tradeNudges.tradeId, b) }))?.state).toBe("notified"); // the list is the claim
    expect((await recordNudge(db, b, "notified")).nudge).toBe("notified");
    const after = await tradesToNudge(db, { limit: 5 });
    expect(after).toMatchObject({ trades: [], waiting_notified: 1, skipped: 0 });
    await recordNudge(db, b, "skipped");
    expect(await tradesToNudge(db, { limit: 5 })).toMatchObject({ trades: [], waiting_notified: 0, skipped: 1 });
    const row = (await db.query.tradeNudges.findFirst({ where: eq(s.tradeNudges.tradeId, b) }))!;
    expect(row.notifiedAt).not.toBeNull(); // kept from the first notice
  });

  test("record_nudge refuses older trades, unknown states and before the first check; touches no journal field", async () => {
    const db = getDb();
    await expect(recordNudge(db, b, "notified")).rejects.toThrow(/list_trades_to_nudge/);
    await cutBetween();
    await expect(recordNudge(db, a, "notified")).rejects.toBeInstanceOf(ToolError);
    await expect(recordNudge(db, b, "done")).rejects.toBeInstanceOf(ToolError);
    await db.insert(s.tradeJournal).values({ tradeId: b, rationale: "typed in the app", grade: "B" });
    const before = await db.query.tradeJournal.findFirst({ where: eq(s.tradeJournal.tradeId, b) });
    await recordNudge(db, b, "answered");
    expect(await db.query.tradeJournal.findFirst({ where: eq(s.tradeJournal.tradeId, b) })).toEqual(before);
    // forward only: an answer is never moved back
    expect((await recordNudge(db, b, "notified")).nudge).toBe("answered");
    expect((await recordNudge(db, b, "skipped")).nudge).toBe("answered");
    expect(await db.select().from(s.mcpWrites)).toHaveLength(0);
    expect(await db.query.tradeJournal.findFirst({ where: eq(s.tradeJournal.tradeId, a) })).toBeUndefined();
  });

  test("questions come in order with their allowed answers, and shrink as they're answered", async () => {
    const db = getDb();
    await cutBetween();
    const q = await nudgeQuestions(db, b);
    expect(q.questions.map((x) => x.key)).toEqual(["trade_type", "reacting_or_predicting", "in_prep", "a_tier_criteria", "rationale"]);
    expect(q.questions[0].options).toContain("Scalp");
    expect(q.questions[4].ask_if).toBe("trade_type is Generational");
    expect(JSON.stringify(q)).not.toMatch(/net_pnl|2950|3000/);
    await updateTrade(db, "c1", b, { trade_type: "Scalp", reacting_or_predicting: "Reacting", in_prep: false, a_tier_criteria: [] }, true);
    expect((await nudgeQuestions(db, b)).questions).toEqual([]);
    expect((await tradesToNudge(db, { limit: 5 })).trades).toEqual([]); // journaled: nothing to nudge
  });

  test("the tools are listed and callable through the server", async () => {
    const db = getDb();
    await cutBetween();
    const call = async (name: string, args: Record<string, unknown>) =>
      (await handleRpc(db, "c1", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })) as {
        result: { content: { text: string }[]; isError?: boolean };
      };
    const list = await call("list_trades_to_nudge", {});
    expect(JSON.parse(list.result.content[0].text).trades).toHaveLength(1);
    expect((await call("get_nudge_questions", { trade_id: b })).result.isError).toBeUndefined();
    expect((await call("record_nudge", { trade_id: b, state: "notified" })).result.isError).toBeUndefined();
    expect((await call("record_nudge", { trade_id: a, state: "notified" })).result).toMatchObject({ isError: true });
  });
});
