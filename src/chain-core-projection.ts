// The windowed-aggregate lanes (src/projection-lanes.ts), computed from the
// chain core (ADR 0029 phase 1) where the native application binds it.
//
// The lanes were written against the lakehouse's four decoded tables, which
// nothing produces on the native deployment, so every chain-scope card served
// its declined floor while the chain core held the same rows. Each lakehouse
// table maps here to a derived table over the core in the lakehouse's column
// shape (generated/lakehouse/schema.json), so the lanes' statements run as
// they are and the core answers them.
//
// Completeness is read from chain.coverage, never assumed. A statement whose
// window reaches past the first block a family holds completely is refused,
// so a lane never publishes a short window as a whole one, and a statement
// with no window at all (a history read) is refused unless its family holds
// every block from genesis. The one exception is `blocks`, read newest first
// under a row limit, which the core answers whole inside its window.

import type { HistoricalQueryReader } from "./history-readers.ts";
import {
  chainCoreNetwork,
  chainViewsStore,
  type ChainViewsStore,
} from "./chain-core-read.ts";
import { LAKEHOUSE_NAMESPACES, type ChainNetworkId } from "./chain-network.ts";
import {
  CHAIN_FIREHOSE_TOPICS,
  type ChainFirehoseTopic,
} from "./chain-firehose-topics.ts";
import {
  projectionComputeEnv,
  type ProjectionFloors,
} from "./projection-compute-context.ts";
import { weightSetNetuidSql } from "./weight-set-netuid.ts";

/** The lakehouse's four decoded tables, which the core stands in for. */
export const CHAIN_CORE_LAKE_TABLES = CHAIN_FIREHOSE_TOPICS;
export type ChainCoreLakeTable = ChainFirehoseTopic;

/** Where a lakehouse table's rows start being whole: the first block its
 * chain-core families hold completely, and that block's own time. */
export interface ChainCoreLakeFloor {
  block: number;
  ms: number;
}
export type ChainCoreLakeFloors = Readonly<
  Record<ChainCoreLakeTable, ChainCoreLakeFloor | null>
>;

/**
 * The chain.coverage families each lakehouse table reads. `account_events`
 * reads two: the account index, and the events table for the WeightsSet rows
 * the index cannot hold (they name no account), so it is whole only where
 * both are.
 */
const FAMILIES: Readonly<Record<ChainCoreLakeTable, readonly string[]>> = {
  blocks: ["blocks"],
  extrinsics: ["extrinsics"],
  chain_events: ["events"],
  account_events: ["account_events", "events"],
};

const NAMESPACE_NETWORK = new Map<string, ChainNetworkId>([
  [LAKEHOUSE_NAMESPACES.mainnet, "mainnet"],
  [LAKEHOUSE_NAMESPACES.testnet, "testnet"],
]);

const TIME = "chain.epoch_ms(COALESCE(b.produced_at, b.observed_at))";
/** The block a row was produced in, for its time. `bound` is the window's
 * first-block conjunct, restated on `b`: PostgreSQL carries the join's
 * equality across to the other side but never an inequality, so bounded on
 * the base table alone the window read every block of the network and kept
 * only the window's by the time expression, a whole-table scan under every
 * windowed lane (a third of the planned cost of a 30-day chain/activity statement,
 * read from its logged plan, 2026-12-04). */
const BLOCK = (alias: string, bound: string) =>
  `JOIN chain.blocks b ON b.network_id = ${alias}.network_id ` +
  `AND b.block_number = ${alias}.block_number${bound.replace("{}", "b")}`;
const TAO = (rao: string) => `${rao}::float8 / 1e9`;

/**
 * One tuple position of an event's arguments, read the way the producer's
 * decoder reads it: a bare integer, or the one field of a newtype
 * (`[[128], 20]` is netuid 128, uid 20), and only inside a u16.
 */
function position(index: number): string {
  const at = `e.args->${index}`;
  const value =
    `(CASE jsonb_typeof(${at}) WHEN 'number' THEN (${at})::text::numeric ` +
    `WHEN 'array' THEN CASE jsonb_typeof(${at}->0) WHEN 'number' ` +
    `THEN (${at}->0)::text::numeric END END)`;
  return `(CASE WHEN ${value} BETWEEN 0 AND 65535 THEN ${value}::int END)`;
}

