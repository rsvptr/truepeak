import type { JobStore } from "@/analysis/job-store";
import type { MutableCell } from "@/analysis/scheduler-types";
import type {
  LiveSessionController,
  LiveSessionGenerationToken,
} from "@/session/live-session-controller";
import { planRestoredReplacements, takePlaceOf } from "@/audio/session-reconciliation";
import { isActiveJob } from "@/lib/session-selectors";
import type { AnalysisJob } from "@/types/audio";

export interface LiveSessionSubscriptionOptions {
  allowSaves: boolean;
  controller: LiveSessionController;
  persistedResults: MutableCell<Map<string, string>>;
  persistenceGeneration: MutableCell<LiveSessionGenerationToken>;
  persistenceFailureEpoch: MutableCell<number>;
  describeFailure: (
    result: Awaited<ReturnType<LiveSessionController["write"]>>,
    action: "save" | "delete",
  ) => string | null;
  setIssue: (message: string | null) => void;
  /** Removed rows whose stored copy stays because another open tab owns it. */
  onKeptForPeers: (keptCount: number) => void;
  /** The warning of a Clear session that failed. It outlasts later saves. */
  clearFailure: MutableCell<string | null>;
  /** How many restored rows gave way to added files, once per batch. */
  onRestoredReplaced: (count: number) => void;
}

function subscribeAndRun(store: JobStore, listener: () => void) {
  const unsubscribe = store.subscribe(listener);
  listener();
  return unsubscribe;
}

export function subscribePendingAnalysisCount(
  store: JobStore,
  previousCount: MutableCell<number | null>,
  countPending: (jobs: readonly AnalysisJob[]) => number,
  writeCount: (count: number) => void,
) {
  return subscribeAndRun(store, () => {
    const pendingCount = countPending(store.getSnapshot());
    if (previousCount.current === pendingCount) {
      return;
    }
    previousCount.current = pendingCount;
    writeCount(pendingCount);
  });
}

