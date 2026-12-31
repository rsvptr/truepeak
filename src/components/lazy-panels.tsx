"use client";

import {
  Component,
  lazy,
  Suspense,
  useState,
  type ComponentType,
  type MouseEvent,
  type ReactNode,
} from "react";
import { RefreshCcw } from "lucide-react";
import { DrawerPanel } from "@/components/drawer-panel";
import { Button } from "@/components/ui/button";

// Panels that only matter once someone opens them, kept out of the initial
// workbench chunk. Their code is fetched on demand, so it can fail to arrive (a
// dropped connection, or a tab left open across a deploy). That must cost the
// user one panel, not the workspace: files still queued or running exist only in
// memory and are lost if the page falls back to its error screen.

class PanelErrorBoundary extends Component<
  { children: ReactNode; fallback: ReactNode; onFailure: () => void },
  { failed: boolean }
> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch() {
    this.props.onFailure();
  }

  render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

function PanelFailure({ name, onRetry }: { name: string; onRetry: () => void }) {
  const handleRetry = (event: MouseEvent<HTMLButtonElement>) => {
    // The button unmounts with this message, so hand focus to the panel first.
    const panel = event.currentTarget.closest<HTMLElement>('[role="tabpanel"]');
    if (panel) {
      panel.tabIndex = -1;
      panel.focus({ preventScroll: true });
    }
    onRetry();
  };

  return (
    <div className="rounded-[24px] border tone-warning px-5 py-5 text-sm leading-6">
      <p role="alert">
        {name} couldn&apos;t open. Your files and any running analysis aren&apos;t affected. Check your
        connection and try again. If it still doesn&apos;t open, reload the page once analysis has finished.
      </p>
      <Button type="button" size="sm" variant="secondary" onClick={handleRetry} className="mt-3">
        <RefreshCcw className="h-4 w-4" aria-hidden="true" />
        Try again
      </Button>
    </div>
  );
}

function lazyPanel<Props extends object>(
  load: () => Promise<{ default: ComponentType<Props> }>,
  loading: ReactNode,
  renderFailure: (retry: () => void, props: Props) => ReactNode,
) {
  // React.lazy keeps a failed import forever, but the bundler drops a failed
  // chunk and fetches it again. So each failure is followed by a new wrapper,
  // both for "Try again" and for the next time the panel mounts.
  let current = lazy(load);

  return function LazyPanel(props: Props) {
    const [{ Panel, attempt }, setPanel] = useState(() => ({ Panel: current, attempt: 0 }));
    const retry = () => setPanel({ Panel: current, attempt: attempt + 1 });

    return (
      <PanelErrorBoundary
        key={attempt}
        fallback={renderFailure(retry, props)}
        onFailure={() => {
          current = lazy(load);
        }}
      >
        <Suspense fallback={loading}>
          <Panel {...props} />
        </Suspense>
      </PanelErrorBoundary>
    );
  };
}

const loadCompareStudio = () =>
  import("@/components/compare-studio").then((module) => ({ default: module.CompareStudio }));
const loadSessionInsights = () =>
  import("@/components/session-insights").then((module) => ({ default: module.SessionInsightsPanel }));
const loadPresetLibraryDrawer = () =>
  import("@/components/preset-library-drawer").then((module) => ({ default: module.PresetLibraryDrawer }));
const loadTimelineChart = () =>
  import("@/components/timeline-chart").then((module) => ({ default: module.TimelineChart }));

/** Fetch every panel ahead of use. A failure here only means it loads on demand. */
export function preloadLazyPanels() {
  for (const load of [loadCompareStudio, loadSessionInsights, loadPresetLibraryDrawer, loadTimelineChart]) {
    load().catch(() => undefined);
  }
}

const tabPlaceholder = (
  <div
    className="min-h-[420px] w-full animate-pulse rounded-[24px] border border-[var(--line)] bg-[var(--surface-1)]"
    aria-hidden="true"
  />
);

export const CompareStudio = lazyPanel(loadCompareStudio, tabPlaceholder, (retry) => (
  <PanelFailure name="Compare" onRetry={retry} />
));

export const SessionInsightsPanel = lazyPanel(loadSessionInsights, tabPlaceholder, (retry) => (
  <PanelFailure name="Insights" onRetry={retry} />
));

// The placeholder mirrors the chart layout to avoid a layout shift.
export const TimelineChart = lazyPanel(
  loadTimelineChart,
  <div className="space-y-3" aria-hidden="true">
    <div className="h-7" />
    <div className="min-h-[250px] w-full animate-pulse rounded-[24px] border border-[var(--line)] bg-[var(--surface-1)]" />
    <div className="min-h-[220px] w-full animate-pulse rounded-[24px] border border-[var(--line)] bg-[var(--surface-1)]" />
  </div>,
  (retry) => <PanelFailure name="The timeline" onRetry={retry} />,
);

// The failure sits in a drawer of its own, so it closes and releases focus the
// same way the real one does.
const LoadedPresetLibraryDrawer = lazyPanel(loadPresetLibraryDrawer, null, (retry, { open, onClose }) => (
  <DrawerPanel open={open} onClose={onClose} title="Presets" mobileMode="full" desktopClassName="lg:w-[min(960px,96vw)]">
    <PanelFailure name="Presets" onRetry={retry} />
  </DrawerPanel>
));

/** Mounts on first open, so a page that never opens it on Data Saver never fetches it. */
export function PresetLibraryDrawer(props: Parameters<typeof LoadedPresetLibraryDrawer>[0]) {
  const [opened, setOpened] = useState(props.open);
  if (props.open && !opened) {
    setOpened(true);
  }
  return opened ? <LoadedPresetLibraryDrawer {...props} /> : null;
}
