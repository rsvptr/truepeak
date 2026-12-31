import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
import { makeDecodedAudioTransfer } from "./lib/job-fixtures.mjs";

register("./alias-loader.mjs", import.meta.url);

const { AnalysisScheduler, recordLaneTransportFault, subscribeLaneAdmission } = await import(
  "../../src/analysis/analysis-scheduler.ts"
);
const { LaneReservations } = await import(
  "../../src/analysis/lane-reservations.ts"
);
const { runAnalysisJob } = await import("../../src/analysis/run-analysis-job.ts");
const { createCountingSemaphore } = await import("../../src/audio/decode-window.ts");
const { JobStore, throttleJobStore } = await import("../../src/analysis/job-store.ts");
const {
  DEFAULT_DECODE_BUDGET,
  LARGE_MEMORY_DECODE_BUDGET,
  checkedDecodedBytes,
  classifyReservationContention,
  conservativeDecodePeakBytes,
  decodePeakResidentBytes,
  resolveAdaptiveDecodeBudget,
  resolveDecodeBudget,
} = await import("../../src/audio/decode-budget.ts");
const { reserveDecodedAsset, resolveAggregatePeakBytes, resolveLaneLimit } = await import(
  "../../src/hooks/use-truepeak-analyzer.ts"
);

/** @typedef {import("../../src/types/audio.ts").AnalysisJob} AnalysisJob */
/** @typedef {import("../../src/types/audio.ts").JobStatus} JobStatus */
/** @typedef {import("../../src/analysis/scheduler-types.ts").JobResourcePlan} JobResourcePlan */
/** @typedef {import("../../src/analysis/scheduler-types.ts").LaneLease} LaneLease */
/** @typedef {import("../../src/analysis/scheduler-types.ts").WorkerLane} WorkerLane */
/** @typedef {import("../../src/analysis/scheduler-types.ts").AnalysisSchedulerContext} AnalysisSchedulerContext */
/** @typedef {ReturnType<typeof harness>} SchedulerHarness */

/**
 * @template T
 * @param {T} current
 * @returns {{ current: T }}
 */
function cell(current) {
  return { current };
}

/**
 * @param {string} id
 * @returns {AnalysisJob}
 */
function queuedJob(id) {
  return {
    id,
    fileName: `${id}.wav`,
    mimeType: "audio/wav",
    status: "queued",
    createdAt: "2026-09-04T00:00:00.000Z",
    progressPercent: 0,
    progressLabel: "Queued",
  };
}

/**
 * @param {number} id
 * @param {LaneLease | null} [lease]
 * @returns {WorkerLane}
 */
function lane(id, lease = null) {
  return {
    id,
    decoder: null,
    analyzer: null,
    workerEpoch: 0,
    leaseGeneration: lease?.generation ?? 0,
    lease,
    retireAfterRelease: false,
    failureStreak: 0,
  };
}

/**
 * @param {AnalysisJob[]} jobs
 * @param {{
 *   laneLimit?: number,
 *   circuitOpen?: boolean,
 *   run?: (subject: SchedulerHarness, lane: WorkerLane, lease: LaneLease) => void | Promise<void>,
 *   aggregatePeakBytes?: number,
 *   decodeBudget?: import("../../src/audio/decode-budget.ts").DecodeBudget,
 *   browserFirst?: boolean,
 * }} [options]
 */
function harness(jobs, {
  laneLimit = 2,
  circuitOpen = false,
  run,
  aggregatePeakBytes = Number.MAX_SAFE_INTEGER,
  decodeBudget = DEFAULT_DECODE_BUDGET,
  browserFirst = false,
} = {}) {
  const jobStore = new JobStore(jobs);
  /** @type {{ current: Map<string, File> }} */
  const files = cell(new Map(jobs.map((job) => [
    job.id,
    new File([new Uint8Array([0])], job.fileName, { type: job.mimeType }),
  ])));
  /** @type {{ current: Map<string, JobResourcePlan> }} */
  const resourcePlans = cell(new Map(jobs.map((job) => [job.id, { kind: "unknown" }])));
  /** @type {{ current: WorkerLane[] }} */
  const lanes = cell([]);
  /** @type {{ current: Map<string, WorkerLane> }} */
  const laneByJob = cell(new Map());
  /** @type {{ current: string | null }} */
  const heavyJobActive = cell(null);
  const reservedPeakBytes = cell(0);
  /** @type {{ lane: WorkerLane, lease: LaneLease }[]} */
  const runCalls = [];
  /** @type {number[]} */
  const disposed = [];
  /** @type {Map<string, number>} */
  const tokens = new Map();
  // The real release path, so a change to releaseLane is visible here.
  const reservations = new LaneReservations({
    lanes,
    laneByJob,
    heavyJobActive,
    reservedPeakBytes,
    aggregatePeakBytes: cell(aggregatePeakBytes),
    terminateLaneWorkers: () => {},
    scheduleIdleLaneTeardown: () => {},
  });
  /** @type {AnalysisSchedulerContext} */
  const context = {
    jobStore,
    workspaceOpen: cell(true),
    settings: cell({
      allowCompatibilityDecoder: true,
      analysisBlocked: false,
      analysisMode: "measure-only",
      decodePreference: "auto",
      target: null,
    }),
    workerCircuitOpen: cell(circuitOpen),
    lanes,
    laneLimit: cell(laneLimit),
    laneSequence: cell(0),
    files,
    resourcePlans,
    preparingPlanCount: cell(0),
    heavyFileBytes: cell(256 * 1024 * 1024),
    decodeBudget: cell(decodeBudget),
    reservations,
    transport: {
      attach: () => null,
      dispose: (idleLane) => {
        disposed.push(idleLane.id);
        const index = lanes.current.indexOf(idleLane);
        if (index >= 0) lanes.current.splice(index, 1);
      },
      run: async (activeLane, lease) => {
        runCalls.push({ lane: activeLane, lease });
        if (run) {
          await run(subject, activeLane, lease);
        }
      },
    },
    prepareResourcePlan: async () => {},
    updateJob: (jobId, updater) => {
      jobStore.set((current) => current.map((job) => (
        job.id === jobId ? updater(job) : job
      )));
    },
    beginJobRun: (jobId) => {
      const token = (tokens.get(jobId) ?? 0) + 1;
      tokens.set(jobId, token);
      return token;
    },
    resolveBrowserFirstRoute: () => browserFirst,
  };
  // Declared after `context` so both can be plain consts; `transport.run` only
  // reads `subject` when the scheduler actually starts a job.
  const subject = {
    context,
    disposed,
    heavyJobActive,
    jobStore,
    laneByJob,
    lanes,
    reservations,
    reservedPeakBytes,
    resourcePlans,
    runCalls,
    scheduler: new AnalysisScheduler(context),
    /** @param {string} jobId */
    invalidateJobRun: (jobId) => {
      tokens.set(jobId, (tokens.get(jobId) ?? 0) + 1);
    },
  };
  return subject;
}

