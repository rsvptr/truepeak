"use client";

import { memo, useState } from "react";
import { RefreshCcw, Square, Trash2 } from "lucide-react";
import { getComplianceSummary, getShownGain, isTruePeakOverLimit, type ComplianceSummary } from "@/audio/compliance";
import { formatDuration, formatIntegratedLufs, formatLoudnessRange, formatPeakDbtp, formatRelativeDb } from "@/lib/format";
import { describeJobBadges, getJobErrorDisplay, type JobBadgeDescriptor, type JobErrorDisplay } from "@/lib/job-ui";
import { currentJobId, isActiveJob, isIssueJob, isPausedAnalysisJob } from "@/lib/session-selectors";
import { cn } from "@/lib/utils";
import { useMediaQuery } from "@/hooks/use-media-query";
import type { AnalysisJob, AnalysisMode } from "@/types/audio";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { MetricReading } from "@/components/metric-reading";
import { Progress } from "@/components/ui/progress";
import { keepRowActionFocus } from "@/components/advanced-queue-row";

interface SimpleRowProps {
  job: AnalysisJob;
  selected: boolean;
  analysisMode: AnalysisMode;
  onCancelJob: (jobId: string) => void;
  onOpenJob: (jobId: string) => void;
  onRemoveJob: (jobId: string) => void;
  onRetryJob: (jobId: string) => void;
}

interface SimpleResultsTableProps {
  analysisMode: AnalysisMode;
  jobs: AnalysisJob[];
  selectedJobId: string | null;
  onCancelJob: (jobId: string) => void;
  onOpenJob: (jobId: string) => void;
  onRemoveJob: (jobId: string) => void;
  onRetryJob: (jobId: string) => void;
}

const QUEUE_WINDOW_SIZE = 60;
const numberFormatter = new Intl.NumberFormat("en-GB");

function pageOfJob(jobs: AnalysisJob[], jobId: string | null) {
  const index = jobId ? jobs.findIndex((job) => job.id === jobId) : -1;
  return index === -1 ? null : Math.floor(index / QUEUE_WINDOW_SIZE);
}

interface JobRowModel {
  compliance: ComplianceSummary | null;
  errorDisplay: JobErrorDisplay | null;
  isActive: boolean;
  isIssue: boolean;
  badges: JobBadgeDescriptor[];
  integratedDisplay: string;
  truePeakDisplay: string;
  truePeakOverCeiling: boolean;
  gainDisplay: string;
  durationDisplay: string;
  loudnessRangeDisplay: string;
}

// Single source of truth for a row's derived status/labels, shared by the
// mobile card and the desktop table row (UX-031). Without this, the two
// presentations independently re-derive the same job state and can drift -
// which is exactly how the Integrated column ended up saying "Waiting" for
// a job that had already terminally failed (UX-015).
function buildJobRowModel(job: AnalysisJob, analysisMode: AnalysisMode): JobRowModel {
  const compliance = job.result ? getComplianceSummary(job.result) : null;
  const errorDisplay = getJobErrorDisplay(job.error);
  const isActive = isActiveJob(job);
  const isIssue = isIssueJob(job);
  const isPaused = isPausedAnalysisJob(job);

  // Reserve "Waiting" for work that is actually still queued/active. A
  // terminal failure or cancellation has no measurement coming - saying
  // "Waiting" there misrepresents a dead end as pending work.
  const integratedDisplay = job.result
    ? formatIntegratedLufs(job.result.metrics)
    : isIssue
      ? job.status === "failed" ? "Failed" : "Unavailable"
      : isPaused
        ? "Paused"
        : "Waiting";

  return {
    compliance,
    errorDisplay,
    isActive,
    isIssue,
    badges: describeJobBadges(job, analysisMode).filter((badge) => badge.key !== "decoder"),
    integratedDisplay,
    truePeakDisplay: job.result ? formatPeakDbtp(job.result.metrics.truePeakDbtp) : "n/a",
    truePeakOverCeiling: analysisMode === "targeted" && job.result != null && isTruePeakOverLimit(job.result.metrics.truePeakDbtp, job.result.target),
    gainDisplay: job.result ? formatRelativeDb(getShownGain(job.result).targetDeltaDb) : "n/a",
    durationDisplay: job.result ? formatDuration(job.result.metadata.durationSeconds) : "n/a",
    loudnessRangeDisplay: job.result ? formatLoudnessRange(job.result.metrics) : "n/a",
  };
}

