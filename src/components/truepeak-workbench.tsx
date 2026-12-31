"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type KeyboardEvent,
} from "react";
import {
  ArrowUpDown,
  AudioLines,
  BarChart3,
  FolderOpen,
  Gauge,
  Info,
  Plus,
  RefreshCcw,
  Search,
  Waves,
} from "lucide-react";
import { isTruePeakOverLimit } from "@/audio/compliance";
import { AdvancedQueueRow } from "@/components/advanced-queue-row";
import { HistoryPreferenceCard, RecentSessionsPanel } from "@/components/history-panels";
import { MetricReading } from "@/components/metric-reading";
import { WorkbenchEmptyState as EmptyState } from "@/components/workbench-empty-state";
import { WorkspaceMetricTile as MetricTile } from "@/components/workspace-metric-tile";
import { WorkspaceNotices } from "@/components/workspace-notices";
import { WorkspaceThemeToggle as ThemeToggle } from "@/components/workspace-theme-toggle";
import {
  WorkspaceCommandProvider,
  WorkspaceSessionProvider,
  type WorkspaceCommandContextValue,
  type WorkspaceSessionContextValue,
} from "@/components/workspace-contexts";
import { useAnalysisSettings, useTargetChangeNotice } from "@/hooks/use-analysis-settings";
import { useCompletionAnnouncer } from "@/hooks/use-completion-announcer";
import { useConfirmDialog } from "@/hooks/use-confirm-dialog";
import { useConnectionSavingStatus } from "@/hooks/use-data-saver";
import { useFileIntake } from "@/hooks/use-file-intake";
import { useDeferredView, useQueueView } from "@/hooks/use-queue-view";
import { useTruePeakAnalyzer } from "@/hooks/use-truepeak-analyzer";
import { useNormalizeWorkspaceRoute, useWorkspaceRoute } from "@/hooks/use-workspace-route";
import {
  formatLufs,
  formatPeakDbtp,
} from "@/lib/format";
import { currentJobId } from "@/lib/session-selectors";
import { FORCED_COLORS_PRESSED } from "@/lib/status-tone";
import { THEME_COLOR } from "@/lib/theme-color";
import { AUDIO_FILE_ACCEPT } from "@/lib/audio-intake";
import { cn } from "@/lib/utils";
import type {
  DecodePreference,
} from "@/types/audio";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { DrawerPanel } from "@/components/drawer-panel";
import { HomeStage } from "@/components/home-stage";
import { InspectorPanel } from "@/components/inspector-panel";
import {
  CompareStudio,
  PresetLibraryDrawer,
  SessionInsightsPanel,
  preloadLazyPanels,
} from "@/components/lazy-panels";
import { SimpleResultsTable } from "@/components/simple-results-table";
import { StudioToolbar } from "@/components/studio-toolbar";
import { TruePeakLogo } from "@/components/truepeak-logo";
import {
  type QueueFilter,
  type QueueSort,
  type WorkspaceTab,
} from "@/lib/workspace-route";
import {
  readHistoryPreference,
  readHistoryPreferenceServerSnapshot,
  readParallelPreference,
  readParallelPreferenceServerSnapshot,
  readThemePreference,
  readThemePreferenceHydrationSnapshot,
  subscribeHistoryPreference,
  subscribeParallelPreference,
  subscribeThemePreference,
  type ParallelLanesPreference,
  type WorkspaceTheme,
  writeHistoryPreference,
  writeParallelPreference,
  writeThemePreference,
} from "@/lib/workspace-preferences";
import { WorkspaceSummaryRail } from "@/components/workspace-summary-rail";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";

function applyDocumentTheme(theme: WorkspaceTheme) {
  document.documentElement.dataset.theme = theme;
  const color = theme === "light" ? THEME_COLOR.light : THEME_COLOR.dark;
  document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]').forEach((meta) => {
    meta.content = color;
  });
}

// Changes that do not come from the toggle (the OS theme, the initial load)
// apply here without a transition; the toggle applies its own change first.
function ThemeSynchronizer() {
  const theme = useSyncExternalStore(
    subscribeThemePreference,
    readThemePreference,
    readThemePreferenceHydrationSnapshot,
  );

  useEffect(() => {
    applyDocumentTheme(theme);
  }, [theme]);

  return null;
}

const LARGE_WORKSPACE_QUERY = "(min-width: 64rem)";

function readLargeWorkspace() {
  return typeof window !== "undefined" && window.matchMedia(LARGE_WORKSPACE_QUERY).matches;
}

function subscribeLargeWorkspace(listener: () => void) {
  const media = window.matchMedia(LARGE_WORKSPACE_QUERY);
  media.addEventListener("change", listener);
  return () => media.removeEventListener("change", listener);
}

// The static shell never has a selected job, so the inspector breakpoint
// cannot change its generated markup. Reading the real client breakpoint for
// hydration therefore avoids an otherwise guaranteed corrective commit while
// preserving a deterministic server render.
function readLargeWorkspaceHydrationSnapshot() {
  return typeof window === "undefined" ? false : readLargeWorkspace();
}

const SUPPORTED_FORMATS = [
  "WAV",
  "RF64",
  "AIFF",
  "AIFC",
  "MP3",
  "AAC/M4A",
  "FLAC",
  "OGG/Opus",
];
const numberFormatter = new Intl.NumberFormat("en-GB");
const UI_NOTICE_DURATION_MS = 6000;
const QUEUE_FILTERS: Array<{ id: QueueFilter; label: string }> = [
  { id: "all", label: "All" },
  { id: "attention", label: "Needs attention" },
  { id: "issues", label: "Failed or canceled" },
  { id: "active", label: "Active" },
  { id: "complete", label: "Complete" },
];
const QUEUE_SORTS: Array<{ id: QueueSort; label: string }> = [
  { id: "recent", label: "Newest first" },
  { id: "oldest", label: "Oldest first" },
  { id: "status", label: "By status" },
  { id: "integrated", label: "Integrated LUFS" },
  { id: "truePeak", label: "True peak" },
  { id: "name", label: "File name" },
];
const SESSION_TABS: Array<{ id: WorkspaceTab; label: string; icon: typeof Gauge }> = [
  { id: "queue", label: "Files", icon: Gauge },
  { id: "compare", label: "Compare", icon: BarChart3 },
  { id: "insights", label: "Insights", icon: Info },
];
const DECODE_PREFERENCES: Array<{
  id: DecodePreference;
  label: string;
  description: string;
}> = [
  {
    id: "auto",
    label: "Auto",
    description:
      "Reads WAV and AIFF directly. Compressed files use this browser's decoder, or the compatibility decoder when the browser can't read them reliably.",
  },
  {
    id: "compatibility-first",
    label: "Compatibility first",
    description:
      "Tries the compatibility decoder first for compressed files. It's slower and downloads about 10 MB the first time. Use it when this browser's readings look wrong.",
  },
];

function formatDecodePreferenceLabel(value: DecodePreference) {
  return DECODE_PREFERENCES.find((option) => option.id === value)?.label ?? "Auto";
}

function shouldIgnoreQueueNavigationTarget(target: EventTarget | null) {
  if (!(target instanceof HTMLElement)) {
    return false;
  }

  if (target.closest("[data-queue-nav='true']")) {
    return false;
  }

  return !!target.closest(
    "a, button, input, select, textarea, summary, [contenteditable='true'], [role='button'], [role='menuitem'], [role='tab']",
  );
}

// Both presentations (mobile card, desktop row) are mounted and only
// CSS-hidden, so offsetParent picks the visible one.
function findQueueNavTarget(region: HTMLElement, jobId: string) {
  return Array.from(
    region.querySelectorAll<HTMLElement>('[data-queue-nav="true"]'),
  ).find((element) => element.dataset.jobId === jobId && element.offsetParent !== null);
}

