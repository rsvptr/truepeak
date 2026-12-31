"use client";

import { memo, type ReactNode } from "react";
import { SlidersHorizontal } from "lucide-react";
import { isTruePeakOverLimit } from "@/audio/compliance";
import { MetricReading } from "@/components/metric-reading";
import { useWorkspaceCommands, useWorkspaceSession } from "@/components/workspace-contexts";
import { formatLufs, formatPeakDbtp, formatPresetLufs, formatPresetPeakDbtp } from "@/lib/format";
import { Button } from "@/components/ui/button";
import { useMediaQuery } from "@/hooks/use-media-query";

function CompactMetric({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="min-w-[42%] shrink-0 snap-start rounded-[16px] border border-[var(--line)]/60 bg-[var(--surface-1)]/46 px-3 py-2.5 sm:min-w-[104px]">
      <div className="text-[0.6875rem] uppercase tracking-[0.16em] text-[var(--muted)]">{label}</div>
      <div className="mt-1 text-sm font-semibold tabular-nums text-[var(--ink)]">{value}</div>
    </div>
  );
}

export const WorkspaceSummaryRail = memo(function WorkspaceSummaryRail() {
  const {
    currentTarget,
    openPresetLibrary: onOpenPresetLibrary,
    route: { analysisMode },
  } = useWorkspaceCommands();
  const { completedJobs, jobs, queueCounts, sessionStats } = useWorkspaceSession();
  // The metric strip only scrolls below sm, so only then does it need a tab stop.
  const stripScrolls = useMediaQuery("(max-width: 39.999rem)");
  const stripRegionProps = stripScrolls
    ? { tabIndex: 0, role: "region", "aria-label": "Session metrics" }
    : {};
  const averageLufs = sessionStats.averageIntegrated;
  const completedCount = completedJobs.length;
  const complianceCounts = analysisMode === "targeted" ? sessionStats.complianceCounts : undefined;
  const hottestPeak = sessionStats.hottestPeakJob?.result;
  const issueCount = queueCounts.issues;
  const queueCount = jobs.length;

  return (
    <div className="rounded-[20px] border border-[var(--line)]/60 bg-[var(--surface-0)]/82 px-3 py-3">
      <div className="flex flex-col gap-3 xl:flex-row xl:items-center xl:justify-between">
        {/* Mobile: single-row horizontal snap rail so the six metrics stay
            one compact strip above the results instead of three stacked rows
            (UX-010). sm and up use a grid/flex layout. */}
        <div
          {...stripRegionProps}
          className="flex min-w-0 snap-x gap-2 overflow-x-auto overscroll-x-contain rounded-[12px] pb-1 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-[var(--accent)] sm:grid sm:grid-cols-3 sm:overflow-visible sm:pb-0 lg:grid-cols-6 xl:flex xl:flex-wrap">
          <CompactMetric label="Files" value={String(queueCount)} />
          <CompactMetric label="Complete" value={String(completedCount)} />
          <CompactMetric label="Failed or canceled" value={String(issueCount)} />
          <CompactMetric label="Avg LUFS" value={formatLufs(averageLufs)} />
          <CompactMetric label="Hottest peak" value={<MetricReading value={formatPeakDbtp(hottestPeak?.metrics.truePeakDbtp)} overCeiling={analysisMode === "targeted" && hottestPeak != null && isTruePeakOverLimit(hottestPeak.metrics.truePeakDbtp, hottestPeak.target)} />} />
          {analysisMode === "targeted" && complianceCounts ? (
            <CompactMetric label="On target" value={String(complianceCounts["on-target"])} />
          ) : null}
        </div>

        <div className="flex min-w-0 items-center justify-between gap-3 rounded-[16px] border border-[var(--line)]/55 bg-[var(--surface-1)]/42 px-3 py-3 xl:max-w-[520px]">
          {analysisMode === "targeted" && currentTarget ? (
            <div className="min-w-0">
              <div className="text-[0.6875rem] uppercase tracking-[0.16em] text-[var(--muted)]">Preset</div>
              <div className="mt-1 text-sm font-semibold text-[var(--ink)]">{currentTarget.label}</div>
              <div className="mt-0.5 text-xs tabular-nums text-[var(--muted)]">
                {formatPresetLufs(currentTarget.loudnessTargetLufs)} / {formatPresetPeakDbtp(currentTarget.truePeakCeilingDbtp)}
              </div>
            </div>
          ) : (
            <div className="min-w-0 text-sm leading-5 text-[var(--muted)]">
              Measure-only session. No target or gain plan is active.
            </div>
          )}

          {/* No Compare button here: Advanced has the Compare tab right
              below this rail (see UX-036), and Simple has no Compare. */}
          {analysisMode === "targeted" && currentTarget ? (
            <Button type="button" size="sm" variant="secondary" onClick={onOpenPresetLibrary} className="shrink-0">
              <SlidersHorizontal className="h-4 w-4" />
              Presets
            </Button>
          ) : null}
        </div>
      </div>
    </div>
  );
});
