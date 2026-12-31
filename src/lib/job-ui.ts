import {
  decodeFailureSummary,
  inferDecodeFailureCode,
} from "@/audio/decode-budget";
import { complianceScreenName, getComplianceSummary, isIncompleteResult } from "@/audio/compliance";
import { isPausedAnalysisJob, isUnverifiedAnalysisJob } from "@/lib/session-selectors";
import { complianceToneClass, statusToneClass } from "@/lib/status-tone";
import type { AnalysisJob, AnalysisMode } from "@/types/audio";

export interface JobErrorDisplay {
  summary: string;
  detail: string | null;
}

export type JobBadgeKey =
  | "status"
  | "imported"
  | "restored"
  | "integrated-unavailable"
  | "compliance"
  | "target"
  | "measure-only"
  | "decoder";

export interface JobBadgeDescriptor {
  key: JobBadgeKey;
  label: string;
  className?: string;
}

export function describeJobBadges(
  job: AnalysisJob,
  analysisMode: AnalysisMode,
): JobBadgeDescriptor[] {
  const compliance = job.result ? getComplianceSummary(job.result) : null;
  const incomplete = job.result != null && isIncompleteResult(job.result);
  const paused = isPausedAnalysisJob(job);
  const badges: JobBadgeDescriptor[] = [];

  // "Complete" beside "Incomplete" would read as a contradiction.
  if (!incomplete || job.status !== "complete") {
    badges.push({
      key: "status",
      label: paused ? "Paused" : job.status,
      className: paused ? "tone-warning" : statusToneClass(job.status),
    });
  }

  if (isUnverifiedAnalysisJob(job)) {
    badges.push({ key: "imported", label: "Unverified import", className: "tone-warning" });
  }
  if (job.restored) {
    badges.push({
      key: "restored",
      label: "Restored",
      className: "border-[var(--line)] bg-[var(--surface-0)] text-[var(--muted)]",
    });
  }
  if (job.result?.metrics.integratedValid === false) {
    badges.push({
      key: "integrated-unavailable",
      label: "Integrated unavailable",
      className: "tone-warning",
    });
  }
  // Takes the verdict's place, in Measure only as well.
  if (incomplete) {
    badges.push({ key: "compliance", label: "Incomplete", className: "tone-warning" });
  }
  if (compliance) {
    badges.push({
      key: "compliance",
      label: complianceScreenName(compliance.state),
      className: complianceToneClass(compliance.state),
    });
  }
  if (job.result?.target) {
    badges.push({ key: "target", label: job.result.target.label });
  }
  if (analysisMode === "measure-only" && job.result) {
    badges.push({ key: "measure-only", label: "Measure only" });
  }
  if (job.result?.metadata.decoderLabel) {
    badges.push({
      key: "decoder",
      label: job.result.metadata.decoderLabel,
      className: "max-w-full break-words border-[var(--line)] bg-[var(--surface-0)] text-[var(--muted)]",
    });
  }

  return badges;
}

export function describeResultBadges(
  job: AnalysisJob,
  analysisMode: AnalysisMode,
  includeDecoder = false,
) {
  const described = describeJobBadges(job, analysisMode);
  const primary = described.find((badge) => badge.key === "compliance") ??
    described.find((badge) => badge.key === "integrated-unavailable") ??
    described.find((badge) => badge.key === "measure-only");
  const imported = described.find((badge) => badge.key === "imported");
  const decoder = includeDecoder
    ? described.find((badge) => badge.key === "decoder")
    : undefined;
  return [primary, imported, decoder].filter(
    (badge): badge is JobBadgeDescriptor => badge != null,
  );
}

const ERROR_DETAIL_SEPARATOR = "\n\nTechnical details:\n";

export function composeJobError(summary: string, detail?: string | null) {
  const cleanSummary = summary.trim();
  const cleanDetail = detail?.trim();
  return cleanDetail && cleanDetail !== cleanSummary
    ? `${cleanSummary}${ERROR_DETAIL_SEPARATOR}${cleanDetail}`
    : cleanSummary;
}

