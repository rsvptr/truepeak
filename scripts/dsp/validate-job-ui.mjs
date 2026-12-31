import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

register("./alias-loader.mjs", import.meta.url);

import {
  makeAnalysisResult,
  makeAudioMetadata,
  makeMetrics,
  makeTargetPreset,
} from "./lib/job-fixtures.mjs";

const {
  describeJobBadges,
  describeResultBadges,
} = await import("../../src/lib/job-ui.ts");
const { describeNextStep, getShownGain } = await import("../../src/audio/compliance.ts");
const {
  ANALYSIS_PAUSED_LABEL,
  buildQueueSearchHaystack,
  deriveBatchProgress,
  deriveSessionStats,
  isUnfinishedJob,
  queueJobMatchesView,
  sortQueueJobs,
} = await import("../../src/lib/session-selectors.ts");

/** @typedef {import("../../src/types/audio.ts").AnalysisJob} AnalysisJob */
/** @typedef {import("../../src/types/audio.ts").AnalysisProvenance} AnalysisProvenance */
/** @typedef {import("../../src/types/audio.ts").JobStatus} JobStatus */
/** @typedef {import("../../src/types/audio.ts").TargetPreset} TargetPreset */

/**
 * @param {string} name
 * @param {boolean} condition
 * @param {string} [detail]
 */
function check(name, condition, detail = "") {
  test(name, () => {
    assert.ok(condition, detail);
  });
}

const target = makeTargetPreset({ referenceUrl: "https://example.com" });

/** @type {AnalysisProvenance} */
const importedProvenance = { kind: "unverified-import" };

/**
 * @param {object} options
 * @param {string} options.id
 * @param {string} options.createdAt
 * @param {string} options.fileName
 * @param {number} [options.integratedLufs]
 * @param {boolean} [options.integratedValid]
 * @param {JobStatus} [options.status]
 * @param {number} [options.progressPercent]
 * @param {string} [options.progressLabel]
 * @param {number} [options.truePeakDbtp]
 * @param {TargetPreset | null} [options.targetValue]
 * @param {boolean} [options.imported]
 * @param {boolean} [options.restored]
 * @param {number} [options.startedAtMs]
 * @param {number} [options.finishedAtMs]
 * @returns {AnalysisJob}
 */
function makeJob({
  id,
  createdAt,
  fileName,
  integratedLufs = -14,
  integratedValid = true,
  status = "complete",
  progressPercent = 1,
  progressLabel = "Complete",
  truePeakDbtp = -2,
  targetValue = target,
  imported = false,
  restored = false,
  startedAtMs,
  finishedAtMs,
}) {
  const result = status === "complete"
    ? makeAnalysisResult({
        analysisMode: targetValue ? "targeted" : "measure-only",
        analyzedAt: createdAt,
        target: targetValue,
        metadata: makeAudioMetadata({
          decoderLabel: "Compatibility decoder",
          durationSeconds: 30,
          sampleRate: 48000,
        }),
        metrics: makeMetrics({
          integratedLufs,
          integratedValid,
          loudnessRange: 4,
          loudnessRangeValid: true,
          normalizationLimited: false,
          projectedTruePeakDbtp: truePeakDbtp,
          targetDeltaDb: targetValue ? targetValue.loudnessTargetLufs - integratedLufs : null,
          truePeakDbtp,
        }),
      })
    : undefined;

  return {
    id,
    createdAt,
    fileName,
    mimeType: "audio/wav",
    status,
    progressPercent,
    progressLabel,
    imported,
    restored,
    ...(imported ? { provenance: importedProvenance } : {}),
    ...(result ? { result } : {}),
    ...(startedAtMs == null ? {} : { startedAtMs }),
    ...(finishedAtMs == null ? {} : { finishedAtMs }),
  };
}

const completed = makeJob({
  id: "completed",
  createdAt: "2026-09-04T10:00:00.000Z",
  fileName: "mix-10.wav",
  imported: true,
  restored: true,
  startedAtMs: 0,
  finishedAtMs: 1000,
});
const invalid = makeJob({
  id: "invalid",
  createdAt: "2026-09-04T09:00:00.000Z",
  fileName: "mix-2.wav",
  integratedValid: false,
  integratedLufs: -70,
  startedAtMs: 0,
  finishedAtMs: 3000,
});
const active = makeJob({
  id: "active",
  createdAt: "2026-09-04T11:00:00.000Z",
  fileName: "mix-1.wav",
  status: "analyzing",
  progressPercent: 0.5,
  progressLabel: "Analyzing",
});
const paused = makeJob({
  id: "paused",
  createdAt: "2026-09-04T12:00:00.000Z",
  fileName: "paused.wav",
  status: "queued",
  progressPercent: 0.2,
  progressLabel: ANALYSIS_PAUSED_LABEL,
});

