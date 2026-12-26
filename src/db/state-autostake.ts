// An account's autostake state from the state schema (migration 0077's
// state.storage_values), behind src/account-autostake-store.ts.
//
// The producer's storage-state pass reads SubtensorModule's
// AutoStakeDestination ((coldkey, netuid) -> hotkey) and
// AutoStakeDestinationColdkeys ((hotkey, netuid) -> Vec<coldkey>) whole, every
// six hours, into storage_values: each entry's `accounts` are its key's
// account parts, so the account's own entries are found through
// storage_values_accounts (a GIN index) without decoding any other. A value
// is the chain's account rendered as 0x hex, or a list of them; a list of one
// is stored as that account alone.
//
// Each chunk updates storage_items and the open ranges together. Only the
// last chunk advances observations, so both items must match that completed
// pass before an empty result can mean "no autostake".

import { accountIdFromSs58, isFinneySs58Address } from "../finney-ss58.ts";
import { encodeAccountId32 } from "../ss58.ts";
import {
  AUTOSTAKE_COLDKEY_CAP,
  type AutostakeStore,
} from "../account-autostake-store.ts";

interface Query {
  query<T = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<T[]>;
}

const DESTINATION = "AutoStakeDestination";
const COLDKEYS = "AutoStakeDestinationColdkeys";

/** The most entries one account's read returns: one per subnet and map. */
const ROW_CAP = 2048;

const ss58 = (hex: string) =>
  encodeAccountId32(
    Uint8Array.from(Buffer.from(hex.slice(2), "hex")),
  ) as string;

const ACCOUNT_HEX = /^0x[0-9a-f]{64}$/;

/** Read both items and their current entries in one snapshot. The left join
 * keeps a completed map even when this account has no entries in it. */
const READ_SQL =
  "SELECT i.item, i.block_number::text AS block, v.netuid, v.value::text AS value " +
  "FROM storage_items i JOIN observations o ON o.family = 'storage_values' " +
  "AND o.block_number = i.block_number " +
  "LEFT JOIN storage_values v ON v.item = i.id " +
  "AND v.valid_to IS NULL AND v.accounts @> ARRAY[decode(?, 'hex')] " +
  `WHERE i.pallet = 'SubtensorModule' AND i.item IN ('${DESTINATION}', '${COLDKEYS}') ` +
  `ORDER BY i.item, v.netuid LIMIT ${ROW_CAP}`;

type AutostakeStorageRow = {
  item: string;
  block: string;
  netuid: number | null;
  value: string | null;
};

function accountHex(account: string): string {
  if (!isFinneySs58Address(account))
    throw new TypeError("Invalid native autostake account");
  return Buffer.from(accountIdFromSs58(account)!).toString("hex");
}

/** A value the producer wrote out of shape is a broken store, not an entry to
 * skip: the read fails and the loader declines. */
function account(value: unknown): string {
  if (typeof value !== "string" || !ACCOUNT_HEX.test(value))
    throw new TypeError("Invalid native autostake value");
  return ss58(value);
}

export function createStateAutostakeStore(state: Query): AutostakeStore {
  return Object.freeze({
    async read(target: string) {
      const hex = accountHex(target);
      const rows = await state.query<AutostakeStorageRow>(READ_SQL, [hex]);
      const blocks = new Map<string, number>();
      for (const row of rows) blocks.set(row.item, Number(row.block));
      const block = blocks.get(DESTINATION);
      if (block === undefined || block !== blocks.get(COLDKEYS)) return null;
      const entries = rows.filter(
        (row) => row.netuid !== null && row.value !== null,
      );
      return {
        block_number: block,
        destinations: entries
          .filter((row) => row.item === DESTINATION)
          .map((row) => ({
            netuid: Number(row.netuid),
            hotkey: account(JSON.parse(row.value!)),
          })),
        incoming: entries
          .filter((row) => row.item === COLDKEYS)
          .map((row) => {
            // The producer stores a list of one as its only account.
            const value: unknown = JSON.parse(row.value!);
            const coldkeys: unknown[] = Array.isArray(value) ? value : [value];
            return {
              netuid: Number(row.netuid),
              coldkeys: coldkeys.slice(0, AUTOSTAKE_COLDKEY_CAP).map(account),
              coldkey_count: coldkeys.length,
            };
          })
          // The chain keeps an emptied list as an empty Vec: no incoming.
          .filter((row) => row.coldkey_count > 0),
      };
    },
  });
}
