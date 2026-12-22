"use server";

import { revalidatePath } from "next/cache";
import { getDb } from "@/server/db/client";
import { getActiveAccount } from "@/server/db/queries/settings";
import { createManualTrade, type CreateResult } from "@/server/trades/manual";

/**
 * accountId: the account the page named; if you switched account in another tab since, nothing is created. In
 * Combined the page names the account you picked, which must be one of your live accounts.
 */
export async function createManualTradeAction(accountId: string, input: unknown): Promise<CreateResult> {
  const { accounts, active, combined } = await getActiveAccount();
  const target = combined ? accounts.find((a) => a.id === accountId) : active;
  if (!target) return { ok: false, errors: { form: combined ? "Pick an account" : "No account" } };
  if (target.id !== accountId)
    return { ok: false, errors: { form: "You switched account since this page opened. Reload it first." } };
  const res = await createManualTrade(getDb(), target.id, input);
  if (res.ok) {
    revalidatePath("/trades");
    revalidatePath("/dashboard");
    revalidatePath("/analytics");
  }
  return res;
}