// The badges, and the progress of a running file in the same block. The
// progress takes the room that the later badges fill once the file is done:
// beside the status where all of them fit on one line, on a second line where
// they wrap. So a row keeps its height when its file finishes, and the rows
// below it stay where they are. 26rem holds the longest verdict and target
// label; basis-30 is the width of the "Measure only" badge.
function JobStatus({
  job,
  model,
  analysisMode,
  className,
}: Pick<SimpleRowProps, "job" | "analysisMode"> & { model: JobRowModel; className: string }) {
  const targeted = analysisMode === "targeted";
  return (
    <div className={cn("@container", className)}>
      <div
        className={cn(
          "flex flex-wrap content-start items-center gap-2",
          targeted && !model.isIssue && "min-h-[3.875rem] @[26rem]:min-h-0",
        )}
      >
        {model.badges.map((badge) => (
          <Badge key={badge.key} className={badge.className}>
            {badge.label}
          </Badge>
        ))}
        {model.isActive ? (
          <div className={cn("min-w-0 grow space-y-0.5", targeted ? "basis-full @[26rem]:basis-48" : "basis-30")}>
            <div className="flex items-center justify-between gap-2 text-xs text-[var(--muted)]">
              <span className="truncate">{job.progressLabel}</span>
              <span className="tabular-nums">{Math.round(job.progressPercent * 100)}%</span>
            </div>
            <Progress className="h-1.5" value={job.progressPercent * 100} label={`${job.fileName}: ${job.progressLabel}`} />
          </div>
        ) : null}
      </div>
    </div>
  );
}

// Rows are memoized individually: the jobs array gets a new identity on every
// progress tick, but updateJob keeps untouched job objects identical, so rows
// whose job did not change bail out instead of re-rendering the whole list
// (which exists twice in the tree - the card and table branches are both
// mounted and only CSS-hidden).
const SimpleQueueCard = memo(function SimpleQueueCard({
  job,
  selected,
  analysisMode,
  onCancelJob,
  onOpenJob,
  onRemoveJob,
  onRetryJob,
}: SimpleRowProps) {
  const model = buildJobRowModel(job, analysisMode);

  return (
    <article
      className={cn(
        "tp-selected-row rounded-[22px] border p-4 [content-visibility:auto] [contain-intrinsic-size:auto_none_auto_260px]",
        selected
          ? "border-[color:var(--accent)]/35 bg-[color:var(--accent-soft)] forced-colors:border-[Highlight] forced-colors:outline-2 forced-colors:outline-[Highlight]"
          : "border-[var(--line)]/80 bg-[var(--surface-0)]/46",
      )}
      data-selected={selected}
      aria-current={selected ? "true" : undefined}
    >
      {/* The file name is the card's one row-navigation affordance (UX-028):
          it doubles as the "Inspect" action, so the actions row below only
          carries Retry/Cancel/Remove instead of repeating an equivalent
          Inspect button. Keeping the card's data outside of it also matters
          for screen readers: a button's aria-label hides every descendant,
          so badges, metrics, and errors rendered inside would be
          unreachable. */}
      <button
        type="button"
        data-queue-nav="true"
        data-job-id={job.id}
        onClick={() => onOpenJob(job.id)}
        className="w-full rounded-[18px] text-left focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
        aria-label={`Inspect ${job.fileName}`}
      >
        <div dir="auto" className="break-words text-base font-semibold leading-7 text-[var(--ink)]">
          {job.fileName}
        </div>
      </button>
      <JobStatus job={job} model={model} analysisMode={analysisMode} className="mt-3" />
      <div className="mt-4 grid grid-cols-2 gap-3">
        <div>
          <div className="text-[0.6875rem] uppercase tracking-[0.18em] text-[var(--muted)]">Integrated</div>
          <div className="mt-1 font-semibold tabular-nums text-[var(--ink)]">{model.integratedDisplay}</div>
        </div>
        <div>
          <div className="text-[0.6875rem] uppercase tracking-[0.18em] text-[var(--muted)]">True peak</div>
          <div className="mt-1 font-semibold tabular-nums text-[var(--ink)]"><MetricReading value={model.truePeakDisplay} overCeiling={model.truePeakOverCeiling} /></div>
        </div>
        {analysisMode === "targeted" ? (
          <div>
            <div className="text-[0.6875rem] uppercase tracking-[0.18em] text-[var(--muted)]">Gain</div>
            <div className="mt-1 font-semibold tabular-nums text-[var(--ink)]">{model.gainDisplay}</div>
          </div>
        ) : null}
        <div>
          <div className="text-[0.6875rem] uppercase tracking-[0.18em] text-[var(--muted)]">Duration</div>
          <div className="mt-1 font-semibold tabular-nums text-[var(--ink)]">{model.durationDisplay}</div>
        </div>
      </div>
      {model.errorDisplay ? (
        <div className="mt-3 text-xs leading-5 text-[var(--danger)]">
          {model.errorDisplay.summary}
          {model.errorDisplay.detail ? (
            <details className="mt-2 rounded-[16px] border border-[var(--danger-line)] bg-[var(--danger-soft)] px-3 py-2 text-[0.6875rem] leading-5 text-[var(--ink)]">
              <summary className="cursor-pointer font-semibold uppercase tracking-[0.14em] text-[var(--danger)]">
                Technical details
              </summary>
              <p className="mt-2 normal-case tracking-normal text-[var(--ink)]/75">{model.errorDisplay.detail}</p>
            </details>
          ) : null}
        </div>
      ) : null}
      <div className="mt-4 flex flex-wrap gap-2 border-t border-[var(--line)]/70 pt-4">
        {/* One element for Retry and Cancel, so Cancel turning into Retry
            (or back) keeps the same focused node. */}
        {model.isIssue || model.isActive ? (
          <Button
            ref={keepRowActionFocus}
            type="button"
            size="sm"
            variant={model.isIssue ? "secondary" : "ghost"}
            onClick={() => (model.isIssue ? onRetryJob(job.id) : onCancelJob(job.id))}
            aria-label={`${model.isIssue ? "Retry" : "Cancel"} ${job.fileName}`}
          >
            {model.isIssue ? <RefreshCcw className="h-4 w-4" aria-hidden="true" /> : <Square className="h-4 w-4" aria-hidden="true" />}
            {model.isIssue ? "Retry" : "Cancel"}
          </Button>
        ) : null}
        <Button type="button" size="sm" variant="ghost" onClick={() => onRemoveJob(job.id)} aria-label={`Remove ${job.fileName}`}>
          <Trash2 className="h-4 w-4" aria-hidden="true" />
          Remove
        </Button>
      </div>
    </article>
  );
});

