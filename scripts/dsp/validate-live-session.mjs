import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
import { makeAnalysisJob, makeAnalysisResult } from "./lib/job-fixtures.mjs";

register("./alias-loader.mjs", import.meta.url);

const { LiveSessionController } = await import("@/session/live-session-controller");
const storeModule = await import("@/session/live-session-store");
const { MAX_SESSION_JOBS, normalizeSessionJob } = await import(
  "../../src/audio/session-file.ts"
);

/** @typedef {import("../../src/types/audio.ts").AnalysisJob} AnalysisJob */
/** @typedef {import("../../src/types/audio.ts").AnalysisProvenance} AnalysisProvenance */
/** @typedef {import("../../src/session/live-session-store.ts").LiveSessionStore} LiveSessionStore */
/** @typedef {import("../../src/session/live-session-store.ts").LiveSessionReadOutcome} LiveSessionReadOutcome */
/**
 * @template T
 * @typedef {{ promise: Promise<T>, resolve: (value: T) => void, reject: (reason?: unknown) => void }} Deferred
 */

/** @typedef {Record<string, unknown>} MemRecord */
/** @typedef {{ keyPath: string, unique: boolean }} MemIndexDef */
/** @typedef {{ keyPath: string, indexes: Map<string, MemIndexDef>, records: Map<unknown, MemRecord> }} MemStore */
/** @typedef {{ version: number, stores: Map<string, MemStore>, indexCursorReads: number }} MemDisk */
/** @typedef {{ target: MemRequest }} MemEvent */
/**
 * @typedef {object} MemRequest
 * @property {((event: MemEvent) => void) | null} onsuccess
 * @property {((event: MemEvent) => void) | null} onerror
 * @property {unknown} result
 * @property {unknown} error
 */

// The IndexedDB objects the store module drives are not constructible under
// Node, and the module installs the handlers these tests then fire, so each
// double declares the members it exchanges with the store and reaches its
// declared shape through this one cast.
/**
 * @template T
 * @param {unknown} shape
 * @returns {T}
 */
function idbDouble(shape) {
  return /** @type {T} */ (shape);
}

/**
 * @typedef {object} MockOpenRequest
 * @property {unknown} result
 * @property {() => void} onblocked
 * @property {() => void} onsuccess
 */

/**
 * @typedef {object} MockTransaction
 * @property {unknown} error
 * @property {() => unknown} objectStore
 * @property {() => void} oncomplete
 * @property {() => void} onabort
 */

/**
 * @typedef {object} MockDatabase
 * @property {() => void} close
 * @property {() => MockTransaction} [transaction]
 * @property {() => void} onversionchange
 */

/**
 * @template T
 * @returns {Deferred<T>}
 */
function deferred() {
  /** @type {(value: T) => void} */
  let resolve = () => {};
  /** @type {(reason?: unknown) => void} */
  let reject = () => {};
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

/**
 * @param {() => unknown} predicate
 * @param {string} description
 */
async function waitUntil(predicate, description) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.fail(`Timed out waiting for ${description}`);
}

/**
 * @param {string} id
 * @param {string} [analyzedAt]
 * @returns {AnalysisJob}
 */
function completedJob(id, analyzedAt = "2026-07-18T00:00:00.000Z") {
  return makeAnalysisJob({
    id,
    status: "complete",
    result: makeAnalysisResult({ analyzedAt }),
  });
}

/**
 * @param {string} id
 * @param {string} [createdAt]
 * @returns {MemRecord}
 */
function validStoredJob(id, createdAt = "2026-07-18T00:00:00.000Z") {
  const fileName = `${id}.wav`;
  return {
    id,
    fileName,
    mimeType: "audio/wav",
    createdAt,
    provenance: { kind: "local-analysis" },
    result: {
      analysisMode: "measure-only",
      target: null,
      analyzedAt: createdAt,
      metadata: {
        fileName,
        mimeType: "audio/wav",
        sourceFormat: "wav",
        sampleRate: 48_000,
        bitDepth: 24,
        durationSeconds: 1,
        frameCount: 48_000,
        channelCount: 2,
        channelLayout: {
          name: "Stereo",
          labels: ["L", "R"],
          guessed: false,
          speakerMask: 3,
        },
        decoderMode: "native-parser",
        decoderLabel: "WAV parser",
        decoderSummary: "Validated fixture",
        decodeNotes: [],
        warnings: [],
      },
      metrics: {
        integratedLufs: -14,
        ungatedLufs: -14,
        loudnessRange: 0,
        maxMomentaryLufs: -14,
        maxShortTermLufs: -14,
        samplePeakDbfs: -2,
        truePeakDbtp: -1.5,
        unclampedTargetDeltaDb: null,
        targetDeltaDb: null,
        projectedTruePeakDbtp: null,
        normalizationLimited: false,
        timeline: {
          stepDurationSeconds: 0.1,
          timeSeconds: [],
          momentaryLufs: [],
          shortTermLufs: [],
          truePeakDbtp: [],
        },
        warnings: [],
      },
    },
  };
}

/**
 * @template {"write" | "delete" | "clear"} Operation
 * @param {Operation} operation
 * @param {number} [count]
 * @returns {import("../../src/session/live-session-store.ts").LiveSessionMutationOutcome<Operation>}
 */
function committed(operation, count = 0) {
  return { operation, status: "committed", count };
}

/**
 * @template {"write" | "delete" | "clear"} Operation
 * @param {Operation} operation
 * @param {string} [message]
 * @returns {import("../../src/session/live-session-store.ts").LiveSessionMutationOutcome<Operation>}
 */
function failed(operation, message = "synthetic failure") {
  return { operation, status: "failed", message };
}

/**
 * @template {"write" | "delete" | "clear"} Operation
 * @param {Operation} operation
 * @returns {import("../../src/session/live-session-store.ts").LiveSessionMutationOutcome<Operation>}
 */
function unavailable(operation) {
  return { operation, status: "unavailable", message: "synthetic unavailable" };
}

/** @returns {LiveSessionReadOutcome} */
function emptyRead() {
  return {
    operation: "read",
    status: "empty",
    jobs: [],
    totalRecordCount: 0,
    invalidRecordCount: 0,
    overflowRecordCount: 0,
  };
}

/**
 * @param {Partial<LiveSessionStore>} [overrides]
 * @returns {LiveSessionStore}
 */
function baseStore(overrides = {}) {
  return {
    read: async () => emptyRead(),
    write: async (jobs) => committed("write", jobs.length),
    delete: async (ids) => committed("delete", ids.length),
    clear: async () => committed("clear"),
    ...overrides,
  };
}

/**
 * @param {unknown} indexedDb
 * @param {() => Promise<void>} run
 */
async function withMockIndexedDb(indexedDb, run) {
  const previousDescriptor = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");
  Object.defineProperty(globalThis, "indexedDB", {
    configurable: true,
    writable: true,
    value: indexedDb,
  });
  try {
    await run();
  } finally {
    if (previousDescriptor) {
      Object.defineProperty(globalThis, "indexedDB", previousDescriptor);
    } else {
      Reflect.deleteProperty(globalThis, "indexedDB");
    }
  }
}

async function testStoreDistinguishesUnavailableAndEmpty() {
  await withMockIndexedDb(undefined, async () => {
    const job = completedJob("persisted");
    const write = await storeModule.writeLiveSessionJobs([job]);
    const deletion = await storeModule.deleteLiveSessionJobs([job.id]);
    const clear = await storeModule.clearLiveSessionStore();
    const read = await storeModule.readLiveSessionJobs();
    const emptyWrite = await storeModule.writeLiveSessionJobs([]);
    const emptyDelete = await storeModule.deleteLiveSessionJobs([]);

    assert.equal(write.status, "unavailable");
    assert.equal(deletion.status, "unavailable");
    assert.equal(clear.status, "unavailable");
    assert.equal(read.status, "unavailable");
    assert.equal(emptyWrite.status, "empty");
    assert.equal(emptyDelete.status, "empty");
  });
}

async function testBlockedOpenClosesALateSuccessfulConnection() {
  /** @type {MockOpenRequest} */
  const openRequest = idbDouble({});
  let closeCalls = 0;
  /** @type {MockDatabase} */
  const database = idbDouble({
    close: () => {
      closeCalls += 1;
    },
  });

  await withMockIndexedDb({ open: () => openRequest }, async () => {
    const readPromise = storeModule.readLiveSessionJobs();
    openRequest.onblocked();
    const outcome = await readPromise;
    assert.equal(outcome.status, "blocked");

    openRequest.result = database;
    openRequest.onsuccess();
    assert.equal(closeCalls, 1, "a late connection from a blocked request must be closed");
  });
}

async function testOwnedConnectionClosesOnVersionChange() {
  /** @type {MockOpenRequest} */
  const openRequest = idbDouble({});
  // The v2 restore opens a readwrite transaction and drives a createdAt-index
  // cursor plus a count(); none of these requests are fired here, so the
  // transaction stays in flight until the test aborts it by hand.
  /** @type {MemRequest} */
  const cursorRequest = idbDouble({});
  /** @type {MemRequest} */
  const countRequest = idbDouble({});
  const readStore = {
    index: () => ({ openCursor: () => cursorRequest }),
    count: () => countRequest,
    put: () => ({}),
  };
  /** @type {MockTransaction} */
  const transaction = idbDouble({
    error: null,
    objectStore: () => readStore,
  });
  let closeCalls = 0;
  /** @type {MockDatabase} */
  const database = idbDouble({
    close: () => {
      closeCalls += 1;
    },
    transaction: () => transaction,
  });

  await withMockIndexedDb({ open: () => openRequest }, async () => {
    const readPromise = storeModule.readLiveSessionJobs();
    openRequest.result = database;
    openRequest.onsuccess();
    await waitUntil(() => typeof transaction.onabort === "function", "the read transaction to start");

    assert.equal(typeof database.onversionchange, "function");
    database.onversionchange();
    assert.equal(closeCalls, 1, "versionchange should proactively close the owned connection");

    transaction.onabort();
    const outcome = await readPromise;
    assert.equal(outcome.status, "failed");
    assert.equal(closeCalls, 2, "operation cleanup remains idempotent after versionchange close");
  });
}

async function testStorePersistsUnverifiedProvenance() {
  /** @type {MockOpenRequest} */
  const openRequest = idbDouble({});
  /** @type {MemRecord[]} */
  const storedRecords = [];
  /** @type {MockTransaction} */
  const transaction = idbDouble({
    error: null,
    objectStore: () => ({
      // Ownership-scoped writes read the existing row before deciding to put; a
      // fresh store has none, so this resolves to undefined and the put proceeds.
      get: () => {
        /** @type {{ onsuccess: (() => void) | null, result: unknown }} */
        const request = { onsuccess: null, result: undefined };
        queueMicrotask(() => request.onsuccess?.());
        return request;
      },
      /** @param {MemRecord} record */
      put: (record) => storedRecords.push(record),
    }),
  });
  /** @type {MockDatabase} */
  const database = idbDouble({
    close: () => undefined,
    transaction: () => transaction,
  });
  /** @type {AnalysisProvenance} */
  const provenance = {
    kind: "unverified-import",
    sourceJobId: "upstream-job",
    sourceSessionDigest: `sha256:${"ab".repeat(32)}`,
  };

  await withMockIndexedDb({ open: () => openRequest }, async () => {
    const writePromise = storeModule.writeLiveSessionJobs([
      {
        ...completedJob("imported"),
        fileName: "imported.wav",
        mimeType: "audio/wav",
        createdAt: "2026-07-18T00:00:00.000Z",
        imported: true,
        provenance,
      },
    ]);
    openRequest.result = database;
    openRequest.onsuccess();
    await waitUntil(
      () => typeof transaction.oncomplete === "function",
      "the provenance write transaction to start",
    );
    transaction.oncomplete();

    const outcome = await writePromise;
    assert.equal(outcome.status, "committed");
    assert.deepEqual(storedRecords[0].provenance, provenance);
  });
}

async function testClearOrdersAfterInflightWriteAndRejectsOldToken() {
  /** @type {Deferred<import("../../src/session/live-session-store.ts").LiveSessionMutationOutcome<"write">>} */
  const firstWrite = deferred();
  /** @type {string[]} */
  const calls = [];
  const store = baseStore({
    write: async (jobs) => {
      calls.push(`write:${jobs.map((job) => job.id).join(",")}`);
      return firstWrite.promise;
    },
    clear: async () => {
      calls.push("clear");
      return committed("clear");
    },
  });
  const controller = new LiveSessionController(store, { maxAttempts: 1 });
  const oldGeneration = controller.captureGeneration();
  const writePromise = controller.write([completedJob("old")], oldGeneration);
  await waitUntil(() => calls.length === 1, "the first write to start");

  const clearPromise = controller.clear();
  firstWrite.resolve(committed("write", 1));
  const [writeResult, clearResult] = await Promise.all([writePromise, clearPromise]);

  assert.deepEqual(calls, ["write:old", "clear"]);
  assert.equal(writeResult.outcome.status, "superseded");
  assert.equal(writeResult.attempts, 1, "the superseded command did reach the store once");
  assert.equal(clearResult.outcome.status, "committed");

  const staleResult = await controller.write([completedJob("late")], oldGeneration);
  assert.equal(staleResult.outcome.status, "superseded");
  assert.equal(staleResult.attempts, 0);
  assert.deepEqual(calls, ["write:old", "clear"], "a stale post-clear write must not reach storage");
}

