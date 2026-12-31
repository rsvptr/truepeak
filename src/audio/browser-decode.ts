import { deriveChannelLayout } from "@/audio/channel-layout";
import {
  DecodeResourceError,
  assertDecodedFootprint,
  assertSourceWithinBudget,
  describeIncompleteAudio,
  isDecodeCutShort,
  isDecodeTooLong,
  readFlacStreamInfo,
  resolveDecodeBudget,
  throwIfAborted,
  validateDecodeProbeMetadata,
  validatePlanarChannels,
} from "@/audio/decode-budget";
import { toTransferAsset } from "@/audio/serialise";
import type { DecodeBudget, DecodeProbeMetadata } from "@/audio/decode-budget";
import type { DecodedAudioTransfer, SourceFormat } from "@/types/audio";

const WAVE_EXTENSIONS = new Set(["wav", "rf64"]);
const AIFF_EXTENSIONS = new Set(["aif", "aiff", "aifc"]);
const CHANNEL_COPY_CHUNK_SAMPLES = 1024 * 1024;
const numberFormatter = new Intl.NumberFormat("en-GB");

interface BrowserSourceMetadata {
  sampleRate: number;
  channelCount: number;
  /** Null when the header states a rate but no length. */
  frameCount: number | null;
  durationSeconds: number | null;
  codecName?: string;
  statedDurationSeconds?: number;
  bitDepth?: number;
  label: string;
  frameCountExact: boolean;
}

type FlacStreamInfo = BrowserSourceMetadata & { bitDepth: number };

export interface BrowserDecodeOptions {
  signal?: AbortSignal;
  budget?: DecodeBudget;
  sourceMetadata?: DecodeProbeMetadata & {
    bitDepth?: number;
    label?: string;
    frameCountExact?: boolean;
  };
}

function inferSourceFormat(fileName: string): SourceFormat {
  const extension = fileName.split(".").pop()?.toLowerCase();

  if (extension === "wav") {
    return "wav";
  }

  if (extension === "rf64") {
    return "rf64";
  }

  if (extension === "aif" || extension === "aiff") {
    return "aiff";
  }

  if (extension === "aifc") {
    return "aifc";
  }

  return "browser-decoded";
}

export function shouldPreferBrowserDecoder(fileName: string, mimeType: string) {
  const extension = fileName.split(".").pop()?.toLowerCase() ?? "";
  const lowerMime = mimeType.toLowerCase();

  if (WAVE_EXTENSIONS.has(extension) || AIFF_EXTENSIONS.has(extension)) {
    return false;
  }

  if (lowerMime.includes("wav") || lowerMime.includes("aiff")) {
    return false;
  }

  return true;
}

type OfflineAudioContextConstructor = new (
  numberOfChannels: number,
  length: number,
  sampleRate: number,
) => OfflineAudioContext;

