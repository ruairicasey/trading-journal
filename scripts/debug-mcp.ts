/**
 * npm run debug:mcp               — the Claude connector's state in your local database
 * npm run debug:mcp -- --remote   — same, against the deployed Turso database (.env.production.local)
 *
 * READ-ONLY. Whether migration 0021's tables exist (and 0024's trade_nudges, with the nudge cut-off and counts), how many clients are connected or pending, live tokens, and the
 * write log (count, undone, newest age). Never prints a token, a hash or any journal value.
 */
import { loadEnvConfig } from "@next/env";

const remote = process.argv.includes("--remote");
loadEnvConfig(process.cwd(), !remote);

async function main() {
  const { getConfig } = await import("../src/server/config");
  if (remote && !getConfig().db.url.startsWith("libsql:")) {
    throw new Error("--remote needs DATABASE_URL=libsql://… and DATABASE_AUTH_TOKEN in .env.production.local");
  }
  const { getDb } = await import("../src/server/db/client");
  const s = await import("../src/server/db/schema");
  const { sql } = await import("drizzle-orm");
  const db = getDb();
  const names = (await db.all<{ name: string }>(sql`select name from sqlite_master where type = 'table'`)).map((r) => r.name);
  const want = ["oauth_clients", "oauth_codes", "oauth_tokens", "mcp_writes"];
  const missing = want.filter((t) => !names.includes(t));
  console.log(`migration 0021 tables: ${missing.length ? `✗ missing ${missing.join(", ")}` : "✓ all 4 present"}`);
  if (missing.length) return;
  const now = Date.now();
  const clients = await db.select().from(s.oauthClients);
  const tokens = await db.select().from(s.oauthTokens);
  const writes = await db.select().from(s.mcpWrites);
  console.log(
    `clients: ${clients.filter((c) => c.approvedAt && !c.revokedAt).length} connected, ${clients.filter((c) => !c.approvedAt).length} pending, ${clients.filter((c) => c.revokedAt).length} disconnected`,
  );
  console.log(`live tokens: ${tokens.filter((t) => !t.revokedAt && t.expiresAt > now).length}`);
  const newest = writes.reduce((m, w) => Math.max(m, w.at), 0);
  console.log(
    `writes: ${writes.length} (${writes.filter((w) => w.undoneAt).length} undone; trade ${writes.filter((w) => w.kind === "trade").length}, prep ${writes.filter((w) => w.kind === "prep").length})${newest ? ` · newest ${((now - newest) / 3_600_000).toFixed(1)} h ago` : ""}`,
  );
  if (!names.includes("trade_nudges")) console.log("migration 0024 (trade_nudges): ✗ missing");
  else {
    const { nudgeStatus } = await import("../src/server/mcp/nudge");
    const st = await nudgeStatus(db);
    console.log(
      st
        ? `nudges: since ${new Date(st.since).toISOString().slice(0, 16)}Z · notified ${st.notified}, skipped ${st.skipped}, answered ${st.answered}`
        : "nudges: not started (the chat's first check sets the cut-off)",
    );
  }
  console.log("\nRead-only. No tokens, hashes or journal values in this output.");
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message.split("\n")[0] : e);
  process.exit(1);
});
