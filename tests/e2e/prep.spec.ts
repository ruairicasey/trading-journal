import { devices, expect, test } from "@playwright/test";
import { sql } from "./helpers/demo-db";


// a phone: the page must work at this width without sideways scrolling
test.use({ viewport: devices["iPhone 13"].viewport, hasTouch: true, isMobile: true });

test("daily prep on a phone: write, autosave, copy the previous day, list and dashboard status", async ({ page }) => {
  await sql("delete from prep_entries");
  await sql("delete from prep_setups");

  // yesterday's prep, written in the page
  await page.goto("/prep");
  await page.waitForLoadState("networkidle");
  await page.getByRole("link", { name: "Previous day" }).click();
  await expect(page).toHaveURL(/date=\d{4}-\d{2}-\d{2}/);
  const editor = page.getByTestId("prep-editor");
  // setups are rows; the old text box only shows on days that already have text in it
  await expect(page.getByLabel("Setups written as text")).toHaveCount(0);
  await editor.getByRole("button", { name: "Add setup" }).click();
  await editor.getByLabel("Setup 1 level or zone").fill("98k reclaim");
  await editor.getByRole("radiogroup", { name: "Setup 1 direction" }).getByRole("radio", { name: "Long" }).click();
  await editor.getByLabel("Setup 1 notes").fill("Weekly VWAP\nHVB");
  await editor.getByRole("button", { name: "Add setup" }).click();
  await editor.getByLabel("Setup 2 level or zone").fill("104k sweep");
  await editor.getByRole("button", { name: "Move Setup 2 up" }).click();
  await expect(editor.getByLabel("Setup 1 level or zone")).toHaveValue("104k sweep");
  await editor.getByLabel("Flow").fill("Spot bid, perps flat");
  await expect(page.getByRole("radiogroup", { name: "Prep status" }).getByRole("radio", { name: "In progress" })).toHaveAttribute(
    "aria-checked",
    "true",
  );
  await expect(page.getByTestId("prep-save-status")).toContainText("Saved", { timeout: 10_000 });
  await expect(page.getByTestId("prep-list")).toContainText("2 A Tier setups");

  // today: nothing yet, dashboard says not started
  await page.goto("/dashboard");
  await expect(page.getByTestId("prep-today")).toContainText("Not started");
  await page.getByTestId("prep-today").click();
  await expect(page.getByTestId("prep-date")).toContainText("Today");

  // copy yesterday, tick alerts, mark done
  await page.getByTestId("prep-copy").click();
  await expect(page.getByLabel("Setup 2 level or zone")).toHaveValue("98k reclaim");
  await page.getByRole("checkbox", { name: "Set Alerts + Journal if you haven't yet" }).click();
  await page.getByRole("radiogroup", { name: "Prep status" }).getByRole("radio", { name: "Done" }).click();
  await expect(page.getByTestId("prep-save-status")).toContainText("Saved", { timeout: 10_000 });

  const rows = await sql("select status, alerts_done from prep_entries order by date");
  expect(rows).toHaveLength(2);
  expect(rows[1]).toMatchObject({ status: "done", alerts_done: 1 });
  expect(rows[0]).toMatchObject({ status: "in_progress", alerts_done: 0 });
  // each day has its own rows, in order
  const setups = await sql("select level, direction, notes from prep_setups where deleted_at is null order by date, sort");
  expect(setups.map((r) => r.level)).toEqual(["104k sweep", "98k reclaim", "104k sweep", "98k reclaim"]);
  expect(setups[3]).toMatchObject({ direction: "long", notes: "Weekly VWAP\nHVB" });

  // no sideways scroll on a phone
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(0);

  await page.goto("/dashboard");
  await expect(page.getByTestId("prep-today")).toContainText("Done");

  // typing then leaving the day straight away still saves (no waiting for autosave)
  await page.goto("/prep");
  await page.getByLabel("On Chain").fill("Exchange outflows");
  await page.getByRole("link", { name: "Next day" }).click();
  await expect(page).toHaveURL(/date=/);
  await expect
    .poll(async () => (await sql("select on_chain from prep_entries where status = 'done'"))[0]?.on_chain, { timeout: 10_000 })
    .toBe("Exchange outflows");
  await sql("delete from prep_entries");
  await sql("delete from prep_setups");
});