function getDecodeContextConstructors() {
  const realtime =
    window.AudioContext ??
    (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  const offline =
    window.OfflineAudioContext ??
    (window as Window & {
      webkitOfflineAudioContext?: OfflineAudioContextConstructor;
    }).webkitOfflineAudioContext;
  if (!realtime && !offline) {
    throw new Error("This browser does not expose a Web Audio decoder.");
  }

  return { realtime, offline };
}

// Exported for the fuzz suite: this runs on the main thread against untrusted
// bytes before the browser decoder sees them, so it gets fuzzed directly.
export function parseFlacStreamInfo(buffer: ArrayBuffer): FlacStreamInfo | null {
  const info = readFlacStreamInfo(new DataView(buffer));
  return info
    ? {
        ...info,
        durationSeconds:
          info.frameCount == null ? null : info.frameCount / info.sampleRate,
        codecName: "flac",
        label: "FLAC STREAMINFO",
        frameCountExact: info.frameCount != null,
      }
    : null;
}

// Measured with a different tone in each channel, and with cut and edited files:
//   - Above stereo, Chromium returns FLAC, Vorbis and AAC in WAVE order, except
//     7-channel AAC, and reorders Opus. Firefox leaves Vorbis in its own order,
//     which puts the LFE on a weighted channel. Its AAC comes from the operating
//     system, so only its FLAC is trusted.
//   - Firefox turns the missing start of a cut MP3 into a burst of noise, which
//     reads as a true peak up to 19 dB too high, plays an MP4 on past the end of
//     its edit list, and can stop after the first part of a fragmented MP4.
//     Chromium gets all three right.
// Wrong output looks like any other audio and no feature test exposes it, so this
// goes by the browser's name. Safari's own decoder has not been measured. Chrome on
// iOS says "CriOS" and runs on WebKit, so it does not count as Chromium.
function isChromium() {
  return typeof navigator !== "undefined" && /Chrome\//.test(navigator.userAgent);
}

/** Whether a source has a channel order this browser cannot be trusted with. */
export function needsCompatibilityChannelOrder(
  source: { codecName?: string; channelCount: number } | null,
) {
  if (source == null || source.channelCount <= 2) {
    return false;
  }
  const codecName = source.codecName ?? "";
  return !(
    /^flac$/i.test(codecName) ||
    (isChromium() &&
      (/^vorbis$/i.test(codecName) ||
        (/^(?:aac|mp4a)/i.test(codecName) && source.channelCount !== 7)))
  );
}

function assertBrowserChannelOrder(codecName: string | undefined, channelCount: number) {
  if (needsCompatibilityChannelOrder({ codecName, channelCount })) {
    throw new DecodeResourceError(
      "decode-failed",
      `This browser does not return this ${channelCount}-channel audio in a reliable channel order, so it needs the compatibility decoder.`,
      true,
    );
  }
}

function asciiMatches(bytes: Uint8Array, offset: number, text: string) {
  for (let index = 0; index < text.length; index += 1) {
    if (bytes[offset + index] !== text.charCodeAt(index)) {
      return false;
    }
  }
  return true;
}

// Random bytes hold one "O" in 256, so 1.5 GiB of ordinary audio stays under this.
// A file filled with them would otherwise freeze the page for most of a minute.
const MAX_OPUS_MARKER_CANDIDATES = 8_000_000;

/**
 * Names the codec of a source no probe could describe, which is every file that
 * needs ffprobe while Data Saver keeps it off. Opus is looked for in the whole
 * file, because missing it would give a wrong reading: OpusHead is in Ogg and
 * WebM, dOps in MP4. What is left is AAC as far as the channel order goes.
 */
function findCodecName(input: ArrayBuffer) {
  const bytes = new Uint8Array(input);
  const view = new DataView(input);
  let candidates = 0;
  for (let at = bytes.indexOf(0x4f); at >= 0; at = bytes.indexOf(0x4f, at + 1)) {
    candidates += 1;
    // Calling the unread rest Opus sends surround audio to the compatibility decoder.
    if (candidates > MAX_OPUS_MARKER_CANDIDATES) {
      return "opus";
    }
    // A dOps box above stereo has an exact size, which rules out stray bytes.
    if (
      asciiMatches(bytes, at, "OpusHead") ||
      (at >= 5 &&
        asciiMatches(bytes, at - 1, "dOps") &&
        view.getUint32(at - 5, false) === 21 + bytes[at + 4])
    ) {
      return "opus";
    }
  }
  const head = new TextDecoder("latin1").decode(bytes.subarray(0, 64 * 1024));
  return /\x7fFLAC|A_FLAC/.test(head)
    ? "flac"
    : /\x01vorbis|A_VORBIS/.test(head) ? "vorbis" : "aac";
}

function isMp4Source(input: ArrayBuffer) {
  return asciiMatches(new Uint8Array(input), 4, "ftyp");
}

/** Whether an MP4 keeps its audio in fragments: a `moof` box at the top level. */
function isFragmentedMp4(input: ArrayBuffer) {
  const view = new DataView(input);
  let offset = 0;
  while (offset + 8 <= view.byteLength) {
    if (view.getUint32(offset + 4, false) === 0x6d6f6f66) {
      return true;
    }
    let size = view.getUint32(offset, false);
    if (size === 1 && offset + 16 <= view.byteLength) {
      size = Number(view.getBigUint64(offset + 8, false));
    }
    if (size < 8) {
      return false;
    }
    offset += size;
  }
  return false;
}

const MPEG1_LAYER3_KBPS = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const MPEG2_LAYER3_KBPS = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];

