"use client";

import { memo, useEffect, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import { Check, ChevronLeft, ChevronRight } from "lucide-react";
import { CUSTOM_PRESET_ID, TARGET_PRESETS, type TargetDraftErrors } from "@/audio/presets";
import { DrawerPanel } from "@/components/drawer-panel";
import { PRESET_TARGET_FORM_ID, PresetDetailPane, type TargetFieldKey } from "@/components/preset-detail-pane";
import { PresetListPane } from "@/components/preset-list-pane";
import {
  formatTargetDbtp,
  formatTargetLufs,
  formatToleranceLu,
} from "@/components/preset-taxonomy";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { TargetPreset } from "@/types/audio";

// Field errors listed in DOM/visual order so the summary and first-error focus
// walk them the same way the eye does.
const ERROR_FIELDS: Array<{ key: TargetFieldKey; name: string; label: string }> = [
  { key: "customTargetLufs", name: "custom-target-lufs", label: "Loudness target" },
  { key: "customTruePeak", name: "custom-true-peak", label: "True peak limit" },
  { key: "toleranceLufs", name: "target-tolerance", label: "Target tolerance" },
];

/**
 * Props for the Preset Library drawer.
 *
 * The workbench owns the target state and passes a clean active-vs-draft
 * interface (UX-004): `activeTarget` is the committed target driving verdicts,
 * and the draft flags gate Apply / Cancel / Reset so an invalid draft never
 * silently takes effect. Opening with a stale invalid draft stays silent until
 * a field is touched or Apply is attempted (UX-02).
 */
interface PresetLibraryDrawerProps {
  open: boolean;
  onClose: () => void;
  activeTarget: TargetPreset;
  fieldErrors?: TargetDraftErrors;
  draftStatusMessage: string | null;
  draftIsValid: boolean;
  draftIsDirty: boolean;
  draftIsModified: boolean;
  selectedPresetId: string;
  toleranceLufs: string;
  customTargetLufs: string;
  customTruePeak: string;
  policy: TargetPreset["policy"];
  /** Set once a new target has settled. The page's status region announces it,
      so the drawer only shows it. */
  targetNotice: { text: string } | null;
  onSelectPreset: (presetId: string) => void;
  onToleranceChange: (value: string) => void;
  onCustomTargetLufsChange: (value: string) => void;
  onCustomTruePeakChange: (value: string) => void;
  onPolicyChange: (policy: TargetPreset["policy"]) => void;
  onApply: () => void;
  onCancel: () => void;
  onResetToPublished: () => void;
}

export const PresetLibraryDrawer = memo(function PresetLibraryDrawer({
  open,
  onClose,
  activeTarget,
  fieldErrors,
  draftStatusMessage,
  draftIsValid,
  draftIsDirty,
  draftIsModified,
  selectedPresetId,
  toleranceLufs,
  customTargetLufs,
  customTruePeak,
  policy,
  targetNotice,
  onSelectPreset,
  onToleranceChange,
  onCustomTargetLufsChange,
  onCustomTruePeakChange,
  onPolicyChange,
  onApply,
  onCancel,
  onResetToPublished,
}: PresetLibraryDrawerProps) {
  // "list" | "detail" only drives the narrow (mobile) two-step flow; at wide
  // container widths CSS shows both panes regardless of this value.
  const [mobileView, setMobileView] = useState<"list" | "detail">("list");
  const [focusTick, setFocusTick] = useState(0);

  const rootRef = useRef<HTMLDivElement | null>(null);
  // List scroll position kept across the narrow step flow. Below 44rem the
  // drawer body (the root's parent) scrolls the whole column and the panes
  // don't scroll on their own, so that is the scroller it reads and restores.
  const listScrollTopRef = useRef(0);
  const pendingFocusRef = useRef<string | null>(null);
  // Which pane should receive focus after a narrow-layout step change. Switching
  // steps applies display:none to the pane holding the focused control, so
  // without an explicit move focus falls to <body> and the drawer's focus trap
  // sends the next Tab back to Close.
  const pendingStepFocusRef = useRef<"list" | "detail" | null>(null);
  const detailHeadingRef = useRef<HTMLHeadingElement | null>(null);

  // The drawer body, or the whole panel on a short screen, where the body stops
  // scrolling on its own (see DrawerPanel).
  const getScroller = () => {
    const body = rootRef.current?.parentElement;
    return body && getComputedStyle(body).overflowY === "visible" ? body.parentElement : body;
  };

  // Live validation errors (resolveDraftTarget, unchanged) vs. what is actually
  // displayed/announced (UX-02): a field's error only counts as "displayed"
  // once it has been touched (blurred) or an Apply attempt has been made.
  const hasFieldErrors = ERROR_FIELDS.some((field) => fieldErrors?.[field.key]);
  const [touched, setTouched] = useState<Partial<Record<TargetFieldKey, boolean>>>({});
  const [applyAttempted, setApplyAttempted] = useState(false);
  // Bumped on every invalid submit, so a repeat attempt moves focus to the
  // first error again even though `applyAttempted` is already true.
  const [applyAttemptTick, setApplyAttemptTick] = useState(0);
  // The last target change made here; cleared by the next edit.
  const [appliedMessage, setAppliedMessage] = useState<string | null>(null);
  const displayedErrors = ERROR_FIELDS.filter(
    (field) => fieldErrors?.[field.key] && (applyAttempted || touched[field.key]),
  );
  const hasDisplayedErrors = displayedErrors.length > 0;

  const handleFieldBlur = (field: TargetFieldKey) => {
    setTouched((current) => (current[field] ? current : { ...current, [field]: true }));
  };

  const handleDetailSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!draftIsValid) {
      setApplyAttempted(true);
      setApplyAttemptTick((tick) => tick + 1);
      // Narrow layout: the fields live on the detail step, so show it before
      // the first-error focus below looks for a visible field.
      setMobileView("detail");
      return;
    }
    onApply();
  };

  // Reset touched/apply-attempt state whenever the drawer closes or the
  // preset selection changes (UX-02): each fresh editing context starts
  // silent again instead of carrying over what a previous field said.
  useEffect(() => {
    setTouched({});
    setApplyAttempted(false);
    setAppliedMessage(null);
  }, [open, selectedPresetId]);

  useEffect(() => {
    setAppliedMessage(targetNotice?.text ?? null);
  }, [targetNotice]);

  // A new edit makes the confirmation stale.
  useEffect(() => {
    if (draftIsDirty) {
      setAppliedMessage(null);
    }
  }, [draftIsDirty]);

  useEffect(() => {
    if (open) {
      listScrollTopRef.current = 0;
      setMobileView("list");
    }
  }, [open]);

  // First-error focus, 80ms after any Apply attempt (UX-008). The delay clears DrawerPanel's own initial focus (it focuses
  // Close on a 0ms timer) so the error wins.
  useEffect(() => {
    if (!applyAttempted) {
      return;
    }
    const timer = window.setTimeout(() => {
      const target = rootRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]');
      if (target && target.offsetParent !== null) {
        target.focus();
        target.scrollIntoView({ block: "center" });
      }
    }, 80);
    return () => window.clearTimeout(timer);
  }, [applyAttempted, applyAttemptTick]);

  // Restore the preserved list scroll position when returning to it (mobile).
  useLayoutEffect(() => {
    const scroller = getScroller();
    if (mobileView === "list" && scroller) {
      scroller.scrollTop = listScrollTopRef.current;
    }
  }, [mobileView]);

  // Each opening starts with the selected preset in view. Set by hand rather
  // than with scrollIntoView, which would measure against the panel while it is
  // still off screen, sliding in. The list step can commit after the opening
  // itself, when the drawer was last closed on the detail step.
  const revealedRef = useRef(false);
  useLayoutEffect(() => {
    if (!open) {
      revealedRef.current = false;
      return;
    }
    if (mobileView !== "list" || revealedRef.current) {
      return;
    }
    const row = rootRef.current
      ?.querySelector<HTMLElement>('input[name="preset-selection"]:checked')
      ?.closest("label");
    let scroller = row?.parentElement ?? null;
    while (scroller && !/auto|scroll/.test(getComputedStyle(scroller).overflowY)) {
      scroller = scroller.parentElement;
    }
    if (!row || !scroller) {
      return;
    }
    revealedRef.current = true;
    const rowBox = row.getBoundingClientRect();
    const scrollerBox = scroller.getBoundingClientRect();
    scroller.scrollTop +=
      rowBox.top - scrollerBox.top - (scrollerBox.height - rowBox.height) / 2;
  }, [open, mobileView]);

  // Move focus to a specific field on request (error-summary links), switching
  // to the detail step first on mobile so the field is actually visible.
  useLayoutEffect(() => {
    const name = pendingFocusRef.current;
    if (!name) {
      return;
    }
    const target = rootRef.current?.querySelector<HTMLElement>(`[name="${name}"]`);
    if (target && target.offsetParent !== null) {
      target.focus();
      target.scrollIntoView({ block: "center" });
      pendingFocusRef.current = null;
    }
  }, [focusTick]);

  // Land focus on the pane a step change just revealed.
  useLayoutEffect(() => {
    const step = pendingStepFocusRef.current;
    if (!step) {
      return;
    }
    const radio = rootRef.current?.querySelector<HTMLElement>(
      `input[name="preset-selection"][value="${CSS.escape(selectedPresetId)}"]`,
    );
    // Only move focus when the step change actually hid the list. Safari does
    // not focus a clicked radio, so the focused element cannot tell.
    if (step === "detail" && radio && radio.offsetParent !== null) {
      pendingStepFocusRef.current = null;
      return;
    }
    const target = step === "detail" ? detailHeadingRef.current : radio;
    if (target && target.offsetParent !== null) {
      target.focus();
      pendingStepFocusRef.current = null;
    }
  }, [focusTick, selectedPresetId]);

  const requestFieldFocus = (name: string) => {
    pendingFocusRef.current = name;
    setMobileView("detail");
    setFocusTick((tick) => tick + 1);
  };

  const handleSelect = (presetId: string, viaPointer: boolean) => {
    // Preserve list scroll before the row navigates to detail on mobile.
    listScrollTopRef.current = getScroller()?.scrollTop ?? 0;
    onSelectPreset(presetId);
    // Only a pointer activation advances the step. Native radio arrow keys also
    // fire change, and advancing on those hid the pane holding the focused radio
    // on the very first ArrowDown, so the group could not be browsed by keyboard
    // at all. Keyboard users reach the detail step through the explicit button
    // rendered below the list instead.
    if (viaPointer) {
      // Below 44rem the tapped radio keeps focus while the list is hidden, so
      // land focus on the detail step. At wide widths the radio stays visible
      // and the step-focus effect leaves focus where it is.
      pendingStepFocusRef.current = "detail";
      setMobileView("detail");
      setFocusTick((tick) => tick + 1);
    }
  };

  const showDetailStep = () => {
    listScrollTopRef.current = getScroller()?.scrollTop ?? 0;
    pendingStepFocusRef.current = "detail";
    setMobileView("detail");
    setFocusTick((tick) => tick + 1);
  };

  const handleBack = () => {
    pendingStepFocusRef.current = "list";
    setMobileView("list");
    setFocusTick((tick) => tick + 1);
  };

  const selectedPreset = TARGET_PRESETS.find((preset) => preset.id === selectedPresetId);
  const applyLabel =
    selectedPresetId === CUSTOM_PRESET_ID ? "Custom target" : selectedPreset?.label ?? "Preset";

  const previewNote =
    draftIsDirty && draftIsValid && !hasFieldErrors ? (
      <p className="rounded-2xl border border-[color:var(--accent)]/25 bg-[var(--surface-0)] px-4 py-3 text-sm text-[var(--muted)]">
        Not applied yet.{" "}
        <span className="font-semibold text-[var(--ink)]">{activeTarget.label}</span> stays active until you apply.
      </p>
    ) : null;

  return (
    <DrawerPanel
      open={open}
      onClose={onClose}
      title="Presets"
      description="Choosing a preset applies it right away. Custom targets and tolerance changes wait until you apply them."
      mobileMode="full"
      desktopClassName="lg:w-[min(960px,96vw)]"
    >
      {/* Below 44rem the drawer body scrolls this whole column, with a sticky
          footer, so no pane can be squeezed to nothing on a short screen or
          at high zoom. From 44rem the column is held to the drawer height and
          the two panes scroll on their own. The master/detail row's
          @[44rem]:basis-0 keeps it from growing the column past min-h-full;
          a container cannot query its own width, so the switch lives on the
          children. */}
      <div ref={rootRef} className="@container flex min-h-full flex-col">
        {/* Single compact Active Preset summary (UX-007). */}
        <div className="shrink-0 border-b border-[var(--line)] pb-4">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-2xl border border-[color:var(--accent)]/20 bg-[color:var(--accent-soft)] px-4 py-2.5">
            <span className="text-[0.6875rem] font-semibold uppercase tracking-[0.18em] text-[var(--muted)]">
              Active
            </span>
            <span className="text-sm font-semibold text-[var(--ink)]">{activeTarget.label}</span>
            <span className="text-sm tabular-nums text-[var(--muted)]">
              {formatTargetLufs(activeTarget.loudnessTargetLufs)} ·{" "}
              {formatTargetDbtp(activeTarget.truePeakCeilingDbtp)} ·{" "}
              {formatToleranceLu(activeTarget.toleranceLufs)}
            </span>
            {draftIsDirty ? <Badge className="tone-info">Unapplied draft</Badge> : null}
          </div>
        </div>

        {/* Error summary near the top (UX-008/UX-02): stays mounted the whole
            time the drawer is open so aria-live="polite" reliably announces
            new errors, and only shows errors for touched fields or after an
            Apply attempt - never merely because they exist. */}
        <div aria-live="polite" className="shrink-0">
          {hasDisplayedErrors ? (
            <div className="mt-4 rounded-2xl border tone-danger px-4 py-3">
              <div className="text-sm font-semibold">Fix these settings to apply</div>
              {draftStatusMessage ? (
                <p className="mt-1 text-sm leading-6">{draftStatusMessage}</p>
              ) : null}
              <ul className="mt-2 space-y-1">
                {displayedErrors.map((field) => (
                  <li key={field.key}>
                    <button
                      type="button"
                      onClick={() => requestFieldFocus(field.name)}
                      className="text-left text-sm underline underline-offset-2 hover:no-underline focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-[var(--danger)]"
                    >
                      {field.label}: {fieldErrors?.[field.key]}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
        </div>

        {/* Mobile-only back affordance; hidden once the master/detail layout kicks in. */}
        {mobileView === "detail" ? (
          <div className="mt-4 shrink-0 @[44rem]:hidden">
            <button
              type="button"
              onClick={handleBack}
              className="-ml-2 inline-flex min-h-11 items-center gap-1.5 rounded-full px-2 py-1 text-sm font-semibold text-[var(--accent-text)] transition-[scale] duration-150 ease-out motion-safe:active:scale-[0.97] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
            >
              <ChevronLeft className="h-4 w-4" aria-hidden="true" />
              All presets
            </button>
          </div>
        ) : null}

        {/* Master / detail. Container-query driven, never viewport (UX-002). */}
        <div className="mt-4 flex flex-1 flex-col @[44rem]:min-h-0 @[44rem]:[@media(max-height:30rem)]:min-h-[16rem] @[44rem]:basis-0 @[44rem]:flex-row @[44rem]:gap-5">
          <PresetListPane
            selectedPresetId={selectedPresetId}
            onSelect={handleSelect}
            className={cn(
              "flex-1 @[44rem]:min-h-0 @[44rem]:w-80 @[44rem]:flex-none @[44rem]:overflow-y-auto @[44rem]:overscroll-contain",
              mobileView === "detail" ? "hidden @[44rem]:block" : "block",
            )}
          />
          <PresetDetailPane
            selectedPresetId={selectedPresetId}
            toleranceLufs={toleranceLufs}
            customTargetLufs={customTargetLufs}
            customTruePeak={customTruePeak}
            policy={policy}
            fieldErrors={fieldErrors}
            draftIsModified={draftIsModified}
            touchedFields={touched}
            showAllErrors={applyAttempted}
            onToleranceChange={onToleranceChange}
            onCustomTargetLufsChange={onCustomTargetLufsChange}
            onCustomTruePeakChange={onCustomTruePeakChange}
            onPolicyChange={onPolicyChange}
            onFieldBlur={handleFieldBlur}
            onResetToPublished={onResetToPublished}
            onSubmit={handleDetailSubmit}
            headingRef={detailHeadingRef}
            className={cn(
              "flex-1 @[44rem]:min-h-0 @[44rem]:overflow-y-auto @[44rem]:overscroll-contain",
              mobileView === "list" ? "hidden @[44rem]:block" : "block",
            )}
          />
        </div>

        {/* Keyboard (and any non-pointer) route into the detail step. Selecting
            with the arrow keys deliberately stays on the list, so without this
            the detail pane would be unreachable below 44rem. Hidden once both
            panes are on screen together. */}
        {mobileView === "list" ? (
          <div className="mt-3 shrink-0 @[44rem]:hidden">
            <Button
              type="button"
              size="sm"
              variant="secondary"
              onClick={showDetailStep}
              className="w-full justify-center"
            >
              Open {applyLabel} settings
              <ChevronRight className="h-4 w-4" aria-hidden="true" />
            </Button>
          </div>
        ) : null}

        {/* Polite status region for the valid-but-unapplied preview (UX-004). */}
        <div aria-live="polite" className="shrink-0">
          {previewNote ? <div className="mt-4">{previewNote}</div> : null}
        </div>

        {/* Sticky action footer with safe-area padding (UX redesign). It only
            sticks when the drawer body scrolls (below 44rem, or a very short
            drawer); there its own bottom padding stands in for the body's, so
            it sticks that far below the body's content edge. */}
        <div className="sticky bottom-[calc(-1*max(1rem,env(safe-area-inset-bottom)))] mt-4 flex shrink-0 flex-wrap items-center gap-2 border-t border-[var(--line)] bg-[var(--surface-1)] pt-4 pb-[max(1rem,env(safe-area-inset-bottom))] sm:bottom-[calc(-1*max(1.25rem,env(safe-area-inset-bottom)))] [@media(max-height:30rem)]:static @[30rem]:justify-end @[44rem]:pb-[max(0px,env(safe-area-inset-bottom))]">
          {appliedMessage ? (
            <p
              aria-hidden="true"
              className="tp-fade-in w-full text-sm font-semibold text-[var(--ink)] @[44rem]:w-auto @[44rem]:min-w-0 @[44rem]:flex-1"
            >
              {appliedMessage}
            </p>
          ) : null}
          {/* aria-disabled, not disabled: Discard and Apply both make the draft
              clean, and a native disabled button would drop keyboard focus to
              <body> mid-click. An invalid draft still submits, so the form's
              handler can show and focus the errors. */}
          <Button
            type="button"
            variant="secondary"
            onClick={() => {
              if (draftIsDirty) {
                onCancel();
              }
            }}
            aria-disabled={!draftIsDirty}
            className="shrink-0"
          >
            Discard changes
          </Button>
          <Button
            type="submit"
            form={PRESET_TARGET_FORM_ID}
            onClick={(event) => {
              if (!draftIsDirty) {
                event.preventDefault();
              }
            }}
            aria-disabled={!draftIsDirty}
            className="h-auto min-h-11 min-w-0 flex-1 whitespace-normal py-2 text-balance @[30rem]:flex-none"
          >
            <Check className="h-4 w-4 shrink-0" aria-hidden="true" />
            <span>
              Apply<span className="sr-only @[30rem]:not-sr-only"> {applyLabel}</span>
            </span>
          </Button>
        </div>
      </div>
    </DrawerPanel>
  );
});
