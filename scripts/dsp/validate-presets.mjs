// Validation for the target draft / active-target engine that backs the Preset
// Library. Covers the correctness-critical rules from the UI/UX audit:
//   UX-001  atomic preset selection (every value, including tolerance)
//   UX-004  active vs draft, Apply/Cancel, Modified/Reset, no silent fallback
//   UX-003  gain-policy labels + consequence copy
//   UX-029  defensible domain ranges
// The compliance-window check ties the selected tolerance to the actual verdict.
// Run: npm run test:presets
import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";
import { makeAnalysisJob, makeAnalysisResult, makeAudioMetadata, makeMetrics, makeTimeline } from "./lib/job-fixtures.mjs";

register("./alias-loader.mjs", import.meta.url);

/** @typedef {import("../../src/types/audio.ts").AnalysisResult} AnalysisResult */
/** @typedef {import("../../src/types/audio.ts").LoudnessMetrics} LoudnessMetrics */
/** @typedef {import("../../src/types/audio.ts").TargetPreset} TargetPreset */
/** @typedef {import("../../src/audio/presets.ts").TargetDraft} TargetDraft */

const P = await import("../../src/audio/presets.ts");
const { complianceScreenName, complianceStateFromLabel, describeNextStep, getComplianceSummary } = await import("../../src/audio/compliance.ts");
const {
  MEASUREMENT_PRECISION,
  formatLufs,
  formatPeakDbtp,
} = await import("../../src/lib/format.ts");
const { applyTargetToMetrics } = await import("../../src/audio/targeting.ts");
const { reconcileSessionJobs } = await import("../../src/audio/session-reconciliation.ts");

const {
  CUSTOM_PRESET_ID,
  DEFAULT_TARGET_PRESET,
  GAIN_POLICIES,
  GAIN_POLICY_LEGEND,
  LOUDNESS_TARGET_RANGE,
  TARGET_PRESETS,
  TOLERANCE_RANGE,
  TRUE_PEAK_LIMIT_RANGE,
  applyDraft,
  cancelDraft,
  createDefaultTargetState,
  describeGainPolicy,
  describeTargetChange,
  draftStatusMessage,
  isDraftDirty,
  isDraftModified,
  resetToPublished,
  resolveActiveTarget,
  resolveDraftTarget,
  selectPreset,
  serializeCommittedDraft,
  stateFromStoredSettings,
  updateDraft,
} = P;

/**
 * @param {string} id
 * @returns {TargetPreset}
 */
function presetById(id) {
  const preset = TARGET_PRESETS.find((entry) => entry.id === id);
  if (!preset) {
    throw new Error(`Missing target preset fixture: ${id}`);
  }
  return preset;
}

/**
 * @param {string} name
 * @param {unknown} condition
 * @param {string | null} [detail]
 */
function check(name, condition, detail = "") {
  test(name, () => {
    assert.ok(condition, detail ?? undefined);
  });
}

// Build a minimal completed result so getComplianceSummary can be exercised.
/**
 * @param {TargetPreset} target
 * @param {number} integratedLufs
 * @returns {AnalysisResult}
 */
function resultWithTarget(target, integratedLufs) {
  return {
    analysisMode: "targeted",
    target,
    analyzedAt: "2026-07-19T00:00:00.000Z",
    metadata: makeAudioMetadata({ fileName: "probe.wav" }),
    metrics: makeMetrics({
      integratedLufs,
      integratedValid: true,
      truePeakDbtp: -3,
      projectedTruePeakDbtp: -3,
      normalizationLimited: false,
    }),
  };
}

// Build a targeted result whose target-derived metrics (targetDeltaDb,
// normalizationLimited, projectedTruePeakDbtp) come from the REAL targeting
// engine, so the compliance verdict is exercised against production wiring
// rather than hand-set flags. `truePeakDbtp` is the measured true peak.
/**
 * @param {TargetPreset} target
 * @param {number} integratedLufs
 * @param {number} truePeakDbtp
 * @returns {AnalysisResult}
 */
function targetedResult(target, integratedLufs, truePeakDbtp) {
  /** @type {LoudnessMetrics} */
  const baseMetrics = {
    integratedLufs,
    integratedValid: true,
    ungatedLufs: integratedLufs,
    loudnessRange: 5,
    maxMomentaryLufs: integratedLufs + 2,
    maxShortTermLufs: integratedLufs + 1,
    samplePeakDbfs: truePeakDbtp - 0.1,
    truePeakDbtp,
    unclampedTargetDeltaDb: null,
    targetDeltaDb: null,
    projectedTruePeakDbtp: null,
    normalizationLimited: false,
    timeline: makeTimeline(),
    warnings: [],
  };
  return {
    analysisMode: "targeted",
    target,
    analyzedAt: "2026-07-19T00:00:00.000Z",
    metadata: makeAudioMetadata({ fileName: "probe.wav" }),
    metrics: applyTargetToMetrics(baseMetrics, target),
  };
}

