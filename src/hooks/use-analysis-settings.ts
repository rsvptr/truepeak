"use client";

import { useCallback, useEffect, useEffectEvent, useMemo, useState, useSyncExternalStore } from "react";
import {
  applyDraft,
  cancelDraft,
  createDefaultTargetState,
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
  type TargetWorkspaceState,
} from "@/audio/presets";
import {
  readAnalysisSettingsPreference,
  readAnalysisSettingsPreferenceServerSnapshot,
  subscribeAnalysisSettingsPreference,
  writeAnalysisSettingsPreference,
  type WorkspaceAnalysisSettings,
} from "@/lib/workspace-preferences";
import type { AnalysisMode, DecodePreference, TargetPreset } from "@/types/audio";

// Longer than a key repeat, so holding an arrow key counts as one choice.
const TARGET_SETTLE_MS = 600;

function readSettingsSnapshot() {
  const settings = readAnalysisSettingsPreference();
  return settings ? JSON.stringify(settings) : "";
}

function readServerSettingsSnapshot() {
  const settings = readAnalysisSettingsPreferenceServerSnapshot();
  return settings ? JSON.stringify(settings) : "";
}

export function useAnalysisSettings() {
  const serializedSettings = useSyncExternalStore(
    subscribeAnalysisSettingsPreference,
    readSettingsSnapshot,
    readServerSettingsSnapshot,
  );
  const storedSettings = useMemo<WorkspaceAnalysisSettings | null>(
    () => serializedSettings ? JSON.parse(serializedSettings) as WorkspaceAnalysisSettings : null,
    [serializedSettings],
  );
  // Key the target on the six fields stateFromStoredSettings reads, so writing
  // the decode preference or analysis mode keeps the same target object and
  // does not retarget (and rescore) every result.
  const hasStoredSettings = storedSettings != null;
  const storedPresetId = storedSettings?.selectedPresetId;
  const storedCustomTargetLufs = storedSettings?.customTargetLufs;
  const storedCustomTruePeak = storedSettings?.customTruePeak;
  const storedTargetTolerance = storedSettings?.targetTolerance;
  const storedCustomTolerance = storedSettings?.customTolerance;
  const storedCustomPolicy = storedSettings?.customPolicy;
  const storedTargetState = useMemo(
    () => hasStoredSettings
      ? stateFromStoredSettings({
        selectedPresetId: storedPresetId!,
        customTargetLufs: storedCustomTargetLufs!,
        customTruePeak: storedCustomTruePeak!,
        targetTolerance: storedTargetTolerance!,
        customTolerance: storedCustomTolerance,
        customPolicy: storedCustomPolicy!,
      })
      : createDefaultTargetState(),
    [hasStoredSettings, storedPresetId, storedCustomTargetLufs, storedCustomTruePeak, storedTargetTolerance, storedCustomTolerance, storedCustomPolicy],
  );
  const [targetOverride, setTargetOverride] = useState<TargetWorkspaceState | null>(null);
  const [analysisModeOverride, setAnalysisModeOverride] = useState<AnalysisMode | null>(null);
  const [decodePreferenceOverride, setDecodePreferenceOverride] = useState<DecodePreference | null>(null);
  const [recoveryWritesAllowed, setRecoveryWritesAllowed] = useState(true);
  const [settingsPersistenceIssue, setSettingsPersistenceIssue] = useState<string | null>(null);

  // Counts the user's own target changes. A target restored from storage on
  // load is not one, so it is never announced as a change.
  const [targetChangeCount, setTargetChangeCount] = useState(0);

  const targetState = targetOverride ?? storedTargetState;
  const persistedAnalysisMode = analysisModeOverride ?? storedSettings?.analysisMode ?? "targeted";
  const decodePreference = decodePreferenceOverride ?? storedSettings?.decodePreference ?? "auto";

  const persist = useCallback((
    nextTargetState: TargetWorkspaceState,
    nextAnalysisMode: AnalysisMode,
    nextDecodePreference: DecodePreference,
  ) => {
    const committed = writeAnalysisSettingsPreference({
      analysisMode: nextAnalysisMode,
      ...serializeCommittedDraft(nextTargetState.committed),
      decodePreference: nextDecodePreference,
    });
    setRecoveryWritesAllowed(committed);
    setSettingsPersistenceIssue(
      committed
        ? null
        : "TruePeak couldn't save your target and decoder settings in this browser, so new results won't come back after a reload. Export the session to keep them, or try saving again.",
    );
    return committed;
  }, []);

  const commitTarget = useCallback((next: TargetWorkspaceState) => {
    setTargetOverride(next);
    persist(next, persistedAnalysisMode, decodePreference);
    if (isDraftDirty({ draft: next.committed, committed: targetState.committed })) {
      setTargetChangeCount((count) => count + 1);
    }
  }, [decodePreference, persist, persistedAnalysisMode, targetState]);

  const setPersistedAnalysisMode = useCallback((next: AnalysisMode) => {
    setAnalysisModeOverride(next);
    persist(targetState, next, decodePreference);
  }, [decodePreference, persist, targetState]);

  const setDecodePreference = useCallback((next: DecodePreference) => {
    setDecodePreferenceOverride(next);
    persist(targetState, persistedAnalysisMode, next);
  }, [persist, persistedAnalysisMode, targetState]);

  const handleSelectPreset = useCallback((presetId: string) => {
    const next = selectPreset(targetState, presetId);
    if (next.committed !== targetState.committed) {
      commitTarget(next);
    } else {
      setTargetOverride(next);
    }
  }, [commitTarget, targetState]);

  // Draft-only edits never persist, so they derive the next state from the
  // latest one rather than from the render that created the handler.
  const handleToleranceChange = useCallback((value: string) => {
    setTargetOverride((current) => updateDraft(current ?? storedTargetState, { toleranceLufs: value }));
  }, [storedTargetState]);

  const handleCustomTargetLufsChange = useCallback((value: string) => {
    setTargetOverride((current) => updateDraft(current ?? storedTargetState, { customTargetLufs: value }));
  }, [storedTargetState]);

  const handleCustomTruePeakChange = useCallback((value: string) => {
    setTargetOverride((current) => updateDraft(current ?? storedTargetState, { customTruePeak: value }));
  }, [storedTargetState]);

  const handlePolicyChange = useCallback((policy: TargetPreset["policy"]) => {
    setTargetOverride((current) => updateDraft(current ?? storedTargetState, { policy }));
  }, [storedTargetState]);

  const handleApplyDraft = useCallback(() => {
    const next = applyDraft(targetState);
    if (next !== targetState) {
      commitTarget(next);
    }
  }, [commitTarget, targetState]);

  const handleCancelDraft = useCallback(() => {
    setTargetOverride((current) => cancelDraft(current ?? storedTargetState));
  }, [storedTargetState]);

  const handleResetToPublished = useCallback(() => {
    const next = resetToPublished(targetState);
    if (next !== targetState) {
      commitTarget(next);
    }
  }, [commitTarget, targetState]);

  const retrySettingsPersistence = useCallback(() => {
    persist(targetState, persistedAnalysisMode, decodePreference);
  }, [decodePreference, persist, persistedAnalysisMode, targetState]);

  const activeTarget = useMemo(
    () => resolveActiveTarget(targetState.committed),
    [targetState.committed],
  );
  const draftResolution = useMemo(
    () => resolveDraftTarget(targetState.draft),
    [targetState.draft],
  );

  return {
    activeTarget,
    decodePreference,
    draftIsDirty: isDraftDirty(targetState),
    draftIsModified: isDraftModified(targetState.draft),
    draftResolution,
    draftStatus: draftStatusMessage(targetState),
    handleApplyDraft,
    handleCancelDraft,
    handleCustomTargetLufsChange,
    handleCustomTruePeakChange,
    handlePolicyChange,
    handleResetToPublished,
    handleSelectPreset,
    handleToleranceChange,
    persistedAnalysisMode,
    recoveryWritesAllowed,
    retrySettingsPersistence,
    setDecodePreference,
    setPersistedAnalysisMode,
    settingsPersistenceIssue,
    targetChangeCount,
    targetState,
  };
}

/**
 * A new target re-judges every result, usually behind the open preset drawer,
 * so say so. Arrowing through the presets applies each one it passes; waiting
 * until the choice settles announces only the one the user stopped on.
 */
export function useTargetChangeNotice({
  activeTarget,
  resultCount,
  targetChangeCount,
  pushUiNotice,
}: {
  activeTarget: TargetPreset;
  resultCount: number;
  targetChangeCount: number;
  pushUiNotice: (message: string) => void;
}) {
  const [notice, setNotice] = useState<{ text: string } | null>(null);
  const announce = useEffectEvent(() => {
    const text = describeTargetChange(activeTarget, resultCount);
    setNotice({ text });
    pushUiNotice(text);
  });

  useEffect(() => {
    if (!targetChangeCount) {
      return;
    }
    const timer = window.setTimeout(() => announce(), TARGET_SETTLE_MS);
    return () => window.clearTimeout(timer);
  }, [targetChangeCount]);

  return notice;
}
