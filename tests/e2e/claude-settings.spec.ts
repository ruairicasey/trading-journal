import { expect, test } from "@playwright/test";

test("Settings → Claude: off until MCP_ENABLED is set; the connector routes answer 404 meanwhile", async ({ page, request }) => {
  await page.goto("/settings/claude");
  await expect(page.getByRole("link", { name: "Claude" })).toHaveAttribute("aria-current", "page");
  await expect(page.getByTestId("mcp-off")).toBeVisible();
  await expect(page.getByTestId("nudges")).toContainText("Not started");
  expect((await request.post("/api/mcp", { data: { jsonrpc: "2.0", id: 1, method: "tools/list" } })).status()).toBe(404);
  expect((await request.get("/.well-known/oauth-authorization-server")).status()).toBe(404);
});