// Write the terminal status the way the hook does, then hand the lane back
// through the production release path.
/**
 * @param {SchedulerHarness} subject
 * @param {string} jobId
 * @param {JobStatus} [status]
 */
function finishRun(subject, jobId, status = "complete") {
  const activeLane = subject.laneByJob.current.get(jobId);
  assert.ok(activeLane?.lease, `${jobId} has an active lease`);
  const lease = activeLane.lease;
  subject.jobStore.set((current) => current.map((job) => (
    job.id === jobId ? { ...job, status } : job
  )));
  subject.reservations.releaseLane(activeLane, lease, status === "complete");
}

// Wire the production admission subscriber the way the hook's effect does, and
// count the scans it triggers so a case can prove a commit did not cause one.
/**
 * @param {SchedulerHarness} subject
 * @returns {{ scans: () => number, stop: () => void }}
 */
function watchAdmission(subject) {
  let scans = 0;
  const stop = subscribeLaneAdmission(subject.jobStore, () => {
    scans += 1;
    subject.scheduler.fillLanes();
  });
  return { scans: () => scans, stop };
}

/**
 * A progress-only commit: the coalesced flush the analyzer drives dozens of
 * times per file, which writes percent and label and leaves status alone.
 *
 * @param {SchedulerHarness} subject
 * @param {string} jobId
 * @param {number} progressPercent
 */
function commitProgress(subject, jobId, progressPercent) {
  subject.jobStore.set((current) => current.map((job) => (
    job.id === jobId
      ? { ...job, progressPercent, progressLabel: `Analyzing ${progressPercent}` }
      : job
  )));
}

test("progress commits never trigger an admission scan", () => {
  const subject = harness([queuedJob("running"), queuedJob("waiting")], { laneLimit: 1 });
  const admission = watchAdmission(subject);
  assert.equal(admission.scans(), 1, "the subscriber scans once when it is installed");
  assert.deepEqual(subject.runCalls.map(({ lease }) => lease.jobId), ["running"]);

  subject.jobStore.set((current) => current.map((job) => (
    job.id === "running" ? { ...job, status: "analyzing" } : job
  )));
  const scansAfterStatus = admission.scans();
  assert.equal(scansAfterStatus, 2, "a status transition still moves the signature");

  for (let index = 1; index <= 25; index += 1) {
    commitProgress(subject, "running", index / 100);
  }
  assert.equal(admission.scans(), scansAfterStatus, "25 progress commits caused no scan");
  assert.equal(subject.runCalls.length, 1);
  admission.stop();
});

test("a released lease admits the next queued job with no store write", () => {
  const subject = harness([queuedJob("holder"), queuedJob("next")], { laneLimit: 1 });
  const admission = watchAdmission(subject);
  assert.deepEqual(subject.runCalls.map(({ lease }) => lease.jobId), ["holder"]);

  finishRun(subject, "holder");
  const beforeAdmission = subject.jobStore.getSnapshot();
  // The call runAnalysisJob makes right after releasing the lane.
  subject.scheduler.fillLanes();
  assert.deepEqual(
    subject.runCalls.map(({ lease }) => lease.jobId),
    ["holder", "next"],
  );
  assert.equal(
    subject.jobStore.getSnapshot(),
    beforeAdmission,
    "admission wrote nothing to the job store",
  );
  admission.stop();
});

test("a retired lane frees its slot for the next queued job", () => {
  const subject = harness([queuedJob("faulty"), queuedJob("follower")], { laneLimit: 1 });
  const admission = watchAdmission(subject);
  const busyLane = subject.laneByJob.current.get("faulty");
  assert.ok(busyLane, "the first job holds a lane");
  recordLaneTransportFault(busyLane);
  recordLaneTransportFault(busyLane);
  assert.equal(recordLaneTransportFault(busyLane), true);

  finishRun(subject, "faulty", "failed");
  assert.equal(subject.lanes.current.length, 0, "the retired lane is removed on release");
  const beforeAdmission = subject.jobStore.getSnapshot();
  subject.scheduler.fillLanes();
  assert.deepEqual(
    subject.runCalls.map(({ lease }) => lease.jobId),
    ["faulty", "follower"],
  );
  assert.equal(subject.lanes.current.length, 1, "the follower runs on a fresh lane");
  assert.equal(subject.jobStore.getSnapshot(), beforeAdmission);
  admission.stop();
});

