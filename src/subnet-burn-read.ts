import type { UntypedRowQuerier } from "./read-store.ts";
import { selectedSubnetStateStore } from "./subnet-state-store.ts";

/** The latest burn price of every subnet, for the ranking inputs: the state
 * schema's metagraph once the producer has observed it, the app table until
 * then. */
export async function readLatestSubnetBurns(
  db: UntypedRowQuerier | null | undefined,
  env?: unknown,
): Promise<Record<string, unknown>[]> {
  const held = await selectedSubnetStateStore(env)?.latestBurns();
  if (held) return held;
  if (!db) return [];
  return db.query(`SELECT netuid, burn_tao FROM (
      SELECT netuid, burn_tao,
        ROW_NUMBER() OVER (PARTITION BY netuid ORDER BY observed_at DESC) AS rn
      FROM subnet_burn_history
    ) WHERE rn = 1`);
}
