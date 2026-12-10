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
  // a fingerprint of everything typed (never the text), to compare before and after a change to the prep
  const { createHash } = await import("node:crypto");
  const typed = await db.all<Record<string, unknown>>(
    sql`select date, htf_vwap, mtf_vwap, htf_range, flow, a_tier_setups, alts, on_chain, alerts_done, status from prep_entries order by date`,
  );
  console.log(`typed text: ${typed.length} entries, fingerprint ${createHash("sha256").update(JSON.stringify(typed.map((r) => Object.values(r)))).digest("hex").slice(0, 12)}`);
  const tzRow = await db.query.settings.findFirst({ where: eq(s.settings.key, "timezone") });
  const tz = (tzRow?.value as string) ?? getConfig().timezone;
  const today = localDateKey(Date.now(), tz);
  const rows = await db.select().from(s.prepEntries);
  const by = (st: string) => rows.filter((r) => r.status === st).length;
  console.log(`entries: ${rows.length} (not started ${by("not_started")}, in progress ${by("in_progress")}, done ${by("done")})`);
  console.log(`today (${tz}): ${rows.find((r) => r.date === today)?.status ?? "no entry"}`);
  console.log(`A Tier setups listed: ${rows.reduce((a, r) => a + bullets(r.aTierSetups).length, 0)} across ${rows.filter((r) => bullets(r.aTierSetups).length).length} days`);
  const rowTable = await db.all<{ name: string }>(sql`select name from sqlite_master where type = 'table' and name = 'prep_setups'`);
  if (rowTable.length) {
    const setups = await db.select().from(s.prepSetups);
    const live = setups.filter((r) => !r.deletedAt);
    const links = await db.select().from(s.prepSetupTrades);
    const [{ n }] = await db.select({ n: sql<number>`count(*)` }).from(s.tradeJournal).where(sql`${s.tradeJournal.prepSetupId} is not null`);
    console.log(
      `setup rows: ${live.length} across ${new Set(live.map((r) => r.date)).size} days (${setups.length - live.length} removed) · linked on the Prep page ${links.length} · picked on a trade ${Number(n)}`,
    );
    // what get_prep_for_post would return for the newest entry: its shape, and that nothing private is in it
    const newest = rows.map((r) => r.date).sort().at(-1);
    if (newest) {
      const { prepForPost } = await import("../src/server/mcp/journal");
      const out = await prepForPost(db, newest);
      const text = JSON.stringify(out);
      const ids = [
        ...(await db.select({ v: s.accounts.id }).from(s.accounts)),
        ...(await db.select({ v: s.wallets.address }).from(s.wallets)),
        ...(await db.select({ v: s.trades.id }).from(s.trades)),
      ];
      console.log(
        `post tool (newest entry): ${out.status}, ${out.sections.filter((x) => x.text).length} sections with text, ${out.a_tier_setups.length} setup rows (${out.a_tier_setups.filter((x) => x.active).length} active), ${out.unstructured_a_tier_lines?.length ?? 0} older text lines · ids or addresses in it: ${ids.some((x) => text.includes(x.v)) ? "✗ YES" : "✓ none"}`,
      );
    }
  } else console.log("setup rows: ✗ migration 0022 missing");
  console.log("\nRead-only. Never prints what you wrote.");
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
