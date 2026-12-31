"use client";

import { memo, useEffect, useRef, type KeyboardEvent, type Ref } from "react";
import { BarChart3, CircleAlert, LoaderCircle, RefreshCcw, Square, TriangleAlert } from "lucide-react";
import { describeNextStep, getComplianceSummary, getShownGain, isIncompleteResult, isTruePeakOverLimit } from "@/audio/compliance";
import { getSourceBitDepth } from "@/audio/export";
import { GAIN_POLICY_LEGEND, gainPolicyDefinition } from "@/audio/presets";
import { clearTargetFromMetrics } from "@/audio/targeting";
import { describeIntegratedInvalidReason, formatDb, formatDuration, formatIntegratedLufs, formatLoudnessRange, formatLoudnessReading, formatPeakDbtp, formatPresetLufs, formatPresetPeakDbtp, formatRelativeDb, formatRelativeLu, formatTimestamp } from "@/lib/format";
import { describeJobBadges, getJobErrorDisplay, getViewOnlyHint } from "@/lib/job-ui";
import { complianceToneClass, statusToneClass } from "@/lib/status-tone";
import { isActiveJob, isIssueJob } from "@/lib/session-selectors";
import { cn } from "@/lib/utils";
import type { AnalysisJob, AnalysisMode, DecoderMode, SourceFormat } from "@/types/audio";
import { TimelineChart } from "@/components/lazy-panels";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Progress } from "@/components/ui/progress";
import { useWorkspaceCommands, useWorkspaceSession } from "@/components/workspace-contexts";

export type InspectorDetailTab = "overview" | "timeline" | "metadata";

const DETAIL_TABS: Array<{ id: InspectorDetailTab; label: string }> = [
  { id: "overview", label: "Overview" },
  { id: "timeline", label: "Timeline" },
  { id: "metadata", label: "Technical" },
];

function formatSourceFormatLabel(sourceFormat: SourceFormat) {
  switch (sourceFormat) {
    case "wav":
      return "WAV";
    case "rf64":
      return "RF64";
    case "aiff":
      return "AIFF";
    case "aifc":
      return "AIFC";
    case "ffmpeg-wav":
      return "FFmpeg WAV";
    case "browser-decoded":
    default:
      return "Browser decode";
  }
}

function formatDecoderModeLabel(decoderMode: DecoderMode) {
  switch (decoderMode) {
    case "native-parser":
      return "Native parser";
    case "ffmpeg-wasm":
      return "FFmpeg (WebAssembly)";
    case "browser-audio":
    default:
      return "Browser audio";
  }
}

// Ref callback for the inspector's single Retry/Cancel slot. The slot
// unmounts when neither action applies (e.g. the job finished while Cancel
// had focus); React detaches refs before it removes the node, so focus can
// move to the selected detail tab instead of dropping to <body>.
// Module-level so its identity is stable and the cleanup only runs on unmount.
function keepInspectorActionFocus(element: HTMLButtonElement | null) {
  if (!element) {
    return;
  }
  return () => {
    if (element.ownerDocument.activeElement !== element) {
      return;
    }
    element
      .closest("[data-inspector-panel]")
      ?.querySelector<HTMLElement>('[role="tab"][tabindex="0"]')
      ?.focus({ preventScroll: true });
  };
}

