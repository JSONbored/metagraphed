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
  add,
  type Applied,
  applyRanges,
  changedAfter,
  countOf,
  type Counted,
  distinct,
  fail,
  key,
  keyIn,
  keyScope,
  netuidIn,
  netuidScope,
  NONE,
  SUBNET_IDENTITY_FIELDS,
  paramIds,
  typedArray,
  WHOLE,
  ZERO_KEY,
} from "./state-sync-sql.ts";
import {
  writeAxonExtras,
  writeBonds,
  writeChainValues,
  writeChildkeyThresholds,
  writeHotkeyOwners,
  writeStakeLocks,
  writeSubnetAccounts,
  writeSubnetValues,
  writeWeightCommits,
  writeWeights,
} from "./state-sync-census.ts";
import {
  finishStorageValues,
  writeAccountInfo,
  writeGammaDepositSeed,
  writeStorageValues,
} from "./state-sync-storage.ts";
import { writeGammaNetworkHistory } from "./state-sync-gamma-history.ts";
import { writeSubnetHistory } from "./state-sync-history.ts";
import {
  STATE_SYNC_BUSY,
  STATE_SYNC_CONFLICT,
  STATE_SYNC_INVALID,
  STATE_SYNC_STALE,
  type StateSyncDatabase,
  type StateSyncQuery,
  type StateSyncReceipt,
  type StateSyncStore,
  type SubnetBoundaries,
} from "../state-sync-store.ts";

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
  "genesis-balances": { name: "genesis_balances", lock: 74_660_697 },
  "child-keys": { name: "child_keys", lock: 74_660_698 },
  takes: { name: "takes", lock: 74_660_699 },
  "subnet-values": { name: "subnet_values", lock: 74_660_701 },
  "chain-values": { name: "chain_values", lock: 74_660_702 },
  "subnet-accounts": { name: "subnet_accounts", lock: 74_660_703 },
  "account-subnets": { name: "account_subnets", lock: 74_660_704 },
  "stake-locks": { name: "stake_locks", lock: 74_660_705 },
  weights: { name: "weights", lock: 74_660_706 },
  bonds: { name: "bonds", lock: 74_660_707 },
  "axon-extras": { name: "axon_extras", lock: 74_660_708 },
  "weight-commits": { name: "weight_commits", lock: 74_660_709 },
  "childkey-thresholds": { name: "childkey_thresholds", lock: 74_660_710 },
  "hotkey-owners": { name: "hotkey_owners", lock: 74_660_711 },
  "storage-values": { name: "storage_values", lock: 74_660_712 },
  "account-info": { name: "account_info", lock: 74_660_713 },
  "gamma-deposit-seed": { name: "gamma_deposit_seed", lock: 74_660_714 },
  "subnet-history": { name: "subnet_history", lock: 74_660_715 },
  "gamma-network-history": { name: "gamma_network_history", lock: 74_660_716 },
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
    SUBNET_IDENTITY_FIELDS.some((field) => row[field] !== null),
  );
  return add(
    NONE,
    await applyRanges(
      tx,
      {
        table: "subnet_identities",
        record: `netuid integer, ${SUBNET_IDENTITY_FIELDS.map((field) => `${field} text`).join(", ")}`,
        keys: [["netuid", "r.netuid"]],
        values: SUBNET_IDENTITY_FIELDS.map(
          (field) => [field, `r.${field}`] as const,
        ),
        ...netuidScope(body.range),
      },
      rows,
      body.block_number,
    ),
  );
}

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
  const ids = await paramIds(tx, "hyperparameter", body.rows);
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
  const ids = await paramIds(tx, "storage", body.rows);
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
  // A subnet with no epoch row in the 24 hours before this pass keeps the
  // UTC day's first pass (migration 0122): root, whose epoch never advances,
  // and any other subnet while its epochs have stopped. The epoch insert
  // above ran first, so a pass that wrote an epoch row writes no day pass.
  const days = await tx.query<Counted>(
    `WITH written AS (INSERT INTO metagraph_day_passes (${columns}) ${select} ` +
      "WHERE NOT EXISTS (SELECT 1 FROM metagraph_epochs e WHERE e.netuid = r.netuid " +
      "AND e.block_time > to_timestamp(?::double precision / 1000) - interval '1 day') " +
      "ON CONFLICT DO NOTHING RETURNING 1) SELECT count(*)::integer AS n FROM written",
    [body.block_number, body.block_time, json, body.block_time],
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
  const mechanisms = await writeMechanisms(tx, body, scope);
  return add(applied, {
    written: countOf(epochs) + countOf(days) + mechanisms,
  });
}

