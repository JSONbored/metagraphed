// The state-sync writer (ADR 0029 phases 2 and 3, migration 0070): a
// producer's pass over one family of chain state at one finalized block,
// landed as validity ranges (or per-epoch rows) in the `state` schema. It is
// handed the `state` source, whose search_path is the schema, so its
// statements name the tables unqualified; and the chain core's read source,
// to refuse a block the chain core holds under another hash.
//
// A pass may arrive as several chunks, each answering for a declared range of
// its family's key. One chunk is one transaction, serialized per family by an
// advisory lock:
//
//   1. state.walks admits the chunk: a newer block starts a new pass, the
//      pass's own block continues it (a chunk already applied is a no-op),
//      and an older block is refused, so two passes never interleave;
//   2. the family's tables are diffed against the chunk inside its range:
//      a current row the chunk does not carry with the same values closes at
//      the block, and a carried row with no equal current row opens;
//   3. once every chunk of the pass has landed, state.observations records
//      the family's block.

import type {
  BalancesSyncSchema,
  ChainParamsSyncSchema,
  ChildKeysSyncSchema,
  HotkeyAlphaSyncSchema,
  MetagraphSyncSchema,
  StakeSharesSyncSchema,
  StateSync,
  SubnetHyperparamsSyncSchema,
  SubnetIdentitiesSyncSchema,
  SubnetsSyncSchema,
  TakesSyncSchema,
} from "../../schemas-src/state-sync.ts";
import type { z } from "zod";
import {
  STATE_SYNC_CONFLICT,
  STATE_SYNC_INVALID,
  STATE_SYNC_STALE,
  type StateSyncDatabase,
  type StateSyncQuery,
  type StateSyncReceipt,
  type StateSyncStore,
} from "../state-sync-store.ts";

const fail = (kind: string, reason: string): never => {
  throw new Error(`${kind}: ${reason}`);
};

/** Each family's table name in state.walks and state.observations, and the
 * advisory lock its chunks serialize on (ADR 0029, migration 0070). */
const FAMILIES: Readonly<
  Record<StateSync["family"], { name: string; lock: number }>
> = Object.freeze({
  subnets: { name: "subnets", lock: 74_660_691 },
  "subnet-identities": { name: "subnet_identities", lock: 74_660_692 },
  "subnet-hyperparams": { name: "subnet_hyperparams", lock: 74_660_693 },
  "chain-params": { name: "chain_params", lock: 74_660_700 },
  metagraph: { name: "metagraph", lock: 74_660_694 },
  "stake-shares": { name: "stake_shares", lock: 74_660_695 },
  "hotkey-alpha": { name: "hotkey_alpha", lock: 74_660_696 },
  balances: { name: "balances", lock: 74_660_697 },
  "child-keys": { name: "child_keys", lock: 74_660_698 },
  takes: { name: "takes", lock: 74_660_699 },
});

const ZERO_KEY = `0x${"0".repeat(64)}`;
const KEY_FLOOR = ZERO_KEY;
const KEY_CEILING = `0x${"f".repeat(64)}`;

/** A 0x-prefixed key as the bytea it names, in SQL over a recordset row. */
const key = (column: string) => `decode(substr(r.${column}, 3), 'hex')`;

interface RangeTable {
  table: string;
  /** The recordset's column definitions. */
  record: string;
  /** [column, expression over the recordset row `r`]. */
  keys: readonly (readonly [string, string])[];
  values: readonly (readonly [string, string])[];
  /** Written when a row opens, never compared; `extraValues` bind its
   * placeholders. */
  extra?: readonly (readonly [string, string])[];
  extraValues?: readonly unknown[];
  /** The chunk's key range, as a predicate over the stored row `t`. */
  scope: string;
  scopeValues: readonly unknown[];
}

interface Counted {
  n: number;
}

/** A `count(*)` statement's answer; a statement that answers no row wrote
 * nothing. */
const countOf = (rows: readonly Counted[]): number => Number(rows[0]?.n ?? 0);

/** Diff one validity-range table against a chunk's rows inside its range:
 * close what changed or left, then open what has no equal current row. Two
 * statements, so the partial unique index sees each closed row before its
 * successor opens. */