async function testRetryDoesNotNeedAnotherJobsChange() {
  /** @type {Deferred<void>[]} */
  const waits = [];
  let writeCalls = 0;
  const controller = new LiveSessionController(
    baseStore({
      write: async (jobs) => {
        writeCalls += 1;
        return writeCalls === 1 ? failed("write") : committed("write", jobs.length);
      },
    }),
    {
      maxAttempts: 2,
      retryDelaysMs: [5],
      wait: () => {
        /** @type {Deferred<void>} */
        const pause = deferred();
        waits.push(pause);
        return pause.promise;
      },
    },
  );

  const writePromise = controller.write(
    [completedJob("retry")],
    controller.captureGeneration(),
  );
  await waitUntil(() => waits.length === 1, "the retry state to be scheduled");
  assert.equal(controller.getSnapshot().waitingRetries, 1);
  waits[0].resolve();

  const result = await writePromise;
  assert.equal(result.outcome.status, "committed");
  assert.equal(result.attempts, 2);
  assert.equal(result.retryExhausted, false);
  assert.equal(writeCalls, 2);
  assert.equal(controller.getSnapshot().waitingRetries, 0);
}

async function testClearCancelsAScheduledOldRetry() {
  /** @type {Deferred<void>[]} */
  const waits = [];
  let writeCalls = 0;
  let clearCalls = 0;
  const controller = new LiveSessionController(
    baseStore({
      write: async () => {
        writeCalls += 1;
        return failed("write");
      },
      clear: async () => {
        clearCalls += 1;
        return committed("clear");
      },
    }),
    {
      maxAttempts: 3,
      wait: () => {
        /** @type {Deferred<void>} */
        const pause = deferred();
        waits.push(pause);
        return pause.promise;
      },
    },
  );

  const writePromise = controller.write(
    [completedJob("old-retry")],
    controller.captureGeneration(),
  );
  await waitUntil(() => waits.length === 1, "the old write retry to wait");
  const clearResult = await controller.clear();
  assert.equal(clearResult.outcome.status, "committed");
  waits[0].resolve();

  const writeResult = await writePromise;
  assert.equal(writeResult.outcome.status, "superseded");
  assert.equal(writeResult.attempts, 1);
  assert.equal(writeCalls, 1, "no old retry may run after clear");
  assert.equal(clearCalls, 1);
}

async function testNewerIntentDisplacesAnOlderRetryForTheSameJob() {
  /** @type {Deferred<void>[]} */
  const waits = [];
  /** @type {(string | undefined)[]} */
  const savedVersions = [];
  let writeCalls = 0;
  const controller = new LiveSessionController(
    baseStore({
      write: async (jobs) => {
        writeCalls += 1;
        savedVersions.push(jobs[0].result?.analyzedAt);
        return writeCalls === 1 ? failed("write") : committed("write", jobs.length);
      },
    }),
    {
      maxAttempts: 3,
      wait: () => {
        /** @type {Deferred<void>} */
        const pause = deferred();
        waits.push(pause);
        return pause.promise;
      },
    },
  );

  const generation = controller.captureGeneration();
  const oldPromise = controller.write([completedJob("same", "old")], generation);
  await waitUntil(() => waits.length === 1, "the old version retry to wait");
  const newResult = await controller.write([completedJob("same", "new")], generation);
  assert.equal(newResult.outcome.status, "committed");
  waits[0].resolve();

  const oldResult = await oldPromise;
  assert.equal(oldResult.outcome.status, "superseded");
  assert.deepEqual(oldResult.supersededItemIds, ["same"]);
  assert.deepEqual(savedVersions, ["old", "new"], "the old value must not retry over the new one");
}

async function testUnavailableIsNotSuccessOrRetriedByDefault() {
  let calls = 0;
  const controller = new LiveSessionController(
    baseStore({
      write: async () => {
        calls += 1;
        return unavailable("write");
      },
    }),
  );

  const result = await controller.write(
    [completedJob("unavailable")],
    controller.captureGeneration(),
  );
  assert.equal(result.outcome.status, "unavailable");
  assert.equal(result.attempts, 1);
  assert.equal(result.retryExhausted, false);
  assert.equal(calls, 1);
}

async function testClearRequiresAConfirmedCommit() {
  const controller = new LiveSessionController(
    baseStore({ clear: async () => failed("clear", "quota") }),
    { maxAttempts: 1 },
  );

  const result = await controller.clear();
  assert.equal(result.outcome.status, "failed");
  assert.equal(result.outcome.message, "quota");
  assert.equal(result.retryExhausted, true);
}

async function testNewGenerationWriteWaitsForClearRetries() {
  /** @type {Deferred<void>[]} */
  const waits = [];
  /** @type {string[]} */
  const calls = [];
  let clearCalls = 0;
  const controller = new LiveSessionController(
    baseStore({
      clear: async () => {
        clearCalls += 1;
        calls.push(`clear:${clearCalls}`);
        return clearCalls === 1 ? failed("clear") : committed("clear");
      },
      write: async (jobs) => {
        calls.push(`write:${jobs.map((job) => job.id).join(",")}`);
        return committed("write", jobs.length);
      },
    }),
    {
      maxAttempts: 2,
      wait: () => {
        /** @type {Deferred<void>} */
        const pause = deferred();
        waits.push(pause);
        return pause.promise;
      },
    },
  );

  const clearPromise = controller.clear();
  await waitUntil(() => waits.length === 1, "the clear retry barrier to wait");
  const writePromise = controller.write(
    [completedJob("new-after-clear")],
    controller.captureGeneration(),
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, ["clear:1"], "new writes must wait behind all clear attempts");

  waits[0].resolve();
  const [clearResult, writeResult] = await Promise.all([clearPromise, writePromise]);
  assert.equal(clearResult.outcome.status, "committed");
  assert.equal(writeResult.outcome.status, "committed");
  assert.deepEqual(calls, ["clear:1", "clear:2", "write:new-after-clear"]);
}

// ---------------------------------------------------------------------------
// In-memory IndexedDB mock for the v2 migration and bounded-restore tests.
//
// It models only the surface the store touches, but faithfully: persistent
// per-database "disk" state that survives across open() calls (so a v1 database
// can be upgraded to v2), a versionchange transaction that runs the backfill
// cursor to completion before the connection resolves, index cursors with a
// direction, count(), put/delete/clear, and microtask-scheduled request
// callbacks that auto-commit the transaction once no work remains.
// ---------------------------------------------------------------------------

/**
 * @param {unknown} a
 * @param {unknown} b
 */
function compareKeys(a, b) {
  if (typeof a === "number" && typeof b === "number") {
    return a < b ? -1 : a > b ? 1 : 0;
  }
  const left = String(a);
  const right = String(b);
  return left < right ? -1 : left > right ? 1 : 0;
}

/** @returns {MemRequest} */
function makeMockRequest() {
  return { onsuccess: null, onerror: null, result: undefined, error: null };
}

class MemTransaction {
  /**
   * @param {MemDisk} disk
   * @param {() => void} onCommit
   * @param {(error?: unknown) => void} onAbort
   */
  constructor(disk, onCommit, onAbort) {
    this.disk = disk;
    this.onCommit = onCommit;
    this.onAbort = onAbort;
    this.pending = 0;
    this.settled = false;
    this.checkScheduled = false;
    /** @type {unknown} */
    this.error = null;
    /** @type {((event: { target: MemTransaction }) => void) | null} */
    this.oncomplete = null;
    /** @type {((event: { target: MemTransaction }) => void) | null} */
    this.onerror = null;
    /** @type {((event: { target: MemTransaction }) => void) | null} */
    this.onabort = null;
    // A transaction with zero requests still commits.
    this.scheduleCommitCheck();
  }

  /** @param {string} name */
  objectStore(name) {
    const store = this.disk.stores.get(name);
    if (!store) {
      throw new Error(`No object store named "${name}".`);
    }
    return new MemStoreHandle(this, store);
  }

  abort() {
    this.settleAbort(new Error("Transaction aborted."));
  }

  scheduleCommitCheck() {
    if (this.checkScheduled || this.settled) return;
    this.checkScheduled = true;
    queueMicrotask(() => {
      this.checkScheduled = false;
      if (this.settled || this.pending > 0) return;
      this.settled = true;
      this.onCommit();
    });
  }

  /** @param {unknown} [error] */
  settleAbort(error) {
    if (this.settled) return;
    this.settled = true;
    this.error = error ?? this.error;
    this.onAbort(error);
  }

  /** @param {() => unknown} work */
  runRequest(work) {
    const request = makeMockRequest();
    this.pending += 1;
    queueMicrotask(() => {
      if (this.settled) {
        this.pending -= 1;
        return;
      }
      try {
        request.result = work();
        if (request.onsuccess) request.onsuccess({ target: request });
      } catch (error) {
        request.error = error;
        this.error = error;
        if (request.onerror) request.onerror({ target: request });
        this.settleAbort(error);
      } finally {
        this.pending -= 1;
        this.scheduleCommitCheck();
      }
    });
    return request;
  }

  // A cursor request fires onsuccess repeatedly (once per record, then once with
  // a null result). Each continue() schedules the next delivery, keeping the
  // transaction alive across the whole walk.
  /**
   * @param {MemStore} store
   * @param {string | null} indexKeyPath
   * @param {string} direction
   */
  runCursor(store, indexKeyPath, direction) {
    let entries = [...store.records.entries()];
    if (indexKeyPath) {
      const keyPath = indexKeyPath;
      entries = entries.filter(
        ([, value]) => value != null && value[keyPath] != null,
      );
      entries.sort(
        ([keyA, valueA], [keyB, valueB]) =>
          compareKeys(valueA[keyPath], valueB[keyPath]) ||
          compareKeys(keyA, keyB),
      );
    } else {
      entries.sort(([keyA], [keyB]) => compareKeys(keyA, keyB));
    }
    if (direction === "prev") entries.reverse();

    const request = makeMockRequest();
    const txn = this;
    let pos = 0;

    const deliver = () => {
      txn.pending += 1;
      queueMicrotask(() => {
        if (txn.settled) {
          txn.pending -= 1;
          return;
        }
        try {
          if (pos >= entries.length) {
            request.result = null;
            if (request.onsuccess) request.onsuccess({ target: request });
          } else {
            const [primaryKey, value] = entries[pos];
            if (indexKeyPath) txn.disk.indexCursorReads += 1;
            request.result = {
              value,
              key: indexKeyPath ? value[indexKeyPath] : primaryKey,
              primaryKey,
              continue() {
                pos += 1;
                deliver();
              },
              /** @param {MemRecord} newValue */
              update(newValue) {
                store.records.set(primaryKey, newValue);
              },
              delete() {
                store.records.delete(primaryKey);
              },
            };
            if (request.onsuccess) request.onsuccess({ target: request });
          }
        } catch (error) {
          request.error = error;
          txn.error = error;
          if (request.onerror) request.onerror({ target: request });
          txn.settleAbort(error);
        } finally {
          txn.pending -= 1;
          txn.scheduleCommitCheck();
        }
      });
    };

    deliver();
    return request;
  }
}

class MemStoreHandle {
  /**
   * @param {MemTransaction} txn
   * @param {MemStore} store
   */
  constructor(txn, store) {
    this.txn = txn;
    this.store = store;
    this.keyPath = store.keyPath;
  }

  get indexNames() {
    return { contains: (/** @type {string} */ name) => this.store.indexes.has(name) };
  }

  /**
   * @param {string} name
   * @param {string} keyPath
   * @param {{ unique?: boolean }} [options]
   */
  createIndex(name, keyPath, options = {}) {
    this.store.indexes.set(name, { keyPath, unique: !!options.unique });
    return { name, keyPath };
  }

  /** @param {string} name */
  index(name) {
    const def = this.store.indexes.get(name);
    if (!def) {
      throw new Error(`No index named "${name}".`);
    }
    return new MemIndexHandle(this.txn, this.store, def);
  }

  count() {
    const size = this.store.records.size;
    return this.txn.runRequest(() => size);
  }

  /** @param {unknown} key */
  get(key) {
    return this.txn.runRequest(() => this.store.records.get(key));
  }

  /** @param {MemRecord} value */
  put(value) {
    return this.txn.runRequest(() => {
      this.store.records.set(value[this.keyPath], value);
      return undefined;
    });
  }

  /** @param {unknown} key */
  delete(key) {
    return this.txn.runRequest(() => {
      this.store.records.delete(key);
      return undefined;
    });
  }

  clear() {
    return this.txn.runRequest(() => {
      this.store.records.clear();
      return undefined;
    });
  }

  /**
   * @param {unknown} range
   * @param {string} [direction]
   */
  openCursor(range, direction) {
    return this.txn.runCursor(this.store, null, direction ?? "next");
  }
}

class MemIndexHandle {
  /**
   * @param {MemTransaction} txn
   * @param {MemStore} store
   * @param {MemIndexDef} def
   */
  constructor(txn, store, def) {
    this.txn = txn;
    this.store = store;
    this.def = def;
  }

