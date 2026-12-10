import { beforeAll, beforeEach, describe, expect, test } from "vitest";
import { eq } from "drizzle-orm";
import { useTempDb } from "./helpers/db";
import { getDb } from "@/server/db/client";
import { runMigrations, seedDefaults } from "@/server/db/bootstrap";
import * as s from "@/server/db/schema";
import { insertFills, rebuildTrades } from "@/server/reconstruct/persist";
import { getPrep, linkSetupTrade, listPrep, savePrep, tradesOnDay } from "@/server/prep/prep";
import { loadTradeForEdit, saveTradeBasic } from "@/server/trades/journal";
import { prepForPost, readPrep, readTrade, undoWrite, updatePrep, updateTrade } from "@/server/mcp/journal";
import { copyFrom, emptyPrep, setupLabel, setupOptions, type PrepDraft, type SetupRow } from "@/lib/prep";
import { localDateKey, dayBoundsLocal } from "@/lib/periods";
import { initialDraft, protectionBase, toPayload } from "@/components/trade-form/types";
import { DEMO_WALLET, resetTids, sim } from "./fixtures/fills";

const TZ = "Australia/Melbourne";
const DAY = "2026-12-10";
const row = (id: string, p: Partial<SetupRow> = {}): SetupRow => ({ id: `setup-row-${id}`, level: "", direction: null, notes: "", ...p });
const A = row("a", { level: "98k reclaim", direction: "long", notes: "weekly vwap\nhvb" });
const B = row("b", { level: "104k", direction: "short" });
const prep = (p: Partial<PrepDraft> = {}): PrepDraft => ({ ...emptyPrep(), status: "in_progress", ...p });
const saved = async (date = DAY) => (await getPrep(getDb(), date))!;

beforeAll(async () => {
  useTempDb();
  await runMigrations(getDb());
  await seedDefaults(getDb());
  await getDb().insert(s.settings).values({ key: "timezone", value: TZ }).onConflictDoUpdate({ target: s.settings.key, set: { value: TZ } });
});
beforeEach(async () => {
  for (const t of [s.mcpWrites, s.prepSetupTrades, s.prepSetups, s.prepEntries]) await getDb().delete(t);
});

test("labels and options: rows first, then the older text lines as typed", () => {
  expect(setupLabel(A)).toBe("98k reclaim, long");
  expect(setupLabel(row("x", { notes: "- wait for flow\nsecond" }))).toBe("wait for flow");
  expect(setupLabel(row("x", { direction: "short" }))).toBe("Short");
  expect(setupOptions([A, row("blank")], "- Long 92k")).toEqual([
    { id: A.id, label: "98k reclaim, long" },
    { id: null, label: "Long 92k" },
  ]);
});

