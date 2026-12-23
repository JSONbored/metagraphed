// PostgreSQL implementation of the evm-associations store (#13165): one
// bounded read of an EVM key's validity ranges in state.evm_associations
// (ADR 0029 phase 5, migration 0095), the producer's complete reads of
// SubtensorModule.AssociatedEvmAddress, through the evm_association_rows view
// that carries the time of the read each range was first observed at. Handed
// the read-only `state_views` source, whose search_path is the schema.
//
// Every range is served, newest first: a closed range is an association the
// key held and no longer does, which is the history an auditor asks for.
// `current` says which ranges are still held, so the address mapping answers
// from storage only with an association the chain holds now.
import { completeFrom } from "./db/history-served.ts";
import type { EvmAssociationsStore } from "./evm-associations-store.ts";
import { ss58FromKeyHex } from "./state-account-keys.ts";

interface Query {
  query<T = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<T[]>;
}

/** The hard row bound: one key's association history is small (one row per
 * re-association per (netuid, uid)), so one read is capped well above any
 * plausible depth. */
export const EVM_ASSOCIATIONS_ROW_CAP = 256;

/** The caller-side identity bound: the same H160 shape the route enforces,
 * lowercased by the caller before the read. */
const H160_LOWER_PATTERN = /^0x[0-9a-f]{40}$/;

/** The row the SELECT below produces, named so the read is drift-covered. */
type EvmAssociationRow = {
  hotkey: string | null;
  netuid: number;
  uid: number;
  /** bigint block height, crossed as text. */
  associated_at: string;
  /** The epoch-ms of the read the range was first observed at, as text;
   * null when the chain core holds no time for that block. */
  captured_at: string | null;
  current: boolean;
};

// Ranges that touch under one association are one entry: a walk of older
// blocks ends where the live rows begin, whether or not anything changed there.
const ASSOCIATION = "PARTITION BY netuid, uid, associated_block, hotkey";
const EVM_ASSOCIATIONS_SQL =
  "SELECT encode(hotkey, 'hex') AS hotkey, netuid, uid, " +
  "associated_block::text AS associated_at, " +
  "(extract(epoch FROM min(valid_from_at)) * 1000)::bigint::text AS captured_at, " +
  "bool_or(valid_to IS NULL) AS current FROM (" +
  `SELECT *, count(*) FILTER (WHERE begins) OVER (${ASSOCIATION} ORDER BY valid_from) AS run FROM (` +
  `SELECT *, lag(valid_to) OVER (${ASSOCIATION} ORDER BY valid_from) IS DISTINCT FROM valid_from AS begins ` +
  "FROM evm_association_rows WHERE evm_key = decode(?, 'hex') " +
  `AND (valid_to IS NULL OR valid_to > ${completeFrom("evm-associations")})) r) runs ` +
  "GROUP BY netuid, uid, associated_block, hotkey, run " +
  `ORDER BY min(valid_from) DESC, netuid, uid LIMIT ${EVM_ASSOCIATIONS_ROW_CAP}`;

export function createPgEvmAssociationsStore(database: {
  read: Query;
}): EvmAssociationsStore {
  return {
    async byH160(h160: string) {
      // Same identity bound the route enforces (a 20-byte 0x hex address,
      // lowercased); a store must not widen it into a scan nothing can have
      // asked for.
      if (typeof h160 !== "string" || !H160_LOWER_PATTERN.test(h160))
        throw new TypeError("Invalid native evm association identity");
      const rows = await database.read.query<EvmAssociationRow>(
        EVM_ASSOCIATIONS_SQL,
        [h160.slice(2)],
      );
      return rows.map(({ hotkey, ...row }) => ({
        ss58: ss58FromKeyHex(hotkey),
        ...row,
      }));
    },
  };
}
