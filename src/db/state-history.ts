// The writer of state from before live capture began (migrations 0145 to 0147;
// the contract is schemas-src/state-history.ts). A walk of older blocks posts
// segments of its families; this lands them in the live families' own tables,
// always below the floor, and never touches what is at or above it:
//
//   - a family's floor is its first live block, fixed once before its first
//     history row. Every row written here ends at or before it, every row
//     changed here is one this file wrote (its sample_interval says so, or its
//     block is below the floor), and no watermark of the live lanes
//     (state.walks, state.observations) is read for a decision or written;
//   - rows are inserted or joined, never replaced. A row that overlaps another
//     of its key under another value or interval refuses the whole chunk;
//   - what lands does not depend on the order it arrives in. Two ranges of a
//     key that touch or overlap under one value and interval are one row, and
//     an epoch is held once;
//   - a netuid the chain reused is two subnets (src/db/subnet-registrations.ts):
//     no range runs across the block it changed at or joins another there, and
//     no epoch is taken from before the registration its block falls in.
//
// One post is one transaction. History takes a lock of its own per family and
// not the live lane's, since the two never write the same row; the one thing
// they share, the ids of new parameter and storage item names, gives way to a
// live pass instead of waiting for it.

import { createHash } from "node:crypto";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { keccak_256 } from "@noble/hashes/sha3.js";
import {
  BLOCK_ROOTS_FAMILY,
  CONTRACT_STATE_FAMILY,
  isStateHistoryFamily,
  type StateHistoryEpochFamily,
  type StateHistoryPost,
  type StateHistoryRangeFamily,
  type StateHistorySegment,
} from "../../schemas-src/state-history.ts";
import type { SubnetAccountsSyncSchema } from "../../schemas-src/state-sync.ts";
import type { StateSnapshot } from "../../schemas-src/state-snapshot.ts";
import type { z } from "zod";
import { jsonbParam } from "../jsonb-param.ts";
import {
  ANNOUNCEMENTS,
  COLDKEY_SUCCESSORS,
  EVM,
  HOTKEY_SUCCESSORS,
  IDENTITIES,
  POLICY,
  PROXIES,
  relationRangeRows,
} from "../pg-relation-ranges.ts";
import {
  STATE_SYNC_BUSY,
  STATE_SYNC_CONFLICT,
  STATE_SYNC_INVALID,
  type StateHistoryCoverage,
  type StateHistoryReceipt,
  type StateSyncDatabase,
  type StateSyncQuery,
} from "../state-sync-store.ts";
import { cast, type RangeFamily, recordType } from "../validity-ranges.ts";
import {
  ACCOUNT_INFO,
  AXONS,
  CHAIN_PARAMS,
  CHILD_KEYS,
  CHILDKEY_TAKES,
  CHILDKEY_THRESHOLDS,
  DECAYING_LOCKS,
  DELEGATE_TAKES,
  EPOCH_ARRAYS,
  EPOCH_WEIGHT_COMMITS,
  HOTKEY_LOCKS,
  HOTKEY_OWNERS,
  MECHANISM_ARRAYS,
  NEURON_CERTIFICATES,
  NEURON_REGISTRATIONS,
  PENDING_CHILD_KEYS,
  PROMETHEUS,
  STAKE_LOCKS,
  STAKE_SHARES,
  STORAGE_VALUES,
  SUBNET_HYPERPARAMS,
  WEIGHT_COMMITS,
  WEIGHTS,
} from "./state-range-tables.ts";
import { MECHANISM_STRIDE } from "./state-neurons.ts";
import { ACCOUNT_KEYS, subnetAccountRows } from "./state-sync-census.ts";
import {
  readSubnetRegistrations,
  registrationAt,
  type SubnetRegistrations,
} from "./subnet-registrations.ts";
import {
  type Counted,
  countOf,
  fail,
  key,
  paramIds,
  type ParamScope,
  type RangeColumn,
  type RangeSource,
  typedArray,
} from "./state-sync-sql.ts";

type Post<Kind extends StateHistoryPost["kind"]> = Extract<
  StateHistoryPost,
  { kind: Kind }
>;
type Row = Record<string, unknown>;

const HEAD_FAMILIES: ReadonlySet<string> = new Set([
  BLOCK_ROOTS_FAMILY,
  CONTRACT_STATE_FAMILY,
]);

/** A range table, and the list of the family's body it is read from. */
interface HistoryTable extends RangeSource {
  list: string;
  /** The column a row begins at. */
  start?: string;
  /** Keeps `changed_after`, the bound a change log reads. */
  changeLog?: true;
  /** The posted row as the table's recordset takes it; null for another
   * table's. */
  read?: (row: Row) => Row | null;
}

const posted = (table: RangeSource, list = "rows"): HistoryTable => ({
  ...table,
  list,
});

/** A relation family's table, whose rows the snapshot route already knows how
 * to read (src/pg-relation-ranges.ts). `at` is the table's place among the
 * ones a snapshot of the family fills. */
const relation = (
  table: RangeFamily,
  list: string,
  at: number,
  snapshot: (row: Row) => Row,
): HistoryTable => ({
  table: table.table,
  record: [...table.keys, ...table.values]
    .map((column) => `${column.name} ${recordType(column)}`)
    .join(", "),
  keys: table.keys.map((column) => [column.name, cast(column, "r")]),
  values: table.values.map((column) => [column.name, cast(column, "r")]),
  list,
  read: (row) =>
    relationRangeRows(snapshot(row) as Parameters<typeof relationRangeRows>[0])[
      at
    ][1][0] ?? null,
});
const rowsOf = (family: StateSnapshot["family"]) => (row: Row) => ({
  family,
  rows: [row],
});
const swap = (part: Row) => ({
  family: "coldkey-swaps",
  announcements: [],
  successors: [],
  policy: { announcement_delay: null, reannouncement_delay: null },
  ...part,
});

const RANGES: Readonly<
  Record<StateHistoryRangeFamily, readonly HistoryTable[]>
> = Object.freeze({
  "stake-shares": [posted(STAKE_SHARES)],
  "subnet-hyperparams": [{ ...posted(SUBNET_HYPERPARAMS), changeLog: true }],
  "chain-params": [{ ...posted(CHAIN_PARAMS), changeLog: true }],
  "chain-values": [
    {
      table: "chain_values",
      record: "block_time bigint, values jsonb",
      keys: [],
      values: [['"values"', "r.values"]],
      extra: [
        ["block_time", "to_timestamp(r.block_time::double precision / 1000)"],
      ],
      list: "rows",
      start: "block_number",
    },
  ],
  "neuron-registrations": [posted(NEURON_REGISTRATIONS)],
  axons: [posted(AXONS)],
  weights: [posted(WEIGHTS)],
  "hotkey-owners": [posted(HOTKEY_OWNERS)],
  "account-info": [posted(ACCOUNT_INFO)],
  "child-keys": [
    posted(CHILD_KEYS, "children"),
    posted(PENDING_CHILD_KEYS, "pending"),
  ],
  takes: [
    posted(DELEGATE_TAKES, "delegates"),
    posted(CHILDKEY_TAKES, "childkeys"),
  ],
  "stake-locks": [
    posted(STAKE_LOCKS, "locks"),
    posted(HOTKEY_LOCKS, "hotkey_locks"),
    posted(DECAYING_LOCKS, "decaying"),
  ],
  "axon-extras": [
    posted(PROMETHEUS, "prometheus"),
    posted(NEURON_CERTIFICATES, "certificates"),
  ],
  "weight-commits": [
    posted(WEIGHT_COMMITS, "hash_commits"),
    posted(EPOCH_WEIGHT_COMMITS, "epoch_commits"),
  ],
  "childkey-thresholds": [posted(CHILDKEY_THRESHOLDS, "parents")],
  "storage-values": [posted(STORAGE_VALUES, "entries")],
  storage: [
    {
      table: "storage_entries",
      record:
        "pallet text, item text, key_suffix text, key jsonb, value jsonb, digest text",
      keys: [
        ["pallet", "r.pallet"],
        ["item", "r.item"],
        ["key_suffix", key("key_suffix")],
      ],
      // The digest of the value's own bytes tells a change, as the live read
      // tells one.
      values: [["digest", key("digest")]],
      extra: [
        ["key", "r.key"],
        ["value", "COALESCE(r.value, 'null'::jsonb)"],
      ],
      list: "entries",
    },
  ],
  identities: [relation(IDENTITIES, "rows", 0, rowsOf("identities"))],
  proxies: [relation(PROXIES, "rows", 0, rowsOf("proxies"))],
  "evm-associations": [relation(EVM, "rows", 0, rowsOf("evm-associations"))],
  "coldkey-swaps": [
    relation(ANNOUNCEMENTS, "announcements", 0, (row) =>
      swap({ announcements: [row] }),
    ),
    relation(POLICY, "policy", 1, (row) => swap({ policy: row })),
    relation(COLDKEY_SUCCESSORS, "successors", 2, (row) =>
      swap({ successors: [row] }),
    ),
    relation(HOTKEY_SUCCESSORS, "successors", 3, (row) =>
      swap({ successors: [row] }),
    ),
  ],
  "legacy-stake": [
    {
      table: "legacy_stake",
      record: "coldkey text, hotkey text, stake text",
      keys: [
        ["coldkey", key("coldkey")],
        ["hotkey", key("hotkey")],
      ],
      values: [["stake", "r.stake::bigint"]],
      list: "rows",
    },
  ],
});

