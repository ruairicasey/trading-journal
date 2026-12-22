import { desc, inArray, isNull } from "drizzle-orm";
import { ClaudeSettings } from "@/components/settings/claude-settings";
import { getConfig } from "@/server/config";
import { getDb } from "@/server/db/client";
import { getSetting } from "@/server/db/queries/settings";
import * as s from "@/server/db/schema";
import { mcpEnabled } from "@/server/mcp/oauth";
import { nudgeStatus } from "@/server/mcp/nudge";
import { headers } from "next/headers";

export const dynamic = "force-dynamic";

const FIELD: Record<string, string> = {
  aTierCriteria: "A Tier Criteria",
  traderIds: "traders",
  entryTriggerId: "entry trigger",
  setupStyleId: "trade style",
  fibLevelId: "fib level",
  tradeStyle: "trade type",
  entryApproach: "reacting or predicting",
  inPrep: "in the prep",
  prepSetup: "prep setup",
  prepSetupId: "prep setup",
  addRestAt: "add the rest at",
  setups: "A Tier setup rows",
  rulesBroken: "rules broken",
  sizingOk: "sizing",
  maxRReached: "max R reached",
  grade: "grade",
  emotionBeforeId: "emotion before",
  emotionAfterId: "emotion after",
  exitReasonId: "exit reason",
  mistakes: "mistakes",
  rationale: "rationale",
  postNotes: "notes",
  reviewedAt: "reviewed",
  status: "status",
  alertsDone: "alerts + journal",
  htfVwap: "HTF VWAP",
  mtfVwap: "MTF VWAP",
  htfRange: "HTF range levels",
  flow: "flow",
  aTierSetups: "A Tier Setups",
  alts: "alts / TradFi",
  onChain: "on chain",
};

/** Settings → Claude: the connector's status, the connected Claude clients and the writes it made (with undo). */
export default async function ClaudeSettingsPage() {
  const db = getDb();
  const h = await headers();
  const host = h.get("x-forwarded-host") ?? h.get("host") ?? "";
  const proto = h.get("x-forwarded-proto") ?? (host.startsWith("localhost") || host.startsWith("127.") ? "http" : "https");
  const [clients, writes, tz, nudges] = await Promise.all([
    db.select().from(s.oauthClients).where(isNull(s.oauthClients.revokedAt)).orderBy(desc(s.oauthClients.createdAt)),
    db.select().from(s.mcpWrites).orderBy(desc(s.mcpWrites.at)).limit(30),
    getSetting("timezone", getConfig().timezone),
    nudgeStatus(db),
  ]);
  const tradeOf = (w: (typeof writes)[number]) => (w.kind === "screenshot" ? String(w.after.tradeId ?? "") : w.target);
  const tradeIds = writes.filter((w) => w.kind !== "prep").map(tradeOf).filter(Boolean);
  const pairs = new Map(
    tradeIds.length
      ? (await db.select({ id: s.trades.id, pair: s.trades.displayPair }).from(s.trades).where(inArray(s.trades.id, tradeIds))).map((r) => [r.id, r.pair])
      : [],
  );
  return (
    <ClaudeSettings
      enabled={mcpEnabled()}
      url={host ? `${proto}://${host}/api/mcp` : "/api/mcp"}
      tz={tz}
      nudges={nudges}
      clients={clients
        .filter((c) => c.approvedAt)
        .map((c) => ({ id: c.id, name: c.name, approvedAt: c.approvedAt!, lastUsedAt: c.lastUsedAt }))}
      writes={writes.map((w) => ({
        id: w.id,
        at: w.at,
        what:
          w.kind === "trade"
            ? `${pairs.get(w.target) ?? "Trade"} journal`
            : w.kind === "screenshot"
              ? `${pairs.get(tradeOf(w)) ?? "Trade"} screenshot`
              : `Prep ${w.target}`,
        href: w.kind === "prep" ? `/prep?date=${w.target}` : `/trades/${tradeOf(w)}`,
        fields:
          w.kind === "screenshot"
            ? [w.after.removed === true ? "removed" : "attached"]
            : [...new Set(Object.keys(w.after).filter((k) => k !== "setupOrder").map((k) => FIELD[k] ?? k))],
        undone: w.undoneAt !== null,
      }))}
    />
  );
}