/** Reads an MPEG 1, 2 or 2.5 Layer III frame header. Free format is not read. */
function readMp3Frame(bytes: Uint8Array, offset: number) {
  if (
    offset + 6 > bytes.length ||
    bytes[offset] !== 0xff ||
    (bytes[offset + 1] & 0xe6) !== 0xe2
  ) {
    return null;
  }
  const version = (bytes[offset + 1] >> 3) & 0x3;
  const rateIndex = (bytes[offset + 2] >> 2) & 0x3;
  const mpeg1 = version === 3;
  const kbps = (mpeg1 ? MPEG1_LAYER3_KBPS : MPEG2_LAYER3_KBPS)[bytes[offset + 2] >> 4];
  if (version === 1 || rateIndex === 3 || !kbps) {
    return null;
  }
  const sampleRate =
    [44_100, 48_000, 32_000][rateIndex] / (mpeg1 ? 1 : version === 2 ? 2 : 4);
  const padding = (bytes[offset + 2] >> 1) & 0x1;
  const mono = bytes[offset + 3] >> 6 === 3;
  return {
    mpeg1,
    // Two CRC bytes follow the header when the protection bit is clear.
    sideInfoOffset: offset + ((bytes[offset + 1] & 0x1) === 1 ? 4 : 6),
    sideInfoBytes: mpeg1 ? (mono ? 17 : 32) : mono ? 9 : 17,
    end: offset + Math.floor(((mpeg1 ? 144 : 72) * kbps * 1000) / sampleRate) + padding,
  };
}

/**
 * Whether an MP3 opens with a Xing or Info header but its first audio frame still
 * points at data from before the file began (`main_data_begin` above zero). Tools
 * that cut an MP3 without re-encoding it leave files like this.
 */
export function startsWithMissingMp3Data(input: ArrayBuffer) {
  const bytes = new Uint8Array(input);
  // Taggers can leave several ID3v2 tags in a row. The size bytes hold 7 bits each,
  // and a flag says that 10 bytes of footer follow.
  let start = 0;
  while (
    start + 10 <= bytes.length &&
    asciiMatches(bytes, start, "ID3") &&
    (bytes[start + 6] | bytes[start + 7] | bytes[start + 8] | bytes[start + 9]) < 0x80
  ) {
    start +=
      10 +
      ((bytes[start + 6] << 21) | (bytes[start + 7] << 14) | (bytes[start + 8] << 7) | bytes[start + 9]) +
      ((bytes[start + 5] & 0x10) !== 0 ? 10 : 0);
  }
  const scanEnd = Math.min(bytes.length, start + 256 * 1024);
  for (let offset = start; offset < scanEnd; offset += 1) {
    const header = readMp3Frame(bytes, offset);
    const audio = header && readMp3Frame(bytes, header.end);
    if (!header || !audio) {
      continue;
    }
    // Encoders place the tag after the side info, with or without a CRC gap.
    const tagged = [offset + 4, header.sideInfoOffset].some((base) => {
      const tag = base + header.sideInfoBytes;
      return asciiMatches(bytes, tag, "Xing") || asciiMatches(bytes, tag, "Info");
    });
    const mainDataBegin = audio.mpeg1
      ? (bytes[audio.sideInfoOffset] << 1) | (bytes[audio.sideInfoOffset + 1] >> 7)
      : bytes[audio.sideInfoOffset];
    return tagged && mainDataBegin > 0;
  }
  return false;
}

function isMp3Source(metadata: BrowserSourceMetadata | null, file: File) {
  return metadata?.codecName
    ? /^mp3/i.test(metadata.codecName)
    : /\.mp3$/i.test(file.name) || /^audio\/(?:mpeg|mp3)$/i.test(file.type);
}

