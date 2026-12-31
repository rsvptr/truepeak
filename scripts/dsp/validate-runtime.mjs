// Focused resource-safety contract checks for decode budgets and bounded folder
// traversal. Wired into package.json as the test:runtime script.
//
// Run: npm run test:runtime
import assert from "node:assert/strict";
import { register } from "node:module";
import { performance } from "node:perf_hooks";
import test from "node:test";
import {
  makeAnalysisJob,
  makeAnalysisResult,
  makeAudioMetadata,
  makeChannelLayout,
  makeMetrics,
} from "./lib/job-fixtures.mjs";
import { encodeAiff, encodeFlacHeader, encodeWav, silentChannels } from "./lib/fixtures.mjs";
import { mp3Heads } from "./lib/mp3-heads.mjs";

register("./alias-loader.mjs", import.meta.url);

const { formatTargetLufs } = await import("../../src/components/preset-taxonomy.tsx");
const {
  COMPATIBILITY_WAV_HEADER_ALLOWANCE_BYTES,
  DEFAULT_DECODE_BUDGET,
  DecodeResourceError,
  HARD_DECODE_LIMITS,
  LARGE_MEMORY_DECODE_BUDGET,
  MAX_DECODE_CHANNELS,
  assertDecodedFootprint,
  assertSourceWithinBudget,
  checkedDecodedBytes,
  checkedResourceByteSum,
  classifyReservationContention,
  conservativeDecodePeakBytes,
  declaredDecodeCorroboratedByFileSize,
  decodePeakResidentBytes,
  decodeFailureDetails,
  growDecodePeakReservation,
  inspectAudioContainer,
  planLaneAdmission,
  planProbedDecodeFootprint,
  resolveAdaptiveDecodeBudget,
  resolveDecodeBudget,
  throwIfAborted,
  validateDecodeProbeMetadata,
  validatePlanarChannels,
} = await import("../../src/audio/decode-budget.ts");
const {
  collectDroppedFiles,
  describeDropSkips,
} = await import("../../src/lib/dropped-files.ts");
const {
  decodeAudioFileInBrowser,
  isBrowserDecodeDrainTimeout,
  startsWithMissingMp3Data,
  waitForBrowserDecodeDrain,
} = await import("../../src/audio/browser-decode.ts");
const { parseWavBuffer } = await import("../../src/audio/wav.ts");
const { isSupportedAudioFile } = await import("../../src/lib/audio-intake.ts");
const { getJobErrorDisplay } = await import("../../src/lib/job-ui.ts");
const {
  createCountingSemaphore,
} = await import("../../src/audio/decode-window.ts");
const {
  completedHistoryFingerprint,
  normalizeDecodeFailure,
  resolveAggregatePeakBytes,
  resolveBrowserFirstRoute,
  resolveHeavyFileBytes,
} = await import("../../src/hooks/use-truepeak-analyzer.ts");

/** @typedef {import("../../src/types/audio.ts").AnalysisJob} AnalysisJob */
/** @typedef {import("../../src/audio/decode-budget-core.ts").AudioContainerPreflight} AudioContainerPreflight */

/**
 * @param {AudioContainerPreflight | null} preflight
 * @param {string} label
 * @returns {AudioContainerPreflight}
 */
function requirePreflight(preflight, label) {
  if (!preflight) {
    throw new Error(`${label} fixture did not preflight.`);
  }
  return preflight;
}

/**
 * @param {string} name
 * @param {unknown} condition
 * @param {string | null | undefined} [detail]
 */
function ok(name, condition, detail = "") {
  test(name, () => {
    assert.ok(condition, detail ?? undefined);
  });
}

/**
 * @template T
 * @param {number} deviceMemory
 * @param {boolean} coarsePointer
 * @param {() => T} operation
 * @returns {T}
 */
function withDeviceEnvironment(deviceMemory, coarsePointer, operation) {
  const navigatorDescriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { deviceMemory },
  });
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      matchMedia: () => ({ matches: coarsePointer }),
    },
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

/**
 * @param {string} name
 * @param {string} code
 * @param {() => unknown} operation
 */
function throwsCode(name, code, operation) {
  try {
    operation();
    ok(name, false);
  } catch (error) {
    ok(name, error instanceof DecodeResourceError && error.code === code);
  }
}

/**
 * @param {DataView} view
 * @param {number} offset
 * @param {string} value
 */
function writeAscii(view, offset, value) {
  for (let index = 0; index < value.length; index += 1) {
    view.setUint8(offset + index, value.charCodeAt(index));
  }
}

// The drag-and-drop DOM types (FileSystemEntry, FileList, DataTransfer) cannot
// be constructed under Node and their `filesystem` back-reference is circular,
// so each factory below builds the members collectDroppedFiles actually reads
// and states the DOM type it stands in for at one cast.

/**
 * @param {string} name
 * @param {File} file
 * @returns {FileSystemFileEntry}
 */
function fileEntry(name, file) {
  return /** @type {FileSystemFileEntry} */ (/** @type {unknown} */ ({
    isFile: true,
    isDirectory: false,
    name,
    fullPath: `/${name}`,
    filesystem: {},
    /** @param {(file: File) => void} success */
    file(success) {
      queueMicrotask(() => success(file));
    },
  }));
}

/**
 * @param {string} name
 * @param {FileSystemEntry[][]} pages
 * @param {{ neverSettles?: boolean }} [options]
 * @returns {{ entry: FileSystemDirectoryEntry, state: { readCalls: number } }}
 */
function directoryEntry(name, pages, options = {}) {
  let pageIndex = 0;
  const state = { readCalls: 0 };
  return {
    entry: /** @type {FileSystemDirectoryEntry} */ (/** @type {unknown} */ ({
      isFile: false,
      isDirectory: true,
      name,
      fullPath: `/${name}`,
      filesystem: {},
      createReader() {
        return {
          /** @param {(entries: FileSystemEntry[]) => void} success */
          readEntries(success) {
            state.readCalls += 1;
            if (options.neverSettles) return;
            const page = pages[pageIndex] ?? [];
            pageIndex += 1;
            queueMicrotask(() => success(page));
          },
        };
      },
    })),
    state,
  };
}

/**
 * @param {File[]} files
 * @returns {FileList}
 */
function mockFileList(files) {
  return /** @type {FileList} */ (/** @type {unknown} */ ({
    ...files,
    length: files.length,
    /** @param {number} index */
    item(index) {
      return files[index] ?? null;
    },
  }));
}

/**
 * @param {FileSystemEntry} entry
 * @param {File[]} [flatFiles]
 * @returns {DataTransfer}
 */
function dataTransferForEntry(entry, flatFiles = []) {
  return /** @type {DataTransfer} */ (/** @type {unknown} */ ({
    files: mockFileList(flatFiles),
    items: {
      0: {
        kind: "file",
        type: "",
        webkitGetAsEntry: () => entry,
      },
      length: 1,
    },
  }));
}

console.log("\nTSX loader and analyzer helper contracts");
ok(
  "the loader imports the preset taxonomy TSX module",
  formatTargetLufs(-14) === "-14 LUFS",
  formatTargetLufs(-14),
);

const oneMiB = 1024 * 1024;
const constrainedHeavyBytes = withDeviceEnvironment(4, false, resolveHeavyFileBytes);
const capableHeavyBytes = withDeviceEnvironment(8, false, resolveHeavyFileBytes);
ok(
  "constrained devices lower the heavy-file threshold",
  constrainedHeavyBytes === 96 * oneMiB,
  `${constrainedHeavyBytes / oneMiB} MiB`,
);
ok(
  "capable devices retain the desktop heavy-file threshold",
  capableHeavyBytes === 256 * oneMiB,
  `${capableHeavyBytes / oneMiB} MiB`,
);

const conservativeRoutePeak = conservativeDecodePeakBytes(DEFAULT_DECODE_BUDGET);
const constrainedHelperAggregate = withDeviceEnvironment(4, false, () =>
  resolveAggregatePeakBytes(DEFAULT_DECODE_BUDGET));
const capableHelperAggregate = withDeviceEnvironment(8, false, () =>
  resolveAggregatePeakBytes(DEFAULT_DECODE_BUDGET));
ok(
  "constrained devices admit one conservative decode route",
  constrainedHelperAggregate === conservativeRoutePeak,
  `${constrainedHelperAggregate} bytes`,
);
ok(
  "capable devices admit two conservative decode routes",
  capableHelperAggregate === conservativeRoutePeak * 2,
  `${capableHelperAggregate} bytes`,
);

ok(
  "a bare decode failure gets actionable copy",
  normalizeDecodeFailure("Decode failed").includes(
    "Check that it plays in another app",
  ),
);
ok(
  "analysis-stage corruption gets actionable copy",
  normalizeDecodeFailure("Non-finite sample at frame 3").includes(
    "audio data was empty or corrupt",
  ),
);
ok(
  "auto keeps compressed browser decoding available when a probe falls back",
  resolveBrowserFirstRoute("auto", "bounded.mp3", "audio/mpeg", true, false, null) &&
    resolveBrowserFirstRoute("auto", "opaque.mp3", "audio/mpeg", false, false, null),
);
ok(
  "auto keeps trusted WAV and AIFF sources on their native route",
  !resolveBrowserFirstRoute("auto", "layout.wav", "audio/wav", true, true, null) &&
    !resolveBrowserFirstRoute("auto", "layout.aiff", "audio/aiff", true, true, null),
);
ok(
  "unrelated failures pass through unchanged",
  normalizeDecodeFailure("synthetic failure") === "synthetic failure",
);

ok(
  "supported audio MIME types are accepted",
  isSupportedAudioFile(new File([], "untitled.bin", { type: "audio/x-custom" })),
);
ok(
  "known extensions are accepted without a MIME type",
  isSupportedAudioFile(new File([], "master.FLAC", { type: "" })),
);
ok(
  "unrelated dropped files are rejected",
  !isSupportedAudioFile(new File([], "notes.txt", { type: "text/plain" })),
);

const fingerprintJob = makeAnalysisJob({
  id: "history-1",
  fileName: "history.wav",
  status: "complete",
  result: makeAnalysisResult({
    analyzedAt: "2026-09-04T00:00:00.000Z",
    analysisMode: "measure-only",
    target: null,
    metrics: makeMetrics({
      integratedLufs: -14,
      integratedValid: true,
      truePeakDbtp: -1.25,
      loudnessRange: 3.5,
    }),
    metadata: makeAudioMetadata({
      sampleRate: 48_000,
      channelLayout: makeChannelLayout({ name: "Stereo" }),
      decoderLabel: "WAV parser",
    }),
  }),
});
const fingerprintResult = fingerprintJob.result ?? makeAnalysisResult();
const completedFingerprint = completedHistoryFingerprint([fingerprintJob]);
ok(
  "history fingerprints ignore unfinished jobs",
  completedHistoryFingerprint([
    fingerprintJob,
    makeAnalysisJob({ id: "queued", fileName: "queued.wav" }),
  ]) === completedFingerprint,
);
ok(
  "history fingerprints change with completed result data",
  completedHistoryFingerprint([
    {
      ...fingerprintJob,
      result: {
        ...fingerprintResult,
        metrics: { ...fingerprintResult.metrics, truePeakDbtp: -0.5 },
      },
    },
  ]) !== completedFingerprint,
);

console.log("\nDecode arithmetic and hard ceilings");
ok("checked decoded bytes use planar float32 size", checkedDecodedBytes(100, 2) === 800);
throwsCode("unsafe multiplication fails closed", "decoded-budget-exceeded", () =>
  checkedDecodedBytes(Number.MAX_SAFE_INTEGER, 2));
throwsCode("more than 32 channels is rejected", "channel-limit-exceeded", () =>
  assertDecodedFootprint(
    { frameCount: 1, channelCount: MAX_DECODE_CHANNELS + 1, sampleRate: 48000 },
    DEFAULT_DECODE_BUDGET,
  ));
throwsCode("source-byte cap is enforced", "source-budget-exceeded", () =>
  assertSourceWithinBudget(DEFAULT_DECODE_BUDGET.maxSourceBytes + 1, DEFAULT_DECODE_BUDGET));

const attemptedUnboundedBudget = resolveDecodeBudget({
  ...DEFAULT_DECODE_BUDGET,
  maxChannels: 999,
  maxDecodedBytes: Number.MAX_SAFE_INTEGER,
  maxOutputBytes: Number.MAX_SAFE_INTEGER,
});
ok("caller budgets cannot raise the 32-channel ceiling", attemptedUnboundedBudget.maxChannels === 32);
ok(
  "caller budgets are clamped to absolute byte ceilings",
  attemptedUnboundedBudget.maxDecodedBytes < Number.MAX_SAFE_INTEGER &&
    attemptedUnboundedBudget.maxOutputBytes < Number.MAX_SAFE_INTEGER,
);

const goodChannels = [new Float32Array(16), new Float32Array(16)];
ok(
  "matching planar output validates",
  validatePlanarChannels(
    goodChannels,
    { frameCount: 16, channelCount: 2, sampleRate: 48000 },
    DEFAULT_DECODE_BUDGET,
  ).decodedBytes === 128,
);
throwsCode("mismatched channel frames fail closed", "invalid-metadata", () =>
  validatePlanarChannels(
    [new Float32Array(16), new Float32Array(15)],
    { frameCount: 16, channelCount: 2, sampleRate: 48000 },
    DEFAULT_DECODE_BUDGET,
  ));

const timedController = new AbortController();
timedController.abort(new DecodeResourceError("time-limit-exceeded", "timed out"));
throwsCode("abort checkpoints preserve timeout causes", "time-limit-exceeded", () =>
  throwIfAborted(timedController.signal));
ok(
  "structured failure details preserve stable codes",
  decodeFailureDetails(new DecodeResourceError("decoder-busy", "busy", true)).code ===
    "decoder-busy",
);

console.log("\nPeak residency and aggregate admission");
ok(
  "native worker peak counts one planar PCM residency",
  decodePeakResidentBytes("native-worker", 1_000) === 1_000,
);
ok(
  "browser peak counts AudioBuffer plus planar copy",
  decodePeakResidentBytes("browser", 1_000) === 2_000,
);
ok(
  "compatibility peak counts source, two float-WAV copies, and planar PCM",
  decodePeakResidentBytes("compatibility-worker", 1_000, 1_100, 250) === 3_450,
);
throwsCode("peak byte addition fails closed on overflow", "decoded-budget-exceeded", () =>
  checkedResourceByteSum([Number.MAX_SAFE_INTEGER, 1]));

