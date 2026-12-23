// A chain core that holds the named NetworkAdded events, for the state-sync
// writer's registration rule (src/db/state-registrations.ts), over whatever
// else the test's own chain source answers.
import type { StateSyncQuery } from "../../src/state-sync-store.ts";

/** `added` is [netuid, block] pairs. */
export const withRegistrations = (
  chain: StateSyncQuery,
  added: readonly (readonly [number, number])[],
): StateSyncQuery => ({
  async query<T>(text: string, values: unknown[] = []) {
    if (text.includes("AS covered")) return [{ covered: 1 }] as T[];
    if (!text.includes("'NetworkAdded'") || !text.includes("w(block)"))
      return chain.query<T>(text, values);
    const asked = values[0] as string[];
    return added
      .filter(([, block]) => asked.includes(String(block)))
      .map(([netuid, block]) => ({
        block: String(block),
        args: [netuid, 1],
      })) as T[];
  },
});
