import { beforeAll, beforeEach, describe, expect, test } from "vitest";
import { useTempDb } from "./helpers/db";
import { getDb } from "@/server/db/client";
import { runMigrations } from "@/server/db/bootstrap";
import * as s from "@/server/db/schema";
import { getPrep, listPrep, prepStatus, previousPrep, savePrep } from "@/server/prep/prep";
import { bullets, copyFrom, emptyPrep, hasContent, isDate, shiftDate } from "@/lib/prep";

describe("prep helpers", () => {
  test("dates, bullets, copying and content", () => {
    expect(shiftDate("2026-03-31", 1)).toBe("2026-04-01");
    expect(shiftDate("2026-01-01", -1)).toBe("2025-12-31");
    expect(isDate("2026-02-29")).toBe(false);
    expect(isDate("2026-13-01")).toBe(false);
    expect(isDate("2028-02-29")).toBe(true);
    expect(isDate("2026-12-8")).toBe(false);
    expect(bullets("- 98k reclaim\n\n• 101k short\n  * sweep lows  \n")).toEqual(["98k reclaim", "101k short", "sweep lows"]);
    expect(hasContent(emptyPrep())).toBe(false);
    expect(hasContent({ ...emptyPrep(), alertsDone: true })).toBe(true);
    const copy = copyFrom({ ...emptyPrep(), flow: "spot bid", alertsDone: true }, () => "x");
    expect(copy).toMatchObject({ flow: "spot bid", alertsDone: false, status: "in_progress" });
  });
});

describe("prep entries", () => {
  beforeAll(async () => {
    useTempDb();
    await runMigrations(getDb());
  });
  beforeEach(async () => {
    await getDb().delete(s.prepEntries);
  });

  test("one entry per day: save creates then replaces; previous and list are by date", async () => {
    const db = getDb();
    const day = { ...emptyPrep(), aTierSetups: "Long 98k\nShort 104k", status: "in_progress" as const };
    expect(await savePrep(db, "2026-12-07", day, undefined, 1000)).toEqual({ ok: true, savedAt: 1000 });
    expect(await savePrep(db, "2026-12-07", { ...day, status: "done" }, undefined, 2000)).toMatchObject({ ok: true });
    await savePrep(db, "2026-12-04", { ...emptyPrep(), flow: "older" });
    expect(await db.select().from(s.prepEntries)).toHaveLength(2);
    expect(await getPrep(db, "2026-12-07")).toMatchObject({ status: "done", aTierSetups: "Long 98k\nShort 104k", updatedAt: 2000 });
    expect(await getPrep(db, "2026-12-08")).toBeNull();
    expect((await previousPrep(db, "2026-12-08"))?.date).toBe("2026-12-07");
    expect((await previousPrep(db, "2026-12-07"))?.date).toBe("2026-12-04");
    expect(await previousPrep(db, "2026-12-04")).toBeNull();
    expect((await listPrep(db)).map((r) => r.date)).toEqual(["2026-12-07", "2026-12-04"]);
    expect(await prepStatus(db, "2026-12-07")).toBe("done");
    expect(await prepStatus(db, "2026-12-08")).toBeNull();
  });

  test("with a base, only the fields changed since are written (another device's edit survives)", async () => {
    const db = getDb();
    const loaded = { ...emptyPrep(), flow: "morning flow" };
    await savePrep(db, "2026-12-07", loaded);
    // the phone fills in On Chain
    await savePrep(db, "2026-12-07", { ...loaded, onChain: "exchange outflows" }, loaded);
    // the desktop, still on the morning's copy, fixes Flow
    await savePrep(db, "2026-12-07", { ...loaded, flow: "afternoon flow" }, loaded);
    expect(await getPrep(db, "2026-12-07")).toMatchObject({ flow: "afternoon flow", onChain: "exchange outflows" });
  });

  test("rejects bad dates and input", async () => {
    const db = getDb();
    expect(await savePrep(db, "2026-13-01", emptyPrep())).toMatchObject({ ok: false });
    expect(await savePrep(db, "2026-12-07", { ...emptyPrep(), status: "maybe" })).toMatchObject({ ok: false });
    expect(await savePrep(db, "2026-12-07", { ...emptyPrep(), flow: "x".repeat(10_001) })).toMatchObject({ ok: false });
    expect(await db.select().from(s.prepEntries)).toHaveLength(0);
  });
});
