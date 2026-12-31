"use client";

import { memo, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent, type Ref } from "react";
import uPlot from "uplot";
import { ChevronDown, ChevronLeft, ChevronRight, ChevronUp, Download, RotateCcw, ZoomIn, ZoomOut } from "lucide-react";
import { useMediaQuery } from "@/hooks/use-media-query";
import { isTruePeakOverLimit } from "@/audio/compliance";
import { atLeast, LOUDNESS_MIN_SPAN_LU, PEAK_MIN_SPAN_DB } from "@/lib/chart-scale";
import {
  fileNameTimestamp,
  formatDuration,
  formatLoudnessReading,
  formatPeakDbtp,
  formatPresetLufs,
  formatPresetPeakDbtp,
  formatTimelineTime,
  LOUDNESS_FLOOR_LUFS,
} from "@/lib/format";
import { FORCED_COLORS_PRESSED } from "@/lib/status-tone";
import { clamp, cn, downloadTextFile } from "@/lib/utils";
import { MetricReading } from "@/components/metric-reading";
import { Button } from "@/components/ui/button";
import type { AnalysisTimeline, TargetPreset } from "@/types/audio";

interface TimelineChartProps {
  timeline: AnalysisTimeline;
  /** The target the result was judged against; null draws no reference lines. */
  target: TargetPreset | null;
}

interface XDomain {
  min: number;
  max: number;
}

// Order matches the loudness plot's series 1 and 2. The two lines cross often,
// so they differ in weight as well as hue. Not a dash: the reference lines are
// dashed, and a dash dissolves in a dense trace.
const LOUDNESS_SERIES = [
  { label: "Momentary", token: "--chart-momentary", width: 1.25 },
  { label: "Short-term", token: "--chart-shortterm", width: 2.75 },
] as const;

// Rows shown in the on-screen data table are downsampled to a readable count;
// the CSV download always covers every sample.
const MAX_TABLE_ROWS = 200;
// How far one step along a zoomed timeline goes, as a share of what is shown.
const PAN_STEP = 0.5;
const ZOOM_IN_FACTOR = 0.6;
const ZOOM_OUT_FACTOR = 1 / 0.6;
const MIN_ZOOM_SPAN_SECONDS = 1;
const ZOOM_EPSILON_SECONDS = 1e-3;
// The x-axis steps. None is finer than a label can show, so two ticks never
// carry the same one.
const X_AXIS_INCREMENTS = [0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600];
// uPlot's default 50px y-axis gutter clips unit-suffixed ticks such as
// "-15.0 LUFS" down to "0 LUFS".
const Y_AXIS_SIZE = 92;
// On a phone that gutter takes a third of the plot, so below this chart width
// the ticks are plain numbers and only the heading above the chart has the unit.
const NARROW_CHART_PX = 480;
const NARROW_Y_AXIS_SIZE = 50;
// How far below its highest visible peak the peak chart reaches. Silence and the
// end of a fade go down to -144 dBTP, and a scale that follows them draws a peak
// over the limit one pixel tall. The line leaves through the bottom edge instead.
const PEAK_MAX_SPAN_DB = 40;
// A touch has to travel this far before it is read as a scrub (horizontal) or
// left to the page as a scroll (vertical).
const TOUCH_AXIS_LOCK_PX = 10;
const numberFormatter = new Intl.NumberFormat("en-GB");

function readThemeToken(name: string, fallback: string) {
  const value = getComputedStyle(document.documentElement)
    .getPropertyValue(name)
    .trim();
  return value || fallback;
}

function minMax(values: Iterable<number>) {
  let min = Infinity;
  let max = -Infinity;
  for (const value of values) {
    if (value < min) {
      min = value;
    }
    if (value > max) {
      max = value;
    }
  }
  return { min, max };
}

// uPlot's default y range (10% padding snapped outwards), with a narrow data
// range first widened to `minSpan` around its centre and a wide one cut to
// `maxSpan` below its top. A reference line close to the data is brought into
// view. A distant one is not: reaching for it would flatten the series, so the
// heading says it is out of view instead. Exported for `validate-render-smoke.mjs`.
export function chartRange(
  minSpan: number,
  maxSpan: number,
  readReference: () => number | undefined,
): uPlot.Range.Function {
  return (_self, min, max) => {
    // Zoomed into silence, the loudness chart has no value to scale to.
    let dataMax = max ?? LOUDNESS_FLOOR_LUFS;
    let dataMin = Math.max(min ?? dataMax, dataMax - maxSpan);
    const reference = readReference();
    const reach = Math.max(minSpan, (dataMax - dataMin) / 2);
    if (reference != null && reference >= dataMin - reach && reference <= dataMax + reach) {
      dataMin = Math.min(dataMin, reference);
      dataMax = Math.max(dataMax, reference);
    }
    const range = atLeast(dataMin, dataMax, minSpan);
    return uPlot.rangeNum(range.min, range.max, 0.1, true);
  };
}

// A draw hook that keeps a dashed reference line in place and notes in the
// chart's heading when the value is outside the view. The line is an element,
// not a canvas stroke, so theme tokens and forced colors reach it through CSS.
// It sits in uPlot's layer below the canvas, so it can never cover the series.
function referenceLineHook(readValue: () => number | undefined, note: () => HTMLElement | null) {
  const line = document.createElement("div");
  line.className = "tp-chart-reference";

  return (plot: uPlot) => {
    const value = readValue();
    const { min, max } = plot.scales.y;
    if (value == null || min == null || max == null) {
      line.remove();
      return;
    }
    const outside = value > max ? " (above this view)" : value < min ? " (below this view)" : "";
    const noteElement = note();
    if (noteElement) {
      noteElement.textContent = outside;
    }
    if (outside) {
      line.remove();
      return;
    }
    line.style.top = `${plot.valToPos(value, "y")}px`;
    plot.under.append(line);
  };
}

function isNarrowChart(plot: uPlot) {
  return plot.width < NARROW_CHART_PX;
}

/** Highest finite value from `start` up to `end`, or null when there is none. */
function maxInRange(series: Float32Array, start: number, end: number) {
  let max: number | null = null;
  for (let index = start; index < end; index += 1) {
    const value = series[index];
    if (Number.isFinite(value) && (max == null || value > max)) {
      max = value;
    }
  }
  return max;
}