export function subscribeLiveSessionPersistence(
  store: JobStore,
  options: LiveSessionSubscriptionOptions,
) {
  const {
    allowSaves,
    controller,
    persistedResults,
    persistenceGeneration,
    persistenceFailureEpoch,
    describeFailure,
    setIssue,
    onKeptForPeers,
    clearFailure,
    onRestoredReplaced,
  } = options;

  // One save at a time. Each write opens the database and commits on its own, so
  // a write per finished file falls far behind a big batch, and a reload loses
  // what is still queued. Everything that finishes during a save goes into the
  // next one together.
  let saving = false;
  let changedWhileSaving = false;
  let subscribed = true;
  let replacedCount = 0;

  const reportReplaced = () => {
    if (replacedCount && !saving && !store.getSnapshot().some(isActiveJob)) {
      onRestoredReplaced(replacedCount);
      replacedCount = 0;
    }
  };

  // Runs only after the new results are committed. Dropping the restored rows is
  // what deletes their recovery copies, through the pass this change starts, so
  // a crash at any point leaves both copies or the new one.
  const replaceRestored = (saved: AnalysisJob[], plan: Map<string, AnalysisJob>) => {
    const jobs = store.getSnapshot();
    const byId = new Map(jobs.map((job) => [job.id, job]));
    const successors = new Map<string, AnalysisJob>();
    for (const { id, result } of saved) {
      const restored = plan.get(id);
      const job = byId.get(id);
      if (restored && byId.has(restored.id) && job?.result?.analyzedAt === result?.analyzedAt) {
        successors.set(restored.id, takePlaceOf(job!, restored));
      }
    }
    if (!successors.size) {
      return;
    }
    replacedCount += successors.size;
    const moved = new Set([...successors.values()].map((job) => job.id));
    store.set(
      jobs.filter((job) => !moved.has(job.id)).map((job) => successors.get(job.id) ?? job),
    );
  };

  const persistChanges = () => {
    if (saving) {
      changedWhileSaving = true;
    }

    const currentById = new Map<string, AnalysisJob>();
    for (const job of store.getSnapshot()) {
      if (job.result) {
        currentById.set(job.id, job);
      }
    }

    const toSave: AnalysisJob[] = [];
    currentById.forEach((job, jobId) => {
      if (persistedResults.current.get(jobId) !== job.result!.analyzedAt) {
        toSave.push(job);
      }
    });

    const toDelete: string[] = [];
    persistedResults.current.forEach((_, jobId) => {
      if (!currentById.has(jobId)) {
        toDelete.push(jobId);
      }
    });

    if (!toSave.length && !toDelete.length) {
      reportReplaced();
      return;
    }

    const persistenceToken = persistenceGeneration.current;
    const issueEpoch = persistenceFailureEpoch.current;
    if (allowSaves && toSave.length && !saving) {
      saving = true;
      changedWhileSaving = false;
      toSave.forEach((job) => {
        persistedResults.current.set(job.id, job.result!.analyzedAt);
      });
      const plan = planRestoredReplacements(store.getSnapshot(), toSave);
      const records = toSave.map((job) => {
        const restored = plan.get(job.id);
        return restored ? takePlaceOf(job, restored) : job;
      });
      void controller.write(records, persistenceToken).then((result) => {
        const failure = describeFailure(result, "save");
        if (!failure) {
          if (
            result.outcome.status !== "superseded" &&
            persistenceFailureEpoch.current === issueEpoch
          ) {
            setIssue(clearFailure.current);
          }
          if (result.outcome.status === "committed") {
            replaceRestored(toSave, plan);
          }
          return;
        }

        persistenceFailureEpoch.current += 1;
        setIssue(failure);
        toSave.forEach((job) => {
          if (persistedResults.current.get(job.id) === job.result!.analyzedAt) {
            persistedResults.current.delete(job.id);
          }
        });
      }).catch(() => {
        persistenceFailureEpoch.current += 1;
        setIssue(
          "TruePeak could not save the recovery copy. Export the session to keep these results.",
        );
        toSave.forEach((job) => {
          if (persistedResults.current.get(job.id) === job.result!.analyzedAt) {
            persistedResults.current.delete(job.id);
          }
        });
      }).then(() => {
        saving = false;
        // Only after a change, so a database that always fails is not retried
        // forever. The pass reads the generation again: a clear may have moved it.
        if (subscribed && changedWhileSaving) {
          persistChanges();
        }
        reportReplaced();
      });
    }

    if (toDelete.length) {
      const previousMarks = new Map(
        toDelete.map((jobId) => [jobId, persistedResults.current.get(jobId)]),
      );
      toDelete.forEach((jobId) => persistedResults.current.delete(jobId));
      void controller.delete(toDelete, persistenceToken).then((result) => {
        const failure = describeFailure(result, "delete");
        if (!failure) {
          const kept =
            result.outcome.operation === "delete" && result.outcome.status === "committed"
              ? result.outcome.keptForPeersCount ?? 0
              : 0;
          if (kept > 0) {
            onKeptForPeers(kept);
          }
          if (
            result.outcome.status !== "superseded" &&
            persistenceFailureEpoch.current === issueEpoch
          ) {
            setIssue(clearFailure.current);
          }
          return;
        }

        persistenceFailureEpoch.current += 1;
        setIssue(failure);
        previousMarks.forEach((analyzedAt, jobId) => {
          if (analyzedAt != null && !persistedResults.current.has(jobId)) {
            persistedResults.current.set(jobId, analyzedAt);
          }
        });
      }).catch(() => {
        persistenceFailureEpoch.current += 1;
        setIssue(
          "TruePeak could not update the recovery copy. Export the session to keep these results.",
        );
        previousMarks.forEach((analyzedAt, jobId) => {
          if (analyzedAt != null && !persistedResults.current.has(jobId)) {
            persistedResults.current.set(jobId, analyzedAt);
          }
        });
      });
    }
  };

  const unsubscribe = subscribeAndRun(store, persistChanges);
  return () => {
    unsubscribe();
    // Results that finished during the save in flight have no later pass to wait
    // for if the page is going away, so they are handed over now.
    if (saving && changedWhileSaving) {
      saving = false;
      persistChanges();
    }
    subscribed = false;
  };
}

export interface HistorySubscriptionOptions {
  enabled: boolean;
  fingerprint: MutableCell<string>;
  buildFingerprint: (jobs: AnalysisJob[]) => string;
  persist: (jobs: AnalysisJob[]) => void;
  refresh: () => void;
}

export function subscribeRecentSessionHistory(
  store: JobStore,
  options: HistorySubscriptionOptions,
) {
  let completedSnapshot: AnalysisJob[] = [];
  return subscribeAndRun(store, () => {
    if (!options.enabled) {
      options.fingerprint.current = "";
      completedSnapshot = [];
      return;
    }

    const completed = store.getSnapshot().filter((job) => job.result);
    const unchanged =
      completed.length === completedSnapshot.length &&
      completed.every((job, index) => job === completedSnapshot[index]);
    if (unchanged) {
      return;
    }
    completedSnapshot = completed;

    const fingerprint = options.buildFingerprint(completed);
    if (!fingerprint) {
      options.fingerprint.current = "";
      return;
    }
    if (fingerprint === options.fingerprint.current) {
      return;
    }

    options.fingerprint.current = fingerprint;
    options.persist(completed);
    options.refresh();
  });
}