check(
  "job badges keep the established queue order",
  describeJobBadges(completed, "targeted").map((badge) => badge.label).join("|") ===
    "complete|Unverified import|Restored|On target|Fixture Target|Compatibility decoder",
);
check(
  "result badges select one result state plus provenance",
  describeResultBadges(invalid, "targeted", true).map((badge) => badge.label).join("|") ===
    "Integrated unavailable|Compatibility decoder",
);
check(
  "paused status is excluded from active search filtering",
  !queueJobMatchesView(paused, "active", ""),
);
check(
  "search haystack includes decoder, layout, target and verdict",
  ["compatibility decoder", "stereo", "fixture target", "on target"].every((term) =>
    buildQueueSearchHaystack(completed).includes(term),
  ),
);
const retargetedCompleted = makeJob({
  id: completed.id,
  createdAt: completed.createdAt,
  fileName: completed.fileName,
  targetValue: makeTargetPreset({ label: "Broadcast Target", loudnessTargetLufs: -23 }),
});
const retargetedHaystack = buildQueueSearchHaystack(retargetedCompleted);
check(
  "search haystack cache follows a retargeted job's new verdict",
  buildQueueSearchHaystack(completed).includes("on target") &&
    retargetedHaystack.includes("broadcast target") &&
    retargetedHaystack.includes("too hot") &&
    !retargetedHaystack.includes("on target"),
  retargetedHaystack,
);
check(
  "natural filename sorting is stable",
  [completed, invalid, active].sort((left, right) => sortQueueJobs(left, right, "name"))
    .map((job) => job.fileName).join("|") === "mix-1.wav|mix-2.wav|mix-10.wav",
);
check(
  "unavailable integrated readings sort after measurements",
  [invalid, completed].sort((left, right) => sortQueueJobs(left, right, "integrated"))[0].id === "completed",
);

const batchProgress = deriveBatchProgress([completed, invalid, active], 2);
check(
  "batch progress preserves finished, percent and median ETA",
  batchProgress?.finished === 2 &&
    Math.abs(batchProgress.percent - 83.33333333333334) < 1e-9 &&
    batchProgress.etaSeconds === 3,
);

check(
  "only work without an outcome can be canceled, and paused rows still can",
  !isUnfinishedJob(completed) &&
    !isUnfinishedJob({ ...completed, status: "failed" }) &&
    isUnfinishedJob({ ...completed, status: "analyzing" }) &&
    isUnfinishedJob({ ...completed, status: "queued", progressLabel: ANALYSIS_PAUSED_LABEL }),
);
const stats = deriveSessionStats([completed, invalid], target, "targeted");
{
  const withPeak = (/** @type {string} */ id, /** @type {number} */ truePeakDbtp) => ({
    ...completed,
    id,
    result: makeAnalysisResult({ metrics: makeMetrics({ truePeakDbtp }) }),
  });
  const mixed = deriveSessionStats(
    [withPeak("a", -3), withPeak("b", -9), withPeak("silent", -144)],
    null,
    "measure-only",
  );
  check("a silent file is left out of the average peak", mixed.averagePeak === -6, String(mixed.averagePeak));
  check(
    "a session of only silent files has no average peak",
    deriveSessionStats([withPeak("silent", -144)], null, "measure-only").averagePeak === null,
  );
}
check("session stats exclude invalid integrated readings from the average", stats.averageIntegrated === -14);
check("session stats retain the hottest peak job", stats.hottestPeakJob?.id === "completed");
check("session stats count unverified provenance once", stats.unverifiedCount === 1);
check("session stats share the completed result list", stats.readyJobs.length === 2);
{
  const at = (/** @type {number} */ integratedLufs, /** @type {number} */ truePeakDbtp = -6) => {
    const job = makeJob({ id: `at${integratedLufs}`, createdAt: completed.createdAt, fileName: "a.wav", integratedLufs, truePeakDbtp });
    return job;
  };
  // Quiet but dynamic: the ceiling caps the gain, so the verdict is
  // ceiling-limited while the file is well below the target.
  const cappedBelow = (/** @type {number} */ integratedLufs) => {
    const job = at(integratedLufs, -1.6);
    if (job.result) {
      job.result.metrics.normalizationLimited = true;
    }
    return job;
  };
  const directionOf = (/** @type {AnalysisJob[]} */ jobs) =>
    deriveSessionStats(jobs, target, "targeted").batchDirection;
  test("quiet files whose gain is capped count as below target, not above", () => {
    const jobs = [cappedBelow(-20.19), cappedBelow(-21)];
    assert.deepEqual(jobs.map((job) => describeResultBadges(job, "targeted")[0].label), ["Peak problem", "Peak problem"]);
    assert.equal(directionOf(jobs), "below");
    assert.equal(directionOf([...jobs, at(-25)]), "below");
  });
  test("a batch direction needs every valid file on the same side of the target", () => {
    assert.equal(directionOf([at(-8), at(-10)]), "above");
    assert.equal(directionOf([at(-8), cappedBelow(-20)]), "mixed");
    assert.equal(directionOf([at(-14.02), at(-20)]), "mixed", "a file inside the tolerance is on neither side");
    assert.equal(directionOf([invalid, at(-20)]), "below", "a file without a reading has no side");
    assert.equal(directionOf([invalid]), null);
  });

  test("the attention filter finds what the attention list counts", () => {
    const failed = { ...active, id: "failed", status: /** @type {JobStatus} */ ("failed") };
    const jobs = [completed, invalid, active, failed, at(-8), cappedBelow(-20)];
    const filtered = jobs.filter((job) => queueJobMatchesView(job, "attention", ""));
    assert.deepEqual(filtered.map((job) => job.id), ["invalid", "at-8", "at-20"]);
    assert.deepEqual(filtered, deriveSessionStats(jobs, target, "targeted").attentionJobs);
    assert.deepEqual(jobs.filter((job) => queueJobMatchesView(job, "attention", "too hot")).map((job) => job.id), ["at-8"]);
    assert.deepEqual(jobs.filter((job) => queueJobMatchesView(job, "attention", "too loud")).map((job) => job.id), ["at-8"]);
    for (const name of ["ceiling-limited", "peak problem"]) {
      assert.deepEqual(jobs.filter((job) => queueJobMatchesView(job, "attention", name)).map((job) => job.id), ["at-20"]);
    }
    assert.deepEqual(jobs.filter((job) => queueJobMatchesView(job, "all", "integrated unavailable")).map((job) => job.id), ["invalid"]);
  });
}