const conservativePeak = conservativeDecodePeakBytes(DEFAULT_DECODE_BUDGET);
ok(
  "conservative admission covers the larger browser/compatibility route",
  conservativePeak ===
    Math.max(
      DEFAULT_DECODE_BUDGET.maxDecodedBytes * 2,
      DEFAULT_DECODE_BUDGET.maxSourceBytes +
        DEFAULT_DECODE_BUDGET.maxDecodedBytes +
        DEFAULT_DECODE_BUDGET.maxOutputBytes * 2,
    ),
);
ok(
  "exclusive fallback can atomically grow a native reservation",
  growDecodePeakReservation(1_000, 1_000, conservativePeak, conservativePeak) ===
    conservativePeak,
);
throwsCode(
  "fallback growth fails before admission when another reservation consumes capacity",
  "decoded-budget-exceeded",
  () => growDecodePeakReservation(2_000, 1_000, conservativePeak, conservativePeak),
);
throwsCode(
  "aggregate admission rejects a route beyond the cap",
  "decoded-budget-exceeded",
  () => growDecodePeakReservation(conservativePeak, 0, 1, conservativePeak),
);

/** @type {(value: unknown) => void} */
let finishDecode = () => {};
const unabortableDecode = new Promise((resolve) => {
  finishDecode = resolve;
});
const browserCancel = new AbortController();
let wrapperSettled = false;
const drainedCancellation = waitForBrowserDecodeDrain(
  unabortableDecode,
  browserCancel.signal,
).finally(() => {
  wrapperSettled = true;
});
browserCancel.abort(new DecodeResourceError("cancelled", "test cancellation"));
await new Promise((resolve) => setTimeout(resolve, 0));
ok("browser cancellation does not release before decodeAudioData drains", !wrapperSettled);
finishDecode({ numberOfChannels: 2 });
let drainedCode = null;
try {
  await drainedCancellation;
} catch (error) {
  drainedCode = error instanceof DecodeResourceError ? error.code : null;
}
ok("drained browser decode then reports cancellation", wrapperSettled && drainedCode === "cancelled");

// A decodeAudioData promise that never settles (a documented WebKit/Blink
// failure mode) must not park the drain wrapper forever: once the signal has
// aborted, a bounded grace abandons the zombie decode so its window slot can be
// reclaimed instead of deadlocking every later browser decode (finding [3]). A
// short grace keeps the check fast.
{
  const neverSettles = new Promise(() => {});
  const zombieSignal = new AbortController();
  /** @type {unknown} */
  let zombieError = null;
  const zombieWait = waitForBrowserDecodeDrain(
    neverSettles,
    zombieSignal.signal,
    40,
  ).catch((error) => {
    zombieError = error;
  });
  const graceStarted = performance.now();
  // Abort AFTER the wrapper has parked on the never-settling decode, so the
  // bounded grace (not the entry guard) is what abandons it.
  zombieSignal.abort(new DecodeResourceError("cancelled", "user canceled"));
  await zombieWait;
  const graceElapsed = performance.now() - graceStarted;
  ok(
    "a never-settling browser decode is abandoned within the post-abort grace",
    isBrowserDecodeDrainTimeout(zombieError) &&
      zombieError instanceof DecodeResourceError &&
      zombieError.code === "time-limit-exceeded" &&
      graceElapsed < 5_000,
  );
}

// A normally-settling decode is unaffected by the grace: it resolves with its
// value and never triggers the drain timeout, even with a small grace set.
{
  const settles = Promise.resolve({ numberOfChannels: 2 });
  const idleSignal = new AbortController();
  let settledValue = null;
  let settleError = null;
  try {
    settledValue = await waitForBrowserDecodeDrain(settles, idleSignal.signal, 40);
  } catch (error) {
    settleError = error;
  }
  ok(
    "a normally-settling decode resolves unaffected by the drain grace",
    settleError === null &&
      settledValue != null &&
      settledValue.numberOfChannels === 2,
  );
}

// The grace only ever arms after an abort: a still-pending decode whose signal
// has not aborted keeps waiting past the grace window without a premature drain
// timeout, then returns its value once it finally settles.
{
  /** @type {(value: unknown) => void} */
  let releasePending = () => {};
  const pending = new Promise((resolve) => {
    releasePending = resolve;
  });
  const patientSignal = new AbortController();
  /** @type {{ value: { numberOfChannels: number } | null, errored: boolean }} */
  const outcome = { value: null, errored: false };
  const patientWait = waitForBrowserDecodeDrain(
    pending,
    patientSignal.signal,
    20,
  ).then(
    (value) => {
      outcome.value = value;
    },
    () => {
      outcome.errored = true;
    },
  );
  await new Promise((resolve) => setTimeout(resolve, 60));
  ok(
    "the drain grace stays disarmed until the signal aborts",
    outcome.errored === false && outcome.value === null,
  );
  releasePending({ numberOfChannels: 1 });
  await patientWait;
  ok(
    "an un-aborted slow decode still returns its value after it settles",
    outcome.errored === false &&
      outcome.value != null &&
      outcome.value.numberOfChannels === 1,
  );
}

// Browser decoding must use an offline context at the probed source rate and
// disclose the decoded PCM rate when the browser still returns another rate.
{
  const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
  // Held on an object so the recorded request reads as its declared type after
  // the decode call below rather than staying narrowed to its initial null.
  /** @type {{ request: { channelCount: number, length: number, sampleRate: number } | null }} */
  const offline = { request: null };
  let realtimeContexts = 0;
  class FakeOfflineAudioContext {
    /**
     * @param {number} channelCount
     * @param {number} length
     * @param {number} sampleRate
     */
    constructor(channelCount, length, sampleRate) {
      offline.request = { channelCount, length, sampleRate };
    }

    async decodeAudioData() {
      return {
        numberOfChannels: 1,
        length: 4,
        sampleRate: 48_000,
        duration: 4 / 48_000,
        getChannelData: () => new Float32Array(4),
      };
    }
  }
  class FakeRealtimeAudioContext {
    constructor() {
      realtimeContexts += 1;
    }
  }
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      AudioContext: FakeRealtimeAudioContext,
      OfflineAudioContext: FakeOfflineAudioContext,
      setTimeout,
      clearTimeout,
    },
  });
  try {
    const browserAsset = await decodeAudioFileInBrowser(
      new File([new Uint8Array(4)], "rate-check.mp3", { type: "audio/mpeg" }),
      undefined,
      new ArrayBuffer(4),
      {
        sourceMetadata: {
          sampleRate: 44_100,
          channelCount: 1,
          frameCount: 4,
          durationSeconds: 4 / 44_100,
          codecName: "MP3",
        },
      },
    );
    ok(
      "browser decode requests an OfflineAudioContext at the probed source rate",
      offline.request?.sampleRate === 44_100 &&
        offline.request?.channelCount === 1 &&
        realtimeContexts === 0,
    );
    ok(
      "browser decode reports a decoded-rate mismatch and analyzes that PCM rate",
      browserAsset.sampleRate === 48_000 &&
        browserAsset.warnings.some((warning) =>
          warning.includes("48,000 Hz") && warning.includes("44,100 Hz")),
    );
  } finally {
    if (windowDescriptor) {
      Object.defineProperty(globalThis, "window", windowDescriptor);
    } else {
      Reflect.deleteProperty(globalThis, "window");
    }
  }
}

console.log("\nContainer preflight");
const flac = inspectAudioContainer(encodeFlacHeader(48000, 2, 24, 96000));
ok(
  "FLAC STREAMINFO exposes checked footprint metadata",
  flac?.container === "flac" &&
    flac.frameCount === 96000 &&
    flac.channelCount === 2 &&
    !flac.nativeDecodeSafe,
);
const wav = inspectAudioContainer(
  encodeWav({ channels: silentChannels(2, 10), sampleRate: 44100, formatTag: 1 }),
);
ok(
  "WAVE fmt/data expose checked footprint metadata",
  wav?.container === "wav" &&
    wav.frameCount === 10 &&
    wav.sampleRate === 44100 &&
    wav.nativeDecodeSafe,
);
const aiff = inspectAudioContainer(
  encodeAiff({ channels: silentChannels(6, 24000), sampleRate: 48000, bitsPerSample: 24 }),
);
ok(
  "AIFF COMM exposes checked footprint metadata",
  aiff?.container === "aiff" &&
    aiff.frameCount === 24000 &&
    aiff.channelCount === 6 &&
    aiff.nativeDecodeSafe,
);
ok("truncated known metadata returns no optimistic estimate", inspectAudioContainer(new ArrayBuffer(11)) === null);

// The preflight must never authorize less than a decode will actually allocate.
// decodePcmToPlanar strides by channelCount * (bitsPerSample / 8) and never
// reads blockAlign, but blockAlign is an untrusted uint16 from `fmt `, so a file
// declaring an inflated one used to under-report the footprint by that ratio and
// the parser then committed the real, far larger buffers before validation ran.
/**
 * @param {number} payloadBytes
 * @param {number} blockAlign
 * @param {number} bitsPerSample
 * @param {number} channelCount
 */
function encodeHostileBlockAlignWave(payloadBytes, blockAlign, bitsPerSample, channelCount) {
  const buffer = new ArrayBuffer(44 + payloadBytes);
  const view = new DataView(buffer);
  writeAscii(view, 0, "RIFF");
  view.setUint32(4, buffer.byteLength - 8, true);
  writeAscii(view, 8, "WAVE");
  writeAscii(view, 12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, channelCount, true);
  view.setUint32(24, 48000, true);
  view.setUint32(28, 48000, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);
  writeAscii(view, 36, "data");
  view.setUint32(40, payloadBytes, true);
  return buffer;
}

// Moderate inflation: the OLD code returned a positive but 16x-too-small frame
// count here, so this case pins the under-reporting itself rather than the
// incidental "frameCount <= 0 -> null" rejection the extreme case trips.
{
  const payloadBytes = 8192;
  const hostile = inspectAudioContainer(encodeHostileBlockAlignWave(payloadBytes, 16, 8, 1));
  ok(
    "a 16x inflated blockAlign cannot under-report the WAVE decode footprint",
    hostile != null && hostile.frameCount === payloadBytes,
    `frameCount ${hostile ? hostile.frameCount : "null"} (parser allocates ${payloadBytes} frames)`,
  );
  ok(
    "a blockAlign inconsistent with channels x depth is still not native-decode safe",
    hostile != null && hostile.nativeDecodeSafe === false,
  );
}
// Extreme inflation, the originally reported case: uint16 max against 8-bit mono.
{
  const payloadBytes = 8192;
  const hostile = inspectAudioContainer(encodeHostileBlockAlignWave(payloadBytes, 65535, 8, 1));
  ok(
    "a uint16-max blockAlign cannot under-report the WAVE decode footprint",
    hostile != null && hostile.frameCount === payloadBytes,
    `frameCount ${hostile ? hostile.frameCount : "null"}`,
  );
}
// Multi-channel: the parser strides by channelCount * (bitDepth / 8), so the
// authorized frame count has to follow that, not the declared blockAlign.
{
  const payloadBytes = 8192;
  const hostile = inspectAudioContainer(encodeHostileBlockAlignWave(payloadBytes, 4096, 16, 2));
  ok(
    "an inflated blockAlign on stereo 16-bit reports the parser's own frame count",
    hostile != null && hostile.frameCount === payloadBytes / 4,
    `frameCount ${hostile ? hostile.frameCount : "null"}, expected ${payloadBytes / 4}`,
  );
}
// A well-formed file must keep the trusted fast path: min(blockAlign, stride)
// has to be a no-op whenever the two agree.
{
  const consistent = inspectAudioContainer(
    encodeWav({ channels: silentChannels(2, 1000), sampleRate: 48000, formatTag: 1 }),
  );
  ok(
    "a consistent blockAlign leaves the reported frame count unchanged",
    consistent != null && consistent.frameCount === 1000 && consistent.nativeDecodeSafe,
    `frameCount ${consistent ? consistent.frameCount : "null"}`,
  );
}

console.log("\nBounded folder traversal");
const firstFile = new File(["a"], "same.wav", { lastModified: 1 });
const secondFile = new File(["b"], "same.wav", { lastModified: 1 });
const pagedDirectory = directoryEntry("album", [
  [fileEntry("disc-1.wav", firstFile)],
  [fileEntry("disc-2.wav", secondFile)],
  [],
]);
const pagedResult = await collectDroppedFiles(
  dataTransferForEntry(pagedDirectory.entry),
  { maxFiles: 2, maxEntries: 10, maxDirectoryPages: 10, deadlineMs: 500 },
);
ok("file cap stops directory reads before another page", pagedDirectory.state.readCalls === 2);
ok(
  "file cap is surfaced as a skip reason",
  pagedResult.files.length === 2 && pagedResult.skipReasons.join() === "file-limit",
);
ok("dropped Files are passed on without copying their bytes", pagedResult.files[0] === firstFile);

const plainFile = new File(["x"], "plain.wav", { lastModified: 2 });
const plainResult = await collectDroppedFiles(
  dataTransferForEntry(fileEntry("plain.wav", plainFile), [plainFile]),
  { maxFiles: 2, maxEntries: 4, deadlineMs: 500 },
);
ok("a dropped plain file is passed on as it is", plainResult.files[0] === plainFile);

const budgetFiles = Array.from({ length: 5 }, (_, index) =>
  fileEntry(`budget-${index}.wav`, new File([String(index)], `budget-${index}.wav`)));
const entryLimitedDirectory = directoryEntry("budget", [budgetFiles, []]);
const entryLimitedResult = await collectDroppedFiles(
  dataTransferForEntry(entryLimitedDirectory.entry),
  { maxFiles: 10, maxEntries: 3, maxDirectoryPages: 10, deadlineMs: 500 },
);
ok(
  "total entry budget stops inside the current page",
  entryLimitedResult.files.length === 2 && entryLimitedResult.skipReasons.join() === "item-limit",
);
ok("entry exhaustion does not request another page", entryLimitedDirectory.state.readCalls === 1);

