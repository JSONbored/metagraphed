// The validity-range writer for the relation families of the state schema
// (ADR 0029 phase 5, migration 0095): a producer's complete storage read of
// identities, proxies, coldkey swaps or EVM associations, at one finalized
// block, becomes at most one closed and one opened row per key that changed
// (src/validity-ranges.ts). It is handed the `state` source, whose
// search_path is the schema, so its statements name the tables unqualified.
//
// One read is one transaction: a transaction-scoped advisory lock serializes
// a family's reads, and the family's observation watermark makes a read the
// store has already passed (a re-sent pass, or one the producer took before a
// newer one landed) change nothing.
import type { StateSnapshot } from "../schemas-src/state-snapshot.ts";
import { jsonbParam } from "./jsonb-param.ts";
import { IDENTITY_FIELDS } from "./relations-store.ts";
import { decodeSs58 } from "./ss58.ts";
import {
  type RangeFamily,
  type RangeTransaction,
  writeValidityRanges,
} from "./validity-ranges.ts";

export interface RelationRangesDatabase {
  transaction<T>(callback: (tx: RangeTransaction) => Promise<T>): Promise<T>;
}

/** The snapshot families kept as relation validity ranges, and the
 * observation family each is watermarked under. */
export const RELATION_RANGE_FAMILIES = Object.freeze({
  proxies: "proxies",
  "coldkey-swaps": "coldkey_swaps",
  identities: "identities",
  "evm-associations": "evm_associations",
} as const);
type RelationSnapshot = Extract<
  StateSnapshot,
  { family: keyof typeof RELATION_RANGE_FAMILIES }
>;

export const isRelationSnapshot = (
  snapshot: StateSnapshot,
): snapshot is RelationSnapshot => snapshot.family in RELATION_RANGE_FAMILIES;

/** The key migrations 0060/0061/0095 serialize state writes on, per family. */
const LOCK = 74_690_070;

const bytea = (name: string) => ({ name, type: "bytea" as const });
const text = (name: string) => ({ name, type: "text" as const });
const bigint = (name: string) => ({ name, type: "bigint" as const });
const integer = (name: string) => ({ name, type: "integer" as const });

export const IDENTITIES: RangeFamily = {
  family: "identities",
  table: "identities",
  keys: [bytea("coldkey")],
  values: IDENTITY_FIELDS.map((field) => text(field)),
};
export const PROXIES: RangeFamily = {
  family: "proxies",
  table: "proxies",
  keys: [
    bytea("delegator"),
    bytea("delegate"),
    text("proxy_type"),
    bigint("delay"),
  ],
  values: [{ name: "deposit", type: "numeric" }],
};
export const ANNOUNCEMENTS: RangeFamily = {
  family: "coldkey_swaps",
  table: "coldkey_swap_announcements",
  keys: [bytea("coldkey")],
  values: [
    bytea("new_coldkey"),
    bytea("announcement_hash"),
    bigint("execute_at"),
    bigint("disputed_at"),
    { name: "policy_snapshot", type: "boolean" },
  ],
};
export const POLICY: RangeFamily = {
  family: "coldkey_swaps",
  table: "coldkey_swap_policy",
  keys: [],
  values: [bigint("announcement_delay"), bigint("reannouncement_delay")],
};
export const COLDKEY_SUCCESSORS: RangeFamily = {
  family: "coldkey_swaps",
  table: "coldkey_successors",
  keys: [bytea("coldkey")],
  values: [bytea("successor"), bytea("root")],
};
export const HOTKEY_SUCCESSORS: RangeFamily = {
  family: "coldkey_swaps",
  table: "hotkey_successors",
  keys: [integer("netuid"), bytea("hotkey")],
  values: [bytea("successor"), bytea("root")],
};
export const EVM: RangeFamily = {
  family: "evm_associations",
  table: "evm_associations",
  keys: [integer("netuid"), integer("uid")],
  values: [bytea("evm_key"), bigint("associated_block"), bytea("hotkey")],
};

/** An SS58 address as the hex of its public key, the form a bytea crosses
 * in. The snapshot schema has already checked the address's shape. */
export function publicKeyHex(address: string): string {
  const decoded = decodeSs58(address);
  if (!decoded) throw new TypeError("Invalid relation snapshot account");
  return Buffer.from(decoded.publicKey).toString("hex");
}
const keyOrNull = (address: string | null) =>
  address === null ? null : publicKeyHex(address);
const hashHex = (value: string | null) =>
  value === null ? null : value.slice(2).toLowerCase();
const decimal = (value: number | string | null) =>
  value === null ? null : String(value);

