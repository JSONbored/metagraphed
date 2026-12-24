// What the database holds of each storage item a runtime declares, read from
// the rows themselves: the evidence src/storage-coverage.ts compares with the
// runtime's own metadata.

import type { StorageCoverageStore } from "../storage-coverage.ts";

interface Query {
  query<T = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<T[]>;
}

/** Items the last storage pass read whole, one with no entry included, and
 * those the snapshot lane read in the last day. */
const NAMED_SQL =
  "SELECT i.pallet || '.' || i.item AS item FROM storage_items i JOIN observations o " +
  "ON o.family = 'storage_values' AND i.block_number >= o.block_number " +
  "UNION SELECT pallet || '.' || item FROM storage_observations " +
  "WHERE observed_at > now() - interval '1 day'";

/** The census's fields, in the dimension's spelling: chain-wide values, and
 * (subnet, account) items any subnet holds a row of. */
const FIELDS_SQL =
  'SELECT jsonb_object_keys(c."values") AS field FROM (SELECT "values" FROM chain_values ' +
  "ORDER BY block_number DESC LIMIT 1) c " +
  "UNION SELECT h.name FROM hyperparams h WHERE h.scope = 'storage' AND (" +
  "EXISTS (SELECT 1 FROM chain_params p WHERE p.param = h.id AND p.valid_to IS NULL) OR " +
  "EXISTS (SELECT 1 FROM subnet_values_current s WHERE EXISTS (" +
  "SELECT 1 FROM subnet_account_epochs e WHERE e.netuid = s.netuid AND e.item = h.id)))";

const SUBNETS_SQL =
  "SELECT o.block_number::integer AS block, s.netuid, " +
  'ARRAY(SELECT jsonb_object_keys(s."values")) AS fields ' +
  "FROM observations o CROSS JOIN subnet_values_current s " +
  "WHERE o.family = 'subnet_values' ORDER BY s.netuid";

const RUNTIME_SQL =
  "SELECT spec_version, encode(metadata_gzip, 'base64') AS gzip FROM runtime_metadata " +
  "WHERE network_id = 'finney' ORDER BY block_number DESC LIMIT 1";

/** Recent calls and events kept without what they say. */
const UNDECODED_SQL =
  "WITH head AS (SELECT max(block_number) AS block FROM blocks WHERE network_id = 'finney') " +
  "SELECT DISTINCT 'event ' || k.pallet || '.' || k.name AS name FROM head " +
  "JOIN events e ON e.network_id = 'finney' AND e.block_number > head.block - ? " +
  "JOIN event_kinds k ON k.kind = e.kind WHERE e.args IS NULL " +
  "UNION SELECT DISTINCT 'call ' || coalesce(c.pallet || '.' || c.name, 'unknown') FROM head " +
  "JOIN extrinsics x ON x.network_id = 'finney' AND x.block_number > head.block - ? " +
  "LEFT JOIN calls c ON c.call = x.call WHERE x.call IS NULL OR x.args IS NULL ORDER BY name";

export function createStorageCoverageStore(sources: {
  state: Query;
  chain: Query;
  market: Query;
}): StorageCoverageStore {
  const { state, chain } = sources;
  return Object.freeze({
    async runtime() {
      const [row] = await chain.query<{ spec_version: number; gzip: string }>(
        RUNTIME_SQL,
      );
      return row
        ? {
            spec_version: row.spec_version,
            gzip: Buffer.from(row.gzip, "base64"),
          }
        : null;
    },
    async items() {
      const rows = await state.query<{ item: string }>(NAMED_SQL);
      return rows.map((row) => row.item);
    },
    async fields() {
      const rows = await state.query<{ field: string }>(FIELDS_SQL);
      return rows.map((row) => row.field);
    },
    async subnets() {
      const rows = await state.query<{
        block: number;
        netuid: number;
        fields: string[];
      }>(SUBNETS_SQL);
      return rows.length === 0
        ? null
        : {
            block: rows[0].block,
            fields: new Map(
              rows.map((row) => [row.netuid, new Set(row.fields)]),
            ),
          };
    },
    async filled(tables: readonly string[]) {
      const held = await Promise.all(
        tables.map(async (table) => {
          // Names from the caller's own constant, never from a request.
          const [schema, name] = table.split(".") as [
            keyof typeof sources,
            string,
          ];
          const rows = await sources[schema].query(
            `SELECT 1 AS held FROM ${name} LIMIT 1`,
          );
          return rows.length > 0;
        }),
      );
      return tables.filter((_, index) => held[index]);
    },
    async undecoded(blocks: number) {
      const rows = await chain.query<{ name: string }>(UNDECODED_SQL, [
        blocks,
        blocks,
      ]);
      return rows.map((row) => row.name);
    },
  });
}
