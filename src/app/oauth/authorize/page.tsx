import { notFound } from "next/navigation";
import { Logo } from "@/components/shell/logo";
import { getDb } from "@/server/db/client";
import { checkAuthorize, mcpEnabled } from "@/server/mcp/oauth";

export const dynamic = "force-dynamic";
export const metadata = { title: "Connect Claude to your journal" };

type SP = Record<string, string | string[] | undefined>;

/**
 * Consent screen for the Claude connector. Behind the journal login (middleware sends you to /login first), so only
 * the owner can approve. Approving lets that Claude client read the journal and write journal answers and prep.
 */
export default async function AuthorizePage({ searchParams }: { searchParams: Promise<SP> }) {
  if (!mcpEnabled()) notFound();
  const sp = Object.fromEntries(Object.entries(await searchParams).map(([k, v]) => [k, Array.isArray(v) ? v[0] : v]));
  const ok = await checkAuthorize(getDb(), sp);
  return (
    <main className="bg-ground grid min-h-screen place-items-center p-4">
      <div className="bg-sheet w-full max-w-sm rounded-xl p-6 shadow-sm">
        <Logo />
        {!ok ? (
          <p className="text-13 mt-6" role="alert">
            This connection request isn&apos;t valid. Start again from Claude&apos;s connector settings.
          </p>
        ) : (
          <form method="post" action="/api/oauth/approve" className="mt-6 flex flex-col gap-4">
            <h1 className="text-17 font-semibold">Connect {ok.client.name} to your journal?</h1>
            <ul className="text-ink-2 text-13 list-disc space-y-1 pl-5">
              <li>Read your trades, journal and daily prep</li>
              <li>Write your journal answers and prep (never exchange data); every write is logged and can be undone</li>
            </ul>
            <p className="text-gold-ink text-13" role="note">
              Only allow this if you pressed Connect in Claude yourself in the last few minutes. If you didn&apos;t, press
              Deny.
            </p>
            <p className="text-muted-foreground text-xs">You can disconnect it at any time in Settings → Claude.</p>
            {Object.entries(ok.req).map(([k, v]) =>
              v === undefined ? null : <input key={k} type="hidden" name={k} value={String(v)} />,
            )}
            <div className="flex gap-2">
              <button
                type="submit"
                name="decision"
                value="approve"
                className="bg-ink h-10 flex-1 rounded-[9px] text-sm font-medium text-white"
              >
                Allow
              </button>
              <button type="submit" name="decision" value="deny" className="h-10 flex-1 rounded-[9px] border text-sm">
                Deny
              </button>
            </div>
          </form>
        )}
      </div>
    </main>
  );
}
