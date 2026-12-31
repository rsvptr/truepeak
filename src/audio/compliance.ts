import type { AnalysisJob, AnalysisResult, TargetPreset } from "@/types/audio";
import { INCOMPLETE_AUDIO_MESSAGE_PREFIX } from "@/audio/decode-budget-core";
import { clearTargetFromMetrics } from "@/audio/targeting";
import {
  formatMeasurementNumber,
  formatPeakDbtp,
  formatPresetLufs,
  formatPresetPeakDbtp,
  formatRelativeDb,
  isSilencePeak,
  roundToMeasurementPrecision,
} from "@/lib/format";

export type ComplianceState =
  | "on-target"
  | "below-target"
  | "above-target"
  | "ceiling-limited";

// Exports and saved history store these labels, so they are not free to change.
const COMPLIANCE_LABELS: Record<ComplianceState, string> = {
  "on-target": "On target",
  "below-target": "Needs gain",
  "above-target": "Too hot",
  "ceiling-limited": "Ceiling-limited",
};

// What the screen calls each verdict.
const COMPLIANCE_SCREEN_NAMES: Record<ComplianceState, string> = {
  ...COMPLIANCE_LABELS,
  "above-target": "Too loud",
  "ceiling-limited": "Peak problem",
};

export function complianceScreenName(state: ComplianceState): string {
  return COMPLIANCE_SCREEN_NAMES[state];
}

function findIncompleteWarning(result: AnalysisResult): string | undefined {
  return result.metadata.warnings.find((warning) =>
    warning.startsWith(INCOMPLETE_AUDIO_MESSAGE_PREFIX),
  );
}

/**
 * True when the decoder read less audio than the file says it holds. The
 * readings describe only part of the program, so the file gets no verdict. Reads
 * the stored warning, so restored and imported results are covered too.
 */
export function isIncompleteResult(result: AnalysisResult): boolean {
  return findIncompleteWarning(result) != null;
}

/**
 * The gain and projected peak to show on screen. An incomplete file has none:
 * they would come from only part of the program. Exports keep the numbers.
 */
export function getShownGain(result: AnalysisResult) {
  return isIncompleteResult(result) ? clearTargetFromMetrics(result.metrics) : result.metrics;
}

/** The verdict behind a stored label, or null for one this version never wrote. */
export function complianceStateFromLabel(label: string): ComplianceState | null {
  const states = Object.keys(COMPLIANCE_LABELS) as ComplianceState[];
  return states.find((state) => COMPLIANCE_LABELS[state] === label) ?? null;
}

export interface ComplianceSummary {
  state: ComplianceState;
  label: string;
  /** What to do next, built from the rounded values shown on screen. */
  description: string;
  deltaFromTargetLufs: number;
}

interface VerdictReadings {
  deltaLu: number;
  toleranceLu: number;
  gainDb: number;
  gainIsCapped: boolean;
  truePeakDbtp: number;
  projectedTruePeakDbtp: number;
  limitDbtp: number;
  targetLufs: number;
}

/**
 * What to change in the DAW for one verdict. Takes readings already rounded to
 * display precision, so the sentence never contradicts the numbers beside it.
 */
