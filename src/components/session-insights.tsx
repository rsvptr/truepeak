"use client";

import { memo, useMemo } from "react";
import {
  ArrowUpRight,
  AudioLines,
  BarChart3,
  CircleAlert,
  Lightbulb,
  ShieldCheck,
  Sparkles,
  Waves,
} from "lucide-react";
import {
  formatDuration,
  formatIntegratedLufs,
  formatLoudnessRange,
  formatLufs,
  formatPeakDbtp,
  formatPresetLufs,
  formatPresetPeakDbtp,
  formatRelativeDb,
  roundToMeasurementPrecision,
} from "@/lib/format";
import { getShownGain, isTruePeakOverLimit } from "@/audio/compliance";
import {
  type SessionStats,
} from "@/lib/session-selectors";
import { describeResultBadges } from "@/lib/job-ui";
import type { AnalysisMode, TargetPreset } from "@/types/audio";
import { MetricReading } from "@/components/metric-reading";
import { SessionMetricTile } from "@/components/session-metric-tile";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";

interface SessionInsightsPanelProps {
  sessionStats: SessionStats;
  currentTarget: TargetPreset | null;
  analysisMode: AnalysisMode;
  historyEnabled: boolean;
  recentSessionCount: number;
  onOpenCompare: () => void;
  onOpenQueue?: () => void;
  onOpenJob: (jobId: string) => void;
}

const listFormatter = new Intl.ListFormat("en-GB", { type: "conjunction" });

/** "mono and stereo" rather than speaker lists such as "C" and "L / R". */
function describeLayouts(jobs: SessionStats["readyJobs"]) {
  const names = jobs.map(({ result }) => {
    const { labels } = result.metadata.channelLayout;
    if (labels.length === 1) return "mono";
    if (labels.length === 2) return "stereo";
    if (labels.includes("LFE")) return `${labels.length - 1}.1`;
    return `${labels.length}-channel`;
  });
  return listFormatter.format(new Set(names));
}

function sampleRateItem(sampleRates: number[]) {
  const rates = listFormatter.format(sampleRates.map((rate) => `${rate / 1000} kHz`));
  return {
    title: "Sample rates differ",
    body: `This session has ${rates} files. That's fine for measuring. If your delivery spec asks for one rate, convert the others first.`,
    tone: "default" as const,
  };
}

function RecommendationCard({
  title,
  body,
  tone,
}: {
  title: string;
  body: string;
  tone: "default" | "warn" | "good";
}) {
  const className =
    tone === "warn"
      ? "tone-warning"
      : tone === "good"
        ? "tone-success"
        : "border-[var(--line)] bg-[var(--surface-1)] text-[var(--muted)]";

  return (
    <div className={`rounded-[22px] border p-4 ${className}`}>
      <div className="font-semibold text-[var(--ink)]">{title}</div>
      <div className="mt-2 break-words text-sm leading-6">{body}</div>
    </div>
  );
}