  /**
   * @param {unknown} range
   * @param {string} [direction]
   */
  openCursor(range, direction) {
    return this.txn.runCursor(this.store, this.def.keyPath, direction ?? "next");
  }
}

class MemDatabase {
  /**
   * @param {MemDisk} disk
   * @param {Set<MemDatabase>} connections
   */
  constructor(disk, connections) {
    this.disk = disk;
    this.connections = connections;
    /** @type {(() => void) | null} */
    this.onversionchange = null;
    /** @type {MemTransaction | null} */
    this.upgradeTxn = null;
  }

  get objectStoreNames() {
    return { contains: (/** @type {string} */ name) => this.disk.stores.has(name) };
  }

  /**
   * @param {string} name
   * @param {{ keyPath?: string }} [options]
   */
  createObjectStore(name, options = {}) {
    /** @type {MemStore} */
    const store = {
      keyPath: options.keyPath ?? "id",
      indexes: new Map(),
      records: new Map(),
    };
    this.disk.stores.set(name, store);
    if (!this.upgradeTxn) {
      throw new Error("createObjectStore outside a versionchange transaction.");
    }
    return new MemStoreHandle(this.upgradeTxn, store);
  }

  /** @param {string | string[]} names */
  transaction(names) {
    const requested = Array.isArray(names) ? names : [names];
    for (const name of requested) {
      if (!this.disk.stores.has(name)) {
        throw new Error(`No object store named "${name}".`);
      }
    }
    const txn = new MemTransaction(
      this.disk,
      () => {
        if (txn.oncomplete) txn.oncomplete({ target: txn });
      },
      () => {
        if (txn.onabort) txn.onabort({ target: txn });
      },
    );
    return txn;
  }

  close() {
    this.connections.delete(this);
  }
}

/**
 * @param {MemDisk} disk
 * @param {string} name
 * @returns {MemStore}
 */
function diskStore(disk, name) {
  const store = disk.stores.get(name);
  if (!store) {
    throw new Error(`No object store named "${name}".`);
  }
  return store;
}

/**
 * @param {MemDisk} disk
 * @param {string} storeName
 * @param {string} id
 * @returns {MemRecord}
 */
function diskRow(disk, storeName, id) {
  const row = diskStore(disk, storeName).records.get(id);
  if (!row) {
    throw new Error(`No record "${id}" in the "${storeName}" store.`);
  }
  return row;
}

/**
 * @param {MemDisk} disk
 * @param {string} storeName
 * @param {string} id
 * @returns {string}
 */
function diskRowOwnerId(disk, storeName, id) {
  return String(diskRow(disk, storeName, id).ownerId);
}

/** @param {MemDisk} disk */
function createMemoryIndexedDb(disk) {
  /** @type {Set<MemDatabase>} */
  const connections = new Set();
  const mock = {
    disk,
    connections,
    /**
     * @param {string} name
     * @param {number} version
     */
    open(name, version) {
      /**
       * @type {{
       *   onupgradeneeded: ((event: { target: unknown, oldVersion: number, newVersion: number }) => void) | null,
       *   onsuccess: ((event: { target: unknown }) => void) | null,
       *   onerror: ((event: { target: unknown }) => void) | null,
       *   onblocked: (() => void) | null,
       *   result: MemDatabase | null,
       *   transaction: MemTransaction | null,
       *   error: unknown,
       * }}
       */
      const request = {
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null,
        onblocked: null,
        result: null,
        transaction: null,
        error: null,
      };
      queueMicrotask(() => {
        const current = disk.version || 0;
        const database = new MemDatabase(disk, connections);
        connections.add(database);
        request.result = database;
        if (version > current) {
          const vtxn = new MemTransaction(
            disk,
            () => {
              disk.version = version;
              database.upgradeTxn = null;
              request.transaction = null;
              if (request.onsuccess) request.onsuccess({ target: request });
            },
            (error) => {
              request.error = error ?? new Error("Upgrade aborted.");
              if (request.onerror) request.onerror({ target: request });
            },
          );
          database.upgradeTxn = vtxn;
          request.transaction = vtxn;
          try {
            if (request.onupgradeneeded) {
              request.onupgradeneeded({
                target: request,
                oldVersion: current,
                newVersion: version,
              });
            }
          } catch (error) {
            vtxn.settleAbort(error);
            return;
          }
          vtxn.scheduleCommitCheck();
        } else if (request.onsuccess) {
          request.onsuccess({ target: request });
        }
      });
      return request;
    },
  };
  return mock;
}

/**
 * @param {number} version
 * @param {Record<string, { keyPath?: string, records?: MemRecord[], indexes?: { name: string, keyPath: string, unique?: boolean }[] }>} [storeConfigs]
 * @returns {MemDisk}
 */
function makeDisk(version, storeConfigs = {}) {
  /** @type {Map<string, MemStore>} */
  const stores = new Map();
  for (const [name, config] of Object.entries(storeConfigs)) {
    const keyPath = config.keyPath ?? "id";
    const records = new Map();
    for (const record of config.records ?? []) {
      records.set(record[keyPath], record);
    }
    const indexes = new Map();
    for (const idx of config.indexes ?? []) {
      indexes.set(idx.name, { keyPath: idx.keyPath, unique: !!idx.unique });
    }
    stores.set(name, { keyPath, indexes, records });
  }
  return { version: version ?? 0, stores, indexCursorReads: 0 };
}

async function testFreshDatabaseMigratesAndRestoresEmpty() {
  const disk = makeDisk(0);
  await withMockIndexedDb(createMemoryIndexedDb(disk), async () => {
    const outcome = await storeModule.readLiveSessionJobs();
    assert.equal(outcome.status, "empty");
    assert.deepEqual(outcome.jobs, []);
    assert.equal(outcome.totalRecordCount, 0);
    assert.equal(outcome.invalidRecordCount, 0);
    assert.equal(outcome.overflowRecordCount, 0);
  });

  assert.equal(disk.version, 2, "a fresh open upgrades straight to v2");
  assert.ok(disk.stores.has("jobs"), "the jobs store is created");
  assert.ok(disk.stores.has("quarantine"), "the quarantine store is created");
  assert.ok(
    diskStore(disk, "jobs").indexes.has("createdAt"),
    "the createdAt index is created on the jobs store",
  );
}

async function testV1ToV2MigrationPreservesValidAndQuarantinesInvalid() {
  // A v1 database: a jobs store with no createdAt index and no quarantine store.
  // Records are seeded out of chronological order so the restore has to sort by
  // createdAt rather than returning insertion order. Two records lack createdAt
  // entirely, so the migration must backfill them or they would be orphaned:
  // unreachable by the index cursor and therefore neither restored nor
  // quarantined.
  const newest = {
    ...validStoredJob("newest", "2026-07-18T00:00:00.000Z"),
    provenance: { kind: "restored-local" },
  };
  const backfilled = validStoredJob("backfilled", "2026-07-16T00:00:00.000Z");
  delete backfilled.createdAt;
  const disk = makeDisk(1, {
    jobs: {
      keyPath: "id",
      records: [
        { id: "bad-with-date", createdAt: "2026-07-17T00:00:00.000Z" },
        newest,
        { id: "bad-no-date" },
        backfilled,
      ],
    },
  });

  await withMockIndexedDb(createMemoryIndexedDb(disk), async () => {
    const outcome = await storeModule.readLiveSessionJobs();

    assert.equal(outcome.status, "committed");
    assert.deepEqual(
      outcome.jobs.map((job) => job.id),
      ["newest", "backfilled"],
      "valid records restore newest-first, including the one recovered by backfill",
    );
    assert.ok(
      outcome.jobs.every((job) => job.restored === true),
      "restored jobs are flagged as restored",
    );
    assert.equal(outcome.totalRecordCount, 4);
    assert.equal(outcome.invalidRecordCount, 2, "both malformed records were quarantined");
    assert.equal(outcome.overflowRecordCount, 0);
  });

  assert.equal(disk.version, 2, "the database upgraded to v2");
  assert.ok(diskStore(disk, "jobs").indexes.has("createdAt"));

  const jobsRecords = diskStore(disk, "jobs").records;
  const quarantineRecords = diskStore(disk, "quarantine").records;

  // Nothing was deleted: valid records stay in the live store, malformed records
  // were moved into quarantine, and the total is preserved across both stores.
  assert.deepEqual([...jobsRecords.keys()].sort(), ["backfilled", "newest"]);
  assert.deepEqual(
    [...quarantineRecords.keys()].sort(),
    ["bad-no-date", "bad-with-date"],
    "the quarantine store contents are assertable",
  );
  assert.equal(
    jobsRecords.size + quarantineRecords.size,
    4,
    "no record is lost across migration + restore",
  );

  // Backfill: the valid record that lacked createdAt kept its analyzedAt-derived
  // timestamp, and the malformed dateless record became reachable (so it could
  // be quarantined) via an epoch-0 backfill.
  assert.equal(
    diskRow(disk, "jobs", "backfilled").createdAt,
    "2026-07-16T00:00:00.000Z",
    "a missing createdAt is derived from result.analyzedAt",
  );
  assert.equal(
    diskRow(disk, "quarantine", "bad-no-date").createdAt,
    new Date(0).toISOString(),
    "a record with no usable timestamp is backfilled to epoch-0",
  );
  assert.equal(
    diskRow(disk, "quarantine", "bad-with-date").createdAt,
    "2026-07-17T00:00:00.000Z",
    "an existing createdAt is left unchanged",
  );
}

async function testBoundedRestoreStopsAtLimitNewestFirst() {
  const limit = MAX_SESSION_JOBS;
  const overflow = 2;
  const total = limit + overflow;
  const baseMs = Date.UTC(2020, 0, 1);
  const records = [];
  for (let i = 0; i < total; i += 1) {
    const iso = new Date(baseMs + i * 60_000).toISOString();
    const id = `job-${String(i).padStart(4, "0")}`;
    records.push(validStoredJob(id, iso));
  }
  // Seed a v2 database directly so this isolates the bounded restore from the
  // migration path. Records ascend in time; newest-first restore must reverse
  // them and stop at the cap.
  const disk = makeDisk(2, {
    jobs: {
      keyPath: "id",
      indexes: [{ name: "createdAt", keyPath: "createdAt" }],
      records,
    },
    quarantine: { keyPath: "id" },
  });

  await withMockIndexedDb(createMemoryIndexedDb(disk), async () => {
    const outcome = await storeModule.readLiveSessionJobs();

    assert.equal(outcome.status, "committed");
    assert.equal(outcome.jobs.length, limit, "restore is capped at the session limit");
    assert.equal(outcome.jobs[0].id, "job-1001", "the newest record is first");
    assert.equal(
      outcome.jobs[limit - 1].id,
      "job-0002",
      "the oldest kept record is exactly at the cap boundary",
    );
    for (let i = 1; i < outcome.jobs.length; i += 1) {
      assert.ok(
        outcome.jobs[i - 1].createdAt > outcome.jobs[i].createdAt,
        "jobs are returned in strictly descending createdAt order",
      );
    }
    assert.equal(outcome.totalRecordCount, total);
    assert.equal(outcome.invalidRecordCount, 0);
    assert.equal(outcome.overflowRecordCount, overflow);
  });

  // Bounded: the index cursor visited exactly the cap and never walked into the
  // overflow tail (no getAll / whole-store scan).
  assert.equal(
    disk.indexCursorReads,
    limit,
    "the cursor stops at the limit instead of scanning the whole store",
  );

  // Overflow records were left in place: not loaded, not quarantined, not
  // deleted.
  const jobsRecords = diskStore(disk, "jobs").records;
  assert.equal(jobsRecords.size, total, "no record was removed from the live store");
  assert.ok(
    jobsRecords.has("job-0000") && jobsRecords.has("job-0001"),
    "the overflow tail stays in the live store untouched",
  );
  assert.equal(
    diskStore(disk, "quarantine").records.size,
    0,
    "nothing was quarantined for a store of valid records",
  );
}

// ---------------------------------------------------------------------------
// Cross-tab ownership (finding [4]). Records carry {ownerId, heartbeatMs}; a tab
// may only overwrite/delete/clear rows it owns or that a crashed/closed peer
// left behind, restore prefers its own rows and adopts stale/legacy ones, and a
// live peer's rows are strictly protected.
// ---------------------------------------------------------------------------

const OWNERSHIP_CLOCK = Date.UTC(2026, 6, 20, 12, 0, 0);
const STALE_WINDOW_MS = 2 * 60 * 1000;

// A stored row with an optional owner/heartbeat. Omitting both models a legacy
// (pre-ownership) row; every other field passes the real session normalizer.
/**
 * @param {string} id
 * @param {string} [ownerId]
 * @param {number} [heartbeatMs]
 * @param {string} [createdAt]
 * @returns {MemRecord}
 */
function storedRow(id, ownerId, heartbeatMs, createdAt = "2026-07-18T00:00:00.000Z") {
  return {
    ...validStoredJob(id, createdAt),
    ...(ownerId !== undefined ? { ownerId } : {}),
    ...(heartbeatMs !== undefined ? { heartbeatMs } : {}),
  };
}

/** @param {MemRecord[]} records */
function ownershipDisk(records) {
  return makeDisk(2, {
    jobs: {
      keyPath: "id",
      indexes: [{ name: "createdAt", keyPath: "createdAt" }],
      records,
    },
    quarantine: { keyPath: "id" },
  });
}

