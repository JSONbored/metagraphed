// One subnet's SubtensorModule.MinerCollateral entries from the state schema
// (migration 0077's storage_values), behind src/subnet-collateral-store.ts.
//
// The item is keyed (netuid, hotkey, coldkey): `netuid` finds a subnet's
// entries through storage_values_netuid and `accounts` holds the two keys in
// key order. As in state-autostake.ts, the item counts as read only when its
// block is the completed pass's. The count and the total are the whole
// subnet's; the rows are its largest locks.

import type {
  CollateralEntry,
  SubnetCollateralStore,
} from "../subnet-collateral-store.ts";
import { ss58FromKeyHex } from "../state-account-keys.ts";

interface Query {
  query<T = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<T[]>;
}

/** The most locks one read returns: well over a subnet's 256 UIDs, since a
 * lock outlives its registration. */
export const SUBNET_COLLATERAL_ROW_CAP = 1024;

const READ_SQL =
  "SELECT i.block_number::text AS block, e.* " +
  "FROM storage_items i JOIN observations o ON o.family = 'storage_values' " +
  "AND o.block_number = i.block_number LEFT JOIN LATERAL (" +
  "SELECT encode(v.accounts[1], 'hex') AS hotkey, encode(v.accounts[2], 'hex') AS coldkey, " +
  "v.value->>'locked' AS locked, v.value->>'min_locked' AS min_locked, " +
  "v.value->>'earned' AS earned, v.value->'drain_ratio'->>'bits' AS drain_ratio, " +
  "count(*) OVER ()::text AS entry_count, " +
  "(sum((v.value->>'locked')::numeric) OVER ())::text AS total_locked " +
  "FROM storage_values v WHERE v.item = i.id AND v.valid_to IS NULL AND v.netuid = ? " +
  "ORDER BY (v.value->>'locked')::numeric DESC, v.key " +
  `LIMIT ${SUBNET_COLLATERAL_ROW_CAP}) e ON true ` +
  "WHERE i.pallet = 'SubtensorModule' AND i.item = 'MinerCollateral'";

type LockRow = { [K in keyof CollateralEntry]: string | null } & {
  block: string;
  entry_count: string | null;
  total_locked: string | null;
};

const amount = (value: string | null): string => {
  if (value === null || !/^\d+$/.test(value))
    throw new TypeError("Invalid native subnet collateral value");
  return value;
};
const account = (hex: string | null): string => {
  const ss58 = ss58FromKeyHex(hex);
  if (ss58 === null)
    throw new TypeError("Invalid native subnet collateral account");
  return ss58;
};

export function createStateSubnetCollateralStore(
  state: Query,
): SubnetCollateralStore {
  return Object.freeze({
    async read(netuid: number) {
      if (!Number.isInteger(netuid) || netuid < 0 || netuid > 65535)
        throw new TypeError("Invalid native subnet collateral identity");
      const rows = await state.query<LockRow>(READ_SQL, [netuid]);
      const first = rows[0];
      if (!first) return null;
      // A lateral join with nothing to join is one row of nulls.
      const held = first.entry_count === null ? [] : rows;
      return {
        block_number: Number(first.block),
        entry_count: Number(first.entry_count ?? 0),
        total_locked: first.total_locked ?? "0",
        entries: held.map((row) => ({
          hotkey: account(row.hotkey),
          coldkey: account(row.coldkey),
          locked: amount(row.locked),
          min_locked: amount(row.min_locked),
          earned: amount(row.earned),
          drain_ratio: amount(row.drain_ratio),
        })),
      };
    },
  });
}