/** Each table's rows in its range family's columns. */
export function relationRangeRows(
  snapshot: RelationSnapshot,
): [RangeFamily, Record<string, unknown>[]][] {
  switch (snapshot.family) {
    case "identities":
      return [
        [
          IDENTITIES,
          snapshot.rows.map((row) => ({
            ...row,
            coldkey: publicKeyHex(row.coldkey),
          })),
        ],
      ];
    case "proxies":
      return [
        [
          PROXIES,
          snapshot.rows.map((row) => ({
            delegator: publicKeyHex(row.delegator),
            delegate: publicKeyHex(row.delegate),
            proxy_type: row.proxy_type,
            delay: decimal(row.delay),
            deposit: row.deposit,
          })),
        ],
      ];
    case "coldkey-swaps": {
      const coldkey = snapshot.successors.filter((r) => r.kind === "coldkey");
      const hotkey = snapshot.successors.filter((r) => r.kind === "hotkey");
      return [
        [
          ANNOUNCEMENTS,
          snapshot.announcements.map((row) => ({
            coldkey: publicKeyHex(row.coldkey),
            new_coldkey: keyOrNull(row.new_coldkey),
            announcement_hash: hashHex(row.announcement_hash),
            execute_at: decimal(row.execute_at),
            disputed_at: decimal(row.disputed_at),
            policy_snapshot: row.policy_snapshot,
          })),
        ],
        [
          POLICY,
          [
            {
              announcement_delay: decimal(snapshot.policy.announcement_delay),
              reannouncement_delay: decimal(
                snapshot.policy.reannouncement_delay,
              ),
            },
          ],
        ],
        [
          COLDKEY_SUCCESSORS,
          coldkey.map((row) => ({
            coldkey: publicKeyHex(row.key),
            successor: keyOrNull(row.successor),
            root: keyOrNull(row.root),
          })),
        ],
        [
          HOTKEY_SUCCESSORS,
          hotkey.map((row) => ({
            netuid: row.netuid,
            hotkey: publicKeyHex(row.key),
            successor: keyOrNull(row.successor),
            root: keyOrNull(row.root),
          })),
        ],
      ];
    }
    case "evm-associations":
      return [
        [
          EVM,
          snapshot.rows.map((row) => ({
            netuid: row.netuid,
            uid: row.uid,
            evm_key: hashHex(row.evm_key),
            associated_block: decimal(row.associated_block),
            hotkey: keyOrNull(row.hotkey),
          })),
        ],
      ];
  }
}

type StorageSnapshot = Extract<StateSnapshot, { family: "storage" }>;

/** The families this store keeps: the relation families' typed ranges, and
 * every storage item's entries. */
export const isRangeSnapshot = (snapshot: StateSnapshot): boolean =>
  isRelationSnapshot(snapshot) || snapshot.family === "storage";

/** Rows a statement carries: about 1 MB of JSON. */
export const STORAGE_WRITE_CHUNK = 2_000;

function chunked<T>(rows: readonly T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < rows.length; i += STORAGE_WRITE_CHUNK)
    out.push(rows.slice(i, i + STORAGE_WRITE_CHUNK));
  return out;
}

/** One storage item's read as validity ranges: an entry whose value's digest
 * changed, or that left the item, closes; a new or changed one opens. */