/** The one event the account table reads from the events table. */
const WEIGHTS_SET = "WeightsSet";

/** A WeightsSet's subnet: its first argument is the chain's storage index
 * (netuid + mechanism * 4096), read as chain.weight_set_netuid reads it. */
const WEIGHTS_NETUID = weightSetNetuidSql(position(0));

/** The event kinds a statement reads from the account index: their names,
 * and the ids chain.event_kinds holds under them. */
export interface ChainCoreLakeKind {
  names: readonly string[];
  ids: readonly number[];
}

/**
 * The derived table standing in for one lakehouse table on one network, its
 * rows from `firstBlock` up when the statement reads a window: a constant
 * bound on the chunking column, so the columnstore opens only the chunks the
 * window can hold. Unbounded, every `observed_at >= cutoff` filter read every
 * chunk, since the time is the block's and only the join knows it, and the
 * lanes' 7-day aggregates ran into the 30 s statement timeout every few
 * minutes (measured 2026-12-01).
 *
 * `kind`, for the account index, is the kinds the statement reads it for
 * (accountEventsKinds): their ids filter the base table as constants, so the
 * columnstore's bloom(kind) skips every batch with none, and the WeightsSet
 * rows from the events table are read only when WeightsSet is one of them.
 * Filtered after the union by the kind's name, a 30-day transfer leaderboard
 * read every account event of the window and every WeightsSet event beside
 * it into the 30 s statement timeout (2026-12-03).
 */
export function chainCoreLakeTable(
  table: ChainCoreLakeTable,
  network: ChainNetworkId,
  firstBlock: number | null = null,
  kind: ChainCoreLakeKind | null = null,
): string {
  // A closed set of two names (chainCoreNetwork), never caller input, and a
  // block height the reader read and checked as a safe integer.
  const bound =
    firstBlock === null ? "" : ` AND {}.block_number >= ${firstBlock}`;
  const where = (alias: string) =>
    `${alias}.network_id = '${chainCoreNetwork(network)}'` +
    bound.replace("{}", alias);
  switch (table) {
    case "blocks":
      return (
        // The header's parent hash and Aura author (migration 0067), which
        // the blocks summary counts; null for a block the header repair has
        // not reached.
        "(SELECT b.block_number, '0x' || encode(b.block_hash, 'hex') " +
        "AS block_hash, '0x' || encode(b.parent_hash, 'hex') AS parent_hash, " +
        "au.ss58 AS author, b.extrinsic_count, b.event_count, b.spec_version, " +
        `${TIME} AS observed_at FROM chain.blocks b ` +
        `LEFT JOIN chain.accounts au ON au.account = b.author WHERE ${where("b")})`
      );
    case "extrinsics":
      return (
        "(SELECT x.block_number, x.extrinsic_index, " +
        "'0x' || encode(x.extrinsic_hash, 'hex') AS extrinsic_hash, " +
        "a.ss58 AS signer, c.pallet AS call_module, c.name AS call_function, " +
        `x.success, ${TAO("x.fee_rao")} AS fee_tao, ` +
        `${TAO("x.tip_rao")} AS tip_tao, x.args::text AS call_args, ` +
        `${TIME} AS observed_at FROM chain.extrinsics x ${BLOCK("x", bound)} ` +
        "LEFT JOIN chain.accounts a ON a.account = x.signer " +
        `LEFT JOIN chain.calls c ON c.call = x.call WHERE ${where("x")})`
      );
    case "chain_events":
      return (
        "(SELECT e.block_number, e.event_index, k.pallet, k.name AS method, " +
        "e.args::text AS args, CASE e.phase WHEN 0 THEN 'Initialization' " +
        "WHEN 1 THEN 'ApplyExtrinsic' ELSE 'Finalization' END AS phase, " +
        `e.extrinsic_index, ${TIME} AS observed_at FROM chain.events e ` +
        `${BLOCK("e", bound)} JOIN chain.event_kinds k ON k.kind = e.kind ` +
        `WHERE ${where("e")})`
      );
    case "account_events": {
      // The ids are checked safe integers (chainCoreProjectionReader); names
      // no id holds select nothing.
      const kinds =
        kind === null
          ? ""
          : kind.ids.length
            ? ` AND e.kind IN (${kind.ids.join(", ")})`
            : " AND false";
      const index =
        "SELECT e.block_number, e.event_index, e.extrinsic_index, " +
        "k.name AS event_kind, h.ss58 AS hotkey, c.ss58 AS coldkey, " +
        `e.netuid, e.uid, ${TAO("e.amount_rao")} AS amount_tao, ` +
        `${TAO("e.alpha_rao")} AS alpha_amount, ${TIME} AS observed_at ` +
        `FROM chain.account_events e ${BLOCK("e", bound)} ` +
        "JOIN chain.event_kinds k ON k.kind = e.kind " +
        "LEFT JOIN chain.accounts h ON h.account = e.hotkey " +
        "LEFT JOIN chain.accounts c ON c.account = e.coldkey " +
        `WHERE ${where("e")}${kinds}`;
      if (kind !== null && !kind.names.includes(WEIGHTS_SET))
        return `(${index})`;
      return (
        `(${index} UNION ALL ` +
        "SELECT e.block_number, e.event_index, e.extrinsic_index, " +
        'k.name AS event_kind, NULL::text COLLATE "C" AS hotkey, ' +
        'NULL::text COLLATE "C" AS coldkey, ' +
        `${WEIGHTS_NETUID} AS netuid, ${position(1)} AS uid, ` +
        "NULL::float8 AS amount_tao, NULL::float8 AS alpha_amount, " +
        `${TIME} AS observed_at FROM chain.events e ${BLOCK("e", bound)} ` +
        "JOIN chain.event_kinds k ON k.kind = e.kind " +
        `AND k.pallet = 'SubtensorModule' AND k.name = '${WEIGHTS_SET}' ` +
        `WHERE ${where("e")})`
      );
    }
  }
}