/** An epoch family's table: one row per key and epoch. */
interface EpochTable {
  table: string;
  /** The key column a floor is kept per: the subnet, or the storage index. */
  scope: string;
  keys: readonly RangeColumn[];
  record: string;
  values: readonly RangeColumn[];
  /** The key columns between the scope and the block in the primary key, as a
   * set to look each one up by, so a count never reads a subnet's whole
   * history. */
  within?: string;
}

/** A posted array, NULL where the runtime kept none. */
const kept = ([column, type]: readonly [string, string]): RangeColumn => [
  column,
  `CASE WHEN r.${column} IS NOT NULL THEN ${typedArray(column, type)} END`,
];
const METAGRAPH = {
  scope: "netuid",
  keys: [["netuid", "r.netuid"]],
  record:
    "netuid integer, uids integer, burn text, moving_price text, " +
    EPOCH_ARRAYS.map(([column]) => `${column} jsonb`).join(", "),
  values: [
    ["uids", "r.uids"],
    ["burn", "r.burn::numeric"],
    ["moving_price", "r.moving_price::numeric"],
    ...EPOCH_ARRAYS.map(kept),
  ],
} as const;
const DAY_PASSES: EpochTable = { ...METAGRAPH, table: "metagraph_day_passes" };
const EPOCHS: Readonly<Record<StateHistoryEpochFamily, EpochTable>> =
  Object.freeze({
    metagraph: { ...METAGRAPH, table: "metagraph_epochs" },
    mechanisms: {
      table: "mechanism_epochs",
      scope: "netuid",
      keys: [
        ["netuid", "r.netuid"],
        ["mechid", "r.mechid"],
      ],
      record:
        "netuid integer, mechid smallint, " +
        MECHANISM_ARRAYS.map(([column]) => `${column} jsonb`).join(", "),
      values: MECHANISM_ARRAYS.map(kept),
      within: "JOIN generate_series(1, 15) AS k(id) ON t.mechid = k.id",
    },
    "subnet-values": {
      table: "subnet_value_epochs",
      scope: "netuid",
      keys: [["netuid", "r.netuid"]],
      record: "netuid integer, values jsonb",
      values: [['"values"', "r.values"]],
    },
    bonds: {
      table: "bond_epochs",
      scope: "netuid_index",
      keys: [["netuid_index", "r.netuid_index"]],
      record: "netuid_index integer, uids jsonb, targets jsonb, bonds jsonb",
      values: ["uids", "targets", "bonds"].map(
        (column) => [column, typedArray(column, "integer")] as const,
      ),
    },
    "subnet-accounts": {
      table: "subnet_account_epochs",
      scope: "netuid",
      keys: [
        ["netuid", "r.netuid"],
        ["item", "r.item"],
      ],
      record: "netuid integer, item smallint, accounts jsonb, values jsonb",
      values: [
        ["accounts", ACCOUNT_KEYS],
        ['"values"', typedArray("values", "numeric")],
      ],
      within: "JOIN hyperparams AS k ON t.item = k.id AND k.scope = 'storage'",
    },
  });

const isEpochFamily = (family: string): family is StateHistoryEpochFamily =>
  Object.hasOwn(EPOCHS, family);

/** The live lane whose pass fills the family's tables, by its observation. */
const observationOf = (family: string) =>
  ["neuron-registrations", "axons", "mechanisms"].includes(family)
    ? "metagraph"
    : family.replaceAll("-", "_");

/** The live families' locks (src/db/state-sync.ts FAMILIES) that give a new
 * parameter name, or a new storage item, its id. */
const PARAMETER_LOCKS = [74_660_693, 74_660_700, 74_660_703, 74_660_704];
const STORAGE_ITEM_LOCKS = [74_660_712];

const stamp = "to_timestamp(?::double precision / 1000)";
const columnsOf = (columns: readonly RangeColumn[]) =>
  columns.map(([column]) => column);

/** Hold the live lanes that number the same names, or give way to them. */
async function beforeNaming(tx: StateSyncQuery, locks: readonly number[]) {
  for (const lock of locks) {
    const [taken] = await tx.query<{ locked: boolean }>(
      "SELECT pg_try_advisory_xact_lock(?::bigint) AS locked",
      [lock],
    );
    if (!taken.locked)
      fail(STATE_SYNC_BUSY, "a live pass is naming parameters");
  }
}

async function parameters(
  tx: StateSyncQuery,
  scope: ParamScope,
  rows: readonly { name: string; kind: string }[],
) {
  const names = [...new Set(rows.map((row) => row.name))];
  const held = await tx.query(
    "SELECT 1 FROM hyperparams WHERE scope = ? AND name = ANY(?::text[])",
    [scope, names],
  );
  if (held.length < names.length) await beforeNaming(tx, PARAMETER_LOCKS);
  return paramIds(tx, scope, rows);
}

/** A storage item's id, numbering one the live lane never read. Its row says
 * nothing of a live read: that is what block 0 means there. */
async function storageItem(tx: StateSyncQuery, scope: string) {
  const [pallet, item] = scope.split(".");
  const find = () =>
    tx.query<{ id: number }>(
      "SELECT id FROM storage_items WHERE pallet = ? AND item = ?",
      [pallet, item],
    );
  const [held] = await find();
  if (held) return Number(held.id);
  await beforeNaming(tx, STORAGE_ITEM_LOCKS);
  await tx.query(
    "INSERT INTO storage_items (id, pallet, item, block_number, entries) " +
      "VALUES ((SELECT coalesce(max(id), 0) + 1 FROM storage_items), ?, ?, 0, 0) " +
      "ON CONFLICT DO NOTHING",
    [pallet, item],
  );
  const [added] = await find();
  return Number(added.id);
}

/** Each table's rows as its recordset takes them, with their ranges. */
async function rowsByTable(
  tx: StateSyncQuery,
  body: Post<"ranges">,
): Promise<[HistoryTable, Row[]][]> {
  let complete = (row: Row): Row => row;
  if (body.family === "subnet-hyperparams" || body.family === "chain-params") {
    const ids = await parameters(
      tx,
      body.family === "chain-params" ? "storage" : "hyperparameter",
      body.lists.rows as (Row & { name: string; kind: string } & {
        valid_from: number;
        valid_to: number;
      })[],
    );
    complete = (row) => ({ ...row, param: ids.get(row.name as string) });
  } else if (body.family === "storage-values") {
    const item = await storageItem(tx, body.scope);
    complete = (row) => ({ ...row, item });
  } else if (body.family === "storage") {
    const [pallet, item] = body.scope.split(".");
    complete = (row) => ({ ...row, pallet, item });
  }
  return RANGES[body.family].map((table) => [
    table,
    body.lists[table.list].flatMap((row) => {
      const read = table.read ? table.read(row) : complete(row);
      return read
        ? [{ ...read, valid_from: row.valid_from, valid_to: row.valid_to }]
        : [];
    }),
  ]);
}

