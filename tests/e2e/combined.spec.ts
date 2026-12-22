import { expect, test, type Page } from "@playwright/test";
import { sql } from "./helpers/demo-db";

const LIVE = "deleted_at is null and coalesce(json_extract(flags, '$.superseded'), 0) = 0";
const OTHER = "e2e-prop-account";

const tabCount = async (page: Page, tab: string) =>
  Number(
    await page
      .getByRole("navigation", { name: "Trade tabs" })
      .getByRole("link", { name: new RegExp(`^${tab}`) })
      .locator("span")
      .innerText(),
  );
const cents = async (page: Page) =>
  Math.round(Number((await page.getByTestId("kpi-net").locator("div").nth(1).innerText()).replace(/[^0-9.-]/g, "")) * 100);
const box = (page: Page, name: string, where = "account-boxes") =>
  page.getByTestId(where).getByRole("button", { name, exact: true });
async function pick(page: Page, name: string, where = "account-boxes") {
  await box(page, name, where).click();
  await expect(box(page, name, where)).toHaveAttribute("aria-pressed", "true");
  // the switch has finished (and the page re-rendered for the new account)
  await expect(page.getByTestId(where)).toHaveAttribute("aria-busy", "false");
}

test.describe("Combined account view", () => {
  let mainName = "";
  let moved: { wallet: string; account: string } | null = null;

  test.beforeEach(async () => {
    // a second account holding one of the demo wallets (and its trades), put back after the test
    const [main] = (await sql("select id, name from accounts where archived = 0 order by sort, created_at limit 1")) as unknown as {
      id: string;
      name: string;
    }[];
    mainName = main.name;
    const [w] = (await sql("select id from wallets where account_id = ? order by created_at desc limit 1", [main.id])) as unknown as {
      id: string;
    }[];
    moved = { wallet: w.id, account: main.id };
    await sql("insert or ignore into accounts (id, name, type, starting_balance, created_at, sort) values (?, 'E2E prop 100K', 'prop', 100000, ?, 99)", [
      OTHER,
      Date.now(),
    ]);
    await sql("update wallets set account_id = ? where id = ?", [OTHER, w.id]);
    await sql("update trades set account_id = ? where wallet_id = ?", [OTHER, w.id]);
  });

  test.afterEach(async () => {
    if (moved) {
      await sql("update trades set account_id = ? where wallet_id = ?", [moved.account, moved.wallet]);
      await sql("update wallets set account_id = ? where id = ?", [moved.account, moved.wallet]);
    }
    await sql("delete from accounts where id = ?", [OTHER]);
  });

  test("three boxes switch in one click; Combined adds both accounts up in trades and net P&L", async ({ page }) => {
    const counts = (await sql(
      `select account_id as a, count(*) as n from trades where ${LIVE} and account_id in (?, ?) group by account_id`,
      [moved!.account, OTHER],
    )) as unknown as { a: string; n: number }[];
    const n = (a: string) => Number(counts.find((c) => c.a === a)?.n ?? 0);
    expect(n(OTHER)).toBeGreaterThan(0);

    await page.goto("/trades?period=all");
    expect(
      await page.getByTestId("account-boxes").getByRole("button").evaluateAll((bs) => bs.map((b) => b.getAttribute("aria-label"))),
    ).toEqual(["Combined", mainName, "E2E prop 100K"]);
    await expect(box(page, mainName)).toHaveAttribute("aria-pressed", "true");
    expect(await tabCount(page, "All")).toBe(n(moved!.account));

    await pick(page, "E2E prop 100K");
    expect(await tabCount(page, "All")).toBe(n(OTHER));

    await pick(page, "Combined");
    expect(await tabCount(page, "All")).toBe(n(moved!.account) + n(OTHER));
    // each row says which account it's from
    const labels = new Set(await page.getByTestId("trade-row").getByTestId("trade-wallet").allInnerTexts());
    expect([...labels].every((l) => l === mainName || l === "E2E prop 100K")).toBe(true);

    // dashboard: Combined net = Main + prop, as realised P&L from $0 (no balance added across accounts)
    await page.goto("/dashboard?period=all");
    const combined = await cents(page);
    await expect(page.getByTestId("equity-subtitle")).toContainText("realised P&L added from $0");
    await expect(page.getByTestId("balance-now")).toHaveCount(0);
    await pick(page, mainName);
    const main = await cents(page);
    await pick(page, "E2E prop 100K");
    const prop = await cents(page);
    expect(Math.abs(combined - (main + prop))).toBeLessThanOrEqual(1);

    // since the journal start too: the hero (P&L from $0) is the period's net, nothing from before the start
    await pick(page, "Combined");
    await page.goto("/dashboard?period=start");
    const hero = Math.round(Number((await page.getByTestId("hero-figure").innerText()).replace(/[^0-9.-]/g, "")) * 100);
    expect(Math.abs(hero - (await cents(page)))).toBeLessThanOrEqual(1);

    // analytics risk card says how Combined returns are worked out; reports name both accounts
    await pick(page, "Combined");
    await page.goto("/analytics?period=all&section=risk");
    await expect(page.getByText(/each account's daily return on its own balance/)).toBeVisible();
    await page.goto("/reports?period=all");
    await expect(page.getByTestId("report-meta")).toContainText(`Combined (${mainName} + E2E prop 100K)`);
    // the CSV says which account each row is from
    const csv = await (await page.request.get("/api/export/trades.csv?period=all")).text();
    const [head, ...rows] = csv.trim().split("\r\n");
    expect(head.split(",").at(-1)).toBe("account");
    expect(new Set(rows.map((r) => r.split(",").at(-1)))).toEqual(new Set([mainName, "E2E prop 100K"]));
  });

  test("on a phone the boxes are on the page, no menu needed", async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/trades?period=all");
    await expect(page.getByTestId("account-boxes-phone")).toBeVisible();
    await pick(page, "Combined", "account-boxes-phone");
    await pick(page, "E2E prop 100K", "account-boxes-phone");
    // nothing wider than the screen
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  });
});