export const SessionInsightsPanel = memo(function SessionInsightsPanel({
  sessionStats,
  currentTarget,
  analysisMode,
  historyEnabled,
  recentSessionCount,
  onOpenCompare,
  onOpenQueue,
  onOpenJob,
}: SessionInsightsPanelProps) {
  const {
    attentionJobs,
    averageIntegrated,
    averageMove,
    averagePeak,
    batchDirection,
    ceilingLimitedJobs,
    channelLayouts: layouts,
    complianceCounts,
    decoderMix,
    highestProjectedPeak,
    hottestPeakJob,
    incompleteCount,
    invalidIntegratedCount,
    largestMoveJob,
    longestJob,
    measureOnlyFocusJobs,
    quietestJob,
    readyJobs,
    sampleRates,
    targetedFocusJobs,
    unverifiedCount,
    widestRangeJob,
  } = sessionStats;
  // Small batches often have one file win both categories at once; fold
  // them into a single tile instead of repeating the file name (UX-011).
  const widestIsLongest = widestRangeJob != null && longestJob != null && widestRangeJob.id === longestJob.id;

  const recommendations = useMemo(() => {
    const items: Array<{ title: string; body: string; tone: "default" | "warn" | "good" }> = [];

    if (unverifiedCount) {
      items.push({
        title: "Imported results are unverified",
        body: unverifiedCount === 1
          ? "1 result came from a session file, so TruePeak can't confirm it. Add the audio file again before you rely on it for delivery."
          : `${unverifiedCount} results came from a session file, so TruePeak can't confirm them. Add the audio files again before you rely on them for delivery.`,
        tone: "warn",
      });
    }

    if (incompleteCount) {
      items.push({
        title: "Some files look incomplete",
        body: incompleteCount === 1
          ? "1 file is shorter than it says it should be, so its readings cover only part of the program. Export or copy it again."
          : `${incompleteCount} files are shorter than they say they should be, so their readings cover only part of the program. Export or copy them again.`,
        tone: "warn",
      });
    }

    if (invalidIntegratedCount) {
      items.push({
        title: "Some files have no loudness reading",
        body: analysisMode === "targeted"
          ? invalidIntegratedCount === 1
            ? "1 file is silent, too short, or too quiet. It gets no verdict and is left out of the averages. Check how it was exported."
            : `${invalidIntegratedCount} files are silent, too short, or too quiet. They get no verdict and are left out of the averages. Check how they were exported.`
          : `${invalidIntegratedCount} file${invalidIntegratedCount === 1 ? " is" : "s are"} too short or below the loudness gate. Those files are excluded from averages, target guidance, compliance counts, and integrated-loudness comparisons.`,
        tone: "warn",
      });
    }

    if (analysisMode === "targeted" && currentTarget) {
      if (ceilingLimitedJobs.length) {
        items.push({
          title: "Some files have a peak problem",
          body: ceilingLimitedJobs.length === 1
            ? "In 1 file, true peak is over the limit, or would go over it at exactly the target loudness. Open the file to see what to do."
            : `In ${ceilingLimitedJobs.length} files, true peak is over the limit, or would go over it at exactly the target loudness. Open each file to see what to do.`,
          tone: "warn",
        });
      }

      if (sampleRates.length > 1) {
        items.push(sampleRateItem(sampleRates));
      }

      const validTargetedCount =
        complianceCounts["on-target"] +
        complianceCounts["above-target"] +
        complianceCounts["below-target"] +
        complianceCounts["ceiling-limited"];
      const needsAdjustment =
        complianceCounts["above-target"] +
        complianceCounts["below-target"] +
        complianceCounts["ceiling-limited"];
      if (validTargetedCount > 0 && needsAdjustment > 0) {
        const allBelow = batchDirection === "below";
        const allAbove = batchDirection === "above";
        items.push({
          title: allBelow
            ? "Every file is below target"
            : allAbove
              ? "Every file is above target"
              : "Some files miss the target",
          body: allBelow
            ? `Every valid result is quieter than the ${currentTarget.label} target. Check each file's suggested gain and projected peak before you turn it up.`
            : allAbove
              ? `Every valid result is louder than the ${currentTarget.label} target. Turn each file down by its suggested gain before delivery.`
              : `${needsAdjustment} of ${validTargetedCount} measured file${validTargetedCount === 1 ? "" : "s"} ${needsAdjustment === 1 ? "needs a gain change or has" : "need a gain change or have"} a true peak problem. Open Compare and choose Status board to see which.`,
          tone: "warn",
        });
      }

      if (
        !items.length &&
        validTargetedCount > 0 &&
        complianceCounts["on-target"] === validTargetedCount
      ) {
        items.push({
          title: "Every measured file is on target",
          body: `Loudness is within tolerance of ${currentTarget.label}, and no true peak is over its limit.`,
          tone: "good",
        });
      }

      return items;
    }

    if (hottestPeakJob && roundToMeasurementPrecision(hottestPeakJob.result.metrics.truePeakDbtp) > -1) {
      items.push({
        title: "True peak is above -1 dBTP",
        body: `The highest is ${formatPeakDbtp(hottestPeakJob.result.metrics.truePeakDbtp)}, in ${hottestPeakJob.fileName}. That leaves little or no room to add gain.`,
        tone: "warn",
      });
    }

    if (layouts.length > 1) {
      items.push({
        title: "Channel layouts are mixed",
        body: `This session has ${describeLayouts(readyJobs)} files. Keep that in mind when you compare their integrated loudness.`,
        tone: "default",
      });
    }

    if (sampleRates.length > 1) {
      items.push(sampleRateItem(sampleRates));
    }

    if (!items.length) {
      items.push({
        title: "Nothing to flag",
        body: "In the files measured so far, no true peak is above -1 dBTP, and the channel layout and sample rate are the same.",
        tone: "good",
      });
    }

    return items;
  }, [
    analysisMode,
    ceilingLimitedJobs.length,
    complianceCounts,
    batchDirection,
    currentTarget,
    hottestPeakJob,
    incompleteCount,
    invalidIntegratedCount,
    layouts.length,
    readyJobs,
    sampleRates,
    unverifiedCount,
  ]);

  const focusJobs = analysisMode === "targeted" ? targetedFocusJobs : measureOnlyFocusJobs;

  if (!readyJobs.length) {
    return (
      <Card className="p-8 text-center">
        <div className="mx-auto flex h-16 w-16 items-center justify-center rounded-[22px] border border-[var(--line)] bg-[var(--surface-1)] text-[var(--muted)]">
          <Lightbulb className="h-7 w-7" aria-hidden="true" />
        </div>
        <h2 className="mt-5 text-2xl font-semibold text-[var(--ink)]">No insights yet</h2>
        <p className="mt-3 text-sm leading-6 text-[var(--muted)]">
          When the first file finishes, this tab lists what to fix or check.
        </p>
        {onOpenQueue ? (
          <Button type="button" size="sm" variant="secondary" onClick={onOpenQueue} className="mt-5">
            <AudioLines className="h-4 w-4" aria-hidden="true" />
            Go to files
          </Button>
        ) : null}
      </Card>
    );
  }

  return (
    <section className="space-y-6">
      {/* Recommendations lead the view (UX-011): on mobile, the counter
          tiles below used to push "What stands out in this batch" past a
          full screen of scrolling before it was reachable. */}
      <Card className="p-5 sm:p-6">
        <div className="flex items-center gap-3">
          <Sparkles className="h-5 w-5 shrink-0 text-[var(--accent)]" aria-hidden="true" />
          <h2 className="text-2xl font-semibold text-[var(--ink)]">What stands out in this batch</h2>
        </div>
        <div className="mt-5 space-y-3">
          {recommendations.map((recommendation) => (
            <RecommendationCard
              key={recommendation.title}
              title={recommendation.title}
              body={recommendation.body}
              tone={recommendation.tone}
            />
          ))}
        </div>
      </Card>
      <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-6">
        {analysisMode === "targeted" ? (
          <>
            <SessionMetricTile label="On target" value={String(complianceCounts["on-target"])} hint="Already inside the current target window" accent />
            <SessionMetricTile label="Needs gain" value={String(complianceCounts["below-target"])} hint="Below target, with no peak problem" />
            <SessionMetricTile label="Needs attention" value={String(attentionJobs.length)} hint="Outside target, incomplete, or integrated unavailable" />
            <SessionMetricTile label="Average suggested gain" value={averageMove == null ? "n/a" : formatRelativeDb(averageMove)} hint="Across files with a suggested gain" />
            <SessionMetricTile label="Highest projected peak" value={highestProjectedPeak ? formatPeakDbtp(highestProjectedPeak.result.metrics.projectedTruePeakDbtp) : "n/a"} hint={highestProjectedPeak ? highestProjectedPeak.fileName : "Waiting for completed files"} overCeiling={highestProjectedPeak != null && isTruePeakOverLimit(highestProjectedPeak.result.metrics.projectedTruePeakDbtp, highestProjectedPeak.result.target)} />
            <SessionMetricTile label="Saved history" value={historyEnabled ? "On" : "Off"} hint={historyEnabled ? `${recentSessionCount} saved ${recentSessionCount === 1 ? "summary" : "summaries"} available` : "Saved history is off; recovery storage is separate"} />
          </>
        ) : (
          <>
            <SessionMetricTile label="Completed" value={String(readyJobs.length)} hint="Files with measured loudness data" accent />
            <SessionMetricTile label="Average LUFS" value={formatLufs(averageIntegrated)} hint="Average across valid integrated readings" />
            <SessionMetricTile label="Average peak" value={formatPeakDbtp(averagePeak)} hint="True peak average across completed files" />
            {widestIsLongest && widestRangeJob ? (
              <SessionMetricTile
                label="Widest LRA and longest file"
                value={formatLoudnessRange(widestRangeJob.result.metrics)}
                hint={`${widestRangeJob.fileName} • ${formatDuration(widestRangeJob.result.metadata.durationSeconds)}`}
              />
            ) : (
              <>
                <SessionMetricTile label="Widest LRA" value={widestRangeJob ? formatLoudnessRange(widestRangeJob.result.metrics) : "n/a"} hint={widestRangeJob ? widestRangeJob.fileName : "Waiting for completed files"} />
                <SessionMetricTile label="Longest file" value={longestJob ? formatDuration(longestJob.result.metadata.durationSeconds) : "n/a"} hint={longestJob ? longestJob.fileName : "Waiting for completed files"} />
              </>
            )}
            <SessionMetricTile label="Saved history" value={historyEnabled ? "On" : "Off"} hint={historyEnabled ? `${recentSessionCount} saved ${recentSessionCount === 1 ? "summary" : "summaries"} available` : "Saved history is off; recovery storage is separate"} />
          </>
        )}
      </div>

      <div className="grid grid-cols-[minmax(0,1fr)] gap-6 xl:grid-cols-[minmax(0,1.1fr)_minmax(360px,0.9fr)]">
        <div className="space-y-6">
          <Card className="p-5 sm:p-6">
            <div className="flex items-center gap-3">
              {analysisMode === "targeted" ? (
                <ShieldCheck className="h-5 w-5 shrink-0 text-[var(--accent)]" aria-hidden="true" />
              ) : (
                <Waves className="h-5 w-5 shrink-0 text-[var(--accent)]" aria-hidden="true" />
              )}
              <h2 className="text-2xl font-semibold text-[var(--ink)]">
                {analysisMode === "targeted" ? "Current preset" : "Readings as measured"}
              </h2>
            </div>

            {analysisMode === "targeted" && currentTarget ? (
              <>
                <p className="mt-2 text-sm leading-6 text-[var(--muted)]">{currentTarget.description}</p>
                <div className="mt-5 grid gap-3 sm:grid-cols-3">
                  <SessionMetricTile label="Target" value={formatPresetLufs(currentTarget.loudnessTargetLufs)} hint={currentTarget.label} accent />
                  <SessionMetricTile label="True peak limit" value={formatPresetPeakDbtp(currentTarget.truePeakCeilingDbtp)} hint={currentTarget.policy === "protect-true-peak" ? "Suggested gain stops here" : "Suggested gain isn't held to it"} />
                  <SessionMetricTile label="Tolerance" value={`±${currentTarget.toleranceLufs.toFixed(2)} LU`} hint={currentTarget.sourceLabel} />
                </div>
                <div className="mt-4 rounded-[20px] border border-[var(--line)] bg-[var(--surface-1)] px-4 py-3 text-sm leading-6 text-[var(--muted)]">
                  {currentTarget.referenceNote}
                </div>
                {currentTarget.referenceUrl ? (
                  <a
                    href={currentTarget.referenceUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="mt-4 inline-flex items-center gap-2 rounded-full border border-[var(--line)] bg-[var(--surface-0)] px-4 py-2 text-sm font-semibold text-[var(--ink)] transition-[border-color,color,background-color,scale] duration-150 ease-out hover:border-[var(--accent)] hover:text-[var(--accent-text)] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-[var(--accent)] motion-safe:active:scale-[0.97]"
                  >
                    View {currentTarget.sourceLabel}
                    <span className="sr-only"> (opens in a new tab)</span>
                    <ArrowUpRight className="h-4 w-4" aria-hidden="true" />
                  </a>
                ) : null}
              </>
            ) : (
              <>
                <p className="mt-2 text-sm leading-6 text-[var(--muted)]">
                  To get a suggested gain and a verdict for each file, switch to Targeted on Home.
                </p>
                <div className="mt-5 grid gap-3 sm:grid-cols-3">
                  <SessionMetricTile label="Mode" value="Measure only" hint="No normalization target applied" accent />
                  <SessionMetricTile label="Quietest" value={quietestJob ? formatIntegratedLufs(quietestJob.result.metrics) : "n/a"} hint={quietestJob ? quietestJob.fileName : "Waiting for a valid integrated measurement"} />
                  <SessionMetricTile label="Hottest peak" value={hottestPeakJob ? formatPeakDbtp(hottestPeakJob.result.metrics.truePeakDbtp) : "n/a"} hint={hottestPeakJob ? hottestPeakJob.fileName : "Waiting for completed files"} />
                </div>
              </>
            )}
          </Card>
        </div>

        {/* From xl the focus queue takes its own full-width row, or the half
            beside it stays empty for its whole height. */}
        <div className="grid grid-cols-[minmax(0,1fr)] gap-6 xl:contents">
          <Card className="p-5 sm:p-6">
            <div className="flex items-center gap-3">
              <BarChart3 className="h-5 w-5 shrink-0 text-[var(--accent)]" aria-hidden="true" />
              <h2 className="text-2xl font-semibold text-[var(--ink)]">Session profile</h2>
            </div>
            <div className="mt-5 space-y-3 text-sm leading-6 text-[var(--muted)]">
              <div className="rounded-[20px] border border-[var(--line)] bg-[var(--surface-1)] p-4">
                <div className="font-semibold text-[var(--ink)]">Decoder mix</div>
                <div className="mt-1 break-words">{decoderMix.map(([label, count]) => `${label} x${count}`).join(" | ")}</div>
              </div>
              <div className="rounded-[20px] border border-[var(--line)] bg-[var(--surface-1)] p-4">
                <div className="font-semibold text-[var(--ink)]">Sample rates</div>
                <div className="mt-1 break-words">{sampleRates.map((rate) => `${rate / 1000} kHz`).join(" | ")}</div>
              </div>
              <div className="rounded-[20px] border border-[var(--line)] bg-[var(--surface-1)] p-4">
                <div className="font-semibold text-[var(--ink)]">Channel layouts</div>
                <div className="mt-1 break-words">{layouts.join(" | ")}</div>
              </div>
              <div className="rounded-[20px] border border-[var(--line)] bg-[var(--surface-1)] p-4">
                <div className="font-semibold text-[var(--ink)]">{analysisMode === "targeted" ? "Largest suggested gain" : "Widest LRA"}</div>
                <div className="mt-1 break-words text-[var(--ink)]">
                  {analysisMode === "targeted"
                    ? largestMoveJob
                      ? `${largestMoveJob.fileName} (${formatRelativeDb(largestMoveJob.result.metrics.targetDeltaDb)})`
                      : "n/a"
                    : widestRangeJob
                      ? `${widestRangeJob.fileName} (${formatLoudnessRange(widestRangeJob.result.metrics)})`
                      : "n/a"}
                </div>
              </div>
            </div>
          </Card>

          <Card className="p-5 sm:p-6 xl:col-span-full">
            <div className="flex items-center gap-3">
              <CircleAlert className="h-5 w-5 shrink-0 text-[var(--accent)]" aria-hidden="true" />
              <h2 className="text-2xl font-semibold text-[var(--ink)]">Start with these files</h2>
            </div>
            <div className="mt-5 space-y-3">
              {focusJobs.length ? (
                focusJobs.map((job) => {
                  const badges = describeResultBadges(job, analysisMode, true);
                  return (
                    <div key={job.replacedJobId ?? job.id} className="min-w-0 overflow-hidden rounded-[22px] border border-[var(--line)] bg-[var(--surface-1)] p-4 [content-visibility:auto] [contain-intrinsic-size:auto_none_auto_190px]">
                      <div className="flex flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
                        <div className="min-w-0">
                          <div dir="auto" className="break-words text-left text-sm font-semibold text-[var(--ink)]">{job.fileName}</div>
                          <div className="mt-2 flex flex-wrap gap-2">
                            {badges.map((badge) => (
                              <Badge key={badge.key} className={badge.className}>{badge.label}</Badge>
                            ))}
                            <Badge className="border-[var(--line)] bg-[var(--surface-0)] text-[var(--muted)]">{formatDuration(job.result.metadata.durationSeconds)}</Badge>
                          </div>
                          <div className="mt-3 flex flex-wrap gap-x-5 text-sm leading-6 text-[var(--muted)]">
                            <span>Integrated {formatIntegratedLufs(job.result.metrics)}</span>
                            <span>
                              True peak{" "}
                              <span className="inline-block align-top">
                                <MetricReading value={formatPeakDbtp(job.result.metrics.truePeakDbtp)} overCeiling={analysisMode === "targeted" && isTruePeakOverLimit(job.result.metrics.truePeakDbtp, job.result.target)} />
                              </span>
                            </span>
                            <span>LRA {formatLoudnessRange(job.result.metrics)}</span>
                            {analysisMode === "targeted" ? <span>Gain {formatRelativeDb(getShownGain(job.result).targetDeltaDb)}</span> : null}
                          </div>
                        </div>
                        <Button type="button" size="sm" variant="secondary" onClick={() => onOpenJob(job.id)} aria-label={`Inspect ${job.fileName}`} className="shrink-0">
                          Inspect
                        </Button>
                      </div>
                    </div>
                  );
                })
              ) : (
                <div className="rounded-[22px] border border-dashed border-[var(--line)] bg-[var(--surface-1)] p-5 text-sm leading-6 text-[var(--muted)]">
                  No file stands out. All finished files are in Files and Compare.
                </div>
              )}
            </div>
            <div className="mt-5 flex flex-wrap gap-2">
              <Button type="button" size="sm" onClick={onOpenCompare}>
                <BarChart3 className="h-4 w-4" aria-hidden="true" />
                Open compare
              </Button>
              {hottestPeakJob ? (
                <Button type="button" size="sm" variant="secondary" onClick={() => onOpenJob(hottestPeakJob.id)} aria-label={`Inspect hottest peak ${hottestPeakJob.fileName}`}>
                  Inspect hottest peak
                </Button>
              ) : null}
            </div>
          </Card>
        </div>
      </div>
    </section>
  );
});