test("raising the lane limit admits a waiting job with no store write", () => {
  const subject = harness([queuedJob("first"), queuedJob("second")], { laneLimit: 1 });
  const admission = watchAdmission(subject);
  assert.deepEqual(subject.runCalls.map(({ lease }) => lease.jobId), ["first"]);

  const beforeAdmission = subject.jobStore.getSnapshot();
  // What the lane-budget effect does when the parallel preference changes.
  subject.context.laneLimit.current = 2;
  subject.scheduler.fillLanes();
  assert.deepEqual(
    subject.runCalls.map(({ lease }) => lease.jobId),
    ["first", "second"],
  );
  assert.equal(subject.jobStore.getSnapshot(), beforeAdmission);
  admission.stop();
});

test("resuming the worker circuit admits a paused row with no status change", () => {
  const subject = harness([queuedJob("paused")], { circuitOpen: true });
  const admission = watchAdmission(subject);
  assert.equal(subject.runCalls.length, 0, "an open circuit admits nothing");

  // openWorkerCircuit writes the paused label; the row's status is untouched, so
  // the admission signature does not move and no scan runs.
  const scansBeforePause = admission.scans();
  subject.jobStore.set((current) => current.map((job) => (
    { ...job, progressLabel: "Paused: analysis stopped" }
  )));
  assert.equal(admission.scans(), scansBeforePause, "pausing caused no scan");

  // resumeWorkerCircuit clears the flag and the label, then scans explicitly.
  subject.context.workerCircuitOpen.current = false;
  subject.jobStore.set((current) => current.map((job) => (
    { ...job, progressLabel: "Queued" }
  )));
  assert.equal(admission.scans(), scansBeforePause, "clearing the label caused no scan");
  assert.equal(subject.runCalls.length, 0, "the signature alone never resumes the queue");

  subject.scheduler.fillLanes();
  assert.deepEqual(subject.runCalls.map(({ lease }) => lease.jobId), ["paused"]);
  admission.stop();
});

test("unblocking analysis admits through a re-subscribed scan", () => {
  const subject = harness([queuedJob("blocked")]);
  subject.context.settings.current.analysisBlocked = true;
  const blocked = watchAdmission(subject);
  assert.equal(subject.runCalls.length, 0, "a blocked workspace admits nothing");
  blocked.stop();

  // analysisBlocked is a dependency of the hook's effect, so flipping it tears
  // the subscription down and installs a fresh one, which scans on arrival.
  subject.context.settings.current.analysisBlocked = false;
  const unblocked = watchAdmission(subject);
  assert.deepEqual(subject.runCalls.map(({ lease }) => lease.jobId), ["blocked"]);
  unblocked.stop();
});

test("a retried row is re-admitted through the admission signature alone", () => {
  const subject = harness([queuedJob("retried")]);
  const admission = watchAdmission(subject);
  finishRun(subject, "retried", "failed");
  const scansAfterFailure = admission.scans();
  assert.equal(subject.runCalls.length, 1);

  // retryJob mints a new run token, clears the plan and requeues the row.
  subject.invalidateJobRun("retried");
  subject.resourcePlans.current.set("retried", { kind: "unknown" });
  subject.jobStore.set((current) => current.map((job) => (
    { ...job, status: "queued", progressPercent: 0, progressLabel: "Queued" }
  )));
  assert.ok(admission.scans() > scansAfterFailure, "requeueing moved the signature");
  assert.deepEqual(
    subject.runCalls.map(({ lease }) => lease.jobId),
    ["retried", "retried"],
  );
  admission.stop();
});

test("cancel during decode is not re-admitted", () => {
  const subject = harness([queuedJob("cancel-mid-decode")]);
  subject.scheduler.fillLanes();
  assert.equal(subject.runCalls.length, 1);
  subject.jobStore.set((current) => current.map((job) => ({
    ...job,
    status: "canceled",
    progressPercent: 1,
    progressLabel: "Canceled",
  })));
  finishRun(subject, "cancel-mid-decode", "canceled");
  subject.scheduler.fillLanes();
  assert.equal(subject.runCalls.length, 1);
});

test("an escalated decoder-busy plan waits for drain and reruns alone", () => {
  const subject = harness([queuedJob("running"), queuedJob("requeued")]);
  subject.resourcePlans.current.set("requeued", {
    kind: "escalated",
    reservationPeakBytes: 1024,
    exclusive: true,
    route: "compatibility-only",
    decodedBytes: null,
    sourceMetadata: null,
    escalations: 1,
  });
  subject.scheduler.fillLanes();
  assert.deepEqual(subject.runCalls.map(({ lease }) => lease.jobId), ["running"]);
  finishRun(subject, "running");
  subject.scheduler.fillLanes();
  assert.deepEqual(
    subject.runCalls.map(({ lease }) => lease.jobId),
    ["running", "requeued"],
  );
  assert.equal(subject.runCalls[1].lease.reservation.exclusive, true);
});

test("three transport faults retire a lane and an explicit reopen resumes intake", () => {
  const brokenLane = lane(0);
  assert.equal(recordLaneTransportFault(brokenLane), false);
  assert.equal(recordLaneTransportFault(brokenLane), false);
  assert.equal(recordLaneTransportFault(brokenLane), true);
  assert.equal(brokenLane.retireAfterRelease, true);

  const subject = harness([queuedJob("after-reopen")], { circuitOpen: true });
  subject.scheduler.fillLanes();
  assert.equal(subject.runCalls.length, 0);
  subject.context.workerCircuitOpen.current = false;
  subject.scheduler.fillLanes();
  assert.equal(subject.runCalls.length, 1);
});