// Focus a heading or region from code without adding it to the Tab order.
function focusWithoutTabStop(target: HTMLElement | null) {
  if (!target) {
    return;
  }
  if (!target.hasAttribute("tabindex")) {
    target.setAttribute("tabindex", "-1");
    target.addEventListener("blur", () => target.removeAttribute("tabindex"), { once: true });
  }
  target.focus({ preventScroll: true });
}

export function TruePeakWorkbench({ telemetryEnabled }: { telemetryEnabled: boolean }) {
  const {
    activeTarget,
    decodePreference,
    draftIsDirty,
    draftIsModified,
    draftResolution,
    draftStatus,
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
  } = useAnalysisSettings();
  const workspaceRoute = useWorkspaceRoute({
    onAnalysisModeChange: setPersistedAnalysisMode,
    persistedAnalysisMode,
  });
  const {
    activeWorkspaceTab,
    analysisMode,
    compareDirection,
    compareFilter,
    compareSort,
    compareView,
    detailTab,
    queueFilter,
    queueSearchDraft,
    queueSort,
    referenceId: routeReferenceId,
    resetQueueView,
    selectedJobId: routeSelectedJobId,
    setAnalysisMode,
    setCompareFilter,
    setCompareSort,
    setCompareView,
    setDetailTab,
    setQueueFilter,
    setQueueSearchDraft,
    setQueueSort,
    setReferenceId,
    setUiMode,
    setWorkspaceDrawer,
    setWorkspaceScreen,
    setWorkspaceTab,
    uiMode,
    updateWorkspaceRoute,
    workspaceDrawer,
    workspaceScreen,
    workspaceTab,
  } = workspaceRoute;
  const historyEnabled = useSyncExternalStore(
    subscribeHistoryPreference,
    readHistoryPreference,
    readHistoryPreferenceServerSnapshot,
  );
  const parallelPreference = useSyncExternalStore<ParallelLanesPreference>(
    subscribeParallelPreference,
    readParallelPreference,
    readParallelPreferenceServerSnapshot,
  );
  const connectionSavingStatus = useConnectionSavingStatus();
  const [compatibilityDecoderOptIn, setCompatibilityDecoderOptIn] = useState(false);
  const connectionSavingActive = connectionSavingStatus !== "normal";
  const compatibilityDecoderAllowed = !connectionSavingActive || compatibilityDecoderOptIn;
  const setParallelPreference = useCallback((next: ParallelLanesPreference) => {
    writeParallelPreference(next);
  }, []);
  // A user toggle cross-fades the whole page (root view transition). The next
  // theme is read inside the update so rapid toggles still alternate.
  const toggleTheme = useCallback(() => {
    const flipTheme = () => {
      const next = readThemePreference() === "dark" ? "light" : "dark";
      applyDocumentTheme(next);
      writeThemePreference(next);
    };
    if (typeof document.startViewTransition === "function") {
      document.startViewTransition(flipTheme);
    } else {
      flipTheme();
    }
  }, []);
  const [uiNotice, setUiNotice] = useState<string | null>(null);
  const uiNoticeTimerRef = useRef({
    timeoutId: null as number | null,
    remainingMs: 0,
    startedAt: 0,
    hovered: false,
    focused: false,
  });
  const isLargeScreen = useSyncExternalStore(
    subscribeLargeWorkspace,
    readLargeWorkspace,
    readLargeWorkspaceHydrationSnapshot,
  );
  const mainRef = useRef<HTMLElement | null>(null);
  const workspaceTabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const advancedInspectorSectionRef = useRef<HTMLElement | null>(null);
  const advancedInspectorHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const pendingInspectorFocusRef = useRef<string | null>(null);
  const pendingTabFocusRef = useRef<WorkspaceTab | null>(null);
  const [inspectorFocusRequest, setInspectorFocusRequest] = useState(0);
  // Roving-focus state for queue arrow navigation (UX-024): the region wrapping
  // the rows, the job whose row should receive focus after the next commit, and
  // a tick that drives the focus effect independently of selection resolution.
  const queueRegionRef = useRef<HTMLDivElement | null>(null);
  const pendingQueueFocusRef = useRef<string | null>(null);
  const pendingQueueFocusRecoveryRef = useRef<string[] | null>(null);
  // The row focus is in. React sends no blur when it removes the focused element,
  // so this still names a row that lost focus by moving to a restored row's place.
  const focusedQueueRowRef = useRef<string | null>(null);
  const [queueFocusTick, setQueueFocusTick] = useState(0);

  useEffect(() => {
    mainRef.current?.setAttribute("data-hydrated", "true");
  }, []);

  // Fetch the on-demand panels while the page is idle, so opening one later does
  // not depend on the network still being there. Not on a connection that is
  // metered or slow.
  useEffect(() => {
    if (connectionSavingActive) {
      return;
    }
    if (typeof window.requestIdleCallback !== "function") {
      const timer = window.setTimeout(preloadLazyPanels, 2000);
      return () => window.clearTimeout(timer);
    }
    const handle = window.requestIdleCallback(preloadLazyPanels);
    return () => window.cancelIdleCallback(handle);
  }, [connectionSavingActive]);

  const setHistoryEnabled = useCallback((next: boolean) => {
    if (!next && workspaceDrawer === "history") {
      updateWorkspaceRoute({ drawer: null });
    }

    writeHistoryPreference(next);
  }, [updateWorkspaceRoute, workspaceDrawer]);

  const toggleHistoryEnabled = useCallback(() => {
    setHistoryEnabled(!readHistoryPreference());
  }, [setHistoryEnabled]);

  // The confirmation timer pauses while the tab is hidden and while the
  // notice is hovered or focused, and resumes with the time it had left.
  const pauseUiNoticeTimer = useCallback(() => {
    const timer = uiNoticeTimerRef.current;
    if (timer.timeoutId == null) {
      return;
    }
    window.clearTimeout(timer.timeoutId);
    timer.timeoutId = null;
    timer.remainingMs = Math.max(1, timer.remainingMs - (Date.now() - timer.startedAt));
  }, []);

  const resumeUiNoticeTimer = useCallback(() => {
    const timer = uiNoticeTimerRef.current;
    if (
      timer.timeoutId != null ||
      timer.remainingMs <= 0 ||
      timer.hovered ||
      timer.focused ||
      document.visibilityState === "hidden"
    ) {
      return;
    }
    timer.startedAt = Date.now();
    timer.timeoutId = window.setTimeout(() => {
      timer.timeoutId = null;
      timer.remainingMs = 0;
      setUiNotice(null);
    }, timer.remainingMs);
  }, []);

  useEffect(() => {
    const timer = uiNoticeTimerRef.current;
    const handleVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        pauseUiNoticeTimer();
      } else {
        resumeUiNoticeTimer();
      }
    };
    document.addEventListener("visibilitychange", handleVisibilityChange);
    return () => {
      document.removeEventListener("visibilitychange", handleVisibilityChange);
      if (timer.timeoutId != null) {
        window.clearTimeout(timer.timeoutId);
      }
    };
  }, [pauseUiNoticeTimer, resumeUiNoticeTimer]);

  const holdUiNotice = useCallback((reason: "hover" | "focus", held: boolean) => {
    const timer = uiNoticeTimerRef.current;
    if (reason === "hover") {
      timer.hovered = held;
    } else {
      timer.focused = held;
    }
    if (held) {
      pauseUiNoticeTimer();
    } else {
      resumeUiNoticeTimer();
    }
  }, [pauseUiNoticeTimer, resumeUiNoticeTimer]);

  const pushUiNotice = useCallback((message: string) => {
    setUiNotice(message);
    const timer = uiNoticeTimerRef.current;
    if (timer.timeoutId != null) {
      window.clearTimeout(timer.timeoutId);
      timer.timeoutId = null;
    }
    timer.remainingMs = UI_NOTICE_DURATION_MS;
    // The region collapses to sr-only between notices without a pointerleave,
    // so a hold left over from an earlier notice must not freeze this one.
    timer.hovered = false;
    timer.focused = false;
    resumeUiNoticeTimer();
  }, [resumeUiNoticeTimer]);
  const dismissUiNotice = useCallback(() => {
    pauseUiNoticeTimer();
    setUiNotice(null);
  }, [pauseUiNoticeTimer]);

  const connectionNoticeShownRef = useRef(false);
  useEffect(() => {
    if (!connectionSavingActive || connectionNoticeShownRef.current) {
      return;
    }
    connectionNoticeShownRef.current = true;
    pushUiNotice(
      `${connectionSavingStatus === "save-data" ? "Data Saver is on" : "This connection looks slow"}, so the compatibility decoder will stay off (about 10 MB). Files that need it will fail until you allow it in Home > Advanced options.`,
    );
  }, [connectionSavingActive, connectionSavingStatus, pushUiNotice]);

  const {
    jobs,
    completedJobs,
    restoreSettled,
    recentSessions,
    errorNotice,
    dismissErrorNotice,
    persistentNotice,
    dismissPersistentNotice,
    persistenceIssue,
    workerCircuitIssue,
    parallelLimit,
    enqueueFiles,
    cancelJob,
    cancelActiveJobs,
    retryJob,
    retryIssues,
    retryAnalysis,
    removeJob,
    clearFinished,
    clearSession,
    clearRecentSessions,
    exportCsv,
    exportJson,
    exportMarkdown,
    exportSession,
    importSession,
  } = useTruePeakAnalyzer(activeTarget, {
    allowCompatibilityDecoder: compatibilityDecoderAllowed,
    analysisMode,
    decodePreference,
    onNotice: pushUiNotice,
    persistHistory: historyEnabled,
    parallelPreference,
    recoveryWritesAllowed,
    restoreReady: true,
  });

  // Follows a restored row to the file that took its place.
  const referenceId = currentJobId(jobs, routeReferenceId);
  const selectedJobId = currentJobId(jobs, routeSelectedJobId);
  const completionAnnouncement = useCompletionAnnouncer(jobs);
  const {
    batchProgress,
    currentModeLabel,
    queueAverage,
    queueCounts,
    queueFilterCounts,
    queueResultAnnouncement,
    queueViewIsFiltered,
    resolvedSelectedJobId,
    selectedJob,
    selectedJobHiddenByFilter,
    sessionStats,
    sessionTabCounts,
    sortedQueueJobs,
    sortedQueueJobsRef,
    targetingEnabled,
    visibleQueueCount,
  } = useQueueView({
    activeTarget,
    activeWorkspaceTab,
    analysisMode,
    completedJobs,
    jobs,
    parallelLimit,
    queueFilter,
    queueSearchDraft,
    queueSort,
    selectedJobId,
  });
  // The advanced list renders every row, so a new filter, sort or search shows
  // in a deferred render to keep those controls responsive. Keyboard navigation
  // and selection keep using the up-to-date list.
  const deferredQueueJobs = useDeferredView(sortedQueueJobs, jobs);
  // Two independent channels (UX-035): a persistent warning region holds
  // worker and storage/recovery failures with clear warning styling until they resolve,
  // while a separate transient polite region carries short-lived action
  // confirmations. Sharing one slot meant a persistent failure permanently
  // masked later feedback (and its announcement).
  const persistentWarning = workerCircuitIssue ?? persistenceIssue ?? settingsPersistenceIssue;
  const persistentAction = workerCircuitIssue
    ? { label: "Retry analysis", onClick: retryAnalysis }
    : persistenceIssue == null && settingsPersistenceIssue != null
      ? { label: "Try saving again", onClick: retrySettingsPersistence }
      : null;
  // The warning sits at the top of the page. Someone further down hears it, and
  // sees this pointer to it.
  useEffect(() => {
    if (persistentWarning && window.scrollY > 0) {
      pushUiNotice("There's a warning at the top of the page.");
    }
  }, [persistentWarning, pushUiNotice]);
  const showHomeSupportSection = jobs.length > 0 || historyEnabled || recentSessions.length > 0;
  const queueEmptyCopy = jobs.length
    ? {
        title: "No files match this view",
        body: "Reset the view to show every file in this session, or add more files.",
        actionLabel: "Reset view",
      }
    : {
        title: "No files yet",
        body: "Add audio files to start a local loudness and true peak review.",
        actionLabel: "Add files",
      };
  // Advanced shows the inspector inline on large screens. Everywhere else a
  // file opens in the drawer (UX-014), so the answer to a click is on screen
  // however long the list is.
  const opensFilesInline = uiMode === "advanced" && isLargeScreen;
  const advancedInlineInspector = activeWorkspaceTab === "queue" && opensFilesInline;
  const showInlineInspector = !!selectedJob && advancedInlineInspector;
  const inspectorDrawerOpen =
    workspaceDrawer === "inspector" &&
    !!selectedJob &&
    activeWorkspaceTab === "queue" &&
    !opensFilesInline;

  // Progress ticks replace the job arrays without changing which ids they
  // hold, so the id Sets are keyed on the id lists. Route normalisation then
  // reruns only when membership (or another input) actually changes.
  const jobIdsKey = useMemo(() => jobs.map((job) => job.id).join("\n"), [jobs]);
  const completedJobIdsKey = useMemo(
    () => completedJobs.map((job) => job.id).join("\n"),
    [completedJobs],
  );
  const jobIds = useMemo(() => new Set(jobIdsKey ? jobIdsKey.split("\n") : []), [jobIdsKey]);
  const completedJobIds = useMemo(
    () => new Set(completedJobIdsKey ? completedJobIdsKey.split("\n") : []),
    [completedJobIdsKey],
  );
  const selectedJobAvailable = selectedJob != null;
  const routeNormalizationOptions = useMemo(() => ({
    completedJobIds,
    historyEnabled,
    jobIds,
    resolvedReferenceId: referenceId,
    resolvedSelectedJobId,
    restoreSettled,
    selectedJobAvailable,
    showInlineInspector,
  }), [
    completedJobIds,
    historyEnabled,
    jobIds,
    referenceId,
    resolvedSelectedJobId,
    restoreSettled,
    selectedJobAvailable,
    showInlineInspector,
  ]);
  useNormalizeWorkspaceRoute(workspaceRoute, routeNormalizationOptions);

  // The control that moved the user from home to the session view unmounts
  // with the home screen, so focus moves to the session heading instead of
  // dropping to <body>. Only these user-driven transitions request it; a
  // reload or restore straight into the session view leaves focus alone.
  // goHome does the same in reverse with the home heading. Both transitions
  // also start the new screen at the top instead of the old scroll offset.
  const sessionHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const pendingSessionHeadingFocusRef = useRef(false);
  const homeHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const pendingHomeHeadingFocusRef = useRef(false);
  useEffect(() => {
    if (workspaceScreen === "session" && pendingSessionHeadingFocusRef.current) {
      pendingSessionHeadingFocusRef.current = false;
      window.scrollTo(0, 0);
      sessionHeadingRef.current?.focus({ preventScroll: true });
    } else if (workspaceScreen === "home" && pendingHomeHeadingFocusRef.current) {
      pendingHomeHeadingFocusRef.current = false;
      window.scrollTo(0, 0);
      homeHeadingRef.current?.focus({ preventScroll: true });
    }
  }, [workspaceScreen]);

  // Rendered as the page's only <title> (app/page.tsx leaves it out of the
  // metadata). Setting document.title instead lost the session title on every
  // direct load: Next's metadata hydrates after this component's effects, and
  // React then rewrites the title element with the static text.
  const pageTitle = workspaceScreen === "home"
    ? "TruePeak: check LUFS and true peak in your browser"
    : `${SESSION_TABS.find((tab) => tab.id === activeWorkspaceTab)?.label ?? "Files"} · Review session · TruePeak`;

  // Dismissing a notice removes the focused button, so focus moves to a
  // stable target instead of falling to <body>.
  const focusStableTarget = useCallback(() => {
    focusWithoutTabStop(sessionHeadingRef.current ?? mainRef.current);
  }, []);
  const handleDismissError = useCallback(() => {
    dismissErrorNotice();
    focusStableTarget();
  }, [dismissErrorNotice, focusStableTarget]);
  const handleDismissPersistentNotice = useCallback(() => {
    dismissPersistentNotice();
    focusStableTarget();
  }, [dismissPersistentNotice, focusStableTarget]);

  const openSessionWorkspace = useCallback(() => {
    pendingSessionHeadingFocusRef.current = workspaceScreen === "home";
    updateWorkspaceRoute({ screen: "session", tab: "queue" }, { history: "push" });
  }, [updateWorkspaceRoute, workspaceScreen]);
  const handleFilesAdded = useCallback(() => {
    pendingSessionHeadingFocusRef.current = workspaceScreen === "home";
    updateWorkspaceRoute(
      { screen: "session", tab: "queue", drawer: null },
      { history: "push" },
    );
  }, [updateWorkspaceRoute, workspaceScreen]);
  const {
    handleFiles,
    handleSessionFile,
    inputRef,
    isDragging,
    openPicker,
    openSessionPicker,
    sessionInputRef,
  } = useFileIntake({
    enqueueFiles,
    importSession,
    onFilesAdded: handleFilesAdded,
  });

  // Rendered above the inspector (inline or drawer) whenever the explicitly
  // selected job still exists but the active queue filter/search hides it
  // from the visible list, so the inspector keeping that job's data on
  // screen (see selectedJob above) is never mistaken for a stale or broken
  // view. "Show in list" clears the filter/search/sort so the row reappears.
  // Reset view and Show in list unmount themselves, so focus moves to the
  // search field. Inside the inspector drawer the field is inert behind the
  // modal, so focus stays in the drawer instead.
  const resetQueueViewAndFocusSearch = useCallback(() => {
    const dialog = document.activeElement instanceof HTMLElement
      ? document.activeElement.closest<HTMLElement>('[role="dialog"]')
      : null;
    resetQueueView();
    const search = document.getElementById("queue-search");
    if (search && !search.closest("[inert]")) {
      search.focus();
    } else {
      dialog?.focus();
    }
  }, [resetQueueView]);

  const selectionHiddenNotice =
    selectedJobHiddenByFilter && selectedJob ? (
      <div
        className="mb-4 flex items-start gap-3 rounded-[22px] border border-[color:var(--accent)]/15 bg-[color:var(--accent-soft)] px-4 py-3 text-sm text-[var(--ink)]"
      >
        <Info className="mt-0.5 h-4 w-4 shrink-0 text-[var(--accent-text)]" aria-hidden="true" />
        <div className="min-w-0 flex-1">
          <span>
            {"Hidden by the current search or filter. Still showing "}
            <strong className="font-semibold">{selectedJob.fileName}</strong>
            {"."}
          </span>
          <div className="mt-2">
            <Button type="button" size="sm" variant="secondary" onClick={resetQueueViewAndFocusSearch}>
              <RefreshCcw className="h-4 w-4" aria-hidden="true" />
              Show in list
            </Button>
          </div>
        </div>
      </div>
    ) : null;

  // aria-disabled, not disabled: the button stays focusable when the last
  // issue clears, so focus does not drop to <body>.
  const retryIssueJobs = () => {
    if (!queueCounts.issues) {
      return;
    }
    retryIssues();
  };

  // Read at call time so a detail-tab switch does not replace chooseJob,
  // which every queue row receives.
  const detailTabRef = useRef(detailTab);
  useEffect(() => {
    detailTabRef.current = detailTab;
  }, [detailTab]);

  // Deliberate open (click / Enter on a row / open-from-Compare). Pushes a
  // history entry (UX-013) and opens the inspector inline or as a drawer per
  // the current layout (UX-014). A deliberate open always reveals a row that
  // the current filter/search hides, so the inspector resolves to the intended
  // file instead of falling back to the first visible row.
  // The inline panel sits below the whole list (and may be on another tab), so
  // opening a file there also scrolls to it and focuses its heading; the drawer
  // takes focus on its own.
  const chooseJob = useCallback((jobId: string) => {
    const isHidden = !sortedQueueJobsRef.current.some((job) => job.id === jobId);
    if (isHidden) {
      setQueueSearchDraft("");
    }

    if (opensFilesInline) {
      pendingInspectorFocusRef.current = jobId;
      setInspectorFocusRequest((current) => current + 1);
    }

    const updates: Record<string, string | null> = {
      screen: "session",
      tab: "queue",
      job: jobId,
      detail: detailTabRef.current || "overview",
      drawer: opensFilesInline ? null : "inspector",
    };

    if (isHidden) {
      updates.filter = null;
      updates.search = null;
    }

    updateWorkspaceRoute(updates, { history: "push" });
  }, [opensFilesInline, setQueueSearchDraft, sortedQueueJobsRef, updateWorkspaceRoute]);

  // Arrow-key roving navigation: move selection AND DOM focus together so focus
  // never diverges from the highlighted row, and Enter always acts on the row
  // the user is on (UX-024). Uses "replace" (refinement, not a structural
  // transition) and never opens the drawer - only a deliberate open does that.
  const highlightJob = useCallback((jobId: string) => {
    pendingQueueFocusRef.current = jobId;
    setQueueFocusTick((current) => current + 1);
    updateWorkspaceRoute({ screen: "session", tab: "queue", job: jobId }, { history: "replace" });
  }, [updateWorkspaceRoute]);

  const handleQueueKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (shouldIgnoreQueueNavigationTarget(event.target)) return;
    if (!sortedQueueJobs.length) return;
    // Anchor movement to the actually-focused row when there is one, so arrows
    // step from where the user is rather than a stale selection. Enter/Space is
    // intentionally left to the focused row's own button (it doubles as
    // Inspect), which avoids a double activation.
    const focusedId =
      event.target instanceof HTMLElement
        ? event.target.closest<HTMLElement>('[data-queue-nav="true"]')?.dataset.jobId
        : undefined;
    const anchorId = focusedId ?? selectedJob?.id;
    const currentIndex = sortedQueueJobs.findIndex((job) => job.id === anchorId);
    if (event.key === "ArrowDown") {
      event.preventDefault();
      const next = sortedQueueJobs[currentIndex < 0 ? 0 : Math.min(currentIndex + 1, sortedQueueJobs.length - 1)];
      if (next) highlightJob(next.id);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      const previous = sortedQueueJobs[currentIndex < 0 ? sortedQueueJobs.length - 1 : Math.max(currentIndex - 1, 0)];
      if (previous) highlightJob(previous.id);
    } else if (event.key === "Home") {
      event.preventDefault();
      highlightJob(sortedQueueJobs[0].id);
    } else if (event.key === "End") {
      event.preventDefault();
      highlightJob(sortedQueueJobs[sortedQueueJobs.length - 1].id);
    }
  };

  const handleWorkspaceTabKeyDown = (
    event: KeyboardEvent<HTMLButtonElement>,
    index: number,
  ) => {
    const lastIndex = SESSION_TABS.length - 1;
    let nextIndex: number | null = null;

    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      nextIndex = index >= lastIndex ? 0 : index + 1;
    }

    if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      nextIndex = index <= 0 ? lastIndex : index - 1;
    }

    if (event.key === "Home") {
      nextIndex = 0;
    }

    if (event.key === "End") {
      nextIndex = lastIndex;
    }

    if (nextIndex == null) {
      return;
    }

    event.preventDefault();
    workspaceTabRefs.current[nextIndex]?.focus();
    setWorkspaceTab(SESSION_TABS[nextIndex].id, { history: "replace" });
  };

  useEffect(() => {
    // Wait for the file that was asked for, and for the list above the panel to
    // reach its final length: opening a filtered-out file brings rows back. The
    // list still leaves the file out until the deferred search has caught up.
    if (
      !advancedInlineInspector ||
      !selectedJob ||
      selectedJobHiddenByFilter ||
      pendingInspectorFocusRef.current !== selectedJob.id ||
      deferredQueueJobs !== sortedQueueJobs
    ) {
      return;
    }

    const frame = window.requestAnimationFrame(() => {
      pendingInspectorFocusRef.current = null;
      advancedInspectorSectionRef.current?.scrollIntoView({ block: "start" });
      advancedInspectorHeadingRef.current?.focus({ preventScroll: true });
    });

    return () => window.cancelAnimationFrame(frame);
  }, [advancedInlineInspector, deferredQueueJobs, inspectorFocusRequest, selectedJob, selectedJobHiddenByFilter, sortedQueueJobs]);

  // Go to files and Open compare unmount with the view they are in, so focus
  // moves to the tab they opened.
  useEffect(() => {
    if (pendingTabFocusRef.current !== activeWorkspaceTab) {
      return;
    }
    pendingTabFocusRef.current = null;
    workspaceTabRefs.current[SESSION_TABS.findIndex((tab) => tab.id === activeWorkspaceTab)]?.focus();
  }, [activeWorkspaceTab]);

  // Closing the file drawer gives focus back to the control that opened it. A
  // file opened from Compare or Insights has none left, so its row takes over.
  // This runs after the drawer's own cleanup, which restores focus.
  const inspectorDrawerWasOpenRef = useRef(false);
  useEffect(() => {
    const wasOpen = inspectorDrawerWasOpenRef.current;
    inspectorDrawerWasOpenRef.current = inspectorDrawerOpen;
    const region = queueRegionRef.current;
    if (!wasOpen || inspectorDrawerOpen || !region || !selectedJob) {
      return;
    }
    // With nothing to go back to, focus is on <body> or still in the closing
    // drawer, which is inert while it slides out.
    const active = document.activeElement;
    if (!active || active.contains(region) || active.closest("[inert]")) {
      findQueueNavTarget(region, selectedJob.id)?.focus();
    }
  }, [inspectorDrawerOpen, selectedJob]);

  // Move DOM focus onto the highlighted row's primary control after arrow-key
  // navigation so focus follows selection and the newly focused, labeled
  // control ("Inspect <file>") is announced (UX-024). Runs after the commit so
  // the row exists; picks the visible presentation (mobile card vs desktop row)
  // via offsetParent, since both are mounted and only CSS-hidden.
  //
  // The same effect recovers focus after Remove or Cancel takes the focused
  // control (or its whole row) away: the row itself if it is still listed,
  // else the next row, else the previous one, else the queue region. It acts
  // only once the deferred advanced list has caught up with the real one, and
  // only when focus was actually lost. A file that moves into the place of a
  // restored row is recovered the same way.
  useEffect(() => {
    const region = queueRegionRef.current;
    if (!region) {
      return;
    }
    const listSettled = deferredQueueJobs === sortedQueueJobs;

    const focusedRow = focusedQueueRowRef.current;
    const recovery = pendingQueueFocusRecoveryRef.current ?? (
      focusedRow && sortedQueueJobs.some((job) => job.id === focusedRow && job.replacedJobId)
        ? [focusedRow]
        : null
    );
    if (recovery && listSettled) {
      pendingQueueFocusRecoveryRef.current = null;
      const active = document.activeElement;
      if (!active || active === document.body || !active.isConnected) {
        const target = recovery
          .map((jobId) => findQueueNavTarget(region, jobId))
          .find((element) => element != null) ?? region;
        target.focus();
      }
    }

    const jobId = pendingQueueFocusRef.current;
    if (!jobId) {
      return;
    }
    const target = findQueueNavTarget(region, jobId);
    if (target) {
      pendingQueueFocusRef.current = null;
      target.focus();
    } else if (listSettled) {
      pendingQueueFocusRef.current = null;
    }
  }, [deferredQueueJobs, queueFocusTick, sortedQueueJobs]);

  const queueFocusCandidates = useCallback((jobId: string, includeSelf: boolean) => {
    const list = sortedQueueJobsRef.current;
    const index = list.findIndex((job) => job.id === jobId);
    const neighbours = index < 0 ? [] : [list[index + 1]?.id, list[index - 1]?.id];
    return [includeSelf ? jobId : undefined, ...neighbours].filter(
      (id): id is string => id != null,
    );
  }, [sortedQueueJobsRef]);

  const removeJobAndRecoverFocus = useCallback((jobId: string) => {
    pendingQueueFocusRecoveryRef.current = queueFocusCandidates(jobId, false);
    removeJob(jobId);
    setQueueFocusTick((current) => current + 1);
  }, [queueFocusCandidates, removeJob]);

  const cancelJobAndRecoverFocus = useCallback((jobId: string) => {
    pendingQueueFocusRecoveryRef.current = queueFocusCandidates(jobId, true);
    cancelJob(jobId);
    setQueueFocusTick((current) => current + 1);
  }, [cancelJob, queueFocusCandidates]);

  // Clearing saved history disables or removes the button that asked for it,
  // sometimes with its whole section. Focus moves to the heading of the nearest
  // surrounding part that is still there.
  const historyFocusAncestorsRef = useRef<Element[] | null>(null);
  const clearHistoryAndKeepFocus = useCallback(() => {
    const ancestors: Element[] = [];
    for (let node = document.activeElement?.parentElement; node; node = node.parentElement) {
      ancestors.push(node);
    }
    const cleared = clearRecentSessions();
    historyFocusAncestorsRef.current = cleared ? ancestors : null;
    return cleared;
  }, [clearRecentSessions]);
  useEffect(() => {
    const ancestors = historyFocusAncestorsRef.current;
    if (!ancestors || recentSessions.length) {
      return;
    }
    historyFocusAncestorsRef.current = null;
    const active = document.activeElement;
    if (active && active !== document.body && !active.matches(":disabled")) {
      return;
    }
    const heading = ancestors
      .filter((element) => element.isConnected)
      .map((element) => element.querySelector<HTMLElement>("h1, h2"))
      .find((element) => element != null);
    focusWithoutTabStop(heading ?? mainRef.current);
  }, [recentSessions]);

  const {
    closeConfirmDialog,
    confirmDialogCopy,
    confirmDialogState,
    requestClearFinished,
    requestClearHistory,
    requestClearSession,
    requestClosePresetDrawer,
    requestRemoveJob,
    runConfirmedAction,
  } = useConfirmDialog({
    activeTarget,
    clearFinished,
    clearRecentSessions: clearHistoryAndKeepFocus,
    clearSession,
    handleCancelDraft,
    historyEnabled,
    jobs,
    pushUiNotice,
    removeJob: removeJobAndRecoverFocus,
    setWorkspaceDrawer,
    targetState,
    workspaceDrawer,
  });

  const goHome = useCallback(() => {
    pendingHomeHeadingFocusRef.current = workspaceScreen === "session";
    setWorkspaceScreen("home");
  }, [setWorkspaceScreen, workspaceScreen]);
  const openTabAndFocus = useCallback((tab: WorkspaceTab) => {
    pendingTabFocusRef.current = tab;
    setWorkspaceTab(tab);
  }, [setWorkspaceTab]);
  const openCompare = useCallback(() => openTabAndFocus("compare"), [openTabAndFocus]);
  const openHistory = useCallback(() => setWorkspaceDrawer("history"), [setWorkspaceDrawer]);
  const openPresetLibrary = useCallback(() => setWorkspaceDrawer("presets"), [setWorkspaceDrawer]);
  const openQueue = useCallback(() => openTabAndFocus("queue"), [openTabAndFocus]);
  const targetNotice = useTargetChangeNotice({
    activeTarget,
    resultCount: completedJobs.length,
    targetChangeCount,
    pushUiNotice,
  });
  const closePresetDrawer = useCallback(() => {
    // Escape, backdrop click, and the Close button all route through
    // here (browser Back does not - see WP-17 notes). A dirty draft
    // asks first instead of silently discarding it (UX-09).
    if (draftIsDirty) {
      requestClosePresetDrawer();
      return;
    }
    setWorkspaceDrawer("none");
  }, [draftIsDirty, requestClosePresetDrawer, setWorkspaceDrawer]);
  const commandContextValue = useMemo<WorkspaceCommandContextValue>(() => ({
    cancelActiveJobs,
    cancelJob,
    clearSession,
    currentModeLabel,
    currentTarget: targetingEnabled ? activeTarget : null,
    compatibilityDecoderAllowed,
    connectionSavingStatus,
    decodeLabel: formatDecodePreferenceLabel(decodePreference),
    decodePreference,
    exportCsv,
    exportJson,
    exportMarkdown,
    exportSession,
    goHome,
    historyEnabled,
    isDragging,
    openCompare,
    openHistory,
    openPicker,
    openPresetLibrary,
    openSessionPicker,
    parallelPreference,
    requestClearFinished,
    requestClearSession,
    retryJob,
    route: { analysisMode, detailTab, uiMode },
    setAnalysisMode,
    setCompatibilityDecoderAllowed: setCompatibilityDecoderOptIn,
    setDecodePreference,
    setDetailTab,
    setParallelPreference,
    setUiMode,
    toggleHistory: toggleHistoryEnabled,
    toggleTheme,
  }), [
    activeTarget,
    analysisMode,
    cancelActiveJobs,
    cancelJob,
    clearSession,
    currentModeLabel,
    compatibilityDecoderAllowed,
    connectionSavingStatus,
    decodePreference,
    detailTab,
    exportCsv,
    exportJson,
    exportMarkdown,
    exportSession,
    goHome,
    historyEnabled,
    isDragging,
    openCompare,
    openHistory,
    openPicker,
    openPresetLibrary,
    openSessionPicker,
    parallelPreference,
    requestClearFinished,
    requestClearSession,
    retryJob,
    setAnalysisMode,
    setDecodePreference,
    setDetailTab,
    setParallelPreference,
    setUiMode,
    targetingEnabled,
    toggleHistoryEnabled,
    toggleTheme,
    uiMode,
  ]);
  const sessionContextValue = useMemo<WorkspaceSessionContextValue>(() => ({
    batchProgress,
    completedJobs,
    jobs,
    parallelLimit,
    queueCounts,
    selectedJob,
    sessionStats,
  }), [
    batchProgress,
    completedJobs,
    jobs,
    parallelLimit,
    queueCounts,
    selectedJob,
    sessionStats,
  ]);
  const inspectorPanel = selectedJob ? (
    <InspectorPanel
      headingId={advancedInlineInspector ? "selected-file-details-heading" : undefined}
      headingRef={advancedInlineInspector ? advancedInspectorHeadingRef : undefined}
      headingTabIndex={advancedInlineInspector ? -1 : undefined}
    />
  ) : null;
  const inspectorSlot = selectedJob ? (
    <>
      {selectionHiddenNotice}
      {inspectorPanel}
    </>
  ) : null;

  const hottestPeak = sessionStats.hottestPeakJob?.result;
  const sessionOverviewCards = (
    <div className="grid gap-3 sm:grid-cols-2">
      <MetricTile label="Files" value={numberFormatter.format(jobs.length)} hint={jobs.length ? "In the current session" : "No files yet"} accent={jobs.length > 0} />
      <MetricTile label="Completed" value={numberFormatter.format(completedJobs.length)} hint="Results ready to inspect or export" />
      <MetricTile label="Average LUFS" value={formatLufs(queueAverage)} hint={completedJobs.length ? "Average across valid integrated readings" : "Waiting for finished analyses"} />
      <MetricTile label="Hottest true peak" value={<MetricReading value={formatPeakDbtp(hottestPeak?.metrics.truePeakDbtp)} overCeiling={analysisMode === "targeted" && hottestPeak != null && isTruePeakOverLimit(hottestPeak.metrics.truePeakDbtp, hottestPeak.target)} />} hint={completedJobs.length ? "Highest measured peak so far" : "Waiting for finished analyses"} />
    </div>
  );

  return (
    <WorkspaceCommandProvider value={commandContextValue}>
      <WorkspaceSessionProvider value={sessionContextValue}>
      <>
      <title>{pageTitle}</title>
      <ThemeSynchronizer />
      <a href="#truepeak-content" className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-[60] focus:rounded-full focus:bg-[var(--surface-1)] focus:px-4 focus:py-2 focus:text-sm focus:font-semibold focus:text-[var(--ink)] focus:shadow-[var(--shadow-elevated)]">
        Skip to main content
      </a>
      <main
        ref={mainRef}
        id="truepeak-main"
        data-hydrated="false"
        className="tp-min-h-viewport mx-auto flex w-full max-w-[1760px] flex-col gap-6 px-4 py-6 sm:px-6 xl:px-8 2xl:px-10"
      >
      {/* Hidden polite region announcing batch completions and failures. Kept a
          direct-child live region on purpose: the modal inert-walk in
          use-modal-focus.ts exempts sibling live regions element-by-element, so
          wrapping this in a non-live container would silence it behind an open
          drawer or dialog. */}
      <div role="status" aria-live="polite" className="sr-only">
        {completionAnnouncement}
      </div>
      <input
        ref={inputRef}
        type="file"
        hidden
        multiple
        accept={AUDIO_FILE_ACCEPT}
        onChange={(event) => handleFiles(event.target.files)}
      />
      <input
        ref={sessionInputRef}
        type="file"
        hidden
        accept=".json,.truepeak.json,application/json"
        onChange={(event) => handleSessionFile(event.target.files)}
      />

      {workspaceScreen === "home" ? (
          <header className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between">
            <div className="min-w-0">
              <div className="inline-flex items-center gap-2 rounded-full border border-[color:var(--accent)]/18 bg-[color:var(--accent-soft)] px-3 py-1 text-xs font-semibold uppercase tracking-[0.18em] text-[var(--accent-text)]">
                <Waves className="h-3.5 w-3.5" />
                In-browser loudness analysis
              </div>
              <h1 ref={homeHeadingRef} tabIndex={-1} className="mt-4 focus:outline-hidden focus-visible:ring-2 focus-visible:ring-[var(--accent)]"><TruePeakLogo size="lg" subtitle="Loudness and true peak review" titleClassName="leading-none" /></h1>
              <p className="mt-3 max-w-[60rem] text-sm leading-6 text-[var(--muted)] sm:text-base">
                For people who deliver music, podcasts, and broadcast audio. TruePeak compares each file with your loudness target and tells you how much to turn it up or down.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2 lg:shrink-0">
              <ThemeToggle onToggle={toggleTheme} />
              <Button type="button" size="sm" variant="secondary" onClick={openSessionPicker}>
                <FolderOpen className="h-4 w-4" />
                Open session file
              </Button>
              {jobs.length ? (
                <Button type="button" size="sm" variant="secondary" onClick={openSessionWorkspace}>
                  <BarChart3 className="h-4 w-4" />
                  Resume session ({jobs.length})
                </Button>
              ) : null}
            </div>
          </header>
      ) : (
        <>
          {isDragging ? (
            <div
              aria-hidden="true"
              className="tp-fade-in pointer-events-none fixed inset-0 z-[80] flex items-center justify-center bg-[color:var(--surface-0)]/72 p-6 backdrop-blur-[2px]"
            >
              <div className="rounded-[26px] border-2 border-dashed border-[var(--accent)] bg-[var(--surface-1)] px-8 py-6 text-center shadow-[var(--shadow-elevated)]">
                <div className="text-lg font-semibold text-[var(--ink)]">Drop audio files to add them</div>
                <div className="mt-1 text-sm text-[var(--muted)]">They join the current session. Folders are scanned for audio.</div>
              </div>
            </div>
          ) : null}
          <StudioToolbar />
          {/* After the toolbar so it doubles as the skip link target. */}
          <h1 id="truepeak-content" ref={sessionHeadingRef} tabIndex={-1} className="sr-only">Review session</h1>
        </>
      )}

      {/* Notice regions stay mounted even when empty, and this element keeps
          the same position in both screens so it also survives the switch
          from home to the session: live regions inserted together with their
          content are skipped by several screen readers, so only the message
          inside may come and go. */}
      <WorkspaceNotices
        persistentWarning={persistentWarning}
        transientNotice={uiNotice}
        persistentAction={persistentAction}
        errorNotice={errorNotice}
        onDismissError={handleDismissError}
        persistentNotice={persistentNotice}
        onDismissPersistentNotice={handleDismissPersistentNotice}
        onTransientNoticeHold={holdUiNotice}
        onDismissTransientNotice={dismissUiNotice}
      />

      {workspaceScreen === "home" ? (
        <>
          <HomeStage
            supportedFormats={SUPPORTED_FORMATS}
            decodeOptions={DECODE_PREFERENCES}
            parallelLimit={parallelLimit}
            telemetryEnabled={telemetryEnabled}
          />

          {showHomeSupportSection ? (
          <section className={cn("grid gap-6 xl:grid-cols-[minmax(0,1.18fr)_minmax(360px,0.82fr)]", historyEnabled && "xl:items-start")}>
            <Card className="p-5 sm:p-6">
              <div className="flex flex-col">
                <div className="flex flex-col gap-4 xl:flex-row xl:items-center xl:justify-between">
                  <h2 className="text-balance text-2xl font-semibold text-[var(--ink)]">Current session</h2>
                  {jobs.length ? (
                    <Button type="button" size="sm" variant="secondary" onClick={openSessionWorkspace} className="sm:self-start xl:shrink-0">
                      <BarChart3 className="h-4 w-4" />
                      Resume session
                    </Button>
                  ) : null}
                </div>
                <div className="mt-5">{sessionOverviewCards}</div>
              </div>
            </Card>

            <div className="grid gap-6">
              <HistoryPreferenceCard
                className="min-h-[260px]"
                historyEnabled={historyEnabled}
                recentCount={recentSessions.length}
                onToggle={toggleHistoryEnabled}
                onClear={requestClearHistory}
              />
              {historyEnabled ? (
                <RecentSessionsPanel className="min-h-[260px]" recentSessions={recentSessions} compact onClear={requestClearHistory} />
              ) : null}
            </div>
          </section>
          ) : null}
        </>
      ) : (
        <>
          <WorkspaceSummaryRail />

          {uiMode === "advanced" ? (
            <div className="@container rounded-[20px] border border-[var(--line)]/70 bg-[var(--surface-1)]/72 p-1.5">
              {/* Full-width three-item segmented row: equal thirds fit on one
                  line at every width instead of wrapping Files/Compare onto one
                  row and Insights onto another (UX-036). The icon drops below
                  sm and the label truncates so the segments never overflow on a
                  narrow phone. */}
              <div className="grid grid-cols-3 gap-1.5" role="tablist" aria-label="Session views">
                {SESSION_TABS.map((tab, index) => {
                  const Icon = tab.icon;
                  const selected = workspaceTab === tab.id;
                  return (
                    <button
                      key={tab.id}
                      ref={(element) => {
                        workspaceTabRefs.current[index] = element;
                      }}
                      type="button"
                      role="tab"
                      id={`workspace-tab-${tab.id}`}
                      aria-selected={selected}
                      aria-controls={selected ? `workspace-panel-${tab.id}` : undefined}
                      tabIndex={selected ? 0 : -1}
                      onClick={() => setWorkspaceTab(tab.id)}
                      onKeyDown={(event) => handleWorkspaceTabKeyDown(event, index)}
                      className={cn(
                        "inline-flex min-w-0 flex-col items-center justify-center gap-1.5 rounded-[16px] border px-2 py-2.5 @[26rem]:flex-row text-sm font-semibold transition-[background-color,border-color,color,scale] duration-150 ease-out motion-safe:active:scale-[0.97] aria-selected:transition-[scale] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-[var(--accent)]",
                        selected
                          ? "border-[color:var(--accent)] bg-[color:var(--accent-soft)] text-[var(--ink)] forced-colors:border-[Highlight] forced-colors:bg-[Highlight] forced-colors:text-[HighlightText] forced-colors:forced-color-adjust-none"
                          : "border-[var(--line)] bg-[var(--surface-0)] text-[var(--muted)] hover:border-[color:var(--accent)]/35 hover:text-[var(--ink)]",
                      )}
                    >
                      <Icon className="hidden h-4 w-4 shrink-0 sm:inline" aria-hidden="true" />
                      <span className="truncate">{tab.label}</span>
                      <span className="shrink-0 rounded-full border border-[var(--line)] bg-[var(--surface-1)] px-1.5 py-0.5 text-[0.6875rem] tabular-nums text-[var(--muted)]">
                        {sessionTabCounts[tab.id]}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          ) : null}

          {activeWorkspaceTab === "queue" ? (
            <section id="workspace-panel-queue" role={uiMode === "advanced" ? "tabpanel" : undefined} aria-labelledby={uiMode === "advanced" ? "workspace-tab-queue" : undefined} className="space-y-6">
              <div className={cn("min-w-0", uiMode === "advanced" ? "space-y-4" : "space-y-6")}>
                <Card data-queue-list className={cn(uiMode === "advanced" ? "p-4 sm:p-5" : "p-5 sm:p-6")}>
                  <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-3">
                    <h2 className={cn("font-semibold text-[var(--ink)]", uiMode === "advanced" ? "text-xl" : "text-2xl")}>
                      Files
                    </h2>
                    <div className="flex flex-wrap items-center gap-2">
                      <Button type="button" size="sm" variant="secondary" onClick={retryIssueJobs} aria-disabled={!queueCounts.issues}>
                        <RefreshCcw className="h-4 w-4" />
                        Retry failed or canceled
                      </Button>
                      {/* Phones have it in the toolbar, which is always on screen. */}
                      <Button type="button" size="sm" variant="secondary" onClick={openPicker} className="max-sm:hidden">
                        <Plus className="h-4 w-4" />
                        Add files
                      </Button>
                    </div>
                  </div>

                  <div className="mt-4 grid grid-cols-[minmax(0,1fr)] gap-4 xl:grid-cols-[minmax(0,1fr)_auto] xl:items-end">
                    <div className="relative w-full">
                      <label htmlFor="queue-search" className="sr-only">
                        Search files
                      </label>
                      <Search className="pointer-events-none absolute left-4 top-1/2 h-4 w-4 -translate-y-1/2 text-[var(--muted)]" />
                      <input
                        id="queue-search"
                        name="queue-search"
                        type="search"
                        value={queueSearchDraft}
                        onChange={(event) => setQueueSearchDraft(event.target.value)}
                        aria-keyshortcuts="/"
                        autoComplete="off"
                        spellCheck={false}
                        placeholder="Search by name, verdict, preset, or format"
                        className={cn("w-full rounded-full border border-[var(--control-line)] bg-[var(--surface-1)] pl-11 pr-4 text-sm text-[var(--ink)] focus-visible:outline-hidden transition-[border-color,background-color] duration-200 ease-out focus:border-[var(--accent)] focus-visible:ring-2 focus-visible:ring-[var(--accent)]", uiMode === "advanced" ? "h-10" : "h-11")}
                      />
                    </div>
                    <div className="flex flex-col gap-3 xl:items-end">
                      <div role="group" aria-label="Filter files" className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
                        {QUEUE_FILTERS.map((filter) => (
                          <Button
                            key={filter.id}
                            type="button"
                            size="sm"
                            variant={queueFilter === filter.id ? "primary" : "secondary"}
                            aria-pressed={queueFilter === filter.id}
                            onClick={() => setQueueFilter(filter.id)}
                            className={cn(FORCED_COLORS_PRESSED, "tabular-nums")}
                          >
                            {filter.label} ({queueFilterCounts[filter.id]})
                          </Button>
                        ))}
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        {/* Vertical and trailing padding sit on the select, not the
                            label, so the chip has no dead zone around it. */}
                        <label htmlFor="queue-sort" className="inline-flex items-center gap-2 rounded-full border border-[var(--control-line)] bg-[var(--surface-1)] pl-4 text-sm text-[var(--muted)]">
                          <ArrowUpDown className="h-4 w-4" />
                          <span>Sort:</span>
                          <select id="queue-sort" name="queue-sort" value={queueSort} onChange={(event) => setQueueSort(event.target.value as QueueSort)} className={cn("rounded-[8px] bg-transparent pl-1 font-semibold text-[var(--ink)] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-[var(--accent)]", uiMode === "advanced" ? "py-1.5" : "py-2")}>
                            {QUEUE_SORTS.map((option) => (
                              <option key={option.id} value={option.id}>{option.label}</option>
                            ))}
                          </select>
                        </label>
                        {queueViewIsFiltered ? (
                          <Button type="button" size="sm" variant="ghost" onClick={resetQueueViewAndFocusSearch} aria-label="Reset view" title="Clears search, filters, and sort">
                            <RefreshCcw className="h-4 w-4" aria-hidden="true" />
                            Reset view
                          </Button>
                        ) : null}
                      </div>
                    </div>
                  </div>

                  <div role="status" aria-live="polite" className="sr-only">
                    {queueResultAnnouncement}
                  </div>
                  <div className="mt-4 flex flex-wrap gap-x-4 text-xs leading-5 text-[var(--muted)]">
                    {queueViewIsFiltered ? (
                      <span className="tabular-nums text-[var(--ink)]">{visibleQueueCount} of {jobs.length} shown</span>
                    ) : null}
                    <span className="pointer-coarse:hidden">Keyboard: arrows move, Enter opens, / searches.</span>
                  </div>

                  <div
                    ref={queueRegionRef}
                    role="region"
                    aria-label="Files"
                    tabIndex={-1}
                    aria-keyshortcuts="ArrowUp ArrowDown Home End Enter"
                    className="mt-2 space-y-4"
                    onKeyDown={handleQueueKeyDown}
                    onFocus={(event) => {
                      focusedQueueRowRef.current = event.target.closest("article, tr")
                        ?.querySelector<HTMLElement>('[data-queue-nav="true"]')?.dataset.jobId ?? null;
                    }}
                    onBlur={() => {
                      focusedQueueRowRef.current = null;
                    }}
                  >
                    {sortedQueueJobs.length ? (
                      uiMode === "simple" ? (
                        <SimpleResultsTable
                          analysisMode={analysisMode}
                          jobs={sortedQueueJobs}
                          selectedJobId={selectedJob?.id ?? null}
                          onCancelJob={cancelJobAndRecoverFocus}
                          onOpenJob={chooseJob}
                          onRemoveJob={requestRemoveJob}
                          onRetryJob={retryJob}
                        />
                      ) : (
                        <div className="grid gap-2">
                          {deferredQueueJobs.map((job) => (
                            <AdvancedQueueRow
                              key={job.replacedJobId ?? job.id}
                              job={job}
                              selected={job.id === selectedJob?.id}
                              analysisMode={analysisMode}
                              onCancelJob={cancelJobAndRecoverFocus}
                              onOpenJob={chooseJob}
                              onRemoveJob={requestRemoveJob}
                              onRetryJob={retryJob}
                            />
                          ))}
                        </div>
                      )
                    ) : (
                      <EmptyState
                        title={queueEmptyCopy.title}
                        body={queueEmptyCopy.body}
                        icon={AudioLines}
                        actionLabel={queueEmptyCopy.actionLabel}
                        onAction={jobs.length ? resetQueueViewAndFocusSearch : openPicker}
                      />
                    )}
                  </div>
                </Card>

                {showInlineInspector ? (
                  <section
                    ref={advancedInspectorSectionRef}
                    id="selected-file-details"
                    aria-labelledby="selected-file-details-heading"
                    // No scroll-mt here: html carries scroll-padding-top sized
                    // from the toolbar's measured height, and scroll-padding on
                    // the scroll root and scroll-margin on the target both apply,
                    // which would push this section down by roughly twice the
                    // bar's height on every Inspect click.
                    className="min-w-0 focus:outline-none"
                  >
                  {inspectorSlot}
                  </section>
                ) : null}
              </div>
            </section>
          ) : null}

          {activeWorkspaceTab === "compare" ? (
            <section
              id="workspace-panel-compare"
              role="tabpanel"
              aria-labelledby="workspace-tab-compare"
              className="min-w-0"
            >
              <CompareStudio
                sessionStats={sessionStats}
                currentTarget={analysisMode === "targeted" ? activeTarget : null}
                analysisMode={analysisMode}
                selectedJobId={selectedJob?.id ?? null}
                referenceId={referenceId}
                compareView={compareView}
                compareSort={compareSort}
                compareDirection={compareDirection}
                compareFilter={compareFilter}
                onReferenceIdChange={setReferenceId}
                onCompareViewChange={setCompareView}
                onCompareSortChange={setCompareSort}
                onCompareFilterChange={setCompareFilter}
                onOpenQueue={openQueue}
                onOpenJob={chooseJob}
              />
            </section>
          ) : null}

          {activeWorkspaceTab === "insights" ? (
            <section
              id="workspace-panel-insights"
              role="tabpanel"
              aria-labelledby="workspace-tab-insights"
              className="min-w-0"
            >
              <SessionInsightsPanel
                sessionStats={sessionStats}
                currentTarget={analysisMode === "targeted" ? activeTarget : null}
                analysisMode={analysisMode}
                historyEnabled={historyEnabled}
                recentSessionCount={recentSessions.length}
                onOpenCompare={openCompare}
                onOpenQueue={openQueue}
                onOpenJob={chooseJob}
              />
            </section>
          ) : null}
        </>
      )}

      {confirmDialogCopy ? (
        <ConfirmDialog
          open={!!confirmDialogState}
          title={confirmDialogCopy.title}
          description={confirmDialogCopy.description}
          confirmLabel={confirmDialogCopy.confirmLabel}
          onClose={closeConfirmDialog}
          onConfirm={runConfirmedAction}
        />
      ) : null}

      <PresetLibraryDrawer
        open={workspaceDrawer === "presets" && targetingEnabled}
        onClose={closePresetDrawer}
        activeTarget={activeTarget}
        fieldErrors={draftResolution.errors}
        draftStatusMessage={draftStatus}
        draftIsValid={draftResolution.isValid}
        draftIsDirty={draftIsDirty}
        draftIsModified={draftIsModified}
        selectedPresetId={targetState.draft.presetId}
        toleranceLufs={targetState.draft.toleranceLufs}
        customTargetLufs={targetState.draft.customTargetLufs}
        customTruePeak={targetState.draft.customTruePeak}
        policy={targetState.draft.policy}
        targetNotice={targetNotice}
        onSelectPreset={handleSelectPreset}
        onToleranceChange={handleToleranceChange}
        onCustomTargetLufsChange={handleCustomTargetLufsChange}
        onCustomTruePeakChange={handleCustomTruePeakChange}
        onPolicyChange={handlePolicyChange}
        onApply={handleApplyDraft}
        onCancel={handleCancelDraft}
        onResetToPublished={handleResetToPublished}
      />

      <DrawerPanel
        open={workspaceDrawer === "history" && historyEnabled}
        onClose={() => setWorkspaceDrawer("none")}
        title="Saved history"
        mobileMode="full"
        desktopClassName="lg:w-[min(760px,96vw)]"
      >
        <RecentSessionsPanel className="h-auto" recentSessions={recentSessions} onClear={requestClearHistory} />
      </DrawerPanel>

      <DrawerPanel
        open={inspectorDrawerOpen}
        onClose={() => setWorkspaceDrawer("none")}
        title="File details"
        mobileMode="sheet"
        desktopClassName="lg:w-[min(760px,96vw)]"
      >
        {inspectorSlot}
      </DrawerPanel>
      </main>
      </>
      </WorkspaceSessionProvider>
    </WorkspaceCommandProvider>
  );
}
