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

test("breakeven at 1.5R: flagged on the trade's Analysis tab and found by the Trades filter", async ({ page }) => {
  const [row] = await sql(
    `select t.id, j.max_r_reached from trades t join trade_journal j on j.trade_id = t.id
     where t.status = 'closed' and t.source = 'hyperliquid' and j.stop_loss is not null
       and not exists (select 1 from stop_moves sm where sm.trade_id = t.id)
     order by t.entry_time desc limit 1`,
  );
  const id = String(row.id);
  await sql("update trade_journal set max_r_reached = 2 where trade_id = ?", [id]);
  try {
    await page.goto(`/trades/${id}`);
    await page.waitForLoadState("networkidle");
    await page.getByRole("tab", { name: /Analysis/ }).click();
    await expect(page.getByTestId("be-missed")).toContainText("1.5R");

    await page.goto("/trades?period=all&mgmt=be-missed");
    await expect(page.locator(`[data-testid=trade-row][data-trade-id="${id}"]`)).toBeVisible();
  } finally {
    await sql("update trade_journal set max_r_reached = ? where trade_id = ?", [row.max_r_reached, id]);
  }
});
