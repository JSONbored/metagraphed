// PostgreSQL store for each runtime's metadata and its comparison (migration
// 0149). It is handed the `chain` source, whose search_path is the schema, so
// its own tables are named unqualified. Mainnet only: the timeline is.

import type { RuntimeMetadataSync } from "../schemas-src/runtime-metadata-sync.ts";
import type {
  RuntimeChange,
  RuntimeChangeCounts,
} from "../schemas-src/routes/runtime-versions.ts";
import type { GithubRelease } from "../schemas-src/shared.ts";
import { recordOrNull } from "./read-store.ts";
import type { RuntimeTransition } from "./runtime-versions.ts";

interface Query {
  query<T = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<T[]>;
}
export interface RuntimeMetadataDatabase {
  transaction<T>(callback: (tx: Query) => Promise<T>): Promise<T>;
  read: Query;
}

/** Which blocks' metadata are stored, and what each was compared with. */
export interface StoredRuntime {
  spec_version: number;
  block_number: number;
  block_hash: string;
  metadata_sha256: string;
  metadata_bytes: number;
  compared_block: number | null;
  comparison_version: number | null;
  summary: RuntimeChangeSummary | null;
}
export interface RuntimeChangeSummary {
  counts: RuntimeChangeCounts;
  pallets: string[];
}
/** One upgrade as the chain core records it. */
export interface RuntimeUpgradeBlock {
  spec_version: number;
  block_number: number;
  block_hash: string;
}

const NETWORK = "finney";

/** (network): every stored runtime whose block the chain core still records
 * with the same hash and spec version. A row the chain no longer agrees with
 * is not returned, so it is asked for again. */
export const STORED_RUNTIMES_SQL =
  "SELECT r.spec_version, r.block_number::integer AS block_number, '0x' || encode(r.block_hash, 'hex') AS block_hash, " +
  "encode(r.metadata_sha256, 'hex') AS metadata_sha256, r.metadata_bytes, " +
  "r.compared_block::integer AS compared_block, r.comparison_version, r.summary " +
  "FROM chain.runtime_metadata r JOIN chain.blocks b ON b.network_id = r.network_id " +
  "AND b.block_number = r.block_number AND b.block_hash = r.block_hash " +
  "AND b.spec_version = r.spec_version WHERE r.network_id = ? ORDER BY r.block_number";

/** (network, comma-separated block numbers): each block's identity. */
export const UPGRADE_BLOCKS_SQL =
  "SELECT spec_version, block_number::integer AS block_number, '0x' || encode(block_hash, 'hex') AS block_hash " +
  "FROM chain.blocks WHERE network_id = ? " +
  "AND block_number = ANY(string_to_array(?, ',')::bigint[]) ORDER BY block_number";

/** (network, block): one stored comparison. */
export const RUNTIME_CHANGES_SQL =
  "SELECT changes FROM chain.runtime_metadata WHERE network_id = ? AND block_number = ?";

/** Releases by spec version, in the order they were published. */
export const RUNTIME_RELEASES_SQL =
  "SELECT spec_version, tag, name, url, chain.epoch_ms(published_at) AS published_at, prerelease " +
  "FROM chain.runtime_releases ORDER BY published_at, tag";

export type RuntimeMetadataWrite = "written" | "same" | "conflict";

export interface RuntimeMetadataStore {
  stored(): Promise<StoredRuntime[]>;
  upgradeBlocks(
    transitions: readonly RuntimeTransition[],
  ): Promise<RuntimeUpgradeBlock[]>;
  write(
    row: RuntimeMetadataSync,
    gzip: Uint8Array,
    bytes: number,
  ): Promise<RuntimeMetadataWrite>;
  gzip(block: number): Promise<Uint8Array | null>;
  saveComparison(
    block: number,
    comparedBlock: number,
    version: number,
    changes: readonly RuntimeChange[],
    summary: RuntimeChangeSummary,
  ): Promise<void>;
  recordReleases(
    releases: readonly (GithubRelease & { spec_version: number })[],
  ): Promise<number>;
}