const MECHANISM_ARRAYS = [
  ["incentive", "integer"],
  ["last_update", "bigint"],
] as const;

/** Each mechanism above 0's Incentive and LastUpdate (migration 0117), in
 * the metagraph's own two shapes: one row per mechanism and epoch, and the
 * current row, which moves with every pass that changed a value. A mechanism
 * the range held and the chunk lacks has stopped running. Returns the epoch
 * rows written. */
async function writeMechanisms(
  tx: StateSyncQuery,
  body: z.infer<typeof MetagraphSyncSchema>,
  scope: ReturnType<typeof netuidScope>,
): Promise<number> {
  const json = JSON.stringify(
    body.subnets.flatMap((subnet) =>
      (subnet.mechanisms ?? []).map((mechanism) => ({
        netuid: subnet.netuid,
        mechid: mechanism.mechid,
        epoch_block: subnet.epoch_block,
        incentive: mechanism.incentive,
        last_update: mechanism.last_update,
      })),
    ),
  );
  const columns = `netuid, mechid, block_number, block_time, epoch_block, ${MECHANISM_ARRAYS.map(([column]) => column).join(", ")}`;
  const select =
    "SELECT r.netuid, r.mechid, ?, to_timestamp(?::double precision / 1000), r.epoch_block, " +
    `${MECHANISM_ARRAYS.map(([column, type]) => typedArray(column, type)).join(", ")} ` +
    "FROM jsonb_to_recordset(?::jsonb) AS r(netuid integer, mechid smallint, epoch_block bigint, " +
    `${MECHANISM_ARRAYS.map(([column]) => `${column} jsonb`).join(", ")})`;
  const epochs = await tx.query<Counted>(
    `WITH written AS (INSERT INTO mechanism_epochs (${columns}) ${select} ` +
      "ON CONFLICT DO NOTHING RETURNING 1) SELECT count(*)::integer AS n FROM written",
    [body.block_number, body.block_time, json],
  );
  const changed = ["epoch_block"]
    .concat(MECHANISM_ARRAYS.map(([column]) => column))
    .map(
      (column) =>
        `mechanism_current.${column} IS DISTINCT FROM EXCLUDED.${column}`,
    )
    .join(" OR ");
  await tx.query(
    `INSERT INTO mechanism_current (${columns}) ${select} ON CONFLICT (netuid, mechid) DO UPDATE SET ` +
      columns
        .split(", ")
        .filter((column) => column !== "netuid" && column !== "mechid")
        .map((column) => `${column} = EXCLUDED.${column}`)
        .join(", ") +
      ` WHERE mechanism_current.block_number < EXCLUDED.block_number AND (${changed})`,
    [body.block_number, body.block_time, json],
  );
  await tx.query(
    `DELETE FROM mechanism_current t WHERE ${scope.scope} AND NOT EXISTS (` +
      "SELECT 1 FROM jsonb_array_elements(?::jsonb) AS e(v) " +
      "WHERE (e.v->>'netuid')::integer = t.netuid AND (e.v->>'mechid')::integer = t.mechid)",
    [...scope.scopeValues, json],
  );
  return countOf(epochs);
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
  const rows =
    "SELECT r.netuid, ?::bigint AS block_number, " +
    "to_timestamp(?::double precision / 1000) AS block_time, r.epoch_block, " +
    "ARRAY(SELECT decode(e.v, 'hex') FROM jsonb_array_elements_text(r.hotkeys) " +
    "WITH ORDINALITY AS e(v, o) ORDER BY e.o) AS hotkeys, " +
    `${typedArray("total_alpha", "bigint")} AS total_alpha, ` +
    `${typedArray("total_shares", "numeric")} AS total_shares ` +
    "FROM jsonb_to_recordset(?::jsonb) AS r(netuid integer, epoch_block bigint, " +
    "hotkeys jsonb, total_alpha jsonb, total_shares jsonb)";
  const values = [body.block_number, body.block_time, JSON.stringify(subnets)];
  if (body.historical) {
    // A snapshot may fill a hole, never change a subnet's newest reading.
    // A long epoch may have been stored before the replay block and still
    // be current at the completed observation. Its unique (netuid, epoch)
    // row makes this a no-op. A new epoch still needs a later stored row.
    // Two accounts of the same block must agree on every aligned element.
    const [conflict] = await tx.query<{ netuid: number }>(
      `WITH incoming AS (${rows}) SELECT i.netuid FROM incoming i ` +
        "LEFT JOIN hotkey_alpha_epochs h ON h.netuid = i.netuid " +
        "AND h.block_number = i.block_number " +
        "WHERE NOT EXISTS (SELECT 1 FROM hotkey_alpha_epochs held " +
        "WHERE held.netuid = i.netuid AND held.epoch_block >= i.epoch_block " +
        "AND (held.epoch_block = i.epoch_block OR held.block_number > i.block_number) " +
        "AND GREATEST(held.block_number, i.block_number) <= " +
        "(SELECT block_number FROM observations WHERE family = 'hotkey_alpha')) " +
        "OR (h.netuid IS NOT NULL AND " +
        "ROW(h.epoch_block,h.block_time,h.hotkeys,h.total_alpha,h.total_shares) " +
        "IS DISTINCT FROM " +
        "ROW(i.epoch_block,i.block_time,i.hotkeys,i.total_alpha,i.total_shares)) LIMIT 1",
      values,
    );
    if (conflict)
      fail(
        STATE_SYNC_CONFLICT,
        `inconsistent or unbounded historical epoch for subnet ${conflict.netuid}`,
      );
  }
  const written = await tx.query<Counted>(
    "WITH written AS (INSERT INTO hotkey_alpha_epochs (netuid, block_number, block_time, " +
      `epoch_block, hotkeys, total_alpha, total_shares) ${rows} ` +
      "ON CONFLICT DO NOTHING RETURNING 1) SELECT count(*)::integer AS n FROM written",
    values,
  );
  return add(NONE, { written: countOf(written) });
}