/** The netuid a table's key is under, as SQL over an alias of its rows. */
const subnetColumn = (keys: readonly string[]) =>
  keys.includes("netuid")
    ? (alias: string) => `${alias}.netuid`
    : keys.includes("netuid_index")
      ? (alias: string) => `(${alias}.netuid_index % ${MECHANISM_STRIDE})`
      : null;

/** Every block of a segment at which a netuid's registration began or ended. */
function edgesWithin(
  { registrations }: SubnetRegistrations,
  segment: StateHistorySegment,
) {
  const edges = registrations.flatMap(({ netuid, from, to }) =>
    [from, to].flatMap((block) =>
      block !== null && block >= segment.from && block <= segment.to
        ? [{ netuid, block }]
        : [],
    ),
  );
  return {
    netuids: edges.map((edge) => edge.netuid),
    blocks: edges.map((edge) => edge.block),
  };
}

interface Landed {
  written: number;
  joined: number;
}

/** Land one table's ranges: refuse one that contradicts a held row, join what
 * touches under one value and interval, and insert the rest. */
async function landRanges(
  tx: StateSyncQuery,
  spec: HistoryTable,
  rows: readonly Row[],
  segment: StateHistorySegment,
  subnets: SubnetRegistrations,
): Promise<Landed> {
  if (rows.length === 0) return { written: 0, joined: 0 };
  const { table, start = "valid_from" } = spec;
  const keys = columnsOf(spec.keys);
  const values = columnsOf(spec.values);
  const columns = [...keys, ...values, ...columnsOf(spec.extra ?? [])];
  const all = columns.join(", ");
  const partition = keys.length ? keys.join(", ") : "TRUE";
  const on = (left: string, right: string) =>
    keys.map((name) => `${left}.${name} = ${right}.${name}`).join(" AND ") ||
    "TRUE";
  const valuesOf = (alias: string) =>
    `ROW(${values.map((name) => `${alias}.${name}`).join(", ")})`;
  const json = jsonbParam(rows);
  const incoming =
    `i AS MATERIALIZED (SELECT ${[
      ...spec.keys,
      ...spec.values,
      ...(spec.extra ?? []),
    ]
      .map(([name, expression]) => `${expression} AS ${name}`)
      .join(", ")}, r.valid_from AS lo, r.valid_to AS hi ` +
    `FROM jsonb_to_recordset(?::jsonb) AS r(${spec.record}, valid_from bigint, valid_to bigint))`;
  // The held rows of a posted row's key that overlap or touch it: from the
  // last one begun by its start to the last begun by its end, on the key.
  const near =
    `i JOIN LATERAL (SELECT * FROM ${table} x WHERE ${on("x", "i")} AND x.${start} <= i.hi ` +
    `AND x.${start} >= COALESCE((SELECT max(p.${start}) FROM ${table} p ` +
    `WHERE ${on("p", "i")} AND p.${start} <= i.lo), i.lo)) t ON TRUE`;

  // The blocks at which a netuid became another subnet, or none, and whether
  // a row that begins at one only touches what came before it.
  const subnetOf = subnetColumn(keys);
  const edges = subnetOf ? edgesWithin(subnets, segment) : null;
  const edge = edges ? [edges.netuids, edges.blocks] : [];
  const EDGES = "unnest(?::integer[], ?::bigint[]) AS e(netuid, block)";
  const beginsSubnet = (alias: string) =>
    subnetOf
      ? `EXISTS (SELECT 1 FROM ${EDGES} WHERE e.netuid = ${subnetOf(alias)} AND e.block = ${alias}.lo)`
      : "FALSE";

  const [split] = await tx.query<{ block: string }>(
    `WITH ${incoming} SELECT lo::text AS block FROM (SELECT lo, lag(hi) OVER w AS before, ` +
      `lag(${valuesOf("i")}) OVER w IS NOT DISTINCT FROM ${valuesOf("i")} ` +
      `AND NOT ${beginsSubnet("i")} AS same ` +
      `FROM i WINDOW w AS (PARTITION BY ${partition} ORDER BY lo)) s ` +
      "WHERE before > lo OR (before = lo AND same) LIMIT 1",
    [json, ...edge],
  );
  if (split)
    fail(
      STATE_SYNC_INVALID,
      `${table} rows of one key overlap, or repeat a value, at ${split.block}`,
    );
  const [conflict] = await tx.query<{ block: string }>(
    `WITH ${incoming} SELECT i.lo::text AS block FROM ${near} ` +
      `WHERE t.${start} < i.hi AND (t.valid_to IS NULL OR t.valid_to > i.lo) ` +
      `AND NOT (t.sample_interval IS NOT DISTINCT FROM ?::integer AND ${valuesOf("t")} IS NOT DISTINCT FROM ${valuesOf("i")}) LIMIT 1`,
    [json, segment.interval],
  );
  if (conflict)
    fail(
      STATE_SYNC_CONFLICT,
      `a ${table} row from ${conflict.block} overlaps one already held`,
    );

  if (subnetOf) {
    const [crossing] = await tx.query<{ netuid: number; block: string }>(
      `WITH ${incoming} SELECT e.netuid, e.block::text AS block FROM i JOIN ${EDGES} ` +
        `ON e.netuid = ${subnetOf("i")} AND e.block > i.lo AND e.block < i.hi LIMIT 1`,
      [json, ...edge],
    );
    if (crossing)
      fail(
        STATE_SYNC_CONFLICT,
        `a ${table} row runs across ${crossing.block}, where netuid ${crossing.netuid} became another subnet`,
      );
  }

  // Every piece of a key in order, held or posted. A piece opens a row unless
  // it touches or overlaps the ones before it under their value; the pieces
  // up to the next opening are one row, which is the opening piece's own when
  // that one is held. Two that only touch where the netuid became another
  // subnet stay two.
  const order = `PARTITION BY ${partition} ORDER BY lo, held DESC`;
  const spans =
    `${incoming}, ` +
    `s AS (SELECT DISTINCT ${columns.map((name) => `t.${name}`).join(", ")}, t.${start} AS lo, t.valid_to AS hi ` +
    `FROM ${near} WHERE t.valid_to >= i.lo AND t.sample_interval = ?::integer ` +
    `AND ${valuesOf("t")} IS NOT DISTINCT FROM ${valuesOf("i")}), ` +
    `pieces AS (SELECT ${all}, lo, hi, TRUE AS held FROM s UNION ALL SELECT ${all}, lo, hi, FALSE FROM i), ` +
    `marked AS (SELECT pieces.*, COALESCE(max(hi) OVER before < lo, TRUE) OR ` +
    `lag(${valuesOf("pieces")}) OVER o IS DISTINCT FROM ${valuesOf("pieces")} ` +
    `OR (max(hi) OVER before = lo AND ${beginsSubnet("pieces")}) AS opens FROM pieces ` +
    `WINDOW o AS (${order}), before AS (${order} ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING)), ` +
    `numbered AS (SELECT *, count(*) FILTER (WHERE opens) OVER (${order} ROWS UNBOUNDED PRECEDING) AS island FROM marked), ` +
    `spans AS (SELECT *, max(hi) OVER (PARTITION BY ${partition}, island) AS top FROM numbered)`;
  const touching =
    `EXISTS (SELECT 1 FROM ${table} b WHERE ${on("b", "p")} AND b.valid_to = p.lo ` +
    `AND ${valuesOf("b")} IS DISTINCT FROM ${valuesOf("p")}) ` +
    `OR EXISTS (SELECT 1 FROM i b WHERE ${on("b", "p")} AND b.hi = p.lo)`;
  const [landed] = await tx.query<{ added: number; joined: number }>(
    `WITH ${spans}, ` +
      `grown AS (UPDATE ${table} t SET valid_to = p.top FROM spans p ` +
      `WHERE p.held AND p.opens AND p.top > p.hi AND ${on("t", "p")} AND t.${start} = p.lo RETURNING 1), ` +
      `gone AS (DELETE FROM ${table} t USING spans p ` +
      `WHERE p.held AND NOT p.opens AND ${on("t", "p")} AND t.${start} = p.lo RETURNING 1), ` +
      `added AS (INSERT INTO ${table} (${all}, ${start}, valid_to, sample_interval` +
      `${spec.changeLog ? ", changed_after" : ""}) SELECT ${all}, lo, top, ?::integer` +
      (spec.changeLog
        ? `, CASE WHEN p.lo > ?::bigint OR ${touching} THEN greatest(p.lo - ?::bigint, 0) END`
        : "") +
      " FROM spans p WHERE opens AND NOT held RETURNING 1) " +
      "SELECT (SELECT count(*) FROM added)::integer AS added, " +
      "((SELECT count(*) FROM grown) + (SELECT count(*) FROM gone))::integer AS joined",
    [
      json,
      segment.interval,
      ...edge,
      segment.interval,
      ...(spec.changeLog ? [segment.from, segment.interval] : []),
    ],
  );
  // A row that began its own segment was a first reading. With the one before
  // it now held under another value, it is a change.
  if (spec.changeLog)
    await tx.query(
      `WITH ${incoming} UPDATE ${table} t SET changed_after = greatest(t.${start} - t.sample_interval, 0) ` +
        `FROM i WHERE ${on("t", "i")} AND t.${start} = i.hi AND t.changed_after IS NULL ` +
        `AND t.sample_interval IS NOT NULL AND ${valuesOf("t")} IS DISTINCT FROM ${valuesOf("i")}`,
      [json],
    );
  return { written: Number(landed.added), joined: Number(landed.joined) };
}