// ---------------------------------------------------------------------------
console.log("\n[A] UX-001 — atomic preset selection loads EVERY stored value");
// Every published preset: selecting it makes the active target match the stored
// definition exactly (id, target, ceiling, tolerance, policy).
for (const preset of TARGET_PRESETS) {
  const state = selectPreset(createDefaultTargetState(), preset.id);
  const active = resolveActiveTarget(state.committed);
  check(
    `select ${preset.id} loads all values`,
    active.id === preset.id &&
      active.loudnessTargetLufs === preset.loudnessTargetLufs &&
      active.truePeakCeilingDbtp === preset.truePeakCeilingDbtp &&
      active.toleranceLufs === preset.toleranceLufs &&
      active.policy === preset.policy,
    JSON.stringify({
      got: {
        target: active.loudnessTargetLufs,
        ceiling: active.truePeakCeilingDbtp,
        tol: active.toleranceLufs,
        policy: active.policy,
      },
      want: {
        target: preset.loudnessTargetLufs,
        ceiling: preset.truePeakCeilingDbtp,
        tol: preset.toleranceLufs,
        policy: preset.policy,
      },
    }),
  );
  // The draft mirrors the committed tolerance (UI state is atomic too).
  check(`select ${preset.id} draft tolerance matches`, Number(state.draft.toleranceLufs) === preset.toleranceLufs);
}

// Audit acceptance path: start from the default 1 LU tolerance, then select
// EBU -> 0.5, ATSC -> 2, HiFi -> 1.5.
check("default tolerance is 1 LU", DEFAULT_TARGET_PRESET.toleranceLufs === 1);
let seq = createDefaultTargetState();
/** @type {[string, number][]} */
const toleranceAcceptance = [
  ["broadcast-ebu", 0.5],
  ["broadcast-atsc", 2],
  ["hifi-dynamic", 1.5],
];
for (const [id, want] of toleranceAcceptance) {
  seq = selectPreset(seq, id);
  check(`acceptance: ${id} => ${want} LU active`, resolveActiveTarget(seq.committed).toleranceLufs === want);
}

// ---------------------------------------------------------------------------
console.log("\n[A2] UX-001 — the selected tolerance drives the compliance window");
// EBU (tolerance 0.5) with a -0.8 LU delta must NOT read on-target; under the
// old global 1 LU tolerance the same delta would have. This proves the verdict
// window follows the preset, not a stray global value.
{
  const ebuState = selectPreset(createDefaultTargetState(), "broadcast-ebu");
  const ebu = resolveActiveTarget(ebuState.committed);
  const delta08 = getComplianceSummary(resultWithTarget(ebu, ebu.loudnessTargetLufs - 0.8));
  check("EBU 0.5 LU: -0.8 delta is NOT on-target", delta08 && delta08.state !== "on-target", delta08 && delta08.state);
  const delta04 = getComplianceSummary(resultWithTarget(ebu, ebu.loudnessTargetLufs - 0.4));
  check("EBU 0.5 LU: -0.4 delta IS on-target", delta04 && delta04.state === "on-target", delta04 && delta04.state);

  const atscState = selectPreset(createDefaultTargetState(), "broadcast-atsc");
  const atsc = resolveActiveTarget(atscState.committed);
  const atscDelta = getComplianceSummary(resultWithTarget(atsc, atsc.loudnessTargetLufs + 1.5));
  check("ATSC 2 LU: +1.5 delta IS on-target", atscDelta && atscDelta.state === "on-target", atscDelta && atscDelta.state);
}