async function applyRanges(
  tx: StateSyncQuery,
  spec: RangeTable,
  rows: readonly object[],
  block: number,
): Promise<{ opened: number; closed: number }> {
  const json = JSON.stringify(rows);
  const keyMatch = spec.keys
    .map(([column, expression]) => `t.${column} = ${expression}`)
    .join(" AND ");
  const stored = spec.values.map(([column]) => `t.${column}`).join(", ");
  const carried = spec.values.map(([, expression]) => expression).join(", ");
  const closed = await tx.query<Counted>(
    `WITH closed AS (UPDATE ${spec.table} t SET valid_to = ? ` +
      `WHERE t.valid_to IS NULL AND t.valid_from < ? AND ${spec.scope} ` +
      `AND NOT EXISTS (SELECT 1 FROM jsonb_to_recordset(?::jsonb) AS r(${spec.record}) ` +
      `WHERE ${keyMatch} AND ROW(${stored}) IS NOT DISTINCT FROM ROW(${carried})) ` +
      "RETURNING 1) SELECT count(*)::integer AS n FROM closed",
    [block, block, ...spec.scopeValues, json],
  );
  const columns = [...spec.keys, ...spec.values, ...(spec.extra ?? [])];
  const opened = await tx.query<Counted>(
    `WITH opened AS (INSERT INTO ${spec.table} ` +
      `(${columns.map(([column]) => column).join(", ")}, valid_from) ` +
      `SELECT ${columns.map(([, expression]) => expression).join(", ")}, ? ` +
      `FROM jsonb_to_recordset(?::jsonb) AS r(${spec.record}) ` +
      `WHERE NOT EXISTS (SELECT 1 FROM ${spec.table} t WHERE t.valid_to IS NULL AND ${keyMatch}) ` +
      "RETURNING 1) SELECT count(*)::integer AS n FROM opened",
    [...(spec.extraValues ?? []), block, json],
  );
  return { opened: countOf(opened), closed: countOf(closed) };
}

const netuidScope = (range: { from: number | null; to: number | null }) => ({
  scope: "t.netuid BETWEEN ? AND ?",
  scopeValues: [range.from ?? 0, range.to ?? 65_535],
});

const keyScope = (
  column: string,
  range: { from: string | null; to: string | null },
) => ({
  scope: `t.${column} BETWEEN decode(?, 'hex') AND decode(?, 'hex')`,
  scopeValues: [
    (range.from ?? KEY_FLOOR).slice(2),
    (range.to ?? KEY_CEILING).slice(2),
  ],
});

const WHOLE = { scope: "TRUE", scopeValues: [] } as const;

/** A chunk's rows must lie in its range and name each key once: a row
 * outside the range would leave its stored predecessor unclosed, and a
 * repeated key would open two current rows. */
function distinct(
  family: string,
  keys: readonly string[],
  inRange: (index: number) => boolean,
): void {
  const seen = new Set<string>();
  keys.forEach((value, index) => {
    if (!inRange(index))
      fail(STATE_SYNC_INVALID, `${family} row ${index} is outside its range`);
    if (seen.has(value))
      fail(STATE_SYNC_INVALID, `${family} names ${value} twice`);
    seen.add(value);
  });
}

const netuidIn =
  (range: { from: number | null; to: number | null }) => (netuid: number) =>
    (range.from === null || netuid >= range.from) &&
    (range.to === null || netuid <= range.to);

const keyIn =
  (range: { from: string | null; to: string | null }) => (value: string) =>
    (range.from === null || value >= range.from) &&
    (range.to === null || value <= range.to);

type Applied = { opened: number; closed: number; written: number };
const NONE: Applied = { opened: 0, closed: 0, written: 0 };
const add = (left: Applied, right: Partial<Applied>): Applied => ({
  opened: left.opened + (right.opened ?? 0),
  closed: left.closed + (right.closed ?? 0),
  written: left.written + (right.written ?? 0),
});

async function writeSubnets(
  tx: StateSyncQuery,
  body: z.infer<typeof SubnetsSyncSchema>,
): Promise<Applied> {
  distinct(
    body.family,
    body.rows.map((row) => String(row.netuid)),
    (index) => netuidIn(body.range)(body.rows[index].netuid),
  );
  return add(
    NONE,
    await applyRanges(
      tx,
      {
        table: "subnets",
        record:
          "netuid integer, registered_at_block bigint, owner_hotkey text, " +
          "owner_coldkey text, token_name text, token_symbol text",
        keys: [["netuid", "r.netuid"]],
        values: [
          ["registered_at_block", "r.registered_at_block"],
          ["owner_hotkey", key("owner_hotkey")],
          ["owner_coldkey", key("owner_coldkey")],
          ["token_name", "r.token_name"],
          ["token_symbol", "r.token_symbol"],
        ],
        ...netuidScope(body.range),
      },
      body.rows,
      body.block_number,
    ),
  );
}