interface Floor {
  floor: number;
  complete_from: number;
}

/** A block's time in the chain core, as text for a parameter. */
async function blockTime(
  chain: StateSyncQuery,
  block: number,
): Promise<string | null> {
  // Genesis has no timestamp; the block after it dates the walk's start.
  const [row] = await chain.query<{ produced_at: string | null }>(
    "SELECT produced_at::text AS produced_at FROM blocks " +
      "WHERE network_id = 'finney' AND block_number = ?",
    [Math.max(block, 1)],
  );
  return row?.produced_at ?? null;
}

async function heldFloor(
  tx: StateSyncQuery,
  family: string,
  scope: string,
): Promise<Floor | null> {
  const [row] = await tx.query<{ floor: string; complete_from: string }>(
    "SELECT floor::text AS floor, complete_from::text AS complete_from " +
      "FROM history_floors WHERE family = ? AND scope = ?",
    [family, scope],
  );
  return row
    ? { floor: Number(row.floor), complete_from: Number(row.complete_from) }
    : null;
}

/** The first live block of a family, or of one storage item: read from its
 * rows once, before it holds any history. */
async function firstLiveBlock(
  tx: StateSyncQuery,
  family: string,
  scope: string,
): Promise<number | null> {
  const [pallet, item] = scope.split(".");
  const only =
    scope === ""
      ? { where: "", values: [] }
      : family === "storage"
        ? { where: " WHERE pallet = ? AND item = ?", values: [pallet, item] }
        : {
            where:
              " WHERE item = (SELECT id FROM storage_items WHERE pallet = ? AND item = ?)",
            values: [pallet, item],
          };
  const tables: { table: string; start: string }[] = isEpochFamily(family)
    ? [
        { table: EPOCHS[family].table, start: "block_number" },
        ...(family === "metagraph"
          ? [{ table: DAY_PASSES.table, start: "block_number" }]
          : []),
      ]
    : RANGES[family as StateHistoryRangeFamily].map(
        ({ table, start = "valid_from" }) => ({ table, start }),
      );
  // One pass over each table, for the only time: longer than a request's own
  // statement may take. The walk's own rows are never the live lane's first,
  // whichever item's or subnet's landed before this family's floor was asked.
  await tx.query("SELECT set_config('statement_timeout', '600s', true)");
  const [row] = await tx.query<{ block: string | null }>(
    `SELECT min(m)::text AS block FROM (${tables
      .map(
        ({ table, start }) =>
          `SELECT min(${start}) AS m FROM ${table}${only.where}` +
          (isEpochFamily(family)
            ? ""
            : `${only.where ? " AND" : " WHERE"} sample_interval IS NULL`),
      )
      .join(" UNION ALL ")}) AS f`,
    tables.flatMap(() => only.values),
  );
  if (row.block !== null) return Number(row.block);
  if (scope !== "") return null;
  // A family the live lane reads and has only ever found empty.
  const [seen] = await tx.query<{ block: string }>(
    "SELECT block_number::text AS block FROM observations WHERE family = ?",
    [observationOf(family)],
  );
  return seen ? Number(seen.block) : null;
}

/** The family's floor, or one storage item's, fixed on its first read; null
 * while the live lane has observed nothing of it. */
async function fixedFloor(
  tx: StateSyncQuery,
  chain: StateSyncQuery,
  family: string,
  scope: string,
): Promise<Floor | null> {
  const held = await heldFloor(tx, family, scope);
  if (held) return held;
  // An item the live lane never held has the family's floor.
  const floor =
    (await firstLiveBlock(tx, family, scope)) ??
    (scope === ""
      ? null
      : ((await fixedFloor(tx, chain, family, ""))?.floor ?? null));
  if (floor === null) return null;
  const time = await blockTime(chain, floor);
  await tx.query(
    "INSERT INTO history_floors (family, scope, floor, floor_time, complete_from, complete_from_time) " +
      "VALUES (?, ?, ?, ?::timestamptz, ?, ?::timestamptz) ON CONFLICT DO NOTHING",
    [family, scope, floor, time, floor, time],
  );
  return { floor, complete_from: floor };
}

const lockHistory = (tx: StateSyncQuery, family: string) =>
  tx.query("SELECT pg_advisory_xact_lock(hashtextextended(?, 0))", [
    `state-history:${family}`,
  ]);

/** The floor, fixing it in a transaction of its own where none is held: the
 * read behind it passes over whole tables, so a post refused later must not
 * take it back and leave the next one to read them again. */
async function settledFloor(
  database: StateSyncDatabase,
  chain: StateSyncQuery,
  family: string,
  scope: string,
): Promise<Floor | null> {
  return (
    (await heldFloor(database.read, family, scope)) ??
    (await database.transaction(async (tx) => {
      await lockHistory(tx, family);
      return fixedFloor(tx, chain, family, scope);
    }))
  );
}

/** The floor a post is held to (settledFloor has fixed it, or found none). */
async function floorOf(
  tx: StateSyncQuery,
  family: string,
  scope: string,
): Promise<number> {
  const held = await heldFloor(tx, family, scope);
  return (
    held?.floor ??
    fail(STATE_SYNC_CONFLICT, `${family} has no live row to end at yet`)
  );
}

/** Fix the floor of each subnet a body names: its first live row, or the
 * family's where the live lane holds none of it. As settledFloor does, in a
 * transaction of its own: a subnet's rows are read whole for it, and a post
 * refused later must not leave them to be read again. */