test("a lower lane limit disposes idle lanes and lets busy lanes finish", () => {
  const subject = harness([], { laneLimit: 2 });
  /** @type {LaneLease} */
  const firstLease = {
    laneId: 0,
    generation: 1,
    jobId: "busy-a",
    runToken: 1,
    reservation: {
      peakBytes: 1,
      exclusive: false,
      released: false,
    },
    browserAbortController: new AbortController(),
  };
  /** @type {LaneLease} */
  const secondLease = {
    ...firstLease,
    laneId: 1,
    jobId: "busy-b",
    browserAbortController: new AbortController(),
  };
  subject.lanes.current.push(lane(0, firstLease), lane(1, secondLease), lane(2));
  subject.scheduler.fillLanes();
  assert.deepEqual(subject.disposed, [2]);
  assert.equal(subject.lanes.current.length, 2);

  subject.context.laneLimit.current = 1;
  subject.scheduler.fillLanes();
  assert.equal(subject.lanes.current.length, 2);
  subject.lanes.current[1].lease = null;
  subject.scheduler.fillLanes();
  assert.equal(subject.lanes.current.length, 1);
  assert.deepEqual(subject.disposed, [2, 1]);
});

test("three queued jobs against a limit of two admit exactly two at a time", () => {
  const subject = harness(
    [queuedJob("limit-a"), queuedJob("limit-b"), queuedJob("limit-c")],
    { laneLimit: 2 },
  );
  subject.scheduler.fillLanes();
  assert.deepEqual(
    subject.runCalls.map(({ lease }) => lease.jobId),
    ["limit-a", "limit-b"],
  );
  assert.equal(subject.lanes.current.length, 2);

  // A second scan with every lane busy admits nothing more.
  subject.scheduler.fillLanes();
  assert.equal(subject.runCalls.length, 2);

  finishRun(subject, "limit-a");
  subject.scheduler.fillLanes();
  assert.deepEqual(
    subject.runCalls.map(({ lease }) => lease.jobId),
    ["limit-a", "limit-b", "limit-c"],
  );
  assert.equal(subject.lanes.current.length, 2);
});

test("a job cancelled while queued is never admitted", () => {
  const subject = harness([queuedJob("canceled-early"), queuedJob("follower")]);
  // Cancelled before any lane was acquired, so there is no lease to interrupt:
  // the scheduler must simply never pick the row up.
  subject.jobStore.set((current) => current.map((job) => (
    job.id === "canceled-early"
      ? { ...job, status: "canceled", progressPercent: 1, progressLabel: "Canceled" }
      : job
  )));
  subject.scheduler.fillLanes();
  assert.deepEqual(
    subject.runCalls.map(({ lease }) => lease.jobId),
    ["follower"],
  );
  assert.equal(subject.laneByJob.current.has("canceled-early"), false);

  finishRun(subject, "follower");
  subject.scheduler.fillLanes();
  assert.deepEqual(
    subject.runCalls.map(({ lease }) => lease.jobId),
    ["follower"],
  );
});

test("a transport failure is terminal and a user retry is admitted under a new run token", () => {
  // A transport failure is terminal: runJob writes "failed" and releases the
  // lane, and the scheduler does not requeue it. Only a user retry (which
  // clears the plan and mints a new run token) puts the row back in the queue.
  const subject = harness([queuedJob("transport-fault")], {
    run: (target, activeLane, lease) => {
      target.jobStore.set((current) => current.map((job) => (
        job.id === lease.jobId
          ? { ...job, status: "failed", progressPercent: 1, progressLabel: "Failed" }
          : job
      )));
      target.reservations.releaseLane(activeLane, lease, false);
    },
  });
  subject.scheduler.fillLanes();
  assert.equal(subject.runCalls.length, 1);
  const firstLease = subject.runCalls[0].lease;
  assert.equal(subject.reservedPeakBytes.current, 0, "the failed run released its reservation");
  assert.equal(subject.laneByJob.current.has("transport-fault"), false);

  subject.scheduler.fillLanes();
  assert.equal(subject.runCalls.length, 1, "a failed job is not requeued on its own");

  subject.invalidateJobRun("transport-fault");
  subject.resourcePlans.current.set("transport-fault", { kind: "unknown" });
  subject.jobStore.set((current) => current.map((job) => (
    { ...job, status: "queued", progressPercent: 0, progressLabel: "Queued", error: undefined }
  )));
  subject.scheduler.fillLanes();
  assert.equal(subject.runCalls.length, 2);
  const retryLease = subject.runCalls[1].lease;
  assert.ok(
    retryLease.runToken > firstLease.runToken,
    "the retry runs under a new run token",
  );
  assert.notEqual(retryLease, firstLease);
});