const SimpleQueueRow = memo(function SimpleQueueRow({
  job,
  selected,
  analysisMode,
  onCancelJob,
  onOpenJob,
  onRemoveJob,
  onRetryJob,
}: SimpleRowProps) {
  const model = buildJobRowModel(job, analysisMode);

  return (
    <tr
      className={cn(
        "tp-selected-row border-b border-[var(--line)]/70 align-top text-[var(--ink)]",
        selected
          ? "bg-[color:var(--accent-soft)]/72 forced-colors:outline-2 forced-colors:-outline-offset-2 forced-colors:outline-[Highlight]"
          : "hover:bg-[color:var(--surface-0)]/56",
      )}
      data-selected={selected}
      aria-current={selected ? "true" : undefined}
    >
      <th scope="row" className="px-5 py-4 text-left align-top font-normal">
        <div className="flex gap-3">
          {/* Below lg the two buttons of a running row stack, and this holds
              their height after Cancel is gone. */}
          <div className={cn("mt-1 h-auto min-h-[54px] max-lg:min-h-[5.625rem] w-1.5 rounded-full", selected ? "bg-[var(--accent)] forced-colors:bg-[Highlight]" : "bg-transparent")} />
          <div className="min-w-0 flex-1">
            {/* The file name is this row's one row-navigation affordance
                (UX-028): it doubles as "Inspect", so the actions cell only
                repeats Retry/Cancel/Remove instead of an equivalent Inspect
                button. Badges, progress, and the failure disclosure are
                siblings of the button rather than children: a <details>
                inside a <button> is invalid HTML, and expanding it also
                used to bubble into row navigation. */}
            <button
              type="button"
              data-queue-nav="true"
              data-job-id={job.id}
              onClick={() => onOpenJob(job.id)}
              className="flex w-full items-start rounded-[10px] text-left focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
              aria-label={`Inspect ${job.fileName}`}
            >
              <div dir="auto" className="min-w-0 max-w-[32rem] text-left text-base font-semibold leading-7 break-words text-[var(--ink)]">
                {job.fileName}
              </div>
            </button>
            <JobStatus job={job} model={model} analysisMode={analysisMode} className="mt-2" />
            {model.errorDisplay ? (
              <div className="mt-3 text-xs leading-5 text-[var(--danger)]">
                {model.errorDisplay.summary}
                {model.errorDisplay.detail ? (
                  <details className="mt-2 rounded-[16px] border border-[var(--danger-line)] bg-[var(--danger-soft)] px-3 py-2 text-[0.6875rem] leading-5 text-[var(--ink)]">
                    <summary className="cursor-pointer font-semibold uppercase tracking-[0.14em] text-[var(--danger)]">
                      Technical details
                    </summary>
                    <p className="mt-2 normal-case tracking-normal text-[var(--ink)]/75">{model.errorDisplay.detail}</p>
                  </details>
                ) : null}
              </div>
            ) : null}
          </div>
        </div>
      </th>
      {/* Right-aligned with two decimals and one unit per column, so the
          decimal points line up. leading-7 matches the file name's line. */}
      <td className="px-4 py-4 text-right align-top text-base leading-7 font-semibold tabular-nums text-[var(--ink)]">
        <MetricReading value={model.integratedDisplay} />
      </td>
      {analysisMode === "targeted" ? (
        <td className="hidden px-4 py-4 text-right align-top leading-7 font-semibold tabular-nums text-[var(--ink)] lg:table-cell">
          <MetricReading value={model.gainDisplay} />
        </td>
      ) : null}
      <td className="px-4 py-4 text-right align-top leading-7 font-semibold tabular-nums text-[var(--ink)]">
        <MetricReading value={model.truePeakDisplay} overCeiling={model.truePeakOverCeiling} />
      </td>
      <td className="hidden px-4 py-4 text-right align-top leading-7 font-semibold tabular-nums text-[var(--ink)] xl:table-cell">
        <MetricReading value={model.loudnessRangeDisplay} />
      </td>
      <td className="px-5 py-4 align-top">
        {/* The icon, not the button's padding, lines up with the heading. */}
        <div className="-mt-1 -mr-3 flex flex-wrap justify-end gap-1.5">
          {/* One element for Retry and Cancel; see the card above. */}
          {model.isIssue || model.isActive ? (
            <Button
              ref={keepRowActionFocus}
              type="button"
              size="sm"
              variant={model.isIssue ? "secondary" : "ghost"}
              onClick={() => (model.isIssue ? onRetryJob(job.id) : onCancelJob(job.id))}
              aria-label={`${model.isIssue ? "Retry" : "Cancel"} ${job.fileName}`}
            >
              {model.isIssue ? <RefreshCcw className="h-4 w-4" aria-hidden="true" /> : <Square className="h-4 w-4" aria-hidden="true" />}
            </Button>
          ) : null}
          <Button type="button" size="sm" variant="ghost" onClick={() => onRemoveJob(job.id)} aria-label={`Remove ${job.fileName}`}>
            <Trash2 className="h-4 w-4" aria-hidden="true" />
          </Button>
        </div>
      </td>
    </tr>
  );
});

