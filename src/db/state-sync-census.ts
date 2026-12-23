// The state-sync writer's families for the rest of SubtensorModule's storage
// (ADR 0029 phases 2 and 3, migration 0073): the per-subnet and chain-wide
// records, per-(subnet, account) values each epoch, stake locks, weights,
// bonds, prometheus endpoints, neuron certificates, weight commits, childkey
// threshold flags and hotkey owners. The walk, its lock and its observation
// are src/db/state-sync.ts's; these only land a chunk's rows.

import type { z } from "zod";
import type {
  AccountSubnetsSyncSchema,
  AxonExtrasSyncSchema,
  BondsSyncSchema,
  ChainValuesSyncSchema,
  ChildkeyThresholdsSyncSchema,
  HotkeyOwnersSyncSchema,
  StakeLocksSyncSchema,
  SubnetAccountsSyncSchema,
  SubnetValuesSyncSchema,
  WeightCommitsSyncSchema,
  WeightsSyncSchema,
} from "../../schemas-src/state-sync.ts";
import {
  STATE_SYNC_INVALID,
  type StateSyncQuery,
} from "../state-sync-store.ts";
import {
  add,
  applyRanges,
  type Applied,
  countOf,
  distinct,
  fail,
  keyIn,
  keyScope,
  netuidIn,
  netuidScope,
  NONE,
  paramIds,
  typedArray,
  WHOLE,
} from "./state-sync-sql.ts";

import {
  CHILDKEY_THRESHOLDS,
  DECAYING_LOCKS,
  EPOCH_WEIGHT_COMMITS,
  HOTKEY_LOCKS,
  HOTKEY_OWNERS,
  NEURON_CERTIFICATES,
  PROMETHEUS,
  STAKE_LOCKS,
  WEIGHT_COMMITS,
  WEIGHTS,
} from "./state-range-tables.ts";

const every = () => true;

/** Per-epoch rows: the first observation after an epoch keeps it. */
function epochGuard(
  subnets: readonly { epoch_block: number }[],
  block: number,
  label: (index: number) => string,
) {
  subnets.forEach((subnet, index) => {
    if (subnet.epoch_block > block)
      fail(STATE_SYNC_INVALID, `${label(index)} epoch is after its block`);
  });
}

export async function writeSubnetValues(
  tx: StateSyncQuery,
  body: z.infer<typeof SubnetValuesSyncSchema>,
): Promise<Applied> {
  distinct(
    body.family,
    body.subnets.map((subnet) => String(subnet.netuid)),
    (index) => netuidIn(body.range)(body.subnets[index].netuid),
  );
  epochGuard(
    body.subnets,
    body.block_number,
    (i) => `subnet ${body.subnets[i].netuid}`,
  );
  const json = JSON.stringify(body.subnets);
  const select =
    "SELECT r.netuid, ?, to_timestamp(?::double precision / 1000), r.epoch_block, r.values " +
    "FROM jsonb_to_recordset(?::jsonb) AS r(netuid integer, epoch_block bigint, values jsonb)";
  const read = [body.block_number, body.block_time, json];
  const epochs = await tx.query<{ n: number }>(
    `WITH written AS (INSERT INTO subnet_value_epochs (netuid, block_number, block_time, epoch_block, "values") ${select} ` +
      "ON CONFLICT DO NOTHING RETURNING 1) SELECT count(*)::integer AS n FROM written",
    read,
  );
  const changed = await tx.query<{ n: number }>(
    `WITH changed AS (INSERT INTO subnet_values_current (netuid, block_number, block_time, epoch_block, "values") ${select} ` +
      "ON CONFLICT (netuid) DO UPDATE SET block_number = EXCLUDED.block_number, " +
      'block_time = EXCLUDED.block_time, epoch_block = EXCLUDED.epoch_block, "values" = EXCLUDED."values" ' +
      "WHERE subnet_values_current.block_number < EXCLUDED.block_number AND " +
      '(subnet_values_current."values" IS DISTINCT FROM EXCLUDED."values" ' +
      "OR subnet_values_current.epoch_block IS DISTINCT FROM EXCLUDED.epoch_block) " +
      "RETURNING 1) SELECT count(*)::integer AS n FROM changed",
    read,
  );
  const scope = netuidScope(body.range);
  const gone = await tx.query<{ n: number }>(
    `WITH gone AS (DELETE FROM subnet_values_current t WHERE ${scope.scope} AND NOT EXISTS (` +
      "SELECT 1 FROM jsonb_array_elements(?::jsonb) AS e(v) WHERE (e.v->>'netuid')::integer = t.netuid) " +
      "RETURNING 1) SELECT count(*)::integer AS n FROM gone",
    [...scope.scopeValues, json],
  );
  return {
    opened: countOf(changed),
    closed: countOf(gone),
    written: countOf(epochs),
  };
}