// ---------------------------------------------------------------------------
console.log("\n[A3] Compliance verdict = WORST of loudness-vs-tolerance and true-peak-vs-ceiling");
// A true-peak ceiling breach must never hide behind an on-target loudness read.
{
  const spotifyNormal = presetById("spotify-normal"); // -14 / -1 / tol 1, protect-true-peak
  const spotifyLoud = presetById("spotify-loud"); // -11 / -2 / tol 1, loudness-first

  // Acceptance repro (finding [1]): loudness inside tolerance (-14.2 vs -14, tol 1)
  // but the measured true peak (-0.3) is over the -1 ceiling. Must NOT read compliant.
  const hotMaster = targetedResult(spotifyNormal, -14.2, -0.3);
  const hotSummary = getComplianceSummary(hotMaster);
  check("hot master: engine flags normalizationLimited", hotMaster.metrics.normalizationLimited === true);
  check("loudness-pass + TP-over-ceiling is NOT on-target (acceptance repro)", hotSummary?.state !== "on-target", hotSummary?.state);
  check("loudness-pass + TP-over-ceiling reads ceiling-limited", hotSummary?.state === "ceiling-limited", hotSummary?.state);

  // Raw-peak axis is independent of normalizationLimited: a slightly-hot-but-in-tolerance
  // file (-13.8) whose peak (-0.9) is over -1 has normalizationLimited === false
  // (attenuating to exact target would clear it), yet its measured peak is still over
  // the ceiling, so it must read ceiling-limited.
  const inTolHotPeak = targetedResult(spotifyNormal, -13.8, -0.9);
  const inTolSummary = getComplianceSummary(inTolHotPeak);
  check("in-tolerance-over-ceiling: normalizationLimited=false", inTolHotPeak.metrics.normalizationLimited === false);
  check("in-tolerance file with raw peak over ceiling reads ceiling-limited", inTolSummary?.state === "ceiling-limited", inTolSummary?.state);

  // Boundary: exactly at the ceiling is compliant; a hair over is not.
  const atCeiling = getComplianceSummary(targetedResult(spotifyNormal, -14, -1));
  check("true peak EXACTLY at the ceiling (on target) reads on-target", atCeiling?.state === "on-target", atCeiling?.state);
  const overCeiling = getComplianceSummary(targetedResult(spotifyNormal, -14, -0.99));
  check("true peak a hair over the ceiling (on target) reads ceiling-limited", overCeiling?.state === "ceiling-limited", overCeiling?.state);

  check("measurement and compliance precision is 0.01", MEASUREMENT_PRECISION === 0.01);
  /** @type {[number, string][]} */
  const roundedPeakCases = [
    [-0.996, "-1.00 dBTP"],
    [-0.9951, "-1.00 dBTP"],
    [-1.004, "-1.00 dBTP"],
  ];
  for (const [truePeakDbtp, rendered] of roundedPeakCases) {
    const summary = getComplianceSummary(targetedResult(spotifyNormal, -14, truePeakDbtp));
    check(
      `rounded true peak ${truePeakDbtp} agrees with the on-target verdict`,
      formatPeakDbtp(truePeakDbtp) === rendered && summary?.state === "on-target",
      `${formatPeakDbtp(truePeakDbtp)} / ${summary?.state}`,
    );
  }

  const broadcastTarget = {
    ...presetById("broadcast-ebu"),
    toleranceLufs: 1,
  };
  for (const integratedLufs of [-24.004, -21.996]) {
    const summary = getComplianceSummary(targetedResult(broadcastTarget, integratedLufs, -3));
    check(
      `rounded loudness ${integratedLufs} agrees with the on-target verdict`,
      ["-24.00 LUFS", "-22.00 LUFS"].includes(formatLufs(integratedLufs)) &&
        summary?.state === "on-target",
      `${formatLufs(integratedLufs)} / ${summary?.state}`,
    );
  }

  // Negative control: the rounding fix must not swallow a genuine miss.
  // -24.006 still rounds to -24.01 (outside the -24/-22 window) and -0.994
  // still rounds to -0.99 (hotter than the -1.00 ceiling).
  const belowTargetRounded = getComplianceSummary(targetedResult(broadcastTarget, -24.006, -3));
  check(
    "rounded loudness -24.006 (rounds away from the boundary) reads below-target",
    formatLufs(-24.006) === "-24.01 LUFS" && belowTargetRounded?.state === "below-target",
    `${formatLufs(-24.006)} / ${belowTargetRounded?.state}`,
  );
  const ceilingLimitedRounded = getComplianceSummary(targetedResult(spotifyNormal, -14, -0.994));
  check(
    "rounded true peak -0.994 (rounds above the ceiling) reads ceiling-limited",
    formatPeakDbtp(-0.994) === "-0.99 dBTP" && ceilingLimitedRounded?.state === "ceiling-limited",
    `${formatPeakDbtp(-0.994)} / ${ceilingLimitedRounded?.state}`,
  );

  // Control: on target and comfortably under the ceiling stays on-target (the fix must
  // not turn every targeted file ceiling-limited).
  const underCeiling = getComplianceSummary(targetedResult(spotifyNormal, -14, -3));
  check("on target + peak well under ceiling stays on-target", underCeiling?.state === "on-target", underCeiling?.state);

  // No hijack: an out-of-tolerance too-hot file whose peak is over the ceiling keeps its
  // actionable above-target verdict (attenuating to target also clears the peak).
  const tooHot = targetedResult(spotifyNormal, -8, -0.2);
  const tooHotSummary = getComplianceSummary(tooHot);
  check("too-hot-over-ceiling: normalizationLimited=false", tooHot.metrics.normalizationLimited === false);
  check("out-of-tolerance too-hot file stays above-target (no ceiling hijack)", tooHotSummary?.state === "above-target", tooHotSummary?.state);

  // Preserved: an out-of-tolerance quiet file that cannot be normalized up without
  // breaching the ceiling stays ceiling-limited (existing normalizationLimited path).
  const quietCapped = targetedResult(spotifyNormal, -20, -0.5);
  const quietSummary = getComplianceSummary(quietCapped);
  check("quiet-but-capped: normalizationLimited=true", quietCapped.metrics.normalizationLimited === true);
  check("out-of-tolerance quiet-but-capped file reads ceiling-limited", quietSummary?.state === "ceiling-limited", quietSummary?.state);

  // loudness-first policy never sets normalizationLimited, so the raw-peak axis is the
  // ONLY thing that can surface an on-target-loudness ceiling breach here.
  const loudFirst = targetedResult(spotifyLoud, -11.5, -0.5);
  const loudFirstSummary = getComplianceSummary(loudFirst);
  check("loudness-first leaves normalizationLimited=false", loudFirst.metrics.normalizationLimited === false);
  check("loudness-first on-target-loudness with peak over ceiling reads ceiling-limited", loudFirstSummary?.state === "ceiling-limited", loudFirstSummary?.state);
}

