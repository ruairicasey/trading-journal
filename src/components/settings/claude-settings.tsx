"use client";

import Link from "next/link";
import { useState, useTransition } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { fmtDateTime } from "@/lib/format";
import { disconnectClaudeAction, undoClaudeWriteAction } from "@/app/(app)/settings/claude/actions";

type Props = {
  enabled: boolean;
  url: string;
  tz: string;
  clients: { id: string; name: string; approvedAt: number; lastUsedAt: number | null }[];
  writes: { id: string; at: number; what: string; href: string; fields: string[]; undone: boolean }[];
  nudges: { since: number; notified: number; skipped: number; answered: number } | null;
};

export function ClaudeSettings({ enabled, url, tz, clients, writes, nudges }: Props) {
  const [pending, start] = useTransition();
  const [confirm, setConfirm] = useState<string | null>(null);
  return (
    <div className="flex max-w-2xl flex-col gap-8">
      <section className="flex flex-col gap-2">
        <h2 className="text-17 font-semibold">Claude connector</h2>
        <p className="text-ink-2 text-sm">
          Journal by chat or voice in the Claude app: say &quot;journal my trades&quot; and Claude walks you through each
          trade that isn&apos;t journaled yet. It can read your trades and prep and write only your journal answers and
          prep. Every write is listed below and can be undone.
        </p>
        {enabled ? (
          <>
            <p className="text-sm">
              On. In Claude: Settings → Connectors → Add custom connector, and paste:
            </p>
            <code className="bg-subtle block rounded-md px-3 py-2 text-sm break-all" data-testid="mcp-url">
              {url}
            </code>
          </>
        ) : (
          <p className="text-muted-foreground text-sm" data-testid="mcp-off">
            Off. To turn it on, set MCP_ENABLED=true in your host&apos;s environment and redeploy.
          </p>
        )}
      </section>

      <section className="flex flex-col gap-3">
        <h2 className="text-17 font-semibold">Connected</h2>
        {clients.length === 0 ? (
          <p className="text-muted-foreground text-sm">Nothing connected.</p>
        ) : (
          <ul className="divide-rule divide-y" data-testid="mcp-clients">
            {clients.map((c) => (
              <li key={c.id} className="flex flex-wrap items-center justify-between gap-3 py-3 text-sm">
                <span className="flex flex-col">
                  <span className="font-medium">{c.name}</span>
                  <span className="text-muted-foreground text-xs">
                    Connected {fmtDateTime(c.approvedAt, tz)}
                    {c.lastUsedAt ? `, last used ${fmtDateTime(c.lastUsedAt, tz)}` : ""}
                  </span>
                </span>
                {confirm === c.id ? (
                  <span className="flex gap-2">
                    <Button
                      size="sm"
                      variant="destructive"
                      disabled={pending}
                      onClick={() =>
                        start(async () => {
                          await disconnectClaudeAction(c.id);
                          setConfirm(null);
                          toast.success("Disconnected");
                        })
                      }
                    >
                      Disconnect
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => setConfirm(null)}>
                      Cancel
                    </Button>
                  </span>
                ) : (
                  <Button size="sm" variant="outline" onClick={() => setConfirm(c.id)}>
                    Disconnect
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>

      <section className="flex flex-col gap-2" data-testid="nudges">
        <h2 className="text-17 font-semibold">Journaling nudges</h2>
        <p className="text-ink-2 text-sm">
          A scheduled check in your Claude chat tells you about new trades that need journaling. Only trades closed
          after the first check are included; older ones are never nudged.
        </p>
        {nudges ? (
          <p className="text-sm">
            Since {fmtDateTime(nudges.since, tz)}: {nudges.notified} told about, {nudges.skipped} skipped,{" "}
            {nudges.answered} answered.
          </p>
        ) : (
          <p className="text-muted-foreground text-sm">Not started: the first check from your chat starts them.</p>
        )}
      </section>

      <section className="flex flex-col gap-3">
        <h2 className="text-17 font-semibold">Recent writes</h2>
        {writes.length === 0 ? (
          <p className="text-muted-foreground text-sm">None yet.</p>
        ) : (
          <ul className="divide-rule divide-y" data-testid="mcp-writes">
            {writes.map((w) => (
              <li key={w.id} className="flex flex-wrap items-center justify-between gap-3 py-3 text-sm">
                <span className="flex min-w-0 flex-col">
                  <Link href={w.href} className="link font-medium">
                    {w.what}
                  </Link>
                  <span className="text-muted-foreground text-xs">
                    {fmtDateTime(w.at, tz)}: {w.fields.join(", ")}
                  </span>
                </span>
                {w.undone ? (
                  <span className="text-muted-foreground text-xs">Undone</span>
                ) : (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={pending}
                    onClick={() =>
                      start(async () => {
                        const r = await undoClaudeWriteAction(w.id);
                        if (!r.ok) toast.error(r.error);
                        else if (r.leftAlone.length) toast.success(`Undone, except ${r.leftAlone.join(", ")} (changed since)`);
                        else toast.success("Undone");
                      })
                    }
                  >
                    Undo
                  </Button>
                )}
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