function describeVerdict({
  deltaLu,
  toleranceLu,
  gainDb,
  gainIsCapped,
  truePeakDbtp,
  projectedTruePeakDbtp,
  limitDbtp,
  targetLufs,
}: VerdictReadings): string {
  const target = formatPresetLufs(targetLufs);
  const limit = formatPresetPeakDbtp(limitDbtp);
  const move = `${formatMeasurementNumber(Math.abs(gainDb))} dB`;
  const signedMove = formatRelativeDb(gainDb);
  const projectedPeak = formatPeakDbtp(projectedTruePeakDbtp);
  const peakIsOver = truePeakDbtp > limitDbtp;
  const projectedIsOver = projectedTruePeakDbtp > limitDbtp;
  const landingLu = roundToMeasurementPrecision(deltaLu + gainDb);
  const landsInTolerance = Math.abs(landingLu) <= toleranceLu;
  const landing = `${formatMeasurementNumber(Math.abs(landingLu))} LU below target`;

  if (Math.abs(deltaLu) <= toleranceLu) {
    if (!peakIsOver) {
      const ready = `No change needed. Loudness is within ±${toleranceLu} LU of target and true peak is ${truePeakDbtp === limitDbtp ? "at" : "under"} the limit.`;
      return projectedIsOver
        ? `${ready} Don't add the suggested ${signedMove}: it would push true peak to ${projectedPeak}, over the ${limit} limit.`
        : ready;
    }
    const over = `Loudness is on target, but true peak is over the ${limit} limit.`;
    if (gainDb > 0) {
      return `${over} Don't add the suggested ${signedMove}: it would push true peak to ${projectedPeak}. Limit the peaks first.`;
    }
    if (gainDb === 0 || projectedIsOver) {
      return `${over} Use a limiter to bring it down.`;
    }
    return landsInTolerance
      ? `${over} Turn it down ${move}.`
      : `${over} Turning it down ${move} fixes that but leaves loudness ${landing}. Use a limiter instead.`;
  }

  if (deltaLu < 0) {
    if (gainIsCapped) {
      if (gainDb < 0) {
        return `True peak is already over the ${limit} limit, so gain alone can't reach ${target}. Turning it down ${move} only fixes the peak. Use a limiter, or choose a quieter target.`;
      }
      if (gainDb === 0) {
        return `Gain alone can't reach ${target}, because true peak is already at the ${limit} limit. Use a limiter, or choose a quieter target.`;
      }
      return landsInTolerance
        ? `Turn it up ${move}. That is within tolerance and keeps true peak at ${limit}.`
        : `Gain alone can't reach ${target}. ${signedMove} is the most you can add before true peak passes ${limit}. Use a limiter, or choose a quieter target.`;
    }
    return projectedIsOver
      ? `Reaching ${target} takes ${signedMove}, which would push true peak to ${projectedPeak}, over the ${limit} limit. Limit the peaks first.`
      : `Turn it up ${move} to reach ${target}. True peak would be ${projectedPeak}.`;
  }

  if (gainIsCapped) {
    return `Turn it down ${move} to bring true peak to the ${limit} limit. ${
      landsInTolerance
        ? "That also brings loudness within tolerance."
        : `That leaves loudness ${landing}. To keep more level, use a limiter instead.`
    }`;
  }
  const turnDown = `Turn it down ${move} to reach ${target}.`;
  if (projectedIsOver) {
    return `${turnDown} True peak would still be ${projectedPeak}, over the ${limit} limit, so limit the peaks too.`;
  }
  return peakIsOver
    ? `${turnDown} True peak is over the ${limit} limit now and would drop to ${projectedPeak}.`
    : turnDown;
}

/**
 * The sentence File details shows for a result. An incomplete file says so with
 * or without a target; anything else needs one. A result with no valid loudness
 * has no verdict, so it says why and what to check.
 */
export function describeNextStep(result: AnalysisResult): string | null {
  const { metrics, target } = result;
  const incomplete = findIncompleteWarning(result);
  if (incomplete) {
    return incomplete;
  }
  if (!target) {
    return null;
  }
  const summary = getComplianceSummary(result);
  if (summary) {
    return summary.description;
  }
  if (isSilencePeak(metrics.truePeakDbtp)) {
    return "This file is silent, so there is no loudness to compare. Check that the right track was exported.";
  }
  const reason = metrics.integratedInvalidReason === "too-short"
    ? "This file is too short to compare with a target. Loudness needs at least 0.4 seconds of audio."
    : metrics.integratedInvalidReason === "below-gate"
      ? "This file is too quiet to compare with a target: everything is below -70 LUFS. Check the level it was exported at."
      : "This file has no valid loudness reading, so it can't be compared with a target.";
  return isTruePeakOverLimit(metrics.truePeakDbtp, target)
    ? `${reason} True peak is over the ${formatPresetPeakDbtp(target.truePeakCeilingDbtp)} limit.`
    : reason;
}

/** Compares at display precision, like the verdict. */
export function isTruePeakOverLimit(
  truePeakDbtp: number | null | undefined,
  target: TargetPreset | null,
): boolean {
  return truePeakDbtp != null && target != null &&
    roundToMeasurementPrecision(truePeakDbtp) > roundToMeasurementPrecision(target.truePeakCeilingDbtp);
}

// Results are replaced and never changed in place (retargeting builds a new
// one), and the session statistics ask for the same verdict several times per
// file on every completion.
const summaryCache = new WeakMap<AnalysisResult, ComplianceSummary | null>();

/** Null without a target, without a valid loudness, or for an incomplete file. */
export function getComplianceSummary(result: AnalysisResult): ComplianceSummary | null {
  let summary = summaryCache.get(result);
  if (summary === undefined) {
    summary = buildComplianceSummary(result);
    summaryCache.set(result, summary);
  }
  return summary;
}

