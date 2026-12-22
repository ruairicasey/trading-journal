"use client";

import { useOptimistic, useTransition } from "react";
import { cn } from "@/lib/utils";
import { setActiveAccount } from "@/app/(app)/settings/actions";
import type { AccountOption } from "./account-switcher";

/** the account cookie value for Combined (same as COMBINED in src/server/db/queries/settings.ts) */
export const COMBINED = "combined";

/**
 * The account switcher: one box per account plus "Combined" (all accounts together, shown with two or more), always
 * visible, one click to switch, the current one highlighted. Used in the sidebar and, on phones, under the top bar.
 */
export function AccountBoxes({
  accounts,
  current,
  variant = "sidebar",
}: {
  accounts: AccountOption[];
  /** the active account's id, or "combined" */
  current: string | null;
  variant?: "sidebar" | "phone";
}) {
  const [pending, start] = useTransition();
  const [shown, setShown] = useOptimistic(current);
  const boxes = [...(accounts.length > 1 ? [{ id: COMBINED, name: "Combined" }] : []), ...accounts];
  if (!boxes.length) return null;
  return (
    <div
      role="group"
      aria-label="Account"
      aria-busy={pending}
      data-testid={variant === "phone" ? "account-boxes-phone" : "account-boxes"}
      className={cn(
        "grid gap-1.5",
        boxes.length === 1 ? "grid-cols-1" : boxes.length === 2 ? "grid-cols-2" : "grid-cols-3",
        variant === "sidebar" && "group-data-[collapsible=icon]:grid-cols-1",
        pending && "opacity-80",
      )}
    >
      {boxes.map((b) => {
        const on = b.id === shown;
        return (
          <button
            key={b.id}
            type="button"
            aria-pressed={on}
            aria-label={b.name}
            title={b.id === COMBINED ? "All accounts together" : b.name}
            data-testid="account-box"
            onClick={() => {
              if (on) return;
              start(async () => {
                setShown(b.id);
                await setActiveAccount(b.id);
              });
            }}
            className={cn(
              "flex min-h-11 min-w-0 items-center justify-center rounded-lg border px-1.5 py-1.5 text-center text-xs leading-tight font-medium break-words transition-colors",
              on
                ? "border-ink bg-ink text-white"
                : "border-rule-ring bg-sheet text-ink-2 hover:bg-hover hover:text-ink",
            )}
          >
            <span className={cn("line-clamp-2", variant === "sidebar" && "group-data-[collapsible=icon]:hidden")}>
              {b.name}
            </span>
            {variant === "sidebar" && (
              <span className="hidden group-data-[collapsible=icon]:inline" aria-hidden>
                {b.id === COMBINED ? "∑" : b.name.slice(0, 1).toUpperCase()}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}
