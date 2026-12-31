"use client";

import { useEffect, useState } from "react";

// Longer than every exit transition in globals.css (200 ms at most).
const EXIT_MS = 300;

// Keeps an overlay mounted after `open` flips false so its exit transition can
// play, then unmounts it. A timer and not transitionend: that event never comes
// when nothing is left to move (closed before the first frame), and a late one
// from the entrance, or an early one from a shortened exit, would cut the exit
// off. The overlay must be inert and let clicks through while `exiting`, so the
// last few milliseconds cost nothing. Reopening while exiting cancels the timer
// and reuses the same DOM, so there is never a second mount.
export function useExitPresence(open: boolean) {
  const [mounted, setMounted] = useState(open);
  if (open && !mounted) {
    setMounted(true);
  }
  const exiting = mounted && !open;

  useEffect(() => {
    if (!exiting) {
      return;
    }
    const timer = window.setTimeout(() => setMounted(false), EXIT_MS);
    return () => window.clearTimeout(timer);
  }, [exiting]);

  return { mounted, exiting };
}