function buildComplianceSummary(result: AnalysisResult): ComplianceSummary | null {
  if (!result.target || isIncompleteResult(result)) {
    return null;
  }

  if (result.metrics.integratedValid === false) {
    return null;
  }

  // Compliance uses the same 0.01 precision as the UI and reports. Round each
  // displayed operand first so a verdict cannot disagree with equal-looking
  // values at a tolerance or true-peak boundary.
  const measuredIntegratedLufs = roundToMeasurementPrecision(result.metrics.integratedLufs);
  const targetLoudnessLufs = roundToMeasurementPrecision(result.target.loudnessTargetLufs);
  const deltaFromTargetLufs = roundToMeasurementPrecision(
    measuredIntegratedLufs - targetLoudnessLufs,
  );
  const window = roundToMeasurementPrecision(result.target.toleranceLufs);
  const withinTolerance = Math.abs(deltaFromTargetLufs) <= window;
  const ceilingDbtp = roundToMeasurementPrecision(result.target.truePeakCeilingDbtp);
  const truePeakDbtp = roundToMeasurementPrecision(result.metrics.truePeakDbtp);
  const exceedsCeiling = truePeakDbtp > ceilingDbtp;
  // Which peak the verdict must judge depends on what the user is going to do
  // with the file. Inside tolerance they ship it as measured, so the measured
  // peak is the one that matters. Outside tolerance they apply the suggested
  // gain, so the peak AFTER that move decides whether the file lands compliant.
  // Falls back to the measured peak on legacy records written before
  // projectedTruePeakDbtp existed.
  const projectedTruePeakDbtp = roundToMeasurementPrecision(
    result.metrics.projectedTruePeakDbtp ?? result.metrics.truePeakDbtp,
  );
  const projectedExceedsCeiling = projectedTruePeakDbtp > ceilingDbtp;
  const verdict = (state: ComplianceState): ComplianceSummary => ({
    state,
    label: COMPLIANCE_LABELS[state],
    description: describeVerdict({
      deltaLu: deltaFromTargetLufs,
      toleranceLu: window,
      gainDb: roundToMeasurementPrecision(result.metrics.targetDeltaDb ?? -deltaFromTargetLufs),
      gainIsCapped: result.metrics.normalizationLimited,
      truePeakDbtp,
      projectedTruePeakDbtp,
      limitDbtp: ceilingDbtp,
      targetLufs: targetLoudnessLufs,
    }),
    deltaFromTargetLufs,
  });

  // The verdict must reflect the WORST of the loudness-vs-tolerance and
  // true-peak-vs-ceiling axes. It keys off the MEASURED true peak, not the
  // normalizationLimited flag alone: a file already inside the loudness tolerance
  // whose measured peak sits under/at the ceiling is fully deliverable and reads
  // on-target even when the residual move to hit dead-centre target was capped
  // (that cap is cosmetic, the file is already compliant). Only a measured peak
  // that actually EXCEEDS the ceiling turns an otherwise on-target file into a
  // ceiling breach that must not hide behind the loudness read.
  if (withinTolerance) {
    return verdict(exceedsCeiling ? "ceiling-limited" : "on-target");
  }

  // Out of tolerance: a capped normalization move means the loudness target and the
  // peak ceiling cannot both be reached, so surface that as the binding constraint
  // rather than a plain below/above verdict.
  if (result.metrics.normalizationLimited) {
    return verdict("ceiling-limited");
  }

  // Out of tolerance and the suggested move does not land the file inside the
  // ceiling. This covers both directions. A quiet file gains, so a measured peak
  // already over the ceiling only gets worse. A too-hot file attenuates, which
  // usually clears the peak as a side effect (and then the actionable "Too hot"
  // verdict stands), but a small overshoot against a large peak excess does not:
  // -13.5 LUFS against a -14 target moves only 0.5 dB, so a -0.1 dBTP peak still
  // breaches a -1 dBTP ceiling afterwards. normalizationLimited does not catch
  // either case, because applyTargetToMetrics only ever sets it for
  // policy === "protect-true-peak".
  if (projectedExceedsCeiling) {
    return verdict("ceiling-limited");
  }

  if (deltaFromTargetLufs < 0) {
    return verdict("below-target");
  }

  // Too hot, and attenuating to target brings the true peak inside the ceiling as
  // well, so the actionable above-target verdict stands.
  return verdict("above-target");
}

export function countComplianceStates(jobs: AnalysisJob[]) {
  return jobs.reduce(
    (counts, job) => {
      if (!job.result) {
        return counts;
      }

      const summary = getComplianceSummary(job.result);
      if (!summary) {
        return counts;
      }

      counts[summary.state] += 1;
      return counts;
    },
    {
      "on-target": 0,
      "below-target": 0,
      "above-target": 0,
      "ceiling-limited": 0,
    } as Record<ComplianceState, number>,
  );
}
