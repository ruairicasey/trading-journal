import { expect, test } from "@playwright/test";
import { sql } from "./helpers/demo-db";

test("Trader Confluence: picking traders ticks the criterion and saves them; unticking clears them", async ({ page }) => {
  const [row] = await sql(
    `select t.id from trades t join trade_journal j on j.trade_id = t.id
     where t.status = 'closed' and t.source = 'hyperliquid' order by t.entry_time desc limit 1 offset 2`,
  );
  const id = String(row.id);
  await sql("update trade_journal set a_tier_criteria = '[\"hvb\"]', trader_ids = '[]', entry_trigger_id = null, setup_style_id = null, fib_level_id = null where trade_id = ?", [id]);

  await page.goto(`/trades/${id}`);
  await page.waitForLoadState("networkidle");
  const traders = page.getByRole("group", { name: "Traders" });
  const criterion = page.getByRole("group", { name: "A Tier Criteria met" }).getByRole("button", { name: "Trader Confluence" });
  await expect(criterion).toHaveAttribute("aria-pressed", "false");
  await traders.getByRole("button", { name: "XO" }).click();
  await traders.getByRole("button", { name: "Morin" }).click();
  await expect(criterion).toHaveAttribute("aria-pressed", "true");
  // the trade has the legacy HVBs tick: it shows, counts, and the count is out of the chips shown
  await expect(page.getByText("A Tier Criteria met (2 of 7)")).toBeVisible();
  // the entry trigger is separate: picking one doesn't change the count
  await page.getByRole("radiogroup", { name: "Entry trigger" }).getByRole("radio", { name: "4H SFP" }).click();
  await page.getByRole("radiogroup", { name: "Trade style" }).getByRole("radio", { name: "Mean reversion" }).click();
  await page.getByRole("radiogroup", { name: "Fib level" }).getByRole("radio", { name: "Long 0.786" }).click();
  await expect(page.getByText("A Tier Criteria met (2 of 7)")).toBeVisible();
  await page.getByRole("button", { name: /^Save/ }).click();
  await expect(page.getByTestId("save-status")).toContainText("Saved", { timeout: 10_000 });
  const [j] = await sql(
    `select a_tier_criteria as c, (select group_concat(v.label, ',') from json_each(trader_ids) je join vocab_items v on v.id = je.value) as names
     from trade_journal where trade_id = ?`,
    [id],
  );
  expect(j).toMatchObject({ c: '["hvb","trader"]', names: "XO,Morin" });
  const [tg] = await sql("select v.label as l from trade_journal j join vocab_items v on v.id = j.entry_trigger_id where j.trade_id = ?", [id]);
  expect(tg).toMatchObject({ l: "4H SFP" });
  const [st] = await sql("select v.label as l from trade_journal j join vocab_items v on v.id = j.setup_style_id where j.trade_id = ?", [id]);
  expect(st).toMatchObject({ l: "Mean reversion" });
  const [fb] = await sql("select v.label as l from trade_journal j join vocab_items v on v.id = j.fib_level_id where j.trade_id = ?", [id]);
  expect(fb).toMatchObject({ l: "Long 0.786" });

  // the criterion off: no traders
  await criterion.click();
  await expect(traders.getByRole("button", { name: "XO" })).toHaveAttribute("aria-pressed", "false");
  await page.getByRole("button", { name: /^Save/ }).click();
  await expect(page.getByTestId("save-status")).toContainText("Saved", { timeout: 10_000 });
  const [k] = await sql("select a_tier_criteria as c, trader_ids as t from trade_journal where trade_id = ?", [id]);
  expect(k).toMatchObject({ c: '["hvb"]', t: "[]" });
  // the Trades filter finds it
  const [mr] = await sql("select id from vocab_items where kind = 'setup_style' and label = 'Mean reversion'");
  await page.goto(`/trades?period=all&tstyle=${mr.id}`);
  await expect(page.locator(`[data-testid=trade-row][data-trade-id="${id}"]`)).toBeVisible();
  await page.goto("/trades?period=all&fib=fib-long-0786");
  await expect(page.locator(`[data-testid=trade-row][data-trade-id="${id}"]`)).toBeVisible();
  await page.goto("/analytics?section=setup&period=all");
  await expect(page.getByTestId("widget-fib-level")).toContainText("Long 0.786");
  await expect(page.getByTestId("widget-setup-style")).toContainText("Mean reversion");
});
