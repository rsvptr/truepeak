// React server-render smoke for the TSX loader and a real result component.
// Run: npm run test:render
import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

process.env.TRUEPEAK_RENDER_SMOKE = "1";
const navigationStubUrl = `data:text/javascript,${encodeURIComponent(`
  export function usePathname() { throw new Error("navigation smoke stub called"); }
  export function useSearchParams() { throw new Error("navigation smoke stub called"); }
`)}`;
const imageStubUrl = `data:text/javascript,${encodeURIComponent(`
  export default function Image() { return null; }
`)}`;
const navigationLoaderUrl = `data:text/javascript,${encodeURIComponent(`
  export async function resolve(specifier, context, nextResolve) {
    if (specifier === "next/navigation") {
      return { url: ${JSON.stringify(navigationStubUrl)}, shortCircuit: true };
    }
    if (specifier === "next/image") {
      return { url: ${JSON.stringify(imageStubUrl)}, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  }
`)}`;
register(navigationLoaderUrl, import.meta.url);
register("./alias-loader.mjs", import.meta.url);

/** @typedef {import("../../src/types/audio.ts").AnalysisJob} AnalysisJob */
/** @typedef {import("../../src/audio/decode-budget.ts").DecodeFailureCode} DecodeFailureCode */
/** @typedef {import("../../src/components/workspace-contexts.tsx").WorkspaceCommandContextValue} WorkspaceCommandContextValue */
/** @typedef {import("../../src/components/workspace-contexts.tsx").WorkspaceSessionContextValue} WorkspaceSessionContextValue */
/**
 * @template T
 * @typedef {{ children: import("react").ReactNode, value: T }} ProviderProps
 */

const dynamicStub = (await import("next/dynamic")).default;
test("next/dynamic resolves to the Node stub", () => {
  assert.equal(typeof dynamicStub, "function");
});

// Imported before the window stub below: uPlot reads `document` at module load
// whenever `window` exists, and this module only needs the pure helper.
const { chartRange, highestSampleIndex, toLoudnessChartSeries, toNullGappedSeries } = await import("../../src/components/timeline-chart.tsx");
const { atLeast } = await import("../../src/lib/chart-scale.ts");
const { scrubUrl } = await import("../../src/components/telemetry.tsx");

/**
 * @param {ReturnType<typeof chartRange>} range
 * @param {number | null} min
 * @param {number | null} max
 */
function shownRange(range, min, max) {
  // uPlot passes null for a view without values; its types leave that out.
  return range(/** @type {uPlot} */ ({}), /** @type {number} */ (min), /** @type {number} */ (max), "y");
}

test("silence and a fade leave the peak chart its scale", () => {
  const range = chartRange(3, 40, () => -1);
  for (const quietest of [-144, -96.5, -60]) {
    const [min, max] = shownRange(range, quietest, 0.35);
    assert.ok(min != null && max != null && min >= -50 && min <= -39.65, `${quietest} dBTP gave ${min}`);
    assert.ok(max >= 0.35);
  }
  // A narrower range is left alone, and all silence is still a scale.
  const [narrow] = shownRange(range, -12, -3);
  assert.ok(narrow != null && narrow <= -12 && narrow >= -15);
  const [silentMin, silentMax] = shownRange(range, -144, -144);
  assert.ok(silentMin != null && silentMax != null && silentMin < -144 && silentMax > -144);
});

test("the loudness chart keeps quiet passages and has a scale where it has no values", () => {
  const range = chartRange(6, Infinity, () => -14);
  const [quiet] = shownRange(range, -62, -9);
  assert.ok(quiet != null && quiet <= -62);
  const [min, max] = shownRange(range, null, null);
  assert.ok(min != null && max != null && min <= -73 && max >= -67);
});

test("silence is a gap in the loudness chart, unless the file has nothing else", () => {
  const timeline = (/** @type {number[]} */ momentary, /** @type {number[]} */ shortTerm) => ({
    stepDurationSeconds: 0.1,
    timeSeconds: Float32Array.from(momentary, (_, index) => (index + 1) / 10),
    momentaryLufs: Float32Array.from(momentary),
    shortTermLufs: Float32Array.from(shortTerm),
    truePeakDbtp: new Float32Array(momentary.length),
  });
  const { NaN: gap } = Number;
  assert.deepEqual(
    toLoudnessChartSeries(timeline([gap, -70, -14, -69.5, -70], [gap, gap, -70, -20, -21])),
    [[null, null, -14, -69.5, null], [null, null, null, -20, -21]],
  );
  assert.deepEqual(toLoudnessChartSeries(timeline([gap, -70, -70], [gap, gap, -70])), [[null, -70, -70], [null, null, -70]]);
});

test("the highest sample is found across gaps, ties and short files", () => {
  const { NaN: gap } = Number;
  assert.equal(highestSampleIndex([gap, gap, -20, -8, gap, -12]), 3);
  assert.equal(highestSampleIndex([-20, -8, -12, -8]), 1, "the first of two equal peaks");
  assert.equal(highestSampleIndex([-20, -8, -12, -9, -30], 2), 3, "only inside the view");
  assert.equal(highestSampleIndex([-20, -8, -12, -9, -30], 2, 3), 2);
  assert.equal(highestSampleIndex([gap, -70, -70, -70]), 3, "nothing stands out in silence");
  assert.equal(highestSampleIndex([gap, gap, -14, gap]), 2);
  assert.equal(highestSampleIndex([gap, gap]), 1, "no value at all");
  assert.equal(highestSampleIndex([]), -1);
});

test("a range lane never spreads near-equal files over its whole width", () => {
  const { min, max } = atLeast(-14.09, -13.89, 6);
  assert.ok(Math.abs(max - min - 6) < 1e-9 && Math.abs((min + max) / 2 + 13.99) < 1e-9);
  assert.deepEqual(atLeast(-24, -8, 6), { min: -24, max: -8 });
  assert.deepEqual(atLeast(-1, -1, 3), { min: -2.5, max: 0.5 });
});

test("telemetry drops the query values that can name local files", () => {
  const url = "https://truepeak.test/?ui=advanced&search=master.wav&job=analysis-1&reference=analysis-2";
  assert.deepEqual(scrubUrl({ type: "pageview", url }), {
    type: "pageview",
    url: "https://truepeak.test/?ui=advanced",
  });
});

test("render smoke covers actionable errors, view-only hints, paused rows, circuit retry, one batch-idle summary, and null-gapped loudness series", async () => {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      /** @param {string} query */
      matchMedia: (query) => ({
        matches: false,
        media: query,
        onchange: null,
        addEventListener: () => undefined,
        removeEventListener: () => undefined,
        addListener: () => undefined,
        removeListener: () => undefined,
        dispatchEvent: () => false,
      }),
    },
  });

  try {
    const {
      buildBatchIdleAnnouncement,
      buildKeptForPeersNotice,
      buildRecoveryNotice,
      buildReplacedNotice,
      composeJobError,
      getJobErrorDisplay,
      getViewOnlyHint,
    } = await import("../../src/lib/job-ui.ts");
    const {
      DEFAULT_DECODE_BUDGET,
      decodeFailureSummary,
      describeDeviceDecodeLimit,
    } = await import("../../src/audio/decode-budget.ts");
    const { SimpleResultsTable } = await import(
      "../../src/components/simple-results-table.tsx"
    );
    const { InspectorPanel } = await import(
      "../../src/components/inspector-panel.tsx"
    );
    const { WorkspaceCommandProvider, WorkspaceSessionProvider } = await import(
      "../../src/components/workspace-contexts.tsx"
    );
    const { WorkspaceNotices } = await import(
      "../../src/components/workspace-notices.tsx"
    );
    const { deriveSessionStats } = await import("../../src/lib/session-selectors.ts");
    const { makeAnalysisJob } = await import("./lib/job-fixtures.mjs");
    const fileName = "render-smoke.wav";
    const badgeText = "queued";
    const rawLimitError =
      "Audio source is 536,870,913 bytes; the safe decode limit is 536,870,912 bytes.";
    const actionableLimitError = composeJobError(
      decodeFailureSummary("source-budget-exceeded", DEFAULT_DECODE_BUDGET),
      rawLimitError,
    );
    const restoredJob = makeAnalysisJob({
      id: "render-restored",
      fileName: "restored-result.wav",
      mimeType: "audio/wav",
      status: "complete",
      createdAt: "2026-09-04T00:00:00.000Z",
      progressPercent: 1,
      progressLabel: "Complete",
      restored: true,
    });
    const html = renderToStaticMarkup(
      createElement(SimpleResultsTable, {
        analysisMode: "measure-only",
        jobs: [
          makeAnalysisJob({
            id: "render-smoke",
            fileName,
            mimeType: "audio/wav",
            status: badgeText,
            createdAt: "2026-09-04T00:00:00.000Z",
            progressPercent: 0,
            progressLabel: "Queued",
          }),
          makeAnalysisJob({
            id: "render-paused",
            fileName: "paused.wav",
            mimeType: "audio/wav",
            status: "queued",
            createdAt: "2026-09-04T00:00:01.000Z",
            progressPercent: 0,
            progressLabel: "Paused: analysis stopped",
          }),
          makeAnalysisJob({
            id: "render-failed",
            fileName: "too-large.wav",
            mimeType: "audio/wav",
            status: "failed",
            createdAt: "2026-09-04T00:00:02.000Z",
            progressPercent: 1,
            progressLabel: "Resource limit",
            error: actionableLimitError,
          }),
          restoredJob,
        ],
        selectedJobId: null,
        onCancelJob: () => undefined,
        onOpenJob: () => undefined,
        onRemoveJob: () => undefined,
        onRetryJob: () => undefined,
      }),
    );

    assert.ok(html.includes(fileName), "rendered output should contain the file name");
    assert.ok(html.includes(`>${badgeText}<`), "rendered output should contain the status badge");
    assert.ok(html.includes(">Paused<"), "a circuit-open queued row should render as paused");
    assert.ok(
      html.includes("On this device, source files can be up to 512 MB"),
      "the visible refusal should state the resolved device limit",
    );
    assert.ok(
      html.includes("Try a smaller file or another device."),
      "the visible refusal should keep the recovery advice in its summary",
    );
    assert.equal(
      html.match(/Technical details/g)?.length,
      1,
      "the queue should server-render one breakpoint presentation instead of both hidden branches",
    );
    assert.ok(
      html.includes(">Restored<"),
      "restored rows should be marked as restored",
    );

    const scaleHtml = renderToStaticMarkup(
      createElement(SimpleResultsTable, {
        analysisMode: "targeted",
        jobs: Array.from({ length: 61 }, (_, index) => makeAnalysisJob({
          id: `scale-${index}`,
          fileName: `scale-${index}.wav`,
          mimeType: "audio/wav",
          status: "queued",
          createdAt: new Date(index).toISOString(),
          progressPercent: 0,
          progressLabel: "Queued",
        })),
        selectedJobId: null,
        onCancelJob: () => undefined,
        onOpenJob: () => undefined,
        onRemoveJob: () => undefined,
        onRetryJob: () => undefined,
      }),
    );
    assert.equal(
      scaleHtml.match(/data-job-id=/g)?.length,
      60,
      "the simple queue should mount at most one 60-row window",
    );
    assert.ok(scaleHtml.includes("Showing 1–60 of 61 files"));

    const errorDisplay = getJobErrorDisplay(actionableLimitError);
    assert.ok(errorDisplay?.summary.includes("Try a smaller file"));
    assert.equal(errorDisplay?.detail, rawLimitError);
    assert.equal(
      describeDeviceDecodeLimit(DEFAULT_DECODE_BUDGET),
      "On this device, source files can be up to 512 MB, with working memory for about 12 minutes of stereo 48 kHz audio.",
    );
    /** @type {DecodeFailureCode[]} */
    const failureCodes = [
      "cancelled",
      "source-budget-exceeded",
      "decoded-budget-exceeded",
      "output-budget-exceeded",
      "channel-limit-exceeded",
      "frame-limit-exceeded",
      "duration-limit-exceeded",
      "time-limit-exceeded",
      "truncated-output",
      "invalid-metadata",
      "metadata-unavailable",
      "decoder-busy",
      "decode-failed",
    ];
    for (const code of failureCodes) {
      const summary = decodeFailureSummary(code, DEFAULT_DECODE_BUDGET);
      assert.ok(summary.length > 0, `${code} should have a plain summary`);
      assert.doesNotMatch(
        summary,
        /\b\d{6,}\b|\b\d+\s*ms\b|uncaught|worker failed/i,
        `${code} should not expose raw internal values`,
      );
      if (code !== "cancelled") {
        assert.match(
          summary,
          /try|export|split|re-export|wait/i,
          `${code} should include a next step`,
        );
      }
    }
    assert.ok(
      getJobErrorDisplay(rawLimitError)?.summary.includes("Try a smaller file"),
      "legacy raw limit failures should map to actionable copy",
    );
    assert.ok(getViewOnlyHint(restoredJob)?.includes("Add the source file again"));
    assert.ok(
      getViewOnlyHint({ ...restoredJob, restored: undefined, imported: true })?.includes(
        "has not been verified against local audio",
      ),
    );

    /** @type {AnalysisJob[]} */
    const batchJobs = [
      { ...restoredJob, id: "batch-complete", restored: undefined },
      { ...restoredJob, id: "batch-failed", restored: undefined, status: "failed" },
      { ...restoredJob, id: "batch-canceled", restored: undefined, status: "canceled" },
    ];
    assert.equal(
      buildBatchIdleAnnouncement(
        batchJobs,
        new Set(["batch-complete", "batch-failed", "batch-canceled"]),
      ),
      "All 3 files finished. 1 completed, 1 failed, 1 canceled.",
    );
    assert.equal(
      buildBatchIdleAnnouncement(
        [{ ...restoredJob, id: "batch-paused", status: "queued" }],
        new Set(["batch-paused"]),
      ),
      null,
      "a paused queue is not a finished batch",
    );
    const recoveryNotice = buildRecoveryNotice({
      restoredCount: 2,
      invalidRecordCount: 1,
      overflowRecordCount: 0,
      interruptedFileCount: 4,
    });
    assert.ok(recoveryNotice?.includes("Restored 2 view-only results"));
    assert.ok(recoveryNotice?.includes("1 saved result was damaged and couldn't be restored."));
    assert.ok(recoveryNotice?.includes("4 files hadn't finished. Add them again to analyze them."));
    assert.ok(
      recoveryNotice?.includes(
        "Add the source files again to re-analyze them. Files that measure the same replace their view-only results.",
      ),
    );
    assert.equal(buildReplacedNotice(1), "1 restored result was replaced by the file you added.");
    assert.equal(buildReplacedNotice(3), "3 restored results were replaced by the files you added.");
    assert.equal(
      buildKeptForPeersNotice("clear", 3),
      "Cleared this session. 3 saved results were kept because another TruePeak tab that still looks open owns them. They may come back here after a reload. Clear the session in that tab too.",
    );
    assert.equal(
      buildKeptForPeersNotice("remove", 1),
      "1 saved result was kept because another TruePeak tab that still looks open owns it. It may come back here after a reload. Remove it in that tab too.",
    );

    // The panel takes its job and commands from the workspace providers. It
    // reads the route, the selected job and a few commands; the rest of each
    // context value is inert filler so the providers get the complete shape
    // they declare.
    const noop = () => undefined;
    /** @type {WorkspaceCommandContextValue} */
    const commandValue = {
      currentModeLabel: "Measure only",
      currentTarget: null,
      decodeLabel: "Built-in parser",
      decodePreference: "auto",
      compatibilityDecoderAllowed: false,
      connectionSavingStatus: "normal",
      historyEnabled: false,
      isDragging: false,
      parallelPreference: "auto",
      route: {
        analysisMode: "measure-only",
        detailTab: "overview",
        uiMode: "simple",
      },
      cancelActiveJobs: noop,
      cancelJob: noop,
      clearSession: noop,
      exportCsv: noop,
      exportJson: noop,
      exportMarkdown: noop,
      exportSession: noop,
      goHome: noop,
      openCompare: noop,
      openHistory: noop,
      openPicker: noop,
      openPresetLibrary: noop,
      openSessionPicker: noop,
      requestClearFinished: noop,
      requestClearSession: noop,
      retryJob: noop,
      setAnalysisMode: noop,
      setCompatibilityDecoderAllowed: noop,
      setDecodePreference: noop,
      setDetailTab: noop,
      setParallelPreference: noop,
      setUiMode: noop,
      toggleHistory: noop,
      toggleTheme: noop,
    };
    /** @type {WorkspaceSessionContextValue} */
    const sessionValue = {
      batchProgress: null,
      completedJobs: [],
      jobs: [],
      parallelLimit: 1,
      queueCounts: { all: 0, active: 0, complete: 0, issues: 0 },
      selectedJob: restoredJob,
      sessionStats: deriveSessionStats([], null, "measure-only"),
    };
    // React's createElement types list `children` as a required prop even when
    // it is passed positionally, which is how the providers receive it here.
    const inspectorHtml = renderToStaticMarkup(
      createElement(
        WorkspaceCommandProvider,
        /** @type {ProviderProps<WorkspaceCommandContextValue>} */ ({ value: commandValue }),
        createElement(
          WorkspaceSessionProvider,
          /** @type {ProviderProps<WorkspaceSessionContextValue>} */ ({ value: sessionValue }),
          createElement(InspectorPanel, {}),
        ),
      ),
    );
    assert.ok(inspectorHtml.includes("This restored result is view-only."));

    // One silent file: its -144 marker is not a reading, so it must not widen
    // the spread, and a difference between two peaks is in dB.
    const { CompareStudio } = await import("../../src/components/compare-studio.tsx");
    const { makeAnalysisResult, makeMetrics } = await import("./lib/job-fixtures.mjs");
    const compareHtml = renderToStaticMarkup(
      createElement(CompareStudio, {
        sessionStats: deriveSessionStats(
          [-1.5, -23.44, -144].map((truePeakDbtp, index) =>
            makeAnalysisJob({
              id: `peak-${index}`,
              status: "complete",
              result: makeAnalysisResult({ metrics: makeMetrics({ truePeakDbtp }) }),
            }),
          ),
          null,
          "measure-only",
        ),
        currentTarget: null,
        analysisMode: "measure-only",
        selectedJobId: null,
        referenceId: null,
        compareView: "cards",
        compareSort: "integrated",
        compareDirection: "desc",
        compareFilter: "all",
        onReferenceIdChange: noop,
        onCompareViewChange: noop,
        onCompareSortChange: noop,
        onCompareFilterChange: noop,
        onOpenJob: noop,
      }),
    );
    assert.match(compareHtml, /True peaks span 21\.94 dB across these files\./);

    // A cut-off file: its gain and projected peak stay off every screen.
    const { AdvancedQueueRow } = await import("../../src/components/advanced-queue-row.tsx");
    const { SessionInsightsPanel } = await import("../../src/components/session-insights.tsx");
    const { makeAudioMetadata, makeTargetPreset } = await import("./lib/job-fixtures.mjs");
    const gainTarget = makeTargetPreset();
    const [cutJob, wholeJob] = [
      { id: "cut", gain: 12.34, warnings: ["This file looks incomplete. Export or copy it again."] },
      { id: "whole", gain: 3.21, warnings: [] },
    ].map(({ id, gain, warnings }) => makeAnalysisJob({
      id,
      fileName: `${id}.wav`,
      status: "complete",
      result: makeAnalysisResult({
        analysisMode: "targeted",
        target: gainTarget,
        metadata: makeAudioMetadata({ warnings }),
        metrics: makeMetrics({
          integratedLufs: -14 - gain,
          truePeakDbtp: -20,
          unclampedTargetDeltaDb: gain,
          targetDeltaDb: gain,
          projectedTruePeakDbtp: gain - 20,
        }),
      }),
    }));
    const stats = deriveSessionStats([cutJob, wholeJob], gainTarget, "targeted");
    const listProps = { analysisMode: /** @type {const} */ ("targeted"), onCancelJob: noop, onOpenJob: noop, onRemoveJob: noop, onRetryJob: noop };
    const gainScreens = [
      createElement(SimpleResultsTable, { ...listProps, jobs: [cutJob, wholeJob], selectedJobId: null }),
      createElement("div", null, [cutJob, wholeJob].map((job) =>
        createElement(AdvancedQueueRow, { ...listProps, key: job.id, job, selected: false }),
      )),
      createElement(SessionInsightsPanel, {
        sessionStats: stats,
        currentTarget: gainTarget,
        analysisMode: "targeted",
        historyEnabled: false,
        recentSessionCount: 0,
        onOpenCompare: noop,
        onOpenJob: noop,
      }),
      .../** @type {const} */ (["cards", "board", "table"]).map((compareView) => createElement(CompareStudio, {
        sessionStats: stats,
        currentTarget: gainTarget,
        analysisMode: "targeted",
        selectedJobId: null,
        referenceId: null,
        compareView,
        compareSort: "integrated",
        compareDirection: "desc",
        compareFilter: "all",
        onReferenceIdChange: noop,
        onCompareViewChange: noop,
        onCompareSortChange: noop,
        onCompareFilterChange: noop,
        onOpenJob: noop,
      })),
      .../** @type {const} */ (["overview", "metadata"]).map((detailTab) => createElement(
        WorkspaceCommandProvider,
        /** @type {ProviderProps<WorkspaceCommandContextValue>} */ ({
          value: { ...commandValue, route: { analysisMode: "targeted", detailTab, uiMode: "advanced" } },
        }),
        [cutJob, wholeJob].map((selectedJob) => createElement("div", { key: selectedJob.id }, createElement(
          WorkspaceSessionProvider,
          /** @type {ProviderProps<WorkspaceSessionContextValue>} */ ({ value: { ...sessionValue, selectedJob } }),
          createElement(InspectorPanel, {}),
        ))),
      )),
    ].map((screen) => renderToStaticMarkup(screen));
    for (const screen of gainScreens) {
      assert.ok(screen.includes("+3.21 dB"), "a whole file shows its gain");
      assert.ok(!screen.includes("12.34 dB"), "a cut-off file shows no gain");
      assert.ok(!screen.includes("-7.66 dBTP"), "a cut-off file shows no projected peak");
    }

    const circuitWarning =
      "Analysis is paused because the browser could not keep its local workers running. Retry analysis. If it fails again, reload the page.";
    const noticesHtml = renderToStaticMarkup(
      createElement(WorkspaceNotices, {
        persistentWarning: circuitWarning,
        transientNotice: null,
        persistentAction: {
          label: "Retry analysis",
          onClick: () => undefined,
        },
      }),
    );
    assert.ok(noticesHtml.includes(circuitWarning));
    assert.ok(noticesHtml.includes(">Retry analysis<"));

    // uPlot reads a gap as null only, so the NaN sentinels in the typed loudness
    // series must be translated before the hand-off or the chart draws nothing.
    const loudnessSeries = toNullGappedSeries(
      new Float32Array([Number.NaN, -14.25, Number.POSITIVE_INFINITY, -9.5]),
    );
    assert.deepEqual(
      loudnessSeries,
      [null, -14.25, null, -9.5],
      "non-finite timeline samples should become null gaps",
    );
    assert.ok(
      loudnessSeries.every((value) => !Number.isNaN(value)),
      "the loudness series handed to uPlot should contain no NaN",
    );
  } finally {
    if (previousWindow) {
      Object.defineProperty(globalThis, "window", previousWindow);
    } else {
      Reflect.deleteProperty(globalThis, "window");
    }
    delete process.env.TRUEPEAK_RENDER_SMOKE;
  }
});