const IDENTITY_FIELDS = [
  "subnet_name",
  "github_repo",
  "subnet_contact",
  "subnet_url",
  "discord",
  "description",
  "logo_url",
  "additional",
] as const;

async function writeSubnetIdentities(
  tx: StateSyncQuery,
  body: z.infer<typeof SubnetIdentitiesSyncSchema>,
): Promise<Applied> {
  distinct(
    body.family,
    body.rows.map((row) => String(row.netuid)),
    (index) => netuidIn(body.range)(body.rows[index].netuid),
  );
  // An identity that declares nothing is no identity.
  const rows = body.rows.filter((row) =>
    IDENTITY_FIELDS.some((field) => row[field] !== null),
  );
  return add(
    NONE,
    await applyRanges(
      tx,
      {
        table: "subnet_identities",
        record: `netuid integer, ${IDENTITY_FIELDS.map((field) => `${field} text`).join(", ")}`,
        keys: [["netuid", "r.netuid"]],
        values: IDENTITY_FIELDS.map((field) => [field, `r.${field}`] as const),
        ...netuidScope(body.range),
      },
      rows,
      body.block_number,
    ),
  );
}

/** The dimension ids of a chunk's parameter names, adding the names the
 * dimension has not seen. A name the runtime re-typed would make its stored
 * values mean something else: it is refused, so the change is seen rather
 * than absorbed. */
async function paramIds(
  tx: StateSyncQuery,
  rows: readonly { name: string; kind: string }[],
): Promise<Map<string, number>> {
  const kinds = new Map<string, string>();
  for (const row of rows) {
    const kind = kinds.get(row.name);
    if (kind !== undefined && kind !== row.kind)
      fail(STATE_SYNC_INVALID, `parameter ${row.name} carries two kinds`);
    kinds.set(row.name, row.kind);
  }
  const names = JSON.stringify(
    [...kinds].map(([name, kind]) => ({ name, kind })),
  );
  const retyped = await tx.query<{ name: string }>(
    "SELECT h.name FROM hyperparams h JOIN jsonb_to_recordset(?::jsonb) AS p(name text, kind text) " +
      "ON p.name = h.name WHERE p.kind <> h.kind ORDER BY h.name",
    [names],
  );
  if (retyped.length > 0)
    fail(
      STATE_SYNC_CONFLICT,
      `parameter ${retyped.map((row) => row.name).join(", ")} changed kind`,
    );
  await tx.query(
    "INSERT INTO hyperparams (id, name, kind) " +
      "SELECT (SELECT coalesce(max(id), 0) FROM hyperparams) + row_number() OVER (ORDER BY p.name), " +
      "p.name, p.kind FROM jsonb_to_recordset(?::jsonb) AS p(name text, kind text) " +
      "WHERE NOT EXISTS (SELECT 1 FROM hyperparams h WHERE h.name = p.name)",
    [names],
  );
  return new Map(
    (
      await tx.query<{ id: number; name: string }>(
        "SELECT id, name FROM hyperparams",
      )
    ).map((row) => [row.name, Number(row.id)]),
  );
}

/** The previous observation bounds a parameter's change; a first
 * observation records a value, not a change. */
const changedAfter = (previous: number | null) => ({
  extra: [["changed_after", "?::bigint"]] as const,
  extraValues: [previous],
});

async function writeSubnetHyperparams(
  tx: StateSyncQuery,
  body: z.infer<typeof SubnetHyperparamsSyncSchema>,
  previous: number | null,
): Promise<Applied> {
  distinct(
    body.family,
    body.rows.map((row) => `${row.netuid}:${row.name}`),
    (index) => netuidIn(body.range)(body.rows[index].netuid),
  );
  const ids = await paramIds(tx, body.rows);
  return add(
    NONE,
    await applyRanges(
      tx,
      {
        table: "subnet_hyperparams",
        record: "netuid integer, param smallint, value numeric",
        keys: [
          ["netuid", "r.netuid"],
          ["param", "r.param"],
        ],
        values: [["value", "r.value"]],
        ...changedAfter(previous),
        ...netuidScope(body.range),
      },
      body.rows.map((row) => ({
        netuid: row.netuid,
        param: ids.get(row.name),
        value: row.value,
      })),
      body.block_number,
    ),
  );
}