async function testRestoreQuarantinesARecordRejectedByTheRealNormalizer() {
  const valid = validStoredJob("normalizer-reject");
  // Deliberately corrupted input: the frame count is pushed out of step with the
  // declared duration so the real normalizer has to reject the record.
  const validResult = /** @type {{ metadata: { frameCount: number } }} */ (valid.result);
  const rejected = {
    ...valid,
    result: {
      ...validResult,
      metadata: {
        ...validResult.metadata,
        frameCount: validResult.metadata.frameCount + 1,
      },
    },
  };
  assert.equal(
    normalizeSessionJob(rejected),
    null,
    "the fixture must fail the real duration/frame-count contract",
  );
  const disk = ownershipDisk([rejected]);

  await withMockIndexedDb(createMemoryIndexedDb(disk), async () => {
    const outcome = await storeModule.readLiveSessionJobs();
    assert.equal(outcome.status, "empty");
    assert.deepEqual(outcome.jobs, []);
    assert.equal(outcome.totalRecordCount, 1);
    assert.equal(outcome.invalidRecordCount, 1);
    assert.equal(outcome.overflowRecordCount, 0);
  });

  assert.equal(diskStore(disk, "jobs").records.has(valid.id), false);
  assert.equal(diskStore(disk, "quarantine").records.has(valid.id), true);
}

async function testForeignLiveRecordIsProtected() {
  // tab-A persisted "peer-live" with a fresh heartbeat. tab-B may surface it
  // view-only on restore (recovery must never be withheld), but must not adopt,
  // delete, clear, or overwrite it through any mutating path.
  const asTabB = { ownerId: "tab-B", now: OWNERSHIP_CLOCK + 1000, staleAfterMs: STALE_WINDOW_MS };
  const seed = () => ownershipDisk([storedRow("peer-live", "tab-A", OWNERSHIP_CLOCK)]);

  const readDisk = seed();
  await withMockIndexedDb(createMemoryIndexedDb(readDisk), async () => {
    const outcome = await storeModule.readLiveSessionJobs(asTabB);
    // Restore is view-only: the row IS surfaced (so single-tab recovery after an
    // accidental close is not silently discarded), but its stored ownership is
    // left intact -- the read never re-stamps or removes it.
    assert.equal(outcome.status, "committed", "a live peer's valid row is surfaced view-only");
    assert.deepEqual(outcome.jobs.map((job) => job.id), ["peer-live"]);
    assert.equal(outcome.jobs[0].restored, true, "the surfaced row is flagged restored");
    assert.equal(outcome.invalidRecordCount, 0, "a live peer's row is never quarantined");
  });
  const readRow = diskRow(readDisk, "jobs", "peer-live");
  assert.equal(readRow.ownerId, "tab-A", "read leaves the peer's owner untouched (not adopted)");
  assert.equal(readRow.heartbeatMs, OWNERSHIP_CLOCK, "read leaves the peer's heartbeat untouched");
  assert.equal(diskStore(readDisk, "quarantine").records.size, 0);

  const deleteDisk = seed();
  await withMockIndexedDb(createMemoryIndexedDb(deleteDisk), async () => {
    const outcome = await storeModule.deleteLiveSessionJobs(["peer-live"], asTabB);
    assert.equal(outcome.status, "committed");
    assert.equal(outcome.count, 0, "no live peer row is deleted");
  });
  assert.ok(
    diskStore(deleteDisk, "jobs").records.has("peer-live"),
    "delete leaves the live peer's row in place",
  );

  const clearDisk = seed();
  await withMockIndexedDb(createMemoryIndexedDb(clearDisk), async () => {
    const outcome = await storeModule.clearLiveSessionStore(asTabB);
    assert.equal(outcome.status, "committed");
    assert.equal(outcome.count, 0, "clear removes no live peer row");
  });
  assert.ok(
    diskStore(clearDisk, "jobs").records.has("peer-live"),
    "clear leaves the live peer's row in place (no blind store.clear wipe)",
  );

  const writeDisk = seed();
  await withMockIndexedDb(createMemoryIndexedDb(writeDisk), async () => {
    const outcome = await storeModule.writeLiveSessionJobs(
      [
        makeAnalysisJob({
          id: "peer-live",
          fileName: "tab-b.wav",
          mimeType: "audio/wav",
          createdAt: "2026-07-19T00:00:00.000Z",
          status: "complete",
          result: makeAnalysisResult({ analyzedAt: "2026-07-19T00:00:00.000Z" }),
        }),
      ],
      asTabB,
    );
    assert.equal(outcome.status, "committed");
    assert.equal(outcome.count, 0, "no live peer row is overwritten");
  });
  const writeRow = diskRow(writeDisk, "jobs", "peer-live");
  assert.equal(writeRow.ownerId, "tab-A", "write does not steal a live peer's row");
  assert.equal(writeRow.fileName, "peer-live.wav", "the peer's original record is unchanged");
}

async function testAccidentalCloseRecoverySurfacesOwnRows() {
  // The follow-up finding's acceptance criterion. A single tab wrote rows under
  // ownerId "tab-A" with a fresh heartbeat, then closed accidentally. Its per-tab
  // sessionStorage ownerId died with it, so the reopened tab mints a NEW id
  // ("tab-A2") and restores within the 2-minute stale window. From the reopened
  // tab's view the rows are foreign-fresh -- previously withheld, silently
  // emptying the recovered session. Restore must now surface them.
  const disk = ownershipDisk([
    storedRow("done-1", "tab-A", OWNERSHIP_CLOCK, "2026-07-18T00:00:00.000Z"),
    storedRow("done-2", "tab-A", OWNERSHIP_CLOCK, "2026-07-18T00:00:01.000Z"),
  ]);
  // Reopened one second later: well inside STALE_WINDOW_MS.
  const reopened = { ownerId: "tab-A2", now: OWNERSHIP_CLOCK + 1000, staleAfterMs: STALE_WINDOW_MS };

  await withMockIndexedDb(createMemoryIndexedDb(disk), async () => {
    const outcome = await storeModule.readLiveSessionJobs(reopened);
    assert.equal(outcome.status, "committed", "the reopened tab recovers its own finished batch");
    assert.deepEqual(
      outcome.jobs.map((job) => job.id).sort(),
      ["done-1", "done-2"],
      "every completed row is surfaced, not silently dropped",
    );
    assert.equal(outcome.invalidRecordCount, 0);
    assert.equal(outcome.overflowRecordCount, 0, "surfaced rows are not miscounted as overflow");
  });

  // Ownership is left intact rather than adopted, so the overflow accounting is
  // exact and (in the genuine live-peer case) the peer keeps authority.
  for (const id of ["done-1", "done-2"]) {
    const row = diskRow(disk, "jobs", String(id));
    assert.equal(row.ownerId, "tab-A", `${id} keeps its original owner after a view-only restore`);
    assert.equal(row.heartbeatMs, OWNERSHIP_CLOCK, `${id} heartbeat is untouched by restore`);
  }
}

async function testForeignLiveInvalidRecordIsLeftInPlace() {
  // An invalid row owned by a live peer must be left strictly
  // in place: surfacing does not apply (it cannot be normalized), and quarantine
  // must not touch another tab's data. It is excluded from invalidRecordCount and
  // from overflow (accounted as a skipped foreign row).
  const disk = ownershipDisk([
    { id: "peer-bad", createdAt: "2026-07-18T00:00:00.000Z", ownerId: "tab-A", heartbeatMs: OWNERSHIP_CLOCK },
  ]);
  const asTabB = { ownerId: "tab-B", now: OWNERSHIP_CLOCK + 1000, staleAfterMs: STALE_WINDOW_MS };

  await withMockIndexedDb(createMemoryIndexedDb(disk), async () => {
    const outcome = await storeModule.readLiveSessionJobs(asTabB);
    assert.equal(outcome.status, "empty", "an invalid live-peer row surfaces nothing");
    assert.deepEqual(outcome.jobs, []);
    assert.equal(outcome.invalidRecordCount, 0, "a live peer's invalid row is not quarantined");
    assert.equal(outcome.overflowRecordCount, 0, "a skipped foreign row is not counted as overflow");
  });
  assert.ok(
    diskStore(disk, "jobs").records.has("peer-bad"),
    "the live peer's invalid row is left in place, not deleted",
  );
  assert.equal(diskStore(disk, "quarantine").records.size, 0, "nothing was quarantined from a peer");
}

async function testCrashedTabRecordIsAdopted() {
  // tab-A's heartbeat is older than the stale window: a crashed/closed tab. tab-B
  // adopts the row on restore, claiming ownership so a third tab cannot re-adopt.
  const staleHeartbeat = OWNERSHIP_CLOCK - 3 * 60 * 1000;
  const disk = ownershipDisk([storedRow("crashed", "tab-A", staleHeartbeat)]);
  const asTabB = { ownerId: "tab-B", now: OWNERSHIP_CLOCK, staleAfterMs: STALE_WINDOW_MS };

  await withMockIndexedDb(createMemoryIndexedDb(disk), async () => {
    const outcome = await storeModule.readLiveSessionJobs(asTabB);
    assert.equal(outcome.status, "committed", "a crashed peer's stale row is restored");
    assert.deepEqual(outcome.jobs.map((job) => job.id), ["crashed"]);
    assert.equal(outcome.jobs[0].restored, true, "the adopted row is flagged restored");
    assert.equal(outcome.invalidRecordCount, 0);

    const adopted = diskRow(disk, "jobs", "crashed");
    assert.equal(adopted.ownerId, "tab-B", "the adopted row is re-stamped to the adopting tab");
    assert.equal(adopted.heartbeatMs, OWNERSHIP_CLOCK, "the adopted row gets a fresh heartbeat");

    // Having claimed it, tab-B can now clear it as its own row.
    const cleared = await storeModule.clearLiveSessionStore({
      ownerId: "tab-B",
      now: OWNERSHIP_CLOCK + 1000,
      staleAfterMs: STALE_WINDOW_MS,
    });
    assert.equal(cleared.status, "committed");
    assert.equal(cleared.count, 1, "the adopting tab owns and can clear the adopted row");
  });
  assert.equal(
    diskStore(disk, "jobs").records.size,
    0,
    "the adopted row was removed by its new owner",
  );
}

async function testLegacyRecordIsRestorableAndMigrated() {
  // A pre-ownership row has no ownerId/heartbeatMs. It is treated as stale-owned:
  // restorable, and migrated to the restoring tab's ownership on restore.
  const disk = ownershipDisk([storedRow("legacy", undefined, undefined)]);
  const asTabB = { ownerId: "tab-B", now: OWNERSHIP_CLOCK, staleAfterMs: STALE_WINDOW_MS };

  await withMockIndexedDb(createMemoryIndexedDb(disk), async () => {
    const outcome = await storeModule.readLiveSessionJobs(asTabB);
    assert.equal(outcome.status, "committed", "a legacy (owner-less) row is restorable");
    assert.deepEqual(outcome.jobs.map((job) => job.id), ["legacy"]);
    assert.equal(outcome.jobs[0].restored, true);
    assert.equal(outcome.invalidRecordCount, 0, "a legacy row is migrated, not quarantined");
  });

  const migrated = diskRow(disk, "jobs", "legacy");
  assert.equal(migrated.ownerId, "tab-B", "the legacy row is migrated to the restoring tab");
  assert.equal(migrated.heartbeatMs, OWNERSHIP_CLOCK, "the migrated row gets a fresh heartbeat");
}

async function testHeartbeatRefreshesOnlyOwnRows() {
  // The periodic heartbeat keeps an active tab's rows fresh without disturbing a
  // peer's rows.
  const disk = ownershipDisk([
    storedRow("mine", "tab-A", OWNERSHIP_CLOCK - 60_000, "2026-07-18T00:00:00.000Z"),
    storedRow("peer", "tab-B", OWNERSHIP_CLOCK - 60_000, "2026-07-17T00:00:00.000Z"),
  ]);

  await withMockIndexedDb(createMemoryIndexedDb(disk), async () => {
    const outcome = await storeModule.refreshLiveSessionHeartbeat({
      ownerId: "tab-A",
      now: OWNERSHIP_CLOCK,
    });
    assert.equal(outcome.status, "committed");
    assert.equal(outcome.count, 1, "only the tab's own row is refreshed");
  });
  assert.equal(
    diskRow(disk, "jobs", "mine").heartbeatMs,
    OWNERSHIP_CLOCK,
    "the tab's own row heartbeat advanced",
  );
  assert.equal(
    diskRow(disk, "jobs", "peer").heartbeatMs,
    OWNERSHIP_CLOCK - 60_000,
    "a peer's row is left untouched",
  );
}

