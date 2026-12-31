"use client";

import { useCallback, useState } from "react";
import { CUSTOM_PRESET_ID, type TargetWorkspaceState } from "@/audio/presets";
import { useOverlayHistoryEntry } from "@/hooks/use-overlay-history";
import { currentJobId, isUnfinishedJob } from "@/lib/session-selectors";
import type { AnalysisJob, TargetPreset } from "@/types/audio";

export type ConfirmDialogState =
  | { type: "remove-job"; jobId: string }
  | { type: "clear-finished" }
  | { type: "clear-session" }
  | { type: "clear-history" }
  | { type: "close-preset-drawer" }
  | null;

interface ConfirmDialogCopy {
  title: string;
  description: string;
  confirmLabel: string;
}

const numberFormatter = new Intl.NumberFormat("en-GB");
const ADD_AGAIN_HINT = "you'll need to add the file again.";

/** What was not applied, and which target stays active without it. */
function describeDiscardedDraft({ committed, draft }: TargetWorkspaceState, activeTarget: TargetPreset) {
  const active = activeTarget.id === CUSTOM_PRESET_ID ? "Your previous custom target" : activeTarget.label;
  // A published preset only has its tolerance to edit.
  const onlyTolerance = draft.presetId === committed.presetId && (
    draft.presetId !== CUSTOM_PRESET_ID || (
      draft.customTargetLufs === committed.customTargetLufs &&
      draft.customTruePeak === committed.customTruePeak &&
      draft.policy === committed.policy
    )
  );
  return onlyTolerance
    ? `Your tolerance change hasn't been applied. ${active} keeps ±${activeTarget.toleranceLufs} LU.`
    : `Your custom target hasn't been applied. ${active} stays active.`;
}

// "Deleted" is only said of results: files on disk are never touched, and a
// file without a result has nothing to delete.
function describeConfirmDialog(
  state: Exclude<ConfirmDialogState, null>,
  jobs: AnalysisJob[],
  targetState: TargetWorkspaceState,
  activeTarget: TargetPreset,
  historyEnabled: boolean,
): ConfirmDialogCopy {
  switch (state.type) {
    case "remove-job": {
      const jobId = currentJobId(jobs, state.jobId);
      const job = jobs.find((candidate) => candidate.id === jobId);
      return {
        title: `Remove ${job?.fileName ?? "this file"}?`,
        description: job?.result
          ? `Its result is deleted. To measure it again, ${ADD_AGAIN_HINT}`
          : `It has no result. To measure it later, ${ADD_AGAIN_HINT}`,
        confirmLabel: "Remove file",
      };
    }
    case "clear-finished": {
      const finished = jobs.filter((job) => !isUnfinishedJob(job));
      const one = finished.length === 1;
      return {
        title: `Clear ${numberFormatter.format(finished.length)} finished ${one ? "file" : "files"}?`,
        description: [
          finished.some((job) => job.result)
            ? `${one ? "Its result is" : "Their results are"} deleted. This can't be undone.`
            : `${one ? "It has no result" : "They have no results"}. To measure ${one ? "it" : "them"}, you'll need to add the ${one ? "file" : "files"} again.`,
          finished.length < jobs.length ? "Files still in progress stay." : null,
        ].filter(Boolean).join(" "),
        confirmLabel: "Clear finished",
      };
    }
    case "clear-session": {
      const one = jobs.length === 1;
      return {
        title: one ? "Clear 1 file?" : `Clear all ${numberFormatter.format(jobs.length)} files?`,
        description: [
          jobs.some((job) => job.result)
            ? `${one ? "Its result" : "Their results"} and the recovery copy in this browser are deleted. This can't be undone. Export the session first if you want to keep ${one ? "it" : "them"}.`
            : `${one ? "It has no result" : "They have no results"}. To measure ${one ? "it" : "them"} later, you'll need to add the ${one ? "file" : "files"} again.`,
          historyEnabled ? "Saved history is kept." : null,
        ].filter(Boolean).join(" "),
        confirmLabel: "Clear session",
      };
    }
    case "clear-history":
      return {
        title: "Clear saved history?",
        description: "The summary cards saved in this browser are deleted. This can't be undone. Files in the current session stay.",
        confirmLabel: "Clear saved history",
      };
    case "close-preset-drawer":
      return {
        title: "Discard unapplied preset changes?",
        description: describeDiscardedDraft(targetState, activeTarget),
        confirmLabel: "Discard changes",
      };
  }
}