async function writeChainParams(
  tx: StateSyncQuery,
  body: z.infer<typeof ChainParamsSyncSchema>,
  previous: number | null,
): Promise<Applied> {
  distinct(
    body.family,
    body.rows.map((row) => row.name),
    () => true,
  );
  const ids = await paramIds(tx, body.rows);
  return add(
    NONE,
    await applyRanges(
      tx,
      {
        table: "chain_params",
        record: "param smallint, value numeric",
        keys: [["param", "r.param"]],
        values: [["value", "r.value"]],
        ...changedAfter(previous),
        ...WHOLE,
      },
      body.rows.map((row) => ({ param: ids.get(row.name), value: row.value })),
      body.block_number,
    ),
  );
}

/** One `?::jsonb` array of text as a typed, ordered SQL array. */
const typedArray = (column: string, type: string) =>
  `ARRAY(SELECT e.v::${type} FROM jsonb_array_elements_text(r.${column}) ` +
  `WITH ORDINALITY AS e(v, o) ORDER BY e.o)`;

const EPOCH_ARRAYS = [
  ["active", "boolean"],
  ["validator_permit", "boolean"],
  ["consensus", "integer"],
  ["incentive", "integer"],
  ["dividends", "integer"],
  ["validator_trust", "integer"],
  ["emission", "bigint"],
  ["alpha_stake", "bigint"],
  ["tao_stake", "bigint"],
  ["total_stake", "bigint"],
  ["last_update", "bigint"],
] as const;

