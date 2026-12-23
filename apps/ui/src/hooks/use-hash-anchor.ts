import { useEffect } from "react";
import { useRouterState } from "@tanstack/react-router";

/** How long a page may keep loading above the section a link opened. */
const SETTLE_MS = 5_000;
const READER_ACTIONS = ["wheel", "touchstart", "pointerdown", "keydown"] as const;

/**
 * Keeps a linked section in view while the content above it loads.
 *
 * These pages read each section when it nears the viewport, so opening
 * `#lending` starts the reads it scrolls past, and the tables that arrive push
 * the section away. This puts it back each time the page grows, until the
 * reader does anything or the page has had time to settle.
 */
export function useHashAnchor(): void {
  const hash = useRouterState({ select: (state) => state.location.hash });

  useEffect(() => {
    if (!hash || typeof ResizeObserver === "undefined") return;
    let height = document.body.scrollHeight;
    const observer = new ResizeObserver(() => {
      if (document.body.scrollHeight === height) return;
      height = document.body.scrollHeight;
      document.getElementById(hash)?.scrollIntoView({ block: "start", behavior: "instant" });
    });
    const stop = () => {
      observer.disconnect();
      window.clearTimeout(timer);
      for (const action of READER_ACTIONS) window.removeEventListener(action, stop);
    };
    const timer = window.setTimeout(stop, SETTLE_MS);
    observer.observe(document.body);
    for (const action of READER_ACTIONS) window.addEventListener(action, stop, { passive: true });
    return stop;
  }, [hash]);
}
