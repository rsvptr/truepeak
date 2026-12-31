// How many files each page still has queued or running. Only finished results
// are stored for recovery, so after a crash or a closed tab this count is what
// lets the next page say how many files have to be added again.
//
// Each page writes its own entry, stamped like a recovery record, so a tab can
// tell files that were interrupted from files another open tab is working on.
import { MAX_SESSION_JOBS } from "@/audio/session-file";
import {
  currentOwnershipStamp,
  isRestoreAdoptable,
  resolveOwnership,
  stampOwnership,
  type LiveSessionOwnershipOptions,
} from "@/session/live-session-store";

// Releases before per-page entries kept one bare number under this key.
const PENDING_COUNT_KEY = "truepeak-pending-analysis-count-v1";
const PENDING_COUNT_PREFIX = `${PENDING_COUNT_KEY}:`;

function readCount(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? Math.min(value, MAX_SESSION_JOBS)
    : 0;
}

function readEntry(key: string): Record<string, unknown> {
  try {
    const entry: unknown = JSON.parse(localStorage.getItem(key) ?? "null");
    return entry && typeof entry === "object" ? (entry as Record<string, unknown>) : { count: entry };
  } catch {
    return {};
  }
}

/** Safe to call while the page is closing: it does not wait for anything. */
export function writePendingAnalysisCount(
  count: number,
  options: LiveSessionOwnershipOptions = {},
) {
  try {
    const stamp = currentOwnershipStamp(options);
    const key = `${PENDING_COUNT_PREFIX}${stamp.ownerId}`;
    if (count > 0) {
      localStorage.setItem(key, JSON.stringify(stampOwnership({ count }, stamp)));
    } else {
      localStorage.removeItem(key);
    }
  } catch {
    // This counter only explains work lost after a tab discard. The
    // completed-result recovery path remains authoritative when storage fails.
  }
}

/**
 * Files that pages no longer open left unfinished. `forget` drops those entries
 * once they have been reported; another open tab's entry is neither counted nor
 * dropped.
 */
export async function readInterruptedAnalysisCount(
  options: LiveSessionOwnershipOptions = {},
): Promise<{ count: number; forget: () => void }> {
  const ownership = await resolveOwnership(options);
  const keys: string[] = [];
  let count = 0;
  try {
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index);
      if (key !== PENDING_COUNT_KEY && !key?.startsWith(PENDING_COUNT_PREFIX)) {
        continue;
      }
      const entry = readEntry(key);
      if (entry.ownerId !== ownership.ownerId && isRestoreAdoptable(entry, ownership)) {
        keys.push(key);
        count += readCount(entry.count);
      }
    }
  } catch {
    // Nothing to report without localStorage.
  }
  return {
    count,
    forget: () => {
      try {
        keys.forEach((key) => localStorage.removeItem(key));
      } catch {
        // They are reported once more on the next load.
      }
    },
  };
}