const hangingDirectory = directoryEntry("hanging", [], { neverSettles: true });
const deadlineStarted = performance.now();
const deadlineResult = await collectDroppedFiles(
  dataTransferForEntry(hangingDirectory.entry),
  { maxFiles: 10, maxEntries: 10, maxDirectoryPages: 10, deadlineMs: 25 },
);
const deadlineElapsed = performance.now() - deadlineStarted;
// Well under the 5 s default, with room for a machine that is busy.
ok("unresponsive directory callbacks are deadline-bounded", deadlineElapsed < 2_500);
ok("deadline exhaustion is surfaced as a skip reason", deadlineResult.skipReasons.join() === "time");
{
  // A timer that fires 0.4 ms before the clock reaches the deadline.
  const realSetTimeout = globalThis.setTimeout;
  let now = 1_000;
  Object.defineProperty(performance, "now", { configurable: true, value: () => now });
  globalThis.setTimeout = /** @type {typeof setTimeout} */ (/** @type {unknown} */ (
    (/** @type {() => void} */ callback, /** @type {number} */ delay) => {
      now += delay - 0.4;
      return realSetTimeout(callback, 0);
    }
  ));
  try {
    const early = await collectDroppedFiles(
      dataTransferForEntry(directoryEntry("slow", [], { neverSettles: true }).entry),
      { maxFiles: 10, maxEntries: 10, maxDirectoryPages: 10, deadlineMs: 25 },
    );
    ok("a timer that fires early still counts as running out of time", early.skipReasons.join() === "time");
  } finally {
    globalThis.setTimeout = realSetTimeout;
    Reflect.deleteProperty(performance, "now");
  }
}

const leaf = fileEntry("leaf.wav", new File(["leaf"], "leaf.wav"));
const inner = directoryEntry("inner", [[leaf], []]);
const outer = directoryEntry("outer", [[inner.entry], []]);
const depthResult = await collectDroppedFiles(
  dataTransferForEntry(outer.entry),
  { maxFiles: 10, maxEntries: 10, maxDepth: 1, maxDirectoryPages: 10, deadlineMs: 500 },
);
ok("directory depth is bounded", depthResult.files.length === 0 && depthResult.skipReasons.join() === "depth");