// Bounded grace an already-aborted browser decode is given to actually drain
// before it is abandoned. decodeAudioData exposes no cancellation and, for some
// pathological inputs, its promise never settles (a documented WebKit/Blink
// failure mode). Without a bound the drain wait parks forever, pinning the
// browser-decode window slot and deadlocking every later browser decode on a
// capacity-1 device. 10 s is long enough that a merely-slow decode still drains
// on the normal path (so its transient memory is freed before the slot is
// released), yet short enough to recover a genuinely stuck decode promptly.
const BROWSER_DECODE_DRAIN_GRACE_MS = 10_000;

// Thrown when a browser decode has not settled within the post-abort drain
// grace. Distinct from an ordinary abort so the caller can retire the lane the
// (possibly still-running) decode is on. Uses the time-limit-exceeded code so
// existing failure classification treats it as a non-retryable time-budget
// failure, exactly like the maxDecodeMs abort it escalates from.
export class BrowserDecodeDrainTimeoutError extends DecodeResourceError {
  constructor(message: string) {
    super("time-limit-exceeded", message);
    this.name = "BrowserDecodeDrainTimeoutError";
  }
}

export function isBrowserDecodeDrainTimeout(
  error: unknown,
): error is BrowserDecodeDrainTimeoutError {
  return error instanceof BrowserDecodeDrainTimeoutError;
}

// Web Audio exposes no reliable cancellation primitive for decodeAudioData.
// On the normal path we never reject the wrapper while that decode is still
// running: callers use settlement to release/reassign a lane, and early
// rejection would allow the unabortable decode to overlap the replacement job.
// The UI reacts to its own AbortSignal immediately; this promise drains first,
// then reports the cancellation before any channel copy or analysis handoff.
//
// The one exception is a decode whose promise never settles: once the signal
// has aborted (cancel or the maxDecodeMs budget), the still-pending decode is
// raced against a bounded grace timer, and on expiry the wrapper rejects with a
// terminal BrowserDecodeDrainTimeoutError instead of parking forever. That is
// the only way the browser-decode window slot can be reclaimed from a zombie
// decode; the caller retires the lane so the still-draining decode never
// overlaps a future job. A NORMALLY-settling decode is unaffected: the grace
// only ever arms after an abort, and a decode that drains within it still
// reports the cancellation reason (release only after settle is preserved).
export async function waitForBrowserDecodeDrain<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
  graceMs: number = BROWSER_DECODE_DRAIN_GRACE_MS,
): Promise<T> {
  throwIfAborted(signal);

  // If the grace race abandons `promise` (or the guard above already threw), a
  // later rejection from decodeAudioData must not surface as an unhandled
  // rejection. This side-chain swallows it and does not consume the rejection
  // for the race, which observes the original promise independently.
  void promise.catch(() => undefined);

  let graceTimer: ReturnType<typeof setTimeout> | null = null;
  let abortListener: (() => void) | null = null;

  // Only ever rejects — and only once the signal has aborted and the bounded
  // grace has then elapsed without the decode settling.
  const drainGrace = new Promise<never>((_, reject) => {
    const armGrace = () => {
      if (graceTimer != null) {
        return;
      }
      graceTimer = setTimeout(() => {
        reject(
          new BrowserDecodeDrainTimeoutError(
            "Browser decoding did not finish within its time budget and was abandoned.",
          ),
        );
      }, graceMs);
    };

    if (signal?.aborted) {
      armGrace();
    } else if (signal) {
      abortListener = armGrace;
      signal.addEventListener("abort", armGrace, { once: true });
    }
  });

  try {
    const value = await Promise.race([promise, drainGrace]);
    throwIfAborted(signal);
    return value;
  } catch (error) {
    // The drain-grace expiry is terminal and must survive: the caller keys lane
    // retirement on it, so it must not be masked by the signal's abort reason.
    // Every other rejection still defers to a cancellation/time-budget reason
    // once the decoder has drained, else preserves the decoder's own error.
    if (isBrowserDecodeDrainTimeout(error)) {
      throw error;
    }
    throwIfAborted(signal);
    throw error;
  } finally {
    if (graceTimer != null) {
      clearTimeout(graceTimer);
    }
    if (abortListener && signal) {
      signal.removeEventListener("abort", abortListener);
    }
  }
}