test("a worker-route job passes through decoding before analyzing", async () => {
  // A-01: on the worker-first route the row must reach "decoding" before the
  // decoder posts progress. Every decoder progress sample carries that status
  // and the coalescer drops samples whose status differs from the row's, so a
  // missing checkpoint hides the whole decode behind "reading".
  /** @type {AnalysisJob} */
  let row = {
    ...queuedJob("worker-route"),
    status: "queued",
  };
  /** @type {{ status: JobStatus, progressPercent: number, progressLabel: string }[]} */
  const checkpoints = [];
  /** @type {LaneLease} */
  const workerLease = {
    laneId: 0,
    generation: 1,
    jobId: "worker-route",
    runToken: 1,
    reservation: {
      peakBytes: 1,
      exclusive: false,
      released: false,
    },
    browserAbortController: new AbortController(),
  };
  const workerLane = lane(0, workerLease);
  let statusDuringDecode = null;
  await runAnalysisJob(
    {
      files: cell(new Map([[
        "worker-route",
        new File([new Uint8Array([0])], "worker-route.wav", { type: "audio/wav" }),
      ]])),
      resourcePlans: cell(new Map([["worker-route", { kind: "unknown" }]])),
      decodeBudget: cell(DEFAULT_DECODE_BUDGET),
      heavyFileBytes: cell(256 * 1024 * 1024),
      browserDecodeWindow: cell({
        available: 1,
        capacity: 1,
        pending: 0,
        acquire: async () => () => {},
        setCapacity: () => {},
      }),
      settings: cell({
        allowCompatibilityDecoder: true,
        analysisBlocked: false,
        analysisMode: "measure-only",
        decodePreference: "auto",
        target: null,
      }),
      updateJobIfRunCurrent: (jobId, runToken, updater) => {
        row = updater(row);
        checkpoints.push({
          status: row.status,
          progressPercent: row.progressPercent,
          progressLabel: row.progressLabel,
        });
      },
      isJobRunCurrent: () => true,
      releaseLane: () => {},
      fillLanes: () => {},
      startBrowserDecodeHeartbeat: () => 0,
      growLeasePeakReservation: () => {},
      decodeInWorker: async () => {
        statusDuringDecode = row.status;
        return {
          asset: makeDecodedAudioTransfer(),
          usage: {
            sourceBytes: 1,
            decodedBytes: 0,
            outputBytes: null,
            channelCount: 0,
            frameCount: 0,
            elapsedMs: 0,
          },
        };
      },
      analyzeInWorker: async () => undefined,
      validateDecodedAssetForLease: () => {},
      resolveBrowserFirstRoute: () => false,
      normalizeDecodeFailure: (message) => message,
      isWorkerTransportError: () => false,
      isCancellationReason: () => false,
    },
    workerLane,
    workerLease,
    null,
    "measure-only",
    "auto",
  );

  assert.deepEqual(
    checkpoints.map((checkpoint) => checkpoint.status),
    ["reading", "decoding", "analyzing", "complete"],
  );
  assert.equal(
    statusDuringDecode,
    "decoding",
    "decoder progress samples are matched against a decoding row",
  );
  const decodingCheckpoint = checkpoints.find(
    (checkpoint) => checkpoint.status === "decoding",
  );
  assert.ok(
    decodingCheckpoint != null &&
      decodingCheckpoint.progressPercent >= 0.03 &&
      decodingCheckpoint.progressPercent <= 0.84,
    "the decoding checkpoint sits inside the decoder progress range",
  );
});

// ---------------------------------------------------------------------------
// What a finished decode may cost against what its lease holds. These cases run
// the real runAnalysisJob, LaneReservations and reserveDecodedAsset; only the
// decoders are stand-ins.

const PLANNED_FRAMES = 48_000;
const WAV_HEADER_BYTES = 44;

/**
 * One file under test next to a "busy" job that holds another lane until
 * `finishBusy` is called.
 *
 * @param {object} options
 * @param {"browser" | "compatibility" | "native"} options.route the first route
 * @param {number} options.decodedFrames what the decoders really produce
 * @param {boolean} [options.browserFails]
 */
function besideBusyLane({ route, decodedFrames, browserFails = false }) {
  const browserFirst = route === "browser";
  /** @type {(result: import("../../src/analysis/scheduler-types.ts").DecodedWorkerResult) => void} */
  let releaseBusy = () => {};
  /** @type {string[]} */
  const statuses = [];
  /** @type {{ reservedPeakBytes: number, exclusive: boolean }[]} */
  const analyzed = [];
  const decodes = { browser: 0, worker: 0 };
  /**
   * @param {number} frameCount
   * @returns {import("../../src/analysis/scheduler-types.ts").DecodedWorkerResult}
   */
  const workerResult = (frameCount) => {
    const decodedBytes = checkedDecodedBytes(frameCount, 2);
    return {
      asset: makeDecodedAudioTransfer({
        frameCount,
        channelCount: 2,
        sampleRate: 48_000,
        durationSeconds: frameCount / 48_000,
        channelBuffers: [new ArrayBuffer(decodedBytes / 2), new ArrayBuffer(decodedBytes / 2)],
      }),
      usage: {
        sourceBytes: 1,
        decodedBytes,
        outputBytes: route === "native" ? null : decodedBytes + WAV_HEADER_BYTES,
        channelCount: 2,
        frameCount,
        elapsedMs: 1,
      },
    };
  };
  class FakeOfflineAudioContext {
    async decodeAudioData() {
      decodes.browser += 1;
      if (browserFails) throw new Error("Unable to decode audio data");
      return {
        numberOfChannels: 2,
        length: decodedFrames,
        sampleRate: 48_000,
        duration: decodedFrames / 48_000,
        getChannelData: () => new Float32Array(decodedFrames),
      };
    }
  }
  const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      setTimeout,
      clearTimeout,
      clearInterval,
      OfflineAudioContext: FakeOfflineAudioContext,
    },
  });

  const subject = harness([queuedJob("busy"), queuedJob("file")], {
    laneLimit: 2,
    browserFirst,
    run: (target, activeLane, lease) => {
      const { context, jobStore, laneByJob, reservations } = target;
      /** @param {string} jobId @param {number} runToken */
      const isJobRunCurrent = (jobId, runToken) =>
        laneByJob.current.get(jobId)?.lease?.runToken === runToken;
      return runAnalysisJob(
        {
          files: context.files,
          resourcePlans: context.resourcePlans,
          decodeBudget: context.decodeBudget,
          heavyFileBytes: context.heavyFileBytes,
          browserDecodeWindow: cell(createCountingSemaphore(2)),
          settings: context.settings,
          updateJobIfRunCurrent: (jobId, runToken, updater) => {
            if (!isJobRunCurrent(jobId, runToken)) return;
            context.updateJob(jobId, updater);
            if (jobId === "file") {
              statuses.push(
                jobStore.getSnapshot().find((job) => job.id === jobId)?.status ?? "missing",
              );
            }
          },
          isJobRunCurrent,
          releaseLane: reservations.releaseLane,
          fillLanes: target.scheduler.fillLanes,
          startBrowserDecodeHeartbeat: () => 0,
          growLeasePeakReservation: reservations.growLeasePeakReservation,
          decodeInWorker: async (_lane, { jobId }) => {
            if (jobId === "busy") {
              return new Promise((resolve) => {
                releaseBusy = resolve;
              });
            }
            decodes.worker += 1;
            return workerResult(decodedFrames);
          },
          analyzeInWorker: async (_lane, { jobId, reservation }) => {
            if (jobId === "file") {
              analyzed.push({
                reservedPeakBytes: target.reservedPeakBytes.current,
                exclusive: reservation.exclusive,
              });
            }
            return undefined;
          },
          validateDecodedAssetForLease: (validatedLane, validatedLease, asset, usage, byBrowser) =>
            reserveDecodedAsset(
              reservations,
              context.decodeBudget.current,
              validatedLane,
              validatedLease,
              asset,
              usage,
              byBrowser,
            ),
          resolveBrowserFirstRoute: () => browserFirst && lease.jobId === "file",
          normalizeDecodeFailure: (message) => message,
          isWorkerTransportError: () => false,
          isCancellationReason: () => false,
        },
        activeLane,
        lease,
        null,
        "measure-only",
        "auto",
      );
    },
  });
  for (const id of ["busy", "file"]) {
    subject.resourcePlans.current.set(
      id,
      knownStereoPlan(PLANNED_FRAMES, 48_000, route === "native"),
    );
  }
  subject.scheduler.fillLanes();

  return {
    analyzed,
    decodes,
    statuses,
    subject,
    /** @param {JobStatus} status */
    reaches: async (status) => {
      for (let turn = 0; turn < 400 && statuses.at(-1) !== status; turn += 1) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      assert.equal(statuses.at(-1), status);
    },
    finishBusy: async () => {
      releaseBusy(workerResult(PLANNED_FRAMES));
      await new Promise((resolve) => setImmediate(resolve));
    },
    restoreWindow: () => {
      if (windowDescriptor) {
        Object.defineProperty(globalThis, "window", windowDescriptor);
      } else {
        Reflect.deleteProperty(globalThis, "window");
      }
    },
  };
}

