import { expect, test } from "@playwright/test";
import { sql } from "./helpers/demo-db";

test("Trader Confluence: picking traders ticks the criterion and saves them; unticking clears them", async ({ page }) => {
  const [row] = await sql(
    `select t.id from trades t join trade_journal j on j.trade_id = t.id
     where t.status = 'closed' and t.source = 'hyperliquid' order by t.entry_time desc limit 1 offset 2`,
  );
  const id = String(row.id);
  await sql("update trade_journal set a_tier_criteria = '[\"hvb\"]', trader_ids = '[]' where trade_id = ?", [id]);

  await page.goto(`/trades/${id}`);
  await page.waitForLoadState("networkidle");
  const traders = page.getByRole("group", { name: "Traders" });
  const criterion = page.getByRole("group", { name: "A Tier Criteria met" }).getByRole("button", { name: "Trader Confluence" });
  await expect(criterion).toHaveAttribute("aria-pressed", "false");
  await traders.getByRole("button", { name: "XO" }).click();
  await traders.getByRole("button", { name: "Morin" }).click();
  await expect(criterion).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByText("A Tier Criteria met (2 of 6)")).toBeVisible();
  await page.getByRole("button", { name: /^Save/ }).click();
  await expect(page.getByTestId("save-status")).toContainText("Saved", { timeout: 10_000 });
  const [j] = await sql(
    `select a_tier_criteria as c, (select group_concat(v.label, ',') from json_each(trader_ids) je join vocab_items v on v.id = je.value) as names
     from trade_journal where trade_id = ?`,
    [id],
  );
  expect(j).toMatchObject({ c: '["hvb","trader"]', names: "XO,Morin" });

  // the criterion off: no traders
  await criterion.click();
  await expect(traders.getByRole("button", { name: "XO" })).toHaveAttribute("aria-pressed", "false");
  await page.getByRole("button", { name: /^Save/ }).click();
  await expect(page.getByTestId("save-status")).toContainText("Saved", { timeout: 10_000 });
  const [k] = await sql("select a_tier_criteria as c, trader_ids as t from trade_journal where trade_id = ?", [id]);
  expect(k).toMatchObject({ c: '["hvb"]', t: "[]" });
});
