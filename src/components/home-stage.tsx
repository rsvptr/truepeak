"use client";

import { memo, useState, type ReactNode } from "react";
import {
  ChevronDown,
  ChevronUp,
  Plus,
  Settings2,
  SlidersHorizontal,
  Upload,
} from "lucide-react";
import { useWorkspaceCommands } from "@/components/workspace-contexts";
import { formatPresetLufs, formatPresetPeakDbtp } from "@/lib/format";
import { cn } from "@/lib/utils";
import type { ParallelLanesPreference } from "@/lib/workspace-preferences";
import type { DecodePreference } from "@/types/audio";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";

interface DecodeOption {
  id: DecodePreference;
  label: string;
  description: string;
}

interface HomeStageProps {
  supportedFormats: string[];
  decodeOptions: DecodeOption[];
  parallelLimit: number;
  telemetryEnabled: boolean;
}

const PARALLEL_OPTIONS: Array<{ id: ParallelLanesPreference; label: string }> = [
  { id: "auto", label: "Auto (recommended)" },
  { id: "1", label: "1 file at a time" },
  { id: "2", label: "2 files at once" },
  { id: "4", label: "4 files at once" },
];

function ToggleButton({
  active,
  children,
  onClick,
}: {
  active: boolean;
  children: ReactNode;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={cn(
        "flex min-h-[44px] items-center justify-center rounded-[14px] px-3 py-2 text-sm xl:px-1.5 font-semibold border transition-[background-color,border-color,color,scale] duration-150 ease-out motion-safe:active:scale-[0.97] focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-[var(--accent)]",
        active
          ? "border-[color:var(--accent)] bg-[color:var(--accent-soft)] text-[var(--ink)] shadow-[0_10px_24px_rgba(18,141,129,0.12)] forced-colors:border-[Highlight] forced-colors:bg-[Highlight] forced-colors:text-[HighlightText] forced-colors:forced-color-adjust-none"
          : "border-transparent text-[var(--muted)] hover:text-[var(--ink)]",
      )}
    >
      {children}
    </button>
  );
}

function SupportNote({ children }: { children: ReactNode }) {
  return (
    <li className="flex min-w-0 items-start gap-2">
      <span
        className="mt-2 h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--accent)] shadow-[0_0_14px_rgba(62,209,189,0.45)]"
        aria-hidden="true"
      />
      <span className="min-w-0 break-words">{children}</span>
    </li>
  );
}

function StripSection({
  label,
  children,
  className,
}: {
  label?: string;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section
      className={cn(
        "flex h-full min-h-[148px] flex-col rounded-[16px] border border-[var(--line)]/65 bg-[var(--surface-0)]/58 px-4 py-3 sm:rounded-[22px] sm:px-5 sm:py-4",
        className,
      )}
    >
      {label ? <div className="text-[0.6875rem] uppercase tracking-[0.18em] text-[var(--muted)]">{label}</div> : null}
      <div className={cn("flex flex-1 flex-col", label && "mt-3")}>{children}</div>
    </section>
  );
}