const unreadableResult = await collectDroppedFiles(
  dataTransferForEntry(
    /** @type {any} */ ({
      isFile: true,
      isDirectory: false,
      name: "locked.wav",
      file: (/** @type {unknown} */ _resolve, /** @type {(error: Error) => void} */ reject) =>
        reject(new Error("NotReadableError")),
    }),
  ),
  { deadlineMs: 500 },
);
for (const [label, result, reason, wording] of /** @type {const} */ ([
  ["file cap", pagedResult, "file-limit", /more than 2,000 files/],
  ["entry budget", entryLimitedResult, "item-limit", /more files and folders than/],
  ["deadline", deadlineResult, "time", /too long to read/],
  ["depth", depthResult, "depth", /more than 12 levels deep/],
  ["unreadable file", unreadableResult, "unreadable", /couldn't be read/],
])) {
  ok(
    `${label}: the notice gives the actual reason`,
    result.skipReasons.join() === reason && wording.test(describeDropSkips(result.skipReasons) ?? ""),
    result.skipReasons.join(),
  );
}
ok("a drop that was read in full has no notice", describeDropSkips(plainResult.skipReasons) === null);

console.log("\nAudio intake");
{
  const { describeSkippedFiles, planAudioIntake } = await import("../../src/lib/audio-intake.ts");
  const audio = (/** @type {string} */ name) => new File(["x"], name, { type: "audio/wav" });
  const paired = Array.from({ length: 700 }, (_, index) => [
    audio(`${index}.wav`),
    new File(["x"], `${index}.wav.asd`),
  ]).flat();
  const library = planAudioIntake(paired, 0);
  ok(
    "sidecar files do not use up the session limit",
    library.accepted.length === 700 && library.unsupported.length === 700 && library.overLimit.length === 0,
    `${library.accepted.length} accepted, ${library.overLimit.length} over`,
  );
  const crowded = planAudioIntake([new File([], "empty.wav"), audio("a.wav"), audio("b.wav")], 999);
  ok(
    "the limit applies to what could be analyzed, in the order added",
    crowded.accepted[0]?.name === "a.wav" && crowded.overLimit[0]?.name === "b.wav",
  );
  ok(
    "each skipped group is named with its reason",
    describeSkippedFiles(crowded) ===
      "Added 1 file. Skipped empty.wav: empty. Skipped b.wav: over the 1,000-file session limit.",
    describeSkippedFiles(crowded) ?? "",
  );
  const mixed = planAudioIntake(
    [audio("a.wav"), new File(["x"], "notes.txt"), new File(["x"], "art.jpg"), new File(["x"], "b.asd")],
    0,
  );
  ok(
    "several skipped files give the first name and a count",
    describeSkippedFiles(mixed) ===
      "Added 1 file. Skipped notes.txt and 2 others: not a supported audio format.",
    describeSkippedFiles(mixed) ?? "",
  );
  const session = planAudioIntake([new File(["{}"], "album.truepeak.json")], 0);
  ok(
    "a dropped session file is pointed to Open session",
    describeSkippedFiles(session) === "album.truepeak.json is a saved session. Use Open session file to load it.",
  );
  ok("nothing skipped, nothing said", describeSkippedFiles(planAudioIntake([audio("a.wav")], 0)) === null);
}

// ---------------------------------------------------------------------------
// Adaptive per-job decode budget tiers. A 24-bit 192 kHz stereo master decodes
// well past the conservative 256 MiB tier (the reported real-world rejection
// was 373,669,696 bytes, about 4 minutes of stereo 192 kHz as float32), so
// devices with memory headroom must resolve the larger tier while constrained
// devices keep the conservative one.
console.log("\n[H] Adaptive decode-budget tiers");

const capableBudget = resolveAdaptiveDecodeBudget(8, false);
const constrainedBudget = resolveAdaptiveDecodeBudget(4, true);
const noSignalDesktopBudget = resolveAdaptiveDecodeBudget(null, false);
const noSignalPhoneBudget = resolveAdaptiveDecodeBudget(null, true);

ok(
  "8 GB devices resolve the large decode tier",
  capableBudget.maxDecodedBytes === LARGE_MEMORY_DECODE_BUDGET.maxDecodedBytes &&
    capableBudget.maxSourceBytes === LARGE_MEMORY_DECODE_BUDGET.maxSourceBytes &&
    capableBudget.maxOutputBytes === LARGE_MEMORY_DECODE_BUDGET.maxOutputBytes,
);
ok(
  "4 GB devices keep the conservative default tier",
  constrainedBudget.maxDecodedBytes === DEFAULT_DECODE_BUDGET.maxDecodedBytes,
);
ok(
  "no memory signal + fine pointer resolves the large tier (matches aggregate rule)",
  noSignalDesktopBudget.maxDecodedBytes === LARGE_MEMORY_DECODE_BUDGET.maxDecodedBytes,
);
ok(
  "no memory signal + coarse pointer keeps the conservative tier",
  noSignalPhoneBudget.maxDecodedBytes === DEFAULT_DECODE_BUDGET.maxDecodedBytes,
);
ok(
  "large tier stays within the hard ceilings",
  LARGE_MEMORY_DECODE_BUDGET.maxDecodedBytes <= HARD_DECODE_LIMITS.maxDecodedBytes &&
    LARGE_MEMORY_DECODE_BUDGET.maxSourceBytes <= HARD_DECODE_LIMITS.maxSourceBytes &&
    LARGE_MEMORY_DECODE_BUDGET.maxOutputBytes <= HARD_DECODE_LIMITS.maxOutputBytes &&
    LARGE_MEMORY_DECODE_BUDGET.maxDecodeMs <= HARD_DECODE_LIMITS.maxDecodeMs,
);

// The exact real-world rejection: 46,708,712 frames x 2 channels x 4 bytes =
// 373,669,696 decoded bytes at 192 kHz (about 4:03). Must pass on the large
// tier and still be rejected on the conservative tier.
const hiResFootprint = {
  frameCount: 46_708_712,
  channelCount: 2,
  sampleRate: 192_000,
};
ok(
  "hi-res 24-bit 192 kHz footprint (373,669,696 bytes) passes the large tier",
  assertDecodedFootprint(hiResFootprint, capableBudget).decodedBytes === 373_669_696,
);
throwsCode(
  "same footprint is still rejected on the conservative tier",
  "decoded-budget-exceeded",
  () => assertDecodedFootprint(hiResFootprint, constrainedBudget),
);

// Eleven minutes of stereo 192 kHz fits the large tier; the tier's own cap
// still rejects an hour-long 192 kHz master rather than allowing unbounded PCM.
ok(
  "11 minutes of stereo 192 kHz fits the large tier",
  assertDecodedFootprint(
    { frameCount: 660 * 192_000, channelCount: 2, sampleRate: 192_000 },
    capableBudget,
  ).decodedBytes <= capableBudget.maxDecodedBytes,
);
// An hour of stereo 192 kHz is 691.2 million frames (about 5.5 GB decoded), so
// the frame ceiling rejects it before the byte ceiling gets a look. Either
// budget code is a correct fail-closed outcome.
try {
  assertDecodedFootprint(
    { frameCount: 3600 * 192_000, channelCount: 2, sampleRate: 192_000 },
    capableBudget,
  );
  ok("an hour of stereo 192 kHz still exceeds the large tier", false);
} catch (error) {
  ok(
    "an hour of stereo 192 kHz still exceeds the large tier",
    error instanceof DecodeResourceError &&
      (error.code === "frame-limit-exceeded" || error.code === "decoded-budget-exceeded"),
  );
}

// The two real-world FLACs refused on the old 1 GiB large tier: 11:51 and
// 13:33 of stereo 192 kHz (136,474,804 and 156,057,600 frames, so 1,091,798,432
// and 1,248,460,800 decoded float32 bytes). Both must pass the large tier and
// still be rejected on the conservative tier.
const longHiResFootprints = [
  { frameCount: 136_474_804, decodedBytes: 1_091_798_432 },
  { frameCount: 156_057_600, decodedBytes: 1_248_460_800 },
];
for (const { frameCount, decodedBytes } of longHiResFootprints) {
  const footprint = { frameCount, channelCount: 2, sampleRate: 192_000 };
  ok(
    `${frameCount.toLocaleString("en-GB")}-frame stereo 192 kHz footprint passes the large tier`,
    assertDecodedFootprint(footprint, capableBudget).decodedBytes === decodedBytes,
  );
  throwsCode(
    `${frameCount.toLocaleString("en-GB")}-frame stereo 192 kHz footprint is still rejected on the conservative tier`,
    "decoded-budget-exceeded",
    () => assertDecodedFootprint(footprint, constrainedBudget),
  );
}

// ---------------------------------------------------------------------------
// Parallel admission. Header-slice preflight must classify large PCM masters
// without reading the whole file, known-footprint FLAC must reserve its exact
// browser-route peak, unknown formats must reserve the conservative peak, and
// the aggregate reservation cap must be what actually governs concurrency.
console.log("\n[I] Parallel admission planning");

/**
 * @param {number} sampleRate
 * @param {number} channelCount
 * @param {number} bitDepth
 * @param {number} frameCount
 */
function wavHeaderSlice(sampleRate, channelCount, bitDepth, frameCount) {
  const blockAlign = channelCount * (bitDepth / 8);
  const dataBytes = frameCount * blockAlign;
  const buffer = new ArrayBuffer(44);
  const view = new DataView(buffer);
  writeAscii(view, 0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeAscii(view, 8, "WAVE");
  writeAscii(view, 12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, channelCount, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitDepth, true);
  writeAscii(view, 36, "data");
  view.setUint32(40, dataBytes, true);
  return { buffer, totalBytes: 44 + dataBytes };
}

// The reported real-world file: 24-bit 192 kHz stereo, 46,708,712 frames.
const hiResFrames = 46_708_712;
const hiResWav = wavHeaderSlice(192_000, 2, 24, hiResFrames);
const hiResSliceMeta = inspectAudioContainer(hiResWav.buffer, hiResWav.totalBytes);
ok(
  "header slice of a 280 MiB PCM WAV classifies with totalBytes",
  hiResSliceMeta != null &&
    hiResSliceMeta.nativeDecodeSafe === true &&
    hiResSliceMeta.frameCount === hiResFrames &&
    hiResSliceMeta.sampleRate === 192_000,
);
ok(
  "the same slice without totalBytes stays unknown (strict whole-buffer rule)",
  inspectAudioContainer(hiResWav.buffer) === null,
);
const clampedWavMetadata = inspectAudioContainer(
  hiResWav.buffer,
  hiResWav.totalBytes - 1_000,
);
ok(
  "plain RIFF preflight clamps an oversized data length like the native parser",
  clampedWavMetadata?.container === "wav" &&
    clampedWavMetadata.frameCount === Math.floor((hiResFrames * 6 - 1_000) / 6),
);
const sentinelWavHeader = hiResWav.buffer.slice(0);
new DataView(sentinelWavHeader).setUint32(40, 0xffffffff, true);
ok(
  "plain RIFF preflight accepts the crashed-recorder data-size sentinel",
  inspectAudioContainer(sentinelWavHeader, hiResWav.totalBytes)?.frameCount === hiResFrames,
);
ok(
  "totalBytes smaller than the supplied buffer is rejected as inconsistent",
  inspectAudioContainer(hiResWav.buffer, 10) === null,
);

const capable = resolveAdaptiveDecodeBudget(8, false);
const aggregateCapable = withDeviceEnvironment(8, false, () =>
  resolveAggregatePeakBytes(capable));
const heavyBytes = 256 * 1024 * 1024;
const hiResDecodedBytes = checkedDecodedBytes(hiResFrames, 2);

const nativeAdmission = planLaneAdmission({
  fileSizeBytes: hiResWav.totalBytes,
  heavyFileBytes: heavyBytes,
  browserFirst: false,
  plan: { kind: "known", decodedBytes: hiResDecodedBytes, trustedNative: true },
  budget: capable,
});
ok(
  "a 280 MiB trusted PCM WAV reserves 2x decoded bytes and is not exclusive",
  nativeAdmission.route === "native-worker" &&
    nativeAdmission.reservationPeakBytes ===
      decodePeakResidentBytes("browser", hiResDecodedBytes) &&
    nativeAdmission.exclusive === false,
);

const flacAdmission = planLaneAdmission({
  fileSizeBytes: 160 * 1024 * 1024,
  heavyFileBytes: heavyBytes,
  browserFirst: true,
  plan: { kind: "known", decodedBytes: hiResDecodedBytes, trustedNative: false },
  budget: capable,
});
ok(
  "known-footprint FLAC reserves its exact browser peak and is not exclusive",
  flacAdmission.route === "browser" &&
    flacAdmission.reservationPeakBytes ===
      decodePeakResidentBytes("browser", hiResDecodedBytes) &&
    flacAdmission.exclusive === false,
);

const mp3Admission = planLaneAdmission({
  fileSizeBytes: 12 * 1024 * 1024,
  heavyFileBytes: heavyBytes,
  browserFirst: true,
  plan: { kind: "unknown" },
  budget: capable,
});
ok(
  "unknown MP3 reserves the conservative peak instead of being exclusive",
  mp3Admission.reservationPeakBytes === conservativeDecodePeakBytes(capable) &&
    mp3Admission.exclusive === false,
);

const stubbedProbeMetadata = {
  sampleRate: 48_000,
  channelCount: 2,
  frameCount: 5 * 60 * 48_000,
  durationSeconds: 5 * 60,
  codecName: "MP3",
};
const probedPlan = planProbedDecodeFootprint(stubbedProbeMetadata, capable);
ok(
  "a bounded compressed probe produces a known decoded footprint",
  probedPlan.kind === "known" &&
    probedPlan.decodedBytes === checkedDecodedBytes(5 * 60 * 48_000, 2),
);
const probedCompatibilityAdmission = planLaneAdmission({
  fileSizeBytes: 5 * 1024 * 1024,
  heavyFileBytes: heavyBytes,
  browserFirst: false,
  plan: probedPlan.kind === "known"
    ? { kind: "known", decodedBytes: probedPlan.decodedBytes, trustedNative: false }
    : { kind: "unknown" },
  budget: capable,
});
ok(
  "known compressed compatibility admission uses source plus three decoded copies",
  probedPlan.kind === "known" &&
    probedCompatibilityAdmission.route === "compatibility-worker" &&
    probedCompatibilityAdmission.reservationPeakBytes ===
      5 * 1024 * 1024 +
        probedPlan.decodedBytes +
        (probedPlan.decodedBytes + COMPATIBILITY_WAV_HEADER_ALLOWANCE_BYTES) * 2,
);

const failedProbePlan = planProbedDecodeFootprint(null, capable);
ok(
  "a failed probe falls back to the conservative unknown-footprint plan",
  failedProbePlan.kind === "unknown" &&
    planLaneAdmission({
      fileSizeBytes: 5 * 1024 * 1024,
      heavyFileBytes: heavyBytes,
      browserFirst: false,
      plan: failedProbePlan,
      budget: capable,
    }).reservationPeakBytes === conservativeDecodePeakBytes(capable),
);
ok(
  "a probe above the frame tier cannot lower admission below conservative",
  planProbedDecodeFootprint(
    {
      sampleRate: 48_000,
      channelCount: 1,
      frameCount: 6_000 * 48_000,
      durationSeconds: 6_000,
      codecName: "Opus",
    },
    DEFAULT_DECODE_BUDGET,
  ).kind === "unknown",
);
throwsCode("probe field validation rejects non-numeric sample rates", "invalid-metadata", () =>
  validateDecodeProbeMetadata(
    { ...stubbedProbeMetadata, sampleRate: "48000" },
    capable,
  ));
throwsCode("probe field validation rejects frame counts below duration", "invalid-metadata", () =>
  validateDecodeProbeMetadata(
    { ...stubbedProbeMetadata, frameCount: stubbedProbeMetadata.frameCount - 1 },
    capable,
  ));

// Real STREAMINFO values from FLACs that were falsely rejected: the preflight
// derives durationSeconds = frameCount / sampleRate, and multiplying back lands
// a hair above the integer count, so a ceil-based coverage check refused them.
const roundTripStreamInfo = [
  { name: "ZZ Top - Legs", sampleRate: 44_100, bitDepth: 16, frameCount: 12_079_284 },
  { name: "Avicii - The Nights", sampleRate: 44_100, bitDepth: 16, frameCount: 7_790_638 },
  { name: "Dan Romer", sampleRate: 48_000, bitDepth: 24, frameCount: 12_388_599 },
  { name: "Boston - More Than a Feeling", sampleRate: 88_200, bitDepth: 24, frameCount: 25_139_328 },
  { name: "AC/DC - Back in Black", sampleRate: 96_000, bitDepth: 24, frameCount: 24_576_011 },
  { name: "Green Day - American Idiot", sampleRate: 192_000, bitDepth: 24, frameCount: 33_540_304 },
];
for (const entry of roundTripStreamInfo) {
  const { sampleRate, frameCount } = entry;
  const preflight = inspectAudioContainer(
    encodeFlacHeader(sampleRate, 2, entry.bitDepth, frameCount),
  );
  let accepted = false;
  try {
    const validated = validateDecodeProbeMetadata(
      { ...requirePreflight(preflight, entry.name) },
      capable,
      "FLAC STREAMINFO",
    );
    accepted = validated.frameCount === frameCount;
  } catch {
    accepted = false;
  }
  ok(
    `probe coverage accepts a duration derived from its own frame count (${entry.name}, ${sampleRate} Hz)`,
    preflight?.durationSeconds === frameCount / sampleRate &&
      Math.ceil((frameCount / sampleRate) * sampleRate) > frameCount &&
      accepted,
  );
}
throwsCode("probe coverage still rejects one frame short of a derived duration", "invalid-metadata", () =>
  validateDecodeProbeMetadata(
    {
      sampleRate: 44_100,
      channelCount: 2,
      frameCount: 12_079_284 - 1,
      durationSeconds: 12_079_284 / 44_100,
      codecName: "FLAC",
    },
    capable,
  ));

const heavyDecodedFrames = heavyBytes / Float32Array.BYTES_PER_ELEMENT;
const heavyProbedCompatibility = planLaneAdmission({
  fileSizeBytes: 24 * 1024 * 1024,
  heavyFileBytes: heavyBytes,
  browserFirst: false,
  plan: {
    kind: "known",
    decodedBytes: checkedDecodedBytes(heavyDecodedFrames, 1),
    trustedNative: false,
  },
  budget: capable,
});
ok(
  "compatibility jobs become exclusive at the decoded-size threshold",
  heavyProbedCompatibility.exclusive === true,
);
ok(
  "large unknown sources remain hard-exclusive",
  planLaneAdmission({
    fileSizeBytes: heavyBytes,
    heavyFileBytes: heavyBytes,
    browserFirst: true,
    plan: { kind: "unknown" },
    budget: capable,
  }).exclusive === true,
);
ok(
  "large sources with a known footprint are governed by reservations, not the barrier",
  planLaneAdmission({
    fileSizeBytes: heavyBytes,
    heavyFileBytes: heavyBytes,
    browserFirst: false,
    plan: { kind: "known", decodedBytes: hiResDecodedBytes, trustedNative: true },
    budget: capable,
  }).exclusive === false,
);

/**
 * @param {number} reservationBytes
 * @param {number} aggregateLimit
 * @param {number} attempts
 */
function countAdmissions(reservationBytes, aggregateLimit, attempts) {
  let total = 0;
  let admitted = 0;
  for (let index = 0; index < attempts; index += 1) {
    try {
      total = growDecodePeakReservation(total, 0, reservationBytes, aggregateLimit);
      admitted += 1;
    } catch {
      break;
    }
  }
  return admitted;
}

ok(
  "six 4-minute 24-bit 192 kHz FLACs use all capable-device lanes",
  countAdmissions(flacAdmission.reservationPeakBytes, aggregateCapable, 6) === 6,
);
const cdFlacDecoded = checkedDecodedBytes(4 * 60 * 44_100, 2);
ok(
  "six 4-minute CD-quality FLACs all run concurrently",
  countAdmissions(
    decodePeakResidentBytes("browser", cdFlacDecoded),
    aggregateCapable,
    6,
  ) === 6,
);
ok(
  "six 24-bit 192 kHz PCM WAVs use all capable-device lanes",
  countAdmissions(nativeAdmission.reservationPeakBytes, aggregateCapable, 6) === 6,
);
ok(
  "six 24-bit 96 kHz PCM WAVs all run concurrently",
  countAdmissions(
    decodePeakResidentBytes("browser", checkedDecodedBytes(4 * 60 * 96_000, 2)),
    aggregateCapable,
    6,
  ) === 6,
);
ok(
  "unknown-footprint jobs run one at a time under the capped capable aggregate",
  countAdmissions(mp3Admission.reservationPeakBytes, aggregateCapable, 3) === 1,
);
const constrained = resolveAdaptiveDecodeBudget(4, true);
ok(
  "unknown-footprint jobs stay serial on a constrained device",
  countAdmissions(
    conservativeDecodePeakBytes(constrained),
    conservativeDecodePeakBytes(constrained),
    2,
  ) === 1,
);

// ---------------------------------------------------------------------------
// Reservation contention classification. When a fallback/true-up route cannot
// grow its reservation, the scheduler must tell a momentarily full aggregate
// (transient: requeue and retry once the batch drains) apart from a route that
// can never fit the whole aggregate (permanent over-budget). This pure helper
// is what the hook's growLeasePeakReservation uses to make that call, so the
// contention branch is testable without a DOM.
console.log("\n[J] Reservation contention classification");

const capablePeak = conservativeDecodePeakBytes(capable);
const capableAggregate = aggregateCapable;

ok(
  "a conservative route that fits the empty aggregate is transient contention",
  classifyReservationContention(capablePeak, capableAggregate) === "retryable",
);
ok(
  "a reservation exactly equal to the whole aggregate is still transient (fits alone)",
  classifyReservationContention(capableAggregate, capableAggregate) === "retryable",
);
ok(
  "a reservation larger than the whole aggregate can never fit and is permanent",
  classifyReservationContention(capableAggregate + 1, capableAggregate) === "permanent",
);
ok(
  "a constrained single-route aggregate still admits its own conservative peak",
  classifyReservationContention(
    conservativeDecodePeakBytes(constrained),
    conservativeDecodePeakBytes(constrained),
  ) === "retryable",
);
throwsCode("contention classification validates its inputs", "invalid-metadata", () =>
  classifyReservationContention(0, capableAggregate));

// End to end with the aggregate model: a full aggregate rejects a further
// conservative route, and that rejection classifies as retryable
// contention (the reservation would fit an empty batch) rather than a permanent
// over-budget. This mirrors the hook flipping a job back to "queued" instead of
// failing it when >=2 browser-first files contend for the fallback reservation.
let contendedCode = null;
try {
  growDecodePeakReservation(capableAggregate, 0, capablePeak, capableAggregate);
} catch (error) {
  contendedCode = error instanceof DecodeResourceError ? error.code : null;
}
ok("a full aggregate rejects a further conservative route", contendedCode === "decoded-budget-exceeded");
ok(
  "and that rejection is retryable contention, not permanent over-budget",
  classifyReservationContention(capablePeak, capableAggregate) === "retryable",
);

// ---------------------------------------------------------------------------
// FLAC footprint corroboration. FLAC is the only compressed container admitted
// on the strength of its declared STREAMINFO length, and the browser codec
// decodes every frame present regardless of that length. An under-declared
// header would hand admission a concurrency reservation far below the real
// decode, so with the pre-decode exclusive reservation removed several such
// files could decode at once and breach the aggregate peak cap before the
// post-decode footprint check fires. The scheduler corroborates the declared
// footprint against the file size before trusting it: a lossless decode is at
// least the compressed file's own size. This pure check is what lets the hook
// keep genuine high-resolution FLACs on the parallel known-footprint route
// while flipping an under-declared header to the conservative unknown plan.
console.log("\n[K] FLAC footprint corroboration");

// A genuine 24-bit/192 kHz stereo master (~4 min): STREAMINFO declares the true
// length, whose float32 decode dwarfs any realistically compressed file, so it
// stays trusted and keeps decoding in parallel with its peers.
const honestFlac = inspectAudioContainer(encodeFlacHeader(192000, 2, 24, 192000 * 240));
const honestFlacDecodedBytes = assertDecodedFootprint(
  requirePreflight(honestFlac, "Honest FLAC"),
  capable,
  "Honest FLAC",
).decodedBytes;
ok(
  "a genuine hi-res FLAC footprint is corroborated by a realistically compressed file",
  honestFlac?.container === "flac" &&
    declaredDecodeCorroboratedByFileSize(honestFlacDecodedBytes, 180 * 1024 * 1024) === true,
);

// The attack: STREAMINFO declares ~1024 samples (a few KiB decoded) but the file
// is hundreds of MiB. The declared footprint cannot account for the file's
// bytes, so it is not trusted and the hook falls back to the conservative plan.
const underDeclaredFlac = inspectAudioContainer(encodeFlacHeader(192000, 2, 24, 1024));
const underDeclaredDecodedBytes = assertDecodedFootprint(
  requirePreflight(underDeclaredFlac, "Under-declared FLAC"),
  capable,
  "Under-declared FLAC",
).decodedBytes;
ok(
  "an under-declared FLAC footprint is not corroborated against a large file",
  underDeclaredFlac?.container === "flac" &&
    declaredDecodeCorroboratedByFileSize(underDeclaredDecodedBytes, 512 * 1024 * 1024) === false,
);
ok(
  "a footprint that exactly matches the file size is corroborated (lossless floor)",
  declaredDecodeCorroboratedByFileSize(4 * 1024 * 1024, 4 * 1024 * 1024) === true,
);
ok(
  "a footprint one byte under the file size is not corroborated",
  declaredDecodeCorroboratedByFileSize(4 * 1024 * 1024 - 1, 4 * 1024 * 1024) === false,
);
throwsCode("footprint corroboration validates its declared bytes", "invalid-metadata", () =>
  declaredDecodeCorroboratedByFileSize(0, 4 * 1024 * 1024));
throwsCode("footprint corroboration validates its file size", "invalid-metadata", () =>
  declaredDecodeCorroboratedByFileSize(4 * 1024 * 1024, 0));

// ---------------------------------------------------------------------------
// Browser-decode window semaphore. Removing the pre-decode exclusive escalation
// removed the only serialization of browser-first decodes, so several files
// with an under-declared footprint could each allocate up to the browser peak
// inside decodeAudioData at once, transiently breaching the aggregate cap
// before the post-decode footprint check fires. This pure FIFO counting
// semaphore bounds how many browser decodes run concurrently to
// floor(aggregate / browserPeak), keeping the combined transient allocation
// inside the aggregate cap. It has no DOM dependency, so the hook's transient
// guard is exercised here directly.
console.log("\n[L] Browser-decode window semaphore");

const flushMicrotasks = () => new Promise((resolve) => setTimeout(resolve, 0));

// FIFO order: one slot, two queued waiters served strictly in arrival order as
// the slot is released and re-released.
{
  const semaphore = createCountingSemaphore(1);
  /** @type {string[]} */
  const served = [];
  const releaseHeld = await semaphore.acquire();
  const first = semaphore.acquire().then((release) => {
    served.push("first");
    return release;
  });
  const second = semaphore.acquire().then((release) => {
    served.push("second");
    return release;
  });
  await flushMicrotasks();
  ok(
    "queued waiters stay parked while the only slot is held",
    served.length === 0 && semaphore.pending === 2 && semaphore.available === 0,
  );
  releaseHeld();
  const releaseFirst = await first;
  ok("the first waiter is served first (FIFO)", served.join(",") === "first");
  releaseFirst();
  const releaseSecond = await second;
  ok(
    "the second waiter is served only after the first (FIFO)",
    served.join(",") === "first,second",
  );
  releaseSecond();
  ok(
    "the slot returns to the pool once every holder releases",
    semaphore.available === 1 && semaphore.pending === 0,
  );
}

// Capacity respected: two slots are handed out immediately, a third waits until
// one is released, and the window never runs more than `capacity` at once.
{
  const semaphore = createCountingSemaphore(2);
  const releaseA = await semaphore.acquire();
  const releaseB = await semaphore.acquire();
  ok(
    "a two-slot window hands both slots out immediately",
    semaphore.available === 0 && semaphore.pending === 0,
  );
  // Tracked on an object so the flag reads as a boolean after the awaits below
  // rather than staying narrowed to its initial value.
  const thirdState = { ran: false };
  const third = semaphore.acquire().then((release) => {
    thirdState.ran = true;
    return release;
  });
  await flushMicrotasks();
  ok(
    "a third acquire waits while both slots are held",
    thirdState.ran === false && semaphore.pending === 1,
  );
  releaseA();
  const releaseThird = await third;
  ok(
    "releasing a slot admits exactly one waiter, never exceeding capacity",
    thirdState.ran === true && semaphore.available === 0 && semaphore.pending === 0,
  );
  releaseThird();
  releaseB();
  ok("both slots are free once all holders release", semaphore.available === 2);
}

// Abort while waiting: an aborted waiter leaves the FIFO queue without ever
// consuming a slot, so the held slot is still free when its holder releases and
// no waiter is stranded.
{
  const semaphore = createCountingSemaphore(1);
  const releaseHeld = await semaphore.acquire();
  const controller = new AbortController();
  let rejectionReason = null;
  const abortedWait = semaphore.acquire(controller.signal).then(
    () => "granted",
    (reason) => {
      rejectionReason = reason;
      return "rejected";
    },
  );
  await flushMicrotasks();
  ok("an acquire with no free slot joins the queue", semaphore.pending === 1);
  const reason = new Error("waiter aborted while queued");
  controller.abort(reason);
  ok(
    "aborting a queued waiter removes it from the queue at once",
    semaphore.pending === 0,
  );
  ok(
    "the aborted acquire rejects with the signal reason",
    (await abortedWait) === "rejected" && rejectionReason === reason,
  );
  releaseHeld();
  ok(
    "the aborted waiter consumed no slot, so releasing frees the window",
    semaphore.available === 1,
  );
  const releaseNext = await semaphore.acquire();
  ok("a fresh acquire then claims the freed slot", semaphore.available === 0);
  releaseNext();
}

// Release idempotence: a second release is a no-op and can never over-free a
// slot into a phantom extra holder.
{
  const semaphore = createCountingSemaphore(1);
  const release = await semaphore.acquire();
  ok("holding the only slot leaves none available", semaphore.available === 0);
  release();
  release();
  ok(
    "a repeated release does not over-free the window",
    semaphore.available === 1 && semaphore.capacity === 1,
  );
  const releaseBusy = await semaphore.acquire();
  let grantedHolders = 0;
  const queued = semaphore.acquire().then((next) => {
    grantedHolders += 1;
    return next;
  });
  await flushMicrotasks();
  releaseBusy();
  releaseBusy(); // idempotent: the second call must not grant a phantom holder
  const releaseQueued = await queued;
  await flushMicrotasks();
  ok(
    "a repeated release does not double-grant a waiter",
    grantedHolders === 1 && semaphore.available === 0,
  );
  releaseQueued();
}

ok(
  "setCapacity re-sizes the window in place",
  (() => {
    const semaphore = createCountingSemaphore(1);
    semaphore.setCapacity(2);
    return semaphore.capacity === 2 && semaphore.available === 2;
  })(),
);

// ---------------------------------------------------------------------------
// Decode correctness. These cases pin numbers a user would act on: the rate a
// file is measured at, which channels take the surround weight, and whether a
// damaged file can still show a result.

/**
 * @typedef {object} FakeDecode
 * @property {number} sampleRate
 * @property {Float32Array[]} channels
 */

/**
 * Runs the real browser route over a stand-in Web Audio decoder, and reports
 * the context the route asked for. `rate` is null for a default context.
 *
 * @param {File} file
 * @param {FakeDecode} output
 * @param {import("../../src/audio/browser-decode.ts").BrowserDecodeOptions["sourceMetadata"]} [sourceMetadata]
 */
async function decodeWithFakeBrowser(file, output, sourceMetadata) {
  /** @type {{ rate: number | null, decodes: number }} */
  const seen = { rate: null, decodes: 0 };
  const decodeAudioData = async (/** @type {ArrayBuffer} */ input) => {
    seen.decodes += 1;
    // Browsers detach the bytes they decode, so nothing can read them afterwards.
    structuredClone(input, { transfer: [input] });
    return {
      numberOfChannels: output.channels.length,
      length: output.channels[0].length,
      sampleRate: output.sampleRate,
      duration: output.channels[0].length / output.sampleRate,
      getChannelData: (/** @type {number} */ index) => output.channels[index],
    };
  };
  const windowDescriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      OfflineAudioContext: class {
        /**
         * @param {number} _channelCount
         * @param {number} _length
         * @param {number} sampleRate
         */
        constructor(_channelCount, _length, sampleRate) {
          seen.rate = sampleRate;
        }
        decodeAudioData = decodeAudioData;
      },
      AudioContext: class {
        close = async () => {};
        decodeAudioData = decodeAudioData;
      },
      setTimeout,
      clearTimeout,
    },
  });
  try {
    const asset = await decodeAudioFileInBrowser(file, undefined, undefined, { sourceMetadata });
    return { asset, error: null, seen };
  } catch (error) {
    return { asset: null, error: decodeFailureDetails(error), seen };
  } finally {
    if (windowDescriptor) {
      Object.defineProperty(globalThis, "window", windowDescriptor);
    } else {
      Reflect.deleteProperty(globalThis, "window");
    }
  }
}