async function settleSubnetFloors(
  database: StateSyncDatabase,
  family: StateHistoryEpochFamily,
  floor: number,
  scopes: readonly number[],
) {
  const held = await database.read.query<{ scope: string }>(
    "SELECT scope FROM history_floors WHERE family = ? AND scope = ANY(?::text[])",
    [family, scopes.map(String)],
  );
  const known = new Set(held.map((row) => Number(row.scope)));
  const missing = [...new Set(scopes)].filter((id) => !known.has(id));
  if (missing.length === 0) return;
  const { table, scope } = EPOCHS[family];
  await database.transaction(async (tx) => {
    await lockHistory(tx, family);
    await tx.query(
      "INSERT INTO history_floors (family, scope, floor, complete_from) " +
        "SELECT ?, n.id::text, f.floor, f.floor FROM unnest(?::integer[]) AS n(id) CROSS JOIN LATERAL (" +
        `SELECT COALESCE((SELECT min(t.block_number) FROM ${table} t WHERE t.${scope} = n.id), ?::bigint) AS floor) f ` +
        "WHERE NOT EXISTS (SELECT 1 FROM history_floors h WHERE h.family = ? AND h.scope = n.id::text) " +
        "ON CONFLICT DO NOTHING",
      [family, missing, floor, family],
    );
  });
}

interface SegmentRow {
  to_block: string;
  sample_interval: number;
  chunks: number;
  received: number;
  row_count: string;
}

/** The segment a body names, or null when nothing of it is held. One that
 * overlaps it under other bounds refuses the body. */
async function heldSegment(
  tx: StateSyncQuery,
  body: { family: string; scope: string; segment: StateHistorySegment },
): Promise<SegmentRow | null> {
  const { from, to, interval } = body.segment;
  const rows = await tx.query<SegmentRow & { from_block: string }>(
    "SELECT s.from_block::text AS from_block, s.to_block::text AS to_block, s.sample_interval, " +
      "s.chunks, s.received, s.row_count::text AS row_count FROM history_segments s " +
      "WHERE s.family = ? AND s.scope = ? AND s.from_block < ? AND s.to_block > ? ORDER BY s.from_block LIMIT 1",
    [body.family, body.scope, to, from],
  );
  const [row] = rows;
  if (!row) return null;
  if (
    Number(row.from_block) !== from ||
    Number(row.to_block) !== to ||
    Number(row.sample_interval) !== interval
  )
    fail(
      STATE_SYNC_CONFLICT,
      `a ${body.family} segment is held from ${row.from_block} to ${row.to_block} every ${row.sample_interval}`,
    );
  return row;
}

/** Record a segment's chunk, and once it is whole move the block public reads
 * go down to: through every whole segment that now touches the ones above. */
async function receiveChunk(
  tx: StateSyncQuery,
  chain: StateSyncQuery,
  body: {
    family: string;
    scope: string;
    segment: StateHistorySegment;
    chunk: { index: number; count: number };
  },
  rows: number,
  hash: string,
): Promise<boolean> {
  const { family, scope, segment, chunk } = body;
  const whole = chunk.index + 1 === chunk.count;
  if (chunk.index === 0)
    await tx.query(
      "INSERT INTO history_segments (family, scope, from_block, to_block, sample_interval, chunks, received, row_count, completed_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, 1, ?, CASE WHEN ?::boolean THEN now() END)",
      [
        family,
        scope,
        segment.from,
        segment.to,
        segment.interval,
        chunk.count,
        rows,
        whole,
      ],
    );
  else
    await tx.query(
      "UPDATE history_segments SET received = received + 1, row_count = row_count + ?, " +
        "completed_at = CASE WHEN ?::boolean THEN now() END " +
        "WHERE family = ? AND scope = ? AND from_block = ?",
      [rows, whole, family, scope, segment.from],
    );
  await tx.query(
    "INSERT INTO history_chunks (family, scope, from_block, chunk, row_count, payload_hash) " +
      "VALUES (?, ?, ?, ?, ?, decode(?, 'hex'))",
    [
      family,
      scope,
      segment.from,
      chunk.index,
      Math.min(rows, 2_147_483_647),
      hash,
    ],
  );
  if (!whole) return false;
  const [reached] = await tx.query<{ block: string; moved: boolean }>(
    "WITH RECURSIVE f AS (SELECT complete_from FROM history_floors WHERE family = ? AND scope = ?), " +
      "down(block) AS (SELECT complete_from FROM f UNION ALL SELECT s.from_block FROM down d " +
      "JOIN history_segments s ON s.family = ? AND s.scope = ? AND s.to_block = d.block AND s.completed_at IS NOT NULL) " +
      "SELECT min(block)::text AS block, min(block) < (SELECT complete_from FROM f) AS moved FROM down",
    [family, scope, family, scope],
  );
  if (reached?.moved)
    await tx.query(
      "UPDATE history_floors SET complete_from = ?, complete_from_time = ?::timestamptz " +
        "WHERE family = ? AND scope = ?",
      [
        reached.block,
        await blockTime(chain, Number(reached.block)),
        family,
        scope,
      ],
    );
  return true;
}

/** Everything a body carries, as one digest: the parsed body, so that two
 * spellings of the same content are one. */
const digest = (body: StateHistoryPost) =>
  createHash("sha256").update(JSON.stringify(body)).digest("hex");

/** A segment's next chunk: its receipt decides, before any row is read. */
async function landChunk(
  tx: StateSyncQuery,
  chain: StateSyncQuery,
  body: Post<"ranges"> | Post<"roots"> | Post<"contracts">,
  subnets: SubnetRegistrations,
): Promise<StateHistoryReceipt> {
  const { family, scope, segment, chunk } = body;
  const hash = digest(body);
  const held = await heldSegment(tx, body);
  const received = held ? Number(held.received) : 0;
  const receipt = (applied: boolean, complete: boolean, landed: Landed) => ({
    family,
    segment,
    chunk: chunk.index,
    applied,
    complete,
    ...landed,
  });
  if (held && Number(held.chunks) !== chunk.count)
    fail(
      STATE_SYNC_CONFLICT,
      `the segment was declared in ${held.chunks} chunks`,
    );
  if (chunk.index < received) {
    const [same] = await tx.query(
      "SELECT 1 FROM history_chunks WHERE family = ? AND scope = ? AND from_block = ? " +
        "AND chunk = ? AND payload_hash = decode(?, 'hex')",
      [family, scope, segment.from, chunk.index, hash],
    );
    if (!same)
      fail(STATE_SYNC_CONFLICT, `chunk ${chunk.index} was received otherwise`);
    return receipt(false, received === chunk.count, { written: 0, joined: 0 });
  }
  if (chunk.index > received)
    fail(STATE_SYNC_CONFLICT, `the segment's next chunk is ${received}`);
  let rows: number;
  let landed: Landed = { written: 0, joined: 0 };
  if (body.kind === "roots") {
    rows = body.rows.length;
    landed = await landRoots(tx, chain, body, Number(held?.row_count ?? 0));
  } else if (body.kind === "contracts") {
    rows = body.codes.length + body.assignments.length + body.storage.length;
    landed = await landContracts(tx, body);
  } else {
    const floor = await floorOf(tx, family, scope);
    if (segment.to > floor)
      fail(STATE_SYNC_CONFLICT, `${family} is live from ${floor}`);
    rows = Object.values(body.lists).flat().length;
    for (const [table, posted] of await rowsByTable(tx, body)) {
      const wrote = await landRanges(tx, table, posted, segment, subnets);
      landed = {
        written: landed.written + wrote.written,
        joined: landed.joined + wrote.joined,
      };
    }
  }
  return receipt(true, await receiveChunk(tx, chain, body, rows, hash), landed);
}

/** Block roots, in order from the segment's first block, each under the hash
 * the chain core holds for it. */
