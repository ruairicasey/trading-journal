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
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { LocalStorage } from "@/server/storage/local";
import { addTradeScreenshot, listTradeScreenshots, previewScreenshot, removeTradeScreenshot, resolveSource, undoScreenshotWrite } from "@/server/mcp/screenshots";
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
      a_tier_criteria: ["1H+ HVB at the level", "Weekly EMAs"],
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
      aTierCriteria: ["hvb_1h", "weekly_ema"],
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
    expect(q.questions.map((x) => x.key)).toEqual(["trade_type", "reacting_or_predicting", "entry_trigger", "trade_style", "fib_level", "in_prep", "a_tier_criteria", "rationale"]);
    expect(q.questions[0].options).toContain("Scalp");
    expect(q.questions[7].ask_if).toBe("trade_type is Generational");
    expect(JSON.stringify(q)).not.toMatch(/net_pnl|2950|3000/);
    await updateTrade(db, "c1", b, { trade_type: "Scalp", reacting_or_predicting: "Reacting", entry_trigger: "1H SFP", trade_style: "Momentum", fib_level: "Short 0.236", in_prep: false, a_tier_criteria: [] }, true);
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

describe("screenshots through the connector", () => {
  const ORIGIN = "https://journal.example";
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tj-mcp-shots-"));
  const storage = new LocalStorage(root);
  // a tiny PNG: signature + IHDR saying 640 × 360
  const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 2, 0x80, 0, 0, 1, 0x68, 8, 2, 0, 0, 0]);
  const fetched: string[] = [];
  const ctx = { storage, origin: ORIGIN, fetchSnapshot: async (id: string) => (fetched.push(id), PNG) };
  const TV = "https://www.tradingview.com/x/AbCd1234/";
  let a: string;

  beforeEach(async () => {
    resetTids();
    fetched.length = 0;
    const db = getDb();
    for (const t of [s.screenshots, s.tradeNudges, s.mcpWrites, s.tradeVocab, s.tradeJournal, s.tradeFills, s.trades, s.fills, s.wallets]) await db.delete(t);
    const accountId = (await db.select().from(s.accounts))[0].id;
    const [{ id: walletId }] = await db.insert(s.wallets).values({ accountId, address: DEMO_WALLET }).returning({ id: s.wallets.id });
    await insertFills(db, walletId, sim("BTC").buy("0.5", 60000, 0).sell("0.5", 61000, 30).fills);
    await rebuildTrades(db, { walletId, accountId });
    a = (await db.select().from(s.trades))[0].id;
  });

  test("only TradingView snapshots and this journal's own screenshot links are accepted", () => {
    expect(resolveSource(TV, ORIGIN)).toEqual({ kind: "tradingview", id: "AbCd1234" });
    expect(resolveSource("https://s3.tradingview.com/snapshots/a/AbCd1234.png", ORIGIN)).toEqual({ kind: "tradingview", id: "AbCd1234" });
    expect(resolveSource(`${ORIGIN}/api/files/screenshots/t1/x.png`, ORIGIN)).toEqual({ kind: "journal", key: "screenshots/t1/x.png" });
    for (const bad of [
      "http://www.tradingview.com/x/AbCd1234/", // not https
      "https://evil.example/x.png",
      "https://s3.tradingview.com/other/a/AbCd1234.png",
      "https://other.example/api/files/screenshots/t1/x.png", // someone else's journal
      `${ORIGIN}/api/files/../etc/passwd.png`,
      `${ORIGIN}/api/files/screenshots/t1/x.svg`,
      `${ORIGIN}/api/files/exports/x.png`,
      "file:///etc/passwd",
      "",
    ])
      expect(() => resolveSource(bad, ORIGIN), bad).toThrow(ToolError);
  });

  test("preview returns the image and stores nothing", async () => {
    const p = await previewScreenshot(getDb(), TV, ctx);
    expect(p.image).toEqual({ data: Buffer.from(PNG).toString("base64"), mimeType: "image/png" });
    expect(p.info).toMatchObject({ source: TV, width: 640, height: 360 });
    expect(await getDb().select().from(s.screenshots)).toHaveLength(0);
    expect(await getDb().select().from(s.mcpWrites)).toHaveLength(0);
  });

  test("attach stores it like an upload, shows in get_trade and the list, and undo takes it off with its file", async () => {
    const db = getDb();
    const r = await addTradeScreenshot(db, "c1", a, TV, undefined, ctx, T);
    expect(fetched).toEqual(["AbCd1234"]);
    expect(r).toMatchObject({ trade_id: a, caption: "TradingView", url: expect.stringMatching(new RegExp(`^${ORIGIN}/api/files/screenshots/${a}/`)) });
    const key = r.url.slice(`${ORIGIN}/api/files/`.length);
    expect((await storage.get(key))?.body).toEqual(PNG);
    const [row] = await db.select().from(s.screenshots);
    expect(row).toMatchObject({ tradeId: a, width: 640, height: 360, sourceUrl: TV });
    const [w] = await db.select().from(s.mcpWrites);
    expect(w).toMatchObject({ kind: "screenshot", tool: "add_trade_screenshot", target: r.screenshot_id, clientId: "c1" });

    const list = await listTradeScreenshots(db, a, true, ctx);
    expect(list.info.screenshots.map((x) => x.screenshot_id)).toEqual([r.screenshot_id]);
    expect(list.images).toHaveLength(1);
    const call = (await handleRpc(db, "c1", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "get_trade", arguments: { trade_id: a } } }, { origin: ORIGIN, storage })) as {
      result: { content: { text: string }[] };
    };
    expect(JSON.parse(call.result.content[0].text).screenshots).toEqual([expect.objectContaining({ screenshot_id: r.screenshot_id, url: r.url })]);

    const u = await undoWrite(db, "c1", undefined, T + 1, (x) => undoScreenshotWrite(db, x, storage));
    expect(u.restored).toEqual(["screenshot"]);
    expect(await db.select().from(s.screenshots)).toHaveLength(0);
    expect(await storage.get(key)).toBeNull();
  });

  test("remove keeps the file so undo can put it back exactly", async () => {
    const db = getDb();
    const r = await addTradeScreenshot(db, "c1", a, TV, "4h reclaim", ctx, T);
    const key = r.url.slice(`${ORIGIN}/api/files/`.length);
    const before = (await db.select().from(s.screenshots))[0];
    await removeTradeScreenshot(db, "c1", r.screenshot_id, ctx, T + 1);
    expect(await db.select().from(s.screenshots)).toHaveLength(0);
    expect(await storage.get(key)).not.toBeNull();
    await undoWrite(db, "c1", undefined, T + 2, (x) => undoScreenshotWrite(db, x, storage));
    expect((await db.select().from(s.screenshots))[0]).toEqual(before);
  });

  test("a journal link copies that image onto another trade; bad images and unknown trades are refused", async () => {
    const db = getDb();
    const r = await addTradeScreenshot(db, "c1", a, TV, undefined, ctx, T);
    const copy = await addTradeScreenshot(db, "c1", a, r.url, "copy", ctx, T + 1);
    expect(copy.url).not.toBe(r.url);
    await expect(addTradeScreenshot(db, "c1", "nope", TV, undefined, ctx)).rejects.toThrow("Trade not found");
    const html = { ...ctx, fetchSnapshot: async () => new TextEncoder().encode("<html>not an image</html>") };
    await expect(addTradeScreenshot(db, "c1", a, TV, undefined, html)).rejects.toThrow(/PNG, JPEG/);
    await expect(removeTradeScreenshot(db, "c1", "nope", ctx)).rejects.toThrow("Screenshot not found");
  });

  test("journal links work only for screenshots on live trades; a removed one can't be copied back", async () => {
    const db = getDb();
    const r = await addTradeScreenshot(db, "c1", a, TV, undefined, ctx, T);
    await removeTradeScreenshot(db, "c1", r.screenshot_id, ctx, T + 1);
    await expect(previewScreenshot(db, r.url, ctx)).rejects.toThrow("doesn't exist");
    await expect(addTradeScreenshot(db, "c1", a, r.url, undefined, ctx)).rejects.toThrow("doesn't exist");
    const r2 = await addTradeScreenshot(db, "c1", a, TV, undefined, ctx, T + 2);
    await db.update(s.trades).set({ deletedAt: T }).where(eq(s.trades.id, a));
    await expect(previewScreenshot(db, r2.url, ctx)).rejects.toThrow("doesn't exist");
    await db.update(s.trades).set({ deletedAt: null }).where(eq(s.trades.id, a));
    expect(() => resolveSource(`${ORIGIN}/api/files/screenshots/%E0/x.png`, ORIGIN)).toThrow(ToolError);
  });

  test("an image too big for one reply is attached but not sent back; undo of a removed trade's shot is done with", async () => {
    const db = getDb();
    const big = new Uint8Array(3_000_000);
    big.set(PNG);
    const bigCtx = { ...ctx, fetchSnapshot: async () => big };
    const p = await previewScreenshot(db, TV, bigCtx);
    expect(p.image).toBeNull();
    expect(p.info).toHaveProperty("not_shown");
    const r = await addTradeScreenshot(db, "c1", a, TV, undefined, bigCtx, T);
    const list = await listTradeScreenshots(db, a, true, ctx);
    expect(list.images).toHaveLength(0);
    expect(list.info.not_shown?.ids).toEqual([r.screenshot_id]);
    // removed, then its trade deleted: undo can't put it back, marks it done, and older undos are reachable
    await removeTradeScreenshot(db, "c1", r.screenshot_id, ctx, T + 1);
    await db.update(s.trades).set({ deletedAt: T }).where(eq(s.trades.id, a));
    const u = await undoWrite(db, "c1", undefined, T + 2, (x) => undoScreenshotWrite(db, x, storage));
    expect(u).toMatchObject({ restored: [], left_alone: ["screenshot"] });
    const next = await undoWrite(db, "c1", undefined, T + 3, (x) => undoScreenshotWrite(db, x, storage));
    expect(next.tool).toBe("add_trade_screenshot");
    await db.update(s.trades).set({ deletedAt: null }).where(eq(s.trades.id, a));
  });

  test("undo of an attach leaves it if you changed its caption since", async () => {
    const db = getDb();
    const r = await addTradeScreenshot(db, "c1", a, TV, undefined, ctx, T);
    await db.update(s.screenshots).set({ caption: "typed in the app" }).where(eq(s.screenshots.id, r.screenshot_id));
    const u = await undoWrite(db, "c1", undefined, T + 1, (x) => undoScreenshotWrite(db, x, storage));
    expect(u.left_alone).toEqual(["screenshot"]);
    expect(await db.select().from(s.screenshots)).toHaveLength(1);
  });

  test("a remove past the 90-day log has its kept file deleted", async () => {
    const db = getDb();
    const r = await addTradeScreenshot(db, "c1", a, TV, undefined, ctx, T);
    const key = r.url.slice(`${ORIGIN}/api/files/`.length);
    await removeTradeScreenshot(db, "c1", r.screenshot_id, ctx, T);
    await addTradeScreenshot(db, "c1", a, TV, undefined, ctx, T + 91 * 86_400_000);
    expect(await storage.get(key)).toBeNull();
    expect((await db.select().from(s.mcpWrites)).map((w) => w.tool)).toEqual(["add_trade_screenshot"]);
  });

  test("preview and list return MCP image content", async () => {
    const db = getDb();
    const res = (await handleRpc(
      db,
      "c1",
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "preview_screenshot", arguments: { image_url: TV } } },
      { origin: ORIGIN, storage, fetchSnapshot: ctx.fetchSnapshot },
    )) as { result: { content: { type: string; mimeType?: string }[] } };
    expect(res.result.content.map((c) => c.type)).toEqual(["text", "image"]);
    expect(res.result.content[1].mimeType).toBe("image/png");
  });
});
