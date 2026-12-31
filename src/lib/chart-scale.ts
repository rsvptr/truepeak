// A near-constant signal leaves a scale a hair wide: on the timeline every tick
// rounds to the same label, and in Compare's range lanes two files 0.2 LU apart
// sit at opposite ends. These spans are the narrowest each scale may get.
export const LOUDNESS_MIN_SPAN_LU = 6;
export const PEAK_MIN_SPAN_DB = 3;

/** Widens a range about its centre until it covers `span`. */
export function atLeast(min: number, max: number, span: number) {
  const pad = Math.max(0, (span - (max - min)) / 2);
  return { min: min - pad, max: max + pad };
}