/**
 * Index of the highest value from `start` up to `end`, and of the first one when
 * several tie. Where nothing stands out, as in silence, it is the last value.
 * Exported for `validate-render-smoke.mjs`.
 */
export function highestSampleIndex(series: ArrayLike<number>, start = 0, end = series.length) {
  let highest = -1;
  let last = end - 1;
  let isFlat = true;
  for (let index = start; index < end; index += 1) {
    const value = series[index];
    if (!Number.isFinite(value)) {
      continue;
    }
    if (highest >= 0 && value !== series[highest]) {
      isFlat = false;
    }
    if (highest < 0 || value > series[highest]) {
      highest = index;
    }
    last = index;
  }
  return isFlat ? last : highest;
}

// The line keeps the highest value of every pixel column, so the readout has to
// as well: on a long file a column holds many samples, and the single one uPlot
// picks reads lower than the spike under the pointer.
const highestUnderPointer: uPlot.Cursor["dataIdx"] = (plot, seriesIndex, index) => {
  if (seriesIndex === 0) {
    return index;
  }
  const values = plot.data[seriesIndex];
  const left = plot.cursor.left ?? 0;
  let best = index;
  for (let i = plot.posToIdx(left - 1); i <= plot.posToIdx(left + 1); i += 1) {
    if ((values[i] ?? -Infinity) > (values[best] ?? -Infinity)) {
      best = i;
    }
  }
  return best;
};

const timeTicks: uPlot.Axis.DynamicValues = (_plot, ticks, _axis, _space, increment) =>
  ticks.map((value) => (increment < 1 ? formatTimelineTime(value) : formatDuration(value)));

/** The floor's wording for the middle of a sentence. */
const spokenLoudness = (value: number) => formatLoudnessReading(value).replace("Below", "below");

// uPlot treats a point as a gap only when it is `null` (`v != null`); it never
// tests for NaN, so the NaN sentinels the typed loudness series carry would be
// fed into the y-scale min/max and blank the chart. Translate them once per
// timeline on the way into uPlot. Exported for `validate-render-smoke.mjs`.
export function toNullGappedSeries(series: ArrayLike<number>): Array<number | null> {
  return Array.from(series, (value) => (Number.isFinite(value) ? value : null));
}

/**
 * What the loudness chart draws. Silence is a gap: its floor of -70 LUFS is not a
 * reading, and a scale that reaches down to it flattens everything else. A file
 * with nothing above the floor keeps it, or its chart would be empty. Exported
 * for `validate-render-smoke.mjs`.
 */
export function toLoudnessChartSeries({ momentaryLufs, shortTermLufs }: AnalysisTimeline) {
  const series = [toNullGappedSeries(momentaryLufs), toNullGappedSeries(shortTermLufs)];
  const isAudible = (value: number | null) => value != null && value > LOUDNESS_FLOOR_LUFS;
  return series[0].some(isAudible)
    ? series.map((values) => values.map((value) => (isAudible(value) ? value : null)))
    : series;
}

/** The chart's name and unit, and a key for its dashed line when it has one. */
function ChartHeading({
  name,
  unit,
  reference,
  noteRef,
}: {
  name: string;
  unit: string;
  reference: string | null;
  noteRef: Ref<HTMLSpanElement>;
}) {
  return (
    <div className="mb-2 flex flex-wrap items-center justify-between gap-x-4 gap-y-1 px-1.5 text-xs sm:px-0">
      <span className="font-semibold text-[var(--ink)]">
        {name} <span className="font-normal text-[var(--muted)]">{unit}</span>
      </span>
      {reference ? (
        <span data-chart-reference="" className="flex items-center gap-2 tabular-nums text-[var(--ink)]">
          <span aria-hidden="true" className="w-5 shrink-0 border-t-2 border-dashed border-[var(--ink)]" />
          <span>
            {reference}
            <span ref={noteRef} className="text-[var(--muted)]" />
          </span>
        </span>
      ) : null}
    </div>
  );
}