function InspectorMetric({
  label,
  value,
  hint,
  accent = false,
  problem,
}: {
  label: string;
  value: string;
  hint?: string;
  accent?: boolean;
  /** Replaces the hint and marks the reading, with an icon as well as the colour. */
  problem?: string | null;
}) {
  return (
    <div
      className={cn(
        "min-w-0 rounded-[20px] border px-4 py-4",
        problem
          ? "border-[var(--danger-line)] bg-[var(--danger-soft)]"
          : accent
            ? "border-[color:var(--accent)]/18 bg-[color:var(--accent-soft)]"
            : "border-[var(--line)]/80 bg-[var(--surface-1)]",
      )}
    >
      <div className="text-[0.6875rem] uppercase tracking-[0.18em] text-[var(--muted)]">{label}</div>
      <div className={cn("mt-2 flex items-center gap-2 text-xl font-semibold tabular-nums", problem ? "text-[var(--danger)]" : "text-[var(--ink)]")}>
        {problem ? <TriangleAlert className="h-5 w-5 shrink-0" aria-hidden="true" /> : null}
        <span className="min-w-0 break-words">{value}</span>
      </div>
      {problem || hint ? <p className={cn("mt-2 break-words text-xs leading-5", problem ? "text-[var(--ink)]" : "text-[var(--muted)]")}>{problem ?? hint}</p> : null}
    </div>
  );
}

interface InspectorPanelProps {
  headingId?: string;
  headingRef?: Ref<HTMLHeadingElement>;
  headingTabIndex?: number;
}

export const InspectorPanel = memo(function InspectorPanel({
  headingId,
  headingRef,
  headingTabIndex,
}: InspectorPanelProps) {
  const commands = useWorkspaceCommands();
  const { completedJobs, selectedJob } = useWorkspaceSession();

  if (!selectedJob) {
    return null;
  }

  return (
    <InspectorPanelContent
      job={selectedJob}
      analysisMode={commands.route.analysisMode}
      detailTab={commands.route.detailTab}
      headingId={headingId}
      headingRef={headingRef}
      headingTabIndex={headingTabIndex}
      completedCount={completedJobs.length}
      onDetailTabChange={commands.setDetailTab}
      onOpenCompare={
        commands.route.uiMode === "advanced" ? commands.openCompare : undefined
      }
      onRetryJob={commands.retryJob}
      onCancelJob={commands.cancelJob}
    />
  );
});

