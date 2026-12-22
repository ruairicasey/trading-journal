"use server";

import { undoScreenshotWrite } from "@/server/mcp/screenshots";
import { getStorage } from "@/server/storage";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { getDb } from "@/server/db/client";
import { revokeClient } from "@/server/mcp/oauth";
import { ToolError, undoWrite } from "@/server/mcp/journal";

/** Disconnect a Claude client: its tokens stop working at once. */
export async function disconnectClaudeAction(clientId: string) {
  const id = z.string().min(1).max(100).parse(clientId);
  await revokeClient(getDb(), id);
  revalidatePath("/settings/claude");
}

/** Undo one write the connector made (fields changed again since are left alone). */
export async function undoClaudeWriteAction(writeId: string): Promise<{ ok: true; restored: string[]; leftAlone: string[] } | { ok: false; error: string }> {
  const id = z.string().min(1).max(64).parse(writeId);
  try {
    const db = getDb();
    const r = await undoWrite(db, null, id, Date.now(), (w) => undoScreenshotWrite(db, w, getStorage()));
    revalidatePath("/settings/claude");
    return { ok: true, restored: r.restored, leftAlone: r.left_alone };
  } catch (e) {
    return { ok: false, error: e instanceof ToolError ? e.message : "Could not undo" };
  }
}
