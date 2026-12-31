import { useEffect, useId, useState } from "react";
import { AlertTriangle, Info, RefreshCcw, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useExitPresence } from "@/hooks/use-exit-presence";
import { cn } from "@/lib/utils";

// The toolbar's own sticky offset plus its height. The confirmation also clears
// the group of lasting notices, which sticks in the same place.
const BELOW_TOOLBAR =
  "sticky z-20 top-[calc(max(0.5rem,env(safe-area-inset-top))_+_var(--tp-toolbar-height,0px)_+_0.5rem)] sm:top-[calc(max(1rem,env(safe-area-inset-top))_+_var(--tp-toolbar-height,0px)_+_0.5rem)]";
const BELOW_LASTING_NOTICES =
  "sticky z-20 top-[calc(max(0.5rem,env(safe-area-inset-top))_+_var(--tp-toolbar-height,0px)_+_var(--tp-notice-height,0px)_+_0.5rem)] sm:top-[calc(max(1rem,env(safe-area-inset-top))_+_var(--tp-toolbar-height,0px)_+_var(--tp-notice-height,0px)_+_0.5rem)]";
// Below this height the toolbar scrolls away with the page, and so do notices
// that stay until dismissed: they would leave little room for anything else.
const SHORT_SCREEN_QUERY = "(max-height: 30rem)";
// The tones are translucent, so they need a solid surface to float over text.
const NOTICE_SURFACE = "rounded-[22px] bg-[var(--surface-1)] shadow-[0_14px_34px_rgba(0,0,0,0.14)]";

/**
 * Publishes the height of notices that float over the page. globals.css adds it
 * to the scroll padding, so a focused control never ends up behind them.
 */
function publishHeight(element: HTMLDivElement, variable: string, scrollsAwayOnShortScreens: boolean) {
  if (typeof ResizeObserver === "undefined") {
    return;
  }
  const root = document.documentElement;
  const shortViewport = window.matchMedia(SHORT_SCREEN_QUERY);
  const publish = () => {
    const height = scrollsAwayOnShortScreens && shortViewport.matches
      ? "0px"
      : `calc(${Math.round(element.getBoundingClientRect().height)}px + 0.5rem)`;
    root.style.setProperty(variable, height);
  };
  publish();
  const observer = new ResizeObserver(publish);
  observer.observe(element);
  shortViewport.addEventListener("change", publish);
  return () => {
    observer.disconnect();
    shortViewport.removeEventListener("change", publish);
    root.style.removeProperty(variable);
  };
}

// Module-level, so the refs keep their identity between renders.
const publishLastingHeight = (element: HTMLDivElement | null) =>
  element ? publishHeight(element, "--tp-notice-height", true) : undefined;
const publishConfirmationHeight = (element: HTMLDivElement | null) =>
  element ? publishHeight(element, "--tp-confirmation-height", false) : undefined;