/**
 * @param {string} codecName
 * @param {number} sampleRate
 * @param {number} channelCount
 * @param {number} frameCount
 */
function probedSource(codecName, sampleRate, channelCount, frameCount) {
  return {
    codecName,
    sampleRate,
    channelCount,
    frameCount,
    durationSeconds: frameCount / sampleRate,
    frameCountExact: false,
  };
}

const opaqueBytes = new Uint8Array(64);

test("browser-decoded 7.1 and 6.1 are labeled in WAVE order", async () => {
  for (const [channelCount, expected] of /** @type {[number, string][]} */ ([
    [8, "L,R,C,LFE,Lb,Rb,Ls,Rs"],
    [7, "L,R,C,LFE,Cs,Ls,Rs"],
    [6, "L,R,C,LFE,Ls,Rs"],
  ])) {
    const { asset } = await decodeWithFakeBrowser(
      new File([opaqueBytes], "surround.flac"),
      { sampleRate: 48_000, channels: silentChannels(channelCount, 8) },
      probedSource("flac", 48_000, channelCount, 8),
    );
    assert.equal(asset?.channelLayout.labels.join(","), expected);
  }
});

test("a FLAC with no stated length decodes at its header rate", async () => {
  const header = encodeFlacHeader(44_100, 2, 24, 0);
  assert.equal(
    inspectAudioContainer(header),
    null,
    "admission still sees an unknown footprint",
  );
  const { asset, seen } = await decodeWithFakeBrowser(
    new File([header], "piped.flac", { type: "audio/flac" }),
    { sampleRate: 44_100, channels: silentChannels(2, 8) },
  );
  assert.equal(seen.rate, 44_100);
  assert.equal(asset?.sampleRate, 44_100);
  assert.equal(asset?.bitDepth, 24);
  assert.deepEqual(asset?.warnings, []);
});

test("a source with no known rate warns that it may have been resampled", async () => {
  const { asset, seen } = await decodeWithFakeBrowser(
    new File([opaqueBytes], "opaque.mp3", { type: "audio/mpeg" }),
    { sampleRate: 48_000, channels: silentChannels(2, 8) },
  );
  assert.equal(seen.rate, null);
  assert.match(asset?.warnings.join(" ") ?? "", /sample rate could not be read.*48,000 Hz.*peaks may differ/);
});

test("only a browser-decoded MP3 that peaks at exactly 0 dBFS warns about clipping", async () => {
  /**
   * @param {string} codecName
   * @param {number} peak
   */
  const warningsFor = async (codecName, peak) => {
    const { asset } = await decodeWithFakeBrowser(
      new File([opaqueBytes], "loud.bin"),
      { sampleRate: 44_100, channels: [new Float32Array([0, 0.5]), new Float32Array([0, -peak])] },
      probedSource(codecName, 44_100, 2, 2),
    );
    return asset?.warnings ?? [];
  };
  const clipped = await warningsFor("MP3", 1);
  assert.equal(clipped.length, 1);
  assert.match(clipped[0], /limits MP3 decoding to 0 dBFS.*real peak may be higher.*Compatibility first/);
  assert.deepEqual(await warningsFor("mp3", 0.999), []);
  assert.deepEqual(await warningsFor("mp3", 1.2), [], "an unclamped decoder needs no warning");
  assert.deepEqual(await warningsFor("aac", 1), []);
});

const chromeAgent = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/153.0.0.0 Safari/537.36";
/** @type {[string, boolean][]} User agents, and whether each one is Chromium. */
const userAgents = [
  ["Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:155.0) Gecko/20100101 Firefox/155.0", false],
  ["Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.6 Safari/605.1.15", false],
  ["Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/153.0.0.0 Mobile/15E148 Safari/604.1", false],
  [chromeAgent, true],
  [`${chromeAgent} Edg/153.0.0.0`, true],
];

/** @param {(chromium: boolean, userAgent: string) => Promise<void>} check */
async function inEachBrowser(check) {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  try {
    for (const [userAgent, chromium] of userAgents) {
      Object.defineProperty(globalThis, "navigator", { configurable: true, value: { userAgent } });
      await check(chromium, userAgent);
    }
  } finally {
    if (descriptor) Object.defineProperty(globalThis, "navigator", descriptor);
  }
}

/** @param {number} channelCount */
const eightFrames = (channelCount) => ({
  sampleRate: 48_000,
  channels: silentChannels(channelCount, 8),
});

test("surround audio stays in the browser only where its channel order was measured right", () =>
  inEachBrowser(async (chromium, userAgent) => {
    for (const codec of ["Vorbis", "vorbis", "mp4a", "aac", "AAC ADTS", "Opus", "opus", "ec-3"]) {
      const file = new File([opaqueBytes], "surround.bin");
      const stereo = probedSource(codec, 48_000, 2, 8);
      for (const channelCount of [3, 6, 7, 8]) {
        const label = `${codec}, ${channelCount} channels, ${userAgent}`;
        const metadata = probedSource(codec, 48_000, channelCount, 8);
        const kept = chromium &&
          (/vorbis/i.test(codec) || (/aac|mp4a/i.test(codec) && channelCount !== 7));

        assert.equal(
          resolveBrowserFirstRoute("auto", "surround.m4a", "audio/mp4", true, false, metadata),
          kept,
          label,
        );
        const probed = await decodeWithFakeBrowser(file, eightFrames(channelCount), metadata);
        assert.equal(probed.asset != null, kept, label);
        assert.equal(probed.seen.decodes, kept ? 1 : 0, `${label}: refused before the browser decodes`);
        const understated = await decodeWithFakeBrowser(file, eightFrames(channelCount), stereo);
        assert.equal(understated.asset != null, kept, `${label}, understated`);
        if (!kept) {
          assert.equal(probed.error?.retryable, true, `${label} moves on to the other decoder`);
          assert.equal(understated.error?.retryable, true);
        }
      }
      assert.equal(resolveBrowserFirstRoute("auto", "a.m4a", "audio/mp4", true, false, stereo), true);
      const kept = await decodeWithFakeBrowser(file, eightFrames(2), stereo);
      assert.equal(kept.asset?.channelCount, 2, `stereo ${codec} stays in the browser`);
    }
  }));

test("surround audio no probe could describe is judged by the codec its bytes name", () =>
  inEachBrowser(async (chromium, userAgent) => {
    /** @type {(text: string, at?: number) => Uint8Array} */
    const bytesWith = (text, at = 28) => {
      const bytes = new Uint8Array(at + 64);
      bytes.set(new TextEncoder().encode(text), at);
      return bytes;
    };
    const dOps = bytesWith("dOps", 100_000);
    new DataView(dOps.buffer).setUint32(100_000 - 4, 21 + 6, false);
    dOps[100_000 + 5] = 6;
    for (const [codec, bytes, keptAt] of /** @type {[string, Uint8Array, number[]][]} */ ([
      ["Opus in Ogg", bytesWith("OpusHead"), []],
      ["Opus late in WebM", bytesWith("OpusHead", 100_000), []],
      ["Opus in MP4", dOps, []],
      ["FLAC in Ogg", bytesWith("\x7fFLAC"), [6, 7]],
      ["Vorbis in Ogg", bytesWith("\x01vorbis"), chromium ? [6, 7] : []],
      ["Vorbis in WebM", bytesWith("A_VORBIS"), chromium ? [6, 7] : []],
      ["AAC or unnamed", opaqueBytes, chromium ? [6] : []],
    ])) {
      for (const channelCount of [2, 6, 7]) {
        const { asset, error } = await decodeWithFakeBrowser(
          new File([bufferOf(bytes)], "unprobed.bin"),
          eightFrames(channelCount),
        );
        const kept = channelCount === 2 || keptAt.includes(channelCount);
        assert.equal(asset != null, kept, `${codec}, ${channelCount} channels, ${userAgent}`);
        if (!kept) assert.equal(error?.retryable, true);
      }
    }
  }));

test("a file full of false Opus markers is judged quickly, and as Opus", async () => {
  const source = new File([new Uint8Array(192 * 1024 * 1024).fill(0x4f)], "crafted.mp3");
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { userAgent: chromeAgent },
  });
  try {
    const startedAt = performance.now();
    // Chromium keeps 5.1 AAC, which is what an unnamed source counts as.
    const { asset, error } = await decodeWithFakeBrowser(source, eightFrames(6));
    const elapsedMs = performance.now() - startedAt;
    assert.equal(asset, null, "surround audio goes to the compatibility decoder");
    assert.equal(error?.retryable, true);
    assert.ok(elapsedMs < 3_000, `took ${elapsedMs.toFixed(0)} ms`);
  } finally {
    if (descriptor) Object.defineProperty(globalThis, "navigator", descriptor);
  }
});

