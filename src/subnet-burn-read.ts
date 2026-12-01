import type { UntypedRowQuerier } from "./read-store.ts";

/** The latest burn price of every subnet, for the ranking inputs. */
export async function readLatestSubnetBurns(
  db: UntypedRowQuerier,
): Promise<Record<string, unknown>[]> {
  return db.query(`SELECT netuid, burn_tao FROM (
      SELECT netuid, burn_tao,
        ROW_NUMBER() OVER (PARTITION BY netuid ORDER BY observed_at DESC) AS rn
      FROM subnet_burn_history
    ) WHERE rn = 1`);
}