async function landRoots(
  tx: StateSyncQuery,
  chain: StateSyncQuery,
  body: Post<"roots">,
  before: number,
): Promise<Landed> {
  const { segment, chunk, rows } = body;
  const first = segment.from + before;
  const last = first + rows.length - 1;
  if (
    rows.some(([block], index) => block !== first + index) ||
    (chunk.index + 1 === chunk.count
      ? last + 1 !== segment.to
      : last + 1 >= segment.to)
  )
    fail(
      STATE_SYNC_INVALID,
      `expected every block from ${first}, the last chunk's to ${segment.to - 1}`,
    );
  const hashes = new Map(
    (
      await chain.query<{ block: string; hash: string }>(
        "SELECT block_number::text AS block, encode(block_hash, 'hex') AS hash FROM blocks " +
          "WHERE network_id = 'finney' AND block_number BETWEEN ? AND ?",
        [first, last],
      )
    ).map((row) => [Number(row.block), `0x${row.hash}`]),
  );
  const other = rows.find(([block, hash]) => hashes.get(block) !== hash);
  if (other)
    fail(
      STATE_SYNC_CONFLICT,
      `block ${other[0]} is ${hashes.get(other[0]) ?? "not held"} in the chain core`,
    );
  const json = JSON.stringify(
    rows.map(([block_number, , state_root, extrinsics_root]) => ({
      block_number,
      state_root,
      extrinsics_root,
    })),
  );
  const incoming =
    `SELECT r.block_number, ${key("state_root")} AS state_root, ${key("extrinsics_root")} AS extrinsics_root ` +
    "FROM jsonb_to_recordset(?::jsonb) AS r(block_number bigint, state_root text, extrinsics_root text)";
  const written = await tx.query<Counted>(
    `WITH written AS (INSERT INTO block_roots (block_number, state_root, extrinsics_root) ${incoming} ` +
      "ON CONFLICT DO NOTHING RETURNING 1) SELECT count(*)::integer AS n FROM written",
    [json],
  );
  const [changed] = await tx.query<{ block: string }>(
    `SELECT i.block_number::text AS block FROM (${incoming}) i JOIN block_roots b USING (block_number) ` +
      "WHERE (b.state_root, b.extrinsics_root) <> (i.state_root, i.extrinsics_root) LIMIT 1",
    [json],
  );
  if (changed)
    fail(
      STATE_SYNC_CONFLICT,
      `block ${changed.block} is held with other roots`,
    );
  return { written: countOf(written), joined: 0 };
}

/** Contract code, its assignments, and storage changes in one chunk. Code is
 * checked against its hash before any row is written. */
async function landContracts(
  tx: StateSyncQuery,
  body: Post<"contracts">,
): Promise<Landed> {
  for (const code of body.codes) {
    const hash = `0x${bytesToHex(keccak_256(hexToBytes(code.code.slice(2))))}`;
    if (hash !== code.hash)
      fail(STATE_SYNC_INVALID, `contract code ${code.hash} hashes to ${hash}`);
  }
  const named = new Set(body.codes.map((code) => code.hash));
  for (const assignment of body.assignments) {
    if (assignment.code_hash !== null && !named.has(assignment.code_hash))
      fail(
        STATE_SYNC_INVALID,
        `code ${assignment.code_hash} is assigned but not carried by the chunk`,
      );
  }
  const codes = JSON.stringify(body.codes);
  const writtenCodes = await tx.query<Counted>(
    "WITH written AS (INSERT INTO contract_codes (code_hash, code, first_block) " +
      "SELECT decode(substr(r.hash, 3), 'hex'), decode(substr(r.code, 3), 'hex'), r.block_number " +
      "FROM jsonb_to_recordset(?::jsonb) AS r(hash text, code text, block_number bigint) " +
      "ON CONFLICT (code_hash) DO UPDATE SET first_block = LEAST(contract_codes.first_block, EXCLUDED.first_block) " +
      "RETURNING 1) SELECT count(*)::integer AS n FROM written",
    [codes],
  );
  const [otherCode] = await tx.query<{ hash: string }>(
    "SELECT i.hash FROM jsonb_to_recordset(?::jsonb) AS i(hash text, code text, block_number bigint) " +
      "JOIN contract_codes c ON c.code_hash = decode(substr(i.hash, 3), 'hex') " +
      "WHERE c.code <> decode(substr(i.code, 3), 'hex') LIMIT 1",
    [codes],
  );
  if (otherCode)
    fail(
      STATE_SYNC_CONFLICT,
      `contract code ${otherCode.hash} is held otherwise`,
    );

  const assignments = JSON.stringify(body.assignments);
  const assignmentHash =
    "CASE WHEN r.code_hash IS NULL THEN NULL ELSE decode(substr(r.code_hash, 3), 'hex') END";
  const writtenAssignments = await tx.query<Counted>(
    "WITH written AS (INSERT INTO contract_code_changes (account, code_hash, block_number) " +
      "SELECT decode(substr(r.account, 3), 'hex'), " +
      assignmentHash +
      ", r.block_number FROM jsonb_to_recordset(?::jsonb) AS r(account text, code_hash text, block_number bigint) " +
      "ON CONFLICT DO NOTHING RETURNING 1) SELECT count(*)::integer AS n FROM written",
    [assignments],
  );
  const [otherAssignment] = await tx.query<{
    account: string;
    block_number: number;
  }>(
    "SELECT i.account, i.block_number FROM jsonb_to_recordset(?::jsonb) AS i(account text, code_hash text, block_number bigint) " +
      "JOIN contract_code_changes c ON c.account = decode(substr(i.account, 3), 'hex') " +
      "AND c.block_number = i.block_number " +
      "WHERE c.code_hash IS DISTINCT FROM " +
      assignmentHash.replaceAll("r.", "i.") +
      " LIMIT 1",
    [assignments],
  );
  if (otherAssignment)
    fail(
      STATE_SYNC_CONFLICT,
      `contract ${otherAssignment.account} at block ${otherAssignment.block_number} is held with other code`,
    );

  const storage = JSON.stringify(
    body.storage.map((row) => ({
      ...row,
      value: row.value.replace(/^0x(?:00)+/, "0x"),
    })),
  );
  const writtenStorage = await tx.query<Counted>(
    "WITH written AS (INSERT INTO contract_storage_changes (account, slot, block_number, value) " +
      "SELECT decode(substr(r.account, 3), 'hex'), decode(substr(r.slot, 3), 'hex'), r.block_number, " +
      "decode(substr(r.value, 3), 'hex') " +
      "FROM jsonb_to_recordset(?::jsonb) AS r(account text, slot text, block_number bigint, value text) " +
      "ON CONFLICT DO NOTHING RETURNING 1) SELECT count(*)::integer AS n FROM written",
    [storage],
  );
  const [otherStorage] = await tx.query<{
    account: string;
    slot: string;
    block_number: number;
  }>(
    "SELECT i.account, i.slot, i.block_number FROM jsonb_to_recordset(?::jsonb) " +
      "AS i(account text, slot text, block_number bigint, value text) " +
      "JOIN contract_storage_changes c ON c.account = decode(substr(i.account, 3), 'hex') " +
      "AND c.slot = decode(substr(i.slot, 3), 'hex') AND c.block_number = i.block_number " +
      "WHERE c.value <> decode(substr(i.value, 3), 'hex') LIMIT 1",
    [storage],
  );
  if (otherStorage)
    fail(
      STATE_SYNC_CONFLICT,
      `contract ${otherStorage.account} slot ${otherStorage.slot} at block ${otherStorage.block_number} is held with another value`,
    );
  return {
    written:
      countOf(writtenCodes) +
      countOf(writtenAssignments) +
      countOf(writtenStorage),
    joined:
      body.codes.length +
      body.assignments.length +
      body.storage.length -
      countOf(writtenCodes) -
      countOf(writtenAssignments) -
      countOf(writtenStorage),
  };
}