describe("saving rows", () => {
  test("beside the older text, which is never touched; order, edits and removals", async () => {
    const db = getDb();
    const text = "Long 92k\n  - indented note, kept as typed  \n\nShort 99k";
    await savePrep(db, DAY, prep({ aTierSetups: text }), undefined, 1);
    const base = await saved();
    await savePrep(db, DAY, prep({ aTierSetups: text, setups: [A, B, row("blank")] }), prep({ aTierSetups: text }), 2);
    expect(base.setups).toEqual([]);
    expect((await saved()).setups).toEqual([A, B]); // an empty row isn't stored
    expect((await saved()).aTierSetups).toBe(text);
    // reorder, reword one, and remove
    const A2 = { ...A, level: "97.5k reclaim" };
    await savePrep(db, DAY, prep({ aTierSetups: text, setups: [B, A2] }), prep({ aTierSetups: text, setups: [A, B] }), 3);
    expect((await saved()).setups).toEqual([B, A2]);
    await savePrep(db, DAY, prep({ aTierSetups: text, setups: [A2] }), prep({ aTierSetups: text, setups: [B, A2] }), 4);
    expect((await saved()).setups).toEqual([A2]);
    expect((await saved()).aTierSetups).toBe(text);
    // removed, not deleted
    expect((await db.select().from(s.prepSetups).where(eq(s.prepSetups.id, B.id)))[0].deletedAt).toBe(4);
    expect((await listPrep(db))[0].setupCount).toBe(4); // 1 row + 3 older lines
  });

  test("two devices: each writes only its own change, and nothing is removed without a base", async () => {
    const db = getDb();
    await savePrep(db, DAY, prep({ setups: [A] }), undefined, 1);
    // the phone adds B while the desktop, still on [A], changes A's notes
    await savePrep(db, DAY, prep({ setups: [A, B] }), prep({ setups: [A] }), 2);
    await savePrep(db, DAY, prep({ setups: [{ ...A, notes: "desktop" }] }), prep({ setups: [A] }), 3);
    expect((await saved()).setups).toEqual([{ ...A, notes: "desktop" }, B]);
    // the phone rewords A's level: the desktop's notes stay
    await savePrep(db, DAY, prep({ setups: [{ ...A, level: "98.2k" }, B] }), prep({ setups: [A, B] }), 4);
    expect((await saved()).setups[0]).toMatchObject({ level: "98.2k", notes: "desktop" });
    // an older page that doesn't know about rows, or a save with no base
    const { setups: _rows, ...older } = prep({ flow: "x" });
    void _rows;
    await savePrep(db, DAY, older, undefined, 5);
    await savePrep(db, DAY, prep({ setups: [] }), undefined, 6);
    expect((await saved()).setups).toHaveLength(2);
  });

  test("editing a row removed elsewhere brings it back; a row can't be saved onto another day; bad rows are refused", async () => {
    const db = getDb();
    await savePrep(db, DAY, prep({ setups: [A] }), undefined, 1);
    await savePrep(db, DAY, prep({ setups: [] }), prep({ setups: [A] }), 2);
    await savePrep(db, DAY, prep({ setups: [{ ...A, notes: "still here" }] }), prep({ setups: [A] }), 3);
    expect((await saved()).setups[0].notes).toBe("still here");
    expect(await savePrep(db, "2026-12-11", prep({ flow: "y", setups: [A] }))).toMatchObject({ ok: false });
    expect(await getPrep(db, "2026-12-11")).toBeNull(); // all or nothing
    expect(await savePrep(db, DAY, prep({ setups: [B, B] }))).toMatchObject({ ok: false });
    expect(await savePrep(db, DAY, prep({ setups: [{ ...B, id: "no spaces here" }] }))).toMatchObject({ ok: false });
  });

  test("copying a day makes new rows, so each day keeps its own", () => {
    let n = 0;
    const c = copyFrom(prep({ setups: [A, row("blank")] }), () => `new-row-${++n}`);
    expect(c.setups).toEqual([{ ...A, id: "new-row-1" }]);
  });

  test("copying keeps the day's own setups written as text; an empty day takes the earlier day's", () => {
    const prev = prep({ aTierSetups: "Earlier", flow: "f" });
    expect(copyFrom(prev, () => "x", "Mine, typed")).toMatchObject({ aTierSetups: "Mine, typed", flow: "f" });
    expect(copyFrom(prev, () => "x", "  ").aTierSetups).toBe("Earlier");
  });

  test("an untouched day stays without an entry, and an unconfirmed row can still be removed", async () => {
    const db = getDb();
    const blank = prep({ status: "not_started" });
    expect(await savePrep(db, DAY, { ...blank, setups: [row("blank")] }, blank)).toMatchObject({ ok: true });
    expect(await getPrep(db, DAY)).toBeNull();
    // the save adding A went through but its answer was lost: the page's base still has no A
    await savePrep(db, DAY, prep({ setups: [A, B] }), prep());
    await savePrep(db, DAY, { ...prep({ setups: [B] }), removedSetups: [A.id] }, prep());
    expect((await saved()).setups).toEqual([B]);
    // never reaches another day's rows
    await savePrep(db, "2026-12-11", { ...prep({ flow: "x" }), removedSetups: [B.id] }, prep());
    expect((await saved()).setups).toEqual([B]);
  });

  test("done_at follows the status, and isn't moved by a later edit", async () => {
    const db = getDb();
    const at = async () => (await db.select().from(s.prepEntries))[0].doneAt;
    await savePrep(db, DAY, prep(), undefined, 1);
    expect(await at()).toBeNull();
    await savePrep(db, DAY, prep({ status: "done" }), prep(), 2);
    await savePrep(db, DAY, prep({ status: "done", flow: "typo" }), prep({ status: "done" }), 3);
    expect(await at()).toBe(2);
    await savePrep(db, DAY, prep({ status: "in_progress" }), prep({ status: "done" }), 4);
    expect(await at()).toBeNull();
  });
});

