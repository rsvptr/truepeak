import type { AnalysisJob } from "@/types/audio";

type JobStoreListener = () => void;
type JobStoreUpdate =
  | AnalysisJob[]
  | ((current: AnalysisJob[]) => AnalysisJob[]);

/**
 * Synchronous external store for the active analysis queue. Scheduler commands
 * can update it and immediately observe the new snapshot without maintaining a
 * second mutable copy alongside React state.
 */
export class JobStore {
  private snapshot: AnalysisJob[];
  private readonly listeners = new Set<JobStoreListener>();

  constructor(initialJobs: AnalysisJob[] = []) {
    this.snapshot = initialJobs;
  }

  readonly getSnapshot = () => this.snapshot;

  readonly subscribe = (listener: JobStoreListener) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  readonly set = (update: JobStoreUpdate) => {
    const next = typeof update === "function" ? update(this.snapshot) : update;
    if (Object.is(next, this.snapshot)) {
      return this.snapshot;
    }

    this.snapshot = next;
    for (const listener of this.listeners) {
      listener();
    }
    return next;
  };
}

/**
 * The job store as React sees it. Every file goes through about six states, so a
 * large batch changes the store hundreds of times a second, and rendering each
 * change would keep the main thread busy for the whole batch. The first change
 * shows at once; the ones that follow within `intervalMs` show together.
 *
 * `flush` shows the latest state now. Every change the user asks for needs it,
 * so that the next click, focus move or route check never works on rows that the
 * store no longer holds.
 */
export function throttleJobStore(store: JobStore, intervalMs: number) {
  const listeners = new Set<JobStoreListener>();
  let snapshot = store.getSnapshot();
  let publishedAt = -Infinity;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let unsubscribeStore = () => {};

  const flush = () => {
    clearTimeout(timer);
    timer = undefined;
    if (snapshot === store.getSnapshot()) {
      return;
    }
    snapshot = store.getSnapshot();
    publishedAt = performance.now();
    for (const listener of listeners) {
      listener();
    }
  };
  const handleStoreChange = () => {
    if (timer != null) {
      return;
    }
    const wait = publishedAt + intervalMs - performance.now();
    if (wait <= 0) {
      flush();
    } else {
      timer = setTimeout(flush, wait);
    }
  };

  return {
    flush,
    getSnapshot: () => snapshot,
    // Follows the store only while something listens, so an unmounted page
    // leaves no timer behind and a remounted one starts from the current rows.
    subscribe: (listener: JobStoreListener) => {
      if (!listeners.size) {
        snapshot = store.getSnapshot();
        unsubscribeStore = store.subscribe(handleStoreChange);
      }
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (!listeners.size) {
          unsubscribeStore();
          clearTimeout(timer);
          timer = undefined;
        }
      };
    },
  };
}
