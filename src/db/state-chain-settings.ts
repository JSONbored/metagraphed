// SubtensorModule's settings from the state schema (migrations 0070 and
// 0073), behind src/chain-settings-store.ts.
//
// The producer's census reads every item keyed by one subnet into that
// subnet's record (subnet_values_current) and every plain scalar into the
// change log chain_params. Both hold only what the chain holds: an item with
// no stored value has no entry, and the runtime's default answers for it.

import type { ChainSettingsStore } from "../chain-settings-store.ts";

interface Query {
  query<T = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<T[]>;
}

/** The left join keeps a completed pass that holds none of the names. */
const NETWORK_SQL =
  "SELECT o.block_number::text AS block, h.name, p.value::text AS value " +
  "FROM observations o LEFT JOIN (chain_params p JOIN hyperparams h " +
  "ON h.id = p.param AND h.scope = 'storage' AND h.name = ANY(?::text[])) " +
  "ON p.valid_to IS NULL WHERE o.family = 'chain_params'";

export function createStateChainSettingsStore(
  state: Query,
): ChainSettingsStore {
  return Object.freeze({
    async subnet(netuid: number) {
      if (!Number.isInteger(netuid) || netuid < 0 || netuid > 65535)
        throw new TypeError("Invalid native chain settings identity");
      const [row] = await state.query<{
        block: string;
        values: Record<string, unknown>;
      }>(
        'SELECT block_number::text AS block, "values" ' +
          "FROM subnet_values_current WHERE netuid = ?",
        [netuid],
      );
      return row
        ? { block_number: Number(row.block), values: row.values }
        : null;
    },
    async network(names: readonly string[]) {
      const rows = await state.query<{
        block: string;
        name: string | null;
        value: string | null;
      }>(NETWORK_SQL, [[...names]]);
      if (!rows[0]) return null;
      return {
        block_number: Number(rows[0].block),
        values: Object.fromEntries(
          rows
            .filter((row) => row.name !== null)
            .map((row) => [row.name, row.value]),
        ),
      };
    },
  });
}
