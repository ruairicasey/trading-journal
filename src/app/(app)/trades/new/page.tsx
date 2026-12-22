import Link from "next/link";
import { notFound } from "next/navigation";
import { ManualTradeForm } from "@/components/trades/manual-trade-form";
import { getConfig } from "@/server/config";
import { getActiveScope, getSetting } from "@/server/db/queries/settings";

/** Add a trade by hand: the essentials here, then the full Edit form for the rest of the journal. */
export default async function NewTradePage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const sp = await searchParams;
  const { active: current, walletId, combined, accounts } = await getActiveScope();
  // Combined: you pick the account the trade goes into (the first one until you do)
  const want = Array.isArray(sp.account) ? sp.account[0] : sp.account;
  const active = combined ? (accounts.find((a) => a.id === want) ?? accounts[0] ?? null) : current;
  if (!active) notFound();
  const tz = await getSetting("timezone", getConfig().timezone);
  return (
    <div className="mx-auto max-w-[720px] space-y-7">
      <header className="flex flex-col gap-3">
        <Link href="/trades" className="link w-fit text-sm">
          All trades
        </Link>
        <div className="flex flex-col gap-1">
          <h1 className="text-22 font-semibold">Add trade</h1>
          <p className="text-muted-foreground text-13">
            For a trade sync can&apos;t see. It goes into {active.name}; you can add the setup, review and
            screenshots next.
            {walletId &&
              " Manual trades belong to no wallet, so with one wallet picked they show under All wallets."}
          </p>
        </div>
        {combined && (
          <div className="flex flex-wrap gap-2" role="group" aria-label="Account" data-testid="new-trade-account">
            {accounts.map((a) => (
              <Link
                key={a.id}
                href={`/trades/new?account=${encodeURIComponent(a.id)}`}
                aria-current={a.id === active.id ? "true" : undefined}
                className={
                  a.id === active.id
                    ? "bg-ink rounded-[9px] px-3 py-1.5 text-sm font-medium text-white"
                    : "bg-subtle hover:bg-hover text-ink rounded-[9px] px-3 py-1.5 text-sm"
                }
              >
                {a.name}
              </Link>
            ))}
          </div>
        )}
      </header>
      <ManualTradeForm key={active.id} tz={tz} accountId={active.id} cfd={active.type !== "crypto"} />
    </div>
  );
}