test("a surround source reserves memory for the decoder it really uses", () => {
  /** @param {string} codec */
  const plannedRoute = (codec) => {
    const sourceMetadata = { ...probedSource(codec, 48_000, 6, 48_000), label: "probe" };
    return planLaneAdmission({
      fileSizeBytes: 1_000,
      heavyFileBytes: 256 * 1024 * 1024,
      browserFirst: resolveBrowserFirstRoute("auto", "a.ogg", "audio/ogg", true, false, sourceMetadata),
      plan: { kind: "known", decodedBytes: 48_000 * 6 * 4, trustedNative: false },
      budget: DEFAULT_DECODE_BUDGET,
    });
  };
  assert.equal(plannedRoute("vorbis").route, "compatibility-worker");
  assert.equal(plannedRoute("flac").route, "browser");
  assert.ok(plannedRoute("vorbis").reservationPeakBytes > plannedRoute("flac").reservationPeakBytes);
});

test("surround FLAC stays in the browser and surround WAV with the native parser", async () => {
  const flac = probedSource("flac", 48_000, 6, 8);
  assert.equal(resolveBrowserFirstRoute("auto", "a.flac", "audio/flac", true, false, flac), true);
  assert.equal(
    (await decodeWithFakeBrowser(new File([opaqueBytes], "a.flac"), eightFrames(6), flac)).asset?.channelCount,
    6,
  );
  const piped = new File([encodeFlacHeader(48_000, 6, 24, 0)], "piped.flac");
  assert.equal((await decodeWithFakeBrowser(piped, eightFrames(6))).asset?.channelCount, 6);

  // Float WAV is not on the trusted fast path, so under another extension only the
  // channel count keeps it from the browser. Firefox decodes 5-channel WAV as noise.
  const bytes = encodeWav({ channels: silentChannels(5, 4_800), sampleRate: 48_000, formatTag: 3, bitsPerSample: 32 });
  for (const name of ["a.wav", "renamed.mp3"]) {
    assert.equal(
      resolveBrowserFirstRoute("auto", name, "", true, false, probedSource("wav", 48_000, 5, 4_800)),
      false,
    );
    const reply = await askDecoderWorker("decode", new File([bytes], name));
    assert.equal(reply.type === "decoded" && reply.asset.decoderMode, "native-parser");
    assert.equal(fakeFfmpeg.loads, 0, `${name} never loads ffmpeg`);
  }
});

/** @param {Uint8Array} bytes */
const bufferOf = (bytes) => /** @type {ArrayBuffer} */ (new Uint8Array(bytes).buffer);

/**
 * The same head with a CRC after each frame header.
 *
 * @param {Uint8Array} head
 * @param {number} tagShift Where the encoder left the tag: 2 after the CRC, 0 before.
 */
function withCrc(head, tagShift) {
  const audioAt = head.length - 16;
  const bytes = new Uint8Array(head.length + 2);
  bytes.set(head.subarray(0, 4));
  bytes.set(head.subarray(4, audioAt - tagShift), 4 + tagShift);
  bytes.set(head.subarray(audioAt, audioAt + 4), audioAt);
  bytes.set(head.subarray(audioAt + 4), audioAt + 6);
  bytes[1] &= 0xfe;
  bytes[audioAt + 1] &= 0xfe;
  return bytes;
}

/**
 * @param {Uint8Array} head
 * @param {number} tagBytes
 * @param {boolean} [footer]
 */
function withId3(head, tagBytes, footer = false) {
  const footerBytes = footer ? 10 : 0;
  const bytes = new Uint8Array(10 + tagBytes + footerBytes + head.length);
  bytes.set(new TextEncoder().encode("ID3"));
  bytes.set([4, 0, footer ? 0x10 : 0, 0, (tagBytes >> 14) & 0x7f, (tagBytes >> 7) & 0x7f, tagBytes & 0x7f], 3);
  // Cover art is free to hold bytes that look like frames.
  bytes.set([0xff, 0xfb, 0x14, 0xc0], 20);
  bytes.set([0xff, 0xfb, 0x14, 0xc0], 20 + 96);
  bytes.set(head, 10 + tagBytes + footerBytes);
  return bytes;
}

test("an MP3 cut without re-encoding is told apart from a whole one", () => {
  for (const { label, whole, cut } of mp3Heads) {
    /** @type {[string, (head: Uint8Array) => Uint8Array][]} */
    const variants = [
      ["plain", (head) => head],
      ["with a CRC", (head) => withCrc(head, 2)],
      ["with a CRC the tag ignores", (head) => withCrc(head, 0)],
      ["after ID3v2", (head) => withId3(head, 20_000)],
      ["with a CRC after ID3v2", (head) => withId3(withCrc(head, 2), 300)],
      ["after two tags, the second with large cover art", (head) => withId3(withId3(head, 400_000), 300)],
      // The tag after a footer is only found where the footer ends.
      ["after three tags with footers", (head) => withId3(withId3(withId3(head, 300_000, true), 300, true), 300, true)],
    ];
    for (const [variant, make] of variants) {
      assert.equal(startsWithMissingMp3Data(bufferOf(make(cut))), true, `cut ${label} ${variant}`);
      assert.equal(startsWithMissingMp3Data(bufferOf(make(whole))), false, `whole ${label} ${variant}`);
    }
    // MPEG 2 and 2.5 use 8 bits for the pointer, and the bit after it is free.
    const privateBit = Uint8Array.from(whole);
    privateBit[whole.length - 16 + 5] |= label.startsWith("MPEG 1") ? 0x40 : 0x80;
    assert.equal(startsWithMissingMp3Data(bufferOf(privateBit)), false, `${label} with a private bit`);
    const untagged = Uint8Array.from(cut);
    untagged.fill(0, 4, cut.length - 16);
    assert.equal(startsWithMissingMp3Data(bufferOf(untagged)), false, `${label} without an Info tag`);
  }
});

test("the MP3 check reads garbage without a match or an error", () => {
  const { cut } = mp3Heads[0];
  for (let length = 0; length < cut.length - 12; length += 1) {
    assert.equal(startsWithMissingMp3Data(bufferOf(cut.subarray(0, length))), false, `${length} bytes`);
  }
  let seed = 1;
  for (let round = 0; round < 200; round += 1) {
    const noise = Uint8Array.from({ length: 2_000 }, () => (seed = (seed * 48_271) % 2_147_483_647) & 0xff);
    assert.equal(startsWithMissingMp3Data(bufferOf(noise)), false);
  }
  assert.equal(startsWithMissingMp3Data(bufferOf(new Uint8Array(5_000).fill(0xff))), false);
  assert.equal(startsWithMissingMp3Data(bufferOf(withId3(new Uint8Array(), 300).subarray(0, 12))), false);

  // Nothing but tag headers, each claiming no content, then one that claims 256 MB.
  const tags = new Uint8Array(1_000_000);
  for (let offset = 0; offset + 10 <= tags.length; offset += 10) tags.set([0x49, 0x44, 0x33, 4], offset);
  tags.set([0x7f, 0x7f, 0x7f, 0x7f], tags.length - 4);
  const startedAt = performance.now();
  assert.equal(startsWithMissingMp3Data(bufferOf(tags)), false);
  assert.ok(performance.now() - startedAt < 1_000);
  // Sizes are 7 bits a byte. Anything else is not a tag, and the scan starts there.
  const notATag = withId3(cut, 300);
  notATag.fill(0, 10, 310);
  notATag[6] = 0x80;
  assert.equal(startsWithMissingMp3Data(bufferOf(notATag)), true);
});

test("a cut MP3 goes to the compatibility decoder except in Chromium", () =>
  inEachBrowser(async (chromium, userAgent) => {
    const { cut, whole } = mp3Heads[0];
    const metadata = probedSource("MP3", 48_000, 2, 8);
    const attempt = await decodeWithFakeBrowser(new File([bufferOf(cut)], "cut.mp3"), eightFrames(2), metadata);
    assert.equal(attempt.asset != null, chromium, userAgent);
    assert.equal(attempt.seen.decodes, chromium ? 1 : 0);
    if (!chromium) assert.equal(attempt.error?.retryable, true);
    const uncut = await decodeWithFakeBrowser(new File([bufferOf(whole)], "whole.mp3"), eightFrames(2), metadata);
    assert.equal(uncut.error, null, `a whole MP3 stays in the browser: ${userAgent}`);
  }));

test("a fragmented MP4 goes to the compatibility decoder except in Chromium", () =>
  inEachBrowser(async (chromium, userAgent) => {
    const ftyp = isoBox("ftyp", new Uint8Array(4));
    const moov = isoBox("moov", new Uint8Array(16));
    const moof = isoBox("moof", new Uint8Array(16));
    // A 64-bit size, which the walk has to step over.
    const wide = new Uint8Array(24);
    wide.set([0, 0, 0, 1, 0x6d, 0x64, 0x61, 0x74]);
    new DataView(wide.buffer).setBigUint64(8, 24n, false);
    const hostile = new Uint8Array(16).fill(0xff);
    hostile.set([0, 0, 0, 1, 0x66, 0x72, 0x65, 0x65]);
    for (const [label, parts, fragmented] of /** @type {[string, Uint8Array[], boolean][]} */ ([
      ["fragments only", [ftyp, moov, moof, wide], true],
      ["first part in moov", [ftyp, moov, wide, moof, wide], true],
      ["no fragments", [ftyp, moov, wide], false],
      // What a finished recording leaves behind: the old fragments inside mdat.
      ["fragments inside mdat", [ftyp, isoBox("mdat", moof), moov], false],
      ["a box with no size", [ftyp, new Uint8Array(8), moof], false],
      ["a box larger than the file", [ftyp, hostile, moof], false],
    ])) {
      const { asset, error, seen } = await decodeWithFakeBrowser(
        new File(parts.map(bufferOf), "track.m4a"),
        eightFrames(2),
        probedSource("mp4a", 48_000, 2, 8),
      );
      const kept = chromium || !fragmented;
      assert.equal(asset != null, kept, `${label}: ${userAgent}`);
      assert.equal(seen.decodes, kept ? 1 : 0);
      if (!kept) assert.equal(error?.retryable, true);
    }
  }));

test("a FLAC shorter than its header says keeps its result and warns with its real times", async () => {
  const exact = {
    ...probedSource("flac", 48_000, 1, 40 * 48_000),
    frameCountExact: true,
  };
  /**
   * @param {number} frames
   * @param {typeof exact} metadata
   */
  const decode = (frames, metadata) => decodeWithFakeBrowser(
    new File([opaqueBytes], "cut.flac"),
    { sampleRate: 48_000, channels: silentChannels(1, frames) },
    metadata,
  );
  const incomplete = /^This file looks incomplete\./;
  const cut = await decode(86_016, exact);
  assert.deepEqual(cut.asset?.warnings, [
    "This file looks incomplete. It should last 0:40, but only 0:02 could be read. Export or copy it again.",
  ]);
  const tolerated = await decode(40 * 48_000 - 12_000, exact);
  assert.equal(tolerated.asset?.warnings.some((warning) => incomplete.test(warning)), false, "0.25 s short is tolerated");
  const justOver = await decode(40 * 48_000 - 14_400, exact);
  assert.match(justOver.asset?.warnings[0] ?? "", /should last 0:40\.0, but only 0:39\.7 could/);
  assert.deepEqual(
    (await decode(86_016, { ...exact, frameCountExact: false })).asset?.warnings,
    [],
    "an estimated length is not evidence of missing audio",
  );
});

test("a WAV missing audio keeps its result and warns", () => {
  /** @param {number | undefined} declaredDataBytes */
  const warningsFor = (declaredDataBytes) => parseWavBuffer(
    encodeWav({
      channels: silentChannels(1, 2 * 8_000),
      sampleRate: 8_000,
      formatTag: 1,
      bitsPerSample: 16,
      declaredDataBytes,
    }),
    "cut.wav",
    "audio/wav",
  ).warnings;
  assert.deepEqual(warningsFor(40 * 8_000 * 2), [
    "This file looks incomplete. It should last 0:40, but only 0:02 could be read. Export or copy it again.",
  ]);
  assert.deepEqual(warningsFor(undefined), []);
  for (const placeholder of [0x7ffff000, 0x7fffffff, 0x80000000, 0xfffff000, 0xffffffff]) {
    assert.deepEqual(warningsFor(placeholder), [], `0x${placeholder.toString(16)} is not a length`);
  }
  assert.equal(warningsFor(0x7ffff000 - 2).length, 1, "just below the range is a real length");
  assert.equal(warningsFor(0x80000000 + 2).length, 1, "just above it too");
});

test("decode failures say what the user can act on", () => {
  const bothFailed =
    "Browser decode failed: Unable to decode audio data. Compatibility decode failed: The compatibility decoder could not inspect this audio source safely.";
  assert.equal(
    normalizeDecodeFailure(bothFailed, "metadata-unavailable"),
    "TruePeak couldn't read this file. It may be damaged. Check that it plays in another app, then export it again as WAV or AIFF.",
  );
  assert.equal(
    normalizeDecodeFailure(
      "The WAV header is incomplete or inconsistent, so it cannot be decoded within safe bounds.",
      "metadata-unavailable",
    ),
    "This WAV file is damaged or isn't really a WAV. Export it again from your DAW.",
  );
  assert.match(
    normalizeDecodeFailure(
      "Browser decode failed: x. Compatibility decode failed: The compatibility decoder core could not load. Reload the page and try again.",
      "decode-failed",
    ),
    /couldn't load its compatibility decoder/,
    "a failed download is not a damaged file",
  );
});

// The decoder worker itself, driven through its message handler with the ffmpeg
// wrapper replaced. Each case scripts what the wrapper does.

/**
 * @typedef {object} FakeFfmpeg
 * @property {number} loads
 * @property {number} failLoads How many of the next loads reject.
 * @property {Record<string, unknown>} stream What ffprobe reports for the audio.
 * @property {Record<string, unknown>} format What it reports for the whole file.
 * @property {Uint8Array} output What a transcode writes.
 * @property {string[]} probeLogs What ffprobe logs.
 * @property {string[][]} calls The arguments of each ffprobe and ffmpeg call.
 * @property {(() => Promise<void>)} [duringLoad] Runs while a load is under way.
 */
