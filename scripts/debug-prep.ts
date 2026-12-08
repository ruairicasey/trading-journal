/**
 * npm run debug:prep               — daily prep entries (src/lib/prep.ts) in your local database
 * npm run debug:prep -- --remote   — same, against the deployed Turso database (.env.production.local)
 *
 * READ-ONLY. Whether the prep_entries table exists, how many entries, by status, today's status (your timezone), and how
 * many A Tier setups were listed. Never prints what you wrote.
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
  const { eq, sql } = await import("drizzle-orm");
  const { bullets } = await import("../src/lib/prep");
  const { localDateKey } = await import("../src/lib/periods");
  const db = getDb();
  const t = await db.all<{ name: string }>(sql`select name from sqlite_master where type = 'table' and name = 'prep_entries'`);
  console.log(`migration 0018 table: ${t.length ? "✓ prep_entries present" : "✗ missing"}`);
  if (!t.length) return;
  const tzRow = await db.query.settings.findFirst({ where: eq(s.settings.key, "timezone") });
  const tz = (tzRow?.value as string) ?? getConfig().timezone;
  const today = localDateKey(Date.now(), tz);
  const rows = await db.select().from(s.prepEntries);
  const by = (st: string) => rows.filter((r) => r.status === st).length;
  console.log(`entries: ${rows.length} (not started ${by("not_started")}, in progress ${by("in_progress")}, done ${by("done")})`);
  console.log(`today (${tz}): ${rows.find((r) => r.date === today)?.status ?? "no entry"}`);
  console.log(`A Tier setups listed: ${rows.reduce((a, r) => a + bullets(r.aTierSetups).length, 0)} across ${rows.filter((r) => bullets(r.aTierSetups).length).length} days`);
  console.log("\nRead-only. Never prints what you wrote.");
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