{
  const spotifyLoud = presetById("spotify-loud");
  check("Spotify Loud uses the -2 dBTP ceiling", spotifyLoud?.truePeakCeilingDbtp === -2);
  check(
    "Spotify Loud reference note states the louder-than--14 guidance",
    spotifyLoud?.referenceNote.includes("louder than -14 LUFS") &&
      spotifyLoud.referenceNote.includes("below -2 dBTP"),
  );
}

// ---------------------------------------------------------------------------
console.log("\n[B] UX-004 — active vs draft, Apply / Cancel, no silent fallback");
{
  // Edit a preset's tolerance: the active target must stay put until Apply.
  let s = selectPreset(createDefaultTargetState(), "broadcast-ebu");
  check("fresh selection is not dirty", isDraftDirty(s) === false);
  s = updateDraft(s, { toleranceLufs: "0.7" });
  check("edit makes the draft dirty", isDraftDirty(s) === true);
  check("edit does NOT move the active target", resolveActiveTarget(s.committed).toleranceLufs === 0.5);
  const applied = applyDraft(s);
  check("Apply commits the draft", resolveActiveTarget(applied.committed).toleranceLufs === 0.7);
  check("Apply clears dirty", isDraftDirty(applied) === false);

  // Cancel restores the draft to the active target.
  let edited = updateDraft(applied, { toleranceLufs: "0.9" });
  check("re-edit is dirty", isDraftDirty(edited) === true);
  const cancelled = cancelDraft(edited);
  check("Cancel restores the draft", cancelled.draft.toleranceLufs === applied.draft.toleranceLufs);
  check("Cancel clears dirty", isDraftDirty(cancelled) === false);

  // Invalid drafts never silently fall back: active stays, status names it.
  let bad = updateDraft(selectPreset(createDefaultTargetState(), "broadcast-ebu"), { toleranceLufs: "abc" });
  check("invalid draft resolves to no target", resolveDraftTarget(bad.draft).target === null);
  check("invalid draft keeps active target valid", resolveActiveTarget(bad.committed).toleranceLufs === 0.5);
  check(
    "invalid draft status names the active target",
    draftStatusMessage(bad) === "Broadcast EBU R128 stays active until this is fixed.",
    draftStatusMessage(bad) ?? "null",
  );
  check("Apply on an invalid draft is a no-op", resolveActiveTarget(applyDraft(bad).committed).toleranceLufs === 0.5);

  // Selecting Custom previews as a draft and commits only on Apply.
  let custom = selectPreset(applied, CUSTOM_PRESET_ID);
  check("selecting Custom does not auto-commit", resolveActiveTarget(custom.committed).id === "broadcast-ebu");
  check("selecting Custom is dirty (pending apply)", isDraftDirty(custom) === true);
  custom = updateDraft(custom, { customTargetLufs: "-16", customTruePeak: "-2", toleranceLufs: "1", policy: "loudness-first" });
  const committedCustom = applyDraft(custom);
  const activeCustom = resolveActiveTarget(committedCustom.committed);
  check(
    "Apply commits the custom target",
    activeCustom.id === CUSTOM_PRESET_ID &&
      activeCustom.loudnessTargetLufs === -16 &&
      activeCustom.truePeakCeilingDbtp === -2 &&
      activeCustom.toleranceLufs === 1 &&
      activeCustom.policy === "loudness-first",
  );
}

// ---------------------------------------------------------------------------
console.log("\n[C] UX-004 — Modified state + Reset to Published Value");
{
  let s = selectPreset(createDefaultTargetState(), "broadcast-ebu");
  check("freshly selected preset is not Modified", isDraftModified(s.draft) === false);
  s = updateDraft(s, { toleranceLufs: "0.7" });
  check("edited preset is Modified", isDraftModified(s.draft) === true);
  s = applyDraft(s);
  check("applied edit is still Modified vs published", isDraftModified(s.draft) === true);
  check("...and the active tolerance is the modified 0.7", resolveActiveTarget(s.committed).toleranceLufs === 0.7);
  s = resetToPublished(s);
  check("Reset returns to the published 0.5", resolveActiveTarget(s.committed).toleranceLufs === 0.5);
  check("Reset clears Modified", isDraftModified(s.draft) === false);
  check("Reset clears dirty", isDraftDirty(s) === false);

  // Custom is inherently user-defined: never "Modified", Reset is a no-op.
  let c = selectPreset(createDefaultTargetState(), CUSTOM_PRESET_ID);
  c = updateDraft(c, { customTargetLufs: "-20" });
  check("Custom is never Modified", isDraftModified(c.draft) === false);
  check("Reset on Custom is a no-op", resetToPublished(c).draft.customTargetLufs === "-20");
}