export const TimelineChart = memo(function TimelineChart({ timeline, target }: TimelineChartProps) {
  const loudnessContainerRef = useRef<HTMLDivElement | null>(null);
  const peakContainerRef = useRef<HTMLDivElement | null>(null);
  const loudnessPlotRef = useRef<uPlot | null>(null);
  const peakPlotRef = useRef<uPlot | null>(null);
  const xDomainRef = useRef<XDomain | null>(null);
  // Tracks which `timeline` the charts were last built from, so a
  // theme-toggle-only (or pointer-type-only) re-instantiation can tell it
  // isn't looking at new data and should keep the user's current zoom/pan
  // instead of snapping back to the full range.
  const lastTimelineRef = useRef<AnalysisTimeline | null>(null);
  // Zoom/pan carried across a rebuild (theme toggle, pointer-type change).
  // Written by the effect's cleanup, read by the next effect body.
  const lastScaleRef = useRef<XDomain | null>(null);
  // Cursor readout cells. Their text is written imperatively from uPlot's
  // setCursor hook rather than through React state: the hook fires on every
  // pointer move, and a re-render would rebuild the data table (up to 200
  // rows) each time. React only rewrites these nodes when the JSX values
  // below change, which happens when a new timeline arrives.
  const loudnessTimeRef = useRef<HTMLElement | null>(null);
  const loudnessMomentaryRef = useRef<HTMLElement | null>(null);
  const loudnessShortTermRef = useRef<HTMLElement | null>(null);
  const loudnessStatusRef = useRef<HTMLParagraphElement | null>(null);
  const peakTimeRef = useRef<HTMLElement | null>(null);
  const peakValueRef = useRef<HTMLElement | null>(null);
  const peakReadingRef = useRef<HTMLDivElement | null>(null);
  const peakStatusRef = useRef<HTMLParagraphElement | null>(null);

  // The samples the readouts show. Kept across a rebuild, like the zoom.
  const readoutRef = useRef({ momentary: -1, shortTerm: -1, peak: -1 });

  const summaryId = useId();
  const tableId = useId();
  const chartsHintId = useId();
  // Written by the plots' draw hooks, like the readout cells above.
  const targetNoteRef = useRef<HTMLSpanElement | null>(null);
  const limitNoteRef = useRef<HTMLSpanElement | null>(null);
  const viewStatusRef = useRef<HTMLParagraphElement | null>(null);

  // How much of the timeline lies outside the view on each side.
  const [panRoom, setPanRoom] = useState({ earlier: false, later: false });
  const isZoomed = panRoom.earlier || panRoom.later;
  const [tableOpen, setTableOpen] = useState(false);
  // These buttons are the chart's legend: uPlot's own is off, because it repeats
  // the readout and its cells cannot be reached by keyboard.
  const [loudnessSeriesShown, setLoudnessSeriesShown] = useState<[boolean, boolean]>([true, true]);
  // Read inside the plot-building effect without making it a dependency: a
  // toggle must not tear down and rebuild both charts. Kept in sync from an
  // effect rather than during render.
  const loudnessSeriesShownRef = useRef(loudnessSeriesShown);
  useEffect(() => {
    loudnessSeriesShownRef.current = loudnessSeriesShown;
  }, [loudnessSeriesShown]);

  // Drag-to-zoom on a touch screen fights with native scroll panning, so it's
  // disabled for coarse pointers in favour of the explicit zoom buttons
  // below (which remain available to every input type). Hydration-safe
  // (MOB-15): reads matchMedia during render, so this never flips after mount
  // and rebuilds the uPlot instances.
  const isCoarsePointer = useMediaQuery("(pointer: coarse)");

  // uPlot reads its axis/series colours from CSS custom properties once, at
  // creation. Watch the document theme so a light/dark toggle restyles the charts.
  const [themeVersion, setThemeVersion] = useState(0);
  useEffect(() => {
    if (typeof MutationObserver === "undefined") {
      return;
    }
    const observer = new MutationObserver(() => setThemeVersion((version) => version + 1));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => observer.disconnect();
  }, []);

  // Read by the plots while they draw, so a new target only redraws them and
  // keeps the zoom. Declared before the effect that builds the plots.
  const targetRef = useRef(target);
  useEffect(() => {
    targetRef.current = target;
    loudnessPlotRef.current?.redraw();
    peakPlotRef.current?.redraw();
  }, [target]);

  const summaryText = useMemo(() => {
    const { timeSeconds, momentaryLufs, shortTermLufs, truePeakDbtp, stepDurationSeconds } = timeline;
    const sampleCount = timeSeconds.length;
    const durationSeconds = sampleCount > 0 ? timeSeconds[sampleCount - 1] + stepDurationSeconds : 0;

    const momentaryValues = momentaryLufs.filter((value): value is number => value != null && Number.isFinite(value));
    const shortTermValues = shortTermLufs.filter((value): value is number => value != null && Number.isFinite(value));
    const peakValues = truePeakDbtp.filter((value) => Number.isFinite(value));

    const parts: string[] = [
      `Timeline covers ${formatDuration(durationSeconds)} across ${sampleCount} sample${sampleCount === 1 ? "" : "s"}.`,
    ];

    if (momentaryValues.length > 0) {
      const { min, max } = minMax(momentaryValues);
      parts.push(`Momentary loudness ranges from ${spokenLoudness(min)} to ${spokenLoudness(max)}.`);
    }
    if (shortTermValues.length > 0) {
      const { min, max } = minMax(shortTermValues);
      parts.push(`Short-term loudness ranges from ${spokenLoudness(min)} to ${spokenLoudness(max)}.`);
    }
    if (peakValues.length > 0) {
      const { max } = minMax(peakValues);
      parts.push(`True peak reaches ${formatPeakDbtp(max)}.`);
    }

    if (target) {
      parts.push(
        `The target is ${formatPresetLufs(target.loudnessTargetLufs)} and the true peak limit is ${formatPresetPeakDbtp(target.truePeakCeilingDbtp)}.`,
      );
    }

    parts.push("Use the data table below for exact values, or download the full-resolution CSV.");
    return parts.join(" ");
  }, [timeline, target]);

  const tableRows = useMemo(() => {
    const { timeSeconds, momentaryLufs, shortTermLufs, truePeakDbtp } = timeline;
    const total = timeSeconds.length;
    if (total === 0) {
      return [];
    }

    const step = Math.max(1, Math.ceil(total / MAX_TABLE_ROWS));
    const rows: Array<{
      index: number;
      timeSeconds: number;
      momentaryLufs: number | null;
      shortTermLufs: number | null;
      truePeakDbtp: number | null;
    }> = [];

    // Each row carries the maximum of the samples it stands for. Picking single
    // samples instead would leave the file's highest peak out of the table.
    for (let index = 0; index < total; index += step) {
      const end = Math.min(index + step, total);
      rows.push({
        index,
        timeSeconds: timeSeconds[index],
        momentaryLufs: maxInRange(momentaryLufs, index, end),
        shortTermLufs: maxInRange(shortTermLufs, index, end),
        truePeakDbtp: maxInRange(truePeakDbtp, index, end),
      });
    }

    return rows;
  }, [timeline]);

  const isTableDownsampled = tableRows.length < timeline.timeSeconds.length;
  const rowSeconds = isTableDownsampled
    ? Number((tableRows[1].index * timeline.stepDurationSeconds).toFixed(2))
    : 0;
  // A row that covers less than a second needs the tenths, or several share a time.
  const formatRowTime =
    (tableRows[1]?.index ?? 1) * timeline.stepDurationSeconds < 1 ? formatTimelineTime : formatDuration;

  // Keyed on the timeline object so a theme toggle or resize reuses the same
  // converted arrays instead of copying both series again.
  const loudnessSeries = useMemo(() => toLoudnessChartSeries(timeline), [timeline]);

  // Where each readout starts: a problem is at the highest reading, and the last
  // sample is usually the tail.
  const { momentary: loudestIndex, peak: peakIndex } = useMemo(
    () => ({
      momentary: highestSampleIndex(timeline.momentaryLufs),
      peak: highestSampleIndex(timeline.truePeakDbtp),
    }),
    [timeline],
  );

  useEffect(() => {
    const loudnessContainer = loudnessContainerRef.current;
    const peakContainer = peakContainerRef.current;
    if (!loudnessContainer || !peakContainer) {
      return;
    }

    // Only reset the view when the underlying timeline data actually
    // changed (a new file/result). A theme toggle or pointer-type change
    // still destroys and recreates the uPlot instances (they read colours
    // from CSS variables once, at creation), but should restyle the same
    // view rather than silently discarding the user's zoom/pan.
    const timelineChanged = lastTimelineRef.current !== timeline;
    lastTimelineRef.current = timeline;
    // Read the scale the cleanup stashed, not the plot refs. React runs the
    // previous effect's cleanup before this body, and that cleanup nulls both
    // plot refs, so reading loudnessPlotRef.current here always saw null and the
    // whole preservation path was dead: a theme toggle silently reset the zoom.
    const preservedScale = timelineChanged ? null : lastScaleRef.current;
    lastScaleRef.current = null;

    loudnessPlotRef.current?.destroy();
    peakPlotRef.current?.destroy();
    loudnessContainer.innerHTML = "";
    peakContainer.innerHTML = "";

    const x = timeline.timeSeconds;
    const loudnessHeight = 250;
    const peakHeight = 220;
    // Keep the floor low enough for narrow phones (the deepest nesting leaves
    // ~204px of content width at 320px viewports); the container scrolls
    // horizontally if a chart still can't fit.
    const minChartWidth = 200;

    const domain: XDomain = {
      min: x.length > 0 ? x[0] : 0,
      max: x.length > 0 ? x[x.length - 1] : 0,
    };
    xDomainRef.current = domain;
    if (timelineChanged) {
      setPanRoom({ earlier: false, later: false });
      readoutRef.current = { momentary: loudestIndex, shortTerm: loudestIndex, peak: peakIndex };
      // The last file's readings and view are not this one's.
      for (const status of [loudnessStatusRef, peakStatusRef, viewStatusRef]) {
        if (status.current) {
          status.current.textContent = "";
        }
      }
    }

    // Keep both charts' x-axis in lockstep: dragging to zoom on either one
    // (or the explicit Zoom In/Out/Reset controls below) updates the other,
    // and both feed the zoom controls' enabled state. `getOtherPlot` is
    // read lazily inside the hook, so it sees the real instance even though
    // it's registered before that instance exists.
    const makeSyncHook = (getOtherPlot: () => uPlot | null) => (self: uPlot, key: string) => {
      if (key !== "x") {
        return;
      }
      const { min, max } = self.scales.x;
      if (min == null || max == null) {
        return;
      }
      const otherPlot = getOtherPlot();
      if (otherPlot && (otherPlot.scales.x.min !== min || otherPlot.scales.x.max !== max)) {
        otherPlot.setScale("x", { min, max });
      }
      const earlier = min > domain.min + ZOOM_EPSILON_SECONDS;
      const later = max < domain.max - ZOOM_EPSILON_SECONDS;
      setPanRoom((current) =>
        current.earlier === earlier && current.later === later ? current : { earlier, later },
      );
    };

    const dragEnabled = !isCoarsePointer;

    // Cursor readout (MOB-11): the values at the cursor, in a row under each
    // chart. The last cursor position stays on screen after the
    // pointer leaves, so there is always a value to read.
    const setText = (node: HTMLElement | null, text: string) => {
      if (node && node.textContent !== text) {
        node.textContent = text;
      }
    };

    // The two readings can come from samples a pixel apart. The time is the
    // momentary one's.
    const showLoudnessAt = (momentary: number, shortTerm = momentary) => {
      readoutRef.current.momentary = momentary;
      readoutRef.current.shortTerm = shortTerm;
      setText(loudnessTimeRef.current, formatTimelineTime(x[momentary]));
      setText(loudnessMomentaryRef.current, formatLoudnessReading(timeline.momentaryLufs[momentary]));
      setText(loudnessShortTermRef.current, formatLoudnessReading(timeline.shortTermLufs[shortTerm]));
    };
    const markPeakOverLimit = () => {
      peakReadingRef.current?.toggleAttribute(
        "data-over",
        isTruePeakOverLimit(timeline.truePeakDbtp[readoutRef.current.peak], targetRef.current),
      );
    };
    const showPeakAt = (index: number) => {
      readoutRef.current.peak = index;
      setText(peakTimeRef.current, formatTimelineTime(x[index]));
      setText(peakValueRef.current, formatPeakDbtp(timeline.truePeakDbtp[index]));
      markPeakOverLimit();
    };
    showLoudnessAt(readoutRef.current.momentary, readoutRef.current.shortTerm);
    showPeakAt(readoutRef.current.peak);

    // Announced only when an interaction ends (touch end, mouse leave), not on
    // every move, so the live region does not flood a screen reader.
    const announceLoudness = () => {
      const { momentary, shortTerm } = readoutRef.current;
      setText(
        loudnessStatusRef.current,
        `Loudness at ${formatTimelineTime(x[momentary])}: momentary ${spokenLoudness(timeline.momentaryLufs[momentary])}, short-term ${spokenLoudness(timeline.shortTermLufs[shortTerm])}.`,
      );
    };
    const announcePeak = () => {
      const index = readoutRef.current.peak;
      setText(
        peakStatusRef.current,
        `True peak at ${formatTimelineTime(x[index])}: ${formatPeakDbtp(timeline.truePeakDbtp[index])}.`,
      );
    };

    // Zooming or moving by keyboard has no pointer for the readout to follow, so
    // a moment that left the view gives way to the highest one in it. Not announced:
    // the view's own status says where the timeline is.
    const keepReadoutInView = (plot: uPlot) => {
      const { min, max } = plot.scales.x;
      if (min == null || max == null) {
        return;
      }
      const isOutside = (index: number) => x[index] < min || x[index] > max;
      // The closest samples can lie just outside. A view between two samples,
      // which only a drag can reach, has none and gets the closest one.
      let first = plot.valToIdx(min);
      let last = plot.valToIdx(max);
      if (last > first) {
        first += isOutside(first) ? 1 : 0;
        last -= isOutside(last) ? 1 : 0;
      }
      if (isOutside(readoutRef.current.momentary)) {
        showLoudnessAt(highestSampleIndex(timeline.momentaryLufs, first, last + 1));
      }
      if (isOutside(readoutRef.current.peak)) {
        showPeakAt(highestSampleIndex(timeline.truePeakDbtp, first, last + 1));
      }
    };

    const readTarget = () => targetRef.current?.loudnessTargetLufs;
    const readLimit = () => targetRef.current?.truePeakCeilingDbtp;

    loudnessPlotRef.current = new uPlot(
      {
        width: Math.max(loudnessContainer.clientWidth, minChartWidth),
        height: loudnessHeight,
        legend: { show: false },
        scales: {
          x: { time: false },
          y: { auto: true, range: chartRange(LOUDNESS_MIN_SPAN_LU, Infinity, readTarget) },
        },
        axes: [
          {
            stroke: readThemeToken("--chart-axis", "#95aca8"),
            grid: { stroke: readThemeToken("--chart-grid", "rgba(160,194,187,0.14)") },
            incrs: X_AXIS_INCREMENTS,
            values: timeTicks,
          },
          {
            stroke: readThemeToken("--chart-axis", "#95aca8"),
            grid: { stroke: readThemeToken("--chart-grid", "rgba(160,194,187,0.14)") },
            size: (plot) => (isNarrowChart(plot) ? NARROW_Y_AXIS_SIZE : Y_AXIS_SIZE),
            values: (plot, ticks) =>
              ticks.map((value) => (isNarrowChart(plot) ? value.toFixed(1) : `${value.toFixed(1)} LUFS`)),
          },
        ],
        cursor: {
          drag: { x: dragEnabled, y: false },
          dataIdx: highestUnderPointer,
        },
        series: [
          {},
          {
            stroke: readThemeToken("--chart-momentary", "#a3a0f3"),
            width: LOUDNESS_SERIES[0].width,
            spanGaps: false,
            show: loudnessSeriesShownRef.current[0],
          },
          {
            stroke: readThemeToken("--chart-shortterm", "#bbd55c"),
            width: LOUDNESS_SERIES[1].width,
            spanGaps: false,
            show: loudnessSeriesShownRef.current[1],
          },
        ],
        hooks: {
          draw: [referenceLineHook(readTarget, () => targetNoteRef.current)],
          setScale: [
            makeSyncHook(() => peakPlotRef.current),
            (plot, key) => {
              if (key === "x") {
                keepReadoutInView(plot);
              }
            },
          ],
          setCursor: [
            (plot) => {
              const [, momentary, shortTerm] = plot.cursor.idxs ?? [];
              if (momentary != null && shortTerm != null) {
                showLoudnessAt(momentary, shortTerm);
              }
            },
          ],
          // Mirrors what the chart is actually drawing back into the toggles.
          setSeries: [
            (plot) => {
              const next: [boolean, boolean] = [
                plot.series[1]?.show !== false,
                plot.series[2]?.show !== false,
              ];
              setLoudnessSeriesShown((current) =>
                current[0] === next[0] && current[1] === next[1] ? current : next,
              );
            },
          ],
        },
      },
      [x, loudnessSeries[0], loudnessSeries[1]],
      loudnessContainer,
    );

    peakPlotRef.current = new uPlot(
      {
        width: Math.max(peakContainer.clientWidth, minChartWidth),
        height: peakHeight,
        legend: { show: false },
        scales: {
          x: { time: false },
          y: { auto: true, range: chartRange(PEAK_MIN_SPAN_DB, PEAK_MAX_SPAN_DB, readLimit) },
        },
        axes: [
          {
            stroke: readThemeToken("--chart-axis", "#95aca8"),
            grid: { stroke: readThemeToken("--chart-grid", "rgba(160,194,187,0.14)") },
            incrs: X_AXIS_INCREMENTS,
            values: timeTicks,
          },
          {
            stroke: readThemeToken("--chart-axis", "#95aca8"),
            grid: { stroke: readThemeToken("--chart-grid", "rgba(160,194,187,0.14)") },
            size: (plot) => (isNarrowChart(plot) ? NARROW_Y_AXIS_SIZE : Y_AXIS_SIZE),
            values: (plot, ticks) =>
              ticks.map((value) => (isNarrowChart(plot) ? value.toFixed(1) : `${value.toFixed(2)} dBTP`)),
          },
        ],
        cursor: {
          drag: { x: dragEnabled, y: false },
          dataIdx: highestUnderPointer,
        },
        series: [
          {},
          {
            stroke: readThemeToken("--chart-truepeak", "#d066b1"),
            width: 2,
            spanGaps: true,
          },
        ],
        hooks: {
          // A new target only redraws, and it can move the limit past the reading.
          draw: [referenceLineHook(readLimit, () => limitNoteRef.current), markPeakOverLimit],
          setScale: [makeSyncHook(() => loudnessPlotRef.current)],
          setCursor: [
            (plot) => {
              const index = plot.cursor.idxs?.[1];
              if (index != null) {
                showPeakAt(index);
              }
            },
          ],
        },
      },
      [x, timeline.truePeakDbtp],
      peakContainer,
    );

    // Reapply the pre-recreation zoom/pan (if any) now that both fresh
    // instances exist. This runs through the same setScale path as a manual
    // zoom, so the sync hook mirrors it onto the other chart and restores
    // the zoom controls to match.
    if (preservedScale) {
      loudnessPlotRef.current.setScale("x", {
        min: clamp(preservedScale.min, domain.min, domain.max),
        max: clamp(preservedScale.max, domain.min, domain.max),
      });
    }

    // uPlot moves its cursor from mouse events only, so on a touch screen the
    // cursor never moves and the readout above would stay where it started
    // (MOB-11). Map a drag on the plot area onto setCursor, which fires the
    // hooks above. The listeners live on uPlot's own overlay element and go
    // away with it when the plot is destroyed below.
    const wireCursorInput = (plot: uPlot, announce: () => void) => {
      const over = plot.over;
      let startX = 0;
      let startY = 0;
      // null until the touch has moved TOUCH_AXIS_LOCK_PX, then fixed for the
      // rest of the gesture.
      let lockedAxis: "x" | "y" | null = null;

      const moveCursorTo = (touch: Touch) => {
        const bounds = over.getBoundingClientRect();
        // uPlot hides the cursor for a negative left, so keep a drag that runs
        // past the plot edge pinned to the edge instead.
        plot.setCursor({
          left: clamp(touch.clientX - bounds.left, 0, bounds.width),
          top: clamp(touch.clientY - bounds.top, 0, bounds.height),
        });
      };

      const endTouch = () => {
        const scrubbed = lockedAxis === "x";
        lockedAxis = null;
        if (scrubbed) {
          announce();
        }
      };

      over.addEventListener("mouseleave", announce);
      if (!isCoarsePointer) {
        return;
      }

      over.addEventListener(
        "touchstart",
        (event) => {
          const touch = event.touches[0];
          if (!touch) {
            return;
          }
          startX = touch.clientX;
          startY = touch.clientY;
          lockedAxis = null;
        },
        { passive: true },
      );
      over.addEventListener(
        "touchmove",
        (event) => {
          const touch = event.touches[0];
          if (!touch) {
            return;
          }
          if (lockedAxis === null) {
            const deltaX = Math.abs(touch.clientX - startX);
            const deltaY = Math.abs(touch.clientY - startY);
            if (Math.max(deltaX, deltaY) < TOUCH_AXIS_LOCK_PX) {
              return;
            }
            lockedAxis = deltaX > deltaY ? "x" : "y";
          }
          // `.u-over` is `touch-action: pan-y`, so a vertical drag is left to
          // scroll the page; only a horizontal one scrubs the cursor.
          if (lockedAxis === "y") {
            return;
          }
          if (event.cancelable) {
            event.preventDefault();
          }
          moveCursorTo(touch);
        },
        { passive: false },
      );
      over.addEventListener("touchend", endTouch);
      over.addEventListener("touchcancel", endTouch);
    };

    wireCursorInput(loudnessPlotRef.current, announceLoudness);
    wireCursorInput(peakPlotRef.current, announcePeak);

    // rAF-throttled: a CSS width transition (drawer open/close, sidebar
    // resize) fires the observer once per frame, and each callback used to
    // trigger a full uPlot redraw on both charts. Coalesce to at most one
    // setSize per animation frame (PERF-10).
    let resizeFrame: number | null = null;
    const applyResize = () => {
      resizeFrame = null;
      if (!loudnessContainerRef.current || !peakContainerRef.current) {
        return;
      }

      loudnessPlotRef.current?.setSize({
        width: Math.max(loudnessContainerRef.current.clientWidth, minChartWidth),
        height: loudnessHeight,
      });
      peakPlotRef.current?.setSize({
        width: Math.max(peakContainerRef.current.clientWidth, minChartWidth),
        height: peakHeight,
      });
    };
    const resizeObserver = new ResizeObserver(() => {
      if (resizeFrame != null) {
        cancelAnimationFrame(resizeFrame);
      }
      resizeFrame = requestAnimationFrame(applyResize);
    });

    resizeObserver.observe(loudnessContainer);
    resizeObserver.observe(peakContainer);
    return () => {
      resizeObserver.disconnect();
      if (resizeFrame != null) {
        cancelAnimationFrame(resizeFrame);
        resizeFrame = null;
      }
      // Stash the current zoom before the instances go away. This is the only
      // point at which it is still readable: the next effect body runs after
      // this cleanup has already nulled the refs.
      const plot = loudnessPlotRef.current;
      lastScaleRef.current =
        plot && plot.scales.x.min != null && plot.scales.x.max != null
          ? { min: plot.scales.x.min, max: plot.scales.x.max }
          : null;
      loudnessPlotRef.current?.destroy();
      peakPlotRef.current?.destroy();
      loudnessPlotRef.current = null;
      peakPlotRef.current = null;
    };
  }, [timeline, loudnessSeries, loudestIndex, peakIndex, themeVersion, isCoarsePointer]);

  // Shows `span` seconds from `start`, held inside the timeline, and says where
  // that is: the time axis is drawn on canvas, so a screen reader cannot read it.
  const showView = (start: number, span: number) => {
    const domain = xDomainRef.current;
    const primary = loudnessPlotRef.current;
    if (!domain || !primary) {
      return;
    }
    const min = Math.max(domain.min, Math.min(start, domain.max - span));
    const max = Math.min(domain.max, min + span);

    // The plot's own setScale hook (wired above) propagates this to the
    // other chart and refreshes the zoomed state.
    primary.setScale("x", { min, max });
    if (viewStatusRef.current) {
      viewStatusRef.current.textContent =
        min <= domain.min && max >= domain.max
          ? "Showing the whole timeline."
          : `Showing ${formatDuration(min)} to ${formatDuration(max)}.`;
    }
  };

  const readView = () => {
    const domain = xDomainRef.current ?? { min: 0, max: 0 };
    const scale = loudnessPlotRef.current?.scales.x;
    return { domain, min: scale?.min ?? domain.min, max: scale?.max ?? domain.max };
  };

  const applyZoom = (factor: number) => {
    const { domain, min, max } = readView();
    const fullSpan = Math.max(domain.max - domain.min, MIN_ZOOM_SPAN_SECONDS);
    const currentSpan = Math.max(max - min, MIN_ZOOM_SPAN_SECONDS);
    const nextSpan = clamp(currentSpan * factor, MIN_ZOOM_SPAN_SECONDS, fullSpan);
    showView((min + max) / 2 - nextSpan / 2, nextSpan);
  };

  const pan = (direction: -1 | 1) => {
    if (!(direction < 0 ? panRoom.earlier : panRoom.later)) {
      return;
    }
    const { min, max } = readView();
    showView(min + direction * (max - min) * PAN_STEP, max - min);
  };

  const resetZoom = () => {
    if (!isZoomed) {
      return;
    }
    const { domain } = readView();
    showView(domain.min, domain.max - domain.min);
  };

  const handleChartKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    // Alt+Arrow is the browser's Back and Forward.
    if (!isZoomed || event.altKey || event.ctrlKey || event.metaKey) {
      return;
    }
    const { domain, min, max } = readView();
    if (event.key === "ArrowLeft") {
      pan(-1);
    } else if (event.key === "ArrowRight") {
      pan(1);
    } else if (event.key === "Home") {
      showView(domain.min, max - min);
    } else if (event.key === "End") {
      showView(domain.max, max - min);
    } else {
      return;
    }
    event.preventDefault();
  };

  const toggleLoudnessSeries = (seriesIndex: 0 | 1) => {
    const next = !loudnessSeriesShown[seriesIndex];
    // Never hide both: an empty chart is not a useful state to be one click
    // away from.
    if (!next && !loudnessSeriesShown[seriesIndex === 0 ? 1 : 0]) {
      return;
    }
    // setSeries fires the hook above, which is what updates React state.
    loudnessPlotRef.current?.setSeries(seriesIndex + 1, { show: next });
  };

  // A file under 400 ms has samples but not one loudness value to plot.
  const hasSamples = loudnessSeries.some((series) => series.some((value) => value != null));

  const downloadTimelineCsv = () => {
    const { timeSeconds, momentaryLufs, shortTermLufs, truePeakDbtp } = timeline;
    const rows = Array.from(timeSeconds, (time, index) => {
      const momentary = momentaryLufs[index];
      const shortTerm = shortTermLufs[index];
      const peak = truePeakDbtp[index];
      return [
        time.toFixed(3),
        Number.isFinite(momentary) ? momentary.toFixed(2) : "",
        Number.isFinite(shortTerm) ? shortTerm.toFixed(2) : "",
        Number.isFinite(peak) ? peak.toFixed(2) : "",
      ].join(",");
    });
    const csv = ["time_seconds,momentary_lufs,short_term_lufs,true_peak_dbtp", ...rows].join("\n");
    downloadTextFile(
      `truepeak-timeline-${fileNameTimestamp("timeline")}.csv`,
      csv,
      "text/csv;charset=utf-8",
    );
  };

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Timeline zoom controls">
        <Button type="button" size="sm" variant="ghost" onClick={() => applyZoom(ZOOM_IN_FACTOR)} disabled={!hasSamples}>
          <ZoomIn className="h-4 w-4" aria-hidden="true" />
          <span className="sr-only sm:not-sr-only">Zoom in</span>
        </Button>
        <Button type="button" size="sm" variant="ghost" onClick={() => applyZoom(ZOOM_OUT_FACTOR)} disabled={!hasSamples}>
          <ZoomOut className="h-4 w-4" aria-hidden="true" />
          <span className="sr-only sm:not-sr-only">Zoom out</span>
        </Button>
        {/* aria-disabled, not disabled: moving to an end or resetting makes
            the button unavailable, and a native disabled button would drop
            keyboard focus to <body> mid-click. */}
        <Button type="button" size="sm" variant="ghost" onClick={() => pan(-1)} aria-disabled={!panRoom.earlier}>
          <ChevronLeft className="h-4 w-4" aria-hidden="true" />
          <span className="sr-only sm:not-sr-only">Earlier</span>
        </Button>
        <Button type="button" size="sm" variant="ghost" onClick={() => pan(1)} aria-disabled={!panRoom.later}>
          <ChevronRight className="h-4 w-4" aria-hidden="true" />
          <span className="sr-only sm:not-sr-only">Later</span>
        </Button>
        <Button type="button" size="sm" variant="ghost" onClick={resetZoom} aria-disabled={!isZoomed}>
          <RotateCcw className="h-4 w-4" aria-hidden="true" />
          Reset zoom
        </Button>
      </div>

      {hasSamples ? null : (
        <p className="rounded-[24px] border border-[var(--line)] bg-[var(--surface-1)] px-4 py-6 text-sm text-[var(--muted)]">
          No timeline data for this file.
        </p>
      )}

      <div
        className={cn("flex flex-wrap items-center gap-1.5", !hasSamples && "hidden")}
        role="group"
        aria-label="Loudness chart series"
      >
        {LOUDNESS_SERIES.map((series, index) => (
          <Button
            key={series.label}
            type="button"
            size="sm"
            variant="ghost"
            aria-pressed={loudnessSeriesShown[index]}
            onClick={() => toggleLoudnessSeries(index as 0 | 1)}
            className={cn(FORCED_COLORS_PRESSED, "border-dashed border-[var(--control-line)] line-through aria-pressed:border-solid aria-pressed:text-[var(--ink)] aria-pressed:no-underline")}
          >
            <span
              aria-hidden="true"
              className="w-4 rounded-full"
              style={{
                height: Math.ceil(series.width),
                backgroundColor: loudnessSeriesShown[index] ? `var(${series.token})` : "var(--muted)",
              }}
            />
            {series.label}
          </Button>
        ))}
      </div>

      <p id={summaryId} className={hasSamples ? "sr-only" : "hidden"}>
        {summaryText}
      </p>

      <p ref={viewStatusRef} role="status" className="sr-only" />

      <p id={chartsHintId} className="sr-only">
        When zoomed in, the left and right arrow keys move along the timeline.
      </p>

      <div
        role="group"
        aria-label="Timeline charts"
        aria-describedby={chartsHintId}
        tabIndex={0}
        onKeyDown={handleChartKeyDown}
        className={cn("space-y-3 rounded-[24px] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-[var(--accent)]", !hasSamples && "hidden")}
      >
        {/* Unpadded, exactly-measured mount: uPlot sizes itself to this element's
            clientWidth, so padding here would make the chart wider than the
            visible box. Visual padding lives on the outer, non-scrolling
            border box instead; horizontal overflow scrolls only the mount. */}
        <div className="rounded-[24px] border border-[var(--line)] bg-[var(--surface-1)] px-1.5 py-3 sm:px-3">
          <ChartHeading
            name="Loudness"
            unit="LUFS"
            reference={target ? `Target ${formatPresetLufs(target.loudnessTargetLufs)}` : null}
            noteRef={targetNoteRef}
          />
          <div className="overflow-x-auto overscroll-x-contain">
            <div
              ref={loudnessContainerRef}
              role="img"
              aria-label="Momentary and short-term loudness chart in LUFS"
              aria-describedby={summaryId}
              className="min-h-[250px] min-w-[200px]"
            />
          </div>
          <dl
            data-timeline-readout="loudness"
            className="mt-2 flex flex-wrap items-baseline gap-x-4 gap-y-1 border-t border-[var(--line)]/60 px-1.5 pt-2 text-xs sm:px-0 tabular-nums text-[var(--muted)]"
          >
            <div className="flex items-baseline gap-1.5">
              <dt>Time</dt>
              <dd ref={loudnessTimeRef} className="text-[var(--ink)]">
                {formatTimelineTime(timeline.timeSeconds[loudestIndex])}
              </dd>
            </div>
            <div className="flex items-baseline gap-1.5">
              <dt>Momentary</dt>
              <dd ref={loudnessMomentaryRef} className="text-[var(--ink)]">
                {formatLoudnessReading(timeline.momentaryLufs[loudestIndex])}
              </dd>
            </div>
            <div className="flex items-baseline gap-1.5">
              <dt>Short-term</dt>
              <dd ref={loudnessShortTermRef} className="text-[var(--ink)]">
                {formatLoudnessReading(timeline.shortTermLufs[loudestIndex])}
              </dd>
            </div>
          </dl>
          <p ref={loudnessStatusRef} role="status" className="sr-only" />
        </div>
        <div className="rounded-[24px] border border-[var(--line)] bg-[var(--surface-1)] px-1.5 py-3 sm:px-3">
          <ChartHeading
            name="True peak"
            unit="dBTP"
            reference={target ? `True peak limit ${formatPresetPeakDbtp(target.truePeakCeilingDbtp)}` : null}
            noteRef={limitNoteRef}
          />
          <div className="overflow-x-auto overscroll-x-contain">
            <div
              ref={peakContainerRef}
              role="img"
              aria-label="True peak chart in dBTP"
              aria-describedby={summaryId}
              className="min-h-[220px] min-w-[200px]"
            />
          </div>
          <dl
            data-timeline-readout="peak"
            className="mt-2 flex flex-wrap items-baseline gap-x-4 gap-y-1 border-t border-[var(--line)]/60 px-1.5 pt-2 text-xs sm:px-0 tabular-nums text-[var(--muted)]"
          >
            <div className="flex items-baseline gap-1.5">
              <dt>Time</dt>
              <dd ref={peakTimeRef} className="text-[var(--ink)]">
                {formatTimelineTime(timeline.timeSeconds[peakIndex])}
              </dd>
            </div>
            <div ref={peakReadingRef} className="group flex items-baseline gap-1.5">
              <dt>True peak</dt>
              <dd ref={peakValueRef} className="text-[var(--ink)] group-data-over:text-[var(--danger)]">
                {formatPeakDbtp(timeline.truePeakDbtp[peakIndex])}
              </dd>
              <dd className="hidden font-medium text-[var(--danger)] group-data-over:block">Over limit</dd>
            </div>
          </dl>
          <p ref={peakStatusRef} role="status" className="sr-only" />
        </div>
      </div>

      <details
        className={cn(
          "rounded-[16px] border border-[var(--line)] bg-[var(--surface-0)]/40 px-4 py-3 text-sm text-[var(--muted)]",
          !hasSamples && "hidden",
        )}
        open={tableOpen}
        onToggle={(event) => setTableOpen(event.currentTarget.open)}
      >
        <summary className="flex cursor-pointer items-center gap-2 font-semibold text-[var(--ink)]">
          {tableOpen ? <ChevronUp className="h-4 w-4" aria-hidden="true" /> : <ChevronDown className="h-4 w-4" aria-hidden="true" />}
          View timeline data table
        </summary>
        <div className="mt-3 space-y-3">
          <p className="text-xs leading-5 text-[var(--muted)]">
            {isTableDownsampled
              ? `Each row shows the highest readings in ${numberFormatter.format(rowSeconds)} seconds. Download the CSV for every sample.`
              : "Every sample in this timeline."}
          </p>
          <div className="tp-scroll-cue overflow-x-auto rounded-[12px] border border-[var(--line)]/70">
            <table id={tableId} className="w-full min-w-[420px] border-collapse text-xs tabular-nums">
              <caption className="sr-only">Loudness and true peak over time for this file</caption>
              <thead>
                <tr className="text-left text-[var(--muted)]">
                  <th scope="col" className="border-b border-[var(--line)] bg-[var(--surface-1)]/60 py-1.5 px-3">
                    Time
                  </th>
                  <th scope="col" className="border-b border-[var(--line)] bg-[var(--surface-1)]/60 py-1.5 px-3">
                    Momentary
                  </th>
                  <th scope="col" className="border-b border-[var(--line)] bg-[var(--surface-1)]/60 py-1.5 px-3">
                    Short-term
                  </th>
                  <th scope="col" className="border-b border-[var(--line)] bg-[var(--surface-1)]/60 py-1.5 px-3">
                    True peak
                  </th>
                </tr>
              </thead>
              <tbody>
                {tableRows.map((row) => (
                  <tr key={row.index}>
                    <td className="border-b border-[var(--line)]/60 px-3 py-1 text-[var(--ink)]">
                      {formatRowTime(row.timeSeconds)}
                    </td>
                    <td className="border-b border-[var(--line)]/60 px-3 py-1">
                      {formatLoudnessReading(row.momentaryLufs)}
                    </td>
                    <td className="border-b border-[var(--line)]/60 px-3 py-1">
                      {formatLoudnessReading(row.shortTermLufs)}
                    </td>
                    <td className="border-b border-[var(--line)]/60 px-3 py-1">
                      <MetricReading value={formatPeakDbtp(row.truePeakDbtp)} overCeiling={isTruePeakOverLimit(row.truePeakDbtp, target)} />
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <Button type="button" size="sm" variant="secondary" onClick={downloadTimelineCsv}>
            <Download className="h-4 w-4" aria-hidden="true" />
            Download timeline CSV
          </Button>
        </div>
      </details>
    </div>
  );
});