export function WorkspaceNotices({
  persistentWarning,
  transientNotice,
  persistentAction,
  errorNotice = null,
  onDismissError,
  persistentNotice = null,
  onDismissPersistentNotice,
  onTransientNoticeHold,
  onDismissTransientNotice,
}: {
  persistentWarning: string | null;
  transientNotice: string | null;
  persistentAction: { label: string; onClick: () => void } | null;
  errorNotice?: string | null;
  onDismissError?: () => void;
  // Information the user needs (e.g. what a recovery restored) stays until
  // dismissed instead of expiring like a transient confirmation.
  persistentNotice?: string | null;
  onDismissPersistentNotice?: () => void;
  // Pauses the transient notice's timer while it is hovered or focused.
  onTransientNoticeHold?: (reason: "hover" | "focus", held: boolean) => void;
  onDismissTransientNotice?: () => void;
}) {
  const warningId = useId();
  const errorId = useId();
  const persistentNoticeId = useId();
  // The confirmation keeps its last text while it fades out.
  const confirmation = useExitPresence(Boolean(transientNotice));
  const [confirmationText, setConfirmationText] = useState(transientNotice);
  if (transientNotice && transientNotice !== confirmationText) {
    setConfirmationText(transientNotice);
  }

  // Escape closes a confirmation, unless something in front of it takes
  // the key. Dialogs and drawers cancel the event first; an open menu is
  // checked for here.
  useEffect(() => {
    if (!transientNotice || !onDismissTransientNotice) {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        event.key === "Escape" &&
        !event.defaultPrevented &&
        !document.querySelector('[aria-haspopup="menu"][aria-expanded="true"]')
      ) {
        onDismissTransientNotice();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onDismissTransientNotice, transientNotice]);

  // Notices with a button are split in two: an sr-only live region that
  // carries the announcement, and a visible box (message hidden from
  // assistive tech, since the live region already exposes it) that holds the
  // buttons. Live regions are exempt from the inert background behind an open
  // modal (use-modal-focus.ts), so a button inside one would stay reachable
  // behind it.
  //
  // The live regions stay direct children of the page for the same reason. The
  // warning cannot be dismissed, so it scrolls with the page. The notices that
  // can be sit in a group, which keeps its place in the page and then sticks
  // below the toolbar.
  return (
    <>
      <div id={warningId} role="alert" className="sr-only">
        {persistentWarning}
      </div>
      {/* Failed actions: announced assertively and kept until dismissed, so
          they never expire before they have been read. */}
      <div id={errorId} role="alert" className="sr-only">
        {errorNotice}
      </div>
      <div id={persistentNoticeId} role="status" aria-live="polite" className="sr-only">
        {persistentNotice}
      </div>
      {persistentWarning ? (
        <div className={cn("tp-notice-in", NOTICE_SURFACE)}>
          <div className="flex items-start gap-3 rounded-[22px] border tone-warning px-4 py-3 text-sm">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <div className="min-w-0 flex-1">
              <span aria-hidden="true">{persistentWarning}</span>
              {persistentAction ? (
                <div className="mt-2">
                  <Button type="button" size="sm" variant="secondary" onClick={persistentAction.onClick} aria-describedby={warningId}>
                    <RefreshCcw className="h-4 w-4" aria-hidden="true" />
                    {persistentAction.label}
                  </Button>
                </div>
              ) : null}
            </div>
          </div>
        </div>
      ) : null}
      {errorNotice || persistentNotice ? (
        <div ref={publishLastingHeight} className={cn("flex flex-col gap-2 [@media(max-height:30rem)]:static", BELOW_TOOLBAR)}>
          {errorNotice ? (
            <div className={cn("tp-notice-in", NOTICE_SURFACE)}>
              <div className="flex flex-wrap items-start gap-3 rounded-[22px] border tone-danger px-4 py-3 text-sm">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                <span aria-hidden="true" className="min-w-0 flex-1 basis-[14rem] wrap-anywhere">{errorNotice}</span>
                {onDismissError ? (
                  <Button type="button" size="sm" variant="ghost" onClick={onDismissError} aria-describedby={errorId} className="-my-1 shrink-0">
                    <X className="h-4 w-4" aria-hidden="true" />
                    Dismiss
                  </Button>
                ) : null}
              </div>
            </div>
          ) : null}
          {persistentNotice ? (
            <div className={cn("tp-notice-in", NOTICE_SURFACE)}>
              <div className="flex flex-wrap items-start gap-3 rounded-[22px] border border-[color:var(--accent)]/15 bg-[color:var(--accent-soft)] px-4 py-3 text-sm text-[var(--ink)]">
                <Info className="mt-0.5 h-4 w-4 shrink-0 text-[var(--accent-text)]" aria-hidden="true" />
                <span aria-hidden="true" className="min-w-0 flex-1 basis-[14rem] wrap-anywhere">{persistentNotice}</span>
                {onDismissPersistentNotice ? (
                  <Button type="button" size="sm" variant="ghost" onClick={onDismissPersistentNotice} aria-describedby={persistentNoticeId} className="-my-1 shrink-0">
                    <X className="h-4 w-4" aria-hidden="true" />
                    Dismiss
                  </Button>
                ) : null}
              </div>
            </div>
          ) : null}
        </div>
      ) : null}
      {/* A confirmation comes and goes on its own, so it takes no room: the
          region has no height (and cancels the page's row gap), and the box
          floats over what is below it. A click or Escape closes it early. */}
      <div
        role="status"
        aria-live="polite"
        onPointerEnter={onTransientNoticeHold ? () => onTransientNoticeHold("hover", true) : undefined}
        onPointerLeave={onTransientNoticeHold ? () => onTransientNoticeHold("hover", false) : undefined}
        onFocus={onTransientNoticeHold ? () => onTransientNoticeHold("focus", true) : undefined}
        onBlur={onTransientNoticeHold ? () => onTransientNoticeHold("focus", false) : undefined}
        className={confirmation.mounted ? cn("-mb-6 h-0", BELOW_LASTING_NOTICES) : "sr-only"}
      >
        {confirmation.mounted ? (
          <div
            ref={publishConfirmationHeight}
            onClick={onDismissTransientNotice}
            className={cn(
              confirmation.exiting ? "tp-fade-out pointer-events-none" : "tp-notice-in",
              NOTICE_SURFACE,
              "mx-auto w-fit max-w-full cursor-pointer",
            )}
          >
            <div className="flex items-start gap-3 rounded-[22px] border border-[color:var(--accent)]/35 bg-[color:var(--accent-soft)] px-4 py-3 text-sm text-[var(--ink)]">
              <Info className="mt-0.5 h-4 w-4 shrink-0 text-[var(--accent-text)]" aria-hidden="true" />
              {/* A new element for a new confirmation, even one with the same
                  words, so the region announces it. The fading text is out of
                  the accessibility tree, as if it were gone already. */}
              <span
                key={confirmation.exiting ? "leaving" : "shown"}
                aria-hidden={confirmation.exiting || undefined}
                className="min-w-0 wrap-anywhere"
              >
                {confirmationText}
              </span>
            </div>
          </div>
        ) : null}
      </div>
    </>
  );
}