async function writeMetagraph(
  tx: StateSyncQuery,
  body: z.infer<typeof MetagraphSyncSchema>,
): Promise<Applied> {
  distinct(
    body.family,
    body.subnets.map((subnet) => String(subnet.netuid)),
    (index) => netuidIn(body.range)(body.subnets[index].netuid),
  );
  const registrations: object[] = [];
  const axons: object[] = [];
  for (const subnet of body.subnets) {
    if (subnet.epoch_block > body.block_number)
      fail(
        STATE_SYNC_INVALID,
        `subnet ${subnet.netuid} epoch is after its block`,
      );
    const held = new Set<string>();
    subnet.hotkeys.forEach((hotkey, uid) => {
      // An unfilled UID holds the zero account: no registration.
      if (hotkey === ZERO_KEY) return;
      if (held.has(hotkey))
        fail(
          STATE_SYNC_INVALID,
          `subnet ${subnet.netuid} holds ${hotkey} twice`,
        );
      held.add(hotkey);
      registrations.push({
        netuid: subnet.netuid,
        uid,
        hotkey,
        coldkey: subnet.coldkeys[uid],
        registered_at_block: subnet.registered_at_block[uid],
      });
    });
    const served = new Set<number>();
    for (const axon of subnet.axons) {
      const hotkey = subnet.hotkeys[axon.uid];
      if (served.has(axon.uid))
        fail(
          STATE_SYNC_INVALID,
          `subnet ${subnet.netuid} serves UID ${axon.uid} twice`,
        );
      served.add(axon.uid);
      if (hotkey === ZERO_KEY) continue;
      axons.push({
        netuid: subnet.netuid,
        hotkey,
        ip: axon.ip,
        port: axon.port,
        ip_type: axon.ip_type,
        protocol: axon.protocol,
        version: axon.version,
        served_block: axon.block,
      });
    }
  }
  const scope = netuidScope(body.range);
  let applied = add(
    NONE,
    await applyRanges(
      tx,
      {
        table: "neuron_registrations",
        record:
          "netuid integer, uid integer, hotkey text, coldkey text, registered_at_block bigint",
        keys: [
          ["netuid", "r.netuid"],
          ["uid", "r.uid"],
        ],
        values: [
          ["hotkey", key("hotkey")],
          ["coldkey", key("coldkey")],
          ["registered_at_block", "r.registered_at_block"],
        ],
        ...scope,
      },
      registrations,
      body.block_number,
    ),
  );
  applied = add(
    applied,
    await applyRanges(
      tx,
      {
        table: "axons",
        record:
          "netuid integer, hotkey text, ip text, port integer, ip_type smallint, " +
          "protocol smallint, version bigint, served_block bigint",
        keys: [
          ["netuid", "r.netuid"],
          ["hotkey", key("hotkey")],
        ],
        values: [
          ["ip", "r.ip::inet"],
          ["port", "r.port"],
          ["ip_type", "r.ip_type"],
          ["protocol", "r.protocol"],
          ["version", "r.version"],
          ["served_block", "r.served_block"],
        ],
        ...scope,
      },
      axons,
      body.block_number,
    ),
  );
  const json = JSON.stringify(
    body.subnets.map((subnet) =>
      Object.fromEntries([
        ["netuid", subnet.netuid],
        ["epoch_block", subnet.epoch_block],
        ["burn", subnet.burn],
        ["moving_price", subnet.moving_price],
        ...EPOCH_ARRAYS.map(([column]) => [column, subnet[column]]),
      ]),
    ),
  );
  const columns = `netuid, block_number, block_time, epoch_block, uids, burn, moving_price, ${EPOCH_ARRAYS.map(([column]) => column).join(", ")}`;
  const select =
    "SELECT r.netuid, ?, to_timestamp(?::double precision / 1000), r.epoch_block, " +
    `jsonb_array_length(r.active), r.burn::bigint, r.moving_price::numeric, ${EPOCH_ARRAYS.map(([column, type]) => typedArray(column, type)).join(", ")} ` +
    "FROM jsonb_to_recordset(?::jsonb) AS r(netuid integer, epoch_block bigint, burn text, moving_price text, " +
    `${EPOCH_ARRAYS.map(([column]) => `${column} jsonb`).join(", ")})`;
  // One row per subnet and epoch: the first observation after the epoch
  // keeps it, and later ones inside the same epoch are no-ops.
  const epochs = await tx.query<Counted>(
    `WITH written AS (INSERT INTO metagraph_epochs (${columns}) ${select} ` +
      "ON CONFLICT DO NOTHING RETURNING 1) SELECT count(*)::integer AS n FROM written",
    [body.block_number, body.block_time, json],
  );
  // The current row moves with every pass that changed a value; a subnet
  // the range held and the chunk lacks has left the chain.
  const changed = ["epoch_block", "uids", "burn", "moving_price"]
    .concat(EPOCH_ARRAYS.map(([column]) => column))
    .map(
      (column) =>
        `metagraph_current.${column} IS DISTINCT FROM EXCLUDED.${column}`,
    )
    .join(" OR ");
  await tx.query(
    `INSERT INTO metagraph_current (${columns}) ${select} ON CONFLICT (netuid) DO UPDATE SET ` +
      columns
        .split(", ")
        .filter((column) => column !== "netuid")
        .map((column) => `${column} = EXCLUDED.${column}`)
        .join(", ") +
      ` WHERE metagraph_current.block_number < EXCLUDED.block_number AND (${changed})`,
    [body.block_number, body.block_time, json],
  );
  await tx.query(
    `DELETE FROM metagraph_current t WHERE ${scope.scope} AND NOT EXISTS (` +
      "SELECT 1 FROM jsonb_array_elements(?::jsonb) AS e(v) WHERE (e.v->>'netuid')::integer = t.netuid)",
    [...scope.scopeValues, json],
  );
  return add(applied, { written: countOf(epochs) });
}

async function writeStakeShares(
  tx: StateSyncQuery,
  body: z.infer<typeof StakeSharesSyncSchema>,
): Promise<Applied> {
  const inRange = keyIn(body.range);
  distinct(
    body.family,
    body.rows.map((row) => `${row.coldkey}:${row.hotkey}:${row.netuid}`),
    (index) => inRange(body.rows[index].coldkey),
  );
  return add(
    NONE,
    await applyRanges(
      tx,
      {
        table: "stake_shares",
        record: "coldkey text, hotkey text, netuid integer, shares numeric",
        keys: [
          ["coldkey", key("coldkey")],
          ["hotkey", key("hotkey")],
          ["netuid", "r.netuid"],
        ],
        values: [["shares", "r.shares"]],
        ...keyScope("coldkey", body.range),
      },
      body.rows,
      body.block_number,
    ),
  );
}

