"use client";

import { useCallback, useEffect, useRef, useState, useTransition } from "react";
import { AlertCircle, Check, Copy, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Textarea } from "@/components/ui/textarea";
import { Segmented } from "@/components/trade-form/fields";
import {
  ALERTS_LABEL,
  copyFrom,
  MAX_SECTION_CHARS,
  hasContent,
  PREP_SECTIONS,
  PREP_STATUS_LABEL,
  PREP_STATUSES,
  type PrepDraft,
  type PrepSectionKey,
} from "@/lib/prep";
import { cn } from "@/lib/utils";
import { savePrepAction } from "@/app/(app)/prep/actions";

const AUTOSAVE_MS = 1200;
type Status = { kind: "idle" } | { kind: "saving" } | { kind: "saved"; at: number } | { kind: "error"; message: string };

/**
 * One day's prep. Autosaves a moment after you stop typing (⌘S saves now). Nothing is stored for a day until you
 * write something. Typing into a "Not started" day moves it to "In progress"; Done is yours to set.
 */
export function PrepEditor({
  date,
  initial,
  previous,
}: {
  date: string;
  initial: PrepDraft;
  previous: (PrepDraft & { date: string; label: string }) | null;
}) {
  const [draft, setDraft] = useState<PrepDraft>(initial);
  const [status, setStatus] = useState<Status>({ kind: "idle" });
  // what the server holds as far as this page knows: sent as the base, so only fields changed since are written
  const saved = useRef(JSON.stringify(initial));
  // a body the server refused or couldn't take: not retried on its own until you change something (or press ⌘S)
  const failed = useRef<string | null>(null);
  const latest = useRef(saved.current);
  const inFlight = useRef(false);
  const [, start] = useTransition();
  const json = JSON.stringify(draft);
  latest.current = json;
  const dirty = json !== saved.current;

  const save = useCallback(() => {
    if (inFlight.current || json === saved.current) return;
    const body = json;
    const base = saved.current;
    inFlight.current = true;
    setStatus({ kind: "saving" });
    start(async () => {
      try {
        const res = await savePrepAction(date, JSON.parse(body), JSON.parse(base));
        if (res.ok) {
          saved.current = body;
          failed.current = null;
          setStatus({ kind: "saved", at: res.savedAt });
        } else {
          failed.current = body;
          setStatus({ kind: "error", message: res.error });
        }
      } catch {
        failed.current = body;
        setStatus({ kind: "error", message: "Not saved: check your connection" });
      } finally {
        inFlight.current = false;
      }
    });
  }, [date, json]);

  // autosave; re-arms after a save that finished while you kept typing, but never retries a refused body on its own
  useEffect(() => {
    if (!dirty || status.kind === "saving" || json === failed.current) return;
    const t = setTimeout(save, AUTOSAVE_MS);
    return () => clearTimeout(t);
  }, [dirty, json, save, status.kind]);

  // the page being hidden (app switch on a phone): save now through the normal path, which only counts it saved
  // once the server says so and shows the error otherwise
  const saveRef = useRef(save);
  saveRef.current = save;
  useEffect(() => {
    const onHide = () => {
      if (document.visibilityState === "hidden" && latest.current !== failed.current) saveRef.current();
    };
    document.addEventListener("visibilitychange", onHide);
    return () => document.removeEventListener("visibilitychange", onHide);
  }, []);

  // leaving the day (another day, another page) or the page going away: the editor is gone, so send what's pending
  // straight away (best effort) rather than waiting for the timer, which would be cancelled
  useEffect(() => {
    const flush = () => {
      const body = latest.current;
      if (body === saved.current || body === failed.current) return;
      const base = saved.current;
      saved.current = body;
      void savePrepAction(date, JSON.parse(body), JSON.parse(base)).catch(() => undefined);
    };
    window.addEventListener("pagehide", flush);
    return () => {
      window.removeEventListener("pagehide", flush);
      flush();
    };
  }, [date]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
        e.preventDefault();
        failed.current = null;
        save();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [save]);

  useEffect(() => {
    if (!dirty) return;
    const onUnload = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", onUnload);
    return () => window.removeEventListener("beforeunload", onUnload);
  }, [dirty]);

  const setSection = (k: PrepSectionKey, v: string) =>
    setDraft((d) => ({ ...d, [k]: v, status: d.status === "not_started" && v.trim() ? "in_progress" : d.status }));

  const copyPrevious = () => {
    if (!previous) return;
    if (hasContent(draft) && !window.confirm(`Replace this day's prep with ${previous.label}'s?`)) return;
    setDraft(copyFrom(previous));
  };

  const field = (s: (typeof PREP_SECTIONS)[number]) => (
    <div key={s.key} className="grid gap-1.5">
      <label htmlFor={`prep-${s.key}`} className="text-15 font-medium">
        {s.label}
      </label>
      <Textarea
        id={`prep-${s.key}`}
        value={draft[s.key]}
        onChange={(e) => setSection(s.key, e.target.value)}
        rows={Math.max(3, draft[s.key].split("\n").length + 1)}
        placeholder="One point per line"
        maxLength={MAX_SECTION_CHARS}
        className="text-base leading-relaxed sm:text-sm"
      />
    </div>
  );

  return (
    <div className="flex min-w-0 flex-col gap-7" data-testid="prep-editor">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Segmented
          aria-label="Prep status"
          value={draft.status}
          onChange={(v) => v && setDraft((d) => ({ ...d, status: v }))}
          options={PREP_STATUSES.map((k) => ({
            value: k,
            label: PREP_STATUS_LABEL[k],
            className: k === "done" ? "text-profit" : k === "in_progress" ? "text-gold-ink" : undefined,
          }))}
        />
        <div className="flex min-w-0 flex-wrap items-center gap-3">
          <SaveState status={status} dirty={dirty} />
          {previous && (
            <Button type="button" variant="outline" size="sm" onClick={copyPrevious} data-testid="prep-copy">
              <Copy className="size-3.5" /> Copy {previous.label}
            </Button>
          )}
        </div>
      </div>

      <section className="border-rule flex flex-col gap-5 border-t pt-5" aria-labelledby="prep-btc">
        <h2 id="prep-btc" className="text-22 font-semibold">
          BTC
        </h2>
        {PREP_SECTIONS.filter((s) => s.group === "BTC").map(field)}
      </section>

      {PREP_SECTIONS.filter((s) => s.group === null).map((s) => (
        <section key={s.key} className="border-rule border-t pt-5">
          {field(s)}
        </section>
      ))}

      <label className="border-rule flex min-h-11 cursor-pointer items-center gap-3 border-t pt-5 text-base sm:text-sm">
        <Checkbox
          checked={draft.alertsDone}
          onCheckedChange={(v) => setDraft((d) => ({ ...d, alertsDone: v === true }))}
          aria-label={ALERTS_LABEL}
          className="size-5"
        />
        {ALERTS_LABEL}
      </label>
    </div>
  );
}

function SaveState({ status, dirty }: { status: Status; dirty: boolean }) {
  const base = "flex items-center gap-1.5 text-xs";
  if (status.kind === "saving")
    return (
      <span className={cn(base, "text-muted-foreground")} data-testid="prep-save-status">
        <Loader2 className="size-3.5 animate-spin" /> Saving
      </span>
    );
  if (status.kind === "error")
    return (
      <span className={cn(base, "text-destructive min-w-0 break-words")} data-testid="prep-save-status" role="alert">
        <AlertCircle className="size-3.5 shrink-0" /> {status.message}
      </span>
    );
  if (dirty)
    return (
      <span className={cn(base, "text-gold-ink")} data-testid="prep-save-status">
        Unsaved
      </span>
    );
  return (
    <span className={cn(base, "text-muted-foreground")} data-testid="prep-save-status">
      {status.kind === "saved" && <Check className="size-3.5" />}
      {status.kind === "saved"
        ? `Saved ${new Date(status.at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`
        : ""}
    </span>
  );
}