export function getJobErrorDisplay(message?: string | null): JobErrorDisplay | null {
  if (!message) {
    return null;
  }

  const trimmed = message.trim();
  if (!trimmed) {
    return null;
  }

  const detailOffset = trimmed.indexOf(ERROR_DETAIL_SEPARATOR);
  if (detailOffset >= 0) {
    return {
      summary: trimmed.slice(0, detailOffset).trim(),
      detail: trimmed.slice(detailOffset + ERROR_DETAIL_SEPARATOR.length).trim() || null,
    };
  }

  const lower = trimmed.toLowerCase();

  if (lower.startsWith("truepeak couldn't decode this file") && lower.includes("try ")) {
    return { summary: trimmed, detail: null };
  }

  if (
    lower.includes("worker failed") ||
    lower.includes("worker could not") ||
    lower.includes("workers could not start")
  ) {
    return {
      summary: "Analysis stopped because the local worker failed. Retry analysis. If it fails again, reload the page.",
      detail: trimmed,
    };
  }

  if (
    lower.includes("couldn't decode this file") ||
    lower.includes("browser decode failed:") ||
    lower.includes("primary decode failed:") ||
    lower.includes("compatibility decode failed:")
  ) {
    return {
      summary: decodeFailureSummary("decode-failed"),
      detail: trimmed,
    };
  }

  if (lower.includes("original file handle was not available")) {
    return {
      summary: "TruePeak no longer has this file's audio. Add the file again to analyze it.",
      detail: null,
    };
  }

  const inferredCode = inferDecodeFailureCode(trimmed);
  if (inferredCode) {
    return {
      summary: decodeFailureSummary(inferredCode),
      detail: trimmed,
    };
  }

  return {
    summary: trimmed,
    detail: null,
  };
}

export function getViewOnlyHint(job: AnalysisJob) {
  if (job.imported) {
    return "This imported result is view-only and has not been verified against local audio. Add the source file again to analyze it locally.";
  }
  if (job.restored) {
    return "This restored result is view-only. Add the source file again to re-analyze it.";
  }
  return null;
}

export function buildRecoveryNotice({
  restoredCount,
  invalidRecordCount,
  overflowRecordCount,
  interruptedFileCount,
}: {
  restoredCount: number;
  invalidRecordCount: number;
  overflowRecordCount: number;
  interruptedFileCount: number;
}) {
  const parts = [
    restoredCount > 0
      ? `Restored ${restoredCount} view-only result${restoredCount === 1 ? "" : "s"} from your last session. ${restoredCount === 1 ? "Add the source file again to re-analyze it. If it measures the same, it replaces the view-only result." : "Add the source files again to re-analyze them. Files that measure the same replace their view-only results."}`
      : null,
    invalidRecordCount > 0
      ? `${invalidRecordCount} saved result${invalidRecordCount === 1 ? " was" : "s were"} damaged and couldn't be restored.`
      : null,
    interruptedFileCount > 0
      ? `${interruptedFileCount} file${interruptedFileCount === 1 ? "" : "s"} hadn't finished. Add ${interruptedFileCount === 1 ? "it" : "them"} again to analyze ${interruptedFileCount === 1 ? "it" : "them"}.`
      : null,
    overflowRecordCount > 0
      ? `${overflowRecordCount} more saved result${overflowRecordCount === 1 ? " doesn't" : "s don't"} fit: a session holds up to 1,000 files.`
      : null,
  ].filter((part): part is string => part != null);

  return parts.length ? parts.join(" ") : null;
}

export function buildReplacedNotice(count: number) {
  return count === 1
    ? "1 restored result was replaced by the file you added."
    : `${count} restored results were replaced by the files you added.`;
}

/**
 * Clear and Remove leave results in browser storage that another open tab owns.
 * Says so, because this tab's next reload shows those results again.
 */
export function buildKeptForPeersNotice(action: "clear" | "remove", keptCount: number) {
  const one = keptCount === 1;
  return [
    ...(action === "clear" ? ["Cleared this session."] : []),
    `${keptCount} saved result${one ? " was" : "s were"} kept because another TruePeak tab that still looks open owns ${one ? "it" : "them"}.`,
    `${one ? "It" : "They"} may come back here after a reload. ${action === "clear" ? "Clear the session" : `Remove ${one ? "it" : "them"}`} in that tab too.`,
  ].join(" ");
}

export function buildBatchIdleAnnouncement(
  jobs: readonly AnalysisJob[],
  batchJobIds: ReadonlySet<string>,
) {
  const batchJobs = jobs.filter((job) => batchJobIds.has(job.id));
  if (
    batchJobs.length === 0 ||
    batchJobs.some(
      (job) =>
        job.status !== "complete" &&
        job.status !== "failed" &&
        job.status !== "canceled",
    )
  ) {
    return null;
  }

  let completed = 0;
  let failed = 0;
  let canceled = 0;
  for (const job of batchJobs) {
    if (job.status === "complete") completed += 1;
    else if (job.status === "failed") failed += 1;
    else canceled += 1;
  }

  const finished = batchJobs.length === 1 ? "1 file finished." : `All ${batchJobs.length} files finished.`;
  if (completed === batchJobs.length) {
    return finished;
  }
  const outcomes = [
    completed ? `${completed} completed` : null,
    failed ? `${failed} failed` : null,
    canceled ? `${canceled} canceled` : null,
  ].filter(Boolean);
  return `${finished} ${outcomes.join(", ")}.`;
}
