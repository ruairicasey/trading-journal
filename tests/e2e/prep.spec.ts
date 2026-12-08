import { createClient } from "@libsql/client";
import { devices, expect, test } from "@playwright/test";
import { DEMO_DB_FILE } from "../../scripts/demo-env";

async function sql(q: string) {
  const db = createClient({ url: `file:${DEMO_DB_FILE}` });
  try {
    return (await db.execute(q)).rows;
  } finally {
    db.close();
  }
}

// a phone: the page must work at this width without sideways scrolling
test.use({ viewport: devices["iPhone 13"].viewport, hasTouch: true, isMobile: true });

test("daily prep on a phone: write, autosave, copy the previous day, list and dashboard status", async ({ page }) => {
  await sql("delete from prep_entries");

  // yesterday's prep, written in the page
  await page.goto("/prep");
  await page.waitForLoadState("networkidle");
  await page.getByRole("link", { name: "Previous day" }).click();
  await expect(page).toHaveURL(/date=\d{4}-\d{2}-\d{2}/);
  const editor = page.getByTestId("prep-editor");
  await editor.getByLabel("A Tier Setups").fill("Long 98k reclaim\nShort 104k sweep");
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
  await expect(page.getByLabel("A Tier Setups")).toHaveValue("Long 98k reclaim\nShort 104k sweep");
  await page.getByRole("checkbox", { name: "Set Alerts + Journal if you haven't yet" }).click();
  await page.getByRole("radiogroup", { name: "Prep status" }).getByRole("radio", { name: "Done" }).click();
  await expect(page.getByTestId("prep-save-status")).toContainText("Saved", { timeout: 10_000 });

  const rows = await sql("select status, alerts_done, a_tier_setups from prep_entries order by date");
  expect(rows).toHaveLength(2);
  expect(rows[1]).toMatchObject({ status: "done", alerts_done: 1, a_tier_setups: "Long 98k reclaim\nShort 104k sweep" });
  expect(rows[0]).toMatchObject({ status: "in_progress", alerts_done: 0 });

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
});