export interface UseConfirmDialogOptions {
  activeTarget: TargetPreset;
  clearFinished: () => void;
  clearRecentSessions: () => boolean;
  clearSession: () => void;
  handleCancelDraft: () => void;
  historyEnabled: boolean;
  jobs: AnalysisJob[];
  pushUiNotice: (message: string) => void;
  removeJob: (jobId: string) => void;
  setWorkspaceDrawer: (drawer: "none" | "history") => void;
  targetState: TargetWorkspaceState;
  workspaceDrawer: string;
}

export function useConfirmDialog({
  activeTarget,
  clearFinished,
  clearRecentSessions,
  clearSession,
  handleCancelDraft,
  historyEnabled,
  jobs,
  pushUiNotice,
  removeJob,
  setWorkspaceDrawer,
  targetState,
  workspaceDrawer,
}: UseConfirmDialogOptions) {
  const [state, setState] = useState<ConfirmDialogState>(null);
  // The counts follow the session while the dialog is open. After it closes the
  // last text stays, so it does not change during the exit animation.
  const [copy, setCopy] = useState<ConfirmDialogCopy | null>(null);
  if (state) {
    const nextCopy = describeConfirmDialog(state, jobs, targetState, activeTarget, historyEnabled);
    if (nextCopy.title !== copy?.title || nextCopy.description !== copy.description) {
      setCopy(nextCopy);
    }
  }
  const dismissConfirmDialog = useCallback(() => setState(null), []);
  const { closeHistoryEntry, openHistoryEntry } = useOverlayHistoryEntry(
    "confirm-dialog",
    dismissConfirmDialog,
  );
  const closeConfirmDialog = useCallback(() => closeHistoryEntry(), [closeHistoryEntry]);
  const openConfirmDialog = useCallback((next: Exclude<ConfirmDialogState, null>) => {
    setState(next);
    openHistoryEntry();
  }, [openHistoryEntry]);
  const requestRemoveJob = useCallback((jobId: string) => {
    openConfirmDialog({ type: "remove-job", jobId });
  }, [openConfirmDialog]);
  const requestClearFinished = useCallback(() => openConfirmDialog({ type: "clear-finished" }), [openConfirmDialog]);
  const requestClearSession = useCallback(() => openConfirmDialog({ type: "clear-session" }), [openConfirmDialog]);
  const requestClearHistory = useCallback(() => openConfirmDialog({ type: "clear-history" }), [openConfirmDialog]);
  const requestClosePresetDrawer = useCallback(() => openConfirmDialog({ type: "close-preset-drawer" }), [openConfirmDialog]);

  const runConfirmedAction = useCallback(() => {
    if (!state) return;
    const requestedAction = state;
    closeHistoryEntry(() => {
      switch (requestedAction.type) {
        case "remove-job":
          removeJob(currentJobId(jobs, requestedAction.jobId));
          pushUiNotice("File removed from this session.");
          break;
        case "clear-finished":
          clearFinished();
          break;
        case "clear-session":
          clearSession();
          break;
        case "clear-history": {
          const cleared = clearRecentSessions();
          if (cleared && workspaceDrawer === "history") setWorkspaceDrawer("none");
          break;
        }
        case "close-preset-drawer":
          handleCancelDraft();
          setWorkspaceDrawer("none");
          break;
      }
    });
  }, [
    closeHistoryEntry,
    clearFinished,
    clearRecentSessions,
    clearSession,
    handleCancelDraft,
    jobs,
    pushUiNotice,
    removeJob,
    setWorkspaceDrawer,
    state,
    workspaceDrawer,
  ]);

  return {
    closeConfirmDialog,
    confirmDialogCopy: copy,
    confirmDialogState: state,
    requestClearFinished,
    requestClearHistory,
    requestClearSession,
    requestClosePresetDrawer,
    requestRemoveJob,
    runConfirmedAction,
  };
}
