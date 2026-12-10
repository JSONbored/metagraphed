import { useEffect, useState } from "react";

/** How long a search may run before the box says it is slow (#12025). */
export const SLOW_SEARCH_MS = 4_000;

/**
 * True once `active` has stayed true for `afterMs`; false again as soon as it
 * ends. A search box uses it to tell a slow search from a hung one without
 * changing anything for a fast one.
 */
export function useSlowFlag(active: boolean, afterMs: number = SLOW_SEARCH_MS): boolean {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (!active) {
      setSlow(false);
      return;
    }
    const timer = setTimeout(() => setSlow(true), afterMs);
    return () => clearTimeout(timer);
  }, [active, afterMs]);
  return slow;
}