test("an empty new row stores nothing; a setup removed after a lost answer stays removed", async ({ page }) => {
  await sql("delete from prep_entries");
  await sql("delete from prep_setups");
  await page.goto("/prep");
  await page.waitForLoadState("networkidle");
  await page.getByRole("button", { name: "Add setup" }).click();
  await page.waitForTimeout(2_000); // past the autosave delay
  expect((await sql("select count(*) n from prep_entries"))[0].n).toBe(0);

  // the save reaches the server, but its answer is lost on the way back
  let lost = 0;
  await page.route("**/prep", async (route) => {
    if (route.request().method() !== "POST" || lost) return route.continue();
    lost++;
    await route.fetch();
    await route.abort();
  });
  await page.getByLabel("Setup 1 level or zone").fill("95k");
  await expect(page.getByTestId("prep-save-status")).toContainText("Not saved");
  expect((await sql("select count(*) n from prep_setups where deleted_at is null"))[0].n).toBe(1);
  page.on("dialog", (d) => d.accept());
  await page.getByRole("button", { name: "Remove Setup 1" }).click();
  await expect(page.getByTestId("prep-save-status")).toContainText("Saved");
  expect((await sql("select count(*) n from prep_setups where deleted_at is null"))[0].n).toBe(0);

  // removing a setup the page knows is saved takes exactly one more save
  await page.getByRole("button", { name: "Add setup" }).click();
  await page.getByLabel("Setup 1 level or zone").fill("96k");
  await expect.poll(async () => (await sql("select count(*) n from prep_setups where deleted_at is null"))[0].n).toBe(1);
  await expect(page.getByTestId("prep-save-status")).toContainText("Saved");
  let saves = 0;
  page.on("request", (r) => {
    if (r.method() === "POST" && r.url().endsWith("/prep")) saves++;
  });
  await page.getByRole("button", { name: "Remove Setup 1" }).click();
  await expect.poll(() => saves).toBe(1);
  await page.waitForTimeout(3_000);
  expect(saves).toBe(1);
  await expect(page.getByTestId("prep-save-status")).toContainText("Saved");
  await sql("delete from prep_entries");
  await sql("delete from prep_setups");
});

test("a day with setups written as text keeps them, and an open trade can be linked to a new row", async ({ page }) => {
  await sql("delete from prep_entries");
  await sql("delete from prep_setups");
  await sql("delete from prep_setup_trades");
  const text = "Long 92k\n  - indented note\n\nShort 99k";
  await page.goto("/prep");
  await page.getByRole("link", { name: "Previous day" }).click();
  await expect(page).toHaveURL(/date=/);
  const date = new URL(page.url()).searchParams.get("date")!;
  await sql(
    "insert into prep_entries (id, date, status, a_tier_setups, created_at, updated_at) values ('e2e-text', ?, 'done', ?, 0, 0)",
    [date, text],
  );
  await page.goto("/prep");
  await page.goto(`/prep?date=${date}`);
  await page.waitForLoadState("networkidle");
  await expect(page.getByLabel("Setups written as text")).toHaveValue(text);

  // today: an open demo trade linked to today's setup, whenever it was opened
  await page.goto("/prep");
  await page.waitForLoadState("networkidle");
  await page.getByRole("button", { name: "Add setup" }).click();
  await page.getByLabel("Setup 1 level or zone").fill("95k");
  await expect(page.getByTestId("prep-save-status")).toContainText("Saved");
  // the demo has many open trades: they're folded away until asked for
  const trades = page.getByRole("group", { name: "Setup 1 open trades" });
  await trades.getByRole("button", { name: "Link an open trade" }).click();
  const chip = trades.getByRole("button").first();
  await chip.click();
  await expect(chip).toHaveAttribute("aria-pressed", "true");
  await expect.poll(async () => (await sql("select count(*) n from prep_setup_trades"))[0].n).toBe(1);
  await page.reload();
  await expect(page.getByRole("group", { name: "Setup 1 open trades" }).getByRole("button").first()).toHaveAttribute("aria-pressed", "true");
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(0);

  expect((await sql("select a_tier_setups from prep_entries where id = 'e2e-text'"))[0].a_tier_setups).toBe(text);
  await sql("delete from prep_entries");
  await sql("delete from prep_setups");
  await sql("delete from prep_setup_trades");
});