// ---------------------------------------------------------------------------
console.log("\n[D] UX-004 — draft-validation gating");
{
  /** @type {TargetDraft} */
  const base = { presetId: CUSTOM_PRESET_ID, customTargetLufs: "-14", customTruePeak: "-1", toleranceLufs: "1", policy: "protect-true-peak" };
  check("valid custom draft resolves", resolveDraftTarget(base).isValid === true);
  check("blank tolerance is invalid", resolveDraftTarget({ ...base, toleranceLufs: "" }).isValid === false);
  check("non-numeric target is invalid", resolveDraftTarget({ ...base, customTargetLufs: "loud" }).isValid === false);
  check("non-numeric ceiling is invalid", resolveDraftTarget({ ...base, customTruePeak: "x" }).isValid === false);
  check("unknown preset id is invalid", resolveDraftTarget({ ...base, presetId: "does-not-exist" }).isValid === false);
  const errs = resolveDraftTarget({ ...base, toleranceLufs: "0", customTargetLufs: "" });
  check("errors are reported per field", !!errs.errors.toleranceLufs && !!errs.errors.customTargetLufs);
  check("a message is surfaced for invalid drafts", typeof errs.message === "string" && errs.message.length > 0);
}

// ---------------------------------------------------------------------------
console.log("\n[E] UX-029 — defensible domain ranges");
{
  check("loudness range is [-60, 0]", LOUDNESS_TARGET_RANGE.min === -60 && LOUDNESS_TARGET_RANGE.max === 0);
  check("true-peak range is [-20, +3]", TRUE_PEAK_LIMIT_RANGE.min === -20 && TRUE_PEAK_LIMIT_RANGE.max === 3);
  check("tolerance range is (0, 10]", TOLERANCE_RANGE.min === 0 && TOLERANCE_RANGE.max === 10 && TOLERANCE_RANGE.minExclusive === true);

  /** @param {Partial<TargetDraft>} patch */
  const custom = (patch) =>
    resolveDraftTarget({ presetId: CUSTOM_PRESET_ID, customTargetLufs: "-14", customTruePeak: "-1", toleranceLufs: "1", policy: "protect-true-peak", ...patch }).isValid;

  // Loudness target bounds.
  check("target -60 LUFS accepted (edge)", custom({ customTargetLufs: "-60" }) === true);
  check("target 0 LUFS accepted (edge)", custom({ customTargetLufs: "0" }) === true);
  check("target -60.1 LUFS rejected", custom({ customTargetLufs: "-60.1" }) === false);
  check("target 0.1 LUFS rejected", custom({ customTargetLufs: "0.1" }) === false);
  check("target +999 LUFS rejected", custom({ customTargetLufs: "999" }) === false);

  // True-peak ceiling bounds.
  check("ceiling -20 dBTP accepted (edge)", custom({ customTruePeak: "-20" }) === true);
  check("ceiling +3 dBTP accepted (edge)", custom({ customTruePeak: "3" }) === true);
  check("ceiling -20.1 dBTP rejected", custom({ customTruePeak: "-20.1" }) === false);
  check("ceiling +3.1 dBTP rejected", custom({ customTruePeak: "3.1" }) === false);
  check("ceiling +100 dBTP rejected", custom({ customTruePeak: "100" }) === false);

  // Tolerance bounds (exclusive 0, inclusive 10).
  check("tolerance 0 rejected", custom({ toleranceLufs: "0" }) === false);
  check("tolerance -1 rejected", custom({ toleranceLufs: "-1" }) === false);
  check("tolerance 0.1 accepted", custom({ toleranceLufs: "0.1" }) === true);
  check("tolerance 10 accepted (edge)", custom({ toleranceLufs: "10" }) === true);
  check("tolerance 10.1 rejected", custom({ toleranceLufs: "10.1" }) === false);
  check("tolerance 999 rejected", custom({ toleranceLufs: "999" }) === false);
}