const plannedBytes = checkedDecodedBytes(PLANNED_FRAMES, 2);
const plannedBrowserPeak = decodePeakResidentBytes("browser", plannedBytes);
const conservativePeak = conservativeDecodePeakBytes(DEFAULT_DECODE_BUDGET);

test("a file the browser cannot decode is decoded once and beside other files", async () => {
  const run = besideBusyLane({
    route: "browser",
    decodedFrames: PLANNED_FRAMES,
    browserFails: true,
  });
  try {
    await run.reaches("complete");
    assert.ok(run.subject.laneByJob.current.has("busy"), "the other lane was busy throughout");
    assert.deepEqual(run.decodes, { browser: 1, worker: 1 });
    assert.ok(!run.statuses.includes("queued"), "it never went back to the queue");
    assert.equal(run.subject.resourcePlans.current.get("file")?.kind, "known");
    assert.equal(run.analyzed.length, 1);
    assert.equal(run.analyzed[0].exclusive, false);
    assert.ok(
      run.analyzed[0].reservedPeakBytes >=
        plannedBrowserPeak +
          decodePeakResidentBytes(
            "compatibility-worker",
            plannedBytes,
            plannedBytes + WAV_HEADER_BYTES,
            1,
          ),
      "the aggregate held the larger decoder peak next to the busy lane",
    );
  } finally {
    await run.finishBusy();
    run.restoreWindow();
  }
  assert.equal(run.subject.reservedPeakBytes.current, 0, "every reservation was released");
});

for (const { label, options, pinnedRoute } of /** @type {const} */ ([
  {
    label: "browser",
    options: { route: "browser", browserFails: false },
    pinnedRoute: "browser-only",
  },
  {
    label: "compatibility",
    options: { route: "compatibility", browserFails: false },
    pinnedRoute: "compatibility-only",
  },
  {
    label: "compatibility after a failed browser decode",
    options: { route: "browser", browserFails: true },
    pinnedRoute: "compatibility-only",
  },
])) {
  test(`a header that lies about its size still waits to run alone: ${label}`, async () => {
    const run = besideBusyLane({ ...options, decodedFrames: PLANNED_FRAMES * 2 });
    try {
      await run.reaches("queued");
      assert.equal(run.analyzed.length, 0, "nothing is measured beside the busy lane");
      const plan = run.subject.resourcePlans.current.get("file");
      assert.ok(plan?.kind === "escalated");
      assert.equal(plan.route, pinnedRoute);
      assert.equal(plan.exclusive, true);
      assert.equal(plan.reservationPeakBytes, conservativePeak);

      await run.finishBusy();
      await run.reaches("complete");
      assert.deepEqual(run.analyzed, [
        { reservedPeakBytes: conservativePeak, exclusive: true },
      ]);
      assert.equal(run.subject.reservedPeakBytes.current, 0);
    } finally {
      run.restoreWindow();
    }
  });
}

test("a header that lies about its size on the native route reserves what it really used", async () => {
  // The native parser holds one copy, so it is admitted with room for two and
  // only a header off by more than that needs more. It does not run alone, but
  // the batch total has to include it.
  const run = besideBusyLane({ route: "native", decodedFrames: PLANNED_FRAMES * 3 });
  try {
    await run.reaches("complete");
    assert.deepEqual(run.analyzed, [
      {
        reservedPeakBytes: plannedBrowserPeak + checkedDecodedBytes(PLANNED_FRAMES * 3, 2),
        exclusive: false,
      },
    ]);
  } finally {
    await run.finishBusy();
    run.restoreWindow();
  }
  assert.equal(run.subject.reservedPeakBytes.current, 0);
});