const InspectorPanelContent = memo(function InspectorPanelContent({
  job,
  analysisMode,
  detailTab,
  headingId,
  headingRef,
  headingTabIndex,
  completedCount,
  onDetailTabChange,
  onOpenCompare,
  onRetryJob,
  onCancelJob,
}: {
  job: AnalysisJob;
  analysisMode: AnalysisMode;
  detailTab: InspectorDetailTab;
  headingId?: string;
  headingRef?: Ref<HTMLHeadingElement>;
  headingTabIndex?: number;
  completedCount: number;
  onDetailTabChange: (tab: InspectorDetailTab) => void;
  onOpenCompare?: () => void;
  onRetryJob: (jobId: string) => void;
  onCancelJob: (jobId: string) => void;
}) {
  const result = job.result ?? null;
  const selectedTarget = result?.target ?? null;
  const shownGain = result ? getShownGain(result) : null;
  const processingSeconds =
    job.status === "complete" && job.startedAtMs != null && job.finishedAtMs != null
      ? Math.max(0, (job.finishedAtMs - job.startedAtMs) / 1000)
      : null;
  const processingLabel =
    processingSeconds == null
      ? null
      : processingSeconds < 10
        ? `${processingSeconds.toFixed(1)} s`
        : `${Math.round(processingSeconds)} s`;
  const selectedCompliance = result ? getComplianceSummary(result) : null;
  // Keeps each number on the same line as its unit.
  const nextStep = result && (analysisMode === "targeted" || isIncompleteResult(result))
    ? describeNextStep(result)?.replace(/(\d) (?=LUFS|LU|dBTP|dB)/g, "$1\u00a0")
    : null;
  const peakLimit = selectedTarget ? formatPresetPeakDbtp(selectedTarget.truePeakCeilingDbtp) : null;
  const overLimitText = (truePeakDbtp: number | null | undefined) =>
    analysisMode === "targeted" && selectedTarget && isTruePeakOverLimit(truePeakDbtp, selectedTarget)
      ? `Over the ${peakLimit} limit`
      : null;
  // Routine decode notes are on the Technical tab. The capped-gain warning is
  // left out too: the next step above already says it, with the numbers. So is
  // the incomplete-file warning, which is the next step.
  const selectedWarnings = result
    ? Array.from(new Set([...result.metadata.warnings, ...clearTargetFromMetrics(result.metrics).warnings]))
        .filter((warning) => warning !== nextStep)
    : [];
  const errorDisplay = getJobErrorDisplay(job.error);
  const viewOnlyHint = getViewOnlyHint(job);
  const isActive = isActiveJob(job);
  const isIssue = isIssueJob(job);
  const inspectorBadgeOrder = new Map([
    ["status", 0],
    ["imported", 1],
    ["restored", 2],
    ["compliance", 3],
    ["integrated-unavailable", 4],
    ["target", 5],
    ["decoder", 6],
    ["measure-only", 7],
  ]);
  const badges = describeJobBadges(job, analysisMode)
    .map((badge) => {
      if (badge.key === "status") {
        return { ...badge, label: job.status, className: statusToneClass(job.status) };
      }
      if (badge.key === "measure-only") {
        return {
          ...badge,
          className: "border-[var(--line)] bg-[var(--surface-0)] text-[var(--muted)]",
        };
      }
      return badge;
    })
    .sort((left, right) => (
      (inspectorBadgeOrder.get(left.key) ?? 99) - (inspectorBadgeOrder.get(right.key) ?? 99)
    ));
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  // Timeline/Technical have nothing to show until a result exists (only the
  // status block below is meaningful), so keep only Overview interactive
  // rather than letting a tab claim `aria-selected` with no matching
  // tabpanel in the DOM.
  const isTabDisabled = (tabId: InspectorDetailTab) => !result && tabId !== "overview";

  // Guard against a stale non-overview selection (e.g. a retry clears
  // `result` while Timeline/Technical was still selected) so the selected
  // tab and the rendered tabpanel never drift apart.
  useEffect(() => {
    if (!result && detailTab !== "overview") {
      onDetailTabChange("overview");
    }
  }, [result, detailTab, onDetailTabChange]);

  const stepToEnabledIndex = (start: number, direction: 1 | -1) => {
    let index = start;
    for (let i = 0; i < DETAIL_TABS.length; i += 1) {
      index = (index + direction + DETAIL_TABS.length) % DETAIL_TABS.length;
      if (!isTabDisabled(DETAIL_TABS[index].id)) {
        return index;
      }
    }
    return start;
  };

  const firstEnabledIndex = () => {
    const index = DETAIL_TABS.findIndex((tab) => !isTabDisabled(tab.id));
    return index === -1 ? 0 : index;
  };

  const lastEnabledIndex = () => {
    for (let i = DETAIL_TABS.length - 1; i >= 0; i -= 1) {
      if (!isTabDisabled(DETAIL_TABS[i].id)) {
        return i;
      }
    }
    return DETAIL_TABS.length - 1;
  };

  const handleDetailTabKeyDown = (
    event: KeyboardEvent<HTMLButtonElement>,
    index: number,
  ) => {
    let nextIndex: number | null = null;

    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      nextIndex = stepToEnabledIndex(index, 1);
    }

    if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      nextIndex = stepToEnabledIndex(index, -1);
    }

    if (event.key === "Home") {
      nextIndex = firstEnabledIndex();
    }

    if (event.key === "End") {
      nextIndex = lastEnabledIndex();
    }

    if (nextIndex == null || nextIndex === index) {
      return;
    }

    event.preventDefault();
    tabRefs.current[nextIndex]?.focus();
    onDetailTabChange(DETAIL_TABS[nextIndex].id);
  };

  return (
    <Card className="p-5 sm:p-6" data-inspector-panel="">
      <div className="flex flex-col gap-4 border-b border-[var(--line)]/80 pb-5">
        <div className="flex flex-col gap-4 xl:flex-row xl:items-start xl:justify-between">
          <div className="min-w-0">
            {/* The drawer's title already says it. Only the inline panel has a heading id. */}
            {headingId ? <div className="text-[0.6875rem] uppercase tracking-[0.18em] text-[var(--muted)]">File details</div> : null}
            <h2
              id={headingId}
              ref={headingRef}
              tabIndex={headingTabIndex}
              dir="auto"
              className={cn("break-words text-2xl font-semibold leading-tight text-[var(--ink)] focus:outline-hidden focus-visible:ring-2 focus-visible:ring-[var(--accent)]", headingId && "mt-2")}
            >
              {job.fileName}
            </h2>
            <div className="mt-3 flex flex-wrap gap-2">
              {badges.map((badge) => (
                <Badge key={badge.key} className={badge.className}>{badge.label}</Badge>
              ))}
            </div>
            {nextStep ? (
              <p data-next-step="" className="mt-4 max-w-[68ch] text-pretty text-base leading-7 text-[var(--ink)]">
                {nextStep}
              </p>
            ) : null}
            {viewOnlyHint ? (
              <p className="mt-3 max-w-2xl text-sm leading-6 text-[var(--muted)]">
                {viewOnlyHint}
              </p>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {result && completedCount > 1 && onOpenCompare ? (
              <Button type="button" size="sm" variant="secondary" onClick={onOpenCompare}>
                <BarChart3 className="h-4 w-4" />
                Compare
              </Button>
            ) : null}
            {/* One element for Retry and Cancel, so Cancel turning into Retry
                (or back) keeps the same focused node. */}
            {isIssue || isActive ? (
              <Button
                ref={keepInspectorActionFocus}
                type="button"
                size="sm"
                variant={isIssue ? "secondary" : "ghost"}
                onClick={() => (isIssue ? onRetryJob(job.id) : onCancelJob(job.id))}
                aria-label={`${isIssue ? "Retry" : "Cancel"} ${job.fileName}`}
              >
                {isIssue ? <RefreshCcw className="h-4 w-4" /> : <Square className="h-4 w-4" />}
                {isIssue ? "Retry" : "Cancel"}
              </Button>
            ) : null}
          </div>
        </div>

        {result ? (
          <div className={cn("grid gap-3", analysisMode === "targeted" ? "md:grid-cols-2 2xl:grid-cols-3" : "md:grid-cols-2 xl:grid-cols-3")}>
            <InspectorMetric label="Integrated" value={formatIntegratedLufs(result.metrics)} hint={result.metrics.integratedValid === false ? describeIntegratedInvalidReason(result.metrics.integratedInvalidReason) : selectedTarget ? `Target ${formatPresetLufs(selectedTarget.loudnessTargetLufs)}` : "Loudness of the whole file"} accent />
            <InspectorMetric label="True peak" value={formatPeakDbtp(result.metrics.truePeakDbtp)} hint="Highest level, including between samples" problem={overLimitText(result.metrics.truePeakDbtp)} />
            <InspectorMetric label="LRA" value={formatLoudnessRange(result.metrics)} hint={result.metrics.loudnessRangeValid === false ? "Too short to measure a range" : result.metrics.loudnessRangeUnstable === true ? "Under 60 seconds, so this may not be reliable" : "Loudness range"} />
            {analysisMode === "targeted" ? (
              <>
                <InspectorMetric label="Suggested gain" value={formatRelativeDb(shownGain?.targetDeltaDb)} hint={shownGain?.normalizationLimited ? "Held at the true peak limit" : "To reach the target"} />
                <InspectorMetric label="Projected peak" value={formatPeakDbtp(shownGain?.projectedTruePeakDbtp)} hint="After the suggested gain" problem={overLimitText(shownGain?.projectedTruePeakDbtp)} />
              </>
            ) : (
              <>
                <InspectorMetric label="Ungated" value={formatLoudnessReading(result.metrics.ungatedLufs)} hint="Average with quiet parts included" />
                <InspectorMetric label="Sample peak" value={formatDb(result.metrics.samplePeakDbfs, "dBFS")} hint="Highest single sample" />
              </>
            )}
            <InspectorMetric label="Duration" value={formatDuration(result.metadata.durationSeconds)} hint={result.metadata.channelLayout.name} />
          </div>
        ) : null}
      </div>

      <div className="mt-5 flex flex-wrap gap-2 border-b border-[var(--line)]/80 pb-5" role="tablist" aria-label="File detail sections">
        {DETAIL_TABS.map((tab, index) => {
          const disabled = isTabDisabled(tab.id);
          return (
            <button
              key={tab.id}
              ref={(element) => {
                tabRefs.current[index] = element;
              }}
              type="button"
              disabled={disabled}
              onClick={() => onDetailTabChange(tab.id)}
              onKeyDown={(event) => handleDetailTabKeyDown(event, index)}
              role="tab"
              aria-selected={detailTab === tab.id}
              aria-controls={disabled ? undefined : `inspector-panel-${tab.id}`}
              id={`inspector-tab-${tab.id}`}
              tabIndex={detailTab === tab.id ? 0 : -1}
              className={cn(
                "rounded-full border px-3 py-2 text-xs font-semibold uppercase tracking-[0.16em] transition-[background-color,border-color,color,opacity,scale] duration-150 ease-out aria-selected:transition-[scale] motion-safe:enabled:active:scale-[0.97] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-[var(--accent)] disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:border-[var(--line)]",
                detailTab === tab.id
                  ? "border-[color:var(--accent)] bg-[color:var(--accent-soft)] text-[var(--ink)] forced-colors:border-[Highlight] forced-colors:bg-[Highlight] forced-colors:text-[HighlightText] forced-colors:forced-color-adjust-none"
                  : "border-[var(--line)] bg-[var(--surface-1)] text-[var(--muted)] hover:border-[color:var(--accent)]/30",
              )}
            >
              {tab.label}
            </button>
          );
        })}
      </div>

      {!result ? (
        <div
          id="inspector-panel-overview"
          role="tabpanel"
          aria-labelledby="inspector-tab-overview"
          tabIndex={0}
          className="mt-5 rounded-[24px] border border-[var(--line)] bg-[var(--surface-1)] p-5 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
        >
          <div className="flex items-center gap-3 text-[var(--muted)]">
            {isActive ? (
              // Spin a wrapper element, not the SVG itself: transforms on SVG
              // elements are not hardware accelerated in several browsers.
              <span className="inline-flex animate-spin">
                <LoaderCircle className="h-5 w-5 text-[var(--accent)]" aria-hidden="true" />
              </span>
            ) : (
              <CircleAlert className={cn("h-5 w-5", job.status === "failed" ? "text-[var(--danger)]" : "text-[var(--muted)]")} aria-hidden="true" />
            )}
            <div className="text-[0.6875rem] uppercase tracking-[0.18em]">Status</div>
          </div>
          <div className="mt-4 flex items-center justify-between gap-3 text-sm text-[var(--muted)]">
            <span>{job.progressLabel}</span>
            {isActive ? <span className="tabular-nums">{Math.round(job.progressPercent * 100)}%</span> : null}
          </div>
          {isActive ? (
            <div className="mt-3">
              <Progress value={job.progressPercent * 100} label={`${job.fileName}: ${job.progressLabel}`} />
            </div>
          ) : null}
          <p className="mt-4 text-sm leading-6 text-[var(--muted)]">
            {errorDisplay?.summary ?? "Results, charts, and file details will appear here as soon as analysis finishes."}
          </p>
          {errorDisplay?.detail ? (
            <details className="mt-3 rounded-[18px] border border-[var(--line)] bg-[var(--surface-0)] px-4 py-3 text-sm leading-6 text-[var(--muted)]">
              <summary className="cursor-pointer font-semibold text-[var(--ink)]">Technical details</summary>
              <p className="mt-3">{errorDisplay.detail}</p>
            </details>
          ) : null}
        </div>
      ) : null}

      {result && detailTab === "overview" ? (
        <div id="inspector-panel-overview" role="tabpanel" aria-labelledby="inspector-tab-overview" tabIndex={0} className="mt-5 space-y-4 rounded-[24px] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-[var(--accent)]">
          <section className="rounded-[24px] border border-[var(--line)]/80 bg-[var(--surface-1)] p-5">
            <h3 className="text-[0.6875rem] uppercase tracking-[0.18em] text-[var(--muted)]">Loudness</h3>
            <div className="mt-4 grid gap-3 md:grid-cols-2">
              <InspectorMetric label="Integrated" value={formatIntegratedLufs(result.metrics)} hint={result.metrics.integratedValid === false ? describeIntegratedInvalidReason(result.metrics.integratedInvalidReason) : "Loudness of the whole file"} accent />
              <InspectorMetric label="Ungated" value={formatLoudnessReading(result.metrics.ungatedLufs)} hint="Average with quiet parts included" />
              <InspectorMetric label="Max momentary" value={formatLoudnessReading(result.metrics.maxMomentaryLufs)} hint="400 ms window" />
              <InspectorMetric label="Max short-term" value={formatLoudnessReading(result.metrics.maxShortTermLufs)} hint="3 second window" />
            </div>
          </section>

          <section className="rounded-[24px] border border-[var(--line)]/80 bg-[var(--surface-1)] p-5">
            <h3 className="text-[0.6875rem] uppercase tracking-[0.18em] text-[var(--muted)]">Peaks and dynamics</h3>
            <div className="mt-4 grid gap-3 md:grid-cols-2">
              <InspectorMetric label="True peak" value={formatPeakDbtp(result.metrics.truePeakDbtp)} hint="Highest level, including between samples" problem={overLimitText(result.metrics.truePeakDbtp)} accent />
              <InspectorMetric label="Sample peak" value={formatDb(result.metrics.samplePeakDbfs, "dBFS")} hint="Highest single sample" />
              <InspectorMetric label="LRA" value={formatLoudnessRange(result.metrics)} hint={result.metrics.loudnessRangeValid === false ? "Too short to measure a range" : result.metrics.loudnessRangeUnstable === true ? "Under 60 seconds, so this may not be reliable" : "Loudness range"} />
              <InspectorMetric label="Timeline points" value={String(result.metrics.timeline.timeSeconds.length)} hint="Momentary, short-term, and peak samples" />
            </div>
          </section>

          {analysisMode === "targeted" && selectedTarget ? (
            <section className="rounded-[24px] border border-[var(--line)]/80 bg-[var(--surface-1)] p-5">
              <h3 className="text-[0.6875rem] uppercase tracking-[0.18em] text-[var(--muted)]">Normalization and delivery</h3>
              <div className="mt-4 grid gap-3 md:grid-cols-2">
                <InspectorMetric label="Gain to reach target" value={formatRelativeDb(shownGain?.unclampedTargetDeltaDb)} hint="Ignores the true peak limit" />
                <InspectorMetric label="Suggested gain" value={formatRelativeDb(shownGain?.targetDeltaDb)} hint={shownGain?.normalizationLimited ? "Held at the true peak limit" : "To reach the target"} accent={shownGain?.normalizationLimited} />
                <InspectorMetric label="Projected peak" value={formatPeakDbtp(shownGain?.projectedTruePeakDbtp)} hint="After the suggested gain" problem={overLimitText(shownGain?.projectedTruePeakDbtp)} />
                <InspectorMetric label="Policy" value={gainPolicyDefinition(selectedTarget.policy).label} hint={GAIN_POLICY_LEGEND} />
              </div>
              <div className="mt-4 flex flex-wrap gap-2">
                <Badge className="border-[var(--line)] bg-[var(--surface-0)] text-[var(--muted)]">Target {formatPresetLufs(selectedTarget.loudnessTargetLufs)}</Badge>
                <Badge className="border-[var(--line)] bg-[var(--surface-0)] text-[var(--muted)]">True peak limit <span className="ml-1 normal-case">{peakLimit}</span></Badge>
                {selectedCompliance ? (
                  <Badge className={complianceToneClass(selectedCompliance.state)}>
                    Delta {formatRelativeLu(selectedCompliance.deltaFromTargetLufs)}
                  </Badge>
                ) : null}
              </div>
            </section>
          ) : (
            <section className="rounded-[24px] border border-[var(--line)]/80 bg-[var(--surface-1)] p-5 text-sm leading-6 text-[var(--muted)]">
              <div className="text-[0.6875rem] uppercase tracking-[0.18em] text-[var(--muted)]">No target active</div>
              <p className="mt-3">
                These numbers are the measured source values. No suggested gain or verdict applies.
              </p>
            </section>
          )}

          <section className="rounded-[24px] border border-[var(--line)]/80 bg-[var(--surface-1)] p-5">
            <h3 className="text-[0.6875rem] uppercase tracking-[0.18em] text-[var(--muted)]">Technical details</h3>
            <div className="mt-4 grid gap-3 md:grid-cols-2">
              <InspectorMetric label="Decoder" value={result.metadata.decoderLabel} hint={result.metadata.decoderSummary} accent />
              <InspectorMetric label="Source" value={formatSourceFormatLabel(result.metadata.sourceFormat)} hint={result.metadata.mimeType || "Audio source"} />
              <InspectorMetric
                label={result.metadata.decoderMode === "browser-audio" ? "Decoded sample rate" : "Sample rate"}
                value={`${result.metadata.sampleRate.toLocaleString("en-GB")} Hz`}
                hint={result.metadata.decoderMode === "browser-audio" ? "PCM rate used for analysis" : "Parsed sample rate"}
              />
              <InspectorMetric label="Channels" value={String(result.metadata.channelCount)} hint={result.metadata.channelLayout.name} />
            </div>
          </section>

          {/* The panel uses the pre-mixed --warning-line / --warning-soft tokens
              rather than /30 and /12 opacity utilities: those compile to a
              fallback that resolves to the solid --warning on engines without
              color-mix, which would put warning-coloured text on a
              warning-coloured panel. */}
          {selectedWarnings.length ? (
            <section className="rounded-[24px] border border-[var(--warning-line)] bg-[var(--warning-soft)] p-5">
              <div className="flex items-center gap-2 text-[0.6875rem] uppercase tracking-[0.18em] text-[var(--warning)]">
                <CircleAlert className="h-4 w-4" aria-hidden="true" />
                Warnings
              </div>
              <div className="mt-4 space-y-2 text-sm leading-6 text-[var(--ink)]/85">
                {selectedWarnings.map((note) => (
                  <div key={note} className="rounded-[18px] border border-[var(--line)] bg-[var(--surface-2)]/60 px-4 py-3">
                    {note}
                  </div>
                ))}
              </div>
            </section>
          ) : null}
        </div>
      ) : null}

      {result && detailTab === "timeline" ? (
        <div id="inspector-panel-timeline" role="tabpanel" aria-labelledby="inspector-tab-timeline" className="mt-5 space-y-4">
          <section className="rounded-[24px] border border-[var(--line)]/80 bg-[var(--surface-1)] p-3 sm:p-5">
            <TimelineChart timeline={result.metrics.timeline} target={analysisMode === "targeted" ? selectedTarget : null} />
          </section>
          <div className="grid gap-3 md:grid-cols-3">
            <InspectorMetric label="Timeline step" value={`${result.metrics.timeline.stepDurationSeconds.toFixed(1)} s`} />
            <InspectorMetric label="Timeline points" value={String(result.metrics.timeline.timeSeconds.length)} hint="Momentary, short-term, and peak samples" />
            <InspectorMetric label="Analysis time" value={formatTimestamp(result.analyzedAt)} />
          </div>
        </div>
      ) : null}

      {result && detailTab === "metadata" ? (
        <div id="inspector-panel-metadata" role="tabpanel" aria-labelledby="inspector-tab-metadata" tabIndex={0} className="mt-5 grid gap-4 rounded-[24px] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-[var(--accent)] xl:grid-cols-2">
          <section className="rounded-[24px] border border-[var(--line)]/80 bg-[var(--surface-1)] p-5">
            <div className="grid gap-3 md:grid-cols-2">
              <InspectorMetric
                label={result.metadata.decoderMode === "browser-audio" ? "Decoded sample rate" : "Sample rate"}
                value={`${result.metadata.sampleRate.toLocaleString("en-GB")} Hz`}
                hint={result.metadata.decoderMode === "browser-audio" ? "PCM rate used for analysis" : "Source sample rate"}
                accent
              />
              {getSourceBitDepth(result.metadata) == null
                ? <InspectorMetric label="Bit depth" value="Not known" hint="Decoded as 32-bit float" />
                : <InspectorMetric label="Bit depth" value={`${getSourceBitDepth(result.metadata)}-bit`} hint="Parsed container depth" />}
              <InspectorMetric label="Channels" value={String(result.metadata.channelCount)} hint={result.metadata.channelLayout.name} />
              <InspectorMetric label="Channel layout" value={result.metadata.channelLayout.guessed ? "Assumed" : "From file"} hint={result.metadata.channelLayout.labels.join(" / ")} />
              <InspectorMetric label="Frame count" value={result.metadata.frameCount.toLocaleString("en-GB")} />
              <InspectorMetric label="Duration" value={formatDuration(result.metadata.durationSeconds)} />
              {processingLabel ? <InspectorMetric label="Processing time" value={processingLabel} hint="Read, decode, and analysis for this run" /> : null}
            </div>
          </section>

          <section className="rounded-[24px] border border-[var(--line)]/80 bg-[var(--surface-1)] p-5">
            <div className="text-[0.6875rem] uppercase tracking-[0.18em] text-[var(--muted)]">Container and decode path</div>
            <div className="mt-4 space-y-3 break-words text-sm leading-6 text-[var(--muted)]">
              <div className="rounded-[18px] border border-[var(--line)] bg-[var(--surface-0)] px-4 py-3">
                <span className="font-semibold text-[var(--ink)]">Container</span>: {formatSourceFormatLabel(result.metadata.sourceFormat)}
              </div>
              <div className="rounded-[18px] border border-[var(--line)] bg-[var(--surface-0)] px-4 py-3">
                <span className="font-semibold text-[var(--ink)]">Decoder mode</span>: {formatDecoderModeLabel(result.metadata.decoderMode)}
              </div>
              <div className="rounded-[18px] border border-[var(--line)] bg-[var(--surface-0)] px-4 py-3">
                <span className="font-semibold text-[var(--ink)]">Decoder summary</span>: {result.metadata.decoderSummary}
              </div>
              <div className="rounded-[18px] border border-[var(--line)] bg-[var(--surface-0)] px-4 py-3">
                <span className="font-semibold text-[var(--ink)]">Policy</span>: {selectedTarget ? gainPolicyDefinition(selectedTarget.policy).label : "Measure only"}
              </div>
              {result.metadata.decodeNotes.map((note) => (
                <div key={note} className="rounded-[18px] border border-[var(--line)] bg-[var(--surface-0)] px-4 py-3">
                  {note}
                </div>
              ))}
            </div>
          </section>
        </div>
      ) : null}
    </Card>
  );
});