// ---------------------------------------------------------------------------
console.log("\n[F] UX-003 — gain-policy labels + consequence copy");
{
  check("legend text is set", GAIN_POLICY_LEGEND === "When loudness and peak limits conflict");
  check("two policies are exposed", GAIN_POLICIES.length === 2);
  const protect = GAIN_POLICIES.find((p) => p.value === "protect-true-peak");
  const loudness = GAIN_POLICIES.find((p) => p.value === "loudness-first");
  check("protect-true-peak label", protect && protect.label === "Respect peak limit", protect && protect.label);
  check("loudness-first label", loudness && loudness.label === "Reach loudness target", loudness && loudness.label);
  check(
    "protect consequence interpolates values",
    describeGainPolicy("protect-true-peak", { loudnessTargetLufs: -14, truePeakCeilingDbtp: -1 }) ===
      "Suggested gain stops where true peak would reach -1 dBTP. The file may stay quieter than -14 LUFS.",
    describeGainPolicy("protect-true-peak", { loudnessTargetLufs: -14, truePeakCeilingDbtp: -1 }),
  );
  check(
    "loudness consequence interpolates values",
    describeGainPolicy("loudness-first", { loudnessTargetLufs: -11, truePeakCeilingDbtp: -1 }) ===
      "Suggested gain always reaches -11 LUFS, even if that pushes true peak over -1 dBTP.",
    describeGainPolicy("loudness-first", { loudnessTargetLufs: -11, truePeakCeilingDbtp: -1 }),
  );
  check(
    "consequence tracks a different draft value",
    describeGainPolicy("protect-true-peak", { loudnessTargetLufs: -23, truePeakCeilingDbtp: -2 }).includes("-23 LUFS") &&
      describeGainPolicy("protect-true-peak", { loudnessTargetLufs: -23, truePeakCeilingDbtp: -2 }).includes("-2 dBTP"),
  );
}

// ---------------------------------------------------------------------------
console.log("\n[G] persistence round-trips the committed target");
{
  // Published, modified tolerance.
  const modified = applyDraft(updateDraft(selectPreset(createDefaultTargetState(), "broadcast-ebu"), { toleranceLufs: "0.7" }));
  const restored = stateFromStoredSettings(serializeCommittedDraft(modified.committed));
  check("published modified tolerance round-trips", resolveActiveTarget(restored.committed).toleranceLufs === 0.7);
  check("...preserving the preset id", resolveActiveTarget(restored.committed).id === "broadcast-ebu");
  check("...and restoring as not-dirty", isDraftDirty(restored) === false);
  check("...still recognised as Modified", isDraftModified(restored.draft) === true);

  // Custom target.
  const custom = applyDraft(
    updateDraft(selectPreset(createDefaultTargetState(), CUSTOM_PRESET_ID), {
      customTargetLufs: "-9",
      customTruePeak: "-2",
      toleranceLufs: "1.5",
      policy: "loudness-first",
    }),
  );
  const restoredCustom = resolveActiveTarget(stateFromStoredSettings(serializeCommittedDraft(custom.committed)).committed);
  check(
    "custom target round-trips",
    restoredCustom.id === CUSTOM_PRESET_ID &&
      restoredCustom.loudnessTargetLufs === -9 &&
      restoredCustom.truePeakCeilingDbtp === -2 &&
      restoredCustom.toleranceLufs === 1.5 &&
      restoredCustom.policy === "loudness-first",
  );

  // Tampered / out-of-range stored value falls back to the default target.
  const tampered = stateFromStoredSettings({
    selectedPresetId: "broadcast-ebu",
    customTargetLufs: "-14",
    customTruePeak: "-1",
    targetTolerance: "50",
    customPolicy: "protect-true-peak",
  });
  check("out-of-range stored tolerance falls back to default", resolveActiveTarget(tampered.committed).id === DEFAULT_TARGET_PRESET.id);
}