/** One epoch table's rows from a body, as its recordset takes them. */
async function epochRows(
  tx: StateSyncQuery,
  body: Post<"epochs">,
): Promise<[EpochTable, Row[]][]> {
  const table = EPOCHS[body.family];
  switch (body.family) {
    case "metagraph":
      return [
        [table, body.subnets.filter((subnet) => !subnet.day_pass)],
        [DAY_PASSES, body.subnets.filter((subnet) => subnet.day_pass)],
      ];
    case "mechanisms":
      return [
        [
          table,
          body.subnets.flatMap(({ netuid, epoch_block, mechanisms }) =>
            (mechanisms as Row[]).map((mechanism) => ({
              ...mechanism,
              netuid,
              epoch_block,
            })),
          ),
        ],
      ];
    case "subnet-accounts": {
      const subnets = body.subnets as z.infer<
        typeof SubnetAccountsSyncSchema
      >["subnets"];
      const ids = await parameters(
        tx,
        "storage",
        subnets.flatMap((subnet) => subnet.items),
      );
      return [[table, subnetAccountRows(body.family, subnets, ids)]];
    }
    default:
      return [[table, body.subnets]];
  }
}

/** Land one block's epochs: insert what is not held, then require each held
 * one to be the same row, or the live lane's. */
async function landEpochs(
  tx: StateSyncQuery,
  body: Post<"epochs">,
  spec: EpochTable,
  rows: readonly Row[],
): Promise<Landed> {
  if (rows.length === 0) return { written: 0, joined: 0 };
  const { family, block_number: block, block_time: time } = body;
  const byDay = spec === DAY_PASSES;
  const keys = columnsOf(spec.keys);
  // A day pass keeps the epoch it saw as a value; its key is its UTC day.
  const values = [...columnsOf(spec.values), ...(byDay ? ["epoch_block"] : [])];
  const json = jsonbParam(rows);
  const incoming = `i AS MATERIALIZED (SELECT ${[
    ...spec.keys,
    ["epoch_block", "r.epoch_block"] as const,
    ...spec.values,
  ]
    .map(([name, expression]) => `${expression} AS ${name}`)
    .join(
      ", ",
    )} FROM jsonb_to_recordset(?::jsonb) AS r(${spec.record}, epoch_block bigint))`;
  const columns = [...keys, "epoch_block", ...columnsOf(spec.values)].join(
    ", ",
  );
  const written = countOf(
    await tx.query<Counted>(
      `WITH ${incoming}, written AS (INSERT INTO ${spec.table} (${columns}, block_number, block_time) ` +
        `SELECT ${columns}, ?::bigint, ${stamp} FROM i ON CONFLICT DO NOTHING RETURNING 1) ` +
        "SELECT count(*)::integer AS n FROM written",
      [json, block, time],
    ),
  );
  const day = `(${stamp} AT TIME ZONE 'UTC')::date`;
  const valuesOf = (alias: string) =>
    `ROW(${values.map((name) => `${alias}.${name}`).join(", ")})`;
  const held = await tx.query<{
    row_key: string;
    block: string | null;
    live: boolean | null;
    same: boolean;
  }>(
    `WITH ${incoming} SELECT concat_ws(':', ${keys.map((name) => `i.${name}`).join(", ")}, ` +
      `${byDay ? `${day}` : "i.epoch_block"}) AS row_key, t.block_number::text AS block, ` +
      `t.block_number >= f.floor AS live, ${valuesOf("t")} IS NOT DISTINCT FROM ${valuesOf("i")} AS same ` +
      `FROM i JOIN history_floors f ON f.family = ? AND f.scope = i.${spec.scope}::text ` +
      `LEFT JOIN ${spec.table} t ON ${keys.map((name) => `t.${name} = i.${name}`).join(" AND ")} ` +
      `AND ${byDay ? `t.day = ${day}` : "t.epoch_block = i.epoch_block"}`,
    [json, ...(byDay ? [time] : []), family, ...(byDay ? [time] : [])],
  );
  for (const row of held)
    if (!row.live && (Number(row.block ?? -1) !== block || !row.same))
      fail(
        STATE_SYNC_CONFLICT,
        `${family} ${row.row_key} at ${block} is not what ${row.block === null ? "the block" : `block ${row.block}`} holds`,
      );
  // What the live lane already holds is counted with the segment, and stored
  // nowhere.
  const live = held.filter((row) => row.live).map((row) => row.row_key);
  let noted = 0;
  if (live.length > 0) {
    noted = countOf(
      await tx.query<Counted>(
        "WITH noted AS (INSERT INTO history_held (family, row_key, block_number) " +
          "SELECT ?, k, ? FROM unnest(?::text[]) AS k ON CONFLICT DO NOTHING RETURNING 1) " +
          "SELECT count(*)::integer AS n FROM noted",
        [family, block, live],
      ),
    );
    const [elsewhere] = await tx.query<{ row_key: string }>(
      "SELECT row_key FROM history_held WHERE family = ? AND row_key = ANY(?::text[]) " +
        "AND block_number <> ? LIMIT 1",
      [family, live, block],
    );
    if (elsewhere)
      fail(
        STATE_SYNC_CONFLICT,
        `${family} ${elsewhere.row_key} was posted at another block`,
      );
  }
  return { written: written + noted, joined: 0 };
}

/** The subnets a body's epochs belong to, once its block and each epoch's
 * registration are known to be right, with every one's floor fixed. */
async function epochScopes(
  database: StateSyncDatabase,
  chain: StateSyncQuery,
  body: Post<"epochs">,
  subnets: SubnetRegistrations,
): Promise<number[]> {
  const { family, block_number: block } = body;
  // Epoch 0 is a subnet that has run none, and holds none to record.
  if (
    body.subnets.some(
      (subnet) => subnet.epoch_block === 0 || subnet.epoch_block > block,
    )
  )
    fail(STATE_SYNC_INVALID, `an epoch is 0, or is after block ${block}`);
  const [held] = await chain.query<{ hash: string; ms: string | null }>(
    "SELECT encode(block_hash, 'hex') AS hash, " +
      "(extract(epoch FROM produced_at) * 1000)::bigint::text AS ms FROM blocks " +
      "WHERE network_id = 'finney' AND block_number = ?",
    [block],
  );
  if (
    `0x${held?.hash}` !== body.block_hash ||
    Number(held?.ms) !== body.block_time
  )
    fail(
      STATE_SYNC_CONFLICT,
      `block ${block} has another hash or time in the chain core`,
    );
  const floor = await floorOf(database.read, family, "");
  const scopes = body.subnets.map((subnet) =>
    Number(subnet[EPOCHS[family].scope]),
  );
  // A reused netuid's older epoch is another subnet's.
  body.subnets.forEach((subnet, at) => {
    const netuid = scopes[at] % MECHANISM_STRIDE;
    const held = registrationAt(subnets, netuid, block);
    if (!held || subnet.epoch_block < held.from)
      fail(
        STATE_SYNC_CONFLICT,
        `subnet ${netuid} at ${block} was ${held ? `registered at ${held.from}, after epoch ${subnet.epoch_block}` : "not registered"}`,
      );
  });
  await settleSubnetFloors(database, family, floor, scopes);
  return scopes;
}

async function landEpochBody(
  tx: StateSyncQuery,
  body: Post<"epochs">,
  scopes: readonly number[],
): Promise<StateHistoryReceipt> {
  const { family, block_number: block } = body;
  const [live] = await tx.query<{ scope: string; floor: string }>(
    "SELECT scope, floor::text AS floor FROM history_floors " +
      "WHERE family = ? AND scope = ANY(?::text[]) AND floor <= ? LIMIT 1",
    [family, scopes.map(String), block],
  );
  if (live)
    fail(
      STATE_SYNC_CONFLICT,
      `${family} ${live.scope} is live from ${live.floor}`,
    );
  let written = 0;
  for (const [table, rows] of await epochRows(tx, body))
    written += (await landEpochs(tx, body, table, rows)).written;
  if (family === "metagraph") {
    const [both] = await tx.query<{ netuid: number }>(
      "SELECT e.netuid FROM metagraph_epochs e JOIN metagraph_day_passes d USING (netuid, block_number) " +
        "WHERE e.netuid = ANY(?::integer[]) AND e.block_number = ? LIMIT 1",
      [scopes, block],
    );
    if (both)
      fail(
        STATE_SYNC_CONFLICT,
        `subnet ${both.netuid} at ${block} is both an epoch and a day pass`,
      );
  }
  if (written > 0) {
    const [closed] = await tx.query(
      "SELECT 1 FROM history_segments WHERE family = ? AND scope = '' " +
        "AND from_block <= ? AND to_block > ? AND completed_at IS NOT NULL",
      [family, block, block],
    );
    if (closed)
      fail(STATE_SYNC_CONFLICT, `the segment holding ${block} is closed`);
  }
  return { family, applied: written > 0, complete: false, written, joined: 0 };
}