export async function writeChainValues(
  tx: StateSyncQuery,
  body: z.infer<typeof ChainValuesSyncSchema>,
): Promise<Applied> {
  // A row when the record differs from the newest one before this block.
  const written = await tx.query<{ n: number }>(
    'WITH written AS (INSERT INTO chain_values (block_number, block_time, "values") ' +
      "SELECT ?, to_timestamp(?::double precision / 1000), ?::jsonb WHERE NOT EXISTS (" +
      'SELECT 1 FROM (SELECT "values" FROM chain_values WHERE block_number < ? ' +
      'ORDER BY block_number DESC LIMIT 1) AS newest WHERE newest."values" = ?::jsonb) ' +
      "ON CONFLICT DO NOTHING RETURNING 1) SELECT count(*)::integer AS n FROM written",
    [
      body.block_number,
      body.block_time,
      JSON.stringify(body.values),
      body.block_number,
      JSON.stringify(body.values),
    ],
  );
  return add(NONE, { written: countOf(written) });
}

/** Each subnet's items as rows of state.subnet_account_epochs, given the
 * items' ids in the parameter dimension. */
export function subnetAccountRows(
  family: string,
  subnets: z.infer<typeof SubnetAccountsSyncSchema>["subnets"],
  ids: ReadonlyMap<string, number>,
) {
  return subnets.flatMap((subnet) => {
    distinct(
      `${family} subnet ${subnet.netuid}`,
      subnet.items.map((item) => item.name),
      every,
    );
    return subnet.items.map((item) => {
      // Accounts ascend bytewise, so a reader can find one in the row.
      const order = item.accounts
        .map((account, index) => ({ account, index }))
        .sort((left, right) => (left.account < right.account ? -1 : 1));
      order.forEach((entry, position) => {
        if (position > 0 && order[position - 1].account === entry.account)
          fail(
            STATE_SYNC_INVALID,
            `subnet ${subnet.netuid} ${item.name} holds ${entry.account} twice`,
          );
      });
      return {
        netuid: subnet.netuid,
        item: ids.get(item.name),
        epoch_block: subnet.epoch_block,
        accounts: order.map((entry) => entry.account.slice(2)),
        values: order.map((entry) => item.values[entry.index]),
      };
    });
  });
}
/** Those rows' accounts, as the column keeps them. */
export const ACCOUNT_KEYS =
  "ARRAY(SELECT decode(e.v, 'hex') FROM jsonb_array_elements_text(r.accounts) " +
  "WITH ORDINALITY AS e(v, o) ORDER BY e.o)";

export async function writeSubnetAccounts(
  tx: StateSyncQuery,
  body:
    | z.infer<typeof SubnetAccountsSyncSchema>
    | z.infer<typeof AccountSubnetsSyncSchema>,
): Promise<Applied> {
  distinct(
    body.family,
    body.subnets.map((subnet) => String(subnet.netuid)),
    (index) => netuidIn(body.range)(body.subnets[index].netuid),
  );
  epochGuard(
    body.subnets,
    body.block_number,
    (i) => `subnet ${body.subnets[i].netuid}`,
  );
  const items = body.subnets.flatMap((subnet) => subnet.items);
  const ids = await paramIds(tx, "storage", items);
  const rows = subnetAccountRows(body.family, body.subnets, ids);
  const written = await tx.query<{ n: number }>(
    "WITH written AS (INSERT INTO subnet_account_epochs (netuid, item, block_number, block_time, " +
      'epoch_block, accounts, "values") SELECT r.netuid, r.item, ?, to_timestamp(?::double precision / 1000), ' +
      `r.epoch_block, ${ACCOUNT_KEYS}, ${typedArray("values", "numeric")} ` +
      "FROM jsonb_to_recordset(?::jsonb) AS r(netuid integer, item smallint, epoch_block bigint, " +
      "accounts jsonb, values jsonb) ON CONFLICT DO NOTHING RETURNING 1) " +
      "SELECT count(*)::integer AS n FROM written",
    [body.block_number, body.block_time, JSON.stringify(rows)],
  );
  return add(NONE, { written: countOf(written) });
}

export async function writeStakeLocks(
  tx: StateSyncQuery,
  body: z.infer<typeof StakeLocksSyncSchema>,
): Promise<Applied> {
  distinct(
    "stake-locks locks",
    body.locks.map((row) => `${row.coldkey}:${row.netuid}:${row.hotkey}`),
    every,
  );
  distinct(
    "stake-locks hotkey locks",
    body.hotkey_locks.map(
      (row) => `${row.netuid}:${row.hotkey}:${row.decaying}`,
    ),
    every,
  );
  distinct(
    "stake-locks decaying",
    body.decaying.map((row) => `${row.coldkey}:${row.netuid}`),
    every,
  );
  const locks = await applyRanges(
    tx,
    {
      ...STAKE_LOCKS,
      ...WHOLE,
    },
    body.locks,
    body.block_number,
  );
  const hotkeys = await applyRanges(
    tx,
    {
      ...HOTKEY_LOCKS,
      ...WHOLE,
    },
    body.hotkey_locks,
    body.block_number,
  );
  const decaying = await applyRanges(
    tx,
    {
      ...DECAYING_LOCKS,
      ...WHOLE,
    },
    body.decaying,
    body.block_number,
  );
  return add(add(add(NONE, locks), hotkeys), decaying);
}

