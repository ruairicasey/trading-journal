"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { getDb } from "@/server/db/client";
import { PasskeyError, removePasskey, renamePasskey } from "@/server/auth/passkeys";

const id = z.string().min(1).max(1024);

export async function renamePasskeyAction(passkeyId: string, name: string) {
  try {
    await renamePasskey(getDb(), id.parse(passkeyId), name);
    revalidatePath("/settings/sign-in");
    return { ok: true as const };
  } catch (e) {
    return { ok: false as const, error: e instanceof PasskeyError ? e.message : "Couldn't rename it" };
  }
}

/** Remove a passkey: that device can't sign in with it any more (the password and other passkeys still work). */
export async function removePasskeyAction(passkeyId: string) {
  await removePasskey(getDb(), id.parse(passkeyId));
  console.info("passkey removed");
  revalidatePath("/settings/sign-in");
}