// ---------------------------------------------------------------------------
console.log("\n[H] the next step File details shows for each verdict");
{
  const streaming = presetById("streaming-standard");
  const loud = presetById("spotify-loud");
  /**
   * @param {number} integratedLufs
   * @param {number} truePeakDbtp
   * @param {TargetPreset} target
   * @param {Partial<LoudnessMetrics>} [overrides]
   */
  const nextStep = (integratedLufs, truePeakDbtp, target, overrides = {}) =>
    describeNextStep(makeAnalysisResult({
      analysisMode: "targeted",
      target,
      metrics: applyTargetToMetrics(makeMetrics({ integratedLufs, truePeakDbtp, ...overrides }), target),
    }));
  /**
   * @param {string} name
   * @param {string | null} actual
   * @param {string | null} expected
   */
  const sentence = (name, actual, expected) => test(`next step: ${name}`, () => assert.equal(actual, expected));

  sentence("on target", nextStep(-13.99, -1.52, streaming),
    "No change needed. Loudness is within ±1 LU of target and true peak is under the limit.");
  sentence("on target, peak exactly at the limit", nextStep(-14, -1, streaming),
    "No change needed. Loudness is within ±1 LU of target and true peak is at the limit.");
  sentence("on target, capped move is cosmetic", nextStep(-14.87, -1.35, streaming),
    "No change needed. Loudness is within ±1 LU of target and true peak is under the limit.");
  sentence("on target, but the suggested gain would break the limit", nextStep(-11.6, -2.3, loud),
    "No change needed. Loudness is within ±1 LU of target and true peak is under the limit. Don't add the suggested +0.60 dB: it would push true peak to -1.70 dBTP, over the -2 dBTP limit.");
  sentence("on target, a tight custom tolerance", nextStep(-14.04, -3, { ...streaming, toleranceLufs: 0.05 }),
    "No change needed. Loudness is within ±0.05 LU of target and true peak is under the limit.");

  sentence("needs gain", nextStep(-16.66, -6.69, streaming),
    "Turn it up 2.66 dB to reach -14 LUFS. True peak would be -4.03 dBTP.");
  sentence("too hot, peak under the limit", nextStep(-8.05, -1.4, streaming),
    "Turn it down 5.95 dB to reach -14 LUFS.");
  sentence("too hot, peak over the limit", nextStep(-8.05, 0.63, streaming),
    "Turn it down 5.95 dB to reach -14 LUFS. True peak is over the -1 dBTP limit now and would drop to -5.32 dBTP.");

  sentence("capped, lands in tolerance", nextStep(-15.97, -2.45, streaming),
    "Turn it up 1.45 dB. That is within tolerance and keeps true peak at -1 dBTP.");
  sentence("capped, still short", nextStep(-20.19, -1.64, streaming),
    "Gain alone can't reach -14 LUFS. +0.64 dB is the most you can add before true peak passes -1 dBTP. Use a limiter, or choose a quieter target.");
  sentence("capped at zero", nextStep(-20, -1, streaming),
    "Gain alone can't reach -14 LUFS, because true peak is already at the -1 dBTP limit. Use a limiter, or choose a quieter target.");
  sentence("capped at a move that rounds to zero", nextStep(-20, -1.004, streaming),
    "Gain alone can't reach -14 LUFS, because true peak is already at the -1 dBTP limit. Use a limiter, or choose a quieter target.");
  sentence("too quiet with the peak already over", nextStep(-20, 0, streaming),
    "True peak is already over the -1 dBTP limit, so gain alone can't reach -14 LUFS. Turning it down 1.00 dB only fixes the peak. Use a limiter, or choose a quieter target.");
  sentence("too hot, the peak needs more than the loudness does, still in tolerance",
    nextStep(-13.5, -0.1, { ...streaming, toleranceLufs: 0.45 }),
    "Turn it down 0.90 dB to bring true peak to the -1 dBTP limit. That also brings loudness within tolerance.");
  sentence("too hot, the peak needs more than the loudness does, out of tolerance",
    nextStep(-13.5, 1, { ...streaming, toleranceLufs: 0.2 }),
    "Turn it down 2.00 dB to bring true peak to the -1 dBTP limit. That leaves loudness 1.50 LU below target. To keep more level, use a limiter instead.");

  sentence("on target, peak over the limit", nextStep(-13.77, -0.25, streaming),
    "Loudness is on target, but true peak is over the -1 dBTP limit. Turn it down 0.75 dB.");
  sentence("on target, fixing the peak would leave tolerance", nextStep(-14.9, 0, streaming),
    "Loudness is on target, but true peak is over the -1 dBTP limit. Turning it down 1.00 dB fixes that but leaves loudness 1.90 LU below target. Use a limiter instead.");
  sentence("on target, peak over, loudness-first suggests more gain", nextStep(-11.4, -0.5, loud),
    "Loudness is on target, but true peak is over the -2 dBTP limit. Don't add the suggested +0.40 dB: it would push true peak to -0.10 dBTP. Limit the peaks first.");
  sentence("on target, peak over, loudness-first cut is not enough", nextStep(-10.7, -0.5, loud),
    "Loudness is on target, but true peak is over the -2 dBTP limit. Use a limiter to bring it down.");

  sentence("reach loudness target, projected peak over", nextStep(-20.19, -1.64, loud),
    "Reaching -11 LUFS takes +9.19 dB, which would push true peak to 7.55 dBTP, over the -2 dBTP limit. Limit the peaks first.");
  sentence("reach loudness target, turning down is not enough",
    nextStep(-13.5, -0.1, { ...streaming, policy: "loudness-first", toleranceLufs: 0.2 }),
    "Turn it down 0.50 dB to reach -14 LUFS. True peak would still be -0.60 dBTP, over the -1 dBTP limit, so limit the peaks too.");

  const invalid = { integratedValid: false };
  sentence("silence", nextStep(-70, -144, streaming, { ...invalid, integratedInvalidReason: "below-gate" }),
    "This file is silent, so there is no loudness to compare. Check that the right track was exported.");
  sentence("too short", nextStep(-70, -6, streaming, { ...invalid, integratedInvalidReason: "too-short" }),
    "This file is too short to compare with a target. Loudness needs at least 0.4 seconds of audio.");
  sentence("too short, peak over the limit", nextStep(-70, 0.2, streaming, { ...invalid, integratedInvalidReason: "too-short" }),
    "This file is too short to compare with a target. Loudness needs at least 0.4 seconds of audio. True peak is over the -1 dBTP limit.");
  sentence("below the gate", nextStep(-70, -80, streaming, { ...invalid, integratedInvalidReason: "below-gate" }),
    "This file is too quiet to compare with a target: everything is below -70 LUFS. Check the level it was exported at.");
  sentence("no valid loudness, no reason recorded", nextStep(-70, -6, streaming, invalid),
    "This file has no valid loudness reading, so it can't be compared with a target.");
  sentence("measure only", describeNextStep(makeAnalysisResult()), null);

  // View-only rows are re-judged against the active target when they come in,
  // so their sentence follows that target, not the one they were saved with.
  const [restored, imported] = reconcileSessionJobs(
    [{ restored: true }, { imported: true }].map((flags) => makeAnalysisJob({
      ...flags,
      status: "complete",
      result: makeAnalysisResult({
        target: loud,
        metrics: applyTargetToMetrics(makeMetrics({ integratedLufs: -20.19, truePeakDbtp: -1.64 }), loud),
      }),
    })),
    { analysisBlocked: false, analysisMode: "targeted", target: streaming },
  );
  for (const [name, job] of Object.entries({ restored, imported })) {
    sentence(`${name} result follows the active target`, job.result ? describeNextStep(job.result) : null,
      "Gain alone can't reach -14 LUFS. +0.64 dB is the most you can add before true peak passes -1 dBTP. Use a limiter, or choose a quieter target.");
  }

  test("a stored verdict label maps back to its verdict, an unknown one does not", () => {
    assert.equal(complianceStateFromLabel("Too hot"), "above-target");
    assert.equal(complianceStateFromLabel("Hot"), null);
  });

  test("two verdicts have a screen name that differs from the stored label", () => {
    assert.deepEqual(
      /** @type {const} */ (["on-target", "below-target", "above-target", "ceiling-limited"]).map(complianceScreenName),
      ["On target", "Needs gain", "Too loud", "Peak problem"],
    );
    assert.equal(complianceStateFromLabel("Ceiling-limited"), "ceiling-limited");
  });
}

