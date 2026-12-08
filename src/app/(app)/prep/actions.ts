"use server";

import { revalidatePath } from "next/cache";
import { getDb } from "@/server/db/client";
import { savePrep, type PrepSaveResult } from "@/server/prep/prep";

/** Save one day's prep (create or replace). */
export async function savePrepAction(date: string, input: unknown, base?: unknown): Promise<PrepSaveResult> {
  const res = await savePrep(getDb(), String(date), input, base);
  if (res.ok) {
    revalidatePath("/prep");
    revalidatePath("/dashboard");
  }
  return res;
}
