// Resolves a drop's DataTransfer into a flat list of Files, walking dropped
// folders through the FileSystem entry API where the browser supports it.
// Every resource dimension is bounded: files, visited entries, directory
// depth, pages per directory, callback wait, and total elapsed time.

export const MAX_DROPPED_FILES = 2000;

const MAX_DROPPED_ENTRIES = 8000;
const MAX_DIRECTORY_DEPTH = 12;
const MAX_DIRECTORY_PAGES = 256;
const MAX_DROP_TRAVERSAL_MS = 5000;

export interface DropTraversalBudget {
  maxFiles: number;
  maxEntries: number;
  maxDepth: number;
  maxDirectoryPages: number;
  deadlineMs: number;
}

const DEFAULT_DROP_TRAVERSAL_BUDGET: Readonly<DropTraversalBudget> = Object.freeze({
  maxFiles: MAX_DROPPED_FILES,
  maxEntries: MAX_DROPPED_ENTRIES,
  maxDepth: MAX_DIRECTORY_DEPTH,
  maxDirectoryPages: MAX_DIRECTORY_PAGES,
  deadlineMs: MAX_DROP_TRAVERSAL_MS,
});

/** Why part of a drop was left out, in the order the notice reports them. */
export type DropSkipReason = "file-limit" | "item-limit" | "depth" | "time" | "unreadable";

export interface DroppedFilesResult {
  files: File[];
  skipReasons: DropSkipReason[];
}

/** One sentence per reason, or null when the whole drop was read. */
export function describeDropSkips(reasons: readonly DropSkipReason[]): string | null {
  const limit = MAX_DROPPED_FILES.toLocaleString("en-GB");
  const sentences: Record<DropSkipReason, string> = {
    "file-limit": `That drop has more than ${limit} files, so only the first ${limit} were considered. Drop the rest separately.`,
    "item-limit": "That drop has more files and folders than TruePeak can scan at once, so some were skipped. Drop smaller folders separately.",
    depth: `Folders more than ${MAX_DIRECTORY_DEPTH} levels deep were skipped. Drop those folders on their own.`,
    time: "That drop took too long to read, so some items were skipped. Drop smaller folders separately.",
    unreadable: "Some items in that drop couldn't be read, so they were skipped. Check that you can open them, then add them again.",
  };
  const parts = (Object.keys(sentences) as DropSkipReason[])
    .filter((reason) => reasons.includes(reason))
    .map((reason) => sentences[reason]);
  return parts.length ? parts.join(" ") : null;
}

function boundedInteger(value: number | undefined, fallback: number, ceiling: number) {
  if (!Number.isSafeInteger(value) || value == null || value <= 0) {
    return fallback;
  }
  return Math.min(value, ceiling);
}

function resolveTraversalBudget(
  budget?: Partial<DropTraversalBudget>,
): DropTraversalBudget {
  return {
    maxFiles: boundedInteger(
      budget?.maxFiles,
      DEFAULT_DROP_TRAVERSAL_BUDGET.maxFiles,
      DEFAULT_DROP_TRAVERSAL_BUDGET.maxFiles,
    ),
    maxEntries: boundedInteger(
      budget?.maxEntries,
      DEFAULT_DROP_TRAVERSAL_BUDGET.maxEntries,
      DEFAULT_DROP_TRAVERSAL_BUDGET.maxEntries,
    ),
    maxDepth: boundedInteger(
      budget?.maxDepth,
      DEFAULT_DROP_TRAVERSAL_BUDGET.maxDepth,
      DEFAULT_DROP_TRAVERSAL_BUDGET.maxDepth,
    ),
    maxDirectoryPages: boundedInteger(
      budget?.maxDirectoryPages,
      DEFAULT_DROP_TRAVERSAL_BUDGET.maxDirectoryPages,
      DEFAULT_DROP_TRAVERSAL_BUDGET.maxDirectoryPages,
    ),
    deadlineMs: boundedInteger(
      budget?.deadlineMs,
      DEFAULT_DROP_TRAVERSAL_BUDGET.deadlineMs,
      DEFAULT_DROP_TRAVERSAL_BUDGET.deadlineMs,
    ),
  };
}

function fileAt(files: FileList, index: number) {
  return files.item(index) ?? files[index] ?? null;
}

function itemAt(items: DataTransferItemList, index: number) {
  return items[index] ?? null;
}

function remainingDeadlineMs(deadlineAt: number) {
  return Math.max(0, Math.ceil(deadlineAt - performance.now()));
}

function readEntriesPage(
  reader: FileSystemDirectoryReader,
  deadlineAt: number,
): Promise<FileSystemEntry[] | null> {
  const remaining = remainingDeadlineMs(deadlineAt);
  if (remaining <= 0) {
    return Promise.resolve(null);
  }

  return new Promise((resolve) => {
    let settled = false;
    const finish = (entries: FileSystemEntry[] | null) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeoutId);
      resolve(entries);
    };
    const timeoutId = setTimeout(() => finish(null), remaining);
    try {
      reader.readEntries(
        (entries) => finish(entries),
        () => finish(null),
      );
    } catch {
      finish(null);
    }
  });
}