// A close part and its balance rows share one transaction and the balances
// advisory lock. The chain core has already verified the block and the UTC
// boundary. The fingerprint covers the complete parsed envelope, including
// the keys, amounts and range. Exact retries are safe after a restart.
async function recordBalancePart(
  tx: StateSyncQuery,
  body: z.infer<typeof BalancesSyncSchema>,
  day: string,
) {
  const { index, count } = body.chunk;
  const { from, to } = body.range;
  if (
    (index === 0) !== (from === null) ||
    (index + 1 === count) !== (to === null) ||
    (!body.rows.length && (count !== 1 || body.close_kind === "seed"))
  )
    fail(STATE_SYNC_INVALID, "invalid balance close range");
  const [result] = await tx.query<{ ok: boolean }>(
    `WITH incoming AS (
       SELECT ?::date AS day, ?::bigint AS block_number, decode(?, 'hex') AS block_hash,
         ?::boolean AS seed, ?::integer AS part, ?::integer AS parts,
         ?::numeric AS first_key, ?::numeric AS last_key, ?::integer AS entries,
         sha256(convert_to(?::jsonb::text, 'UTF8')) AS payload_hash
     ), written AS (
       INSERT INTO balance_close_parts
         (day, block_number, block_hash, seed, part, parts, last_key, entries, payload_hash)
       SELECT day, block_number, block_hash, seed, part, parts, last_key, entries, payload_hash
       FROM incoming i
       WHERE EXISTS (SELECT FROM observations o WHERE o.family = 'balances'
         AND o.block_number > i.block_number AND (o.observed_at AT TIME ZONE 'UTC')::date > i.day)
       AND (i.part = 0 OR EXISTS (
         SELECT FROM balance_close_parts p WHERE p.day = i.day AND p.part = i.part - 1
           AND p.block_number = i.block_number AND p.block_hash = i.block_hash
           AND p.seed = i.seed AND p.parts = i.parts AND p.last_key + 1 = i.first_key))
       ON CONFLICT DO NOTHING RETURNING 1
     )
     SELECT EXISTS (SELECT FROM written) OR EXISTS (
       SELECT FROM balance_close_parts p JOIN incoming i USING (day, part, payload_hash)) AS ok`,
    [
      day,
      body.block_number,
      body.block_hash.slice(2),
      body.close_kind === "seed",
      index,
      count,
      from === null ? null : BigInt(from).toString(),
      to === null ? null : BigInt(to).toString(),
      body.rows.length,
      JSON.stringify(body),
    ],
  );
  if (!result.ok)
    fail(STATE_SYNC_CONFLICT, "inconsistent or incomplete balance close");
}

