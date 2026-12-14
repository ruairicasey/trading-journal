import { expect, test } from "@playwright/test";
import { sql } from "./helpers/demo-db";

// WebAuthn needs a domain (not an IP), so this test talks to the dev server as "localhost"
const SITE = "http://localhost:3110";

test("passkeys: add one in Settings, sign in with it, remove it and it stops working", async ({ page, context }) => {
  await sql("delete from passkeys");
  // a virtual Touch ID: a platform authenticator that holds passkeys and verifies the user
  const cdp = await context.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true },
  });

  await page.goto(`${SITE}/settings/sign-in`);
  await page.waitForLoadState("networkidle");
  await expect(page.getByRole("link", { name: "Sign-in" })).toHaveAttribute("aria-current", "page");
  await page.getByLabel("Name for this device").fill("Test Mac");
  await page.getByTestId("passkey-add").click();
  await expect(page.getByTestId("passkeys")).toContainText("Test Mac");
  const [row] = await sql("select name, rp_id, removed_at from passkeys");
  expect(row).toMatchObject({ name: "Test Mac", rp_id: "localhost", removed_at: null });

  // the same device again is refused (one passkey per device)
  await page.getByTestId("passkey-add").click();
  await expect(page.getByText("This device already has a passkey here")).toBeVisible();

  await page.goto(`${SITE}/login`);
  await page.getByTestId("passkey-sign-in").click();
  await expect(page).toHaveURL(/\/dashboard/);
  await expect.poll(async () => (await sql("select last_used_at from passkeys"))[0].last_used_at).not.toBeNull();

  // removed: the device still offers it, the journal no longer accepts it
  await page.goto(`${SITE}/settings/sign-in`);
  await page.getByRole("button", { name: "Remove Test Mac" }).click();
  await page.getByRole("button", { name: "Remove", exact: true }).click();
  await expect(page.getByText("No passkeys yet.")).toBeVisible();
  await page.goto(`${SITE}/login`);
  await page.getByTestId("passkey-sign-in").click();
  await expect(page.getByText("That passkey isn't registered here", { exact: false })).toBeVisible();
  // the password is still there
  await page.getByRole("button", { name: "Use password instead" }).click();
  await expect(page.getByLabel("Password")).toBeVisible();
  await sql("delete from passkeys");
});