function createDecodeSignal(externalSignal: AbortSignal | undefined, maxDecodeMs: number) {
  const controller = new AbortController();
  const forwardExternalAbort = () => {
    controller.abort(
      externalSignal?.reason instanceof Error
        ? externalSignal.reason
        : new DecodeResourceError("cancelled", "Audio decoding was canceled."),
    );
  };
  if (externalSignal?.aborted) {
    forwardExternalAbort();
  } else {
    externalSignal?.addEventListener("abort", forwardExternalAbort, { once: true });
  }
  const timeoutId = window.setTimeout(() => {
    controller.abort(
      new DecodeResourceError(
        "time-limit-exceeded",
        `Browser decoding exceeded the ${maxDecodeMs} ms execution-time budget.`,
      ),
    );
  }, maxDecodeMs);

  return {
    signal: controller.signal,
    cleanup: () => {
      window.clearTimeout(timeoutId);
      externalSignal?.removeEventListener("abort", forwardExternalAbort);
    },
  };
}

function createDecodeContext(
  constructors: ReturnType<typeof getDecodeContextConstructors>,
  sourceMetadata: BrowserSourceMetadata | null,
) {
  if (sourceMetadata?.sampleRate) {
    if (constructors.offline) {
      try {
        return {
          context: new constructors.offline(
            sourceMetadata.channelCount,
            1,
            sourceMetadata.sampleRate,
          ) as BaseAudioContext,
          requestedSourceRate: true,
          offline: true,
          cleanup: () => undefined,
        };
      } catch {
        // Fall through to a source-rate realtime context on older engines.
      }
    }

    if (constructors.realtime) {
      try {
        const context = new constructors.realtime({ sampleRate: sourceMetadata.sampleRate });
        return {
          context,
          requestedSourceRate: true,
          offline: false,
          cleanup: () => void context.close().catch(() => undefined),
        };
      } catch {
        // Some browsers expose the options bag but reject specific rates. Fall back to default decode behaviour.
      }
    }
  }

  if (constructors.realtime) {
    try {
      const context = new constructors.realtime();
      return {
        context,
        requestedSourceRate: false,
        offline: false,
        cleanup: () => void context.close().catch(() => undefined),
      };
    } catch {
      throw new Error("This browser could not create an audio decoding context.");
    }
  }

  throw new Error("This browser could not create an audio decoding context.");
}

async function copyChannelWithYield(
  source: Float32Array,
  signal: AbortSignal,
  measurePeak: boolean,
) {
  const copy = new Float32Array(source.length);
  let peak = 0;
  for (let offset = 0; offset < source.length; offset += CHANNEL_COPY_CHUNK_SAMPLES) {
    throwIfAborted(signal);
    const end = Math.min(source.length, offset + CHANNEL_COPY_CHUNK_SAMPLES);
    copy.set(source.subarray(offset, end), offset);
    if (measurePeak) {
      for (let index = offset; index < end; index += 1) {
        peak = Math.max(peak, Math.abs(copy[index]));
      }
    }
    if (end < source.length) {
      await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
    }
  }
  return { copy, peak };
}

