"use client";

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { usePathname } from "next/navigation";
import {
  normalizeWorkspaceRoute,
  parseWorkspaceRoute,
  readWorkspaceEntry,
  writeWorkspaceEntry,
  type CompareFilter,
  type CompareSort,
  type CompareView,
  type DetailTab,
  type NormalizeWorkspaceRouteOptions,
  type QueueFilter,
  type QueueSort,
  type WorkspaceDrawer,
  type WorkspaceRouteUpdates,
  type WorkspaceScreen,
  type WorkspaceTab,
} from "@/lib/workspace-route";
import {
  readUiModePreference,
  readUiModePreferenceServerSnapshot,
  subscribeUiModePreference,
  writeUiModePreference,
  type WorkspaceUiMode,
} from "@/lib/workspace-preferences";
import type { AnalysisMode } from "@/types/audio";

export interface UseWorkspaceRouteOptions {
  onAnalysisModeChange: (mode: AnalysisMode) => void;
  persistedAnalysisMode: AnalysisMode;
}

const ROUTE_CHANGE_EVENT = "truepeak:route-change";

function readLocationSearch() {
  return typeof window === "undefined"
    ? ""
    : readWorkspaceEntry(window.location.search, window.history.state).toString();
}

function subscribeLocationSearch(listener: () => void) {
  window.addEventListener("popstate", listener);
  window.addEventListener(ROUTE_CHANGE_EVENT, listener);
  return () => {
    window.removeEventListener("popstate", listener);
    window.removeEventListener(ROUTE_CHANGE_EVENT, listener);
  };
}

function publishLocationSearch() {
  window.dispatchEvent(new Event(ROUTE_CHANGE_EVENT));
}