/** @type {FakeFfmpeg} */
const fakeFfmpeg = { loads: 0, failLoads: 0, stream: {}, format: {}, output: new Uint8Array(), probeLogs: [], calls: [] };
Object.defineProperty(globalThis, "__createFakeFfmpeg", {
  value: () => {
    let log = (/** @type {{ message: string }} */ _entry) => {};
    return {
      on(/** @type {string} */ event, /** @type {typeof log} */ listener) {
        if (event === "log") log = listener;
      },
      terminate() {},
      async load() {
        fakeFfmpeg.loads += 1;
        await fakeFfmpeg.duringLoad?.();
        if (fakeFfmpeg.failLoads > 0) {
          fakeFfmpeg.failLoads -= 1;
          throw new Error("net::ERR_CACHE_WRITE_FAILURE");
        }
      },
      writeFile: async () => true,
      deleteFile: async () => true,
      ffprobe: async (/** @type {string[]} */ args) => {
        fakeFfmpeg.calls.push(args);
        // Notices are warnings, so ffprobe keeps them to itself at "-v error".
        if (args[args.indexOf("-v") + 1] === "warning") {
          fakeFfmpeg.probeLogs.forEach((message) => log({ message }));
        }
        return -1;
      },
      exec: async (/** @type {string[]} */ args) => {
        fakeFfmpeg.calls.push(args);
        return 0;
      },
      readFile: async (/** @type {string} */ name) => name.endsWith(".json")
        ? JSON.stringify({ streams: [fakeFfmpeg.stream], format: fakeFfmpeg.format })
        : fakeFfmpeg.output,
    };
  },
});
register(`data:text/javascript,${encodeURIComponent(`
  const url = "data:text/javascript," + encodeURIComponent(
    "export class FFmpeg { constructor() { return globalThis.__createFakeFfmpeg(); } }",
  );
  export const resolve = (specifier, context, next) => specifier === "@ffmpeg/ffmpeg"
    ? { url, shortCircuit: true }
    : next(specifier, context);
`)}`);

/** @typedef {import("../../src/workers/shared/messages.ts").DecoderRequest} DecoderRequest */
/** @typedef {import("../../src/workers/shared/messages.ts").DecoderResponse} DecoderResponse */

let workerLoads = 0;

/** @typedef {Exclude<DecoderResponse, { type: "progress" }>} DecoderReply */

/**
 * Starts a fresh copy of the worker module, so no case inherits another's
 * loaded core. The module reads its global scope once, while it loads.
 *
 * @param {object} [navigator] What the worker sees, for its lock manager.
 */
async function startDecoderWorker(navigator) {
  /** @type {(message: DecoderReply) => void} */
  let settle = () => {};
  /** @type {{ location: { origin: string }, navigator?: object, postMessage: (message: DecoderResponse) => void, onmessage?: (event: { data: DecoderRequest }) => void }} */
  const scope = {
    location: { origin: "http://127.0.0.1" },
    navigator,
    postMessage: (message) => {
      if (message.type !== "progress") settle(message);
    },
  };
  Object.defineProperty(globalThis, "self", { configurable: true, value: scope });
  try {
    workerLoads += 1;
    await import(`../../src/workers/decoder.worker.ts?copy=${workerLoads}`);
  } finally {
    Reflect.deleteProperty(globalThis, "self");
  }
  return {
    /**
     * Sends one request and resolves with its final reply.
     *
     * @param {"probe" | "decode"} type
     * @param {File} file
     * @param {boolean} [allowCompatibilityDecoder]
     * @returns {Promise<DecoderReply>}
     */
    ask: (type, file, allowCompatibilityDecoder = true) => new Promise((resolve) => {
      settle = resolve;
      scope.onmessage?.({
        data: {
          type,
          jobId: "job",
          fileName: file.name,
          mimeType: file.type,
          file,
          budget: DEFAULT_DECODE_BUDGET,
          allowCompatibilityDecoder,
        },
      });
    }),
    cancel: () => scope.onmessage?.({ data: { type: "cancel", jobId: "job" } }),
  };
}