function isLakeTable(value: string): value is ChainCoreLakeTable {
  return (CHAIN_CORE_LAKE_TABLES as readonly string[]).includes(value);
}

const REFERENCE = /\b(chain_testnet|chain)\.([a-z_]+)\b/g;
const CUTOFF = /\bobserved_at\s*>=\s*(\d+)/g;

const ACCOUNT_EVENTS = /\b(?:chain_testnet|chain)\.account_events\b/g;
const KIND_NAME = "'([A-Za-z0-9_]+)'";
/** An account-table reference whose own WHERE starts with its kinds, as
 * `event_kind = 'A'` or `event_kind IN ('A', 'B')`, that conjunct ending where
 * the next one, the clause or the statement does. */
const ACCOUNT_EVENTS_OF_KINDS = new RegExp(
  "\\b(?:chain_testnet|chain)\\.account_events\\s+WHERE\\s+event_kind\\s*" +
    `(?:=\\s*${KIND_NAME}|IN\\s*\\(\\s*(${KIND_NAME}(?:\\s*,\\s*${KIND_NAME})*)\\s*\\))` +
    "(?=\\s+(?:AND|GROUP|ORDER|LIMIT)\\b|\\s*\\)|\\s*$)",
  "g",
);

/**
 * The event kinds a statement reads the account table for, sorted, or null:
 * every reference to it is filtered by its own WHERE to the same kinds as a
 * conjunct (`FROM chain.account_events WHERE event_kind = 'Transfer' AND
 * ...`), and the statement has no OR that could widen a WHERE past it. Then no
 * row of another kind reaches the statement, and the derived table need hold
 * none. Anything else, null, which leaves the table whole.
 */
export function accountEventsKinds(sql: string): string[] | null {
  if (/\bOR\b/i.test(sql)) return null;
  const references = [...sql.matchAll(ACCOUNT_EVENTS)].length;
  const sets = [...sql.matchAll(ACCOUNT_EVENTS_OF_KINDS)].map((match) =>
    [
      ...new Set(
        match[1] !== undefined
          ? [match[1]]
          : [...match[2]!.matchAll(/'([A-Za-z0-9_]+)'/g)].map(
              (name) => name[1]!,
            ),
      ),
    ].sort(),
  );
  // A name is [A-Za-z0-9_]+, so a comma joins a set into one key.
  const keys = new Set(sets.map((set) => set.join(",")));
  return references > 0 && sets.length === references && keys.size === 1
    ? sets[0]!
    : null;
}