async function testRestoreRefreshesOwnRowHeartbeats() {
  // The ordinary same-tab refresh: the reloaded tab owns its rows already, so the
  // autosave diff is empty and no write ever happens. Restore therefore has to
  // refresh the heartbeat itself. Without that the rows kept their pre-refresh
  // timestamp, went stale two minutes later while the tab was open and showing
  // them, and a peer's Clear Session then deleted the live tab's only recovery
  // copy.
  const staleHeartbeat = OWNERSHIP_CLOCK - 5 * 60_000;
  const disk = ownershipDisk([storedRow("mine", "tab-A", staleHeartbeat)]);
  const asTabA = { ownerId: "tab-A", now: OWNERSHIP_CLOCK, staleAfterMs: STALE_WINDOW_MS };

  await withMockIndexedDb(createMemoryIndexedDb(disk), async () => {
    const outcome = await storeModule.readLiveSessionJobs(asTabA);
    assert.equal(outcome.status, "committed", "the tab's own row is restored");
    assert.deepEqual(outcome.jobs.map((job) => job.id), ["mine"]);
    // The restore schedules the refresh from the transaction's completion, so
    // let the microtask queue drain before asserting on the stored row.
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  assert.equal(
    diskRow(disk, "jobs", "mine").heartbeatMs,
    OWNERSHIP_CLOCK,
    "a restored own row leaves the restore with a fresh heartbeat, not the pre-refresh one",
  );
}

async function testClearAlsoEmptiesQuarantine() {
  // Records set aside during a restore used to survive every Clear Session:
  // clearLiveSessionStore scoped its transaction to the jobs store alone, and
  // nothing else in the codebase ever deletes from quarantine, so the only way
  // out was clearing site data.
  const disk = ownershipDisk([storedRow("mine", "tab-A", OWNERSHIP_CLOCK)]);
  diskStore(disk, "quarantine").records.set(
    "bad",
    storedRow("bad", "tab-A", OWNERSHIP_CLOCK),
  );
  diskStore(disk, "quarantine").records.set(
    "peer-bad",
    storedRow("peer-bad", "tab-B", OWNERSHIP_CLOCK),
  );

  await withMockIndexedDb(createMemoryIndexedDb(disk), async () => {
    const outcome = await storeModule.clearLiveSessionStore({
      ownerId: "tab-A",
      now: OWNERSHIP_CLOCK,
      staleAfterMs: STALE_WINDOW_MS,
    });
    assert.equal(outcome.status, "committed");
    assert.equal(outcome.count, 1, "the count reports live rows only, not quarantined ones");
  });

  assert.equal(diskStore(disk, "jobs").records.size, 0, "the tab's live row is cleared");
  assert.equal(
    diskStore(disk, "quarantine").records.has("bad"),
    false,
    "the tab's own quarantined row is cleared too",
  );
  assert.equal(
    diskStore(disk, "quarantine").records.has("peer-bad"),
    true,
    "a live peer's quarantined row is left alone, same ownership rule as the jobs store",
  );
}

// ---------------------------------------------------------------------------
// Duplicated-tab ownership (finding [4], WP-11b). The tests above inject
// ownerId directly, bypassing resolveOwnerId() and sessionStorage entirely.
// These instead exercise the real id resolution: a fake sessionStorage shared
// between two genuinely separate module instances (Node's ESM cache keys a
// dynamic import by its full specifier, so a distinguishing query string
// forces a fresh evaluation, minting a fresh in-memory nonce, exactly like a
// duplicated -- or reloaded -- tab getting its own JS context). The shared
// fake sessionStorage models the HTML spec's cloning behaviour: a cloned tab
// starts with a copy of the original's session storage.
// ---------------------------------------------------------------------------

const OWNER_STORAGE_KEY = "truepeak-live-session-owner";

function makeFakeSessionStorage() {
  /** @type {Map<string, string>} */
  const map = new Map();
  return {
    /** @param {string} key */
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    /**
     * @param {string} key
     * @param {string} value
     */
    setItem: (key, value) => {
      map.set(key, String(value));
    },
  };
}

/**
 * @param {unknown} sessionStorageMock
 * @param {() => Promise<void>} run
 */
async function withMockSessionStorage(sessionStorageMock, run) {
  const previousDescriptor = Object.getOwnPropertyDescriptor(globalThis, "sessionStorage");
  Object.defineProperty(globalThis, "sessionStorage", {
    configurable: true,
    writable: true,
    value: sessionStorageMock,
  });
  try {
    await run();
  } finally {
    if (previousDescriptor) {
      Object.defineProperty(globalThis, "sessionStorage", previousDescriptor);
    } else {
      Reflect.deleteProperty(globalThis, "sessionStorage");
    }
  }
}

// A fresh instance of the store module: its own module-level cachedStoredOwnerId
// and LOAD_NONCE, as if a new script evaluation had just happened.
/** @param {string} label */
function freshStoreModule(label) {
  return import(`../../src/session/live-session-store.ts?live-session-owner-test=${label}`);
}

async function testDuplicateTabSessionStorageResolvesDistinctOwnerIds() {
  const sessionStorageMock = makeFakeSessionStorage();
  const disk = ownershipDisk([]);

  /** @type {string} */
  let originalOwnerId = "";
  /** @type {string} */
  let duplicateOwnerId = "";
  await withMockSessionStorage(sessionStorageMock, async () => {
    await withMockIndexedDb(createMemoryIndexedDb(disk), async () => {
      const originalTab = await freshStoreModule("distinct-original");
      // The original tab mints and persists its stored id on this first write.
      const originalWrite = await originalTab.writeLiveSessionJobs([
        completedJob("from-original"),
      ]);
      assert.equal(originalWrite.status, "committed");

      // A duplicated tab shares the SAME sessionStorage mock -- it inherits the
      // id the original just persisted rather than minting its own -- but is a
      // fresh module instance, so it mints its own LOAD_NONCE.
      const duplicateTab = await freshStoreModule("distinct-duplicate");
      const duplicateWrite = await duplicateTab.writeLiveSessionJobs([
        completedJob("from-duplicate"),
      ]);
      assert.equal(duplicateWrite.status, "committed");
    });
  });

  originalOwnerId = diskRowOwnerId(disk, "jobs", "from-original");
  duplicateOwnerId = diskRowOwnerId(disk, "jobs", "from-duplicate");

  const storedPart = sessionStorageMock.getItem(OWNER_STORAGE_KEY);
  assert.ok(
    typeof storedPart === "string" && storedPart.length > 0,
    "sessionStorage holds exactly one persisted id, as a cloned tab would inherit",
  );
  assert.ok(
    originalOwnerId.startsWith(storedPart),
    "the original tab's effective id is built from the persisted id",
  );
  assert.ok(
    duplicateOwnerId.startsWith(storedPart),
    "the duplicated tab's effective id is built from the SAME persisted id (the clone)",
  );
  assert.notEqual(
    originalOwnerId,
    duplicateOwnerId,
    "two tabs sharing cloned sessionStorage must still resolve different effective owner ids",
  );
}

async function testDuplicateTabClearDoesNotDeleteOriginalsRows() {
  const sessionStorageMock = makeFakeSessionStorage();
  const disk = ownershipDisk([]);

  await withMockSessionStorage(sessionStorageMock, async () => {
    await withMockIndexedDb(createMemoryIndexedDb(disk), async () => {
      const originalTab = await freshStoreModule("clear-original");
      const originalWrite = await originalTab.writeLiveSessionJobs([
        completedJob("kept-by-original"),
      ]);
      assert.equal(originalWrite.status, "committed");

      // The duplicate inherits the original's sessionStorage entry. Before the
      // fix, resolveOwnerId() returned that stored id verbatim, so this tab
      // would resolve the SAME owner id as the original and Clear Session here
      // would delete the original's only crash-recovery copy.
      const duplicateTab = await freshStoreModule("clear-duplicate");
      const duplicateClear = await duplicateTab.clearLiveSessionStore();
      assert.equal(duplicateClear.status, "committed");
      assert.equal(
        duplicateClear.count,
        0,
        "the duplicated tab must not be able to clear rows it did not itself write",
      );
    });
  });

  assert.ok(
    diskStore(disk, "jobs").records.has("kept-by-original"),
    "the original tab's row survives a Clear Session issued from the duplicated tab",
  );
}

async function testPlainReloadStillRestoresOwnRowsAfterNonceChanges() {
  const sessionStorageMock = makeFakeSessionStorage();
  const disk = ownershipDisk([]);

  let firstLoadOwnerId;
  await withMockSessionStorage(sessionStorageMock, async () => {
    await withMockIndexedDb(createMemoryIndexedDb(disk), async () => {
      const beforeReload = await freshStoreModule("reload-before");
      // Restore round-trips through the real normalizeSessionJob, so (unlike
      // the two tests above, which only inspect ownerId/counts) this needs a
      // fully valid job, not the minimal completedJob() fixture.
      const write = await beforeReload.writeLiveSessionJobs([
        validStoredJob("survives-reload"),
      ]);
      assert.equal(write.status, "committed");
      firstLoadOwnerId = diskRowOwnerId(disk, "jobs", "survives-reload");

      // A plain reload re-evaluates the module -- a fresh in-memory nonce -- but
      // reuses the SAME sessionStorage entry: unlike the duplicate-tab tests
      // above, this models the identical tab, just a new script evaluation. The
      // row's heartbeat is only milliseconds old (real Date.now(), no override),
      // so a heartbeat-staleness rule alone would NOT restore it yet; the
      // restore must succeed via the shared stored half instead.
      const afterReload = await freshStoreModule("reload-after");
      const outcome = await afterReload.readLiveSessionJobs();

      assert.equal(
        outcome.status,
        "committed",
        "the reloaded tab restores its own just-written row immediately, not after a stale wait",
      );
      assert.deepEqual(
        outcome.jobs.map((/** @type {AnalysisJob} */ job) => job.id),
        ["survives-reload"],
      );
    });
  });

  const restamped = diskRow(disk, "jobs", "survives-reload");
  assert.notEqual(
    restamped.ownerId,
    firstLoadOwnerId,
    "restore re-stamps the row to the reloaded script's own effective (stored + new nonce) id",
  );
}

// ---------------------------------------------------------------------------
// Lock-backed liveness (audit R2, R5, R9). Each simulated tab is a separate
// module instance holding a lock in one shared fake LockManager, with its own
// window so its page events can be fired. Closing a tab drops its lock, as the
// browser does for a closed, reloaded, or crashed page.
// ---------------------------------------------------------------------------

const OWNER_LOCK_PREFIX = "truepeak-live-session-owner:";

function makeFakeLocks() {
  /** @type {Map<string, true>} */
  const held = new Map();
  return {
    held,
    /**
     * @param {string} name
     * @param {() => Promise<unknown>} callback
     */
    request: async (name, callback) => {
      await Promise.resolve();
      held.set(name, true);
      await callback();
      held.delete(name);
    },
    query: async () => ({ held: [...held.keys()].map((name) => ({ name })), pending: [] }),
  };
}

function makeFakeLocalStorage() {
  /** @type {Map<string, string>} */
  const map = new Map();
  return {
    get length() {
      return map.size;
    },
    /** @param {number} index */
    key: (index) => [...map.keys()][index] ?? null,
    /** @param {string} key */
    getItem: (key) => map.get(key) ?? null,
    /**
     * @param {string} key
     * @param {string} value
     */
    setItem: (key, value) => void map.set(key, String(value)),
    /** @param {string} key */
    removeItem: (key) => void map.delete(key),
  };
}

/**
 * @typedef {{
 *   disk: MemDisk,
 *   locks: ReturnType<typeof makeFakeLocks>,
 *   storage: ReturnType<typeof makeFakeLocalStorage>,
 *   openTab: (label: string, sessionStorage?: unknown) => Promise<any>,
 *   tick: () => Promise<number>,
 * }} FakeBrowser
 */

/**
 * @param {MemRecord[]} rows
 * @param {(browser: FakeBrowser) => Promise<void>} run
 */
async function withFakeBrowser(rows, run) {
  const disk = ownershipDisk(rows);
  const locks = makeFakeLocks();
  const storage = makeFakeLocalStorage();
  const realSetInterval = globalThis.setInterval;
  const indexedDb = createMemoryIndexedDb(disk);
  let databaseOpens = 0;
  const openDatabase = indexedDb.open.bind(indexedDb);
  indexedDb.open = (name, version) => {
    databaseOpens += 1;
    return openDatabase(name, version);
  };
  /** @type {(() => void)[]} */
  const intervals = [];
  /** @type {Record<string, unknown>} */
  const globals = {
    indexedDB: indexedDb,
    localStorage: storage,
    navigator: { locks },
    sessionStorage: makeFakeSessionStorage(),
    window: {},
    // The heartbeat timer must not keep this process running.
    setInterval: (/** @type {() => void} */ callback, /** @type {number} */ delay) => {
      intervals.push(callback);
      const timer = realSetInterval(callback, delay);
      timer.unref();
      return timer;
    },
  };
  const previous = Object.keys(globals).map(
    (key) => /** @type {const} */ ([key, Object.getOwnPropertyDescriptor(globalThis, key)]),
  );
  const define = (/** @type {string} */ key, /** @type {unknown} */ value) =>
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  Object.entries(globals).forEach(([key, value]) => define(key, value));

  /**
   * @param {string} label
   * @param {unknown} [sessionStorageMock] pass another tab's to model a duplicate
   */
  const openTab = async (label, sessionStorageMock = makeFakeSessionStorage()) => {
    /** @type {Record<string, ((event: { persisted: boolean }) => void)[]>} */
    const listeners = {};
    define("sessionStorage", sessionStorageMock);
    define("window", {
      /**
       * @param {string} type
       * @param {(event: { persisted: boolean }) => void} listener
       */
      addEventListener: (type, listener) => {
        (listeners[type] ??= []).push(listener);
      },
    });
    const store = await freshStoreModule(`locks-${label}`);
    store.startTabOwnership();
    // Resolves (and caches) this tab's owner id while its sessionStorage is set.
    const { ownerId } = store.currentOwnershipStamp();
    await waitUntil(() => locks.held.has(OWNER_LOCK_PREFIX + ownerId), `${label} to hold its lock`);
    return {
      store,
      ownerId,
      close: () => locks.held.delete(OWNER_LOCK_PREFIX + ownerId),
      /**
       * @param {string} type
       * @param {boolean} persisted
       */
      fire: async (type, persisted) => {
        (listeners[type] ?? []).forEach((listener) => listener({ persisted }));
        await new Promise((resolve) => setTimeout(resolve, 0));
      },
    };
  };

  // Runs every heartbeat timer once and resolves with how often that opened the
  // database, which nothing can be written without.
  const tick = async () => {
    const before = databaseOpens;
    intervals.forEach((callback) => callback());
    await new Promise((resolve) => setTimeout(resolve, 0));
    return databaseOpens - before;
  };

  try {
    await run({ disk, locks, storage, openTab, tick });
  } finally {
    previous.forEach(([key, descriptor]) => {
      if (descriptor) {
        Object.defineProperty(globalThis, key, descriptor);
      } else {
        Reflect.deleteProperty(globalThis, key);
      }
    });
  }
}

/** @param {MemDisk} disk */
function jobIdsOnDisk(disk) {
  return [...diskStore(disk, "jobs").records.keys()].sort();
}

async function testClosedTabRowsAreClearedDespiteAFreshHeartbeat() {
  await withFakeBrowser([], async ({ disk, openTab }) => {
    const first = await openTab("closed-first");
    await first.store.writeLiveSessionJobs([validStoredJob("a"), validStoredJob("b"), validStoredJob("c")]);
    first.close();

    const second = await openTab("closed-second");
    const removed = await second.store.deleteLiveSessionJobs(["a"]);
    assert.equal(removed.count, 1, "Remove deletes a closed tab's row straight away");
    const cleared = await second.store.clearLiveSessionStore();
    assert.equal(cleared.count, 2, "so does Clear session");
    assert.equal(cleared.keptForPeersCount, undefined);
    assert.deepEqual(jobIdsOnDisk(disk), []);
  });
}

async function testClosedTabRowsAreAdoptedOnRestore() {
  await withFakeBrowser([], async ({ disk, openTab }) => {
    const first = await openTab("adopt-first");
    await first.store.writeLiveSessionJobs([validStoredJob("a")]);
    first.close();
    const second = await openTab("adopt-second");
    const restored = await second.store.readLiveSessionJobs();
    assert.equal(restored.jobs.length, 1);
    assert.equal(diskRowOwnerId(disk, "jobs", "a"), second.ownerId);
  });
}

async function testOpenTabRowsAreKeptAndReportedHoweverOldTheirHeartbeat() {
  await withFakeBrowser([], async ({ disk, openTab }) => {
    const hidden = await openTab("open-hidden");
    await hidden.store.writeLiveSessionJobs([validStoredJob("a"), validStoredJob("b")]);
    // A frozen or throttled tab stops refreshing its heartbeat but keeps its lock.
    for (const id of ["a", "b"]) {
      diskRow(disk, "jobs", id).heartbeatMs = Date.now() - 60 * 60_000;
    }
    diskStore(disk, "quarantine").records.set("bad", {
      ...storedRow("bad", hidden.ownerId, 0),
      ownerLock: hidden.ownerId,
    });

    const other = await openTab("open-other");
    await other.store.writeLiveSessionJobs([validStoredJob("mine")]);
    await other.store.readLiveSessionJobs();
    const removed = await other.store.deleteLiveSessionJobs(["a"]);
    assert.equal(removed.count, 0);
    assert.equal(removed.keptForPeersCount, 1, "a kept row is reported to the caller");
    const cleared = await other.store.clearLiveSessionStore();
    assert.equal(cleared.count, 1, "only the clearing tab's own row goes");
    assert.equal(cleared.keptForPeersCount, 3, "two live rows and one set-aside row were kept");
    assert.deepEqual(jobIdsOnDisk(disk), ["a", "b"]);
    assert.equal(diskStore(disk, "quarantine").records.has("bad"), true);
  });
}

async function testIdleTabThatHoldsItsLockWritesNothing() {
  await withFakeBrowser([], async ({ disk, openTab, tick }) => {
    const tab = await openTab("idle-locked");
    await tab.store.writeLiveSessionJobs([validStoredJob("a")]);
    diskRow(disk, "jobs", "a").heartbeatMs = 0;
    assert.deepEqual([await tick(), await tick()], [0, 0]);
    assert.equal(diskRow(disk, "jobs", "a").heartbeatMs, 0);

    // The refresh that follows a restore is not a tick and still runs once.
    await tab.store.readLiveSessionJobs();
    await waitUntil(() => Number(diskRow(disk, "jobs", "a").heartbeatMs) > 0, "the refresh after a restore");
    assert.equal(await tick(), 0);
  });
}

async function testTabWithoutALockKeepsRefreshing() {
  await withFakeBrowser([], async ({ disk, tick }) => {
    Object.defineProperty(globalThis, "navigator", { configurable: true, writable: true, value: {} });
    const store = await freshStoreModule("idle-unlocked");
    store.startTabOwnership();
    await store.writeLiveSessionJobs([validStoredJob("a")]);
    for (let round = 0; round < 2; round += 1) {
      diskRow(disk, "jobs", "a").heartbeatMs = 0;
      assert.equal(await tick(), 1);
      await waitUntil(() => Number(diskRow(disk, "jobs", "a").heartbeatMs) > 0, "the heartbeat to advance");
    }
  });
}

async function testRowsStampedBeforeTheLockWasGrantedAreStampedAgain() {
  await withFakeBrowser([], async ({ disk, locks, tick }) => {
    /** @type {Deferred<void>} */
    const granted = deferred();
    const { request } = locks;
    locks.request = async (name, callback) => {
      await granted.promise;
      return request(name, callback);
    };
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      writable: true,
      value: { addEventListener: () => undefined },
    });
    const store = await freshStoreModule("late-lock");
    store.startTabOwnership();
    await store.writeLiveSessionJobs([validStoredJob("a")]);
    assert.equal(diskRow(disk, "jobs", "a").ownerLock, null, "written without waiting for ever");

    granted.resolve();
    await waitUntil(() => locks.held.size === 1, "the late lock");

    // The refresh that would add the claim fails, so the next tick tries again.
    const { transaction } = MemDatabase.prototype;
    let failures = 0;
    MemDatabase.prototype.transaction = () => {
      failures += 1;
      throw new Error("synthetic transaction failure");
    };
    try {
      await tick();
      await waitUntil(() => failures === 1, "the refresh to fail");
    } finally {
      MemDatabase.prototype.transaction = transaction;
    }
    assert.equal(diskRow(disk, "jobs", "a").ownerLock, null);

    assert.equal(await tick(), 1);
    await waitUntil(() => diskRow(disk, "jobs", "a").ownerLock !== null, "the row to claim the lock");
    assert.equal(await tick(), 0, "and after that the tab is quiet");
  });
}