{
  const cutWarning = "This file looks incomplete. It should last 0:40, but only 0:02 could be read. Export or copy it again.";
  // On target in every other respect, which is the case that used to pass.
  const cut = (/** @type {TargetPreset | null} */ targetValue) => {
    const job = makeJob({ id: "cut", createdAt: completed.createdAt, fileName: "cut.wav", targetValue });
    assert.ok(job.result);
    return { ...job, result: { ...job.result, metadata: makeAudioMetadata({ warnings: ["Other note.", cutWarning] }) } };
  };
  const healthy = makeJob({ id: "healthy", createdAt: completed.createdAt, fileName: "healthy.wav" });

  test("an incomplete file shows Incomplete where the verdict would be, in both modes", () => {
    assert.equal(describeResultBadges(healthy, "targeted")[0].label, "On target");
    for (const [job, mode] of /** @type {[AnalysisJob, "targeted" | "measure-only"][]} */ ([
      [cut(target), "targeted"],
      [cut(null), "measure-only"],
    ])) {
      const badge = describeResultBadges(job, mode)[0];
      assert.equal(badge.label, "Incomplete");
      assert.equal(badge.className, "tone-warning");
      const labels = describeJobBadges(job, mode).map((entry) => entry.label);
      assert.ok(labels.includes("Incomplete"));
      assert.ok(!labels.includes("On target"));
      assert.ok(!labels.includes("complete"));
    }
  });

  test("the incomplete sentence is the next step, with or without a target", () => {
    assert.match(describeNextStep(healthy.result ?? makeAnalysisResult()) ?? "", /^No change needed/);
    assert.equal(describeNextStep(cut(target).result), cutWarning);
    assert.equal(describeNextStep(cut(null).result), cutWarning);
  });

  test("an incomplete file needs attention and is never counted as on target", () => {
    const job = cut(target);
    assert.equal(queueJobMatchesView(job, "attention", ""), true);
    assert.equal(queueJobMatchesView(healthy, "attention", ""), false);
    assert.equal(queueJobMatchesView(job, "all", "incomplete"), true);
    const both = deriveSessionStats([job, healthy], target, "targeted");
    assert.equal(both.complianceCounts["on-target"], 1);
    assert.equal(both.incompleteCount, 1);
    assert.deepEqual(both.attentionJobs.map((entry) => entry.id), ["cut"]);
    assert.equal(both.targetedFocusJobs[0].id, "cut");
    assert.equal(both.closestToTargetJob?.id, "healthy");
    assert.equal(
      deriveSessionStats([cut(null), healthy], null, "measure-only").measureOnlyFocusJobs[0].id,
      "cut",
    );
  });

  test("an incomplete file has no gain on screen and does not count in the average", () => {
    const withGain = (/** @type {AnalysisJob} */ job, /** @type {number} */ gain) => {
      assert.ok(job.result);
      const metrics = {
        ...job.result.metrics,
        targetDeltaDb: gain,
        unclampedTargetDeltaDb: gain,
        projectedTruePeakDbtp: gain - 2,
      };
      return { ...job, result: { ...job.result, metrics } };
    };
    const job = withGain(cut(target), 12);
    const shown = getShownGain(job.result);
    assert.equal(shown.targetDeltaDb, null);
    assert.equal(shown.unclampedTargetDeltaDb, null);
    assert.equal(shown.projectedTruePeakDbtp, null);

    const stats = deriveSessionStats([job, withGain(healthy, 1), withGain({ ...healthy, id: "other" }, 2)], target, "targeted");
    assert.equal(stats.averageMove, 1.5);
    assert.equal(stats.largestMoveJob?.id, "other");
    assert.equal(stats.highestProjectedPeak?.id, "other");
  });
}