/**
 * A lane statement with each lakehouse table replaced by its chain-core
 * derived table, or null when the core cannot answer it whole: a table it
 * does not map, a family with no window, a window that starts before the
 * family's floor, or a history read over a family that does not start at
 * genesis. `kind` narrows the account table to the kinds the statement reads
 * it for (accountEventsKinds), and is the caller's to have checked.
 */
export function chainCoreLakeStatement(
  sql: string,
  floors: Readonly<Partial<Record<ChainNetworkId, ChainCoreLakeFloors>>>,
  firstBlocks: Readonly<Partial<Record<ChainNetworkId, number>>> = {},
  kind: ChainCoreLakeKind | null = null,
): string | null {
  const cutoffs = [...sql.matchAll(CUTOFF)].map((match) => Number(match[1]));
  let whole = true;
  const text = sql.replace(
    REFERENCE,
    (reference, namespace: string, table: string) => {
      const network = NAMESPACE_NETWORK.get(namespace);
      if (network === undefined || !isLakeTable(table)) {
        whole = false;
        return reference;
      }
      const floor = floors[network]?.[table];
      if (!floor) {
        whole = false;
        return reference;
      }
      const covered =
        cutoffs.length > 0
          ? cutoffs.every((cutoff) => cutoff >= floor.ms)
          : table === "blocks" || floor.block === 0;
      if (!covered) whole = false;
      return chainCoreLakeTable(
        table,
        network,
        firstBlocks[network] ?? null,
        table === "account_events" ? kind : null,
      );
    },
  );
  return whole && text !== sql ? text : null;
}

const FLOORS_SQL =
  "SELECT c.family, c.complete_from AS floor_block, " +
  "chain.epoch_ms(COALESCE(b.produced_at, b.observed_at)) AS floor_ms " +
  "FROM chain.coverage c JOIN chain.blocks b " +
  "ON b.network_id = c.network_id AND b.block_number = c.complete_from " +
  "WHERE c.network_id = ?";

type FloorRow = { family: unknown; floor_block: unknown; floor_ms: unknown };

const NO_FLOORS: ChainCoreLakeFloors = Object.freeze({
  blocks: null,
  extrinsics: null,
  chain_events: null,
  account_events: null,
});

/** Each lakehouse table's floor on one network; every one null when the
 * coverage cannot be read, which refuses every statement. */
export async function readChainCoreLakeFloors(
  store: ChainViewsStore,
  network: ChainNetworkId,
): Promise<ChainCoreLakeFloors> {
  let rows: FloorRow[];
  try {
    rows = await store.query<FloorRow>(FLOORS_SQL, [chainCoreNetwork(network)]);
  } catch {
    return NO_FLOORS;
  }
  const families = new Map<string, ChainCoreLakeFloor>();
  for (const row of rows) {
    const block = Number(row.floor_block);
    const ms = Number(row.floor_ms);
    if (
      typeof row.family === "string" &&
      Number.isSafeInteger(block) &&
      block >= 0 &&
      Number.isSafeInteger(ms) &&
      ms >= 0
    )
      families.set(row.family, { block, ms });
  }
  const floor = (table: ChainCoreLakeTable): ChainCoreLakeFloor | null => {
    let latest: ChainCoreLakeFloor | null = null;
    for (const family of FAMILIES[table]) {
      const value = families.get(family);
      if (!value) return null;
      if (!latest || value.ms > latest.ms) latest = value;
    }
    return latest;
  };
  return Object.freeze({
    blocks: floor("blocks"),
    extrinsics: floor("extrinsics"),
    chain_events: floor("chain_events"),
    account_events: floor("account_events"),
  });
}

/** A lane's row: the lanes' reader contract (HistoricalQueryReader) hands
 * each lane open rows, and the lane parses its own columns. */
export type ChainCoreLakeRow = Record<string, unknown>;

/** (network, window start ms, network): the first block produced at or after
 * a window's start, through `blocks_produced_at` (block times only rise), or
 * one past the newest block when none is, so an empty window opens no chunk. */
const WINDOW_FIRST_BLOCK_SQL =
  "SELECT COALESCE((SELECT block_number FROM chain.blocks WHERE network_id = ? " +
  "AND produced_at >= to_timestamp(?::float8 / 1000) ORDER BY produced_at LIMIT 1), " +
  "(SELECT COALESCE(max(block_number) + 1, 0) FROM chain.blocks WHERE network_id = ?)) " +
  "AS first_block";

