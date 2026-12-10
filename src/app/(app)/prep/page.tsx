import Link from "next/link";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { TZDate } from "@date-fns/tz";
import { format } from "date-fns";
import { PrepEditor } from "@/components/prep/prep-editor";
import { StatusPill } from "@/components/prep/status-pill";
import { emptyPrep, isDate, shiftDate } from "@/lib/prep";
import { localDateKey } from "@/lib/periods";
import { cn } from "@/lib/utils";
import { getConfig } from "@/server/config";
import { getDb } from "@/server/db/client";
import { getSetting } from "@/server/db/queries/settings";
import { getPrep, listPrep, openTradesForPrep, previousPrep, setupLinks, tradesOnDay } from "@/server/prep/prep";
import { getActiveScope } from "@/server/db/queries/settings";
import { dayBoundsLocal } from "@/lib/periods";
import { fmtPrice, fmtSignedUsd, pnlClass } from "@/lib/format";
import { Direction } from "@/components/trades/direction";

type SP = Record<string, string | string[] | undefined>;
const label = (date: string, pattern = "EEE d MMM yyyy") => format(new TZDate(`${date}T12:00:00Z`, "UTC"), pattern);

/** Daily prep: one entry per local day (src/lib/prep.ts), today by default. */
export default async function PrepPage({ searchParams }: { searchParams: Promise<SP> }) {
  const sp = await searchParams;
  const tz = await getSetting("timezone", getConfig().timezone);
  const today = localDateKey(Date.now(), tz);
  const raw = Array.isArray(sp.date) ? sp.date[0] : sp.date;
  const date = isDate(raw) ? raw : today;
  const db = getDb();
  const { active, walletId } = await getActiveScope();
  const bounds = dayBoundsLocal(date, tz);
  const [entry, prev, list, dayTrades, open] = await Promise.all([
    getPrep(db, date),
    previousPrep(db, date),
    listPrep(db),
    active && bounds ? tradesOnDay(db, active.id, bounds.start, bounds.end, walletId) : Promise.resolve([]),
    openTradesForPrep(db),
  ]);
  // linking is for trades open now: those opened by the end of the day you're looking at
  const openThen = open.filter((x) => !bounds || (x.entryTime ?? 0) < bounds.end);
  const links = Object.fromEntries(await setupLinks(db, entry?.setups.map((r) => r.id) ?? [], open));
  const marked = { yes: dayTrades.filter((x) => x.inPrep === true).length, no: dayTrades.filter((x) => x.inPrep === false).length };
  const { date: _d, updatedAt: _u, ...draft } = entry ?? { date, updatedAt: null, ...emptyPrep() };
  void _d;
  void _u;
  const href = (d: string) => (d === today ? "/prep" : `/prep?date=${d}`);

  return (
    <div className="mx-auto max-w-[1180px] space-y-7">
      <header className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="text-22 font-semibold">Prep</h1>
          <p className="text-muted-foreground text-sm">Your daily BTC prep, one entry per day ({tz}).</p>
        </div>
        <nav className="flex items-center gap-1" aria-label="Prep day">
          <Link
            href={href(shiftDate(date, -1))}
            className="hover:bg-hover flex size-9 items-center justify-center rounded-md"
            aria-label="Previous day"
          >
            <ChevronLeft className="size-4" />
          </Link>
          <span className="min-w-36 text-center text-sm font-medium tabular-nums" data-testid="prep-date">
            {date === today ? `Today, ${label(date, "d MMM")}` : label(date)}
          </span>
          <Link
            href={href(shiftDate(date, 1))}
            className="hover:bg-hover flex size-9 items-center justify-center rounded-md"
            aria-label="Next day"
          >
            <ChevronRight className="size-4" />
          </Link>
          {date !== today && (
            <Link href="/prep" className="link ml-2 text-sm">
              Today
            </Link>
          )}
        </nav>
      </header>

      <div className="grid gap-x-12 gap-y-10 lg:grid-cols-[minmax(0,1fr)_260px]">
        <PrepEditor
          key={date}
          date={date}
          initial={draft}
          previous={prev ? { ...prev, label: label(prev.date, "d MMM") } : null}
          openTrades={openThen.map((x) => ({
            id: x.id,
            label: `${x.displayPair} ${x.direction} from ${fmtPrice(x.avgEntry)}`,
          }))}
          links={links}
        />

        <section aria-label="Trades this day" className="border-rule border-t pt-5 lg:col-start-1" data-testid="prep-trades">
          <h2 className="text-17 font-semibold tracking-[-0.01em]">Trades opened this day</h2>
          {dayTrades.length === 0 ? (
            <p className="text-muted-foreground mt-2 text-sm">None.</p>
          ) : (
            <>
              <p className="text-muted-foreground mt-1 text-sm">
                {marked.yes} in the prep, {marked.no} not in it
                {dayTrades.length - marked.yes - marked.no > 0 && `, ${dayTrades.length - marked.yes - marked.no} not marked`}.
                Mark each one on the trade.
              </p>
              <ul className="divide-rule mt-3 divide-y">
                {dayTrades.map((x) => (
                  <li key={x.id}>
                    <Link
                      href={`/trades/${x.id}`}
                      className="hover:bg-hover -mx-2 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md px-2 py-2.5 text-sm"
                    >
                      <span className="font-medium">{x.displayPair}</span>
                      <Direction dir={x.direction} />
                      <span
                        className={cn(
                          "min-w-0 flex-1 truncate",
                          x.inPrep === false ? "text-gold-ink" : x.inPrep ? "text-ink" : "text-muted-foreground",
                        )}
                      >
                        {x.inPrep === true ? (x.prepSetup ? `In the prep: ${x.prepSetup}` : "In the prep") : x.inPrep === false ? "Not in prep" : "Not marked"}
                      </span>
                      <span className={cn("money tabular-nums", x.status === "closed" && pnlClass(x.netPnl))}>
                        {x.status === "closed" ? fmtSignedUsd(x.netPnl) : x.status === "open" ? "Open" : "Planned"}
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
            </>
          )}
        </section>

        <aside aria-label="Past entries" className="border-rule border-t pt-5 lg:col-start-2 lg:row-span-2 lg:row-start-1 lg:border-t-0 lg:pt-0">
          <h2 className="text-17 mb-3 font-semibold tracking-[-0.01em]">Past entries</h2>
          {list.length === 0 ? (
            <p className="text-muted-foreground text-sm">None yet. Today&apos;s will be the first.</p>
          ) : (
            <ul className="divide-rule divide-y" data-testid="prep-list">
              {list.map((e) => {
                const n = e.setupCount;
                return (
                  <li key={e.date}>
                    <Link
                      href={href(e.date)}
                      className={cn(
                        "hover:bg-hover -mx-2 flex items-center justify-between gap-3 rounded-md px-2 py-2.5 text-sm",
                        e.date === date && "bg-subtle",
                      )}
                      aria-current={e.date === date ? "page" : undefined}
                    >
                      <span className="flex flex-col">
                        <span className="tabular-nums">{label(e.date, "EEE d MMM")}</span>
                        <span className="text-muted-foreground text-xs">
                          {n === 0 ? "No A Tier setups" : `${n} A Tier setup${n === 1 ? "" : "s"}`}
                        </span>
                      </span>
                      <StatusPill status={e.status} />
                    </Link>
                  </li>
                );
              })}
            </ul>
          )}
        </aside>
      </div>
    </div>
  );
}