describe("trades and the post tool", () => {
  let accountId: string;
  let openId: string;
  let closedId: string;
  let day: string;

  beforeEach(async () => {
    resetTids();
    const db = getDb();
    for (const t of [s.tradeVocab, s.stopMoves, s.tradeJournal, s.tradeFills, s.trades, s.fills, s.wallets]) await db.delete(t);
    accountId = (await db.select().from(s.accounts))[0].id;
    await db.update(s.accounts).set({ name: "Secret Prop Account" }).where(eq(s.accounts.id, accountId));
    const [{ id: walletId }] = await db.insert(s.wallets).values({ accountId, address: DEMO_WALLET }).returning({ id: s.wallets.id });
    await insertFills(db, walletId, [
      ...sim("BTC").buy("0.5", 98000, 0).fills,
      ...sim("ETH").buy("2", 3000, 60).sell("2", 2950, 90).fills,
    ]);
    await rebuildTrades(db, { walletId, accountId });
    const all = await db.select().from(s.trades);
    openId = all.find((t) => t.status === "open")!.id;
    closedId = all.find((t) => t.status === "closed")!.id;
    day = localDateKey(all.find((t) => t.id === openId)!.entryTime!, TZ);
  });

  test("picking a row on the trade survives rewording it; a page left open keeps the pick", async () => {
    const db = getDb();
    await savePrep(db, day, prep({ setups: [A], aTierSetups: "Old line" }));
    const page = (await loadTradeForEdit(db, accountId, openId))!;
    expect(page.prep!.setups).toEqual([{ id: A.id, label: "98k reclaim, long" }, { id: null, label: "Old line" }]);
    const draft = initialDraft(page);
    const base = protectionBase(draft);
    const pick = { ...draft, system: { ...draft.system, inPrep: true, prepSetup: "98k reclaim, long", prepSetupId: A.id } };
    expect((await saveTradeBasic(db, accountId, openId, toPayload(pick).input, base)).ok).toBe(true);
    await savePrep(db, day, prep({ setups: [{ ...A, level: "97.5k" }], aTierSetups: "Old line" }), prep({ setups: [A], aTierSetups: "Old line" }));
    const b = dayBoundsLocal(day, TZ)!;
    expect((await tradesOnDay(db, accountId, b.start, b.end)).find((x) => x.id === openId)!.prepSetup).toBe("97.5k, long");
    expect((await readTrade(db, openId, false)).journal.prep_setup).toBe("97.5k, long");
    // the page opened before the pick saves something else
    await saveTradeBasic(db, accountId, openId, toPayload({ ...draft, session: "London" }).input, base);
    const j = (await db.query.tradeJournal.findFirst({ where: eq(s.tradeJournal.tradeId, openId) }))!;
    expect(j).toMatchObject({ inPrep: true, prepSetupId: A.id, session: "London" });
    // "not in prep" clears both
    const now = (await loadTradeForEdit(db, accountId, openId))!;
    const d2 = initialDraft(now);
    await saveTradeBasic(db, accountId, openId, toPayload({ ...d2, system: { ...d2.system, inPrep: false } }).input, protectionBase(d2));
    expect((await db.query.tradeJournal.findFirst({ where: eq(s.tradeJournal.tradeId, openId) }))!).toMatchObject({ prepSetup: null, prepSetupId: null });
  });

  test("links only open trades to a live setup, and only writes the link", async () => {
    const db = getDb();
    await savePrep(db, DAY, prep({ setups: [A] }));
    const before = await db.select().from(s.tradeJournal);
    expect(await linkSetupTrade(db, A.id, closedId, true)).toMatchObject({ ok: false });
    expect(await linkSetupTrade(db, "setup-nope", openId, true)).toMatchObject({ ok: false });
    expect(await linkSetupTrade(db, A.id, openId, true)).toEqual({ ok: true });
    expect(await linkSetupTrade(db, A.id, openId, true)).toEqual({ ok: true }); // twice is fine
    expect(await db.select().from(s.prepSetupTrades)).toHaveLength(1);
    expect(await db.select().from(s.tradeJournal)).toEqual(before);
    await linkSetupTrade(db, A.id, openId, false);
    expect(await db.select().from(s.prepSetupTrades)).toHaveLength(0);
  });

  test("get_prep_for_post: rows in order, a held trade shows as active, and nothing private rides along", async () => {
    const db = getDb();
    expect(await prepForPost(db, DAY)).toMatchObject({ exists: false, status: "Draft", a_tier_setups: [] });
    await savePrep(db, DAY, prep({ flow: "spot bid", setups: [B, A], status: "done", aTierSetups: "Old line" }), undefined, 1000);
    await linkSetupTrade(db, A.id, openId, true); // opened on another day
    await db.insert(s.tradeJournal).values({ tradeId: openId, stopLoss: 96000, takeProfit: 104000, riskMultiplier: 0.5, addRestAt: "96.5k", rationale: "private reasons" })
      .onConflictDoUpdate({ target: s.tradeJournal.tradeId, set: { stopLoss: 96000, takeProfit: 104000, riskMultiplier: 0.5, addRestAt: "96.5k", rationale: "private reasons" } });
    const r = await prepForPost(db, DAY);
    expect(r).toMatchObject({ status: "Done", marked_done_at: new Date(1000).toISOString(), unstructured_a_tier_lines: ["Old line"] });
    expect(r.a_tier_setups.map((x) => [x.level, x.direction, x.active])).toEqual([["104k", "short", false], ["98k reclaim", "long", true]]);
    const trade = (await db.query.trades.findFirst({ where: eq(s.trades.id, openId) }))!;
    expect(r.a_tier_setups[1].open_trades).toEqual([
      { pair: trade.displayPair, direction: "long", entry: 98000, target: 104000, stop: 96000, relative_size: "half size", add_rest_at: "96.5k" },
    ]);
    const out = JSON.stringify(r);
    for (const secret of ["Secret Prop Account", accountId, openId, DEMO_WALLET, "private reasons", A.id]) expect(out).not.toContain(secret);
    // exactly these fields and no others, so a new one has to be added here on purpose
    expect(Object.keys(r).sort()).toEqual(
      ["a_tier_setups", "date", "exists", "marked_done_at", "sections", "status", "unstructured_a_tier_lines", "unstructured_note"].sort(),
    );
    expect(Object.keys(r.a_tier_setups[1]).sort()).toEqual(["active", "direction", "level", "notes", "open_trades"]);
    expect(Object.keys(r.a_tier_setups[1].open_trades[0]).sort()).toEqual(
      ["add_rest_at", "direction", "entry", "pair", "relative_size", "stop", "target"],
    );
    // closed since: no longer active
    await db.update(s.trades).set({ status: "closed" }).where(eq(s.trades.id, openId));
    expect((await prepForPost(db, DAY)).a_tier_setups[1]).toMatchObject({ active: false, open_trades: [] });
  });

  test("by voice: add, edit and remove rows, pick one for a trade, undo each", async () => {
    const db = getDb();
    const r = await updatePrep(db, "c1", { date: day, a_tier_setups: [{ level: "98k", direction: "long", notes: ["weekly vwap"] }, { level: "104k", direction: "short" }] }, 1);
    const [one, two] = r.a_tier_setups!;
    expect((await readPrep(db, day)).a_tier_setups).toEqual([
      { setup_id: one.setup_id, level: "98k", direction: "long", notes: ["weekly vwap"] },
      { setup_id: two.setup_id, level: "104k", direction: "short", notes: [] },
    ]);
    await updatePrep(db, "c1", { date: day, a_tier_setups: [{ setup_id: one.setup_id, level: "97.8k" }], remove_setup_ids: [two.setup_id] }, 2);
    expect((await readPrep(db, day)).a_tier_setups).toEqual([{ setup_id: one.setup_id, level: "97.8k", direction: "long", notes: ["weekly vwap"] }]);
    // undo brings the removed row and the old level back
    expect((await undoWrite(db, "c1", undefined, 3)).restored).toEqual(["a_tier_setup_rows"]);
    expect((await readPrep(db, day)).a_tier_setups.map((x) => x.level)).toEqual(["98k", "104k"]);
    // a row you changed since is left alone by the next undo; the other goes
    await db.update(s.prepSetups).set({ notes: "mine" }).where(eq(s.prepSetups.id, one.setup_id));
    expect((await undoWrite(db, "c1", undefined, 4)).left_alone).toContain("a_tier_setup_rows");
    expect((await readPrep(db, day)).a_tier_setups.map((x) => x.level)).toEqual(["98k"]);

    await updateTrade(db, "c1", openId, { prep_setup: "98k, LONG", add_rest_at: "96k" }, false, 5);
    const j = (await db.query.tradeJournal.findFirst({ where: eq(s.tradeJournal.tradeId, openId) }))!;
    expect(j).toMatchObject({ inPrep: true, prepSetup: "98k, long", prepSetupId: one.setup_id, addRestAt: "96k" });
    await undoWrite(db, "c1", undefined, 6);
    expect((await db.query.tradeJournal.findFirst({ where: eq(s.tradeJournal.tradeId, openId) }))!).toMatchObject({ inPrep: null, prepSetup: null, prepSetupId: null, addRestAt: null });
    await expect(updatePrep(db, "c1", { date: day, remove_setup_ids: ["nope"] })).rejects.toThrow(/Unknown setup_id/);
    await expect(updatePrep(db, "c1", { date: day, a_tier_setups: [{}] })).rejects.toThrow(/needs a level/);
  });

  test("undo puts a removed row back in its place, also after you've rearranged the others", async () => {
    const db = getDb();
    const levels = async () => (await readPrep(db, DAY)).a_tier_setups.map((x) => x.level);
    const r = await updatePrep(db, "c1", { date: DAY, a_tier_setups: ["1", "2", "3", "4"].map((level) => ({ level })) }, 1);
    const id = (level: string) => r.a_tier_setups!.find((x) => x.level === level)!.setup_id;
    await updatePrep(db, "c1", { date: DAY, remove_setup_ids: [id("1"), id("3")] }, 2);
    await undoWrite(db, "c1", undefined, 3);
    expect(await levels()).toEqual(["1", "2", "3", "4"]);
    await updatePrep(db, "c1", { date: DAY, remove_setup_ids: [id("3")] }, 4);
    const now = (await saved()).setups;
    const turned = [now[2], now[0], now[1]]; // 4, 1, 2
    await savePrep(db, DAY, prep({ setups: turned }), prep({ setups: now }), 5);
    await undoWrite(db, "c1", undefined, 6);
    expect(await levels()).toEqual(["4", "1", "2", "3"]);
  });

  test("undo never hides or splits a setup you picked since", async () => {
    const db = getDb();
    const r = await updatePrep(db, "c1", { date: day, a_tier_setups: [{ level: "98k" }, { level: "104k" }] }, 1);
    const two = r.a_tier_setups![1].setup_id;
    await updateTrade(db, "c1", openId, { prep_setup: "98k", grade: "A" }, false, 2);
    await db.update(s.tradeJournal).set({ prepSetup: "104k", prepSetupId: two }).where(eq(s.tradeJournal.tradeId, openId));
    const u = await undoWrite(db, "c1", undefined, 3);
    expect(u).toMatchObject({ restored: ["grade"], left_alone: ["in_prep", "prep_setup"] });
    const j = async () => (await db.query.tradeJournal.findFirst({ where: eq(s.tradeJournal.tradeId, openId) }))!;
    expect(await j()).toMatchObject({ inPrep: true, prepSetup: "104k", prepSetupId: two, grade: null });
    // a bare "yes", then you pick the setup yourself: undoing the yes leaves both
    await db.update(s.tradeJournal).set({ inPrep: null, prepSetup: null, prepSetupId: null }).where(eq(s.tradeJournal.tradeId, openId));
    await updateTrade(db, "c1", openId, { in_prep: true }, false, 4);
    await db.update(s.tradeJournal).set({ prepSetup: "104k", prepSetupId: two }).where(eq(s.tradeJournal.tradeId, openId));
    await undoWrite(db, "c1", undefined, 5);
    expect(await j()).toMatchObject({ inPrep: true, prepSetupId: two });
  });

  test("copy_previous in replace mode keeps the day's setups written as text", async () => {
    const db = getDb();
    await updatePrep(db, "c1", { date: "2026-12-09", sections: { flow: ["earlier"] }, a_tier_setups: [{ level: "1" }] }, 1);
    await savePrep(db, DAY, prep({ aTierSetups: "Typed by hand" }));
    await updatePrep(db, "c1", { date: DAY, copy_previous: true, mode: "replace" }, 2);
    expect(await saved()).toMatchObject({ aTierSetups: "Typed by hand", flow: "earlier" });
  });

  test("marking the prep Done by voice stamps it, and undo clears it", async () => {
    const db = getDb();
    await updatePrep(db, "c1", { date: DAY, sections: { flow: ["x"] } }, 1);
    await updatePrep(db, "c1", { date: DAY, status: "Done" }, 2);
    expect((await prepForPost(db, DAY)).marked_done_at).toBe(new Date(2).toISOString());
    await undoWrite(db, "c1", undefined, 3);
    expect(await prepForPost(db, DAY)).toMatchObject({ status: "Draft", marked_done_at: null });
  });
});
