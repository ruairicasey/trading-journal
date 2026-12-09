/** Read or write the SYNTHETIC demo database from a test. Retries while the dev server holds a write lock. */
import { createClient, type InValue } from "@libsql/client";
import { DEMO_DB_FILE } from "../../../scripts/demo-env";

export async function sql(q: string, args: InValue[] = []) {
  for (let attempt = 0; ; attempt++) {
    const db = createClient({ url: `file:${DEMO_DB_FILE}` });
    try {
      return (await db.execute({ sql: q, args })).rows;
    } catch (e) {
      const busy = String((e as { code?: string }).code ?? e).includes("SQLITE_BUSY");
      if (!busy || attempt >= 20) throw e;
      await new Promise((r) => setTimeout(r, 250));
    } finally {
      db.close();
    }
  }
}
