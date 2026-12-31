// The plain true-peak loop that src/audio/analysis.ts used before its phases were
// written out. The DSP suite compares the two bit for bit, so do not optimise or
// tidy this copy. The coefficients are a copy too: importing the live table would
// hide a changed coefficient, because both sides would change together.

const REFERENCE_FIR = [
  [0.001708984375, 0.010986328125, -0.0196533203125, 0.033203125, -0.0594482421875, 0.1373291015625, 0.97216796875, -0.102294921875, 0.047607421875, -0.026611328125, 0.014892578125, -0.00830078125],
  [-0.0291748046875, 0.029296875, -0.0517578125, 0.089111328125, -0.16650390625, 0.465087890625, 0.77978515625, -0.2003173828125, 0.1015625, -0.0582275390625, 0.0330810546875, -0.0189208984375],
  [-0.0189208984375, 0.0330810546875, -0.0582275390625, 0.1015625, -0.2003173828125, 0.77978515625, 0.465087890625, -0.16650390625, 0.089111328125, -0.0517578125, 0.029296875, -0.0291748046875],
  [-0.00830078125, 0.014892578125, -0.026611328125, 0.047607421875, -0.102294921875, 0.97216796875, 0.1373291015625, -0.0594482421875, 0.033203125, -0.0196533203125, 0.010986328125, 0.001708984375],
];

const REFERENCE_PHASE_GAIN = Math.max(
  ...REFERENCE_FIR.map((phase) => phase.reduce((sum, tap) => sum + Math.abs(tap), 0)),
);

/** @param {number} peak */
function peakToDb(peak) {
  if (peak <= 0) {
    return -144;
  }

  return 20 * Math.log10(peak);
}

/**
 * @param {{ channels: Float32Array[] }} asset
 * @param {number} stepSamples
 * @returns {{ samplePeakDbfs: number, truePeakDbtp: number, truePeakByStep: number[] }}
 */
export function calculatePeaksReference(asset, stepSamples) {
  const frameCount = asset.channels[0]?.length ?? 0;
  const history = asset.channels.map(() => new Float32Array(24));
  const historyIndex = new Array(asset.channels.length).fill(0);
  const windowMax = new Float64Array(asset.channels.length);
  const windowMaxTap = new Int32Array(asset.channels.length);
  /** @type {number[]} */
  const truePeakByStep = [];

  let overallSamplePeak = 0;
  let overallTruePeak = 0;
  let stepPeak = 0;

  for (let frame = 0; frame < frameCount; frame += 1) {
    for (let channelIndex = 0; channelIndex < asset.channels.length; channelIndex += 1) {
      const sample = asset.channels[channelIndex][frame];
      if (!Number.isFinite(sample)) {
        throw new Error(`Decoded audio contains a non-finite sample at frame ${frame + 1}, channel ${channelIndex + 1}.`);
      }

      const absSample = Math.abs(sample);
      overallSamplePeak = Math.max(overallSamplePeak, absSample);

      const ring = history[channelIndex];
      const pointer = historyIndex[channelIndex];
      ring[pointer] = sample;
      ring[pointer + 12] = sample;

      let maxMagnitude = windowMax[channelIndex];
      let maxTap = windowMaxTap[channelIndex] + 1;
      if (absSample >= maxMagnitude) {
        maxMagnitude = absSample;
        maxTap = 0;
      } else if (maxTap > 11) {
        maxMagnitude = 0;
        maxTap = 0;
        for (let tap = 0; tap < 12; tap += 1) {
          const magnitude = Math.abs(ring[pointer + tap]);
          if (magnitude > maxMagnitude) {
            maxMagnitude = magnitude;
            maxTap = tap;
          }
        }
      }
      windowMax[channelIndex] = maxMagnitude;
      windowMaxTap[channelIndex] = maxTap;

      if (maxMagnitude * REFERENCE_PHASE_GAIN > stepPeak) {
        let localPeak = absSample;
        for (let phase = 0; phase < REFERENCE_FIR.length; phase += 1) {
          let oversampled = 0;
          for (let tap = 0; tap < 12; tap += 1) {
            oversampled += ring[pointer + tap] * REFERENCE_FIR[phase][tap];
          }
          localPeak = Math.max(localPeak, Math.abs(oversampled));
        }

        overallTruePeak = Math.max(overallTruePeak, localPeak);
        stepPeak = Math.max(stepPeak, localPeak);
      }

      historyIndex[channelIndex] = pointer === 0 ? 11 : pointer - 1;
    }

    if ((frame + 1) % stepSamples === 0) {
      truePeakByStep.push(peakToDb(stepPeak));
      stepPeak = 0;
    }
  }

  if (truePeakByStep.length > 0 && stepPeak > 0) {
    const lastIndex = truePeakByStep.length - 1;
    truePeakByStep[lastIndex] = Math.max(truePeakByStep[lastIndex], peakToDb(stepPeak));
  }

  return {
    samplePeakDbfs: peakToDb(overallSamplePeak),
    truePeakDbtp: peakToDb(overallTruePeak),
    truePeakByStep,
  };
}
