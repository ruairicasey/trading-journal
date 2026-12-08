import { SETUP_TIER_LABEL, type SetupTier } from "@/lib/criteria";
import { cn } from "@/lib/utils";

/** The setup tier worked out from the A Tier Criteria: A+ and A plain, "Not A tier" flagged, "Not assessed" muted. */
export function TierBadge({ tier, className, compact }: { tier: SetupTier; className?: string; compact?: boolean }) {
  if (tier === "unassessed")
    return (
      <span className={cn("text-muted-foreground text-xs", className)} title="Not assessed">
        {compact ? "—" : "Not assessed"}
      </span>
    );
  return (
    <span
      data-tier={tier}
      title={SETUP_TIER_LABEL[tier] + (tier === "not_a" ? "" : " setup")}
      className={cn(
        "inline-flex h-5 shrink-0 items-center rounded-full px-2 text-xs font-medium whitespace-nowrap",
        tier === "not_a" ? "bg-gold-tint text-gold-ink" : "bg-subtle text-ink",
        className,
      )}
    >
      {compact ? (tier === "not_a" ? "Not A" : SETUP_TIER_LABEL[tier]) : tier === "not_a" ? SETUP_TIER_LABEL[tier] : `${SETUP_TIER_LABEL[tier]} setup`}
    </span>
  );
}