/** A JSON list of u16 as an integer[] over the recordset row. */
const integers = (column: string) => typedArray(column, "integer");

export async function writeWeights(
  tx: StateSyncQuery,
  body: z.infer<typeof WeightsSyncSchema>,
): Promise<Applied> {
  distinct(
    body.family,
    body.rows.map((row) => `${row.netuid_index}:${row.uid}`),
    every,
  );
  return add(
    NONE,
    await applyRanges(
      tx,
      {
        ...WEIGHTS,
        ...WHOLE,
      },
      body.rows,
      body.block_number,
    ),
  );
}

export async function writeBonds(
  tx: StateSyncQuery,
  body: z.infer<typeof BondsSyncSchema>,
): Promise<Applied> {
  distinct(
    body.family,
    body.subnets.map((row) => String(row.netuid_index)),
    every,
  );
  epochGuard(
    body.subnets,
    body.block_number,
    (i) => `index ${body.subnets[i].netuid_index}`,
  );
  const written = await tx.query<{ n: number }>(
    "WITH written AS (INSERT INTO bond_epochs (netuid_index, block_number, block_time, epoch_block, " +
      "uids, targets, bonds) SELECT r.netuid_index, ?, to_timestamp(?::double precision / 1000), " +
      `r.epoch_block, ${integers("uids")}, ${integers("targets")}, ${integers("bonds")} ` +
      "FROM jsonb_to_recordset(?::jsonb) AS r(netuid_index integer, epoch_block bigint, uids jsonb, " +
      "targets jsonb, bonds jsonb) ON CONFLICT DO NOTHING RETURNING 1) " +
      "SELECT count(*)::integer AS n FROM written",
    [body.block_number, body.block_time, JSON.stringify(body.subnets)],
  );
  return add(NONE, { written: countOf(written) });
}

export async function writeAxonExtras(
  tx: StateSyncQuery,
  body: z.infer<typeof AxonExtrasSyncSchema>,
): Promise<Applied> {
  distinct(
    "axon-extras prometheus",
    body.prometheus.map((row) => `${row.netuid}:${row.hotkey}`),
    every,
  );
  distinct(
    "axon-extras certificates",
    body.certificates.map((row) => `${row.netuid}:${row.hotkey}`),
    every,
  );
  const prometheus = await applyRanges(
    tx,
    {
      ...PROMETHEUS,
      ...WHOLE,
    },
    body.prometheus,
    body.block_number,
  );
  const certificates = await applyRanges(
    tx,
    {
      ...NEURON_CERTIFICATES,
      ...WHOLE,
    },
    body.certificates,
    body.block_number,
  );
  return add(add(NONE, prometheus), certificates);
}

export async function writeWeightCommits(
  tx: StateSyncQuery,
  body: z.infer<typeof WeightCommitsSyncSchema>,
): Promise<Applied> {
  distinct(
    "weight-commits hash commits",
    body.hash_commits.map((row) => `${row.netuid_index}:${row.hotkey}`),
    every,
  );
  distinct(
    "weight-commits epoch commits",
    body.epoch_commits.map(
      (row) => `${row.netuid_index}:${row.epoch}:${row.item}`,
    ),
    every,
  );
  const hashes = await applyRanges(
    tx,
    {
      ...WEIGHT_COMMITS,
      ...WHOLE,
    },
    body.hash_commits,
    body.block_number,
  );
  const epochs = await applyRanges(
    tx,
    {
      ...EPOCH_WEIGHT_COMMITS,
      ...WHOLE,
    },
    body.epoch_commits,
    body.block_number,
  );
  return add(add(NONE, hashes), epochs);
}

export async function writeChildkeyThresholds(
  tx: StateSyncQuery,
  body: z.infer<typeof ChildkeyThresholdsSyncSchema>,
): Promise<Applied> {
  distinct(
    body.family,
    body.parents.map((row) => row.parent),
    every,
  );
  return add(
    NONE,
    await applyRanges(
      tx,
      {
        ...CHILDKEY_THRESHOLDS,
        ...WHOLE,
      },
      body.parents,
      body.block_number,
    ),
  );
}

export async function writeHotkeyOwners(
  tx: StateSyncQuery,
  body: z.infer<typeof HotkeyOwnersSyncSchema>,
): Promise<Applied> {
  const inRange = keyIn(body.range);
  distinct(
    body.family,
    body.rows.map((row) => row.hotkey),
    (index) => inRange(body.rows[index].hotkey),
  );
  return add(
    NONE,
    await applyRanges(
      tx,
      {
        ...HOTKEY_OWNERS,
        ...keyScope("hotkey", body.range),
      },
      body.rows,
      body.block_number,
    ),
  );
}
