"use client";

import { useId, useRef } from "react";
import { AlertTriangle } from "lucide-react";
import { useExitPresence } from "@/hooks/use-exit-presence";
import { useModalFocus } from "@/hooks/use-modal-focus";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

interface ConfirmDialogProps {
  open: boolean;
  title: string;
  description: string;
  confirmLabel: string;
  onConfirm: () => void;
  onClose: () => void;
}

export function ConfirmDialog({
  open,
  title,
  description,
  confirmLabel,
  onConfirm,
  onClose,
}: ConfirmDialogProps) {
  const titleId = useId();
  const descriptionId = useId();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const cancelButtonRef = useRef<HTMLButtonElement | null>(null);

  useModalFocus({
    open,
    panelRef,
    containerRef,
    onClose,
    // The safe action gets initial focus so Enter cannot destroy anything.
    getInitialFocus: () => cancelButtonRef.current,
  });
  // The modal layer is released when `open` flips false (useModalFocus is
  // keyed on it); the inert panel only stays mounted for its exit transition.
  const { mounted, exiting } = useExitPresence(open);

  if (!mounted) {
    return null;
  }

  return (
    <div
      ref={containerRef}
      className={cn(
        "fixed inset-0 z-[70] flex items-center justify-center overflow-y-auto px-4 pt-[max(1.5rem,env(safe-area-inset-top))] pb-[max(1.5rem,env(safe-area-inset-bottom))] sm:px-6 [@media(max-height:640px)]:items-start",
        exiting && "pointer-events-none",
      )}
      aria-hidden={false}
    >
      <div
        aria-hidden="true"
        className={cn(
          exiting ? "tp-fade-out" : "tp-fade-in",
          "absolute inset-0 touch-none overscroll-contain bg-black/62 backdrop-blur-sm",
        )}
        onClick={onClose}
      />
      <div
        ref={panelRef}
        role="alertdialog"
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={descriptionId}
        tabIndex={-1}
        inert={exiting}
        className={cn(
          exiting ? "tp-dialog-out" : "tp-dialog-in",
          "relative z-10 max-h-[calc(100dvh_-_env(safe-area-inset-top)_-_env(safe-area-inset-bottom)_-_3rem)] w-full max-w-[460px] overflow-y-auto rounded-[28px] border border-[var(--line)] bg-[var(--surface-1)] p-5 shadow-[var(--shadow-elevated)] focus:outline-none sm:p-6",
        )}
      >
        <div className="flex items-start gap-4">
          <div
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full border tone-danger"
            aria-hidden="true"
          >
            <AlertTriangle className="h-5 w-5" />
          </div>
          <div className="min-w-0">
            <h2 id={titleId} className="wrap-anywhere text-xl font-semibold text-[var(--ink)]">
              {title}
            </h2>
            <p id={descriptionId} className="mt-2 text-sm leading-6 text-[var(--muted)]">
              {description}
            </p>
          </div>
        </div>
        {/* Mobile stacks vertically in DOM/tab order (Cancel, then Confirm)
            rather than reversing visual order with flex-col-reverse, which
            previously put Confirm above Cancel while Tab still visited
            Cancel first (UX-028). */}
        <div className="mt-6 flex flex-col gap-2 sm:flex-row sm:justify-end">
          <Button ref={cancelButtonRef} type="button" size="sm" variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="button"
            size="sm"
            variant="danger"
            onClick={() => {
              onConfirm();
              onClose();
            }}
          >
            {confirmLabel}
          </Button>
        </div>
      </div>
    </div>
  );
}