async function writeStorage(
  tx: RangeTransaction,
  snapshot: StorageSnapshot,
): Promise<Record<string, number>> {
  const { pallet, item } = snapshot;
  await tx.query("SELECT pg_advisory_xact_lock(?::integer, hashtext(?))", [
    LOCK,
    `storage:${pallet}.${item}`,
  ]);
  // The chunks of one pass share its block, so only a newer read is refused:
  // a chunk, or a whole read, sent again at the same block changes nothing.
  const marks = await tx.query<{ block_number: string }>(
    "SELECT block_number::text AS block_number FROM storage_observations WHERE pallet = ? AND item = ?",
    [pallet, item],
  );
  if (marks.some((m) => Number(m.block_number) > snapshot.block_number))
    return {};
  const from = snapshot.range?.from?.slice(2) ?? null;
  const to = snapshot.range?.to?.slice(2) ?? null;
  if (from !== null && to !== null && from >= to)
    throw new TypeError(`storage ${pallet}.${item} range is empty`);
  const incoming = new Map<string, (typeof snapshot.entries)[number]>();
  for (const entry of snapshot.entries) {
    const suffix = entry.key_suffix.slice(2);
    if (incoming.has(suffix))
      throw new TypeError(`storage ${pallet}.${item} repeats a key`);
    // Hex of equal-width bytes orders as the bytes do; a shorter key that is
    // a prefix sorts first, as bytea does.
    if ((from !== null && suffix < from) || (to !== null && suffix >= to))
      throw new TypeError(
        `storage ${pallet}.${item} holds a key outside its range`,
      );
    incoming.set(suffix, entry);
  }
  const current = new Map(
    (
      await tx.query<{ key_suffix: string; digest: string }>(
        "SELECT encode(key_suffix, 'hex') AS key_suffix, encode(digest, 'hex') AS digest " +
          "FROM storage_entries WHERE pallet = ? AND item = ? AND valid_to IS NULL" +
          (from === null ? "" : " AND key_suffix >= decode(?, 'hex')") +
          (to === null ? "" : " AND key_suffix < decode(?, 'hex')"),
        [
          pallet,
          item,
          ...(from === null ? [] : [from]),
          ...(to === null ? [] : [to]),
        ],
      )
    ).map((row) => [row.key_suffix, row.digest]),
  );
  const close = [...current]
    .filter(
      ([suffix, digest]) => incoming.get(suffix)?.digest.slice(2) !== digest,
    )
    .map(([suffix]) => suffix);
  const open = [...incoming]
    .filter(([suffix, entry]) => current.get(suffix) !== entry.digest.slice(2))
    .map(([suffix, entry]) => ({
      key_suffix: suffix,
      key: entry.key,
      value: entry.value ?? null,
      digest: entry.digest.slice(2),
    }));
  // Close before open: the partial unique index holds one current row a key.
  for (const rows of chunked(close))
    await tx.query(
      "UPDATE storage_entries SET valid_to = ? WHERE pallet = ? AND item = ? AND valid_to IS NULL " +
        "AND key_suffix IN (SELECT decode(k, 'hex') FROM jsonb_array_elements_text(?::jsonb) AS k)",
      [snapshot.block_number, pallet, item, JSON.stringify(rows)],
    );
  for (const rows of chunked(open))
    await tx.query(
      "INSERT INTO storage_entries (pallet, item, key_suffix, valid_from, key, value, digest) " +
        "SELECT ?, ?, decode(r.key_suffix, 'hex'), ?, r.key, COALESCE(r.value, 'null'::jsonb), decode(r.digest, 'hex') " +
        "FROM jsonb_to_recordset(?::jsonb) AS r(key_suffix text, key jsonb, value jsonb, digest text)",
      [pallet, item, snapshot.block_number, jsonbParam(rows)],
    );
  await tx.query(
    "INSERT INTO storage_observations (pallet, item, block_number, observed_at, entries) " +
      "SELECT ?, ?, ?, to_timestamp(?::double precision / 1000), count(*)::integer " +
      "FROM storage_entries WHERE pallet = ? AND item = ? AND valid_to IS NULL " +
      "ON CONFLICT (pallet, item) DO UPDATE SET block_number = EXCLUDED.block_number, " +
      "observed_at = EXCLUDED.observed_at, entries = EXCLUDED.entries",
    [pallet, item, snapshot.block_number, snapshot.captured_at, pallet, item],
  );
  return { "state.storage_entries": open.length + close.length };
}

export interface RelationRangesStore {
  /** Write one complete read as validity ranges; rows opened and closed per
   * table, or nothing when the family already holds this block or a newer
   * one. */
  observe(snapshot: StateSnapshot): Promise<Record<string, number>>;
}

export function createPgRelationRanges(
  database: RelationRangesDatabase,
): RelationRangesStore {
  return Object.freeze({
    async observe(snapshot: StateSnapshot) {
      if (snapshot.family === "storage")
        return database.transaction((tx) => writeStorage(tx, snapshot));
      if (!isRelationSnapshot(snapshot)) return {};
      const family = RELATION_RANGE_FAMILIES[snapshot.family];
      const tables = relationRangeRows(snapshot);
      return database.transaction(async (tx) => {
        await tx.query(
          "SELECT pg_advisory_xact_lock(?::integer, hashtext(?))",
          [LOCK, family],
        );
        const marks = await tx.query<{ block_number: string }>(
          "SELECT block_number::text AS block_number FROM observations WHERE family = ?",
          [family],
        );
        if (marks.some((m) => Number(m.block_number) >= snapshot.block_number))
          return {};
        const outcome: Record<string, number> = {};
        for (const [range, rows] of tables) {
          const written = await writeValidityRanges(
            tx,
            range,
            snapshot.block_number,
            rows,
          );
          outcome[`state.${range.table}`] = written.opened + written.closed;
        }
        await tx.query(
          "INSERT INTO observations (family, block_number, observed_at) " +
            "VALUES (?, ?, to_timestamp(?::double precision / 1000)) " +
            "ON CONFLICT (family) DO UPDATE SET block_number = EXCLUDED.block_number, " +
            "observed_at = EXCLUDED.observed_at",
          [family, snapshot.block_number, snapshot.captured_at],
        );
        return outcome;
      });
    },
  });
}

/** The state snapshot store with the relation families' ranges kept beside
 * whatever the app store keeps: the app tables first, since their routes
 * still read them, then the ranges, each a transaction of its own. */
export function withRelationRanges<
  Store extends {
    replace(snapshot: StateSnapshot): Promise<{
      family: StateSnapshot["family"];
      block_number: number;
      rows: Record<string, number>;
    }>;
  },
>(store: Store, ranges: RelationRangesStore): Store {
  return Object.freeze({
    ...store,
    async replace(snapshot: StateSnapshot) {
      const receipt = await store.replace(snapshot);
      if (!isRangeSnapshot(snapshot)) return receipt;
      return {
        ...receipt,
        rows: { ...receipt.rows, ...(await ranges.observe(snapshot)) },
      };
    },
  });
}
