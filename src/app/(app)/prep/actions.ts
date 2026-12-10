"use server";

import { revalidatePath } from "next/cache";
import { getDb } from "@/server/db/client";
import { z } from "zod";
import { linkSetupTrade, savePrep, type PrepSaveResult } from "@/server/prep/prep";

/** Save one day's prep (create or replace). */
export async function savePrepAction(date: string, input: unknown, base?: unknown): Promise<PrepSaveResult> {
  const res = await savePrep(getDb(), String(date), input, base);
  if (res.ok) {
    revalidatePath("/prep");
    revalidatePath("/dashboard");
  }
  return res;
}

const linkId = z.string().min(1).max(64);
/** Link an open trade to one of the day's setups, or take it off. */
export async function linkSetupTradeAction(setupId: string, tradeId: string, on: boolean) {
  const a = linkId.safeParse(setupId);
  const b = linkId.safeParse(tradeId);
  if (!a.success || !b.success) return { ok: false as const, error: "Invalid setup or trade" };
  const res = await linkSetupTrade(getDb(), a.data, b.data, on === true);
  if (res.ok) revalidatePath("/prep");
  return res;
}
