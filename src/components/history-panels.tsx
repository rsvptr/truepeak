"use client";

import { History, Trash2 } from "lucide-react";
import { complianceScreenName, complianceStateFromLabel } from "@/audio/compliance";
import type { RecentSessionEntry } from "@/types/audio";
import {
  formatIntegratedLufs,
  formatPeakDbtp,
  formatTimestamp,
} from "@/lib/format";
import { complianceToneClass } from "@/lib/status-tone";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";

const numberFormatter = new Intl.NumberFormat("en-GB");
const COMPACT_LIMIT = 4;

const NEUTRAL_BADGE = "border-[var(--line)] bg-[var(--surface-0)] text-[var(--muted)]";

/** Entries store the label only, and an old one may hold a label no longer in use. */
function verdictToneClass(label: string) {
  const state = complianceStateFromLabel(label);
  return state ? complianceToneClass(state) : NEUTRAL_BADGE;
}

/** The screen name for a stored label. One this version never wrote shows as stored. */
function verdictName(label: string) {
  const state = complianceStateFromLabel(label);
  return state ? complianceScreenName(state) : label;
}

export function RecentSessionsPanel({
  recentSessions,
  compact = false,
  onClear,
  className,
}: {
  recentSessions: RecentSessionEntry[];
  compact?: boolean;
  onClear?: () => void;
  className?: string;
}) {
  const shownSessions = compact ? recentSessions.slice(0, COMPACT_LIMIT) : recentSessions;
  const hiddenCount = recentSessions.length - shownSessions.length;
  return (
    <Card className={cn("@container h-full min-h-[260px] p-5 sm:p-6", className)}>
      <div className="flex flex-col gap-4 lg:@[44rem]:flex-row lg:@[44rem]:items-start lg:@[44rem]:justify-between">
        <div>
          <h2 className="text-2xl font-semibold text-[var(--ink)]">
            Saved summaries
          </h2>
          <p className="mt-2 max-w-2xl text-sm leading-6 text-[var(--muted)]">
            To see a timeline again, add the file again.
          </p>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <Badge>{numberFormatter.format(recentSessions.length)} saved</Badge>
          {onClear ? (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={onClear}
              disabled={!recentSessions.length}
            >
              <Trash2 className="h-4 w-4" />
              Clear saved history
            </Button>
          ) : null}
        </div>
      </div>

      {recentSessions.length ? (
        <div
          className={cn(
            "mt-5 grid gap-3",
            compact ? "lg:grid-cols-2" : "lg:grid-cols-2 2xl:grid-cols-3",
          )}
        >
          {shownSessions.map((session) => (
            <div
              key={`${session.id}-${session.analyzedAt}`}
              className="rounded-[22px] border border-[var(--line)] bg-[var(--surface-1)] p-4"
            >
              <div className="wrap-anywhere text-sm font-semibold leading-6 text-[var(--ink)]">
                {session.fileName}
              </div>
              <div className="mt-2 flex flex-wrap items-center gap-2">
                {session.analysisMode === "measure-only" ? (
                  <Badge>Measure only</Badge>
                ) : session.targetLabel ? (
                  <Badge>{session.targetLabel}</Badge>
                ) : (
                  <Badge className="tone-warning">Target not recorded</Badge>
                )}
                {session.provenanceKind === "unverified-import" ? (
                  <Badge className="tone-warning">Unverified import</Badge>
                ) : null}
                {session.recordTrust === "legacy-unknown" ? (
                  <Badge className="tone-warning">Saved by an older version</Badge>
                ) : null}
                {session.complianceLabel ? (
                  <Badge className={verdictToneClass(session.complianceLabel)}>
                    {verdictName(session.complianceLabel)}
                  </Badge>
                ) : null}
                {session.incomplete ? <Badge className="tone-warning">Incomplete</Badge> : null}
                {session.integratedValid === false ? (
                  <Badge className="tone-warning">Integrated unavailable</Badge>
                ) : null}
                {session.loudnessRangeValid === false ? (
                  <Badge className="tone-warning">LRA unavailable</Badge>
                ) : session.loudnessRangeUnstable === true ? (
                  <Badge className={NEUTRAL_BADGE}>LRA unstable</Badge>
                ) : null}
              </div>
              <div className="mt-4 grid grid-cols-2 gap-3 text-sm tabular-nums">
                <div>
                  <div className="text-[0.6875rem] uppercase tracking-[0.18em] text-[var(--muted)]">
                    Integrated
                  </div>
                  <div className="mt-1 font-semibold text-[var(--ink)]">
                    {formatIntegratedLufs(session)}
                  </div>
                </div>
                <div>
                  <div className="text-[0.6875rem] uppercase tracking-[0.18em] text-[var(--muted)]">
                    True peak
                  </div>
                  <div className="mt-1 font-semibold text-[var(--ink)]">
                    {formatPeakDbtp(session.truePeakDbtp)}
                  </div>
                </div>
              </div>
              <div className="mt-4 flex min-w-0 flex-wrap items-center gap-2 text-[0.6875rem] uppercase tracking-[0.18em] text-[var(--muted)]">
                <span className="min-w-0 break-words">{session.channelLayoutName}</span>
                <span className="min-w-0 break-words">{session.decoderLabel}</span>
              </div>
              <div className="mt-4 text-xs text-[var(--muted)]">
                {formatTimestamp(session.analyzedAt)} at {numberFormatter.format(session.sampleRate)} Hz
              </div>
            </div>
          ))}
          {hiddenCount > 0 ? (
            <div className="col-span-full flex items-center justify-center rounded-[22px] border border-dashed border-[var(--line)] bg-[var(--surface-1)]/60 p-4 text-sm text-[var(--muted)]">
              +{numberFormatter.format(hiddenCount)} more saved {hiddenCount === 1 ? "summary" : "summaries"} not shown
            </div>
          ) : null}
        </div>
      ) : (
        <div className="mt-5 rounded-[22px] border border-dashed border-[var(--line)] bg-[var(--surface-1)] p-6 text-sm leading-6 text-[var(--muted)]">
          No saved summaries yet. Finished files appear here.
        </div>
      )}
    </Card>
  );
}

