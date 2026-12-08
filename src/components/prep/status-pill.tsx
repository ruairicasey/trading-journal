import { PREP_STATUS_LABEL, type PrepStatus } from "@/lib/prep";
import { cn } from "@/lib/utils";

export function StatusPill({ status, className }: { status: PrepStatus; className?: string }) {
  return (
    <span
      className={cn(
        "shrink-0 rounded-full px-2 py-0.5 text-xs whitespace-nowrap",
        status === "done"
          ? "bg-ink text-white"
          : status === "in_progress"
            ? "bg-gold-tint text-gold-ink"
            : "bg-hover text-ink-2",
        className,
      )}
    >
      {PREP_STATUS_LABEL[status]}
    </span>
  );
}
