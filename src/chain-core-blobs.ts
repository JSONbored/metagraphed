// PostgreSQL store for the call arguments too long for their row (migration
// 0152). It is handed the `chain` source, whose search_path is the schema.
// Mainnet only, as the producer that reads them.
import { recordOrNull } from "./read-store.ts";

interface Query {
  query<T = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<T[]>;
}
export interface ChainBlobDatabase {
  transaction<T>(callback: (tx: Query) => Promise<T>): Promise<T>;
  read: Query;
}

/** A blob some call carries and the store lacks, and the first such call. */
export interface MissingBlob {
  blake2_256: string;
  byte_length: number;
  block_number: number;
  block_hash: string;
  extrinsic_index: number;
}
export interface BlobScan {
  /** The last block read for them; -1 before the first. */
  scanned_through: number;
  /** The last block there is to read; -1 while the core holds none. */
  complete_through: number;
}

const NETWORK = "finney";

/** (network, first, last, network): the long arguments of a range of blocks.
 * The text test is what makes it cheap: no other row's arguments are walked. */
export const BLOB_USES_SQL =
  "INSERT INTO chain.blob_uses (network_id, block_number, extrinsic_index, hash, byte_length) " +
  "SELECT DISTINCT x.network_id, x.block_number, x.extrinsic_index, " +
  "decode(substr(d ->> 'blake2_256', 3), 'hex'), (d ->> 'elided_bytes')::integer " +
  "FROM chain.extrinsics x CROSS JOIN LATERAL jsonb_path_query(x.args, " +
  `'strict $.** ? (@.elided_bytes.type() == "number" && @.blake2_256.type() == "string")') AS d ` +
  "WHERE x.network_id = ? AND x.block_number >= ?::bigint AND x.block_number <= ?::bigint " +
  `AND strpos(x.args::text, '"elided_bytes"') > 0 ` +
  "AND d ->> 'blake2_256' ~ '^0x[0-9a-f]{64}$' " +
  "ORDER BY 1, 2, 3, 4 ON CONFLICT DO NOTHING";

/** (network, limit): the lowest blocks first, each blob once. */
export const MISSING_BLOBS_SQL =
  "SELECT '0x' || encode(m.hash, 'hex') AS blake2_256, m.byte_length, m.block_number::integer AS block_number, " +
  "'0x' || encode(b.block_hash, 'hex') AS block_hash, m.extrinsic_index FROM (" +
  "SELECT DISTINCT ON (u.hash) u.* FROM chain.blob_uses u WHERE u.network_id = ? " +
  "AND NOT EXISTS (SELECT FROM chain.blobs h WHERE h.hash = u.hash) " +
  "ORDER BY u.hash, u.block_number, u.extrinsic_index) m " +
  "JOIN chain.blocks b ON b.network_id = m.network_id AND b.block_number = m.block_number " +
  "ORDER BY m.block_number, m.extrinsic_index, m.hash LIMIT ?::integer";

export type BlobWrite = "written" | "same" | "unknown";

export interface ChainBlobStore {
  scan(blocks: number): Promise<BlobScan>;
  missing(limit: number): Promise<MissingBlob[]>;
  write(hash: Uint8Array, bytes: Uint8Array): Promise<BlobWrite>;
}

export function createPgChainBlobStore(
  database: ChainBlobDatabase,
): ChainBlobStore {
  return Object.freeze({
    /** Read at most `blocks` more blocks for long arguments, within the one
     * run of blocks whose extrinsics the core holds without a gap. */
    scan: (blocks: number) =>
      database.transaction(async (tx) => {
        await tx.query("SET LOCAL plan_cache_mode = force_custom_plan");
        const [held] = await tx.query<{ low: number; high: number }>(
          "SELECT complete_from::integer AS low, complete_through::integer AS high " +
            "FROM coverage WHERE network_id = ? AND family = 'extrinsics'",
          [NETWORK],
        );
        if (!held) return { scanned_through: -1, complete_through: -1 };
        // The run's floor falls when a gap closes or a backfill goes down, and
        // what lies under it was not read. Read again from there: a use found
        // twice is one row.
        await tx.query(
          "INSERT INTO blob_scans AS s (network_id, scanned_from, scanned_through) " +
            "VALUES (?, ?::bigint, ?::bigint) ON CONFLICT (network_id) DO UPDATE SET " +
            "scanned_from = EXCLUDED.scanned_from, scanned_through = EXCLUDED.scanned_through " +
            "WHERE EXCLUDED.scanned_from < s.scanned_from",
          [NETWORK, String(held.low), String(held.low - 1)],
        );
        const [{ through }] = await tx.query<{ through: number }>(
          "SELECT scanned_through::integer AS through FROM blob_scans WHERE network_id = ? FOR UPDATE",
          [NETWORK],
        );
        // While the run begins above the scan, a gap lies between: it is
        // waited out, or its blocks would count as read.
        const last =
          held.low > through + 1
            ? through
            : Math.min(held.high, through + blocks);
        if (last > through) {
          await tx.query(BLOB_USES_SQL, [
            NETWORK,
            String(through + 1),
            String(last),
          ]);
          await tx.query(
            "UPDATE blob_scans SET scanned_through = ?::bigint WHERE network_id = ?",
            [String(last), NETWORK],
          );
        }
        return {
          scanned_through: Math.max(last, through),
          complete_through: held.high,
        };
      }),
    missing: (limit: number) =>
      database.read.query<MissingBlob>(MISSING_BLOBS_SQL, [NETWORK, limit]),
    write: (hash: Uint8Array, bytes: Uint8Array) =>
      database.transaction(async (tx) => {
        const key = Buffer.from(hash).toString("hex");
        const [use] = await tx.query<{ byte_length: number }>(
          "SELECT byte_length FROM blob_uses WHERE hash = decode(?, 'hex') LIMIT 1",
          [key],
        );
        if (!use) return "unknown" as const;
        const written = await tx.query(
          "INSERT INTO blobs (hash, bytes) VALUES (decode(?, 'hex'), decode(?, 'base64')) " +
            "ON CONFLICT (hash) DO NOTHING RETURNING 1",
          [key, Buffer.from(bytes).toString("base64")],
        );
        return written.length > 0 ? ("written" as const) : ("same" as const);
      }),
  });
}

const METHODS = ["scan", "missing", "write"] as const;

/** The bound store, or null where this process binds none. A binding of the
 * wrong shape is a configuration error, and throws. */
export function selectedChainBlobStore(env: unknown): ChainBlobStore | null {
  const bound = recordOrNull(env)?.CHAIN_BLOB_STORE;
  if (bound === undefined) return null;
  const store = recordOrNull(bound);
  if (!store || METHODS.some((name) => typeof store[name] !== "function"))
    throw new TypeError("Invalid native chain_blob_store binding");
  return bound as ChainBlobStore;
}
