import { createClient, type InValue } from "@libsql/client";
import { expect, test } from "@playwright/test";
import { DEMO_DB_FILE } from "../../scripts/demo-env";

async function sql(q: string, args: InValue[] = []) {
  const db = createClient({ url: `file:${DEMO_DB_FILE}` });
  try {
    return (await db.execute({ sql: q, args })).rows;
  } finally {
    db.close();
  }
}

test("trade criteria: pick them in the Edit form, rules warn on Yes, then filter, search and Analytics", async ({
  page,
}) => {
  // a synced closed trade with a stop and target (demo trades have both), journal reset to "Rules followed: Yes"
  const [row] = await sql(
    `select t.id from trades t join trade_journal j on j.trade_id = t.id
     where t.status = 'closed' and t.source = 'hyperliquid' and j.stop_loss is not null and j.take_profit is not null
     order by t.entry_time desc limit 1`,
  );
  const id = String(row.id);
  await sql(
    `update trade_journal set rules_followed = 'yes', a_tier_criteria = '[]', rules_broken = '[]', trade_style = null,
     entry_approach = null, order_type = null, two_r_ok = null, stop_set = null, sizing_ok = null, rationale = null
     where trade_id = ?`,
    [id],
  );

  await page.goto(`/trades/${id}`);
  await page.waitForLoadState("networkidle");
  const criteria = page.getByRole("group", { name: "A Tier Criteria met" });
  await criteria.getByRole("button", { name: "HVBs" }).click();
  await criteria.getByRole("button", { name: "Weekly EMAs" }).click();
  await expect(page.getByText("A Tier Criteria met (2 of 6)")).toBeVisible();
  await expect(page.getByTestId("setup-tier")).toContainText("A setup");
  await page.getByRole("radiogroup", { name: "Trade type" }).getByRole("radio", { name: "Generational" }).click();
  // Generational with no rationale: the thesis gate warns
  await expect(page.getByTestId("thesis-warning")).toBeVisible();
  await page.getByRole("radiogroup", { name: "Reacting or predicting" }).getByRole("radio", { name: "Reacting" }).click();
  // demo fills carry maker/taker: the order type shows from the opening fill
  await expect(page.getByText("From your fills: the opening fill")).toBeVisible();
  // the older planned / reactive field is still there, under its own name
  const planned = page.getByRole("radiogroup", { name: "Planned or reactive" });
  if (!(await planned.isVisible())) await page.getByRole("button", { name: /More details/ }).click();
  await expect(planned).toBeVisible();

  await page.getByRole("tab", { name: /Notes/ }).click();
  const rules = page.getByTestId("rule-fields");
  await expect(rules.getByText("Auto: a stop loss is set")).toBeVisible();
  // Sizing No marks the Sizing rule broken, which disagrees with Rules followed: Yes
  await rules.getByRole("radiogroup", { name: "Sizing rules followed" }).getByRole("radio", { name: "No" }).click();
  await expect(page.getByRole("group", { name: "Which rule broke" }).getByRole("button", { name: "Sizing" })).toHaveAttribute(
    "aria-pressed",
    "true",
  );
  await expect(page.getByTestId("rules-conflict")).toContainText("Sizing");
  await expect(page.getByTestId("thesis-needed")).toBeVisible();
  await expect(page.getByTestId("thesis-conflict")).toBeVisible();
  await page.getByRole("button", { name: /^Save/ }).click();
  await expect(page.getByTestId("save-status")).toContainText("Saved", { timeout: 10_000 });

  const [j] = await sql(
    "select a_tier_criteria, trade_style, entry_approach, sizing_ok, rules_broken, rules_followed from trade_journal where trade_id = ?",
    [id],
  );
  expect(j).toMatchObject({
    a_tier_criteria: '["hvb","weekly_ema"]',
    trade_style: "generational",
    entry_approach: "reacting",
    sizing_ok: 0,
    rules_broken: '["sizing"]',
    rules_followed: "yes", // flagged, never changed for you
  });

  // filter and search find it
  await page.goto("/trades?period=all&crit=hvb&style=generational");
  await expect(page.locator(`[data-testid=trade-row][data-trade-id="${id}"]`)).toBeVisible();
  await expect(
    page.locator(`[data-testid=trade-row][data-trade-id="${id}"]`).getByTestId("trade-tier").locator("[data-tier=a]"),
  ).toBeVisible();
  await page.goto("/trades?period=all&tier=a");
  await expect(page.locator(`[data-testid=trade-row][data-trade-id="${id}"]`)).toBeVisible();
  await page.goto("/trades?period=all&thesis=missing");
  await expect(page.locator(`[data-testid=trade-row][data-trade-id="${id}"]`).getByTestId("no-thesis")).toBeVisible();
  await page.goto("/trades?period=all&q=generational");
  await expect(page.locator(`[data-testid=trade-row][data-trade-id="${id}"]`)).toBeVisible();

  // Analytics breakdowns
  await page.goto("/analytics?section=setup&period=all");
  await expect(page.getByTestId("widget-a-tier")).toContainText("HVBs");
  await expect(page.getByTestId("widget-tier")).toContainText("A");
  await page.goto("/analytics?section=risk&period=all");
  await expect(page.getByTestId("widget-rule-broken")).toContainText("Sizing");

  // writing the thesis lifts the gate
  await page.goto(`/trades/${id}`);
  await page.waitForLoadState("networkidle");
  await page.getByRole("tab", { name: /Notes/ }).click();
  await page.getByLabel("Trade rationale").fill("Halving-cycle thesis: hold for the next leg");
  await expect(page.getByTestId("thesis-needed")).toHaveCount(0);
  await expect(page.getByTestId("thesis-conflict")).toHaveCount(0);
  await page.getByRole("button", { name: /^Save/ }).click();
  await expect(page.getByTestId("save-status")).toContainText("Saved", { timeout: 10_000 });
  await page.goto("/trades?period=all&thesis=missing");
  await expect(page.locator(`[data-testid=trade-row][data-trade-id="${id}"]`)).toHaveCount(0);
});
