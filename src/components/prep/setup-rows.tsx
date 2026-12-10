"use client";

import { useState, useTransition } from "react";
import { ArrowDown, ArrowUp, Plus, X } from "lucide-react";
import { nanoid } from "nanoid";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Segmented } from "@/components/trade-form/fields";
import { isBlankSetup, MAX_LEVEL_CHARS, MAX_SETUP_NOTES_CHARS, MAX_SETUPS, type SetupRow } from "@/lib/prep";
import { cn } from "@/lib/utils";
import { linkSetupTradeAction } from "@/app/(app)/prep/actions";

/** with more open trades than this, only the linked ones show until you ask for the rest */
const CHIPS_SHOWN = 3;

export type OpenTradeChip = { id: string; label: string };
/** per setup id: trades whose own "In the prep" pick is this setup, and trades linked here */
export type SetupLinks = Record<string, { picked: string[]; linked: string[] }>;

/**
 * The day's A Tier Setups as rows: level or zone, direction, notes. Order matters (it's the order they're read out in).
 * An open trade can be tapped onto a saved setup, including one held from an earlier day; that only writes the link.
 */
export function SetupRows({
  rows,
  onChange,
  openTrades,
  links,
  savedIds,
}: {
  rows: SetupRow[];
  onChange: (rows: SetupRow[]) => void;
  openTrades: OpenTradeChip[];
  links: SetupLinks;
  /** setups the server has: only those can be linked */
  savedIds: Set<string>;
}) {
  const [pending, start] = useTransition();
  const [expanded, setExpanded] = useState<string | null>(null);
  const set = (i: number, p: Partial<SetupRow>) => onChange(rows.map((r, k) => (k === i ? { ...r, ...p } : r)));
  const move = (i: number, by: number) => {
    const next = [...rows];
    const [r] = next.splice(i, 1);
    next.splice(i + by, 0, r);
    onChange(next);
  };
  const remove = (i: number) => {
    if (!isBlankSetup(rows[i]) && !window.confirm("Remove this setup?")) return;
    onChange(rows.filter((_, k) => k !== i));
  };
  const toggle = (setupId: string, tradeId: string, on: boolean) =>
    start(async () => {
      const r = await linkSetupTradeAction(setupId, tradeId, on);
      if (!r.ok) toast.error(r.error);
    });

  return (
    <div className="grid gap-3" role="group" aria-labelledby="prep-setups-title" data-testid="prep-setups">
      <h3 id="prep-setups-title" className="text-15 font-medium">
        A Tier Setups
      </h3>
      {rows.length > 0 && (
        <ol className="grid gap-3">
          {rows.map((r, i) => {
            const name = `Setup ${i + 1}`;
            const l = links[r.id] ?? { picked: [], linked: [] };
            const saved = savedIds.has(r.id);
            const isOn = (id: string) => l.picked.includes(id) || l.linked.includes(id);
            const all = openTrades.length <= CHIPS_SHOWN || expanded === r.id;
            const chips = all ? openTrades : openTrades.filter((t) => isOn(t.id));
            return (
              <li key={r.id} className="border-rule grid gap-2.5 rounded-[10px] border p-3" data-testid="setup-row">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-muted-foreground text-13">{name}</span>
                  <span className="flex">
                    <IconButton label={`Move ${name} up`} disabled={i === 0} onClick={() => move(i, -1)}>
                      <ArrowUp className="size-4" />
                    </IconButton>
                    <IconButton label={`Move ${name} down`} disabled={i === rows.length - 1} onClick={() => move(i, 1)}>
                      <ArrowDown className="size-4" />
                    </IconButton>
                    <IconButton label={`Remove ${name}`} onClick={() => remove(i)}>
                      <X className="size-4" />
                    </IconButton>
                  </span>
                </div>
                <div className="flex flex-wrap items-center gap-2.5">
                  <Input
                    aria-label={`${name} level or zone`}
                    placeholder="Level or zone"
                    value={r.level}
                    maxLength={MAX_LEVEL_CHARS}
                    onChange={(e) => set(i, { level: e.target.value })}
                    className="min-w-40 flex-1 text-base sm:text-sm"
                  />
                  <Segmented
                    aria-label={`${name} direction`}
                    value={r.direction}
                    onChange={(direction) => set(i, { direction })}
                    options={[
                      { value: "long", label: "Long" },
                      { value: "short", label: "Short" },
                    ]}
                  />
                </div>
                <Textarea
                  aria-label={`${name} notes`}
                  placeholder="Confluence or how you'll manage it, one point per line"
                  value={r.notes}
                  maxLength={MAX_SETUP_NOTES_CHARS}
                  rows={Math.max(2, r.notes.split("\n").length)}
                  onChange={(e) => set(i, { notes: e.target.value })}
                  className="text-base leading-relaxed sm:text-sm"
                />
                {openTrades.length > 0 && (
                  <div role="group" aria-label={`${name} open trades`} className="flex flex-wrap items-center gap-1.5">
                    <span className="text-muted-foreground text-xs">
                      {saved ? "Open trade on this setup:" : "Open trades can be linked once this is saved."}
                    </span>
                    {saved &&
                      chips.map((t) => {
                        const picked = l.picked.includes(t.id);
                        const on = isOn(t.id);
                        return (
                          <button
                            key={t.id}
                            type="button"
                            aria-pressed={on}
                            disabled={pending || picked}
                            title={picked ? "Picked on the trade itself: change it there" : undefined}
                            onClick={() => toggle(r.id, t.id, !on)}
                            className={cn(
                              "min-h-8 rounded-md border px-2.5 py-1 text-xs transition-colors",
                              on
                                ? "border-primary bg-primary text-primary-foreground"
                                : "text-muted-foreground hover:text-foreground",
                            )}
                          >
                            {t.label}
                          </button>
                        );
                      })}
                    {saved && openTrades.length > CHIPS_SHOWN && (
                      <button
                        type="button"
                        aria-expanded={all}
                        className="link min-h-8 px-1 text-xs"
                        onClick={() => setExpanded(all ? null : r.id)}
                      >
                        {all ? "Done" : "Link an open trade"}
                      </button>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ol>
      )}
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="min-h-9 justify-self-start"
        disabled={rows.length >= MAX_SETUPS}
        onClick={() => onChange([...rows, { id: nanoid(), level: "", direction: null, notes: "" }])}
      >
        <Plus className="size-3.5" /> Add setup
      </Button>
    </div>
  );
}

function IconButton({
  label,
  disabled,
  onClick,
  children,
}: {
  label: string;
  disabled?: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <Button type="button" variant="ghost" size="icon" className="size-9" aria-label={label} disabled={disabled} onClick={onClick}>
      {children}
    </Button>
  );
}
