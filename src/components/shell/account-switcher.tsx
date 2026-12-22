"use client";

import Link from "next/link";
import { useTransition } from "react";
import { Check, ChevronsUpDown, Plus } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { SidebarMenuButton } from "@/components/ui/sidebar";
import { setActiveWallet } from "@/app/(app)/settings/actions";

export type AccountOption = { id: string; name: string; type: string };
export type WalletPick = { id: string; label: string; kind: string; enabled: boolean };

/**
 * The wallet picker inside the active account: shown only when it has two or more wallets (accounts switch with the
 * AccountBoxes above it). Hidden in Combined, which always covers every wallet.
 */
export function WalletSwitcher({
  wallets = [],
  walletId = null,
}: {
  wallets?: WalletPick[];
  walletId?: string | null;
}) {
  const [pending, start] = useTransition();
  const wallet = wallets.find((w) => w.id === walletId);
  if (wallets.length < 2) return null;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <SidebarMenuButton
          tooltip={wallet ? `Wallet: ${wallet.label}` : "All wallets"}
          aria-label={`Wallet: ${wallet?.label ?? "All wallets"}`}
          data-testid="wallet-switcher"
          className="data-[state=open]:bg-sidebar-accent h-9 rounded-lg px-2.5 group-data-[collapsible=icon]:hidden"
          disabled={pending}
        >
          <span className="text-ink-2 flex-1 truncate text-sm">{wallet?.label ?? "All wallets"}</span>
          <ChevronsUpDown className="ml-auto size-4 opacity-60" />
        </SidebarMenuButton>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-56">
        <DropdownMenuGroup aria-labelledby="wallets-label">
          <DropdownMenuLabel id="wallets-label" className="text-muted-foreground text-xs">
            Wallets
          </DropdownMenuLabel>
          <DropdownMenuItem onSelect={() => start(() => setActiveWallet(null))}>
            <span className="flex-1 truncate">All wallets</span>
            {!wallet && <Check className="size-4" />}
          </DropdownMenuItem>
          {wallets.map((w) => (
            <DropdownMenuItem key={w.id} onSelect={() => start(() => setActiveWallet(w.id))}>
              <span className="flex-1 truncate">{w.label}</span>
              <span className="text-muted-foreground text-xs capitalize">{w.enabled ? w.kind : "disabled"}</span>
              {w.id === walletId && <Check className="size-4" />}
            </DropdownMenuItem>
          ))}
        </DropdownMenuGroup>
        <DropdownMenuSeparator />
        <DropdownMenuItem asChild>
          <Link href="/settings/accounts">
            <Plus className="size-4" /> Manage accounts
          </Link>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