// ---------------------------------------------------------------------------
// Large-tier batch aggregate. Raising the per-file tier to 1.5 GiB must not
// raise the batch-wide reservation cap on capable devices: it stays at the
// value the former 1 GiB tier produced, while a single 13:33 stereo 192 kHz
// FLAC (156,057,600 frames) still fits alone on every route.

/**
 * @template T
 * @param {number | null} deviceMemory
 * @param {boolean} coarsePointer
 * @param {() => T} operation
 * @returns {T}
 */
function onDevice(deviceMemory, coarsePointer, operation) {
  const navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { deviceMemory: deviceMemory ?? undefined, hardwareConcurrency: 12 },
  });
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { matchMedia: () => ({ matches: coarsePointer }) },
  });
  try {
    return operation();
  } finally {
    if (navigatorDescriptor) {
      Object.defineProperty(globalThis, "navigator", navigatorDescriptor);
    } else {
      Reflect.deleteProperty(globalThis, "navigator");
    }
    if (windowDescriptor) {
      Object.defineProperty(globalThis, "window", windowDescriptor);
    } else {
      Reflect.deleteProperty(globalThis, "window");
    }
  }
}

const MiB = 1024 * 1024;
const largeTier = resolveAdaptiveDecodeBudget(8, false);
const formerLargeTier = resolveDecodeBudget({
  ...LARGE_MEMORY_DECODE_BUDGET,
  maxSourceBytes: 1024 * MiB,
  maxDecodedBytes: 1024 * MiB,
  maxOutputBytes: 1025 * MiB,
});
const formerCapableAggregate = 2 * conservativeDecodePeakBytes(formerLargeTier);
const capableAggregate = onDevice(8, false, () => resolveAggregatePeakBytes(largeTier));
const capableLanes = onDevice(8, false, () => resolveLaneLimit("auto"));
const longFlacFrames = 156_057_600;
const longFlacDecodedBytes = checkedDecodedBytes(longFlacFrames, 2);

/**
 * @param {number} frameCount
 * @param {number} sampleRate
 * @param {boolean} [trustedNative]
 * @returns {JobResourcePlan}
 */
function knownStereoPlan(frameCount, sampleRate, trustedNative = false) {
  return {
    kind: "known",
    decodedBytes: checkedDecodedBytes(frameCount, 2),
    trustedNative,
    sourceMetadata: {
      sampleRate,
      channelCount: 2,
      frameCount,
      durationSeconds: frameCount / sampleRate,
      label: "FLAC STREAMINFO",
      frameCountExact: true,
    },
  };
}

/**
 * Admits `count` identical jobs on a capable device (6 lanes, large tier,
 * resolved aggregate) through the real scheduler.
 *
 * @param {number} count
 * @param {JobResourcePlan} plan
 * @param {{ browserFirst?: boolean, fileSizeBytes?: number }} [options]
 */
function capableBatch(count, plan, { browserFirst = true, fileSizeBytes = 640 * MiB } = {}) {
  const jobs = Array.from({ length: count }, (_, index) => queuedJob(`large-${index}`));
  const subject = harness(jobs, {
    laneLimit: capableLanes,
    aggregatePeakBytes: capableAggregate,
    decodeBudget: largeTier,
    browserFirst,
  });
  for (const job of jobs) {
    subject.resourcePlans.current.set(job.id, plan);
    // Only size, name and type are read on admission, so a stand-in avoids
    // allocating a real 640 MiB file.
    subject.context.files.current.set(job.id, /** @type {File} */ (/** @type {unknown} */ ({
      name: job.fileName,
      type: job.mimeType,
      size: fileSizeBytes,
    })));
  }
  subject.scheduler.fillLanes();
  return subject;
}

test("the capable large-tier aggregate stays at the former 1 GiB tier value", () => {
  assert.equal(formerCapableAggregate, 8196 * MiB);
  assert.equal(capableAggregate, formerCapableAggregate);
  assert.equal(capableLanes, 6);
  // A fine pointer with no memory signal resolves the same tier and cap.
  assert.equal(
    onDevice(null, false, () =>
      resolveAggregatePeakBytes(resolveAdaptiveDecodeBudget(null, false))),
    formerCapableAggregate,
  );
  // Constrained devices keep one conservative default-tier peak.
  assert.equal(
    onDevice(4, true, () =>
      resolveAggregatePeakBytes(resolveAdaptiveDecodeBudget(4, true))),
    conservativeDecodePeakBytes(DEFAULT_DECODE_BUDGET),
  );
});

test("one 156,057,600-frame stereo FLAC is admitted alone on every route", () => {
  assert.equal(longFlacDecodedBytes, 1_248_460_800);
  const browser = capableBatch(1, knownStereoPlan(longFlacFrames, 192_000));
  assert.equal(browser.runCalls.length, 1);
  assert.equal(browser.reservedPeakBytes.current, 2 * longFlacDecodedBytes);

  const native = capableBatch(1, knownStereoPlan(longFlacFrames, 192_000, true), {
    browserFirst: false,
  });
  assert.equal(native.runCalls.length, 1);
  assert.equal(native.reservedPeakBytes.current, 2 * longFlacDecodedBytes);

  const compatibility = capableBatch(1, knownStereoPlan(longFlacFrames, 192_000), {
    browserFirst: false,
  });
  assert.equal(compatibility.runCalls.length, 1);
  assert.equal(compatibility.runCalls[0].lease.reservation.exclusive, true);
  assert.ok(compatibility.reservedPeakBytes.current <= capableAggregate);

  // A failed probe, or a post-decode escalation, takes the full conservative
  // peak. That still fits an otherwise empty batch, so it waits and runs alone
  // instead of failing as permanently over budget.
  const unknown = capableBatch(1, { kind: "unknown" });
  assert.equal(unknown.runCalls.length, 1);
  assert.equal(
    classifyReservationContention(conservativeDecodePeakBytes(largeTier), capableAggregate),
    "retryable",
  );
});