async function writeHotkeyAlpha(
  tx: StateSyncQuery,
  body: z.infer<typeof HotkeyAlphaSyncSchema>,
): Promise<Applied> {
  distinct(
    body.family,
    body.subnets.map((subnet) => String(subnet.netuid)),
    (index) => netuidIn(body.range)(body.subnets[index].netuid),
  );
  const subnets = body.subnets.map((subnet) => {
    if (subnet.epoch_block > body.block_number)
      fail(
        STATE_SYNC_INVALID,
        `subnet ${subnet.netuid} epoch is after its block`,
      );
    // Hotkeys ascend bytewise, so a reader can find one in the row.
    const order = subnet.hotkeys
      .map((hotkey, index) => ({ hotkey, index }))
      .sort((left, right) => (left.hotkey < right.hotkey ? -1 : 1));
    order.forEach((entry, position) => {
      if (position > 0 && order[position - 1].hotkey === entry.hotkey)
        fail(
          STATE_SYNC_INVALID,
          `subnet ${subnet.netuid} holds ${entry.hotkey} twice`,
        );
    });
    return {
      netuid: subnet.netuid,
      epoch_block: subnet.epoch_block,
      hotkeys: order.map((entry) => entry.hotkey.slice(2)),
      total_alpha: order.map((entry) => subnet.total_alpha[entry.index]),
      total_shares: order.map((entry) => subnet.total_shares[entry.index]),
    };
  });
  const written = await tx.query<Counted>(
    "WITH written AS (INSERT INTO hotkey_alpha_epochs (netuid, block_number, block_time, " +
      "epoch_block, hotkeys, total_alpha, total_shares) " +
      "SELECT r.netuid, ?, to_timestamp(?::double precision / 1000), r.epoch_block, " +
      "ARRAY(SELECT decode(e.v, 'hex') FROM jsonb_array_elements_text(r.hotkeys) " +
      "WITH ORDINALITY AS e(v, o) ORDER BY e.o), " +
      `${typedArray("total_alpha", "bigint")}, ${typedArray("total_shares", "numeric")} ` +
      "FROM jsonb_to_recordset(?::jsonb) AS r(netuid integer, epoch_block bigint, " +
      "hotkeys jsonb, total_alpha jsonb, total_shares jsonb) " +
      "ON CONFLICT DO NOTHING RETURNING 1) SELECT count(*)::integer AS n FROM written",
    [body.block_number, body.block_time, JSON.stringify(subnets)],
  );
  return add(NONE, { written: countOf(written) });
}

async function writeBalances(
  tx: StateSyncQuery,
  body: z.infer<typeof BalancesSyncSchema>,
): Promise<Applied> {
  const inRange = keyIn(body.range);
  distinct(
    body.family,
    body.rows.map((row) => row.account),
    (index) => inRange(body.rows[index].account),
  );
  const day = new Date(body.block_time).toISOString().slice(0, 10);
  const json = JSON.stringify(body.rows);
  const { scope, scopeValues } = keyScope("account", body.range);
  // An account the range held and the chunk does not carry was reaped: its
  // current row goes, and its day closes at zero.
  const reaped = countOf(
    await tx.query<Counted>(
      `WITH gone AS (DELETE FROM balances t WHERE ${scope} AND NOT EXISTS (` +
        "SELECT 1 FROM jsonb_to_recordset(?::jsonb) AS r(account text) " +
        `WHERE t.account = ${key("account")}) RETURNING t.account), ` +
        "days AS (INSERT INTO balance_days (account, day, free, reserved, frozen, block_number) " +
        "SELECT account, ?::date, 0, 0, 0, ? FROM gone ON CONFLICT (account, day) DO UPDATE " +
        "SET free = 0, reserved = 0, frozen = 0, block_number = EXCLUDED.block_number " +
        "WHERE balance_days.block_number <= EXCLUDED.block_number RETURNING 1) " +
        "SELECT count(*)::integer AS n FROM gone",
      [...scopeValues, json, day, body.block_number],
    ),
  );
  const changed = await tx.query<Counted & { days: number }>(
    "WITH changed AS (INSERT INTO balances (account, free, reserved, frozen, block_number) " +
      `SELECT ${key("account")}, r.free::bigint, r.reserved::bigint, r.frozen::bigint, ? ` +
      "FROM jsonb_to_recordset(?::jsonb) AS r(account text, free text, reserved text, frozen text) " +
      "ON CONFLICT (account) DO UPDATE SET free = EXCLUDED.free, reserved = EXCLUDED.reserved, " +
      "frozen = EXCLUDED.frozen, block_number = EXCLUDED.block_number " +
      "WHERE (balances.free, balances.reserved, balances.frozen) IS DISTINCT FROM " +
      "(EXCLUDED.free, EXCLUDED.reserved, EXCLUDED.frozen) " +
      "RETURNING account, free, reserved, frozen), " +
      "days AS (INSERT INTO balance_days (account, day, free, reserved, frozen, block_number) " +
      "SELECT account, ?::date, free, reserved, frozen, ? FROM changed " +
      "ON CONFLICT (account, day) DO UPDATE SET free = EXCLUDED.free, " +
      "reserved = EXCLUDED.reserved, frozen = EXCLUDED.frozen, " +
      "block_number = EXCLUDED.block_number " +
      "WHERE balance_days.block_number <= EXCLUDED.block_number RETURNING 1) " +
      "SELECT count(*)::integer AS n, (SELECT count(*)::integer FROM days) AS days FROM changed",
    [body.block_number, json, day, body.block_number],
  );
  const days = changed.map((row) => Number(row.days));
  return {
    opened: countOf(changed),
    closed: reaped,
    written: (days[0] ?? 0) + reaped,
  };
}

