// Which subnet a netuid was, by block. The chain reuses a netuid, and what a
// walk of older blocks reads under it belongs to the subnet that held it at
// that block, so the walk asks this before it posts and the writer holds each
// post to it (src/db/state-history.ts).
//
// state.subnets holds every registration from genesis: the history walk's
// below its floor (migration 0128) and the live lane's since. One is a run of
// rows with one registered_at_block; it ended where its last row closed, or at
// its netuid's next registration where that came first, since the runtime
// prunes a subnet inside the registration that takes its netuid.

import { createHash } from "node:crypto";
import type { StateSyncQuery } from "../state-sync-store.ts";

export interface SubnetRegistration {
  netuid: number;
  /** The block it was registered at, or was first seen at for a subnet the
   * chain began with. */
  from: number;
  /** The block it was removed at, or null while it is registered. */
  to: number | null;
}

export interface SubnetRegistrations {
  /** The newest block the subnets were observed whole at, or -1 before the
   * first: nothing is known of a later one. */
  through: number;
  /** SHA-256 of the list alone. It moves when a subnet comes or goes, and when
   * a past registration is corrected: what was read by an older list is then
   * known by the version it was read with. */
  version: string;
  /** By netuid, oldest first, root among them. */
  registrations: readonly SubnetRegistration[];
}

const REGISTRATIONS =
  "WITH r AS (SELECT netuid, registered_at_block, bool_or(valid_to IS NULL) AS live, " +
  "max(valid_to) AS closed FROM subnets GROUP BY netuid, registered_at_block) " +
  "SELECT netuid, registered_at_block::float8 AS from_block, CASE WHEN NOT live THEN " +
  "LEAST(closed, lead(registered_at_block) OVER (PARTITION BY netuid ORDER BY registered_at_block)) " +
  "END::float8 AS to_block FROM r ORDER BY netuid, registered_at_block";

export async function readSubnetRegistrations(
  state: StateSyncQuery,
): Promise<SubnetRegistrations> {
  const [observed] = await state.query<{ block: number }>(
    "SELECT block_number::float8 AS block FROM observations WHERE family = 'subnets'",
  );
  const rows = await state.query<{
    netuid: number;
    from_block: number;
    to_block: number | null;
  }>(REGISTRATIONS);
  const registrations = rows.map((row) => ({
    netuid: row.netuid,
    from: row.from_block,
    to: row.to_block,
  }));
  return {
    through: observed ? observed.block : -1,
    version: createHash("sha256")
      .update(JSON.stringify(registrations))
      .digest("hex"),
    registrations,
  };
}

/** The registration a netuid was under at a block, or null where it was no
 * subnet. */
export const registrationAt = (
  { registrations }: SubnetRegistrations,
  netuid: number,
  block: number,
): SubnetRegistration | null =>
  registrations.findLast(
    (row) =>
      row.netuid === netuid &&
      row.from <= block &&
      (row.to === null || block < row.to),
  ) ?? null;
