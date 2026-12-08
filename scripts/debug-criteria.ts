/**
 * npm run debug:criteria               — your system's criteria (Phase 4) over your local database
 * npm run debug:criteria -- --remote   — same, against the deployed Turso database (.env.production.local)
 *
 * READ-ONLY. For every account, since start and all time: how many closed trades have each field answered, the
 * Analytics breakdowns' bucket counts (A Tier criteria count, trade type, reacting/predicting, order type, 2R minimum,
 * stop set, sizing, rules broken), and a check that each single-answer breakdown adds up to the period in count and
 * net. Counts and percentages only: never an address or a $ amount. Counts every wallet ("All wallets").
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
  const { analyticsTrades } = await import("../src/server/db/queries/analytics");
  const { setupBreakdowns } = await import("../src/lib/analytics/setup");
  const { riskBreakdowns } = await import("../src/lib/analytics/risk");
  const { fromFloor } = await import("../src/lib/journal-start");
  const { BE_TRIGGER_R, beMissed, GAVE_BACK_R, gaveBack } = await import("../src/lib/breakeven");
  const { outcomeOf } = await import("../src/lib/outcome");
  const db = getDb();
  const pct = (x: number, of: number) => (of === 0 ? "—" : `${((x / of) * 100).toFixed(1)}%`);

  const cols = await db.all<{ name: string }>(sql`select name from pragma_table_info('trade_journal')`);
  const want = ["a_tier_criteria", "trade_style", "entry_approach", "order_type", "rules_broken", "two_r_ok", "stop_set", "sizing_ok"];
  const missing = want.filter((c) => !cols.some((x) => x.name === c));
  console.log(`migration 0017 columns: ${missing.length ? `✗ missing ${missing.join(", ")}` : "✓ all 8 present"}`);

  for (const [ai, acc] of (await db.select().from(s.accounts)).entries()) {
    const all = await analyticsTrades(db, acc.id);
    for (const period of ["start", "all"] as const) {
      if (period === "start" && acc.journalStart === null) continue;
      const trades = period === "start" ? fromFloor(all, acc.journalStart) : all;
      if (!trades.length) continue;
      const net = trades.reduce((a, t) => a + t.netPnl, 0);
      const answered = (f: (t: (typeof trades)[number]) => boolean) => `${trades.filter(f).length}`;
      console.log(`\naccount ${ai + 1} · ${period === "start" ? "since start" : "all time"}: ${trades.length} closed trades`);
      console.log(
        `  answered: criteria ${answered((t) => !!t.aTierCriteria?.length)}, trade type ${answered((t) => !!t.tradeStyle)}, reacting/predicting ${answered((t) => !!t.entryApproach)}, rules broken ${answered((t) => !!t.rulesBroken?.length)}, sizing ${answered((t) => t.sizingOk != null)}`,
      );
      const setup = setupBreakdowns(trades, { minN: 1 });
      const risk = riskBreakdowns(trades, { minN: 1 }).breakdowns;
      const single = {
        "setup tier": setup.tier,
        "in the prep": setup["in-prep"],
        "A Tier count": setup["a-tier-count"],
        "trade type": setup.style,
        "reacting/predicting": setup.approach,
        "order type": setup["order-type"],
        "2R minimum": risk["two-r"],
        "stop set": risk["stop-set"],
        sizing: risk.sizing,
      };
      for (const [name, bd] of Object.entries(single)) {
        const n = bd.buckets.reduce((a, b) => a + b.n, 0);
        const sum = bd.buckets.reduce((a, b) => a + b.net, 0);
        const ok = n === trades.length && Math.abs(sum - net) < 0.005;
        console.log(
          `  ${name.padEnd(20)} ${bd.buckets.map((b) => `${b.label} ${b.n} (${pct(b.n, trades.length)})`).join(" · ")}  adds up ${ok ? "✓" : "✗"}`,
        );
      }
      const withMax = trades.filter((t) => t.maxRReached != null);
      const reached = withMax.filter((t) => t.maxRReached! >= BE_TRIGGER_R);
      console.log(
        `  breakeven rule       max R recorded ${withMax.length} · reached ${BE_TRIGGER_R}R+ ${reached.length} (with a stop ${reached.filter((t) => t.stopAtBE != null).length}, stop at BE or better ${reached.filter((t) => t.stopAtBE).length}) · missed BE ${trades.filter((t) => beMissed(t.maxRReached, t.stopAtBE)).length} · ${GAVE_BACK_R}R+ then a loss ${trades.filter((t) => gaveBack(t.maxRReached, outcomeOf(t.netPnl, t.notionalUsd), t.stopAtBE)).length}`,
      );
      const broke = risk["rule-broken"];
      console.log(`  ${"rules broken".padEnd(20)} ${broke.buckets.map((b) => `${b.label} ${b.n}`).join(" · ")} (a trade counts once per rule)`);
    }
  }
  console.log("\nRead-only. No addresses or amounts in this output.");
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
});