test("history cards show the screen verdict names, and Home states whether analytics are on", async () => {
  const { RecentSessionsPanel } = await import("../../src/components/history-panels.tsx");
  const { HomeStage } = await import("../../src/components/home-stage.tsx");
  const { WorkspaceCommandProvider } = await import("../../src/components/workspace-contexts.tsx");
  const { makeRecentSessionEntry } = await import("./lib/job-fixtures.mjs");

  const history = renderToStaticMarkup(createElement(RecentSessionsPanel, {
    recentSessions: ["Too hot", "Ceiling-limited"].map((complianceLabel, index) =>
      makeRecentSessionEntry({ id: `stored-${index}`, analysisMode: "targeted", targetLabel: "Streaming standard", complianceLabel }),
    ),
  }));
  assert.ok(history.includes(">Too loud<") && history.includes(">Peak problem<"));
  assert.ok(!history.includes("Too hot") && !history.includes("Ceiling-limited"));
  assert.ok(!history.includes(">Incomplete<"));
  const incomplete = renderToStaticMarkup(createElement(RecentSessionsPanel, {
    recentSessions: [makeRecentSessionEntry({ incomplete: true })],
  }));
  assert.ok(incomplete.includes(">Incomplete<"));

  // Home reads only these from the commands while its options are closed.
  const commands = /** @type {WorkspaceCommandContextValue} */ (/** @type {unknown} */ ({
    currentModeLabel: "Measure only",
    currentTarget: null,
    decodePreference: "auto",
    isDragging: false,
    route: { analysisMode: "measure-only", detailTab: "overview", uiMode: "simple" },
  }));
  const home = (/** @type {boolean} */ telemetryEnabled) => renderToStaticMarkup(createElement(
    WorkspaceCommandProvider,
    /** @type {ProviderProps<WorkspaceCommandContextValue>} */ ({ value: commands }),
    createElement(HomeStage, { supportedFormats: ["WAV"], decodeOptions: [{ id: "auto", label: "Auto", description: "" }], parallelLimit: 1, telemetryEnabled }),
  ));
  const off = "This site collects no usage analytics";
  const on = "This site collects usage analytics. They never include audio or results";
  assert.ok(home(false).includes(off) && !home(false).includes(on));
  assert.ok(home(true).includes(on) && !home(true).includes(off));
});