export function HistoryPreferenceCard({
  historyEnabled,
  recentCount,
  onToggle,
  onClear,
  className,
}: {
  historyEnabled: boolean;
  recentCount: number;
  onToggle: () => void;
  onClear: () => void;
  className?: string;
}) {
  return (
    <Card className={cn("@container h-full min-h-[260px] p-5 sm:p-6", className)}>
      <div className="flex flex-col gap-4 lg:@[30rem]:flex-row lg:@[30rem]:items-start lg:@[30rem]:justify-between">
        <div>
          <h2 className="text-2xl font-semibold text-[var(--ink)]">
            Saved history
          </h2>
          <p className="mt-2 max-w-2xl text-sm leading-6 text-[var(--muted)]">
            Keeps a short summary of your last 20 finished files in this browser. Full results are kept separately until you choose Clear session.
          </p>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <Badge className={historyEnabled ? "tone-success" : "border-[var(--line)] bg-[var(--surface-1)] text-[var(--muted)]"}>
            {historyEnabled ? "History on" : "History off"}
          </Badge>
          {recentCount > 0 ? (
            <Badge className="border-[var(--line)] bg-[var(--surface-1)] text-[var(--muted)]">
              {numberFormatter.format(recentCount)} saved
            </Badge>
          ) : null}
        </div>
      </div>

      <div className="mt-5 flex flex-wrap items-center gap-2">
        <Button type="button" size="sm" variant={historyEnabled ? "secondary" : "primary"} onClick={onToggle}>
          <History className="h-4 w-4" />
          {historyEnabled ? "Turn history off" : "Turn history on"}
        </Button>
        {recentCount > 0 ? (
          <Button type="button" size="sm" variant="ghost" onClick={onClear}>
            <Trash2 className="h-4 w-4" />
            Clear saved history
          </Button>
        ) : null}
      </div>

      {!historyEnabled && recentCount > 0 ? (
        <div className="mt-4 rounded-[20px] border border-[var(--line)] bg-[var(--surface-1)] px-4 py-3 text-sm leading-6 text-[var(--muted)]">
          History is off, so nothing new is added. Summaries you already saved stay until you clear them.
        </div>
      ) : null}
    </Card>
  );
}