async function testHeartbeatResumesWithoutTheLockAndStopsWithIt() {
  await withFakeBrowser([], async ({ disk, openTab, tick }) => {
    const tab = await openTab("lock-returns");
    await tab.store.writeLiveSessionJobs([validStoredJob("a")]);
    await tab.fire("pagehide", true);
    assert.equal(await tick(), 1, "no lock, so the heartbeat matters again");
    await waitUntil(() => diskRow(disk, "jobs", "a").ownerLock === null, "the claim to be withdrawn");
    await tab.fire("pageshow", true);
    assert.equal(await tick(), 1);
    await waitUntil(() => diskRow(disk, "jobs", "a").ownerLock === tab.ownerId, "the claim to return");
    assert.equal(await tick(), 0);
  });
}

async function testUnansweredLockQueryKeepsLockStampedRows() {
  const longAgo = Date.now() - 60 * 60_000;
  await withFakeBrowser(
    [storedRow("no-lock-stale", "tab-old", longAgo)],
    async ({ disk, locks, openTab }) => {
      const idle = await openTab("unanswered-idle");
      await idle.store.writeLiveSessionJobs([validStoredJob("a")]);
      diskRow(disk, "jobs", "a").heartbeatMs = longAgo;

      const other = await openTab("unanswered-other");
      const { query } = locks;
      locks.query = async () => {
        throw new Error("synthetic query failure");
      };
      const cleared = await other.store.clearLiveSessionStore();
      assert.equal(cleared.count, 1, "a stale row without a lock stamp still goes");
      assert.equal(cleared.keptForPeersCount, 1, "and the kept row is reported");
      assert.deepEqual(jobIdsOnDisk(disk), ["a"]);
      const restored = await other.store.readLiveSessionJobs();
      assert.equal(restored.jobs.length, 1, "a restore still shows the row");
      assert.equal(diskRowOwnerId(disk, "jobs", "a"), idle.ownerId, "without taking it over");

      idle.close();
      locks.query = query;
      await other.store.readLiveSessionJobs();
      assert.equal(diskRowOwnerId(disk, "jobs", "a"), other.ownerId, "once answered, a closed tab's row is adopted");
      assert.equal((await other.store.clearLiveSessionStore()).count, 1);
    },
  );
}

async function testDuplicatedTabCannotAdoptThenClearTheOriginalsRows() {
  await withFakeBrowser([], async ({ disk, openTab }) => {
    const sessionStorageMock = makeFakeSessionStorage();
    const original = await openTab("dup-original", sessionStorageMock);
    await original.store.writeLiveSessionJobs([validStoredJob("a")]);
    const duplicate = await openTab("dup-copy", sessionStorageMock);
    const restored = await duplicate.store.readLiveSessionJobs();
    assert.equal(restored.jobs.length, 1, "the duplicate still shows the results");
    assert.equal(diskRowOwnerId(disk, "jobs", "a"), original.ownerId, "but does not take them over");
    const cleared = await duplicate.store.clearLiveSessionStore();
    assert.equal(cleared.keptForPeersCount, 1);
    assert.deepEqual(jobIdsOnDisk(disk), ["a"]);

    original.close();
    const reloaded = await openTab("dup-reload", sessionStorageMock);
    await reloaded.store.readLiveSessionJobs();
    assert.equal(diskRowOwnerId(disk, "jobs", "a"), reloaded.ownerId, "a reload adopts at once");
  });
}

async function testPageInBackForwardCacheKeepsItsRowsForTheStaleWindow() {
  await withFakeBrowser([], async ({ disk, locks, openTab }) => {
    const parked = await openTab("bf-parked");
    await parked.store.writeLiveSessionJobs([validStoredJob("a")]);
    await parked.fire("pagehide", true);
    assert.equal(locks.held.has(OWNER_LOCK_PREFIX + parked.ownerId), false, "the lock is given up");

    const other = await openTab("bf-other");
    const kept = await other.store.clearLiveSessionStore();
    assert.equal(kept.keptForPeersCount, 1);

    await parked.fire("pageshow", true);
    assert.equal(locks.held.has(OWNER_LOCK_PREFIX + parked.ownerId), true, "and taken again on return");
    diskRow(disk, "jobs", "a").heartbeatMs = 0;
    assert.equal((await other.store.clearLiveSessionStore()).keptForPeersCount, 1);

    await parked.fire("pagehide", true);
    const later = await other.store.clearLiveSessionStore({ now: Date.now() + 3 * 60_000 });
    assert.equal(later.count, 1, "a page that never comes back does not hold its rows forever");
  });
}

async function testClosingAPageLeavesNoBackForwardMarker() {
  await withFakeBrowser([], async ({ storage, openTab }) => {
    const tab = await openTab("close-marker");
    await tab.fire("pagehide", false);
    assert.equal(storage.length, 0);
  });
}

async function testRowsNotVouchedForByALockUseTheHeartbeat() {
  const now = Date.now();
  await withFakeBrowser(
    [
      storedRow("old-release-fresh", "tab-old", now),
      storedRow("old-release-stale", "tab-old", now - 10 * 60_000),
      // An older release adopted this row and kept the previous owner's field.
      { ...storedRow("readopted", "tab-old", now), ownerLock: "tab-gone" },
      // Stamped by a page that opened after the lock query was answered.
      { ...storedRow("just-opened", "tab-new", now + 60_000), ownerLock: "tab-new" },
    ],
    async ({ disk, openTab }) => {
      const tab = await openTab("heartbeat");
      const cleared = await tab.store.clearLiveSessionStore();
      assert.equal(cleared.count, 1);
      assert.deepEqual(jobIdsOnDisk(disk), ["just-opened", "old-release-fresh", "readopted"]);
    },
  );
}