export const HomeStage = memo(function HomeStage({
  supportedFormats,
  decodeOptions,
  parallelLimit: resolvedParallelLimit,
  telemetryEnabled,
}: HomeStageProps) {
  const {
    compatibilityDecoderAllowed,
    connectionSavingStatus,
    currentModeLabel,
    currentTarget,
    decodePreference,
    isDragging,
    openPicker: onOpenPicker,
    openPresetLibrary: onOpenPresetLibrary,
    parallelPreference,
    route: { analysisMode, uiMode },
    setAnalysisMode: onSetAnalysisMode,
    setCompatibilityDecoderAllowed: onSetCompatibilityDecoderAllowed,
    setDecodePreference: onSetDecodePreference,
    setParallelPreference: onSetParallelPreference,
    setUiMode: onSetUiMode,
  } = useWorkspaceCommands();
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const advancedPanelId = "home-stage-advanced-options";
  const decodeOption =
    decodeOptions.find((option) => option.id === decodePreference) ?? decodeOptions[0];

  return (
    <Card className="overflow-hidden border-[color:var(--accent)]/10 bg-[var(--surface-0)] p-0 shadow-[0_28px_72px_rgba(0,0,0,0.16)]">
      {/* One wrapper, not two: the decorative gradient below gets a negative
          z-index so it paints behind this content without needing a second
          "position: relative" layer just to win stacking order. */}
      <div className="relative isolate overflow-hidden rounded-[26px] px-4 py-5 sm:rounded-[34px] sm:px-7 sm:py-7 xl:px-8 xl:py-8">
        <div className="pointer-events-none absolute inset-0 -z-10 bg-[linear-gradient(135deg,var(--hero-glow-a),transparent_38%,var(--hero-glow-b))]" />
        <div className="flex flex-wrap items-center gap-2">
          <Badge>{currentModeLabel}</Badge>
          <Badge className="border-[var(--line)]/80 bg-[var(--surface-1)]/74 text-[var(--muted)]">
            {uiMode === "simple" ? "Simple view" : "Advanced view"}
          </Badge>
        </div>

        <div className="mt-5 grid gap-6 pointer-fine:lg:grid-cols-[minmax(0,1.34fr)_minmax(300px,0.66fr)] lg:items-stretch">
          <div className="min-w-0">
            <h2 id="truepeak-content" tabIndex={-1} className="text-balance text-3xl font-semibold tracking-tight text-[var(--ink)] focus:outline-hidden sm:text-4xl xl:text-[3.45rem] xl:leading-[1.02]">
              Check LUFS and true peak without uploading your audio
            </h2>
            <div className="mt-5 flex flex-col items-center gap-x-4 gap-y-2 sm:flex-row sm:flex-wrap">
              <Button
                type="button"
                size="lg"
                className="min-h-[56px] w-full justify-center text-center shadow-[0_18px_44px_rgba(18,141,129,0.24)] sm:w-auto sm:min-w-[20rem]"
                onClick={onOpenPicker}
              >
                <Plus className="h-4 w-4" aria-hidden="true" />
                Select audio files
              </Button>
              <p className="text-sm text-[var(--muted)]">Free, with no account</p>
            </div>
            <p className="mt-5 max-w-[68ch] text-sm leading-7 text-[var(--muted)] sm:text-base">
              Readings appear as each file finishes.
            </p>
            <ul className="mt-4 grid gap-2 text-xs leading-5 text-[var(--muted)]">
              <SupportNote>Tested against 21 of the 29 published EBU test cases for loudness, loudness range, and true peak</SupportNote>
              <SupportNote>It&apos;s a review aid, not a certified compliance meter</SupportNote>
              <SupportNote>{`Supports ${supportedFormats.join(", ")}`}</SupportNote>
              <SupportNote>
                {telemetryEnabled
                  ? "This site collects usage analytics. They never include audio or results"
                  : "This site collects no usage analytics"}
              </SupportNote>
            </ul>
          </div>

          {/* Dropping files needs a mouse or trackpad, so touch-first devices
              never see this. Hidden in CSS, so it does not flash in the static
              page before the app starts. */}
          <section
            aria-label="Drag and drop area"
            className={cn(
              "pointer-coarse:hidden rounded-[18px] border border-dashed px-4 py-4 transition-[background-color,border-color,box-shadow] duration-200 ease-out sm:rounded-[24px] sm:px-5 sm:py-5",
              isDragging
                ? "border-[color:var(--accent)] bg-[color:var(--accent-soft)] shadow-[0_22px_54px_rgba(18,141,129,0.18)]"
                : "border-[var(--line)]/72 bg-[var(--surface-0)]/22",
            )}
          >
            <div className="inline-flex items-center gap-2 text-[0.6875rem] uppercase tracking-[0.18em] text-[var(--muted)]">
              <Upload className="h-4 w-4 text-[var(--accent)]" aria-hidden="true" />
              Drag and drop
            </div>
            <h3 className="mt-3 text-balance text-2xl font-semibold text-[var(--ink)]">
              Drop files or folders anywhere
            </h3>
            <p className="mt-3 max-w-[60ch] text-sm leading-7 text-[var(--muted)]">
              A whole album folder works too. TruePeak picks out the audio files.
            </p>
          </section>
        </div>

        <div className="mt-5 rounded-[24px] border border-[var(--line)]/70 bg-[var(--surface-1)]/54 p-3 sm:p-4">
          <div className="grid grid-cols-[minmax(0,1fr)] gap-3 md:grid-cols-2 xl:grid-cols-4 xl:items-stretch">
            <StripSection label="View">
              <div className="flex h-full flex-col justify-between gap-4">
                <div className="grid grid-cols-2 gap-2 rounded-[18px] border border-[var(--control-line)] bg-[var(--surface-1)]/78 p-1" role="group" aria-label="Choose view">
                  <ToggleButton active={uiMode === "simple"} onClick={() => onSetUiMode("simple")}>
                    Simple
                  </ToggleButton>
                  <ToggleButton active={uiMode === "advanced"} onClick={() => onSetUiMode("advanced")}>
                    Advanced
                  </ToggleButton>
                </div>
                <p className="text-sm leading-6 text-[var(--muted)]">
                  Simple is one table of files. Advanced adds Compare and Insights.
                </p>
              </div>
            </StripSection>

            <StripSection label="Analysis mode">
              <div className="flex h-full flex-col justify-between gap-4">
                <div className="grid grid-cols-2 gap-2 rounded-[18px] border border-[var(--control-line)] bg-[var(--surface-1)]/78 p-1" role="group" aria-label="Choose analysis mode">
                  <ToggleButton active={analysisMode === "targeted"} onClick={() => onSetAnalysisMode("targeted")}>
                    Targeted
                  </ToggleButton>
                  <ToggleButton active={analysisMode === "measure-only"} onClick={() => onSetAnalysisMode("measure-only")}>
                    Measure only
                  </ToggleButton>
                </div>
                <p className="text-sm leading-6 text-[var(--muted)]">
                  {analysisMode === "targeted"
                    ? "Compares each file with your target and suggests a gain."
                    : "Shows the readings only, with no target or verdict."}
                </p>
              </div>
            </StripSection>

            <StripSection
              label={analysisMode === "targeted" && currentTarget ? "Current preset" : "Mode"}
            >
              {analysisMode === "targeted" && currentTarget ? (
                <div className="flex h-full flex-col justify-between gap-4">
                  <div>
                    <div className="text-base font-semibold text-[var(--ink)]">{currentTarget.label}</div>
                    <div className="mt-1 text-sm text-[var(--muted)]">
                      {formatPresetLufs(currentTarget.loudnessTargetLufs)} / {formatPresetPeakDbtp(currentTarget.truePeakCeilingDbtp)}
                    </div>
                  </div>
                  <Button type="button" size="sm" variant="secondary" className="w-full justify-center" onClick={onOpenPresetLibrary}>
                    <SlidersHorizontal className="h-4 w-4" aria-hidden="true" />
                    Presets
                  </Button>
                </div>
              ) : (
                <div className="flex h-full flex-col justify-between gap-4">
                  <div>
                    <div className="text-base font-semibold text-[var(--ink)]">Measure only</div>
                  </div>
                  <div className="inline-flex items-center gap-2 text-xs uppercase tracking-[0.16em] text-[var(--muted)]">
                    <span className="h-1.5 w-1.5 rounded-full bg-[var(--accent)]" />
                    Target presets are off
                  </div>
                </div>
              )}
            </StripSection>

            <StripSection className="justify-between">
              <div className="flex h-full flex-col justify-between gap-4">
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="h-11 w-full justify-between rounded-[18px] border border-[var(--control-line)] bg-[var(--surface-0)]/58 px-4 text-[var(--ink)]"
                  aria-expanded={advancedOpen}
                  aria-controls={advancedOpen ? advancedPanelId : undefined}
                  onClick={() => setAdvancedOpen((current) => !current)}
                >
                  <span className="inline-flex items-center gap-2">
                    <Settings2 className="h-4 w-4 text-[var(--accent)]" aria-hidden="true" />
                    Advanced options
                  </span>
                  {advancedOpen ? <ChevronUp className="h-4 w-4" aria-hidden="true" /> : <ChevronDown className="h-4 w-4" aria-hidden="true" />}
                </Button>
                <p className="text-sm leading-6 text-[var(--muted)]">
                  How files are decoded, and how many run at once. Auto handles both.
                </p>
              </div>
            </StripSection>
          </div>

          {advancedOpen ? (
            <div id={advancedPanelId} className="tp-enter-soft mt-4 grid gap-3 border-t border-[var(--line)]/70 pt-4 lg:grid-cols-2">
              <StripSection label="Decode path" className="min-h-[140px]">
                <div className="flex h-full flex-col justify-between gap-4">
                  <label htmlFor="decode-preference" className="block text-sm text-[var(--muted)]">
                    <select
                      id="decode-preference"
                      name="decode-preference"
                      aria-label="Choose decode path"
                      value={decodePreference}
                      onChange={(event) => onSetDecodePreference(event.target.value as DecodePreference)}
                      className="h-11 w-full rounded-[18px] border border-[var(--control-line)] bg-[var(--surface-1)] px-3 text-[var(--ink)] focus-visible:outline-hidden transition-[border-color,background-color] duration-200 ease-out focus:border-[var(--accent)] focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
                    >
                      {decodeOptions.map((option) => (
                        <option key={option.id} value={option.id}>
                          {option.label}
                        </option>
                      ))}
                    </select>
                  </label>
                  <div className="text-sm leading-6 text-[var(--muted)]">
                    {decodeOption.description}
                  </div>
                  {connectionSavingStatus !== "normal" ? (
                    <div className="rounded-[16px] border border-[color:var(--warning)]/35 bg-[color:var(--warning-soft)] px-3 py-3 text-sm leading-6 text-[var(--ink)]">
                      <p>
                        {connectionSavingStatus === "save-data" ? "Data Saver is on." : "This connection appears slow."} TruePeak will skip the compatibility decoder (about 10 MB) unless you allow the download.
                      </p>
                      <label className="mt-3 flex min-h-11 cursor-pointer items-center gap-3 font-semibold">
                        <input
                          type="checkbox"
                          checked={compatibilityDecoderAllowed}
                          onChange={(event) => onSetCompatibilityDecoderAllowed(event.target.checked)}
                          className="h-5 w-5 accent-[var(--accent)]"
                        />
                        Allow compatibility decoder
                      </label>
                    </div>
                  ) : null}
                </div>
              </StripSection>

              <StripSection label="Parallel files" className="min-h-[140px]">
                <div className="flex h-full flex-col justify-between gap-4">
                  <label htmlFor="parallel-files" className="block text-sm text-[var(--muted)]">
                    <select
                      id="parallel-files"
                      name="parallel-files"
                      aria-label="Choose how many files analyze at once"
                      value={parallelPreference}
                      onChange={(event) => onSetParallelPreference(event.target.value as ParallelLanesPreference)}
                      className="h-11 w-full rounded-[18px] border border-[var(--control-line)] bg-[var(--surface-1)] px-3 text-[var(--ink)] focus-visible:outline-hidden transition-[border-color,background-color] duration-200 ease-out focus:border-[var(--accent)] focus-visible:ring-2 focus-visible:ring-[var(--accent)]"
                    >
                      {PARALLEL_OPTIONS.map((option) => (
                        <option key={option.id} value={option.id}>
                          {option.label}
                        </option>
                      ))}
                    </select>
                  </label>
                  <div className="text-sm leading-6 text-[var(--muted)]">
                    {parallelPreference === "auto"
                      ? `Auto picks ${resolvedParallelLimit} for this device. Lower it if the tab feels heavy with very large files.`
                      : `Fixed at ${resolvedParallelLimit} at once. Switch back to Auto to match this device's CPU and memory. Very large files can still run alone.`}
                  </div>
                </div>
              </StripSection>
            </div>
          ) : null}
        </div>
      </div>
    </Card>
  );
});
