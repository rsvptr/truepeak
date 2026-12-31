"use client";

import { useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import {
  countQueueJobs,
  deriveBatchProgress,
  deriveSessionStats,
  queueJobMatchesView,
  sortQueueJobs,
} from "@/lib/session-selectors";
import type { QueueFilter, QueueSort, WorkspaceTab } from "@/lib/workspace-route";
import type { AnalysisJob, AnalysisMode, TargetPreset } from "@/types/audio";

export interface UseQueueViewOptions {
  activeTarget: TargetPreset;
  activeWorkspaceTab: WorkspaceTab;
  analysisMode: AnalysisMode;
  completedJobs: AnalysisJob[];
  jobs: AnalysisJob[];
  parallelLimit: number;
  queueFilter: QueueFilter;
  queueSearchDraft: string;
  queueSort: QueueSort;
  selectedJobId: string | null;
}

const RESULT_ANNOUNCEMENT_DELAY_MS = 600;

/**
 * Defers a new filter, sort or search, so its control answers before the list
 * renders. Files that arrive or change are not deferred, and they also end a
 * wait that is still going on: a deferred render restarts on every update, so
 * during a batch it might not finish until the last file has.
 */
export function useDeferredView<T>(value: T, jobs: AnalysisJob[]) {
  const current = useMemo(() => ({ jobs, value }), [jobs, value]);
  const lagging = useDeferredValue(current);
  return lagging.jobs === jobs ? lagging.value : value;
}

/**
 * How many files the search and filter left, once typing settles. Only a new
 * search or filter speaks: files that come, go or finish on their own do not.
 */
function useQueueResultAnnouncer(view: string, visibleCount: number, totalCount: number) {
  const [announcement, setAnnouncement] = useState("");
  const announcedViewRef = useRef(view);
  const countsRef = useRef({ visibleCount, totalCount });
  useEffect(() => {
    countsRef.current = { visibleCount, totalCount };
  }, [totalCount, visibleCount]);

  useEffect(() => {
    if (announcedViewRef.current === view) {
      return;
    }
    // Cleared first, so the same count twice in a row is still read out twice.
    setAnnouncement("");
    const timer = window.setTimeout(() => {
      announcedViewRef.current = view;
      const { visibleCount: visible, totalCount: total } = countsRef.current;
      setAnnouncement(
        visible ? `${visible} of ${total} ${total === 1 ? "file" : "files"} shown.` : "No files match.",
      );
    }, RESULT_ANNOUNCEMENT_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [view]);

  return announcement;
}

export function useQueueView({
  activeTarget,
  activeWorkspaceTab,
  analysisMode,
  completedJobs,
  jobs,
  parallelLimit,
  queueFilter,
  queueSearchDraft,
  queueSort,
  selectedJobId,
}: UseQueueViewOptions) {
  const deferredSearchQuery = useDeferredView(queueSearchDraft.trim().toLowerCase(), jobs);
  const filteredJobs = useMemo(
    () => jobs.filter((job) => queueJobMatchesView(job, queueFilter, deferredSearchQuery)),
    [deferredSearchQuery, jobs, queueFilter],
  );
  const sortedQueueJobs = useMemo(
    () => [...filteredJobs].sort((left, right) => sortQueueJobs(left, right, queueSort)),
    [filteredJobs, queueSort],
  );
  const sortedQueueJobsRef = useRef(sortedQueueJobs);
  useEffect(() => {
    sortedQueueJobsRef.current = sortedQueueJobs;
  }, [sortedQueueJobs]);

  const resolvedSelectedJobId =
    selectedJobId && jobs.some((job) => job.id === selectedJobId)
      ? selectedJobId
      : sortedQueueJobs[0]?.id ?? jobs[0]?.id ?? null;
  const routeSelectedJob = useMemo(
    () => selectedJobId ? jobs.find((job) => job.id === selectedJobId) ?? null : null,
    [jobs, selectedJobId],
  );
  const visibleSelectedJob = useMemo(
    () => sortedQueueJobs.find((job) => job.id === routeSelectedJob?.id) ?? null,
    [routeSelectedJob?.id, sortedQueueJobs],
  );
  const selectedJob = useMemo(() => {
    if (activeWorkspaceTab === "queue") {
      return routeSelectedJob ?? sortedQueueJobs[0] ?? null;
    }
    return routeSelectedJob ?? completedJobs[0] ?? jobs[0] ?? null;
  }, [activeWorkspaceTab, completedJobs, jobs, routeSelectedJob, sortedQueueJobs]);
  const selectedJobHiddenByFilter =
    activeWorkspaceTab === "queue" && !!routeSelectedJob && !visibleSelectedJob;
  const sessionStats = useMemo(
    () => deriveSessionStats(completedJobs, activeTarget, analysisMode),
    [activeTarget, analysisMode, completedJobs],
  );
  // Progress ticks replace `jobs` without changing these counts, so the counts
  // object keeps its identity until one of them actually changes.
  const rawQueueCounts = useMemo(() => countQueueJobs(jobs), [jobs]);
  const { all: allCount, active: activeCount, complete: completeCount, issues: issuesCount } = rawQueueCounts;
  const queueCounts = useMemo(
    () => ({ all: allCount, active: activeCount, complete: completeCount, issues: issuesCount }),
    [activeCount, allCount, completeCount, issuesCount],
  );
  const attentionCount = sessionStats.attentionJobs.length;
  const queueFilterCounts = useMemo<Record<QueueFilter, number>>(
    () => ({ ...queueCounts, attention: attentionCount }),
    [attentionCount, queueCounts],
  );
  const batchProgress = useMemo(
    () => deriveBatchProgress(jobs, parallelLimit),
    [jobs, parallelLimit],
  );
  const queueViewIsFiltered =
    queueSearchDraft.trim().length > 0 || queueFilter !== "all" || queueSort !== "recent";
  const visibleQueueCount = sortedQueueJobs.length;
  const queueResultAnnouncement = useQueueResultAnnouncer(
    `${queueFilter}\n${deferredSearchQuery}`,
    visibleQueueCount,
    jobs.length,
  );

  return {
    batchProgress,
    complianceCounts: sessionStats.complianceCounts,
    currentModeLabel: analysisMode === "targeted" ? activeTarget.label : "Measure only",
    finishedCount: queueCounts.complete + queueCounts.issues,
    queueAverage: sessionStats.averageIntegrated,
    queueCounts,
    queueFilterCounts,
    queueResultAnnouncement,
    queueViewIsFiltered,
    resolvedSelectedJobId,
    selectedJob,
    selectedJobHiddenByFilter,
    sessionStats,
    sessionTabCounts: {
      queue: jobs.length,
      compare: completedJobs.length,
      insights: completedJobs.length,
    } satisfies Record<WorkspaceTab, number>,
    sortedQueueJobs,
    sortedQueueJobsRef,
    targetingEnabled: analysisMode === "targeted",
    visibleQueueCount,
  };
}