async function testQuarantinedRowIsClearedByTheTabThatSetItAside() {
  await withFakeBrowser([], async ({ disk, openTab }) => {
    // No lock manager: the case where only the owner stamp decides.
    Object.defineProperty(globalThis, "navigator", { configurable: true, writable: true, value: {} });
    const sessionStorageMock = makeFakeSessionStorage();
    await withMockSessionStorage(sessionStorageMock, async () => {
      const before = await freshStoreModule("quarantine-before");
      await before.writeLiveSessionJobs([validStoredJob("bad")]);
      diskRow(disk, "jobs", "bad").result = "damaged";
      const after = await freshStoreModule("quarantine-after");
      const restored = await after.readLiveSessionJobs();
      assert.equal(restored.invalidRecordCount, 1);
      const cleared = await after.clearLiveSessionStore();
      assert.equal(cleared.status, "committed");
    });
    assert.equal(diskStore(disk, "quarantine").records.size, 0);
  });
}

async function testRestoreKeepsTheOrderFilesWereAddedIn() {
  const disk = ownershipDisk([]);
  const createdAt = "2026-07-18T00:00:00.000Z";
  // Ids are random in the app, so neither key order nor its reverse is the add order.
  const added = ["m", "a", "z", "c"].map((id, addedIndex) =>
    /** @type {AnalysisJob} */ (/** @type {unknown} */ ({
      ...validStoredJob(id, createdAt),
      addedIndex,
    })),
  );
  await withMockIndexedDb(createMemoryIndexedDb(disk), async () => {
    for (const index of [2, 0, 3, 1]) {
      await storeModule.writeLiveSessionJobs([added[index]]);
    }
    const restored = await storeModule.readLiveSessionJobs();
    assert.ok(restored.status === "committed");
    assert.deepEqual(restored.jobs.map((job) => job.id), ["m", "a", "z", "c"]);
  });
}

async function testRemovingARowAnotherTabOwnsIsReported() {
  const { JobStore } = await import("../../src/analysis/job-store.ts");
  const { subscribeLiveSessionPersistence } = await import("../../src/analysis/job-store-subscribers.ts");
  const store = new JobStore();
  /** @type {number[]} */
  const kept = [];
  const unsubscribe = subscribeLiveSessionPersistence(store, {
    allowSaves: true,
    controller: new LiveSessionController(
      baseStore({
        delete: async () => ({ operation: "delete", status: "committed", count: 1, keptForPeersCount: 2 }),
      }),
    ),
    persistedResults: { current: new Map([["a", "t"], ["b", "t"], ["c", "t"]]) },
    persistenceGeneration: { current: { generation: 0 } },
    persistenceFailureEpoch: { current: 0 },
    describeFailure: () => null,
    setIssue: () => undefined,
    onKeptForPeers: (count) => kept.push(count),
    clearFailure: { current: null },
    onRestoredReplaced: () => undefined,
  });
  await waitUntil(() => kept.length > 0, "the kept rows to be reported");
  unsubscribe();
  assert.deepEqual(kept, [2]);
}

/**
 * The recovery subscriber on a real job store, with a controller whose saves and
 * deletes settle only when the test says so.
 */
async function recoveryHarness() {
  const { JobStore } = await import("../../src/analysis/job-store.ts");
  const { subscribeLiveSessionPersistence } = await import("../../src/analysis/job-store-subscribers.ts");
  /** @typedef {import("../../src/session/live-session-controller.ts").LiveSessionControllerResult} Result */
  /** @typedef {{ kind: "write" | "delete", ids: string[], jobs: AnalysisJob[], generation: number, settle: (status?: "committed" | "failed" | "superseded") => Promise<void> }} Command */
  const store = new JobStore();
  /** @type {Command[]} */
  const commands = [];
  /** @type {(string | null)[]} */
  const issues = [];
  /** @type {number[]} */
  const replaced = [];
  /**
   * @param {"write" | "delete"} kind
   * @param {string[]} ids
   * @param {{ generation: number }} token
   * @param {AnalysisJob[]} [jobs]
   */
  const issue = (kind, ids, token, jobs = []) => {
    /** @type {Deferred<Result>} */
    const pending = deferred();
    commands.push({
      kind,
      ids,
      jobs,
      generation: token.generation,
      settle: async (status = "committed") => {
        pending.resolve(/** @type {Result} */ (/** @type {unknown} */ ({ outcome: { operation: kind, status } })));
        await new Promise((resolve) => setImmediate(resolve));
      },
    });
    return pending.promise;
  };
  const cells = {
    persistedResults: { current: /** @type {Map<string, string>} */ (new Map()) },
    persistenceGeneration: { current: { generation: 0 } },
    persistenceFailureEpoch: { current: 0 },
    clearFailure: { current: /** @type {string | null} */ (null) },
  };
  /** @type {InstanceType<typeof LiveSessionController>} */
  const fakeController = idbDouble({
    write: (/** @type {AnalysisJob[]} */ jobs, /** @type {{ generation: number }} */ token) =>
      issue("write", jobs.map((job) => job.id), token, jobs),
    delete: (/** @type {string[]} */ ids, /** @type {{ generation: number }} */ token) =>
      issue("delete", ids, token),
  });
  return {
    commands,
    cells,
    issues,
    replaced,
    store,
    /** @param {string} id */
    finish: (id) => store.set((jobs) => [...jobs, completedJob(id)]),
    /** @param {string} id */
    remove: (id) => store.set((jobs) => jobs.filter((job) => job.id !== id)),
    log: () => commands.map(({ kind, ids }) => `${kind} ${ids.join()}`),
    subscribe: ({ allowSaves = true, controller = fakeController } = {}) =>
      subscribeLiveSessionPersistence(store, {
        ...cells,
        allowSaves,
        controller,
        describeFailure: (result) => (result.outcome.status === "failed" ? "not saved" : null),
        setIssue: (message) => issues.push(message),
        onKeptForPeers: () => undefined,
        onRestoredReplaced: (count) => replaced.push(count),
      }),
  };
}

/**
 * One file as two rows see it: the restored one and, with `added`, the one that
 * was added again.
 * @param {string} id
 * @param {{ job?: Partial<AnalysisJob>, metadata?: object, metrics?: object }} [changes]
 * @returns {AnalysisJob}
 */
function measuredJob(id, { job = {}, metadata = {}, metrics = {} } = {}) {
  const base = makeAnalysisResult();
  return makeAnalysisJob({
    id,
    fileName: "mix.wav",
    status: "complete",
    result: {
      ...base,
      analyzedAt: `analyzed ${id}`,
      metadata: { ...base.metadata, ...metadata },
      metrics: { ...base.metrics, ...metrics },
    },
    ...job,
  });
}

/**
 * @param {string} id
 * @param {Parameters<typeof measuredJob>[1]} [changes]
 */
function restoredJob(id, changes = {}) {
  return measuredJob(id, {
    ...changes,
    job: { restored: true, createdAt: "2025-12-31T00:00:00.000Z", addedIndex: 2, ...changes.job },
  });
}

/**
 * @param {AnalysisJob[]} restored
 * @param {AnalysisJob[]} added
 */
async function replacements(restored, added) {
  const { planRestoredReplacements } = await import("../../src/audio/session-reconciliation.ts");
  const plan = planRestoredReplacements([...added, ...restored], added);
  return [...plan].map(([addedId, row]) => `${addedId} for ${row.id}`);
}

async function testAnAddedFileTakesOnlyTheRowThatMeasuresTheSame() {
  assert.deepEqual(await replacements([restoredJob("old")], [measuredJob("new")]), ["new for old"]);
  assert.deepEqual(
    await replacements([restoredJob("old")], [measuredJob("new", { metrics: { integratedLufs: -14.001, truePeakDbtp: -2.001 } })]),
    ["new for old"],
    "a difference that no reading shows does not count",
  );

  /** @type {Record<string, Parameters<typeof measuredJob>[1]>} */
  const differences = {
    "file name": { job: { fileName: "Mix.wav" } },
    duration: { metadata: { durationSeconds: 30.5 } },
    "sample rate": { metadata: { sampleRate: 44_100 } },
    "channel count": { metadata: { channelCount: 1 } },
    "integrated loudness": { metrics: { integratedLufs: -14.01 } },
    "valid integrated loudness": { metrics: { integratedValid: false } },
    "true peak": { metrics: { truePeakDbtp: -2.01 } },
    "sample peak": { metrics: { samplePeakDbfs: -2.01 } },
    LRA: { metrics: { loudnessRange: 4.01 } },
    "LRA stability": { metrics: { loudnessRangeUnstable: true } },
  };
  for (const [name, change] of Object.entries(differences)) {
    assert.deepEqual(await replacements([restoredJob("old")], [measuredJob("new", change)]), [], `another ${name}`);
  }
}

async function testRowsThatNeverGiveWayOrTakeAPlace() {
  /** @type {AnalysisProvenance} */
  const unverified = { kind: "unverified-import" };
  /** @type {Record<string, [AnalysisJob, AnalysisJob]>} */
  const pairs = {
    "an unverified restored row": [restoredJob("old", { job: { provenance: unverified } }), measuredJob("new")],
    "a restored import": [restoredJob("old", { job: { imported: true } }), measuredJob("new")],
    "a row another tab owns": [restoredJob("old", { job: { ownedByOtherTab: true } }), measuredJob("new")],
    "a row analyzed here": [measuredJob("old"), measuredJob("new")],
    "an imported result": [restoredJob("old"), measuredJob("new", { job: { imported: true } })],
    "another restored row": [restoredJob("old"), restoredJob("new")],
    "a file without a result": [restoredJob("old"), measuredJob("new", { job: { result: undefined } })],
    "a file that already took a place": [restoredJob("old"), measuredJob("new", { job: { replacedJobId: "older" } })],
  };
  for (const [name, [row, file]] of Object.entries(pairs)) {
    assert.deepEqual(await replacements([row], [file]), [], name);
  }
}

async function testOneAddedFileReplacesOneRestoredRow() {
  const [oldOne, oldTwo] = [restoredJob("old-1"), restoredJob("old-2")];
  const [newOne, newTwo] = [measuredJob("new-1"), measuredJob("new-2")];
  assert.deepEqual(await replacements([oldOne, oldTwo], [newOne]), ["new-1 for old-1"]);
  assert.deepEqual(await replacements([oldOne], [newOne, newTwo]), ["new-1 for old-1"]);
  assert.deepEqual(await replacements([oldOne, oldTwo], [newOne, newTwo]), ["new-1 for old-1", "new-2 for old-2"]);
}

/** Restored rows in the store and marked as saved, as a restore leaves them. */
async function restoredHarness() {
  const harness = await recoveryHarness();
  const names = ["a.wav", "b.wav", "c.wav"];
  const rows = names.map((fileName) => restoredJob(`old ${fileName}`, { job: { fileName } }));
  rows.forEach((row) => harness.cells.persistedResults.current.set(row.id, row.result?.analyzedAt ?? ""));
  harness.store.set(rows);
  return {
    ...harness,
    ids: () => harness.store.getSnapshot().map((job) => job.id),
    /** @param {string} fileName */
    add: (fileName) => harness.store.set((jobs) => [measuredJob(`new ${fileName}`, { job: { fileName, addedIndex: 0 } }), ...jobs]),
  };
}

async function testTheRestoredCopyIsDeletedOnlyAfterTheNewResultIsStored() {
  const { add, commands, ids, log, replaced, store, subscribe } = await restoredHarness();
  subscribe();
  add("b.wav");
  assert.deepEqual(log(), ["write new b.wav"]);
  assert.deepEqual(ids(), ["new b.wav", "old a.wav", "old b.wav", "old c.wav"], "both rows until the save commits");
  assert.equal(commands[0].jobs[0].createdAt, "2025-12-31T00:00:00.000Z", "a reload keeps the row's place in the list");
  assert.equal(commands[0].jobs[0].addedIndex, 2);

  await commands[0].settle();
  assert.deepEqual(log(), ["write new b.wav", "delete old b.wav"]);
  assert.deepEqual(ids(), ["old a.wav", "new b.wav", "old c.wav"], "in the restored row's place");
  const [, row] = store.getSnapshot();
  assert.equal(row.restored, undefined);
  assert.equal(row.result?.analyzedAt, "analyzed new b.wav", "with its own result");
  assert.equal(row.replacedJobId, "old b.wav");
  assert.deepEqual(replaced, [1]);
}

async function testAFailedSaveLeavesTheRestoredCopy() {
  const { add, commands, finish, ids, log, replaced, subscribe } = await restoredHarness();
  subscribe();
  add("a.wav");
  await commands[0].settle("failed");
  assert.deepEqual(log(), ["write new a.wav"], "nothing is deleted");
  assert.deepEqual(ids(), ["new a.wav", "old a.wav", "old b.wav", "old c.wav"]);
  assert.deepEqual(replaced, []);

  finish("other");
  await commands[1].settle("superseded");
  assert.equal(log().length, 2, "a save that was given up deletes nothing either");

  const paused = await restoredHarness();
  paused.subscribe({ allowSaves: false });
  paused.add("a.wav");
  assert.deepEqual(paused.log(), []);
  assert.equal(paused.ids().length, 4, "without saves nothing is replaced");
}