export function useWorkspaceRoute({
  onAnalysisModeChange,
  persistedAnalysisMode,
}: UseWorkspaceRouteOptions) {
  const pathname = usePathname();
  const locationSearch = useSyncExternalStore(
    subscribeLocationSearch,
    readLocationSearch,
    () => "",
  );
  const searchParams = useMemo(
    () => new URLSearchParams(locationSearch),
    [locationSearch],
  );
  const preferredUiMode = useSyncExternalStore<WorkspaceUiMode>(
    subscribeUiModePreference,
    readUiModePreference,
    readUiModePreferenceServerSnapshot,
  );
  const route = useMemo(
    () => parseWorkspaceRoute(searchParams, { preferredUiMode, persistedAnalysisMode }),
    [persistedAnalysisMode, preferredUiMode, searchParams],
  );
  const [queueSearchDraft, setQueueSearchDraft] = useState(route.searchQuery);
  const lastWrittenSearchRef = useRef(route.searchQuery);
  // Setters that only read route fields when called use these refs, so they
  // stay stable across route changes instead of re-creating every consumer.
  const routeRef = useRef(route);
  const queueSearchDraftRef = useRef(queueSearchDraft);
  useEffect(() => {
    routeRef.current = route;
    queueSearchDraftRef.current = queueSearchDraft;
  }, [queueSearchDraft, route]);

  const updateWorkspaceRoute = useCallback((
    updates: WorkspaceRouteUpdates,
    options?: { history?: "push" | "replace" },
  ) => {
    const currentSearch = readLocationSearch();
    const nextParams = new URLSearchParams(currentSearch);
    Object.entries(updates).forEach(([key, value]) => {
      if (value == null || value === "") {
        nextParams.delete(key);
      } else {
        nextParams.set(key, value);
      }
    });

    const { query, state } = writeWorkspaceEntry(nextParams);
    if (query === window.location.search && nextParams.toString() === currentSearch) {
      return;
    }

    const nextUrl = `${pathname}${query}`;
    if (options?.history === "push") {
      window.history.pushState(state, "", nextUrl);
    } else {
      window.history.replaceState(state, "", nextUrl);
    }
    publishLocationSearch();
  }, [pathname]);

  // An old link has the search text in its address. Any write moves it out. The
  // text arrives after hydration, when the Next.js router has patched the history
  // API: an entry written before that lacks its marker, and Back would reload.
  useEffect(() => {
    if (route.searchQuery && new URLSearchParams(window.location.search).has("search")) {
      updateWorkspaceRoute({});
    }
  }, [route.searchQuery, updateWorkspaceRoute]);

  useEffect(() => {
    if (route.searchQuery === lastWrittenSearchRef.current) {
      return;
    }
    lastWrittenSearchRef.current = route.searchQuery;
    setQueueSearchDraft((current) => current === route.searchQuery ? current : route.searchQuery);
  }, [route.searchQuery]);

  useEffect(() => {
    const trimmedDraft = queueSearchDraft.trim();
    if (trimmedDraft === route.searchQuery.trim()) {
      return;
    }

    const timeout = window.setTimeout(() => {
      lastWrittenSearchRef.current = trimmedDraft ? queueSearchDraft : "";
      updateWorkspaceRoute({ search: trimmedDraft ? queueSearchDraft : null });
    }, 120);
    return () => window.clearTimeout(timeout);
  }, [queueSearchDraft, route.searchQuery, updateWorkspaceRoute]);

  const setWorkspaceScreen = useCallback((screen: WorkspaceScreen) => {
    if (screen === "home") {
      updateWorkspaceRoute(
        { screen: "home", tab: null, detail: null, job: null, drawer: null },
        { history: "push" },
      );
    } else {
      updateWorkspaceRoute({ screen: "session" }, { history: "push" });
    }
  }, [updateWorkspaceRoute]);

  const setWorkspaceTab = useCallback((
    tab: WorkspaceTab,
    options?: { history?: "push" | "replace" },
  ) => {
    const current = routeRef.current;
    updateWorkspaceRoute(
      {
        screen: "session",
        tab,
        detail: tab === "queue" ? current.detailTab : null,
        drawer: tab === "queue" && current.workspaceDrawer === "presets" ? "presets" : null,
      },
      { history: options?.history ?? "push" },
    );
  }, [updateWorkspaceRoute]);

  const setDetailTab = useCallback((tab: DetailTab) => {
    updateWorkspaceRoute({ detail: tab });
  }, [updateWorkspaceRoute]);

  const setWorkspaceDrawer = useCallback((drawer: WorkspaceDrawer) => {
    updateWorkspaceRoute(
      { drawer: drawer === "none" ? null : drawer },
      { history: drawer === "none" ? "replace" : "push" },
    );
  }, [updateWorkspaceRoute]);

  const setUiMode = useCallback((next: WorkspaceUiMode) => {
    writeUiModePreference(next);
    updateWorkspaceRoute(
      next === "simple"
        ? {
            ui: next,
            tab: null,
            compareView: null,
            compareFilter: null,
            compareSort: null,
            compareDirection: null,
            reference: null,
            drawer: routeRef.current.workspaceDrawer === "history" ? "history" : null,
          }
        : { ui: next },
    );
  }, [updateWorkspaceRoute]);

  const setAnalysisMode = useCallback((next: AnalysisMode) => {
    onAnalysisModeChange(next);
    const drawer = routeRef.current.workspaceDrawer;
    updateWorkspaceRoute({
      analysis: next,
      drawer: next === "measure-only" && drawer === "presets"
        ? null
        : drawer === "history"
          ? "history"
          : null,
    });
  }, [onAnalysisModeChange, updateWorkspaceRoute]);

  const setReferenceId = useCallback((next: string | null) => {
    updateWorkspaceRoute({ reference: next });
  }, [updateWorkspaceRoute]);

  const setCompareView = useCallback((next: CompareView) => {
    updateWorkspaceRoute({ compareView: next === "cards" ? null : next });
  }, [updateWorkspaceRoute]);

  const setCompareFilter = useCallback((next: CompareFilter) => {
    updateWorkspaceRoute({ compareFilter: next === "all" ? null : next });
  }, [updateWorkspaceRoute]);

  const setCompareSort = useCallback((next: CompareSort) => {
    const { compareDirection, compareSort } = routeRef.current;
    const nextDirection = compareSort === next
      ? compareDirection === "asc" ? "desc" : "asc"
      : next === "name" ? "asc" : "desc";
    updateWorkspaceRoute({
      compareSort: next === "integrated" ? null : next,
      compareDirection: nextDirection === "desc" ? null : nextDirection,
    });
  }, [updateWorkspaceRoute]);

  const setQueueFilter = useCallback((next: QueueFilter) => {
    const draft = queueSearchDraftRef.current;
    updateWorkspaceRoute({
      search: draft.trim() ? draft : null,
      filter: next === "all" ? null : next,
    });
  }, [updateWorkspaceRoute]);

  const setQueueSort = useCallback((next: QueueSort) => {
    const draft = queueSearchDraftRef.current;
    updateWorkspaceRoute({
      search: draft.trim() ? draft : null,
      sort: next === "recent" ? null : next,
    });
  }, [updateWorkspaceRoute]);

  const resetQueueView = useCallback(() => {
    setQueueSearchDraft("");
    updateWorkspaceRoute({ search: null, filter: null, sort: null });
  }, [updateWorkspaceRoute]);

  return useMemo(() => ({
    ...route,
    queueSearchDraft,
    resetQueueView,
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
    updateWorkspaceRoute,
  }), [
    queueSearchDraft,
    resetQueueView,
    route,
    setAnalysisMode,
    setCompareFilter,
    setCompareSort,
    setCompareView,
    setDetailTab,
    setQueueFilter,
    setQueueSort,
    setReferenceId,
    setUiMode,
    setWorkspaceDrawer,
    setWorkspaceScreen,
    setWorkspaceTab,
    updateWorkspaceRoute,
  ]);
}

export function useNormalizeWorkspaceRoute(
  route: ReturnType<typeof useWorkspaceRoute>,
  options: NormalizeWorkspaceRouteOptions,
) {
  useEffect(() => {
    const updates = normalizeWorkspaceRoute(route, options);
    if (Object.keys(updates).length) {
      route.updateWorkspaceRoute(updates);
    }
  }, [options, route]);
}