/** @param {() => boolean} condition */
async function waitUntil(condition) {
  while (!condition()) {
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

/**
 * @param {"probe" | "decode"} type
 * @param {File} file
 * @param {Partial<FakeFfmpeg> & { allowCompatibilityDecoder?: boolean }} [setup]
 */
async function askDecoderWorker(type, file, { allowCompatibilityDecoder = true, ...setup } = {}) {
  Object.assign(
    fakeFfmpeg,
    { loads: 0, failLoads: 0, stream: {}, format: {}, output: new Uint8Array(), probeLogs: [], calls: [] },
    setup,
  );
  return (await startDecoderWorker()).ask(type, file, allowCompatibilityDecoder);
}

/**
 * Three bare AAC frames behind ADTS headers.
 *
 * @param {number} rateIndex Position in the ADTS rate table: 3 = 48 kHz, 6 = 24 kHz.
 */
function encodeAdts(rateIndex) {
  const packetBytes = 16;
  const bytes = new Uint8Array(packetBytes * 3);
  for (let offset = 0; offset < bytes.length; offset += packetBytes) {
    bytes.set(
      [0xff, 0xf1, 0x40 | (rateIndex << 2), 0x80, packetBytes >> 3, (packetBytes & 7) << 5, 0],
      offset,
    );
  }
  return bytes;
}

/**
 * @param {string} type
 * @param {...Uint8Array} parts
 */
function isoBox(type, ...parts) {
  const size = 8 + parts.reduce((total, part) => total + part.length, 0);
  const box = new Uint8Array(size);
  new DataView(box.buffer).setUint32(0, size, false);
  box.set(new TextEncoder().encode(type), 4);
  let offset = 8;
  for (const part of parts) {
    box.set(part, offset);
    offset += part.length;
  }
  return box;
}

/**
 * The media boxes sniffMp4 reads, for one ten-second stereo track.
 *
 * @param {string} codec
 * @param {number} entryRate
 * @param {number} timescale
 */
function mp4Media(codec, entryRate, timescale) {
  const mdhd = new Uint8Array(24);
  new DataView(mdhd.buffer).setUint32(12, timescale, false);
  new DataView(mdhd.buffer).setUint32(16, timescale * 10, false);
  const hdlr = new Uint8Array(24);
  hdlr.set(new TextEncoder().encode("soun"), 8);
  const entry = new Uint8Array(28);
  new DataView(entry.buffer).setUint16(16, 2, false);
  new DataView(entry.buffer).setUint32(24, entryRate * 65_536, false);
  const stsd = isoBox("stsd", new Uint8Array(8), isoBox(codec, entry));
  return isoBox(
    "mdia",
    isoBox("mdhd", mdhd),
    isoBox("hdlr", hdlr),
    isoBox("minf", isoBox("stbl", stsd)),
  );
}

/**
 * @param {string} codec
 * @param {number} entryRate
 * @param {number} timescale
 */
function encodeMp4Header(codec, entryRate, timescale) {
  const moov = isoBox("moov", isoBox("trak", mp4Media(codec, entryRate, timescale)));
  return new File([isoBox("ftyp", new Uint8Array(4)), moov], "track.m4a", { type: "audio/mp4" });
}

/** @param {number} sampleRate */
const ffprobeStream = (sampleRate) => ({
  codec_name: "aac",
  sample_rate: String(sampleRate),
  channels: 2,
  duration: "10",
});

test("ffprobe decides the rate of an ADTS file at 24 kHz or below", async () => {
  const ambiguous = await askDecoderWorker(
    "probe",
    new File([encodeAdts(6)], "he.aac"),
    { stream: ffprobeStream(48_000) },
  );
  assert.equal(ambiguous.type === "probed" && ambiguous.metadata.sampleRate, 48_000);

  const plain = await askDecoderWorker("probe", new File([encodeAdts(3)], "lc.aac"));
  assert.equal(plain.type === "probed" && plain.metadata.sampleRate, 48_000);
  assert.equal(fakeFfmpeg.loads, 0, "ordinary AAC never loads the core");
});

test("ffprobe decides the rate of an MP4 whose entry cannot be trusted", async () => {
  for (const [codec, entryRate, timescale, real] of /** @type {[string, number, number, number][]} */ ([
    ["mp4a", 48_000, 96_000, 96_000],
    ["mp4a", 24_000, 24_000, 48_000],
    ["mp4a", 22_050, 600, 44_100],
  ])) {
    const reply = await askDecoderWorker("probe", encodeMp4Header(codec, entryRate, timescale), {
      stream: ffprobeStream(real),
    });
    assert.equal(
      reply.type === "probed" && reply.metadata.sampleRate,
      real,
      `${codec} ${entryRate}/${timescale}`,
    );
  }
  // Ordinary files, and timescales that are not audio rates, stay on the sniff.
  for (const [codec, entryRate, timescale] of /** @type {[string, number, number][]} */ ([
    ["mp4a", 44_100, 44_100],
    ["mp4a", 48_000, 48_000],
    ["mp4a", 48_000, 90_000],
    ["mp4a", 44_100, 600],
    ["alac", 24_000, 24_000],
  ])) {
    const reply = await askDecoderWorker("probe", encodeMp4Header(codec, entryRate, timescale));
    assert.equal(reply.type === "probed" && reply.metadata.sampleRate, entryRate);
    assert.equal(fakeFfmpeg.loads, 0, `${codec} ${entryRate}/${timescale} never loads the core`);
  }
});

/**
 * One Ogg page. `packets` holds one lacing value per packet.
 *
 * @param {{ granule?: number, serial?: number, flags?: number, packets?: number[], payload?: Uint8Array }} page
 */
function oggPage({ granule = 0, serial = 7, flags = 0, packets = [], payload }) {
  const lacing = payload ? [payload.length] : packets;
  const page = new Uint8Array(27 + lacing.length + lacing.reduce((total, size) => total + size, 0));
  page.set(new TextEncoder().encode("OggS"));
  page[5] = flags;
  const view = new DataView(page.buffer);
  view.setBigInt64(6, BigInt(granule), true);
  view.setUint32(14, serial, true);
  page[26] = lacing.length;
  page.set(lacing, 27);
  if (payload) page.set(payload, 27 + lacing.length);
  return page;
}

/** @param {{ channelCount?: number, sampleRate?: number, serial?: number }} [options] */
function vorbisHeaderPages({ channelCount = 2, sampleRate = 44_100, serial } = {}) {
  const payload = new Uint8Array(30);
  payload.set(new TextEncoder().encode("\x01vorbis"));
  payload[11] = channelCount;
  new DataView(payload.buffer).setUint32(12, sampleRate, true);
  payload[28] = 0xb8; // Blocks of 256 and 2,048 samples.
  return [
    oggPage({ flags: 2, serial, payload }),
    oggPage({ serial, payload: new TextEncoder().encode("\x03vorbis") }),
  ];
}

/** Audio pages, one second apart, of `seconds` seconds that begin at frame `from`. */
function vorbisAudioPages({ seconds = 10, from = 0, serial = 7 } = {}) {
  return Array.from({ length: seconds }, (_, index) =>
    oggPage({ granule: from + (index + 1) * 44_100, serial, packets: Array(45).fill(100) }));
}

test("one plain Vorbis stream is described without the ffmpeg core", async () => {
  /**
   * @param {string} label
   * @param {Uint8Array[]} pages
   * @param {{ sampleRate: number, channelCount: number }} [expected]
   */
  const expectSniffed = async (label, pages, expected = { sampleRate: 44_100, channelCount: 2 }) => {
    const reply = await askDecoderWorker("probe", new File(pages.map(bufferOf), "a.ogg"), {
      allowCompatibilityDecoder: false,
    });
    assert.ok(reply.type === "probed", `${label}: ${reply.type === "error" ? reply.error : ""}`);
    const { metadata } = reply;
    assert.equal(metadata.sampleRate, expected.sampleRate, label);
    assert.equal(metadata.channelCount, expected.channelCount, label);
    assert.equal(metadata.codecName, "Vorbis", label);
    // Never less than the ten seconds that decode, and at most one page more.
    assert.ok(metadata.frameCount >= 441_000 && metadata.frameCount <= 441_000 + 45 * 1_024, `${label}: ${metadata.frameCount}`);
    assert.equal(metadata.statedDurationSeconds, undefined, `${label}: Ogg states no length`);
  };
  await expectSniffed("stereo", [...vorbisHeaderPages(), ...vorbisAudioPages()]);
  await expectSniffed(
    "5.1 at 48 kHz",
    [...vorbisHeaderPages({ channelCount: 6, sampleRate: 48_000 }), ...vorbisAudioPages()],
    { sampleRate: 48_000, channelCount: 6 },
  );
  await expectSniffed("cut from a year-long stream", [
    ...vorbisHeaderPages(),
    ...vorbisAudioPages({ from: 365 * 86_400 * 44_100 }),
  ]);
  await expectSniffed("a page where no packet ends", [
    ...vorbisHeaderPages(),
    ...vorbisAudioPages(),
    oggPage({ granule: -1, packets: Array(4).fill(255) }),
  ]);
  const last = vorbisAudioPages();
  last[9] = last[9].subarray(0, 1_000);
  await expectSniffed("cut inside its last page", [...vorbisHeaderPages(), ...last]);
});

test("an Ogg file that is not one plain Vorbis stream is left to ffprobe", async () => {
  const headers = vorbisHeaderPages();
  const audio = vorbisAudioPages();
  const otherStream = [...vorbisHeaderPages({ serial: 8 }), ...vorbisAudioPages({ serial: 8 })];
  /** @type {[string, Uint8Array[]][]} */
  const cases = [
    ["chained, new serial", [...headers, ...audio, ...otherStream]],
    ["chained, same serial", [...headers, ...vorbisAudioPages({ seconds: 1 }), ...headers, ...audio]],
    ["a stray page of another track", [...headers, ...audio, oggPage({ serial: 8, granule: 900_000 })]],
    ["a second track", [headers[0], otherStream[0], headers[1], ...audio]],
    ["FLAC", [oggPage({ flags: 2, payload: new TextEncoder().encode("\x7fFLAC, not vorbis") }), ...audio]],
    ["video first", [oggPage({ flags: 2, serial: 8, payload: new TextEncoder().encode("\x80theora") }), ...headers, ...audio]],
    ["bytes after the last page", [...headers, ...audio, new Uint8Array(128)]],
    ["positions that go back", [...headers, ...audio, ...vorbisAudioPages({ seconds: 1 })]],
    ["no audio", headers],
    ["no channels", [...vorbisHeaderPages({ channelCount: 0 }), ...audio]],
    ["no rate", [...vorbisHeaderPages({ sampleRate: 0 }), ...audio]],
    ["an impossible rate", [...vorbisHeaderPages({ sampleRate: 0xffffffff }), ...audio]],
  ];
  for (let length = 1; length < headers[0].length; length += 1) {
    cases.push([`${length} bytes`, [headers[0].subarray(0, length)]]);
  }
  for (const [label, pages] of cases) {
    const reply = await askDecoderWorker("probe", new File(pages.map(bufferOf), "a.ogg"), {
      stream: { codec_name: "vorbis", sample_rate: "22050", channels: 1, duration: "3" },
    });
    assert.equal(reply.type === "probed" && reply.metadata.sampleRate, 22_050, label);
    assert.equal(fakeFfmpeg.loads, 1, label);
  }
});

test("a failed ffmpeg core load is retried once", async () => {
  const file = new File([opaqueBytes], "opaque.m4a");
  const recovered = await askDecoderWorker("probe", file, {
    failLoads: 1,
    stream: ffprobeStream(44_100),
  });
  assert.equal(recovered.type, "probed");
  assert.equal(fakeFfmpeg.loads, 2);

  const failed = await askDecoderWorker("probe", file, { failLoads: 5 });
  assert.match(failed.type === "error" ? failed.error : "", /core could not load/);
  assert.equal(fakeFfmpeg.loads, 2, "one retry, not a loop");
});

test("the compatibility route keeps a file cut short and warns with the same words", async () => {
  const reply = await askDecoderWorker("decode", new File([opaqueBytes], "cut.flac"), {
    stream: { codec_name: "flac", sample_rate: "8000", channels: 1, duration: "40" },
    output: new Uint8Array(encodeWav({ channels: silentChannels(1, 16_000), sampleRate: 8_000 })),
  });
  assert.equal(reply.type === "decoded" && reply.asset.durationSeconds, 2);
  assert.deepEqual(reply.type === "decoded" && reply.asset.warnings, [
    "This file looks incomplete. It should last 0:40, but only 0:02 could be read. Export or copy it again.",
  ]);
});

test("multichannel Opus fails with the Data Saver message when the decoder is not allowed", async () => {
  const reply = await askDecoderWorker("decode", new File([opaqueBytes], "surround.opus"), {
    allowCompatibilityDecoder: false,
  });
  assert.ok(reply.type === "error");
  assert.equal(reply.retryable, false, "nothing falls back to the browser's number");
  const shown = normalizeDecodeFailure(reply.error, reply.code);
  assert.equal(
    shown,
    "This format needs a decoder of about 10 MB, which is off because of Data Saver or a slow connection. To allow the download, go to Home > Advanced options, then retry.",
  );
  assert.equal(getJobErrorDisplay(shown)?.summary, shown);
});

/**
 * A ten-second MP4 with the movie and track headers the length check reads.
 *
 * @param {{ playedSeconds?: number, moovLast?: boolean, fragmented?: boolean }} [options]
 */
function encodeMp4WithTrackHeader({ playedSeconds = 10, moovLast = false, fragmented = false } = {}) {
  const mvhd = new Uint8Array(100);
  new DataView(mvhd.buffer).setUint32(12, 1_000, false);
  const tkhd = new Uint8Array(84);
  new DataView(tkhd.buffer).setUint32(20, playedSeconds * 1_000, false);
  const moov = isoBox(
    "moov",
    isoBox("mvhd", mvhd),
    isoBox("trak", isoBox("tkhd", tkhd), mp4Media("mp4a", 48_000, 48_000)),
    ...(fragmented ? [isoBox("mvex", new Uint8Array(4))] : []),
  );
  const mdat = isoBox("mdat", new Uint8Array(16));
  return new File(
    [isoBox("ftyp", new Uint8Array(4)), ...(moovLast ? [mdat, moov] : [moov, mdat])],
    "track.m4a",
    { type: "audio/mp4" },
  );
}

/** One MPEG-1 layer III frame at 48 kHz stereo, with a Xing count of ten seconds or none. */
function encodeMp3Header(withXing = true) {
  const bytes = new Uint8Array(400);
  bytes.set([0xff, 0xfb, 0x94, 0x00]);
  if (withXing) {
    bytes.set(new TextEncoder().encode("Xing"), 36);
    new DataView(bytes.buffer).setUint32(40, 1, false);
    new DataView(bytes.buffer).setUint32(44, Math.ceil((10 * 48_000) / 1_152), false);
  }
  return new File([bytes], "track.mp3", { type: "audio/mpeg" });
}

test("only a length the header states can say an MP3 or MP4 was cut short", async () => {
  /**
   * Probes the file with the real worker, then decodes `seconds` of audio.
   *
   * @param {File} file
   * @param {number} seconds
   */
  const warningsAfter = async (file, seconds) => {
    const reply = await askDecoderWorker("probe", file, {
      stream: ffprobeStream(48_000),
      // Only the MP3 without a length header gets as far as ffprobe.
      probeLogs: ["[mp3 @ 0xe31990] Estimating duration from bitrate, this may be inaccurate"],
    });
    assert.ok(reply.type === "probed");
    const plan = planProbedDecodeFootprint(reply.metadata, DEFAULT_DECODE_BUDGET);
    assert.ok(plan.kind === "known");
    const { asset } = await decodeWithFakeBrowser(
      file,
      { sampleRate: 48_000, channels: silentChannels(2, seconds * 48_000) },
      { ...plan.metadata, frameCountExact: false },
    );
    return asset?.warnings;
  };
  const warning =
    "This file looks incomplete. It should last 0:10, but only 0:04 could be read. Export or copy it again.";
  assert.deepEqual(await warningsAfter(encodeMp3Header(), 4), [warning]);
  assert.deepEqual(await warningsAfter(encodeMp4WithTrackHeader(), 4), [warning]);
  assert.deepEqual(await warningsAfter(encodeMp4WithTrackHeader({ moovLast: true }), 4), [warning]);

  // Whole files, and codec padding well inside the tolerance.
  assert.deepEqual(await warningsAfter(encodeMp3Header(), 10), []);
  assert.deepEqual(await warningsAfter(encodeMp4WithTrackHeader(), 9.8), []);
  // Nothing states a usable length.
  assert.deepEqual(await warningsAfter(encodeMp3Header(false), 4), []);
  assert.deepEqual(await warningsAfter(encodeMp4WithTrackHeader({ fragmented: true }), 4), []);
  // An edit list trims playback to four of the ten seconds of media.
  assert.deepEqual(await warningsAfter(encodeMp4WithTrackHeader({ playedSeconds: 4 }), 4), []);
});

test("an MP4 decoded past its stated length goes to the compatibility decoder except in Chromium", () =>
  inEachBrowser(async (chromium, userAgent) => {
    /**
     * @param {File} file
     * @param {number} seconds
     */
    const decode = async (file, seconds) => {
      const reply = await askDecoderWorker("probe", file);
      assert.ok(reply.type === "probed");
      return decodeWithFakeBrowser(
        file,
        { sampleRate: 48_000, channels: silentChannels(2, seconds * 48_000) },
        { ...reply.metadata, frameCountExact: false },
      );
    };
    for (const moovLast of [false, true]) {
      // An edit list plays four of the ten seconds of media.
      const trimmed = encodeMp4WithTrackHeader({ playedSeconds: 4, moovLast });
      const ignored = await decode(trimmed, 8);
      assert.equal(ignored.asset != null, chromium, `moov ${moovLast ? "last" : "first"}: ${userAgent}`);
      if (!chromium) assert.equal(ignored.error?.retryable, true);
      assert.equal((await decode(trimmed, 4.24)).error, null, "codec padding is tolerated");
    }
    // A stale or joined Xing count can understate the real length.
    assert.equal((await decode(encodeMp3Header(), 12)).error, null);
  }));

test("the compatibility route trusts a stated length but not one ffprobe estimated", async () => {
  const decode = (/** @type {string[]} */ probeLogs) => askDecoderWorker(
    "decode",
    new File([opaqueBytes], "quiet-intro.aac"),
    {
      stream: { codec_name: "aac", sample_rate: "8000", channels: 1, duration: "186.23" },
      output: new Uint8Array(encodeWav({ channels: silentChannels(1, 30 * 8_000), sampleRate: 8_000 })),
      probeLogs,
    },
  );
  const estimated = await decode([
    "[aac @ 0xe31990] Estimating duration from bitrate, this may be inaccurate",
  ]);
  assert.equal(estimated.type === "decoded" && estimated.asset.durationSeconds, 30);
  assert.deepEqual(estimated.type === "decoded" && estimated.asset.warnings, []);
  const stated = await decode([]);
  assert.match(stated.type === "decoded" ? stated.asset.warnings[0] : "", /should last 3:06, but only 0:30/);
});

test("ffprobe and ffmpeg only accept audio containers", async () => {
  const reply = await askDecoderWorker("decode", new File([opaqueBytes], "take.ac3"), {
    stream: { codec_name: "ac3", sample_rate: "8000", channels: 1, duration: "1" },
    output: new Uint8Array(encodeWav({ channels: silentChannels(1, 8_000), sampleRate: 8_000 })),
  });
  assert.equal(reply.type, "decoded");
  assert.equal(fakeFfmpeg.calls.length, 2, "one ffprobe call, one ffmpeg call");
  for (const args of fakeFfmpeg.calls) {
    const at = args.indexOf("-format_whitelist");
    const input = args.findIndex((arg) => arg.startsWith("input-current."));
    assert.ok(at >= 0 && at < input, "the list comes before the input it applies to");
    const formats = args[at + 1].split(",");
    for (const name of ["mp3", "aac", "ogg", "flac", "wav", "aiff", "mov", "matroska", "ac3", "eac3", "dts", "asf", "caf", "amr", "au", "wv", "ape", "tta"]) {
      assert.ok(formats.includes(name), name);
    }
    for (const name of ["hls", "concat", "sdp", "rtp", "rtsp", "sbg", "lavfi", "image2", "srt", "webm_dash_manifest"]) {
      assert.ok(!formats.includes(name), name);
    }
  }
});

test("a length ffprobe read from the file reaches the browser route, an estimate does not", async () => {
  const statedLength = async (/** @type {string[]} */ probeLogs) => {
    const reply = await askDecoderWorker("probe", new File([opaqueBytes], "cut.weba"), {
      stream: { codec_name: "opus", sample_rate: "48000", channels: 2, duration: "40" },
      probeLogs,
    });
    assert.equal(reply.type, "probed");
    return reply.type === "probed" ? reply.metadata.statedDurationSeconds : null;
  };
  assert.equal(await statedLength([]), 40);
  assert.equal(
    await statedLength(["[aac @ 0xe31990] Estimating duration from bitrate, this may be inaccurate"]),
    undefined,
  );
});

test("a WebM length counts for its audio only when nothing else can account for it", async () => {
  const statedLength = async (
    /** @type {string | undefined} */ startTime,
    /** @type {number} */ trackCount,
  ) => {
    const reply = await askDecoderWorker("probe", new File([opaqueBytes], "take.weba"), {
      stream: { codec_name: "opus", sample_rate: "48000", channels: 2, start_time: startTime },
      format: { duration: "20", nb_streams: trackCount },
    });
    assert.equal(reply.type, "probed");
    return reply.type === "probed" ? reply.metadata.statedDurationSeconds : null;
  };
  assert.equal(await statedLength("-0.007", 1), 20, "encoder delay before zero is not a late start");
  assert.equal(await statedLength("1.0", 1), 19, "audio that starts late plays for less");
  assert.equal(await statedLength("0", 2), undefined, "a video track may be the longer one");
});

/**
 * A lock manager with one queue per name. `hold` keeps the first request for a
 * name from ever being granted, as a lane whose download hangs would.
 */
function createFakeLocks({ hold = false } = {}) {
  /** @type {Array<() => void>} */
  const waiting = [];
  let held = hold;
  const grantNext = () => {
    const next = held ? undefined : waiting.shift();
    if (next) {
      held = true;
      next();
    }
  };
  return {
    waiting,
    /**
     * @param {string} _name
     * @param {{ signal: AbortSignal }} options
     * @param {() => Promise<unknown>} callback
     */
    request: (_name, { signal }, callback) => new Promise((resolve, reject) => {
      const grant = () => {
        signal.removeEventListener("abort", leave);
        void Promise.resolve().then(callback).then(resolve, reject).finally(() => {
          held = false;
          grantNext();
        });
      };
      const leave = () => {
        waiting.splice(waiting.indexOf(grant), 1);
        reject(signal.reason);
      };
      signal.addEventListener("abort", leave, { once: true });
      waiting.push(grant);
      grantNext();
    }),
  };
}

test("two workers never load the ffmpeg core at the same time", async () => {
  Object.assign(fakeFfmpeg, { loads: 0, failLoads: 0, stream: ffprobeStream(44_100) });
  let loading = 0;
  let mostAtOnce = 0;
  fakeFfmpeg.duringLoad = async () => {
    loading += 1;
    mostAtOnce = Math.max(mostAtOnce, loading);
    await new Promise((resolve) => setTimeout(resolve, 5));
    loading -= 1;
  };
  try {
    const locks = createFakeLocks();
    const lanes = [await startDecoderWorker({ locks }), await startDecoderWorker({ locks })];
    const replies = await Promise.all(
      lanes.map((lane) => lane.ask("probe", new File([opaqueBytes], "opaque.m4a"))),
    );
    assert.deepEqual(replies.map((reply) => reply.type), ["probed", "probed"]);
    assert.equal(fakeFfmpeg.loads, 2);
    assert.equal(mostAtOnce, 1);
  } finally {
    fakeFfmpeg.duringLoad = undefined;
  }
});

test("a core lock that is never granted only delays the load", async (t) => {
  Object.assign(fakeFfmpeg, { loads: 0, failLoads: 0, stream: ffprobeStream(44_100) });
  const patience = new AbortController();
  t.mock.method(AbortSignal, "timeout", () => patience.signal);
  const locks = createFakeLocks({ hold: true });
  const lane = await startDecoderWorker({ locks });
  const reply = lane.ask("probe", new File([opaqueBytes], "opaque.m4a"));
  await waitUntil(() => locks.waiting.length === 1);
  assert.equal(fakeFfmpeg.loads, 0, "it waits its turn first");
  patience.abort(new DOMException("Timed out", "TimeoutError"));
  assert.equal((await reply).type, "probed");
  assert.equal(fakeFfmpeg.loads, 1);
  assert.equal(locks.waiting.length, 0);
});

test("canceling a job that waits for the core lock leaves the queue without loading", async () => {
  Object.assign(fakeFfmpeg, { loads: 0, failLoads: 0, stream: ffprobeStream(44_100) });
  const locks = createFakeLocks({ hold: true });
  const lane = await startDecoderWorker({ locks });
  const reply = lane.ask("probe", new File([opaqueBytes], "opaque.m4a"));
  await waitUntil(() => locks.waiting.length === 1);
  lane.cancel();
  const settled = await reply;
  assert.equal(settled.type === "error" && settled.code, "cancelled");
  assert.equal(locks.waiting.length, 0);
  assert.equal(fakeFfmpeg.loads, 0);
});