function entryToFile(
  entry: FileSystemFileEntry,
  deadlineAt: number,
): Promise<File | null> {
  const remaining = remainingDeadlineMs(deadlineAt);
  if (remaining <= 0) {
    return Promise.resolve(null);
  }

  return new Promise((resolve) => {
    let settled = false;
    const finish = (file: File | null) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeoutId);
      resolve(file);
    };
    const timeoutId = setTimeout(() => finish(null), remaining);
    try {
      entry.file(
        (file) => finish(file),
        () => finish(null),
      );
    } catch {
      finish(null);
    }
  });
}

export async function collectDroppedFiles(
  dataTransfer: DataTransfer,
  requestedBudget?: Partial<DropTraversalBudget>,
): Promise<DroppedFilesResult> {
  const budget = resolveTraversalBudget(requestedBudget);
  const deadlineAt = performance.now() + budget.deadlineMs;
  const skipReasons = new Set<DropSkipReason>();
  const result = (files: File[]): DroppedFilesResult => ({
    files,
    skipReasons: [...skipReasons],
  });

  // Snapshot only bounded prefixes synchronously: items and files can become
  // unreadable once the drop handler yields, but spreading either collection
  // first would defeat the cap.
  const flatFiles: File[] = [];
  const flatLength = dataTransfer.files.length;
  for (let index = 0; index < flatLength && flatFiles.length < budget.maxFiles; index += 1) {
    const file = fileAt(dataTransfer.files, index);
    if (file) {
      flatFiles.push(file);
    }
  }
  if (flatLength > flatFiles.length) {
    skipReasons.add("file-limit");
  }

  const rootEntries: FileSystemEntry[] = [];
  let entriesVisited = 0;
  const items = dataTransfer.items;
  if (items) {
    for (let index = 0; index < items.length; index += 1) {
      if (performance.now() >= deadlineAt || entriesVisited >= budget.maxEntries) {
        skipReasons.add(entriesVisited >= budget.maxEntries ? "item-limit" : "time");
        break;
      }

      const item = itemAt(items, index);
      if (!item || item.kind !== "file") {
        continue;
      }
      entriesVisited += 1;
      let entry: FileSystemEntry | null = null;
      try {
        entry = typeof item.webkitGetAsEntry === "function" ? item.webkitGetAsEntry() : null;
      } catch {
        // Fall back to the bounded FileList snapshot below.
      }
      if (entry) {
        rootEntries.push(entry);
      }
    }
  }

  if (!rootEntries.length) {
    return result(flatFiles);
  }

  const collected: File[] = [];
  const addLimitReason = () => {
    skipReasons.add(
      collected.length >= budget.maxFiles
        ? "file-limit"
        : entriesVisited >= budget.maxEntries
          ? "item-limit"
          : "time",
    );
  };
  // A read that ran into the deadline returns nothing, just like one that failed.
  // Its timer can fire a fraction of a millisecond before the clock gets there.
  const addReadFailure = () => {
    skipReasons.add(remainingDeadlineMs(deadlineAt) <= 1 ? "time" : "unreadable");
  };

  const walk = async (
    entry: FileSystemEntry,
    depth: number,
    alreadyCounted = false,
  ): Promise<void> => {
    if (
      collected.length >= budget.maxFiles ||
      performance.now() >= deadlineAt
    ) {
      addLimitReason();
      return;
    }
    if (!alreadyCounted) {
      if (entriesVisited >= budget.maxEntries) {
        addLimitReason();
        return;
      }
      entriesVisited += 1;
    }

    if (entry.isFile) {
      const file = await entryToFile(entry as FileSystemFileEntry, deadlineAt);
      if (!file) {
        addReadFailure();
        return;
      }
      collected.push(file);
      return;
    }

    if (!entry.isDirectory) {
      return;
    }
    if (depth >= budget.maxDepth) {
      skipReasons.add("depth");
      return;
    }

    let reader: FileSystemDirectoryReader;
    try {
      reader = (entry as FileSystemDirectoryEntry).createReader();
    } catch {
      addReadFailure();
      return;
    }

    let pagesRead = 0;
    while (pagesRead < budget.maxDirectoryPages) {
      if (
        collected.length >= budget.maxFiles ||
        entriesVisited >= budget.maxEntries ||
        performance.now() >= deadlineAt
      ) {
        addLimitReason();
        return;
      }

      const page = await readEntriesPage(reader, deadlineAt);
      if (page == null) {
        addReadFailure();
        return;
      }
      pagesRead += 1;
      if (page.length === 0) {
        return;
      }

      // Consume this page directly. Do not spread it into a directory-wide
      // accumulator or request another page before the current one is done.
      for (let index = 0; index < page.length; index += 1) {
        if (
          collected.length >= budget.maxFiles ||
          entriesVisited >= budget.maxEntries ||
          performance.now() >= deadlineAt
        ) {
          addLimitReason();
          return;
        }
        await walk(page[index], depth + 1);
      }
    }

    skipReasons.add("item-limit");
  };

  for (const entry of rootEntries) {
    if (
      collected.length >= budget.maxFiles ||
      performance.now() >= deadlineAt
    ) {
      addLimitReason();
      break;
    }
    await walk(entry, 0, true);
  }

  if (!collected.length && flatFiles.length) {
    return result(flatFiles);
  }

  return result(collected);
}
