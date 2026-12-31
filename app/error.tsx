"use client";

import { useEffect } from "react";
import { TruePeakLogo } from "@/components/truepeak-logo";
import { Button } from "@/components/ui/button";

// Styled recovery screen for uncaught render errors. Without it, a crash in
// the client tree drops the user onto Next's bare default error page with no
// way back into the session.
export default function ErrorPage({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    console.error(error);
  }, [error]);

  return (
    <main className="tp-min-h-viewport mx-auto flex w-full max-w-[2048px] items-center justify-center px-4 py-6 sm:px-6 xl:px-10 2xl:px-12">
      {/* The workbench that this screen replaces also rendered the title. */}
      <title>TruePeak</title>
      <div className="w-full max-w-[520px] rounded-[28px] border border-[var(--line)] bg-[var(--surface-1)] px-6 py-6 shadow-[var(--shadow-elevated)]">
        <h1 className="sr-only">TruePeak stopped working</h1>
        <TruePeakLogo size="sm" subtitle="TruePeak stopped working" />
        <p className="mt-4 text-sm leading-6 text-[var(--muted)]">
          TruePeak stopped because of an unexpected error. Try again first. If that
          doesn&apos;t help, reload the page. Finished results come back if this browser
          could save them. Files still being analyzed have to be added again.
        </p>
        <div className="mt-5 flex flex-wrap gap-2">
          <Button type="button" size="sm" onClick={reset}>
            Try again
          </Button>
          <Button type="button" size="sm" variant="secondary" onClick={() => window.location.reload()}>
            Reload the page
          </Button>
        </div>
      </div>
    </main>
  );
}
