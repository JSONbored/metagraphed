import { refusalLog } from "./pg-admission.ts";

/** The longest a call waits for a slot. A burst of short reads drains well
 * inside it; past it the caller is better served by a fast refusal. */
export const CALL_WAIT_MS = 2_000;
/** How many calls may wait for each slot, so a flood cannot queue unbounded. */
export const CALL_WAITERS_PER_SLOT = 8;

/**
 * Admission to the native application's internal call slots.
 *
 * A call that finds every slot taken waits for one instead of being refused at
 * once: a page or a script that asks for many things together is ordinary use.
 * A freed slot goes to the waiting route that holds the fewest, the
 * longest-waiting first among equals, so one route's burst never keeps every
 * other route out.
 */
export function createCallAdmission(slots: number, waitMillis: number) {
  let active = 0;
  const held = new Map<string, number>();
  const waiting = new Set<{
    name: string;
    settle(admitted: boolean): void;
  }>();
  const refused = refusalLog("internal-call-refused", slots);
  const holds = (name: string) => held.get(name) ?? 0;
  const take = (name: string) => {
    active += 1;
    held.set(name, holds(name) + 1);
  };
  return {
    /** Take a slot: true at once when one is free, else a promise of whether
     * one came before the wait ended or `signal` aborted. A call that must not
     * wait (`mayWait` false: its own caller holds a slot) is answered at once. */
    admit(
      name: string,
      signal: AbortSignal,
      mayWait: boolean,
    ): boolean | Promise<boolean> {
      if (active < slots) {
        take(name);
        return true;
      }
      if (!mayWait || waiting.size >= slots * CALL_WAITERS_PER_SLOT) {
        refused(name, active, held, "pool");
        return false;
      }
      return new Promise<boolean>((resolve) => {
        const waiter = {
          name,
          settle(admitted: boolean) {
            waiting.delete(waiter);
            clearTimeout(timer);
            signal.removeEventListener("abort", leave);
            if (admitted) take(name);
            resolve(admitted);
          },
        };
        const leave = () => waiter.settle(false);
        const timer = setTimeout(() => {
          refused(name, active, held, "pool");
          leave();
        }, waitMillis);
        signal.addEventListener("abort", leave, { once: true });
        waiting.add(waiter);
      });
    },
    release(name: string) {
      active -= 1;
      if (holds(name) > 1) held.set(name, holds(name) - 1);
      else held.delete(name);
      const [next] = [...waiting].sort((a, b) => holds(a.name) - holds(b.name));
      next?.settle(true);
    },
  };
}
