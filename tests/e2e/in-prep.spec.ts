import { expect, test } from "@playwright/test";
import { sql } from "./helpers/demo-db";


test("in the prep: pick the day's A Tier Setup on a trade, see it on the Prep page, filter by it", async ({ page }) => {
  const [row] = await sql(
    "select t.id from trades t where t.status = 'closed' and t.source = 'hyperliquid' order by t.entry_time desc limit 1 offset 2",
  );
  const id = String(row.id);
  await sql("update trade_journal set in_prep = null, prep_setup = null, prep_setup_id = null where trade_id = ?", [id]);
  await sql("delete from prep_entries");
  await sql("delete from prep_setups");

  await page.goto(`/trades/${id}`);
  await page.waitForLoadState("networkidle");
  const write = page.getByRole("link", { name: "Write it" });
  await expect(write).toBeVisible();
  const date = new URL(String(await write.getAttribute("href")), "http://x").searchParams.get("date")!;
  await sql(
    "insert into prep_entries (id, date, status, a_tier_setups, created_at, updated_at) values ('e2e-prep', ?, 'done', ?, 0, 0)",
    [date, "Long 98k reclaim\nShort 104k sweep"],
  );

  await page.reload();
  await page.waitForLoadState("networkidle");
  const group = page.getByRole("group", { name: "In the prep" });
  await group.getByRole("button", { name: "Short 104k sweep" }).click();
  await expect(group.getByRole("button", { name: "Short 104k sweep" })).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("button", { name: /^Save/ }).click();
  await expect(page.getByTestId("save-status")).toContainText("Saved", { timeout: 10_000 });
  const [j] = await sql("select in_prep, prep_setup from trade_journal where trade_id = ?", [id]);
  expect(j).toMatchObject({ in_prep: 1, prep_setup: "Short 104k sweep" });

  await page.goto(`/prep?date=${date}`);
  await expect(page.getByTestId("prep-trades")).toContainText("In the prep: Short 104k sweep");

  // a setup row: picked by its row, so rewording it in the prep keeps the link
  await sql("insert into prep_setups (id, date, sort, level, direction, notes, created_at, updated_at) values ('e2e-row-1', ?, 0, '98k', 'long', '', 0, 0)", [date]);
  await page.goto(`/trades/${id}`);
  await page.waitForLoadState("networkidle");
  await page.getByRole("group", { name: "In the prep" }).getByRole("button", { name: "98k, long" }).click();
  await page.getByRole("button", { name: /^Save/ }).click();
  await expect(page.getByTestId("save-status")).toContainText("Saved", { timeout: 10_000 });
  await sql("update prep_setups set level = '97.5k' where id = 'e2e-row-1'");
  await page.reload();
  await expect(page.getByRole("group", { name: "In the prep" }).getByRole("button", { name: "97.5k, long" })).toHaveAttribute("aria-pressed", "true");
  await page.goto(`/prep?date=${date}`);
  await expect(page.getByTestId("prep-trades")).toContainText("In the prep: 97.5k, long");

  await page.goto("/trades?period=all&inPrep=yes");
  await expect(page.locator(`[data-testid=trade-row][data-trade-id="${id}"]`)).toBeVisible();

  // marking it "Not in prep" flags it in the list
  await page.goto(`/trades/${id}`);
  await page.waitForLoadState("networkidle");
  await page.getByRole("group", { name: "In the prep" }).getByRole("button", { name: "Not in prep" }).click();
  await page.getByRole("button", { name: /^Save/ }).click();
  await expect(page.getByTestId("save-status")).toContainText("Saved", { timeout: 10_000 });
  await page.goto("/trades?period=all&inPrep=no");
  await expect(page.locator(`[data-testid=trade-row][data-trade-id="${id}"]`).getByTestId("not-in-prep")).toBeVisible();

  await page.goto("/analytics?period=all");
  await expect(page.getByTestId("widget-in-prep")).toContainText("Not in prep");

  await sql("update trade_journal set in_prep = null, prep_setup = null, prep_setup_id = null where trade_id = ?", [id]);
  await sql("delete from prep_entries");
  await sql("delete from prep_setups");
});