async function testARowThatChangedDuringTheSaveIsLeftAlone() {
  const { add, commands, ids, log, remove, replaced, subscribe } = await restoredHarness();
  subscribe();
  add("a.wav");
  remove("new a.wav");
  await commands[0].settle();
  assert.deepEqual(log(), ["write new a.wav", "delete new a.wav"], "the restored row outlives a new row that was removed");
  assert.deepEqual(ids(), ["old a.wav", "old b.wav", "old c.wav"]);

  add("b.wav");
  remove("old b.wav");
  await commands.at(-2)?.settle();
  assert.deepEqual(ids(), ["new b.wav", "old a.wav", "old c.wav"]);
  assert.deepEqual(replaced, []);

  const again = await restoredHarness();
  again.subscribe();
  again.add("a.wav");
  again.store.set((jobs) => jobs.map((job) =>
    job.id === "new a.wav" && job.result ? { ...job, result: { ...job.result, analyzedAt: "analyzed later" } } : job,
  ));
  await again.commands[0].settle();
  assert.deepEqual(again.log(), ["write new a.wav", "write new a.wav"], "the result that counts is not stored yet");
  await again.commands[1].settle();
  assert.equal(again.log().at(-1), "delete old a.wav");
}

async function testReplacedRowsAreReportedOncePerBatch() {
  const { add, commands, replaced, store, subscribe } = await restoredHarness();
  subscribe();
  store.set((jobs) => [makeAnalysisJob({ id: "running", status: "decoding" }), ...jobs]);
  add("a.wav");
  add("b.wav");
  await commands[0].settle();
  await commands.filter(({ kind }) => kind === "write")[1].settle();
  assert.deepEqual(replaced, [], "not while a file is still running");
  store.set((jobs) => jobs.map((job) => (job.id === "running" ? { ...job, status: "failed" } : job)));
  assert.deepEqual(replaced, [2]);
  add("c.wav");
  await commands.filter(({ kind }) => kind === "write")[2].settle();
  assert.deepEqual(replaced, [2, 1], "the next batch counts from zero");
}

async function testRestoreMarksRowsAnotherTabOwns() {
  const disk = ownershipDisk([storedRow("theirs", "tab-A", OWNERSHIP_CLOCK), storedRow("ours", "tab-B", OWNERSHIP_CLOCK)]);
  await withMockIndexedDb(createMemoryIndexedDb(disk), async () => {
    const outcome = await storeModule.readLiveSessionJobs({
      ownerId: "tab-B", now: OWNERSHIP_CLOCK + 1000, staleAfterMs: STALE_WINDOW_MS,
    });
    assert.ok("jobs" in outcome);
    assert.deepEqual(
      Object.fromEntries(outcome.jobs.map((job) => [job.id, job.ownedByOtherTab])),
      { theirs: true, ours: undefined },
    );
  });
}

async function testAFailedClearKeepsItsWarningThroughLaterSaves() {
  const { cells, commands, finish, issues, remove, subscribe } = await recoveryHarness();
  subscribe();
  // What clearSession leaves behind when its delete fails.
  cells.clearFailure.current = "old results may come back";
  finish("a");
  await commands[0].settle();
  assert.equal(issues.at(-1), "old results may come back");
  remove("a");
  await commands[1].settle();
  assert.equal(issues.at(-1), "old results may come back");

  finish("b");
  await commands[2].settle("failed");
  assert.equal(issues.at(-1), "not saved", "a newer problem shows first");
  finish("c");
  await commands[3].settle();
  assert.equal(issues.at(-1), "old results may come back", "and the older one is still true after it");

  cells.clearFailure.current = null; // a clear that went through
  finish("d");
  await commands[4].settle();
  assert.equal(issues.at(-1), null);
}

async function testFinishesDuringASaveBecomeOneFollowingWrite() {
  const { commands, finish, log, subscribe } = await recoveryHarness();
  subscribe();
  finish("first");
  const during = Array.from({ length: 300 }, (_, index) => `during-${index}`);
  during.forEach(finish);
  assert.deepEqual(log(), ["write first"], "nothing else is saved while a save is in flight");

  await commands[0].settle();
  assert.deepEqual(log(), ["write first", `write ${during.join()}`]);
  finish("last");
  await commands[1].settle();
  await commands[2].settle();
  assert.deepEqual(log().slice(2), ["write last"], "each result is written once");
}

async function testRemovalAroundASave() {
  const { commands, finish, log, remove, subscribe } = await recoveryHarness();
  subscribe();
  finish("a");
  finish("b");
  finish("c");
  remove("b");
  assert.deepEqual(log(), ["write a"], "a result that was never handed over needs no delete");
  remove("a");
  assert.deepEqual(log(), ["write a", "delete a"], "a delete does not wait for the save");

  await commands[0].settle();
  assert.deepEqual(log(), ["write a", "delete a", "write c"]);
  await commands[2].settle();
  remove("c");
  assert.deepEqual(log().slice(3), ["delete c"]);
}

async function testRemovalWinsOverARetryingBatch() {
  const { finish, remove, store, subscribe } = await recoveryHarness();
  /** @type {Set<string>} */
  const disk = new Set();
  /** @type {Deferred<void>} */
  const retryWait = deferred();
  /** @type {string[][]} */
  const attempts = [];
  subscribe({
    controller: new LiveSessionController(
      baseStore({
        write: async (jobs) => {
          attempts.push(jobs.map((job) => job.id));
          if (attempts.length === 2) return failed("write");
          jobs.forEach((job) => disk.add(job.id));
          return committed("write", jobs.length);
        },
        delete: async (ids) => {
          ids.forEach((id) => disk.delete(id));
          return committed("delete", ids.length);
        },
      }),
      { wait: () => retryWait.promise },
    ),
  });
  finish("first");
  ["a", "b", "c"].forEach(finish);
  await waitUntil(() => attempts.length === 2, "the batch to fail once");
  remove("b");
  retryWait.resolve();
  await waitUntil(() => disk.size === 3, "the retry to commit");
  assert.deepEqual(attempts, [["first"], ["a", "b", "c"], ["a", "c"]]);
  assert.deepEqual([...disk], store.getSnapshot().map((job) => job.id));
}

async function testClearDuringASaveKeepsOldResultsOut() {
  const { cells, commands, finish, log, store, subscribe } = await recoveryHarness();
  subscribe();
  finish("old-saving");
  finish("old-waiting");
  // What clearSession does, in its order.
  cells.persistenceGeneration.current = { generation: 1 };
  cells.persistedResults.current.clear();
  store.set([]);
  finish("new");

  await commands[0].settle("superseded");
  assert.deepEqual(log(), ["write old-saving", "write new"]);
  assert.equal(commands[1].generation, 1, "the save carries the generation of the rows it saves");
}

async function testFailedSaveIsRetriedOnlyAfterAChange() {
  const { commands, finish, issues, log, subscribe } = await recoveryHarness();
  subscribe();
  finish("a");
  await commands[0].settle("failed");
  assert.deepEqual(log(), ["write a"], "a failing database is not retried in a loop");
  assert.equal(issues.at(-1), "not saved");

  finish("b");
  finish("c");
  await commands[1].settle("failed");
  assert.deepEqual(log(), ["write a", "write a,b", "write a,b,c"]);
  assert.equal(issues.at(-1), "not saved");
  await commands[2].settle("failed");
  assert.equal(commands.length, 3, "nothing changed during the last attempt");
  assert.equal(issues.at(-1), "not saved", "unsaved results are never left without the warning");

  finish("d");
  await commands[3].settle();
  assert.deepEqual(log().slice(3), ["write a,b,c,d"]);
  assert.equal(issues.at(-1), null);
}

async function testResubscribingDuringASaveHandsOverTheRest() {
  const { commands, finish, log, subscribe } = await recoveryHarness();
  const unsubscribe = subscribe();
  finish("a");
  finish("b");
  unsubscribe();
  assert.deepEqual(log(), ["write a", "write b"], "a page that goes away hands over what is waiting");
  const unsubscribePaused = subscribe({ allowSaves: false });
  finish("c");
  await commands[0].settle();
  await commands[1].settle();
  assert.equal(commands.length, 2, "neither the ended nor the paused subscription saves");
  unsubscribePaused();
  assert.equal(commands.length, 2, "saves that are off stay off at the end");

  const unsubscribeSecond = subscribe();
  unsubscribeSecond();
  subscribe();
  assert.deepEqual(log().slice(2), ["write c"], "a save in flight is not repeated");
  finish("d");
  await commands[2].settle();
  assert.deepEqual(log().slice(3), ["write d"]);
}

async function testInterruptedCountIgnoresFilesAnotherOpenTabIsRunning() {
  const { readInterruptedAnalysisCount } = await import("../../src/session/pending-analysis-count.ts");
  await withFakeBrowser([], async ({ locks, storage }) => {
    const key = "truepeak-pending-analysis-count-v1";
    /**
     * @param {string} ownerId
     * @param {number} count
     */
    const entry = (ownerId, count) =>
      storage.setItem(
        `${key}:${ownerId}`,
        JSON.stringify({ count, ownerId, ownerLock: ownerId, heartbeatMs: Date.now() - 1000 }),
      );
    entry("tab-running", 170);
    entry("tab-closed", 4);
    storage.setItem(key, "3"); // written by the previous release
    locks.held.set(`${OWNER_LOCK_PREFIX}tab-running`, true);

    const interrupted = await readInterruptedAnalysisCount({ ownerId: "tab-new" });
    assert.equal(interrupted.count, 7);
    interrupted.forget();
    assert.equal((await readInterruptedAnalysisCount({ ownerId: "tab-new" })).count, 0);

    locks.held.clear();
    const afterCrash = await readInterruptedAnalysisCount({ ownerId: "tab-new" });
    assert.equal(afterCrash.count, 170, "the running tab's entry survives until that tab is gone");
  });
}

const tests = [
  testClosedTabRowsAreClearedDespiteAFreshHeartbeat,
  testClosedTabRowsAreAdoptedOnRestore,
  testOpenTabRowsAreKeptAndReportedHoweverOldTheirHeartbeat,
  testIdleTabThatHoldsItsLockWritesNothing,
  testTabWithoutALockKeepsRefreshing,
  testRowsStampedBeforeTheLockWasGrantedAreStampedAgain,
  testHeartbeatResumesWithoutTheLockAndStopsWithIt,
  testUnansweredLockQueryKeepsLockStampedRows,
  testDuplicatedTabCannotAdoptThenClearTheOriginalsRows,
  testPageInBackForwardCacheKeepsItsRowsForTheStaleWindow,
  testClosingAPageLeavesNoBackForwardMarker,
  testRowsNotVouchedForByALockUseTheHeartbeat,
  testQuarantinedRowIsClearedByTheTabThatSetItAside,
  testRestoreKeepsTheOrderFilesWereAddedIn,
  testRemovingARowAnotherTabOwnsIsReported,
  testFinishesDuringASaveBecomeOneFollowingWrite,
  testRemovalAroundASave,
  testRemovalWinsOverARetryingBatch,
  testClearDuringASaveKeepsOldResultsOut,
  testFailedSaveIsRetriedOnlyAfterAChange,
  testResubscribingDuringASaveHandsOverTheRest,
  testInterruptedCountIgnoresFilesAnotherOpenTabIsRunning,
  testAnAddedFileTakesOnlyTheRowThatMeasuresTheSame,
  testRowsThatNeverGiveWayOrTakeAPlace,
  testOneAddedFileReplacesOneRestoredRow,
  testTheRestoredCopyIsDeletedOnlyAfterTheNewResultIsStored,
  testAFailedSaveLeavesTheRestoredCopy,
  testARowThatChangedDuringTheSaveIsLeftAlone,
  testReplacedRowsAreReportedOncePerBatch,
  testRestoreMarksRowsAnotherTabOwns,
  testAFailedClearKeepsItsWarningThroughLaterSaves,
  testStoreDistinguishesUnavailableAndEmpty,
  testBlockedOpenClosesALateSuccessfulConnection,
  testOwnedConnectionClosesOnVersionChange,
  testStorePersistsUnverifiedProvenance,
  testFreshDatabaseMigratesAndRestoresEmpty,
  testV1ToV2MigrationPreservesValidAndQuarantinesInvalid,
  testBoundedRestoreStopsAtLimitNewestFirst,
  testRestoreQuarantinesARecordRejectedByTheRealNormalizer,
  testForeignLiveRecordIsProtected,
  testAccidentalCloseRecoverySurfacesOwnRows,
  testForeignLiveInvalidRecordIsLeftInPlace,
  testCrashedTabRecordIsAdopted,
  testLegacyRecordIsRestorableAndMigrated,
  testHeartbeatRefreshesOnlyOwnRows,
  testRestoreRefreshesOwnRowHeartbeats,
  testClearAlsoEmptiesQuarantine,
  testDuplicateTabSessionStorageResolvesDistinctOwnerIds,
  testDuplicateTabClearDoesNotDeleteOriginalsRows,
  testPlainReloadStillRestoresOwnRowsAfterNonceChanges,
  testClearOrdersAfterInflightWriteAndRejectsOldToken,
  testRetryDoesNotNeedAnotherJobsChange,
  testClearCancelsAScheduledOldRetry,
  testNewerIntentDisplacesAnOlderRetryForTheSameJob,
  testUnavailableIsNotSuccessOrRetriedByDefault,
  testClearRequiresAConfirmedCommit,
  testNewGenerationWriteWaitsForClearRetries,
];

for (const scenario of tests) {
  test(scenario.name, scenario);
}