// A historical batch is a set of explicit daily changes, never an account
// census. Restore newest to oldest. A positive point needs a later anchor so
// it cannot make a reaped account appear funded forever. Only an explicit
// zero can close an account missing from the first forward pass.
async function writeBalanceClose(
  tx: StateSyncQuery,
  body: z.infer<typeof BalancesSyncSchema>,
): Promise<Applied> {
  const day = new Date(body.block_time).toISOString().slice(0, 10);
  if (body.close_kind) {
    await recordBalancePart(tx, body, day);
  } else {
    if (body.chunk.count !== 1 || !body.rows.length)
      fail(STATE_SYNC_INVALID, "expected one nonempty balance history batch");
    const [tracked] = await tx.query(
      "SELECT 1 FROM balance_close_parts WHERE day = ?::date LIMIT 1",
      [day],
    );
    if (tracked) fail(STATE_SYNC_CONFLICT, "expected an ordered balance close");
  }
  const inRange = keyIn(body.range);
  distinct(
    body.family,
    body.rows.map((row) => row.account),
    (index) => inRange(body.rows[index].account),
  );
  const incoming =
    `SELECT ${key("account")} AS account, ?::date AS day, ` +
    "r.free::bigint, r.reserved::bigint, r.frozen::bigint, r.misc_frozen::numeric, " +
    "r.fee_frozen::numeric, ?::bigint AS block_number FROM jsonb_to_recordset(?::jsonb) " +
    "AS r(account text, free text, reserved text, frozen text, misc_frozen text, fee_frozen text)";
  const values = [day, body.block_number, JSON.stringify(body.rows)];
  // The balances lock covers this check and the insert. An exact retry is
  // safe even after older days have arrived. Never replace a live sample
  // or put a new point inside an existing account's recorded interval.
  const [conflict] = await tx.query(
    `WITH incoming AS (${incoming}) SELECT 1 FROM incoming i ` +
      "LEFT JOIN balance_days d USING (account, day) " +
      "WHERE NOT EXISTS (SELECT 1 FROM observations o WHERE o.family = 'balances' " +
      "AND o.block_number > i.block_number AND (o.observed_at AT TIME ZONE 'UTC')::date > i.day) " +
      "OR CASE WHEN d.account IS NOT NULL THEN " +
      "ROW(d.free, d.reserved, d.frozen, d.misc_frozen, d.fee_frozen, d.block_number) IS DISTINCT FROM " +
      "ROW(i.free, i.reserved, i.frozen, i.misc_frozen, i.fee_frozen, i.block_number) ELSE " +
      "EXISTS (SELECT 1 FROM balance_days p WHERE p.account = i.account AND p.day < i.day) " +
      "OR (greatest(i.free, i.reserved, i.frozen, i.misc_frozen, i.fee_frozen) > 0 AND NOT EXISTS " +
      "(SELECT 1 FROM balance_days n WHERE n.account = i.account AND n.day > i.day " +
      "AND n.block_number > i.block_number)) END LIMIT 1",
    values,
  );
  if (conflict)
    fail(STATE_SYNC_CONFLICT, "inconsistent or unbounded balance close");
  const rows = await tx.query<Counted>(
    "WITH written AS (INSERT INTO balance_days " +
      `(account, day, free, reserved, frozen, misc_frozen, fee_frozen, block_number) ${incoming} ` +
      "ON CONFLICT DO NOTHING RETURNING 1) SELECT count(*)::integer AS n FROM written",
    values,
  );
  return add(NONE, { written: countOf(rows) });
}