export async function decodeAudioFileInBrowser(
  file: File,
  primaryError?: string,
  sourceBuffer?: ArrayBuffer,
  options: BrowserDecodeOptions = {},
): Promise<DecodedAudioTransfer> {
  const contextConstructors = getDecodeContextConstructors();
  const budget = resolveDecodeBudget(options.budget);
  const decodeSignal = createDecodeSignal(options.signal, budget.maxDecodeMs);
  let cleanupContext: (() => void) | null = null;

  try {
    throwIfAborted(decodeSignal.signal);
    if (!sourceBuffer) {
      assertSourceWithinBudget(file.size, budget);
    }
    const input = sourceBuffer ?? await file.arrayBuffer();
    throwIfAborted(decodeSignal.signal);
    assertSourceWithinBudget(input.byteLength, budget);
    const parsedFlacMetadata = parseFlacStreamInfo(input);
    const suppliedMetadata = options.sourceMetadata;
    const sourceMetadata: BrowserSourceMetadata | null = suppliedMetadata
      ? {
          ...suppliedMetadata,
          label: suppliedMetadata.label ?? "Source probe",
          frameCountExact: suppliedMetadata.frameCountExact ?? false,
        }
      : parsedFlacMetadata;
    if (sourceMetadata?.frameCount != null) {
      validateDecodeProbeMetadata(sourceMetadata, budget, sourceMetadata.label);
    }
    if (sourceMetadata) {
      assertBrowserChannelOrder(sourceMetadata.codecName, sourceMetadata.channelCount);
    }
    const mp3Source = isMp3Source(sourceMetadata, file);
    if (mp3Source && !isChromium() && startsWithMissingMp3Data(input)) {
      throw new DecodeResourceError(
        "decode-failed",
        "This MP3 was cut without re-encoding, and this browser can add noise at the start of such files, so it needs the compatibility decoder.",
        true,
      );
    }
    if (!isChromium() && isFragmentedMp4(input)) {
      throw new DecodeResourceError(
        "decode-failed",
        "This MP4 is stored in fragments, and this browser can stop after the first one, so it needs the compatibility decoder.",
        true,
      );
    }
    // decodeAudioData detaches the input, so read these first.
    const mp4Source = isMp4Source(input);
    const codecName = sourceMetadata?.codecName ?? findCodecName(input);
    const contextState = createDecodeContext(contextConstructors, sourceMetadata);
    cleanupContext = contextState.cleanup;
    const decoded = await waitForBrowserDecodeDrain(
      contextState.context.decodeAudioData(input),
      decodeSignal.signal,
    );
    throwIfAborted(decodeSignal.signal);
    const channelCount = decoded.numberOfChannels;
    // A source no probe could describe, or whose header understates its channels.
    assertBrowserChannelOrder(codecName, channelCount);
    const statedSeconds = sourceMetadata?.statedDurationSeconds ??
      (sourceMetadata?.frameCountExact ? sourceMetadata.durationSeconds : null);
    // Audio past the end of an edit list. Chromium follows those, so there a longer
    // decode only means the header understates the length. Other formats are left
    // alone: a stale or joined MP3 header can understate it too.
    if (
      mp4Source &&
      !isChromium() &&
      sourceMetadata != null &&
      statedSeconds != null &&
      isDecodeTooLong(statedSeconds, decoded.duration, sourceMetadata.sampleRate)
    ) {
      throw new DecodeResourceError(
        "decode-failed",
        "This browser read audio that the file's edit list leaves out, so it needs the compatibility decoder.",
        true,
      );
    }
    assertDecodedFootprint(
      {
        frameCount: decoded.length,
        channelCount,
        sampleRate: decoded.sampleRate,
        durationSeconds: decoded.duration,
      },
      budget,
      "Browser decoder output",
    );

    const channelViews: Float32Array[] = [];
    for (let index = 0; index < channelCount; index += 1) {
      throwIfAborted(decodeSignal.signal);
      channelViews.push(decoded.getChannelData(index));
    }
    validatePlanarChannels(
      channelViews,
      {
        frameCount: decoded.length,
        channelCount,
        sampleRate: decoded.sampleRate,
        durationSeconds: decoded.duration,
      },
      budget,
      "Browser decoder output",
    );

    const channels: Float32Array[] = [];
    let samplePeak = 0;
    for (const [index, channelView] of channelViews.entries()) {
      throwIfAborted(decodeSignal.signal);
      const { copy, peak } = await copyChannelWithYield(
        channelView,
        decodeSignal.signal,
        mp3Source,
      );
      channels.push(copy);
      samplePeak = Math.max(samplePeak, peak);
      if (index + 1 < channelViews.length) {
        await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
      }
    }
    throwIfAborted(decodeSignal.signal);
    validatePlanarChannels(
      channels,
      {
        frameCount: decoded.length,
        channelCount,
        sampleRate: decoded.sampleRate,
        durationSeconds: decoded.duration,
      },
      budget,
      "Copied browser decoder output",
    );

    const decodeNotes = [
      "Browsers report less about a file than reading it directly does, so some details may be missing.",
    ];
    const warnings: string[] = [];
    const cutShort =
      sourceMetadata != null &&
      statedSeconds != null &&
      isDecodeCutShort(statedSeconds, decoded.duration, sourceMetadata.sampleRate);
    if (cutShort) {
      warnings.push(describeIncompleteAudio(statedSeconds, decoded.duration));
    }
    if (primaryError) {
      decodeNotes.unshift(`Fallback used after another decoder failed: ${primaryError}`);
    }
    if (sourceMetadata) {
      decodeNotes.push(
        `${sourceMetadata.label} reports ${numberFormatter.format(sourceMetadata.sampleRate)} Hz${sourceMetadata.bitDepth == null ? "" : `, ${sourceMetadata.bitDepth}-bit`}, ${sourceMetadata.channelCount} channel${sourceMetadata.channelCount === 1 ? "" : "s"}.`,
      );
      if (contextState.requestedSourceRate) {
        decodeNotes.push(
          `Requested ${contextState.offline ? "offline " : ""}browser decoding at the source sample rate of ${numberFormatter.format(sourceMetadata.sampleRate)} Hz.`,
        );
      }
      if (decoded.sampleRate !== sourceMetadata.sampleRate) {
        warnings.push(
          `Browser decoder returned ${numberFormatter.format(decoded.sampleRate)} Hz after source metadata reported ${numberFormatter.format(sourceMetadata.sampleRate)} Hz; analysis uses the decoded PCM sample rate.`,
        );
      }
      if (decoded.numberOfChannels !== sourceMetadata.channelCount) {
        warnings.push(
          `Browser decoder returned ${decoded.numberOfChannels} channel${decoded.numberOfChannels === 1 ? "" : "s"} after source metadata reported ${sourceMetadata.channelCount}.`,
        );
      }
      if (
        !cutShort &&
        sourceMetadata.frameCountExact &&
        sourceMetadata.frameCount != null &&
        decoded.length !== sourceMetadata.frameCount
      ) {
        warnings.push(
          `Browser decoder returned ${numberFormatter.format(decoded.length)} frames after source metadata reported ${numberFormatter.format(sourceMetadata.frameCount)}; analysis uses the decoded PCM frame count.`,
        );
      }
    } else {
      warnings.push(
        `This file's sample rate could not be read, so the browser decoded it at this device's rate of ${numberFormatter.format(decoded.sampleRate)} Hz. If the source uses another rate, it was resampled and its peaks may differ.`,
      );
    }
    if (mp3Source && samplePeak === 1) {
      warnings.push(
        "This browser limits MP3 decoding to 0 dBFS and this file reaches that limit, so its real peak may be higher. For the exact value, choose Compatibility first in Home > Advanced options, then analyze the file again.",
      );
    }

    return toTransferAsset({
      fileName: file.name,
      mimeType: file.type || "application/octet-stream",
      sourceFormat: inferSourceFormat(file.name),
      sampleRate: decoded.sampleRate,
      // 32 is the float decode buffer. getSourceBitDepth in export.ts reads it as
      // an unknown source depth for every decoder except the native parsers.
      bitDepth: sourceMetadata?.bitDepth ?? 32,
      durationSeconds: decoded.duration,
      frameCount: decoded.length,
      channelCount,
      channelLayout: deriveChannelLayout(channelCount, null, "wave"),
      decoderMode: "browser-audio",
      decoderLabel: "Browser audio decoder",
      decoderSummary: "Decoded by this browser.",
      decodeNotes,
      warnings,
      channels,
    });
  } catch (error) {
    if (error instanceof Error) {
      throw error;
    }
    throw new Error("The browser decoder could not read this audio file.");
  } finally {
    decodeSignal.cleanup();
    // Realtime fallback contexts are always closed, including the zombie-drain
    // path. Offline contexts never open an output stream and expose no close().
    cleanupContext?.();
  }
}
