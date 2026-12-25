// An account's raw storage entries from the state schema, behind
// src/account-storage-store.ts.
//
// Balances.Holds and Balances.Freezes are in storage_values (migration 0077),
// found through the entry's `accounts` index. As in state-autostake.ts, an
// item counts as read only when its block is the completed pass's, so an
// account with no entry is a measured absence. Each item answers for itself.
//
// Proxy.Announcements is in storage_entries (migration 0095), keyed by the
// delegate that announced, with the account it will act for inside the value:
// both are looked up through that table's containment indexes.

import type {
  AccountStorageStore,
  BalanceReasonsRead,
} from "../account-storage-store.ts";
import { finneyKeyHex } from "../state-account-keys.ts";

interface Query {
  query<T = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<T[]>;
}

const HOLDS_SQL =
  "SELECT i.item, i.block_number::text AS block, v.value " +
  "FROM storage_items i JOIN observations o ON o.family = 'storage_values' " +
  "AND o.block_number = i.block_number " +
  "LEFT JOIN storage_values v ON v.item = i.id " +
  "AND v.valid_to IS NULL AND v.accounts @> ARRAY[decode(?, 'hex')] " +
  "WHERE i.pallet = 'Balances' AND i.item IN ('Holds', 'Freezes')";

/** The most delegates one read returns: a runtime caps a delegate's own
 * announcements, and nothing caps how many delegates announce for one
 * account. */
export const ANNOUNCEMENT_ENTRY_CAP = 256;

const ANNOUNCEMENTS_SQL =
  "SELECT o.block_number::text AS block, e.key, e.value " +
  "FROM storage_observations o LEFT JOIN storage_entries e " +
  "ON e.pallet = o.pallet AND e.item = o.item AND e.valid_to IS NULL " +
  "AND (e.key @> ?::jsonb OR e.value @> ?::jsonb) " +
  "WHERE o.pallet = 'Proxy' AND o.item = 'Announcements' " +
  `ORDER BY e.key_suffix LIMIT ${ANNOUNCEMENT_ENTRY_CAP}`;

export function createStateAccountStorageStore(
  state: Query,
): AccountStorageStore {
  const identity = (ss58: string) => {
    const key = finneyKeyHex(ss58);
    if (key === null)
      throw new TypeError("Invalid native account storage identity");
    return key;
  };
  return Object.freeze({
    async holds(ss58: string) {
      const rows = await state.query<{
        item: string;
        block: string;
        value: unknown;
      }>(HOLDS_SQL, [identity(ss58)]);
      const item = (name: string): BalanceReasonsRead | null => {
        const row = rows.find((candidate) => candidate.item === name);
        return row
          ? { block_number: Number(row.block), value: row.value }
          : null;
      };
      return { holds: item("Holds"), freezes: item("Freezes") };
    },
    async announcements(ss58: string) {
      identity(ss58);
      const rows = await state.query<{
        block: string;
        key: unknown;
        value: unknown;
      }>(ANNOUNCEMENTS_SQL, [
        JSON.stringify([ss58]),
        JSON.stringify([[{ real: ss58 }]]),
      ]);
      if (!rows[0]) return null;
      return {
        block_number: Number(rows[0].block),
        entries: rows
          .filter((row) => row.key !== null)
          .map(({ key, value }) => ({ key, value })),
      };
    },
  });
}