test("four such FLACs never reserve more than the former aggregate", () => {
  const browser = capableBatch(4, knownStereoPlan(longFlacFrames, 192_000));
  assert.equal(browser.runCalls.length, 3, "three fit the capped aggregate at once");
  assert.equal(browser.reservedPeakBytes.current, 3 * 2 * longFlacDecodedBytes);
  assert.ok(browser.reservedPeakBytes.current <= formerCapableAggregate);
  finishRun(browser, "large-0");
  browser.scheduler.fillLanes();
  assert.equal(browser.runCalls.length, 4, "the fourth is admitted once one finishes");
  assert.ok(browser.reservedPeakBytes.current <= formerCapableAggregate);

  const native = capableBatch(4, knownStereoPlan(longFlacFrames, 192_000, true), {
    browserFirst: false,
  });
  assert.equal(native.runCalls.length, 3);
  assert.ok(native.reservedPeakBytes.current <= formerCapableAggregate);

  // On the compatibility route each one drains the batch and runs alone.
  const compatibility = capableBatch(4, knownStereoPlan(longFlacFrames, 192_000), {
    browserFirst: false,
  });
  assert.equal(compatibility.runCalls.length, 1);
});

test("small known-footprint files still fill every capable lane", () => {
  const cdQuality = capableBatch(6, knownStereoPlan(4 * 60 * 44_100, 44_100), {
    fileSizeBytes: 24 * MiB,
  });
  assert.equal(cdQuality.runCalls.length, 6);
  const hiRes = capableBatch(6, knownStereoPlan(4 * 60 * 192_000, 192_000), {
    fileSizeBytes: 160 * MiB,
  });
  assert.equal(hiRes.runCalls.length, 6);
  assert.ok(hiRes.reservedPeakBytes.current <= capableAggregate);
});

// ---------------------------------------------------------------------------
// The job store as React sees it.

/**
 * A throttled view on a fake clock, with the ids each notification showed.
 *
 * @param {import("node:test").TestContext} t
 */
function watchedView(t) {
  let now = 1000;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(performance, "now", () => now);
  const store = new JobStore();
  const view = throttleJobStore(store, 100);
  /** @type {string[]} */
  const shown = [];
  const listener = () => shown.push(view.getSnapshot().map((job) => job.id).join(","));
  return {
    store,
    view,
    shown,
    listener,
    unsubscribe: view.subscribe(listener),
    /** @param {string} id */
    add: (id) => store.set((current) => [...current, queuedJob(id)]),
    /** @param {number} ms */
    wait: (ms) => {
      now += ms;
      t.mock.timers.tick(ms);
    },
  };
}

test("the job view shows the first change at once and a burst together", (t) => {
  const { store, view, shown, add, wait } = watchedView(t);
  add("a");
  assert.deepEqual(shown, ["a"], "the first change does not wait");

  add("b");
  wait(40);
  add("c");
  add("d");
  assert.deepEqual(shown, ["a"]);
  assert.deepEqual(view.getSnapshot().map((job) => job.id), ["a"], "a render sees what was announced");
  wait(59);
  assert.deepEqual(shown, ["a"], "nothing more shows before the interval is over");
  wait(1);
  assert.deepEqual(shown, ["a", "a,b,c,d"], "the burst shows once, with its last state");
  assert.equal(view.getSnapshot(), store.getSnapshot());

  wait(500);
  assert.equal(shown.length, 2, "a quiet store causes no render");
  add("e");
  assert.equal(shown.at(-1), "a,b,c,d,e", "after a pause the next change is immediate again");
});

test("the job view never drops the last change of a long run", (t) => {
  const { store, view, shown, add, wait } = watchedView(t);
  for (let index = 0; index < 200; index += 1) {
    add(`job-${index}`);
    wait(7);
  }
  wait(100);
  assert.equal(view.getSnapshot(), store.getSnapshot());
  assert.equal(view.getSnapshot().length, 200);
  assert.ok(shown.length <= 16, `1.4 s of changes caused ${shown.length} renders`);
});

test("flushing the job view shows a user's change at once and only once", (t) => {
  const { view, shown, add, wait } = watchedView(t);
  add("a");
  add("b");
  view.flush();
  assert.deepEqual(shown, ["a", "a,b"]);
  view.flush();
  wait(500);
  assert.deepEqual(shown, ["a", "a,b"], "the pending timer went with it");
  add("c");
  add("d");
  wait(100);
  assert.deepEqual(shown, ["a", "a,b", "a,b,c", "a,b,c,d"]);
});

test("an unmounted job view stops, and a remounted one starts from the current jobs", (t) => {
  const { store, view, shown, listener, unsubscribe, add, wait } = watchedView(t);
  add("a");
  add("b");
  unsubscribe();
  wait(500);
  add("c");
  assert.deepEqual(shown, ["a"], "neither the pending timer nor a new change reaches it");

  // React compares the snapshot right after it subscribes, so it must be current.
  view.subscribe(listener);
  assert.equal(view.getSnapshot(), store.getSnapshot());
  wait(500);
  add("d");
  assert.deepEqual(shown, ["a", "a,b,c,d"]);
});