/** Close an epoch family's segment: it is whole once it holds every row the
 * walk says it posted there. */
async function closeSegment(
  tx: StateSyncQuery,
  chain: StateSyncQuery,
  body: Post<"close">,
): Promise<StateHistoryReceipt> {
  const { family, scope, segment } = body;
  const receipt = (applied: boolean) => ({
    family,
    segment,
    applied,
    complete: true,
    written: 0,
    joined: 0,
  });
  const floor = await floorOf(tx, family, "");
  if (segment.to > floor)
    fail(STATE_SYNC_CONFLICT, `${family} is live from ${floor}`);
  const held = await heldSegment(tx, body);
  if (held) {
    if (Number(held.row_count) !== body.rows)
      fail(
        STATE_SYNC_CONFLICT,
        `the segment is closed at ${held.row_count} rows`,
      );
    return receipt(false);
  }
  const tables = [
    EPOCHS[family],
    ...(family === "metagraph" ? [DAY_PASSES] : []),
  ];
  const range = [family, segment.from, segment.to];
  const [counted] = await tx.query<{ n: string }>(
    `SELECT sum(n)::text AS n FROM (${tables
      .map(
        ({ table, scope: column, within }) =>
          `SELECT count(*) AS n FROM (SELECT scope::integer AS id FROM history_floors WHERE family = ? AND scope <> '') f ` +
          `JOIN ${table} t ON t.${column} = f.id ${within ?? ""} WHERE t.block_number >= ? AND t.block_number < ?`,
      )
      .join(
        " UNION ALL ",
      )} UNION ALL SELECT count(*) FROM history_held WHERE family = ? AND block_number >= ? AND block_number < ?) c`,
    [...tables.flatMap(() => range), ...range],
  );
  if (Number(counted.n) !== body.rows)
    fail(
      STATE_SYNC_CONFLICT,
      `the segment holds ${counted.n} rows, not ${body.rows}`,
    );
  await receiveChunk(
    tx,
    chain,
    { family, scope, segment, chunk: { index: 0, count: 1 } },
    body.rows,
    digest(body),
  );
  return receipt(true);
}

/** Give up an unfinished segment: its receipt goes, its rows stay. */
async function dropSegment(
  tx: StateSyncQuery,
  body: Post<"drop">,
): Promise<StateHistoryReceipt> {
  const held = await heldSegment(tx, body);
  if (held && Number(held.received) === Number(held.chunks))
    fail(STATE_SYNC_CONFLICT, "a whole segment is never dropped");
  if (held)
    await tx.query(
      "DELETE FROM history_segments WHERE family = ? AND scope = ? AND from_block = ?",
      [body.family, body.scope, body.segment.from],
    );
  return {
    family: body.family,
    segment: body.segment,
    applied: held !== null,
    complete: false,
    written: 0,
    joined: 0,
  };
}

/** One history post, in a transaction of its own. */
export async function writeStateHistory(
  database: StateSyncDatabase,
  chain: StateSyncQuery,
  body: StateHistoryPost,
): Promise<StateHistoryReceipt> {
  if (
    body.kind !== "roots" &&
    body.kind !== "contracts" &&
    body.kind !== "drop"
  )
    await settledFloor(
      database,
      chain,
      body.family,
      body.kind === "epochs" ? "" : body.scope,
    );
  // Which subnet a netuid was at every block the post speaks of.
  const subnets = await readSubnetRegistrations(database.read);
  const last = body.kind === "epochs" ? body.block_number : body.segment.to - 1;
  if (subnets.through < last)
    fail(STATE_SYNC_BUSY, `subnets are observed through ${subnets.through}`);
  const scopes =
    body.kind === "epochs"
      ? await epochScopes(database, chain, body, subnets)
      : [];
  return database.transaction(async (tx) => {
    await lockHistory(tx, body.family);
    switch (body.kind) {
      case "ranges":
      case "roots":
      case "contracts":
        return landChunk(tx, chain, body, subnets);
      case "epochs":
        return landEpochBody(tx, body, scopes);
      case "close":
        return closeSegment(tx, chain, body);
      case "drop":
        return dropSegment(tx, body);
    }
  });
}

/** The segments one page of the coverage read lists. */
const HISTORY_SEGMENT_PAGE = 1_000;

/** What a family's history holds, fixing its floor on the first read. */
export async function readStateHistory(
  database: StateSyncDatabase,
  chain: StateSyncQuery,
  family: string,
  scope: string,
  after: number,
): Promise<StateHistoryCoverage | null> {
  if (!isStateHistoryFamily(family)) return null;
  const floor = HEAD_FAMILIES.has(family)
    ? null
    : await settledFloor(database, chain, family, scope);
  const coverage = await database.read.query<{
    from: string;
    to: string;
    interval: number;
  }>(
    'SELECT min(from_block)::text AS "from", max(to_block)::text AS "to", sample_interval AS "interval" ' +
      "FROM (SELECT *, count(*) FILTER (WHERE opens) OVER (ORDER BY from_block) AS island FROM (" +
      "SELECT from_block, to_block, sample_interval, (lag(to_block) OVER o, lag(sample_interval) OVER o) " +
      "IS DISTINCT FROM (from_block, sample_interval) AS opens FROM history_segments " +
      "WHERE family = ? AND scope = ? AND completed_at IS NOT NULL WINDOW o AS (ORDER BY from_block)) s) t " +
      "GROUP BY island, sample_interval ORDER BY min(from_block)",
    [family, scope],
  );
  const segments = await database.read.query<
    SegmentRow & { from_block: string }
  >(
    "SELECT s.from_block::text AS from_block, s.to_block::text AS to_block, s.sample_interval, s.chunks, " +
      "s.received, s.row_count::text AS row_count FROM history_segments s " +
      "WHERE s.family = ? AND s.scope = ? AND s.from_block > ? ORDER BY s.from_block LIMIT ?",
    [family, scope, after, HISTORY_SEGMENT_PAGE],
  );
  const subnets = isEpochFamily(family)
    ? await database.read.query<{ scope: string; floor: string }>(
        "SELECT scope, floor::text AS floor FROM history_floors " +
          "WHERE family = ? AND scope <> '' ORDER BY scope::integer",
        [family],
      )
    : [];
  return {
    family,
    // Block roots and contract state have no live lane to wait for; any other
    // family is ready once its live lane has observed it.
    ready: floor !== null || HEAD_FAMILIES.has(family),
    floor: floor?.floor ?? null,
    complete_from: floor?.complete_from ?? null,
    subnet_floors: Object.fromEntries(
      subnets.map((row) => [row.scope, Number(row.floor)]),
    ),
    coverage: coverage.map((row) => ({
      from: Number(row.from),
      to: Number(row.to),
      interval: Number(row.interval),
    })),
    segments: segments.map((row) => ({
      from: Number(row.from_block),
      to: Number(row.to_block),
      interval: Number(row.sample_interval),
      chunks: Number(row.chunks),
      received: Number(row.received),
      rows: Number(row.row_count),
      whole: Number(row.received) === Number(row.chunks),
    })),
    next:
      segments.length === HISTORY_SEGMENT_PAGE
        ? Number(segments[segments.length - 1].from_block)
        : null,
  };
}