/** (names...): the ids chain.event_kinds holds under some event names. */
const kindIdsSql = (count: number) =>
  "SELECT kind FROM chain.event_kinds WHERE name IN (" +
  new Array(count).fill("?").join(", ") +
  ")";

/** The earliest window a statement reads, or null when it reads none. */
function windowStart(sql: string): number | null {
  const cutoffs = [...sql.matchAll(CUTOFF)].map((match) => Number(match[1]));
  return cutoffs.length ? Math.min(...cutoffs) : null;
}

/** The lanes' query reader over the chain core: a refused statement is a
 * declined read, the lanes' own null. A windowed statement reads from the
 * first block of its earliest window: every lane filters its window as
 * `observed_at >= cutoff` on each table it reads, so no row below that block
 * is one it counts. Each first block is read once per window start. A
 * statement that reads the account table for its event kinds
 * (accountEventsKinds) reads only their rows, by their ids, read once per set
 * of names. */
export function chainCoreProjectionReader(
  store: ChainViewsStore,
  floors: Readonly<Partial<Record<ChainNetworkId, ChainCoreLakeFloors>>>,
): HistoricalQueryReader {
  const firstBlocks = new Map<string, Promise<number>>();
  const firstBlock = (network: ChainNetworkId, since: number) => {
    const key = `${network}:${since}`;
    let found = firstBlocks.get(key);
    if (!found) {
      const name = chainCoreNetwork(network);
      found = store
        .query<{
          first_block: unknown;
        }>(WINDOW_FIRST_BLOCK_SQL, [name, since, name])
        .then(([row]) => {
          const block = Number(row?.first_block ?? Number.NaN);
          if (!Number.isSafeInteger(block) || block < 0)
            throw new Error("window first block unreadable");
          return block;
        });
      firstBlocks.set(key, found);
    }
    return found;
  };
  const kindIds = new Map<string, Promise<number[]>>();
  const accountKind = async (
    names: string[] | null,
  ): Promise<ChainCoreLakeKind | null> => {
    if (names === null) return null;
    const key = names.join(",");
    let found = kindIds.get(key);
    if (!found) {
      found = store
        .query<{ kind: unknown }>(kindIdsSql(names.length), names)
        .then((rows) =>
          rows.map((row) => {
            const id = Number(row.kind);
            if (!Number.isSafeInteger(id) || id < 0)
              throw new Error("event kind id unreadable");
            return id;
          }),
        );
      kindIds.set(key, found);
    }
    return { names, ids: await found };
  };
  return async (_env, sql) => {
    if (chainCoreLakeStatement(sql, floors) === null) return null;
    try {
      const since = windowStart(sql);
      const bounds: Partial<Record<ChainNetworkId, number>> = {};
      if (since !== null)
        for (const [, namespace] of sql.matchAll(REFERENCE)) {
          const network = NAMESPACE_NETWORK.get(namespace!)!;
          bounds[network] ??= await firstBlock(network, since);
        }
      const kind = await accountKind(accountEventsKinds(sql));
      return await store.query<ChainCoreLakeRow>(
        chainCoreLakeStatement(sql, floors, bounds, kind)!,
      );
    } catch {
      return null;
    }
  };
}

/**
 * The environment the lanes compute in when the chain core is bound: its
 * reader, one capture time, and each network's window floors, so a lane
 * computes only the windows the core holds whole. Null without a core, which
 * leaves the deployment's own owner in place.
 */
export async function chainCoreProjectionEnv(
  env: Env,
  networks: readonly ChainNetworkId[],
  now: number = Date.now(),
): Promise<Env | null> {
  const store = chainViewsStore(env);
  if (!store) return null;
  const floors: Partial<Record<ChainNetworkId, ChainCoreLakeFloors>> = {};
  const windows: Partial<Record<ChainNetworkId, ProjectionFloors>> = {};
  for (const network of networks) {
    const read = await readChainCoreLakeFloors(store, network);
    floors[network] = read;
    windows[network] = Object.fromEntries(
      CHAIN_CORE_LAKE_TABLES.map((table) => [table, read[table]?.ms ?? null]),
    );
  }
  return projectionComputeEnv(env, {
    query: chainCoreProjectionReader(store, floors),
    now,
    floors: windows,
  });
}