// The untimed ledger fits one transaction. Recompute the pinned fingerprint
// from what PostgreSQL actually holds, including existing rows on retry.
// Any changed account, missing row or extra key rolls back the entire write.
async function writeGenesisBalances(
  tx: StateSyncQuery,
  body: Extract<StateSync, { family: "genesis-balances" }>,
): Promise<Applied> {
  const [submitted] = await tx.query<{ digest: string }>(
    "SELECT encode(sha256(decode(?, 'hex')), 'hex') AS digest",
    [body.records.join("")],
  );
  if (submitted.digest !== body.ledger_sha256)
    fail(STATE_SYNC_INVALID, "incomplete or changed genesis ledger");
  const inserted = await tx.query<Counted>(
    `WITH written AS (
       INSERT INTO genesis_balances (account, balance_data)
       SELECT decode(left(record, 64), 'hex'), decode(right(record, 64), 'hex')
       FROM jsonb_array_elements_text(?::jsonb) AS a(record)
       ON CONFLICT DO NOTHING RETURNING 1
     ) SELECT count(*)::integer AS n FROM written`,
    [JSON.stringify(body.records)],
  );
  const [proof] = await tx.query<{ digest: string }>(
    `SELECT encode(sha256(string_agg(account || balance_data, ''::bytea
       ORDER BY account)), 'hex') AS digest FROM genesis_balances`,
  );
  if (proof.digest !== body.ledger_sha256)
    fail(STATE_SYNC_CONFLICT, "stored genesis ledger disagrees with Finney");
  return add(NONE, { written: countOf(inserted) });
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
  body: Exclude<StateSync, { family: "genesis-balances" }>,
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
    case "subnet-values":
      return writeSubnetValues(tx, body);
    case "chain-values":
      return writeChainValues(tx, body);
    case "subnet-accounts":
    case "account-subnets":
      return writeSubnetAccounts(tx, body);
    case "stake-locks":
      return writeStakeLocks(tx, body);
    case "weights":
      return writeWeights(tx, body);
    case "bonds":
      return writeBonds(tx, body);
    case "axon-extras":
      return writeAxonExtras(tx, body);
    case "weight-commits":
      return writeWeightCommits(tx, body);
    case "childkey-thresholds":
      return writeChildkeyThresholds(tx, body);
    case "hotkey-owners":
      return writeHotkeyOwners(tx, body);
    case "storage-values":
      return writeStorageValues(tx, body);
    case "account-info":
      return writeAccountInfo(tx, body);
    case "gamma-deposit-seed":
      return writeGammaDepositSeed(tx, body);
    case "subnet-history":
      return writeSubnetHistory(tx, body);
    case "gamma-network-history":
      return writeGammaNetworkHistory(tx, body);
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

/** What a family's history lock adds to its own (FAMILIES). */
const HISTORY_LOCK = 1_000;

/** Serialize a chunk with its family's others. History waits for history,
 * never for a live pass: where one holds the family, the history chunk is
 * refused and its connection freed. */
async function lockFamily(tx: StateSyncQuery, body: StateSync, lock: number) {
  if (!("historical" in body && body.historical)) {
    await tx.query("SELECT pg_advisory_xact_lock(?::bigint)", [lock]);
    return;
  }
  await tx.query("SELECT pg_advisory_xact_lock(?::bigint)", [
    lock + HISTORY_LOCK,
  ]);
  const [taken] = await tx.query<{ locked: boolean }>(
    "SELECT pg_try_advisory_xact_lock(?::bigint) AS locked",
    [lock],
  );
  if (!taken.locked)
    fail(STATE_SYNC_BUSY, `a live ${body.family} pass is being written`);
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
  await lockFamily(tx, body, family.lock);
  if (body.family === "genesis-balances") {
    const applied = await writeGenesisBalances(tx, body);
    return receipt(applied, true, applied.written > 0);
  }
  if (body.family === "balances" && body.close_kind && !body.historical)
    fail(STATE_SYNC_INVALID, "balance closes must be historical");
  if (body.family === "balances") {
    // The upgrade block still executed the previous runtime. Only its
    // successor migrated System.Account to a single lock.
    const legacy = body.historical && body.block_number < 3_014_340;
    if (
      (legacy && (!body.close_kind || body.block_number === 0)) ||
      body.rows.some((row) => "misc_frozen" in row !== Boolean(legacy))
    )
      fail(STATE_SYNC_INVALID, "unexpected balance lock layout");
  }
  if (body.family === "balances" && body.historical) {
    const applied = await writeBalanceClose(tx, body);
    return receipt(
      applied,
      body.chunk.index + 1 === body.chunk.count,
      applied.written > 0,
    );
  }
  // A replay contains whole per-subnet arrays. Serialize with the live
  // writer but never create, complete or rewind its walk or watermark.
  if (body.family === "hotkey-alpha" && body.historical) {
    if (
      body.chunk.count !== 1 ||
      !body.subnets.length ||
      body.subnets.some((s) => !s.hotkeys.length)
    )
      fail(STATE_SYNC_INVALID, "expected one nonempty historical snapshot");
    const applied = await writeHotkeyAlpha(tx, body);
    return receipt(applied, true, applied.written > 0);
  }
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
  // A storage pass reads every item it holds, so one it did not read has
  // left the runtime.
  const finished =
    complete && body.family === "storage-values"
      ? await finishStorageValues(tx, body.block_number)
      : NONE;
  if (complete)
    await tx.query(
      "INSERT INTO observations (family, block_number, observed_at) " +
        "VALUES (?, ?, to_timestamp(?::double precision / 1000)) " +
        "ON CONFLICT (family) DO UPDATE SET block_number = EXCLUDED.block_number, " +
        "observed_at = EXCLUDED.observed_at",
      [family.name, body.block_number, body.block_time],
    );
  return receipt(add(applied, finished), complete, true);
}

/** A historical write must have both its hash and time in the chain core. */
async function checkBlock(chain: StateSyncQuery, body: StateSync) {
  const [row] = await chain.query<{
    block_hash: string;
    produced_ms: string | null;
  }>(
    "SELECT encode(block_hash, 'hex') AS block_hash, " +
      "(extract(epoch FROM produced_at) * 1000)::bigint::text AS produced_ms FROM blocks " +
      "WHERE network_id = 'finney' AND block_number = ?",
    [body.block_number],
  );
  if (body.family === "genesis-balances" && row?.produced_ms !== null)
    fail(STATE_SYNC_CONFLICT, "expected the untimed Finney genesis block");
  if (row && row.block_hash !== body.block_hash.slice(2))
    fail(
      STATE_SYNC_CONFLICT,
      `block ${body.block_number} is ${row.block_hash} in the chain core`,
    );
  if (
    (body.family === "hotkey-alpha" || body.family === "balances") &&
    body.historical &&
    Number(row?.produced_ms) !== body.block_time
  )
    fail(STATE_SYNC_CONFLICT, "historical block time is unverified");
  if (body.family === "balances" && body.historical) {
    const [next] = await chain.query<{ produced_ms: string | null }>(
      "SELECT (extract(epoch FROM produced_at) * 1000)::bigint::text AS produced_ms " +
        "FROM blocks WHERE network_id = 'finney' AND block_number = ?",
      [body.block_number + 1],
    );
    const day = (ms: number) => Math.floor(ms / 86_400_000);
    if (day(Number(next?.produced_ms)) !== day(body.block_time) + 1)
      fail(STATE_SYNC_CONFLICT, "unverified UTC day close");
  }
}

// Forward-only checkpoints. A partially posted pair can leave one family
// ahead, so neither the lower bound nor the retry plan can use the later mark.
// Read only the indexed event kinds used by the archive walk. Repeated events
// in a block are a single state read. Never skip a ninth block on continuation.
async function subnetBoundaries(
  state: StateSyncQuery,
  chain: StateSyncQuery,
): Promise<SubnetBoundaries | null> {
  const marks = await state.query<{ family: string; block: string }>(
    "SELECT family, block_number::text AS block FROM observations " +
      "WHERE family IN ('subnets', 'subnet_identities')",
  );
  if (marks.length !== 2) return null;
  const byFamily = new Map(marks.map((r) => [r.family, Number(r.block)]));
  const subnets = byFamily.get("subnets")!;
  const identities = byFamily.get("subnet_identities")!;
  const after = Math.min(subnets, identities);
  const [coverage] = await chain.query<{ head: string }>(
    "SELECT complete_through::text AS head FROM coverage " +
      "WHERE network_id = 'finney' AND family = 'events' " +
      "AND complete_from <= ? AND complete_through >= ?",
    [after + 1, after],
  );
  if (!coverage) return null;
  const through = Math.min(Number(coverage.head), after + 1200);
  const rows = await chain.query<{ block: string }>(
    "SELECT e.block_number::text AS block FROM event_kinds k " +
      "JOIN LATERAL (SELECT block_number FROM events " +
      "WHERE network_id = 'finney' AND kind = k.kind " +
      "AND block_number > ? AND block_number <= ? " +
      "GROUP BY block_number ORDER BY block_number LIMIT 9) e ON true " +
      "WHERE k.pallet = 'SubtensorModule' AND k.name IN " +
      "('NetworkAdded','NetworkRemoved','SubnetIdentitySet','SubnetIdentityRemoved'," +
      "'SubnetOwnerHotkeySet','SubnetOwnerChanged','ColdkeySwapped','SymbolUpdated'," +
      "'SubnetLeaseCreated','SubnetLeaseTerminated') " +
      "GROUP BY e.block_number ORDER BY e.block_number LIMIT 9",
    [after, through],
  );
  const blocks = rows.slice(0, 8).map((r) => Number(r.block));
  return {
    subnets,
    identities,
    through: rows.length > 8 ? blocks[7]! : through,
    blocks,
  };
}

export function createPgStateSyncStore(
  database: StateSyncDatabase,
  chain: StateSyncQuery,
  noteBalanceClose?: (time: number) => void,
): StateSyncStore {
  return Object.freeze({
    subnetBoundaries: () => subnetBoundaries(database.read, chain),
    async databaseBytes() {
      const [row] = await database.read.query<{ bytes: string }>(
        "SELECT pg_database_size(current_database())::text AS bytes",
      );
      return Number(row.bytes);
    },
    async write(body: StateSync) {
      // Only finalized blocks enter the state tables, so a block the chain
      // core holds under another hash is a producer reading something else.
      await checkBlock(chain, body);
      const receipt = await database.transaction((tx) => writeChunk(tx, body));
      // Exact retries also prove the day exists. A refused batch or failed
      // commit must never advance the coverage visible to readers.
      if (body.family === "balances" && body.historical && body.rows.length)
        noteBalanceClose?.(body.block_time);
      return receipt;
    },
  });
}
