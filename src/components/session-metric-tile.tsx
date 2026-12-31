import type { ReactNode } from "react";
import { MetricReading } from "@/components/metric-reading";
import { cn } from "@/lib/utils";

/** One reading with its label, in Compare and Insights. */
export function SessionMetricTile({
  label,
  value,
  hint,
  accent = false,
  overCeiling,
}: {
  label: string;
  value: string;
  hint?: ReactNode;
  accent?: boolean;
  overCeiling?: boolean;
}) {
  return (
    <div
      className={cn(
        "min-w-0 rounded-[22px] border p-4",
        accent
          ? "border-[color:var(--accent)]/25 bg-[color:var(--accent-soft)]"
          : "border-[var(--line)]/70 bg-[var(--surface-1)]/64",
      )}
    >
      <div className="text-[0.6875rem] uppercase tracking-[0.18em] text-[var(--muted)]">{label}</div>
      <div className="mt-2 min-w-0 break-words text-[clamp(1.05rem,1.6vw,1.5rem)] font-semibold leading-tight tabular-nums text-[var(--ink)]">
        <MetricReading value={value} overCeiling={overCeiling} />
      </div>
      {hint ? <div className="mt-1 min-w-0 break-words text-xs leading-5 text-[var(--muted)]">{hint}</div> : null}
    </div>
  );
}
