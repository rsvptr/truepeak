"use client";

import { memo, type ReactNode } from "react";
import { RefreshCcw, Square, Trash2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { MetricReading } from "@/components/metric-reading";
import { Progress } from "@/components/ui/progress";
import {
  formatDuration,
  formatIntegratedLufs,
  formatPeakDbtp,
  formatRelativeDb,
} from "@/lib/format";
import { getShownGain, isTruePeakOverLimit } from "@/audio/compliance";
import { describeJobBadges, getJobErrorDisplay } from "@/lib/job-ui";
import { isActiveJob, isIssueJob, isPausedAnalysisJob } from "@/lib/session-selectors";
import { cn } from "@/lib/utils";
import type { AnalysisJob, AnalysisMode } from "@/types/audio";

function AdvancedQueueMetric({ label, value }: { label: string; value: ReactNode }) {
  return (
    <div className="min-w-0 rounded-[14px] border border-[var(--line)]/60 bg-[var(--surface-0)]/46 px-3 py-2">
      <div className="text-[0.6875rem] uppercase tracking-[0.16em] text-[var(--muted)]">{label}</div>
      <div className="mt-1 break-words text-sm font-semibold leading-tight tabular-nums text-[var(--ink)]">{value}</div>
    </div>
  );
}

// Ref callback for a row's single Retry/Cancel slot. The slot unmounts when
// neither action applies (e.g. the job finished while Cancel had focus);
// React detaches refs before it removes the node, so focus can move to the
// row's file-name button instead of dropping to <body>. Module-level so its
// identity is stable and the cleanup only runs on unmount.
export function keepRowActionFocus(element: HTMLButtonElement | null) {
  if (!element) {
    return;
  }
  return () => {
    if (element.ownerDocument.activeElement !== element) {
      return;
    }
    element
      .closest("article, tr")
      ?.querySelector<HTMLElement>('[data-queue-nav="true"]')
      ?.focus({ preventScroll: true });
  };
}

export const AdvancedQueueRow = memo(function AdvancedQueueRow({
  job,
  selected,
  analysisMode,
  onCancelJob,
  onOpenJob,
  onRemoveJob,
  onRetryJob,
}: {
  job: AnalysisJob;
  selected: boolean;
  analysisMode: AnalysisMode;
  onCancelJob: (jobId: string) => void;
  onOpenJob: (jobId: string) => void;
  onRemoveJob: (jobId: string) => void;
  onRetryJob: (jobId: string) => void;
}) {
  const errorDisplay = getJobErrorDisplay(job.error);
  const active = isActiveJob(job);
  const issue = isIssueJob(job);
  const paused = isPausedAnalysisJob(job);
  const badgeOrder = new Map([
    ["status", 0],
    ["imported", 1],
    ["restored", 2],
    ["compliance", 3],
    ["integrated-unavailable", 4],
    ["target", 5],
    ["measure-only", 6],
    ["decoder", 7],
  ]);
  const badges = describeJobBadges(job, analysisMode)
    .sort((left, right) => (badgeOrder.get(left.key) ?? 99) - (badgeOrder.get(right.key) ?? 99));

  return (
    <article
      className={cn(
        "tp-selected-row rounded-[18px] border overflow-hidden [content-visibility:auto] [contain-intrinsic-size:auto_none_auto_96px]",
        selected
          ? "border-[color:var(--accent)]/36 bg-[color:var(--accent-soft)] shadow-[0_14px_34px_rgba(0,0,0,0.12)] forced-colors:border-[Highlight] forced-colors:outline-2 forced-colors:outline-[Highlight]"
          : "border-[var(--line)]/72 bg-[var(--surface-0)]/48 hover:border-[color:var(--accent)]/24 hover:bg-[var(--surface-1)]/64",
      )}
      data-selected={selected}
      aria-current={selected ? "true" : undefined}
    >
      {/* The last column always has room for three buttons, so a row with Retry
          or Cancel keeps its readings in line with the others. */}
      <div className="grid gap-3 p-3 lg:grid-cols-[minmax(0,1fr)_minmax(380px,1.05fr)_minmax(10.5rem,auto)] lg:items-center">
        <div className="flex min-w-0 items-start gap-3">
          <span
            className={cn(
              "mt-1 h-9 w-1.5 shrink-0 rounded-full",
              selected ? "bg-[var(--accent)] forced-colors:bg-[Highlight]" : active ? "bg-[var(--warning)]" : "bg-[var(--line)]",
            )}
            aria-hidden="true"
          />
          <div className="min-w-0">
            <button
              type="button"
              data-queue-nav="true"
              data-job-id={job.id}
              onClick={() => onOpenJob(job.id)}
              className="min-w-0 max-w-full rounded-[10px] text-left focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
              aria-label={`Inspect ${job.fileName}`}
            >
              <div dir="auto" className="wrap-anywhere text-sm font-semibold leading-6 text-[var(--ink)]">
                {job.fileName}
              </div>
            </button>
            <div className="mt-2 flex flex-wrap gap-1.5">
              {badges.map((badge) => (
                <Badge key={badge.key} className={badge.className}>{badge.label}</Badge>
              ))}
            </div>
          </div>
        </div>

        <div className={cn("grid min-w-0 gap-2", analysisMode === "targeted" ? "grid-cols-[repeat(2,minmax(min-content,1fr))] sm:grid-cols-4 lg:grid-cols-2 xl:grid-cols-[repeat(4,minmax(min-content,1fr))]" : "grid-cols-2 sm:grid-cols-3")}>
          <AdvancedQueueMetric label="Integrated" value={job.result ? <MetricReading value={formatIntegratedLufs(job.result.metrics)} /> : issue ? job.status === "failed" ? "Failed" : "Unavailable" : paused ? "Paused" : "Waiting"} />
          <AdvancedQueueMetric label="True peak" value={job.result ? <MetricReading value={formatPeakDbtp(job.result.metrics.truePeakDbtp)} overCeiling={analysisMode === "targeted" && isTruePeakOverLimit(job.result.metrics.truePeakDbtp, job.result.target)} /> : "n/a"} />
          {analysisMode === "targeted" ? (
            <AdvancedQueueMetric label="Gain" value={job.result ? formatRelativeDb(getShownGain(job.result).targetDeltaDb) : "n/a"} />
          ) : null}
          <AdvancedQueueMetric label="Duration" value={job.result ? formatDuration(job.result.metadata.durationSeconds) : "n/a"} />
        </div>

        <div className="flex shrink-0 flex-wrap gap-1.5 lg:justify-end">
          {/* One element for Retry and Cancel, so Cancel turning into Retry
              (or back) keeps the same focused node. First, so the other two
              buttons stay put when it goes. */}
          {issue || active ? (
            <Button
              ref={keepRowActionFocus}
              type="button"
              size="sm"
              variant={issue ? "secondary" : "ghost"}
              onClick={() => (issue ? onRetryJob(job.id) : onCancelJob(job.id))}
              aria-label={`${issue ? "Retry" : "Cancel"} ${job.fileName}`}
            >
              {issue ? <RefreshCcw className="h-4 w-4" aria-hidden="true" /> : <Square className="h-4 w-4" aria-hidden="true" />}
            </Button>
          ) : null}
          <Button type="button" size="sm" variant={selected ? "primary" : "secondary"} onClick={() => onOpenJob(job.id)} aria-label={`Inspect ${job.fileName}`}>
            Inspect
          </Button>
          <Button type="button" size="sm" variant="ghost" onClick={() => onRemoveJob(job.id)} aria-label={`Remove ${job.fileName}`}>
            <Trash2 className="h-4 w-4" aria-hidden="true" />
          </Button>
        </div>
      </div>

      {active ? (
        <div className="border-t border-[var(--line)]/55 px-3 pb-3 pt-2">
          <div className="flex items-center justify-between gap-3 text-xs text-[var(--muted)]">
            <span className="min-w-0 break-words">{job.progressLabel}</span>
            <span className="shrink-0 tabular-nums">{Math.round(job.progressPercent * 100)}%</span>
          </div>
          <div className="mt-2">
            <Progress value={job.progressPercent * 100} label={`${job.fileName}: ${job.progressLabel}`} />
          </div>
        </div>
      ) : null}

      {errorDisplay ? (
        <div className="border-t border-[var(--danger-line)] px-3 pb-3 pt-2 text-sm leading-6 text-[var(--danger)]">
          {errorDisplay.summary}
          {errorDisplay.detail ? (
            <details className="mt-2 rounded-[14px] border border-[var(--danger-line)] bg-[var(--danger-soft)] px-3 py-2 text-xs leading-5 text-[var(--ink)]/85">
              <summary className="cursor-pointer font-semibold uppercase tracking-[0.14em] text-[var(--danger)]">
                Technical details
              </summary>
              <p className="mt-2 normal-case tracking-normal text-[var(--ink)]/75">{errorDisplay.detail}</p>
            </details>
          ) : null}
        </div>
      ) : null}
    </article>
  );
});