// ---------------------------------------------------------------------------
console.log("\n[I] the custom tolerance survives a look at a published preset");
{
  const custom = applyDraft(
    updateDraft(selectPreset(createDefaultTargetState(), CUSTOM_PRESET_ID), {
      customTargetLufs: "-9",
      toleranceLufs: "0.3",
    }),
  );
  test("choosing Custom again restores its own tolerance", () => {
    const viewed = selectPreset(selectPreset(custom, "broadcast-ebu"), "streaming-standard");
    assert.equal(resolveActiveTarget(viewed.committed).toleranceLufs, 1);
    const back = selectPreset(viewed, CUSTOM_PRESET_ID);
    assert.equal(back.draft.toleranceLufs, "0.3");
    assert.equal(back.draft.customTargetLufs, "-9");
    assert.equal(resolveActiveTarget(applyDraft(back).committed).toleranceLufs, 0.3);
  });
  test("it also survives a reload while a published preset is active", () => {
    const stored = JSON.parse(JSON.stringify(serializeCommittedDraft(selectPreset(custom, "broadcast-ebu").committed)));
    const reloaded = stateFromStoredSettings(stored);
    assert.equal(resolveActiveTarget(reloaded.committed).toleranceLufs, 0.5);
    assert.equal(selectPreset(reloaded, CUSTOM_PRESET_ID).draft.toleranceLufs, "0.3");
  });
  test("settings saved before the field existed still load", () => {
    const old = {
      selectedPresetId: "broadcast-ebu",
      customTargetLufs: "-9",
      customTruePeak: "-1",
      targetTolerance: "0.5",
      customPolicy: /** @type {const} */ ("protect-true-peak"),
    };
    const loaded = stateFromStoredSettings(old);
    assert.equal(resolveActiveTarget(loaded.committed).id, "broadcast-ebu");
    assert.equal(selectPreset(loaded, CUSTOM_PRESET_ID).draft.toleranceLufs, "0.5");
    const oldCustom = stateFromStoredSettings({ ...old, selectedPresetId: CUSTOM_PRESET_ID, targetTolerance: "0.3" });
    assert.equal(selectPreset(selectPreset(oldCustom, "broadcast-ebu"), CUSTOM_PRESET_ID).draft.toleranceLufs, "0.3");
  });
  test("the target change notice names the target and counts the results", () => {
    const ebu = presetById("broadcast-ebu");
    assert.equal(describeTargetChange(ebu, 14), "Now using Broadcast EBU R128. 14 results updated.");
    assert.equal(describeTargetChange(ebu, 1), "Now using Broadcast EBU R128. 1 result updated.");
    assert.equal(describeTargetChange(ebu, 0), "Now using Broadcast EBU R128.");
    assert.equal(describeTargetChange(resolveActiveTarget(custom.committed), 2), "Now using your custom target. 2 results updated.");
  });
}