export const SimpleResultsTable = memo(function SimpleResultsTable({
  analysisMode,
  jobs,
  selectedJobId,
  onCancelJob,
  onOpenJob,
  onRemoveJob,
  onRetryJob,
}: SimpleResultsTableProps) {
  const isDesktopQueue = useMediaQuery("(min-width: 48rem)");
  const [requestedPage, setRequestedPage] = useState(() => pageOfJob(jobs, selectedJobId) ?? 0);
  // Keyboard selection (arrows, Home/End) can land on a row outside the
  // mounted window. When the selection changes, turn to the page that holds
  // it, so the row exists for the queue focus effect. Manual paging is left
  // alone until the selection changes again.
  const [pagedSelectionId, setPagedSelectionId] = useState(selectedJobId);
  if (pagedSelectionId !== selectedJobId) {
    setPagedSelectionId(selectedJobId);
    const selectedPage = pageOfJob(jobs, selectedJobId);
    // A file that took the selected row's place is not a new selection.
    if (selectedPage != null && currentJobId(jobs, pagedSelectionId) !== selectedJobId) {
      setRequestedPage(selectedPage);
    }
  }
  const pageCount = Math.max(1, Math.ceil(jobs.length / QUEUE_WINDOW_SIZE));
  const pageIndex = Math.min(requestedPage, pageCount - 1);
  const windowStart = pageIndex * QUEUE_WINDOW_SIZE;
  const visibleJobs = jobs.slice(windowStart, windowStart + QUEUE_WINDOW_SIZE);
  const windowEnd = windowStart + visibleJobs.length;

  return (
    <div className="overflow-hidden rounded-[28px] border border-[var(--line)]/80 bg-[var(--surface-1)] shadow-[0_18px_44px_rgba(0,0,0,0.12)]">
      {!isDesktopQueue ? (
      <div className="grid grid-cols-[minmax(0,1fr)] gap-3 p-3">
        {visibleJobs.map((job) => (
          <SimpleQueueCard
            key={job.replacedJobId ?? job.id}
            job={job}
            selected={job.id === selectedJobId}
            analysisMode={analysisMode}
            onCancelJob={onCancelJob}
            onOpenJob={onOpenJob}
            onRemoveJob={onRemoveJob}
            onRetryJob={onRetryJob}
          />
        ))}
      </div>
      ) : (
      <div className="overflow-x-auto">
        <table className="w-full min-w-[640px] table-fixed text-sm lg:min-w-[760px] xl:min-w-[860px]">
          <caption className="sr-only">
            Analysis results {jobs.length > QUEUE_WINDOW_SIZE ? `${windowStart + 1} to ${windowEnd} of ` : "for "}{jobs.length} file{jobs.length === 1 ? "" : "s"} in this session,{" "}
            {analysisMode === "targeted" ? "showing verdicts and suggested gain" : "in measure-only mode"}.
          </caption>
          <colgroup>
            <col className="w-[42%] lg:w-[48%]" />
            <col className="w-[20%] lg:w-[15%]" />
            {analysisMode === "targeted" ? <col className="hidden lg:table-column lg:w-[12%]" /> : null}
            <col className="w-[18%] lg:w-[15%]" />
            <col className="hidden xl:table-column xl:w-[11%]" />
            <col className="w-[14%] xl:w-[13%]" />
          </colgroup>
          {/* The header cells are sticky against the overflow-x wrapper, NOT
              the page: an ancestor with overflow-x:auto is a scroll container,
              so sticky can never dock these cells under the page-level
              toolbar. Keep the offset at top-0 - any positive offset (e.g. a
              toolbar-height variable) permanently pushes the header that far
              down into the card at rest, covering the first rows. Verified
              against a live reproduction; do not reintroduce an offset here
              without restructuring the wrappers. */}
          <thead>
            <tr className="border-b border-[var(--line)] text-left text-[0.6875rem] uppercase tracking-[0.18em] text-[var(--muted)]">
              <th scope="col" className="sticky top-0 bg-[var(--surface-1)]/96 px-5 py-4 backdrop-blur">File</th>
              <th scope="col" className="sticky top-0 bg-[var(--surface-1)]/96 px-4 py-4 text-right backdrop-blur">Integrated</th>
              {analysisMode === "targeted" ? (
                <th scope="col" className="sticky top-0 hidden bg-[var(--surface-1)]/96 px-4 py-4 text-right backdrop-blur lg:table-cell">
                  Gain
                </th>
              ) : null}
              <th scope="col" className="sticky top-0 bg-[var(--surface-1)]/96 px-4 py-4 text-right backdrop-blur">True peak</th>
              <th scope="col" className="sticky top-0 hidden bg-[var(--surface-1)]/96 px-4 py-4 text-right backdrop-blur xl:table-cell">LRA</th>
              <th scope="col" className="sticky top-0 px-5 py-4 text-right backdrop-blur bg-[var(--surface-1)]/96">Actions</th>
            </tr>
          </thead>
          <tbody>
            {visibleJobs.map((job) => (
              <SimpleQueueRow
                key={job.replacedJobId ?? job.id}
                job={job}
                selected={job.id === selectedJobId}
                analysisMode={analysisMode}
                onCancelJob={onCancelJob}
                onOpenJob={onOpenJob}
                onRemoveJob={onRemoveJob}
                onRetryJob={onRetryJob}
              />
            ))}
          </tbody>
        </table>
      </div>
      )}
      {pageCount > 1 ? (
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--line)]/70 px-4 py-3 text-sm text-[var(--muted)]">
          <span className="tabular-nums">
            Showing {numberFormatter.format(windowStart + 1)}–{numberFormatter.format(windowEnd)} of {numberFormatter.format(jobs.length)} files
          </span>
          <div className="flex items-center gap-2" role="group" aria-label="File pages">
            {/* aria-disabled, not disabled: a native disabled button drops
                keyboard focus to <body> the moment paging reaches a boundary,
                so the buttons stay focusable and no-op instead. */}
            <Button
              type="button"
              size="sm"
              variant="ghost"
              aria-disabled={pageIndex === 0}
              onClick={() => {
                if (pageIndex === 0) {
                  return;
                }
                setRequestedPage(pageIndex - 1);
              }}
            >
              Previous
            </Button>
            <span aria-live="polite" className="tabular-nums">
              Page {pageIndex + 1} of {pageCount}
            </span>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              aria-disabled={pageIndex >= pageCount - 1}
              onClick={() => {
                if (pageIndex >= pageCount - 1) {
                  return;
                }
                setRequestedPage(pageIndex + 1);
              }}
            >
              Next
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
});