async function writeChildKeys(
  tx: StateSyncQuery,
  body: z.infer<typeof ChildKeysSyncSchema>,
): Promise<Applied> {
  const every = () => true;
  distinct(
    "child-keys children",
    body.children.map((row) => `${row.parent}:${row.netuid}:${row.child}`),
    every,
  );
  distinct(
    "child-keys pending",
    body.pending.map((row) => `${row.parent}:${row.netuid}:${row.child}`),
    every,
  );
  const keys = [
    ["parent", key("parent")],
    ["netuid", "r.netuid"],
    ["child", key("child")],
  ] as const;
  const children = await applyRanges(
    tx,
    {
      table: "child_keys",
      record: "parent text, netuid integer, child text, proportion numeric",
      keys,
      values: [["proportion", "r.proportion"]],
      ...WHOLE,
    },
    body.children,
    body.block_number,
  );
  const pending = await applyRanges(
    tx,
    {
      table: "pending_child_keys",
      record:
        "parent text, netuid integer, child text, proportion numeric, cool_down_block bigint",
      keys,
      values: [
        ["proportion", "r.proportion"],
        ["cool_down_block", "r.cool_down_block"],
      ],
      ...WHOLE,
    },
    body.pending,
    body.block_number,
  );
  return add(add(NONE, children), pending);
}

async function writeTakes(
  tx: StateSyncQuery,
  body: z.infer<typeof TakesSyncSchema>,
): Promise<Applied> {
  const every = () => true;
  distinct(
    "takes delegates",
    body.delegates.map((row) => row.hotkey),
    every,
  );
  distinct(
    "takes childkeys",
    body.childkeys.map((row) => `${row.hotkey}:${row.netuid}`),
    every,
  );
  const delegates = await applyRanges(
    tx,
    {
      table: "delegate_takes",
      record: "hotkey text, take integer",
      keys: [["hotkey", key("hotkey")]],
      values: [["take", "r.take"]],
      ...WHOLE,
    },
    body.delegates,
    body.block_number,
  );
  const childkeys = await applyRanges(
    tx,
    {
      table: "childkey_takes",
      record: "hotkey text, netuid integer, take integer",
      keys: [
        ["hotkey", key("hotkey")],
        ["netuid", "r.netuid"],
      ],
      values: [["take", "r.take"]],
      ...WHOLE,
    },
    body.childkeys,
    body.block_number,
  );
  return add(add(NONE, delegates), childkeys);
}

function apply(
  tx: StateSyncQuery,
  body: StateSync,
  previous: number | null,
): Promise<Applied> {
  switch (body.family) {
    case "subnets":
      return writeSubnets(tx, body);
    case "subnet-identities":
      return writeSubnetIdentities(tx, body);
    case "subnet-hyperparams":
      return writeSubnetHyperparams(tx, body, previous);
    case "chain-params":
      return writeChainParams(tx, body, previous);
    case "metagraph":
      return writeMetagraph(tx, body);
    case "stake-shares":
      return writeStakeShares(tx, body);
    case "hotkey-alpha":
      return writeHotkeyAlpha(tx, body);
    case "balances":
      return writeBalances(tx, body);
    case "child-keys":
      return writeChildKeys(tx, body);
    case "takes":
      return writeTakes(tx, body);
  }
}

interface WalkRow {
  block_number: string;
  block_hash: string;
  chunks: number;
  received: number[] | string;
}

/** node-postgres and PGlite both hand an int[] back as an array; a text
 * rendering is parsed rather than trusted to be one. */
function receivedOf(value: number[] | string): number[] {
  if (Array.isArray(value)) return value.map(Number);
  return value
    .replace(/[{}]/g, "")
    .split(",")
    .filter((part) => part !== "")
    .map(Number);
}