export function createPgRuntimeMetadataStore(
  database: RuntimeMetadataDatabase,
): RuntimeMetadataStore {
  const { read } = database;
  return Object.freeze({
    stored: () => read.query<StoredRuntime>(STORED_RUNTIMES_SQL, [NETWORK]),
    upgradeBlocks: (transitions: readonly RuntimeTransition[]) =>
      read.query<RuntimeUpgradeBlock>(UPGRADE_BLOCKS_SQL, [
        NETWORK,
        transitions.map((t) => t.block_number).join(","),
      ]),
    write: (row: RuntimeMetadataSync, gzip: Uint8Array, bytes: number) =>
      database.transaction(async (tx) => {
        const key = [NETWORK, row.block_number];
        const hash = row.block_hash.slice(2);
        // Metadata of a block the chain has since replaced describes nothing.
        await tx.query(
          "DELETE FROM runtime_metadata WHERE network_id = ? AND block_number = ? " +
            "AND block_hash <> decode(?, 'hex')",
          [...key, hash],
        );
        const inserted = await tx.query(
          "INSERT INTO runtime_metadata (network_id, block_number, block_hash, spec_version, " +
            "metadata_sha256, metadata_bytes, metadata_gzip) " +
            "VALUES (?, ?, decode(?, 'hex'), ?, decode(?, 'hex'), ?, decode(?, 'base64')) " +
            "ON CONFLICT (network_id, block_number) DO NOTHING RETURNING 1",
          [
            ...key,
            hash,
            row.spec_version,
            row.metadata_sha256,
            bytes,
            Buffer.from(gzip).toString("base64"),
          ],
        );
        if (inserted.length > 0) return "written" as const;
        const same = await tx.query(
          "SELECT 1 FROM runtime_metadata WHERE network_id = ? AND block_number = ? " +
            "AND spec_version = ? AND metadata_sha256 = decode(?, 'hex')",
          [...key, row.spec_version, row.metadata_sha256],
        );
        return same.length > 0 ? ("same" as const) : ("conflict" as const);
      }),
    async gzip(block: number) {
      const [row] = await read.query<{ gzip: string }>(
        "SELECT encode(metadata_gzip, 'base64') AS gzip FROM runtime_metadata " +
          "WHERE network_id = ? AND block_number = ?",
        [NETWORK, block],
      );
      return row ? Buffer.from(row.gzip, "base64") : null;
    },
    saveComparison: (
      block: number,
      comparedBlock: number,
      version: number,
      changes: readonly RuntimeChange[],
      summary: RuntimeChangeSummary,
    ) =>
      database.transaction(async (tx) => {
        await tx.query(
          "UPDATE runtime_metadata SET compared_block = ?, comparison_version = ?, " +
            "changes = ?::jsonb, summary = ?::jsonb WHERE network_id = ? AND block_number = ?",
          [
            comparedBlock,
            version,
            JSON.stringify(changes),
            JSON.stringify(summary),
            NETWORK,
            block,
          ],
        );
      }),
    recordReleases: (
      releases: readonly (GithubRelease & { spec_version: number })[],
    ) =>
      database.transaction(async (tx) => {
        const [row] = await tx.query<{ n: number }>(
          "WITH written AS (INSERT INTO runtime_releases AS held " +
            "(tag, spec_version, name, url, published_at, prerelease) " +
            "SELECT r.tag, r.spec_version, r.name, r.url, r.published_at, r.prerelease " +
            "FROM jsonb_to_recordset(?::jsonb) AS r(tag text, spec_version integer, name text, " +
            "url text, published_at timestamptz, prerelease boolean) " +
            "ON CONFLICT (tag) DO UPDATE SET spec_version = EXCLUDED.spec_version, " +
            "name = EXCLUDED.name, url = EXCLUDED.url, published_at = EXCLUDED.published_at, " +
            "prerelease = EXCLUDED.prerelease WHERE (held.spec_version, held.name, held.url, " +
            "held.published_at, held.prerelease) IS DISTINCT FROM (EXCLUDED.spec_version, " +
            "EXCLUDED.name, EXCLUDED.url, EXCLUDED.published_at, EXCLUDED.prerelease) " +
            "RETURNING 1) SELECT count(*)::integer AS n FROM written",
          [JSON.stringify(releases)],
        );
        return row.n;
      }),
  });
}

const METHODS = [
  "stored",
  "upgradeBlocks",
  "write",
  "gzip",
  "saveComparison",
  "recordReleases",
] as const;

/** The bound store, or null where this process binds none. A binding of the
 * wrong shape is a configuration error, and throws. */
export function selectedRuntimeMetadataStore(
  env: unknown,
): RuntimeMetadataStore | null {
  const bound = recordOrNull(env)?.RUNTIME_METADATA_STORE;
  if (bound === undefined) return null;
  const store = recordOrNull(bound);
  if (!store || METHODS.some((name) => typeof store[name] !== "function"))
    throw new TypeError("Invalid native runtime_metadata_store binding");
  return bound as RuntimeMetadataStore;
}
