/**
 * npm run debug:passkeys               — sign-in state in your local database
 * npm run debug:passkeys -- --remote   — same, against the deployed Turso database (.env.production.local)
 *
 * READ-ONLY. Whether migration 0023's tables exist, how many passkeys are live or removed, open sign-in challenges
 * and locked addresses. Never prints a credential id, key, challenge, name or address.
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
  const want = ["passkeys", "webauthn_challenges"];
  const missing = want.filter((t) => !names.includes(t));
  console.log(`migration 0023 tables: ${missing.length ? `✗ missing ${missing.join(", ")}` : "✓ both present"}`);
  if (missing.length) return;
  const now = Date.now();
  const keys = await db.select().from(s.passkeys);
  const live = keys.filter((k) => !k.removedAt);
  console.log(`passkeys: ${live.length} live (${live.filter((k) => k.backedUp).length} synced), ${keys.length - live.length} removed`);
  const ch = await db.select().from(s.webauthnChallenges);
  console.log(`open challenges: ${ch.filter((c) => c.expiresAt > now).length} (expired rows ${ch.filter((c) => c.expiresAt <= now).length})`);
  const att = await db.select().from(s.authAttempts);
  console.log(`rate-limit rows: ${att.length}, locked now: ${att.filter((a) => a.lockedUntil && a.lockedUntil > now).length}`);
  console.log("\nRead-only. No ids, keys, names or addresses in this output.");
}
main().catch((e) => {
  console.error(e instanceof Error ? e.message.split("\n")[0] : e);
  process.exit(1);
});