async function writeChunk(
  tx: StateSyncQuery,
  body: StateSync,
): Promise<StateSyncReceipt> {
  const family = FAMILIES[body.family];
  const hash = body.block_hash.slice(2);
  const receipt = (applied: Applied, done: boolean, wrote: boolean) => ({
    family: body.family,
    block_number: body.block_number,
    chunk: body.chunk.index,
    applied: wrote,
    complete: done,
    ...applied,
  });
  await tx.query("SELECT pg_advisory_xact_lock(?::bigint)", [family.lock]);
  const [walk] = await tx.query<WalkRow>(
    "SELECT block_number::text AS block_number, encode(block_hash, 'hex') AS block_hash, " +
      "chunks, received FROM walks WHERE family = ?",
    [family.name],
  );
  const [mark] = await tx.query<{ block_number: string }>(
    "SELECT block_number::text AS block_number FROM observations WHERE family = ?",
    [family.name],
  );
  const previous = mark ? Number(mark.block_number) : null;
  const walkBlock = walk ? Number(walk.block_number) : null;
  if (walkBlock !== null && walkBlock > body.block_number)
    fail(STATE_SYNC_STALE, `${body.family} holds a pass at ${walkBlock}`);
  if (walk && walkBlock === body.block_number) {
    if (walk.block_hash !== hash || Number(walk.chunks) !== body.chunk.count)
      fail(
        STATE_SYNC_CONFLICT,
        `${body.family} pass at ${walkBlock} was declared otherwise`,
      );
    const received = receivedOf(walk.received);
    if (received.includes(body.chunk.index))
      return receipt(NONE, received.length === body.chunk.count, false);
  } else {
    if (previous !== null && previous >= body.block_number)
      fail(STATE_SYNC_STALE, `${body.family} was observed at ${previous}`);
    await tx.query(
      "INSERT INTO walks (family, block_number, block_hash, chunks, received, started_at, completed_at) " +
        "VALUES (?, ?, decode(?, 'hex'), ?, '{}', now(), NULL) ON CONFLICT (family) DO UPDATE SET " +
        "block_number = EXCLUDED.block_number, block_hash = EXCLUDED.block_hash, " +
        "chunks = EXCLUDED.chunks, received = '{}', started_at = now(), completed_at = NULL",
      [family.name, body.block_number, hash, body.chunk.count],
    );
  }
  const applied = await apply(
    tx,
    body,
    previous !== null && previous < body.block_number ? previous : null,
  );
  const [walked] = await tx.query<{ complete: boolean }>(
    "UPDATE walks SET received = array_append(received, ?::integer), " +
      "completed_at = CASE WHEN cardinality(received) + 1 = chunks THEN now() END " +
      "WHERE family = ? RETURNING completed_at IS NOT NULL AS complete",
    [body.chunk.index, family.name],
  );
  const complete = walked?.complete === true;
  if (complete)
    await tx.query(
      "INSERT INTO observations (family, block_number, observed_at) " +
        "VALUES (?, ?, to_timestamp(?::double precision / 1000)) " +
        "ON CONFLICT (family) DO UPDATE SET block_number = EXCLUDED.block_number, " +
        "observed_at = EXCLUDED.observed_at",
      [family.name, body.block_number, body.block_time],
    );
  return receipt(applied, complete, true);
}

/** The chain core's hash for a finalized block, when it holds the block. */
async function chainHash(
  chain: StateSyncQuery,
  block: number,
): Promise<string | null> {
  const [row] = await chain.query<{ block_hash: string }>(
    "SELECT encode(block_hash, 'hex') AS block_hash FROM blocks " +
      "WHERE network_id = 'finney' AND block_number = ?",
    [block],
  );
  return row?.block_hash ?? null;
}

export function createPgStateSyncStore(
  database: StateSyncDatabase,
  chain: StateSyncQuery,
): StateSyncStore {
  return Object.freeze({
    async write(body: StateSync) {
      // Only finalized blocks enter the state tables, so a block the chain
      // core holds under another hash is a producer reading something else.
      const held = await chainHash(chain, body.block_number);
      if (held !== null && held !== body.block_hash.slice(2))
        fail(
          STATE_SYNC_CONFLICT,
          `block ${body.block_number} is ${held} in the chain core`,
        );
      return database.transaction((tx) => writeChunk(tx, body));
    },
  });
}
