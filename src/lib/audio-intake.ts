import { MAX_SESSION_JOBS, planSessionIntake } from "@/audio/session-file";
import { fileIdentityKey } from "@/lib/file-identity";

const SUPPORTED_AUDIO_EXTENSIONS = new Set([
  "wav",
  "rf64",
  "aif",
  "aiff",
  "aifc",
  "mp3",
  "m4a",
  "aac",
  "flac",
  "ogg",
  "opus",
  "weba",
]);

/** For the file picker, which otherwise hides files whose type the system does not know. */
export const AUDIO_FILE_ACCEPT = ["audio/*", ...Array.from(SUPPORTED_AUDIO_EXTENSIONS, (extension) => `.${extension}`)].join(",");

// The file picker enforces `accept`, but drag-and-drop does not, so any dropped
// file (a folder, a .txt, an image) would otherwise become a job that only fails
// later at decode time. Filter intake centrally so both paths behave the same.
export function isSupportedAudioFile(file: File) {
  if (file.type.toLowerCase().startsWith("audio/")) {
    return true;
  }

  const extension = file.name.split(".").pop()?.toLowerCase() ?? "";
  return SUPPORTED_AUDIO_EXTENSIONS.has(extension);
}

export interface AudioIntakePlan {
  accepted: File[];
  sessionFiles: File[];
  unsupported: File[];
  empty: File[];
  duplicates: File[];
  overLimit: File[];
}

/**
 * Sorts one add into the files to analyze and the reasons the rest are left
 * out. The session limit is applied last, to files that could be analyzed, so
 * artwork and sidecar files in a folder never take up room.
 */
export function planAudioIntake(
  files: readonly File[],
  currentJobCount: number,
  knownIdentities: Iterable<string> = [],
): AudioIntakePlan {
  const plan: AudioIntakePlan = {
    accepted: [],
    sessionFiles: [],
    unsupported: [],
    empty: [],
    duplicates: [],
    overLimit: [],
  };
  const seen = new Set(knownIdentities);
  const candidates: File[] = [];
  for (const file of files) {
    const identity = fileIdentityKey(file);
    if (file.name.toLowerCase().endsWith(".truepeak.json")) {
      plan.sessionFiles.push(file);
    } else if (file.size <= 0) {
      plan.empty.push(file);
    } else if (!isSupportedAudioFile(file)) {
      plan.unsupported.push(file);
    } else if (seen.has(identity)) {
      plan.duplicates.push(file);
    } else {
      seen.add(identity);
      candidates.push(file);
    }
  }

  const { accepted } = planSessionIntake(currentJobCount, candidates.length);
  plan.accepted = candidates.slice(0, accepted);
  plan.overLimit = candidates.slice(accepted);
  return plan;
}

function nameFiles(files: readonly File[]) {
  const others = files.length - 1;
  return others > 0
    ? `${files[0].name} and ${others} other${others === 1 ? "" : "s"}`
    : files[0].name;
}

/** Says which files were left out and why, or null when every file was added. */
export function describeSkippedFiles(plan: AudioIntakePlan): string | null {
  const added = plan.accepted.length;
  const reasons: Array<[File[], string]> = [
    [plan.unsupported, "not a supported audio format"],
    [plan.empty, "empty"],
    [plan.duplicates, "already in this session"],
    [plan.overLimit, `over the ${MAX_SESSION_JOBS.toLocaleString("en-GB")}-file session limit`],
  ];
  const parts = reasons
    .filter(([files]) => files.length > 0)
    .map(([files, reason]) => `Skipped ${nameFiles(files)}: ${reason}.`);
  if (plan.sessionFiles.length) {
    parts.push(
      plan.sessionFiles.length === 1
        ? `${plan.sessionFiles[0].name} is a saved session. Use Open session file to load it.`
        : `${nameFiles(plan.sessionFiles)} are saved sessions. Use Open session file to load them one at a time.`,
    );
  }
  if (!parts.length) {
    return null;
  }
  return [
    ...(added > 0 ? [`Added ${added} file${added === 1 ? "" : "s"}.`] : []),
    ...parts,
  ].join(" ");
}
