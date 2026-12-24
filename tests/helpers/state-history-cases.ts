// What a walk of older blocks must do and must never do, as cases one harness
// runs: against PGlite in the Vitest suite (tests/state-history-mode.test.ts)
// and against PostgreSQL 18 itself (tests/state-history-mode.pg18.ts), so both
// engines are held to the same answers. Every post goes through the route.
import assert from "node:assert/strict";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { encodeAccountId32 } from "../../src/ss58.ts";
import { handleStateSync } from "../../src/state-sync-route.ts";
import { createPgStateSyncStore } from "../../src/db/state-sync.ts";
import { createPgSubnetStateStore } from "../../src/db/subnet-state.ts";
import { createStateChildKeysStore } from "../../src/db/state-child-keys.ts";
import { createStateEmissionChangesStore } from "../../src/db/state-census-reads.ts";
import { createStateStakeReads } from "../../src/db/state-stake-reads.ts";
import { createPgEvmAssociationsStore } from "../../src/pg-evm-associations.ts";
import { createPgRelationRanges } from "../../src/pg-relation-ranges.ts";
import {
  dailyNeurons,
  dailyTotals,
  epochDays,
} from "../../src/db/state-neurons.ts";
import type {
  StateSyncDatabase,
  StateSyncQuery,
  StateSyncStore,
} from "../../src/state-sync-store.ts";
import type { StateSnapshot } from "../../schemas-src/state-snapshot.ts";

/** The state schema as the walk meets it, in the order it was made. */
export const STATE_HISTORY_MIGRATIONS = [
  "0057_chain_core.sql",
  "0060_subnet_emission_state.sql",
  "0061_subnet_commitments.sql",
  "0070_state_subnets_and_stake.sql",
  "0073_state_chain_census.sql",
  "0074_market.sql",
  "0077_state_storage_values.sql",
  "0078_market_economics.sql",
  "0089_state_param_scopes.sql",
  "0095_state_relations.sql",
  "0117_mechanism_neurons.sql",
  "0122_metagraph_day_passes.sql",
  "0128_state_subnet_history.sql",
  "0142_storage_key_width.sql",
  "0143_market_registration_samples.sql",
  "0145_state_history.sql",
  "0146_state_history_metagraph.sql",
  "0147_state_history_columns.sql",
  "0148_state_registration_rewrites.sql",
  "0153_chain_contract_state_history.sql",
  "0154_metagraph_burn_u64.sql",
] as const;

/** The live lanes' first block, and their second. */
export const FLOOR = 100_000;
export const NEXT = 100_100;
/** A block's time: twelve seconds apart, the first live block at noon. */
const NOON = Date.UTC(2026, 10, 20, 12);
export const timeOf = (block: number) => NOON + (block - FLOOR) * 12_000;
const DAY = 7_200;

const hex = (n: number) => n.toString(16).padStart(64, "0");
const k = (n: number) => `0x${hex(n)}`;
const ss58 = (n: number) =>
  encodeAccountId32(Buffer.from(hex(n), "hex")) as string;
/** Every block's hash in the chain the cases read. */
export const hashOf = (block: number) => k(1_000_000_000 + block);

/** A block the chain core has lost. */
const UNHELD = 77_777;

/** The chain core's answers, as the writer and the reads ask them. */
export const chain: StateSyncQuery = {
  async query<T>(text: string, values: unknown[] = []) {
    const hash = (block: number) => hashOf(block).slice(2);
    if (text.includes("BETWEEN")) {
      const [first, last] = values.map(Number);
      return Array.from({ length: last - first + 1 }, (_, at) => ({
        block: String(first + at),
        hash: hash(first + at),
      })).filter((row) => row.block !== String(UNHELD)) as T[];
    }
    if (text.includes("ANY(")) {
      const blocks = [...new Set((values[0] as string[]).map(Number))];
      return blocks.map((block) => ({
        block: String(block),
        ms: String(timeOf(block)),
      })) as T[];
    }
    const block = Number(values[0]);
    if (block === UNHELD) return [];
    return [
      {
        produced_at: new Date(timeOf(block)).toISOString(),
        produced_ms: String(timeOf(block)),
        ms: String(timeOf(block)),
        hash: hash(block),
        block_hash: hash(block),
      },
    ] as T[];
  },
};

const SECRET = "fixture-state-secret";

/** A post's body: its family, and whatever that family carries. */
type Body = { family: string } & Record<string, unknown>;

export interface Answer {
  status: number;
  // The route's own JSON, read by the cases field by field.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  body: any;
}

export interface Harness {
  state: StateSyncDatabase;
  store: StateSyncStore;
  sql<T = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<T[]>;
  post(body: Body): Promise<Answer>;
  read(family: string, query?: string): Promise<Answer>;
}

export function historyHarness(
  state: StateSyncDatabase,
  sql: Harness["sql"],
): Harness {
  const store = createPgStateSyncStore(state, chain);
  const env = { STATE_SNAPSHOT_SYNC_SECRET: SECRET, STATE_SYNC_STORE: store };
  const headers = { "x-state-snapshot-sync-token": SECRET };
  const url = "https://api.test/api/v1/internal/state-sync/";
  const answer = async (request: Request, family: string) => {
    const faults: unknown[] = [];
    const response = await handleStateSync(request, env, family, {
      onError: async (error) => faults.push(error),
    });
    assert.deepEqual(faults, [], `${family} answers without a fault`);
    return { status: response.status, body: await response.json() };
  };
  return {
    state,
    store,
    sql,
    post: (body) =>
      answer(
        new Request(url + body.family, {
          method: "POST",
          headers,
          body: JSON.stringify(body),
        }),
        body.family,
      ),
    read: (family, query = "") =>
      answer(new Request(`${url}${family}${query}`, { headers }), family),
  };
}

const whole = { from: null, to: null };
const at = (block: number) => ({
  block_number: block,
  block_hash: hashOf(block),
  block_time: timeOf(block),
  chunk: { index: 0, count: 1 },
});
const accepted = async (h: Harness, body: Body) => {
  const answer = await h.post(body);
  assert.deepEqual([answer.status, answer.body.error], [200, undefined]);
  return answer.body;
};
const refused = async (
  h: Harness,
  body: Body,
  status: number,
  reason: RegExp,
) => {
  const answer = await h.post(body);
  assert.equal(answer.status, status, JSON.stringify(answer.body));
  assert.match(answer.body.error, reason);
};

const span = (valid_from: number, valid_to: number) => ({
  valid_from,
  valid_to,
});
/** One chunk of a segment of a range family. */
const ranges = (
  family: string,
  lists: object,
  segment: { from: number; to: number; interval?: number },
  chunk = { index: 0, count: 1 },
) => ({
  family,
  historical: true,
  segment: { interval: 1_000, ...segment },
  chunk,
  ...lists,
});
const TOP = { from: 90_000, to: FLOOR };

const share = (coldkey: number, shares: string, hotkey = 7, netuid = 1) => ({
  coldkey: k(coldkey),
  hotkey: k(hotkey),
  netuid,
  shares,
});
const shares = (
  rows: object[],
  segment: { from: number; to: number; interval?: number } = TOP,
  chunk?: { index: number; count: number },
) => ranges("stake-shares", { rows }, segment, chunk);
const param = (name: string, value: string, kind = "u16") => ({
  name,
  kind,
  value,
});

export const perUid = (uids: number) => {
  const each = <T>(value: T) => Array.from({ length: uids }, () => value);
  return {
    active: each(true),
    validator_permit: each(true),
    consensus: each(10),
    incentive: each(20),
    dividends: each(30),
    validator_trust: each(40),
    emission: each("1000000000"),
    alpha_stake: each("5"),
    tao_stake: each("6"),
    total_stake: each("7000000000"),
    last_update: each(8),
  };
};
const metagraph = (
  netuid: number,
  epoch_block: number,
  extra: object = {},
) => ({
  netuid,
  epoch_block,
  uids: 2,
  burn: "500000000",
  moving_price: "0.5",
  ...perUid(2),
  ...extra,
});
export const epochs = (
  family: string,
  block: number,
  ...subnets: object[]
): Body => {
  const { chunk: _, ...read } = at(block);
  return { family, historical: true, ...read, subnets };
};
const close = (
  family: string,
  segment: { from: number; to: number },
  rows: number,
) => ({
  family,
  historical: true,
  segment: { interval: 360, ...segment },
  rows,
});

const liveMetagraph = (block: number, epoch: number, ...netuids: number[]) => ({
  family: "metagraph",
  ...at(block),
  range: whole,
  subnets: netuids.map((netuid) => {
    const { uids: _, ...subnet } = metagraph(netuid, epoch) as {
      uids: number;
    } & Record<string, unknown>;
    return {
      ...subnet,
      hotkeys: [k(100 * netuid), k(100 * netuid + 1)],
      coldkeys: [k(9_000), k(9_001)],
      registered_at_block: [90, 91],
      axons: [
        {
          uid: 0,
          ip: "10.0.0.1",
          ip_type: 4,
          port: 8091,
          protocol: 4,
          version: 1,
          block: 95,
        },
      ],
      mechanisms: [{ mechid: 1, incentive: [1, 2], last_update: [3, 4] }],
    };
  }),
});

const pool = (netuid: number, epoch_block: number, hotkeys = [7]) => ({
  netuid,
  epoch_block,
  hotkeys: hotkeys.map(k),
  total_alpha: hotkeys.map(() => "1000000000"),
  total_shares: hotkeys.map(() => "10"),
});

const identity = (coldkey: number, name: string) => ({
  coldkey: ss58(coldkey),
  name,
  url: "",
  github_repo: "",
  image: "",
  discord: "",
  description: "",
  additional: "",
});
const entry = (key: string, value: unknown) => ({
  key,
  netuid: null,
  accounts: [k(3)],
  key_parts: ["3"],
  value,
});
const digestOf = (n: number) => k(77_000 + n);
const snapshot = (family: string, block: number, body: object) =>
  ({
    family,
    block_number: block,
    block_hash: hashOf(block),
    captured_at: timeOf(block),
    ...body,
  }) as unknown as StateSnapshot;

/** Registrations held from genesis: subnet 3 ended just below the floor,
 * subnet 9 before it, and netuid 5 was two subnets, neither of them left. */
const PAST_SUBNETS = [
  [3, 20, 99_995],
  [5, 100, 95_500],
  [5, 95_500, 97_300],
  [9, 30, 96_000],
];
const subnetRow = (netuid: number) => ({
  netuid,
  registered_at_block: 10,
  owner_hotkey: k(1),
  owner_coldkey: k(2),
  token_name: null,
  token_symbol: null,
});

/** Each live family's pass at a block, with values that move with `turn`. */
export const livePasses = (block: number, turn: number): Body[] => {
  const read = at(block);
  const amount = String(10 + turn);
  return [
    {
      family: "subnets",
      ...read,
      range: whole,
      rows: [subnetRow(0), subnetRow(1), subnetRow(2)],
    },
    {
      family: "stake-shares",
      ...read,
      range: whole,
      rows: [share(1, "10"), share(2, amount)],
    },
    {
      family: "subnet-hyperparams",
      ...read,
      range: whole,
      rows: [
        { netuid: 1, ...param("tempo", "360") },
        { netuid: 1, ...param("immunity_period", String(5_000 + turn)) },
      ],
    },
    {
      family: "chain-params",
      ...read,
      rows: [
        param("network_immunity_period", "7200", "u64"),
        param("emission_gate_bar", amount, "u64f64"),
      ],
    },
    { family: "chain-values", ...read, values: { queue: [turn] } },
    liveMetagraph(block, block - 50, 1, 2),
    {
      family: "weights",
      ...read,
      rows: [{ netuid_index: 1, uid: 0, targets: [1], weights: [100 + turn] }],
    },
    {
      family: "hotkey-owners",
      ...read,
      range: whole,
      rows: [{ hotkey: k(7), coldkey: k(8) }],
    },
    {
      family: "account-info",
      ...read,
      range: whole,
      rows: [
        {
          account: k(5),
          nonce: 3 + turn,
          consumers: 1,
          providers: 1,
          sufficients: 0,
          flags: "0",
        },
      ],
    },
    {
      family: "child-keys",
      ...read,
      children: [{ parent: k(7), netuid: 1, child: k(9), proportion: "50" }],
      pending: [],
    },
    {
      family: "takes",
      ...read,
      delegates: [{ hotkey: k(7), take: 100 + turn }],
      childkeys: [{ hotkey: k(7), netuid: 1, take: 9 }],
    },
    {
      family: "stake-locks",
      ...read,
      locks: [
        {
          coldkey: k(1),
          netuid: 1,
          hotkey: k(7),
          locked_mass: amount,
          conviction: "1",
          last_update: 1,
        },
      ],
      hotkey_locks: [],
      decaying: [{ coldkey: k(1), netuid: 1, decaying: true }],
    },
    {
      family: "axon-extras",
      ...read,
      prometheus: [
        {
          netuid: 1,
          hotkey: k(100),
          ip: "10.0.0.2",
          ip_type: 4,
          port: 9_000 + turn,
          version: 1,
          block: 90,
        },
      ],
      certificates: [],
    },
    {
      family: "weight-commits",
      ...read,
      hash_commits: [{ netuid_index: 1, hotkey: k(7), commits: [turn] }],
      epoch_commits: [],
    },
    {
      family: "childkey-thresholds",
      ...read,
      parents: [{ parent: k(7), pending_check: true, suspended: false }],
    },
    {
      family: "storage-values",
      ...read,
      pallet: "System",
      item: "Digest",
      total: 1,
      range: whole,
      entries: [entry("0x01", turn)],
    },
    {
      family: "subnet-values",
      ...read,
      range: whole,
      subnets: [
        { netuid: 1, epoch_block: block - 50, values: { tempo: turn } },
      ],
    },
    {
      family: "subnet-accounts",
      ...read,
      range: whole,
      subnets: [
        {
          netuid: 1,
          epoch_block: block - 50,
          items: [
            {
              name: "alpha_dividends_per_subnet",
              kind: "u64",
              accounts: [k(7)],
              values: [amount],
            },
          ],
        },
      ],
    },
    {
      family: "bonds",
      ...read,
      subnets: [
        {
          netuid_index: 1,
          epoch_block: block - 50,
          uids: [0],
          targets: [1],
          bonds: [turn],
        },
      ],
    },
  ];
};

/** The live lanes' first two passes of every family. */
export async function seedLive(h: Harness): Promise<void> {
  for (const [netuid, from, to] of PAST_SUBNETS)
    await h.sql(
      "INSERT INTO subnets (netuid, valid_from, valid_to, registered_at_block, owner_hotkey, owner_coldkey) " +
        `SELECT ${netuid}, ${from}, ${to}, ${from}, decode('${hex(1)}', 'hex'), decode('${hex(2)}', 'hex')`,
    );
  const relations = createPgRelationRanges(h.state);
  for (const [turn, block] of [FLOOR, NEXT].entries()) {
    for (const body of livePasses(block, turn)) await accepted(h, body);
    for (const read of [
      snapshot("identities", block, { rows: [identity(5, "live")] }),
      snapshot("proxies", block, {
        rows: [
          {
            delegator: ss58(1),
            delegate: ss58(2),
            proxy_type: "Any",
            delay: 0,
            deposit: String(turn),
          },
        ],
      }),
      snapshot("evm-associations", block, {
        rows: [
          {
            netuid: 1,
            uid: 0,
            evm_key: `0x${"ab".repeat(20)}`,
            associated_block: 50,
            hotkey: ss58(100),
          },
        ],
      }),
      snapshot("coldkey-swaps", block, {
        policy: { announcement_delay: 10 + turn, reannouncement_delay: null },
        announcements: [
          {
            coldkey: ss58(1),
            new_coldkey: null,
            announcement_hash: null,
            execute_at: 5,
            disputed: false,
            disputed_at: null,
            policy_snapshot: null,
          },
        ],
        successors: [
          {
            key: ss58(1),
            kind: "coldkey",
            netuid: null,
            successor: ss58(2),
            root: null,
          },
          {
            key: ss58(7),
            kind: "hotkey",
            netuid: 1,
            successor: ss58(8),
            root: null,
          },
        ],
      }),
      snapshot("storage", block, {
        pallet: "Proxy",
        item: "Announcements",
        entries: [
          {
            key_suffix: "0x01",
            key: ["1"],
            value: turn,
            digest: digestOf(turn),
          },
        ],
      }),
    ])
      await relations.observe(read);
  }
}

/** Every table the walk writes beside a live lane, and what marks a row of
 * its own there. */
const RANGE_TABLES = [
  "stake_shares",
  "subnet_hyperparams",
  "chain_params",
  "chain_values",
  "neuron_registrations",
  "axons",
  "weights",
  "hotkey_owners",
  "account_info",
  "child_keys",
  "pending_child_keys",
  "delegate_takes",
  "childkey_takes",
  "stake_locks",
  "hotkey_locks",
  "decaying_locks",
  "prometheus",
  "neuron_certificates",
  "weight_commits",
  "epoch_weight_commits",
  "childkey_thresholds",
  "storage_values",
  "storage_entries",
  "identities",
  "proxies",
  "coldkey_swap_announcements",
  "coldkey_swap_policy",
  "coldkey_successors",
  "hotkey_successors",
  "evm_associations",
];
const EPOCH_TABLES = [
  "metagraph_epochs",
  "metagraph_day_passes",
  "mechanism_epochs",
  "subnet_value_epochs",
  "bond_epochs",
  "subnet_account_epochs",
];
/** What the live lanes alone write, whole. */
const LIVE_TABLES = [
  "walks",
  "observations",
  "metagraph_current",
  "mechanism_current",
  "subnet_values_current",
  "storage_observations",
];

/** Every live row with its place and its writing transaction: the same text
 * means no live row was written again, not even with its own values. */
async function liveRows(h: Harness): Promise<Record<string, string[]>> {
  const held: Record<string, string[]> = {};
  for (const [table, where] of [
    ...RANGE_TABLES.map((name) => [name, "sample_interval IS NULL"]),
    ...EPOCH_TABLES.map((name) => [name, `block_number >= ${FLOOR}`]),
    ...LIVE_TABLES.map((name) => [name, "TRUE"]),
    ["storage_items", "block_number > 0"],
  ]) {
    const rows = await h.sql<{ row: string }>(
      `SELECT concat_ws(' ', t.ctid::text, t.xmin::text, t::text) AS row FROM ${table} t WHERE ${where} ORDER BY 1`,
    );
    held[table] = rows.map((row) => row.row);
  }
  return held;
}

/** The walk's own rows and receipts, by their content alone. */
async function historyRows(h: Harness): Promise<Record<string, string[]>> {
  const held: Record<string, string[]> = {};
  for (const [table, row] of [
    ...RANGE_TABLES.map((name) => [
      `${name} t WHERE sample_interval IS NOT NULL`,
      "t::text",
    ]),
    ...EPOCH_TABLES.map((name) => [
      `${name} t WHERE block_number < ${FLOOR}`,
      "t::text",
    ]),
    ["legacy_stake t", "t::text"],
    ["history_floors t", "t::text"],
    [
      "history_segments t",
      "concat_ws(' ', family, scope, from_block, to_block, sample_interval, chunks, received, row_count, completed_at IS NOT NULL)",
    ],
    ["history_chunks t", "t::text"],
    ["history_held t", "t::text"],
  ]) {
    const rows = await h.sql<{ row: string }>(
      `SELECT ${row} AS row FROM ${table} ORDER BY 1`,
    );
    held[table] = rows.map((entry) => entry.row);
  }
  return held;
}

/** Take the walk's rows away, so the same live rows can meet it again. */
async function clearHistory(h: Harness): Promise<void> {
  for (const table of RANGE_TABLES)
    await h.sql(`DELETE FROM ${table} WHERE sample_interval IS NOT NULL`);
  for (const table of EPOCH_TABLES)
    await h.sql(`DELETE FROM ${table} WHERE block_number < ${FLOOR}`);
  for (const table of ["history_segments", "history_held", "legacy_stake"])
    await h.sql(`DELETE FROM ${table}`);
  await h.sql("DELETE FROM history_floors WHERE family <> 'legacy-stake'");
  await h.sql(
    "UPDATE history_floors SET complete_from = floor, complete_from_time = NULL",
  );
}

/** One post of every family below the floor: a value the live row still holds
 * at the join where the family has one, and another before it. */
const everyFamily = (): Body[] => {
  const older = span(91_000, 95_000);
  const newer = span(95_000, FLOOR);
  const lockOf = (locked_mass: string) => ({
    netuid: 1,
    hotkey: k(7),
    locked_mass,
    conviction: "1",
    last_update: 1,
  });
  return [
    shares([
      { ...share(1, "9"), ...older },
      { ...share(1, "10"), ...newer },
    ]),
    ranges(
      "subnet-hyperparams",
      {
        rows: [
          { netuid: 1, ...param("tempo", "99"), ...older },
          { netuid: 1, ...param("tempo", "360"), ...newer },
          { netuid: 1, ...param("retired_knob", "1", "bool"), ...older },
        ],
      },
      TOP,
    ),
    ranges(
      "chain-params",
      {
        rows: [
          { ...param("network_immunity_period", "7200", "u64"), ...newer },
        ],
      },
      TOP,
    ),
    ranges(
      "chain-values",
      {
        rows: [
          { ...older, block_time: timeOf(91_000), values: { queue: [9] } },
          { ...newer, block_time: timeOf(95_000), values: { queue: [0] } },
        ],
      },
      TOP,
    ),
    ranges(
      "neuron-registrations",
      {
        rows: [
          {
            netuid: 1,
            uid: 0,
            hotkey: k(100),
            coldkey: k(9_000),
            registered_at_block: 90,
            ...newer,
          },
          { netuid: 1, uid: 0, hotkey: k(101), coldkey: k(9_000), ...older },
        ],
      },
      TOP,
    ),
    ranges(
      "axons",
      {
        rows: [
          { netuid: 1, hotkey: k(100), ip: "10.0.0.9", port: 1, ...newer },
        ],
      },
      TOP,
    ),
    ranges(
      "weights",
      {
        rows: [
          { netuid_index: 1, uid: 0, targets: [1], weights: [100], ...newer },
          {
            netuid_index: 1,
            uid: 0,
            targets: [2, 3],
            weights: [1, 2],
            ...older,
          },
        ],
      },
      TOP,
    ),
    ranges(
      "hotkey-owners",
      { rows: [{ hotkey: k(7), coldkey: k(8), ...newer }] },
      TOP,
    ),
    ranges(
      "account-info",
      { rows: [{ account: k(5), nonce: 3, consumers: 1, ...newer }] },
      TOP,
    ),
    ranges(
      "child-keys",
      {
        children: [
          { parent: k(7), netuid: 1, child: k(9), proportion: "50", ...newer },
        ],
        pending: [
          {
            parent: k(7),
            netuid: 1,
            child: k(9),
            proportion: "50",
            cool_down_block: 5,
            ...older,
          },
        ],
      },
      TOP,
    ),
    ranges(
      "takes",
      {
        delegates: [{ hotkey: k(7), take: 100, ...newer }],
        childkeys: [{ hotkey: k(7), netuid: 1, take: 8, ...newer }],
      },
      TOP,
    ),
    ranges(
      "stake-locks",
      {
        locks: [{ coldkey: k(1), ...lockOf("10"), ...newer }],
        hotkey_locks: [{ decaying: false, ...lockOf("4"), ...older }],
        decaying: [{ coldkey: k(1), netuid: 1, decaying: true, ...newer }],
      },
      TOP,
    ),
    ranges(
      "axon-extras",
      {
        prometheus: [
          { netuid: 1, hotkey: k(100), ip: "10.0.0.2", port: 9_000, ...newer },
        ],
        certificates: [
          {
            netuid: 1,
            hotkey: k(100),
            algorithm: 1,
            public_key: "0x0102",
            ...older,
          },
        ],
      },
      TOP,
    ),
    ranges(
      "weight-commits",
      {
        hash_commits: [
          { netuid_index: 1, hotkey: k(7), commits: [0], ...newer },
        ],
        epoch_commits: [
          { netuid_index: 1, epoch: 4, item: "crv3", commits: ["a"], ...older },
        ],
      },
      TOP,
    ),
    ranges(
      "childkey-thresholds",
      {
        parents: [
          { parent: k(7), pending_check: true, suspended: false, ...newer },
        ],
      },
      TOP,
    ),
    ranges(
      "storage-values",
      {
        scope: "System.Digest",
        entries: [
          { ...entry("0x01", 0), ...newer },
          { ...entry("0x02", "gone"), ...older },
        ],
      },
      TOP,
    ),
    ranges(
      "storage-values",
      { scope: "Retired.Item", entries: [{ ...entry("0x", 4), ...older }] },
      TOP,
    ),
    ranges(
      "storage",
      {
        scope: "Proxy.Announcements",
        entries: [
          {
            key_suffix: "0x01",
            key: ["1"],
            value: 0,
            digest: digestOf(0),
            ...newer,
          },
        ],
      },
      TOP,
    ),
    ranges(
      "identities",
      { rows: [{ coldkey: ss58(5), name: "older", ...newer }] },
      TOP,
    ),
    ranges(
      "proxies",
      {
        rows: [
          {
            delegator: ss58(1),
            delegate: ss58(2),
            proxy_type: "Any",
            delay: 0,
            deposit: "0",
            ...newer,
          },
        ],
      },
      TOP,
    ),
    ranges(
      "evm-associations",
      {
        rows: [
          {
            netuid: 1,
            uid: 0,
            evm_key: `0x${"ab".repeat(20)}`,
            associated_block: 50,
            hotkey: ss58(100),
            ...newer,
          },
        ],
      },
      TOP,
    ),
    ranges(
      "coldkey-swaps",
      {
        announcements: [
          {
            coldkey: ss58(1),
            new_coldkey: null,
            announcement_hash: null,
            execute_at: 5,
            disputed: false,
            disputed_at: null,
            policy_snapshot: null,
            ...newer,
          },
        ],
        policy: [
          { announcement_delay: 3, reannouncement_delay: null, ...older },
          { announcement_delay: 10, reannouncement_delay: null, ...newer },
        ],
        successors: [
          {
            key: ss58(1),
            kind: "coldkey",
            netuid: null,
            successor: ss58(2),
            root: null,
            ...newer,
          },
          {
            key: ss58(7),
            kind: "hotkey",
            netuid: 1,
            successor: ss58(9),
            root: null,
            ...older,
          },
        ],
      },
      TOP,
    ),
    ranges(
      "legacy-stake",
      { rows: [{ coldkey: k(1), hotkey: k(7), stake: "12", ...older }] },
      { from: 90_000, to: 100_000 },
    ),
    epochs("metagraph", 99_000, metagraph(1, 98_990), metagraph(3, 98_980)),
    epochs(
      "metagraph",
      92_000,
      metagraph(2, 40_000, { day_pass: true, last_update: undefined }),
    ),
    epochs("mechanisms", 99_000, {
      netuid: 1,
      epoch_block: 98_990,
      mechanisms: [{ mechid: 1, incentive: [5, 6] }],
    }),
    epochs("subnet-values", 99_000, {
      netuid: 1,
      epoch_block: 98_990,
      values: { tempo: 7 },
    }),
    epochs("bonds", 99_000, {
      netuid_index: 1,
      epoch_block: 98_990,
      uids: [0, 1],
      targets: [1, 0],
      bonds: [3, 4],
    }),
    epochs("subnet-accounts", 99_000, {
      netuid: 1,
      epoch_block: 98_990,
      items: [
        {
          name: "alpha_dividends_per_subnet",
          kind: "u64",
          accounts: [k(9), k(7)],
          values: ["1", "2"],
        },
        { name: "axon_age", kind: "u16", accounts: [k(7)], values: ["3"] },
      ],
    }),
  ];
};

const stake = (h: Harness, coldkey = 1) =>
  h.sql(
    "SELECT valid_from::integer AS f, valid_to::integer AS t, shares::text AS v, sample_interval AS i " +
      `FROM stake_shares WHERE coldkey = decode('${hex(coldkey)}', 'hex') ORDER BY valid_from`,
  );

export const HISTORY_CASES: readonly [string, (h: Harness) => Promise<void>][] =
  [
    [
      "history below the floor leaves every live row byte-identical, and again changes nothing",
      async (h) => {
        const before = await liveRows(h);
        for (const table of [...RANGE_TABLES, ...EPOCH_TABLES])
          if (
            ![
              "hotkey_locks",
              "pending_child_keys",
              "neuron_certificates",
              "epoch_weight_commits",
              "metagraph_day_passes",
            ].includes(table)
          )
            assert.notEqual(before[table].length, 0, `${table} has live rows`);
        for (const body of everyFamily())
          assert.equal((await accepted(h, body)).applied, true, body.family);
        assert.deepEqual(await liveRows(h), before);
        const landed = await historyRows(h);
        for (const table of RANGE_TABLES)
          assert.notEqual(
            landed[`${table} t WHERE sample_interval IS NOT NULL`].length,
            0,
            `${table} holds history`,
          );
        for (const body of everyFamily())
          assert.equal((await accepted(h, body)).applied, false, body.family);
        assert.deepEqual(await historyRows(h), landed);
        assert.deepEqual(await liveRows(h), before);
      },
    ],
    [
      "a live pass after history changes only what it reads",
      async (h) => {
        for (const body of everyFamily()) await accepted(h, body);
        const landed = await historyRows(h);
        for (const body of livePasses(NEXT + 100, 2)) await accepted(h, body);
        assert.deepEqual(await historyRows(h), landed);
      },
    ],
    [
      "a post reaching past the floor is refused whole",
      async (h) => {
        const past = { from: 90_000, to: FLOOR + 1 };
        await refused(
          h,
          shares([{ ...share(1, "9"), ...span(91_000, 92_000) }], past),
          409,
          /live from 100000/,
        );
        await refused(
          h,
          epochs(
            "metagraph",
            FLOOR,
            metagraph(2, 99_990),
            metagraph(1, 99_991),
          ),
          409,
          /is live from 100000/,
        );
        // The refusal keeps the subnets' floors, so the same post again reads
        // no table for them.
        assert.deepEqual(
          await h.sql(
            "SELECT scope, floor::integer AS floor FROM history_floors " +
              "WHERE family = 'metagraph' AND scope <> '' ORDER BY scope",
          ),
          [
            { scope: "1", floor: FLOOR },
            { scope: "2", floor: FLOOR },
          ],
        );
        await refused(h, close("metagraph", past, 0), 409, /live from 100000/);
        // A row outside its own segment is no row of it.
        await refused(
          h,
          shares([{ ...share(1, "9"), ...span(89_999, 92_000) }]),
          400,
          /complete stake-shares chunk/,
        );
        assert.deepEqual(await stake(h), [
          { f: FLOOR, t: null, v: "10", i: null },
        ]);
        assert.deepEqual(
          await h.sql(
            `SELECT 1 FROM metagraph_epochs WHERE block_number < ${FLOOR}`,
          ),
          [],
        );
      },
    ],
    [
      "newest first and oldest first leave identical tables",
      async (h) => {
        const step = (from: number, value: string, tempo: string) => {
          const part = span(from, from + 2_000);
          return [
            shares(
              [
                { ...share(1, value), ...part },
                { ...share(3, "4"), ...part },
                ...(from === 94_000 ? [] : [{ ...share(4, "6"), ...part }]),
              ],
              { from, to: from + 2_000 },
            ),
            ranges(
              "subnet-hyperparams",
              {
                rows: [
                  { netuid: 1, ...param("tempo", tempo), ...part },
                  { netuid: 1, ...param("retired_knob", "1", "bool"), ...part },
                ],
              },
              { from, to: from + 2_000 },
            ),
            epochs(
              "metagraph",
              from + 720,
              metagraph(1, from + 700),
              metagraph(3, from + 701),
            ),
            epochs("metagraph", from + 1_080, metagraph(1, from + 1_060)),
            close("metagraph", { from, to: from + 2_000 }, 3),
          ];
        };
        const oldest = [
          step(90_000, "8", "99"),
          step(92_000, "8", "99"),
          step(94_000, "10", "360"),
          step(96_000, "10", "360"),
          step(98_000, "10", "360"),
        ];
        const land = async (steps: Body[][]) => {
          for (const step of steps)
            for (const body of step) await accepted(h, body);
          return historyRows(h);
        };
        const first = await land(oldest);
        const live = await liveRows(h);
        await clearHistory(h);
        const second = await land([...oldest].reverse());
        assert.deepEqual(second, first);
        await clearHistory(h);
        const mixed = await land([1, 4, 0, 3, 2].map((at) => oldest[at]));
        assert.deepEqual(mixed, first);
        assert.deepEqual(await liveRows(h), live);
        // Each value is one row across the segments that carried it.
        assert.deepEqual(await stake(h), [
          { f: 90_000, t: 94_000, v: "8", i: 1_000 },
          { f: 94_000, t: FLOOR, v: "10", i: 1_000 },
          { f: FLOOR, t: null, v: "10", i: null },
        ]);
        assert.deepEqual(
          (await stake(h, 4)).map((row) => [row.f, row.t]),
          [
            [90_000, 94_000],
            [96_000, FLOOR],
          ],
        );
        // The change is known to the interval before its sample; a first reading
        // is no change.
        assert.deepEqual(
          await h.sql(
            "SELECT p.valid_from::integer AS f, p.changed_after::integer AS after FROM subnet_hyperparams p " +
              "JOIN hyperparams h ON h.id = p.param WHERE h.name = 'tempo' ORDER BY p.valid_from",
          ),
          [
            { f: 90_000, after: null },
            { f: 94_000, after: 93_000 },
            { f: FLOOR, after: null },
          ],
        );
      },
    ],
    [
      "an interrupted segment resumes at its next chunk",
      async (h) => {
        const part = (index: number, coldkey: number, shares_ = "9") =>
          shares(
            [{ ...share(coldkey, shares_), ...span(91_000, FLOOR) }],
            TOP,
            { index, count: 3 },
          );
        assert.equal((await accepted(h, part(0, 11))).complete, false);
        await refused(h, part(2, 13), 409, /next chunk is 1/);
        await refused(
          h,
          { ...part(1, 12), chunk: { index: 1, count: 4 } },
          409,
          /declared in 3 chunks/,
        );
        const held = (await h.read("stake-shares")).body;
        assert.deepEqual(
          [held.floor, held.complete_from, held.coverage, held.segments],
          [
            FLOOR,
            FLOOR,
            [],
            [
              {
                ...TOP,
                interval: 1_000,
                chunks: 3,
                received: 1,
                rows: 1,
                whole: false,
              },
            ],
          ],
        );
        // The same chunk again is known by its receipt; another under its index
        // is refused, before its rows are looked at.
        assert.equal((await accepted(h, part(0, 11))).applied, false);
        await refused(h, part(0, 14), 409, /received otherwise/);
        await accepted(h, part(1, 12));
        const done = await accepted(h, part(2, 13));
        assert.deepEqual([done.applied, done.complete], [true, true]);
        assert.equal((await accepted(h, part(1, 12))).complete, true);
        const whole_ = (await h.read("stake-shares")).body;
        assert.equal(whole_.complete_from, 90_000);
        assert.deepEqual(whole_.coverage, [{ ...TOP, interval: 1_000 }]);
        assert.equal(whole_.segments[0].whole, true);
        assert.equal(whole_.segments[0].rows, 3);
      },
    ],
    [
      "an unfinished segment can be given up and cut again, a whole one never",
      async (h) => {
        const row = (coldkey: number) => ({
          ...share(coldkey, "9"),
          ...span(91_000, FLOOR),
        });
        const drop = (segment: object = {}) => ({
          family: "stake-shares",
          historical: true,
          segment: { ...TOP, interval: 1_000, ...segment },
          drop: true,
        });
        await accepted(h, shares([row(11)], TOP, { index: 0, count: 2 }));
        await refused(
          h,
          shares([{ ...share(11, "9"), ...span(95_000, FLOOR) }], {
            from: 95_000,
            to: FLOOR,
          }),
          409,
          /held from 90000 to 100000 every 1000/,
        );
        await refused(h, drop({ interval: 500 }), 409, /held from 90000/);
        assert.equal((await accepted(h, drop())).applied, true);
        assert.equal((await accepted(h, drop())).applied, false);
        assert.equal((await stake(h, 11)).length, 1, "its rows stay");
        // Read again, chunk 0 may carry other rows than it did before.
        const reread = shares([row(13)], TOP, { index: 0, count: 2 });
        assert.equal((await accepted(h, reread)).applied, true);
        await refused(
          h,
          shares([row(11)], TOP, { index: 0, count: 2 }),
          409,
          /received otherwise/,
        );
        assert.equal((await accepted(h, reread)).applied, false);
        await accepted(h, drop());
        // Cut otherwise, the held row is a no-op and the rest lands.
        const again = await accepted(h, shares([row(11), row(12)]));
        assert.deepEqual(
          [again.applied, again.complete, again.written, again.joined],
          [true, true, 1, 0],
        );
        await refused(h, drop(), 409, /never dropped/);
      },
    ],
    [
      "a value held at the floor stays two rows, and no read calls it a change",
      async (h) => {
        const newer = span(95_000, FLOOR);
        const older = span(90_000, 95_000);
        await accepted(
          h,
          ranges(
            "subnet-hyperparams",
            {
              rows: [
                { netuid: 1, ...param("tempo", "99"), ...older },
                { netuid: 1, ...param("tempo", "360"), ...newer },
                {
                  netuid: 1,
                  ...param("immunity_period", "4000"),
                  ...span(90_000, FLOOR),
                },
              ],
            },
            TOP,
          ),
        );
        await accepted(
          h,
          ranges(
            "child-keys",
            {
              children: [
                {
                  parent: k(7),
                  netuid: 1,
                  child: k(9),
                  proportion: "40",
                  ...older,
                },
                {
                  parent: k(7),
                  netuid: 1,
                  child: k(9),
                  proportion: "50",
                  ...newer,
                },
              ],
              pending: [],
            },
            TOP,
          ),
        );
        const bar = (18_446_744_073_709_551_616n * 3n).toString();
        await accepted(
          h,
          ranges(
            "chain-params",
            {
              rows: [
                {
                  ...param("network_immunity_period", "7200", "u64"),
                  ...newer,
                },
                { ...param("emission_gate_bar", bar, "u64f64"), ...older },
                { ...param("emission_gate_bar", "10", "u64f64"), ...newer },
              ],
            },
            TOP,
          ),
        );
        await accepted(
          h,
          ranges(
            "evm-associations",
            {
              rows: [
                {
                  netuid: 1,
                  uid: 0,
                  evm_key: `0x${"ab".repeat(20)}`,
                  associated_block: 50,
                  hotkey: ss58(100),
                  ...newer,
                },
              ],
            },
            TOP,
          ),
        );
        const state = h.state.read;
        const subnets = createPgSubnetStateStore(state, chain);
        const page = { limit: 50, offset: 0, before: null };
        const changes = (await subnets.hyperparamsHistory(1, page))!;
        // tempo changed at 95,000; immunity_period at the floor, from 4,000, and
        // again at the second live pass. Where history begins is an entry too.
        assert.deepEqual(
          changes.map((row) => row.block_number),
          [NEXT, FLOOR, 95_000, 90_000],
        );
        assert.deepEqual(
          (await subnets.hyperparamChanges(1, "tempo"))!.map((row) => [
            row.observed_at,
            row.value,
          ]),
          [
            [timeOf(90_000), 99],
            [timeOf(95_000), 360],
          ],
        );
        const family = await createStateChildKeysStore(
          state,
          chain,
        ).historyByParent(ss58(7));
        assert.deepEqual(
          family.map((row) => [row.proportion, row.captured_at]),
          [
            ["50", String(timeOf(95_000))],
            ["40", String(timeOf(90_000))],
          ],
        );
        const gate = (await createStateEmissionChangesStore(state, chain).rows(
          50,
          "param",
        ))!;
        const bars = gate as unknown as {
          key: string;
          block_number: string;
          predates_capture: boolean;
        }[];
        // The bar that carries over the floor is no change there, and only
        // the value the history begins with predates it.
        assert.deepEqual(
          bars
            .filter((row) => row.key === "emission_gate_bar")
            .map((row) => [Number(row.block_number), row.predates_capture]),
          [
            [NEXT, false],
            [95_000, false],
            [90_000, true],
          ],
        );
        const associated = await createPgEvmAssociationsStore({
          read: state,
        }).byH160(`0x${"ab".repeat(20)}`);
        assert.deepEqual(
          associated.map((row) => [row.current, row.netuid]),
          [[true, 1]],
        );
      },
    ],
    [
      "a public read ignores history with a gap above it until the gap closes",
      async (h) => {
        const tempo = (value: string, from: number, to: number) =>
          ranges(
            "subnet-hyperparams",
            {
              rows: [
                { netuid: 1, ...param("tempo", value), ...span(from, to) },
              ],
            },
            { from, to },
          );
        const values = async () =>
          (await createPgSubnetStateStore(
            h.state.read,
            chain,
          ).hyperparamChanges(1, "tempo"))!.map((row) => row.value);
        await accepted(h, tempo("50", 90_000, 94_000));
        assert.deepEqual(await values(), [360]);
        await accepted(h, tempo("360", 96_000, FLOOR));
        assert.deepEqual(await values(), [360]);
        const gap = (await h.read("subnet-hyperparams")).body;
        assert.equal(gap.complete_from, 96_000);
        assert.deepEqual(gap.coverage, [
          { from: 90_000, to: 94_000, interval: 1_000 },
          { from: 96_000, to: FLOOR, interval: 1_000 },
        ]);
        await accepted(h, tempo("70", 94_000, 96_000));
        assert.deepEqual(await values(), [50, 70, 360]);
        const closed = (await h.read("subnet-hyperparams")).body;
        assert.equal(closed.complete_from, 90_000);
        assert.deepEqual(closed.coverage, [{ ...TOP, interval: 1_000 }]);
        const paged = (await h.read("subnet-hyperparams", "?after=90000")).body;
        assert.deepEqual([paged.segments.length, paged.next], [2, null]);
        await h.sql(
          "INSERT INTO history_segments (family, from_block, to_block, sample_interval, chunks, received, row_count, completed_at) " +
            "SELECT 'weights', n * 10, n * 10 + 5, 5, 1, 1, 0, now() FROM generate_series(0, 1001) AS n",
        );
        const first = (await h.read("weights")).body;
        assert.deepEqual([first.segments.length, first.next], [1_000, 9_990]);
        const rest = (await h.read("weights", `?after=${first.next}`)).body;
        assert.deepEqual([rest.segments.length, rest.next], [2, null]);
      },
    ],
    [
      "a range that contradicts a held one refuses its whole chunk",
      async (h) => {
        await accepted(
          h,
          shares([{ ...share(1, "9"), ...span(96_000, 98_000) }], {
            from: 95_000,
            to: 98_000,
          }),
        );
        // The same key twice over the same blocks, inside one body.
        for (const [second, reason] of [
          [{ ...share(5, "2"), ...span(90_500, 92_000) }, /overlap/],
          [{ ...share(5, "1"), ...span(91_000, 92_000) }, /repeat a value/],
        ] as const)
          await refused(
            h,
            shares([{ ...share(5, "1"), ...span(90_000, 91_000) }, second], {
              from: 90_000,
              to: 95_000,
            }),
            400,
            reason,
          );
        // Rows left by a segment given up meet one read at another interval.
        const lower = { from: 90_000, to: 95_000 };
        await accepted(
          h,
          shares([{ ...share(6, "1"), ...span(90_000, 95_000) }], lower, {
            index: 0,
            count: 2,
          }),
        );
        await accepted(h, {
          family: "stake-shares",
          historical: true,
          segment: { ...lower, interval: 1_000 },
          drop: true,
        });
        const before = await historyRows(h);
        await refused(
          h,
          shares(
            [
              { ...share(8, "1"), ...span(90_000, 95_000) },
              { ...share(6, "1"), ...span(90_000, 95_000) },
            ],
            { ...lower, interval: 500 },
          ),
          409,
          /overlaps one already held/,
        );
        assert.deepEqual(await historyRows(h), before);
      },
    ],
    [
      "a field a runtime lacked is absent, never a zero",
      async (h) => {
        await accepted(
          h,
          ranges(
            "account-info",
            {
              rows: [
                { account: k(5), nonce: 0, ...span(95_000, FLOOR) },
                { account: k(6), consumers: 2, ...span(95_000, FLOOR) },
              ],
            },
            TOP,
          ),
        );
        assert.deepEqual(
          await h.sql(
            "SELECT nonce::integer AS nonce, consumers::integer AS consumers, flags::text AS flags " +
              "FROM account_info WHERE sample_interval IS NOT NULL ORDER BY account",
          ),
          [
            { nonce: 0, consumers: null, flags: null },
            { nonce: null, consumers: 2, flags: null },
          ],
        );
        const {
          alpha_stake: _a,
          tao_stake: _t,
          moving_price: _m,
          burn: _b,
          ...old
        } = metagraph(1, 98_990) as Record<string, unknown>;
        await accepted(h, epochs("metagraph", 99_000, old));
        const { total_stake: _s, ...older } = old;
        await accepted(
          h,
          epochs("metagraph", 98_000, { ...older, epoch_block: 97_990 }),
        );
        assert.deepEqual(
          await h.sql(
            "SELECT block_number::integer AS b, burn IS NULL AS burn, alpha_stake IS NULL AS alpha, " +
              "total_stake IS NULL AS total FROM metagraph_epochs " +
              `WHERE netuid = 1 AND block_number < ${FLOOR} ORDER BY block_number`,
          ),
          [
            { b: 98_000, burn: true, alpha: true, total: true },
            { b: 99_000, burn: true, alpha: true, total: false },
          ],
        );
        // An array of the wrong length is refused beside an absent one, by the
        // contract and by the table.
        await refused(
          h,
          epochs("metagraph", 97_000, {
            ...old,
            epoch_block: 96_990,
            incentive: [1],
          }),
          400,
          /complete metagraph chunk/,
        );
        await assert.rejects(
          h.sql(
            "UPDATE metagraph_epochs SET incentive = '{1}' WHERE netuid = 1 AND block_number = 99000",
          ),
          /check constraint/,
        );
        // The live lanes still owe every field.
        await assert.rejects(
          h.sql("UPDATE account_info SET flags = NULL WHERE valid_to IS NULL"),
          /account_info_live_fields_check/,
        );
      },
    ],
    [
      "burn keeps the chain's whole u64 range exactly",
      async (h) => {
        const max = "18446744073709551615";
        await accepted(
          h,
          epochs("metagraph", 99_000, metagraph(1, 98_990, { burn: max })),
        );
        await accepted(
          h,
          epochs(
            "metagraph",
            98_000,
            metagraph(1, 97_990, { burn: max, day_pass: true }),
          ),
        );
        assert.deepEqual(
          await h.sql(
            "SELECT burn::text AS burn FROM metagraph_epochs WHERE netuid = 1 AND block_number IN (98000, 99000) " +
              "UNION ALL SELECT burn::text FROM metagraph_day_passes WHERE netuid = 1 AND block_number = 98000",
          ),
          [{ burn: max }, { burn: max }],
        );
        await refused(
          h,
          epochs(
            "metagraph",
            97_000,
            metagraph(28, 96_990, { burn: "18446744073709551616" }),
          ),
          400,
          /burn: out of range/,
        );
      },
    ],
    [
      "an epoch is held once, a live one is passed over, and a segment closes on its count",
      async (h) => {
        const segment = { from: 97_200, to: FLOOR };
        // Subnet 1's epoch that the live lane observed at the floor.
        const top = epochs(
          "metagraph",
          99_980,
          metagraph(1, FLOOR - 50),
          metagraph(3, 99_900),
        );
        const day = epochs(
          "metagraph",
          99_000,
          metagraph(2, 40_000, { day_pass: true }),
          metagraph(1, 98_900),
        );
        assert.equal((await accepted(h, top)).applied, true);
        assert.equal((await accepted(h, top)).applied, false);
        await accepted(h, day);
        assert.deepEqual(
          await h.sql(
            "SELECT row_key, block_number::integer AS b FROM history_held",
          ),
          [{ row_key: `1:${FLOOR - 50}`, b: 99_980 }],
        );
        for (const [body, reason] of [
          [
            epochs("metagraph", 99_900, metagraph(1, FLOOR - 50)),
            /is after block/,
          ],
          [
            epochs("metagraph", 99_990, metagraph(1, FLOOR - 50)),
            /posted at another block/,
          ],
          [
            epochs("metagraph", 99_990, metagraph(3, 99_900)),
            /block 99980 holds/,
          ],
          [
            epochs("metagraph", 99_000, metagraph(1, 98_900, { burn: "1" })),
            /block 99000 holds/,
          ],
          [
            epochs("metagraph", 99_000, metagraph(1, 98_901)),
            /the block holds/,
          ],
          [
            epochs("metagraph", 99_000, metagraph(2, 98_900)),
            /both an epoch and a day pass/,
          ],
          [
            epochs(
              "metagraph",
              99_001,
              metagraph(2, 40_000, { day_pass: true }),
            ),
            /block 99000 holds/,
          ],
          [
            {
              ...epochs("metagraph", 98_000, metagraph(1, 97_900)),
              block_time: timeOf(98_001),
            },
            /another hash or time/,
          ],
        ] as const) {
          const answer = await h.post(body);
          assert.ok([400, 409].includes(answer.status), String(reason));
          assert.match(answer.body.error, reason);
        }
        // Four rows were posted there: two epochs, one the live lane holds, and
        // a day pass.
        await refused(
          h,
          close("metagraph", segment, 5),
          409,
          /holds 4 rows, not 5/,
        );
        assert.equal(
          (await accepted(h, close("metagraph", segment, 4))).applied,
          true,
        );
        assert.equal(
          (await accepted(h, close("metagraph", segment, 4))).applied,
          false,
        );
        await refused(
          h,
          close("metagraph", segment, 3),
          409,
          /closed at 4 rows/,
        );
        await refused(
          h,
          epochs("metagraph", 98_000, metagraph(1, 97_900)),
          409,
          /segment holding 98000 is closed/,
        );
        assert.equal((await accepted(h, top)).applied, false);
        const held = (await h.read("metagraph")).body;
        assert.equal(held.complete_from, 97_200);
        // Subnet 3 was gone before the live lane began: the family's floor.
        assert.deepEqual(held.subnet_floors, { 1: FLOOR, 2: FLOOR, 3: FLOOR });
      },
    ],
    [
      "a segment counts a row by the block it was read at, whatever its epoch block",
      async (h) => {
        // Read at the segment's first block, of an epoch in the one before it.
        await accepted(h, epochs("metagraph", 98_000, metagraph(1, 97_900)));
        await refused(
          h,
          close("metagraph", { from: 96_000, to: 98_000 }, 1),
          409,
          /holds 0 rows, not 1/,
        );
        await accepted(h, close("metagraph", { from: 98_000, to: FLOOR }, 1));
        await accepted(h, close("metagraph", { from: 96_000, to: 98_000 }, 0));
        await refused(
          h,
          epochs("metagraph", 90_000, metagraph(1, 0)),
          400,
          /epoch is 0/,
        );
      },
    ],
    [
      "a reused netuid is two subnets",
      async (h) => {
        const listed = (await h.read("subnet-registrations")).body;
        assert.equal(listed.through, NEXT);
        assert.deepEqual(
          listed.registrations.filter(
            (row: { netuid: number }) => row.netuid !== 9,
          ),
          [
            { netuid: 0, from: 10, to: null },
            { netuid: 1, from: 10, to: null },
            { netuid: 2, from: 10, to: null },
            { netuid: 3, from: 20, to: 99_995 },
            { netuid: 5, from: 100, to: 95_500 },
            { netuid: 5, from: 95_500, to: 97_300 },
          ],
        );
        // The version names the list and nothing else: a later pass that finds
        // the same subnets keeps it, a corrected registration does not.
        assert.match(listed.version, /^[0-9a-f]{64}$/);
        const again = async () =>
          (await h.read("subnet-registrations")).body.version;
        await h.sql(
          "UPDATE observations SET block_number = block_number + 1 WHERE family = 'subnets'",
        );
        assert.equal(await again(), listed.version);
        await h.sql(
          "UPDATE subnets SET valid_to = 97301 WHERE netuid = 5 AND valid_to = 97300",
        );
        assert.notEqual(await again(), listed.version);
        await h.sql(
          "UPDATE subnets SET valid_to = 97300 WHERE valid_to = 97301",
        );
        assert.equal(await again(), listed.version);
        await accepted(h, epochs("metagraph", 95_000, metagraph(5, 94_900)));
        await accepted(h, epochs("metagraph", 96_000, metagraph(5, 95_900)));
        await refused(
          h,
          epochs(
            "metagraph",
            95_800,
            metagraph(1, 95_700),
            metagraph(5, 95_400),
          ),
          409,
          /subnet 5 at 95800 was registered at 95500, after epoch 95400/,
        );
        await refused(
          h,
          epochs("bonds", 97_300, {
            netuid_index: 4_096 + 5,
            epoch_block: 97_200,
            uids: [],
            targets: [],
            bonds: [],
          }),
          409,
          /subnet 5 at 97300 was not registered/,
        );
        const held = (from: number, to: number) => ({
          ...share(1, "10", 7, 5),
          ...span(from, to),
        });
        await refused(
          h,
          shares([held(94_000, 97_000)]),
          409,
          /runs across 95500, where netuid 5 became another subnet/,
        );
        // Each ends where its subnet did, off the sampling grid, and equal
        // shares on either side stay two rows however they arrive.
        const lower = { from: 90_000, to: 95_500 };
        const upper = { from: 95_500, to: FLOOR };
        const both = async () =>
          (
            await h.sql(
              "SELECT valid_from::integer AS f, valid_to::integer AS t FROM stake_shares WHERE netuid = 5 ORDER BY 1",
            )
          ).map((row) => [row.f, row.t]);
        const two = [
          [94_000, 95_500],
          [95_500, 97_300],
        ];
        await accepted(h, shares([held(94_000, 95_500), held(95_500, 97_300)]));
        assert.deepEqual(await both(), two);
        await clearHistory(h);
        await accepted(h, shares([held(95_500, 97_300)], upper));
        await accepted(h, shares([held(94_000, 95_500)], lower));
        assert.deepEqual(await both(), two);
      },
    ],
    [
      "the other epoch families close on their own keys",
      async (h) => {
        const segment = { from: 98_000, to: FLOOR };
        for (const body of everyFamily().filter((body) =>
          ["mechanisms", "subnet-values", "bonds", "subnet-accounts"].includes(
            body.family,
          ),
        )) {
          await accepted(h, body);
          await accepted(
            h,
            close(
              body.family,
              segment,
              body.family === "subnet-accounts" ? 2 : 1,
            ),
          );
          assert.equal((await h.read(body.family)).body.complete_from, 98_000);
        }
      },
    ],
    [
      "the daily reads begin where every family a neuron joins is whole",
      async (h) => {
        const state = h.state.read;
        const day = (block: number) =>
          new Date(timeOf(block)).toISOString().slice(0, 10);
        const oldest = async () => (await epochDays(state, 1, null)).oldest;
        const segment = { from: FLOOR - 3 * DAY, to: FLOOR };
        let posted = 0;
        for (let block = segment.from + 100; block < FLOOR; block += DAY / 2) {
          await accepted(
            h,
            epochs("metagraph", block, metagraph(1, block - 10)),
          );
          posted += 1;
        }
        await accepted(h, close("metagraph", segment, posted));
        assert.equal(
          await oldest(),
          day(FLOOR),
          "the other families are not whole",
        );
        const held = span(segment.from, FLOOR);
        await accepted(
          h,
          ranges(
            "neuron-registrations",
            {
              rows: [0, 1].map((uid) => ({
                netuid: 1,
                uid,
                hotkey: k(100 + uid),
                coldkey: k(9_000 + uid),
                ...held,
              })),
            },
            segment,
          ),
        );
        await accepted(h, ranges("axons", { rows: [] }, segment));
        await accepted(
          h,
          ranges("takes", { delegates: [], childkeys: [] }, segment),
        );
        assert.equal(await oldest(), day(FLOOR));
        await accepted(h, ranges("subnet-hyperparams", { rows: [] }, segment));
        // The walk's own first day began at noon, so the next one is the first
        // whole day.
        const first = day(segment.from + DAY);
        assert.equal(await oldest(), first);
        const totals = await dailyTotals(state, { netuid: 1 }, {});
        // Whose registration block no runtime kept is served without one.
        assert.deepEqual(
          (await dailyNeurons(state, { netuid: 1 }, { days: [first] })).map(
            (row) => [row.uid, row.registered_at_block, row.is_immunity_period],
          ),
          [
            [0, null, 0],
            [1, null, 0],
          ],
        );
        assert.deepEqual(
          totals.map((row) => [row.snapshot_date, row.neuron_count]),
          [
            [first, 2],
            [day(segment.from + 2 * DAY), 2],
            [day(FLOOR), 2],
          ],
        );
      },
    ],
    [
      "a subnet gone before live capture shows no holder now",
      async (h) => {
        const pools = (block: number, ...subnets: object[]) => ({
          family: "hotkey-alpha",
          ...at(block),
          range: whole,
          subnets,
        });
        await accepted(h, pools(FLOOR, pool(1, FLOOR - 10)));
        await accepted(h, pools(NEXT, pool(1, NEXT - 10), pool(9, NEXT, [])));
        await accepted(h, {
          ...pools(95_000, pool(9, 94_990)),
          historical: true,
        });
        await accepted(
          h,
          shares([{ ...share(1, "10", 7, 9), ...span(94_000, 96_000) }]),
        );
        const stakes = () => createStateStakeReads(h.state.read);
        assert.deepEqual(
          (await stakes().chainHolders())!.rows.map((row) => row.netuid),
          [1],
        );
        assert.deepEqual((await stakes().subnetHolders(9, 5))!.rows, []);
        // Nor where only its history is held, whatever wrote it.
        await h.sql(
          "DELETE FROM hotkey_alpha_epochs WHERE netuid = 9 AND block_number >= $1",
          [FLOOR],
        );
        assert.deepEqual(
          (await stakes().chainHolders())!.rows.map((row) => row.netuid),
          [1],
        );
        assert.equal((await stakes().subnetHolders(9, 5))!.block, null);
      },
    ],
    [
      "contract code and storage land by segment and stay private",
      async (h) => {
        const account = (n: number) => `0x${n.toString(16).padStart(40, "0")}`;
        const code = (n: number) => `0x600${n}600${n}`;
        const codeHash = (bytes: string) =>
          `0x${bytesToHex(keccak_256(hexToBytes(bytes.slice(2))))}`;
        const segment = { from: 100, to: 110, interval: 1 };
        const first = code(1);
        const second = code(2);
        const third = code(3);
        const body = (
          chunk: { index: number; count: number },
          codes: object[],
          assignments: object[],
          storage: object[],
          over: object = {},
        ) => ({
          family: "contract-state",
          historical: true,
          segment,
          chunk,
          codes,
          assignments,
          storage,
          ...over,
        });
        const codeRow = (bytes: string, at: number) => ({
          hash: codeHash(bytes),
          code: bytes,
          block_number: at,
        });
        const assign = (who: number, hash: string | null, at: number) => ({
          account: account(who),
          code_hash: hash,
          block_number: at,
        });
        const slot = (
          who: number,
          what: number,
          at: number,
          value: string,
        ) => ({
          account: account(who),
          slot: k(what),
          block_number: at,
          value,
        });
        const one = body(
          { index: 0, count: 2 },
          [codeRow(first, 100)],
          [assign(1, codeHash(first), 100)],
          [slot(1, 1, 100, "0x0001")],
        );
        assert.deepEqual(
          await accepted(h, one).then((receipt) => [
            receipt.complete,
            receipt.written,
          ]),
          [false, 3],
        );
        const two = body(
          { index: 1, count: 2 },
          [codeRow(second, 101)],
          [assign(1, codeHash(second), 105), assign(2, codeHash(second), 101)],
          [slot(1, 1, 105, "0x")],
        );
        assert.deepEqual(
          await accepted(h, two).then((receipt) => [
            receipt.complete,
            receipt.written,
          ]),
          [true, 4],
        );
        const replay = await accepted(h, one);
        assert.deepEqual(
          [replay.applied, replay.complete, replay.written],
          [false, true, 0],
        );
        const ranges = await h.sql(
          "SELECT encode(account, 'hex') AS account, encode(code_hash, 'hex') AS code_hash, " +
            "valid_from::integer, valid_to::integer FROM contract_code_ranges ORDER BY account, valid_from",
        );
        assert.deepEqual(ranges, [
          {
            account: account(1).slice(2),
            code_hash: codeHash(first).slice(2),
            valid_from: 100,
            valid_to: 105,
          },
          {
            account: account(1).slice(2),
            code_hash: codeHash(second).slice(2),
            valid_from: 105,
            valid_to: null,
          },
          {
            account: account(2).slice(2),
            code_hash: codeHash(second).slice(2),
            valid_from: 101,
            valid_to: null,
          },
        ]);
        const stored = await h.sql(
          "SELECT encode(account, 'hex') AS account, block_number::integer, " +
            "encode(value, 'hex') AS value FROM contract_storage_changes ORDER BY block_number",
        );
        assert.deepEqual(stored, [
          { account: account(1).slice(2), block_number: 100, value: "01" },
          { account: account(1).slice(2), block_number: 105, value: "" },
        ]);
        const read = (await h.read("contract-state")).body;
        assert.deepEqual(
          [read.ready, read.floor, read.complete_from, read.coverage],
          [true, null, null, [{ from: 100, to: 110, interval: 1 }]],
        );
        await refused(
          h,
          body(
            { index: 0, count: 1 },
            [{ hash: codeHash(second), code: first, block_number: 200 }],
            [],
            [],
            { segment: { from: 200, to: 201, interval: 1 } },
          ),
          400,
          /hashes to/,
        );
        await refused(
          h,
          body(
            { index: 0, count: 1 },
            [],
            [assign(1, codeHash(first), 200)],
            [],
            { segment: { from: 200, to: 201, interval: 1 } },
          ),
          400,
          /assigned but not carried/,
        );
        await h.sql(
          "INSERT INTO contract_codes (code_hash, code, first_block) " +
            "VALUES (decode($1, 'hex'), decode('00', 'hex'), 0)",
          [codeHash(third).slice(2)],
        );
        await refused(
          h,
          body({ index: 0, count: 1 }, [codeRow(third, 200)], [], [], {
            segment: { from: 200, to: 201, interval: 1 },
          }),
          409,
          /held otherwise/,
        );
        await h.sql(
          "INSERT INTO contract_code_changes (account, code_hash, block_number) " +
            "VALUES (decode($1, 'hex'), decode($2, 'hex'), 300)",
          [account(1).slice(2), codeHash(second).slice(2)],
        );
        await refused(
          h,
          body(
            { index: 0, count: 1 },
            [codeRow(first, 300)],
            [assign(1, codeHash(first), 300)],
            [],
            { segment: { from: 300, to: 301, interval: 1 } },
          ),
          409,
          /held with other code/,
        );
        await h.sql(
          "INSERT INTO contract_storage_changes (account, slot, block_number, value) " +
            "VALUES (decode($1, 'hex'), decode($2, 'hex'), 300, decode('02', 'hex'))",
          [account(1).slice(2), k(1).slice(2)],
        );
        await refused(
          h,
          body({ index: 0, count: 1 }, [], [], [slot(1, 1, 300, "0x03")], {
            segment: { from: 300, to: 301, interval: 1 },
          }),
          409,
          /another value/,
        );
      },
    ],
    [
      "block roots land in order under the chain's own hashes",
      async (h) => {
        const roots = (from: number, count: number) =>
          Array.from({ length: count }, (_, at) => [
            from + at,
            hashOf(from + at),
            k(from + at),
            k(5),
          ]);
        const segment = { from: 0, to: 30, interval: 1 };
        const body = (
          rows: unknown[],
          index: number,
          count = 2,
          over: object = {},
        ) => ({
          family: "block-roots",
          historical: true,
          segment: { ...segment, ...over },
          chunk: { index, count },
          rows,
        });
        await refused(h, body(roots(1, 20), 0), 400, /every block from 0/);
        await refused(h, body(roots(0, 30), 0), 400, /every block from 0/);
        await refused(
          h,
          body([[0, k(1), k(2), k(3)], ...roots(1, 10)], 0),
          409,
          /block 0 is 0x/,
        );
        await refused(
          h,
          body(roots(77_770, 10), 0, 1, { from: 77_770, to: 77_780 }),
          409,
          /block 77777 is not held/,
        );
        assert.equal((await accepted(h, body(roots(0, 20), 0))).written, 20);
        await refused(h, body(roots(20, 9), 1), 400, /last chunk's to 29/);
        assert.equal(
          (await accepted(h, body(roots(20, 10), 1))).complete,
          true,
        );
        await h.sql(
          "UPDATE block_roots SET extrinsics_root = state_root WHERE block_number = 25",
        );
        await h.sql(
          "DELETE FROM history_segments WHERE family = 'block-roots'",
        );
        await refused(
          h,
          body(roots(20, 10), 0, 1, { from: 20 }),
          409,
          /block 25 is held/,
        );
        const read = (await h.read("block-roots")).body;
        assert.deepEqual(
          [read.floor, read.complete_from, read.coverage],
          [null, null, []],
        );
      },
    ],
    [
      "a floor is fixed on the first read and never moves",
      async (h) => {
        const first = (await h.read("stake-shares")).body;
        assert.deepEqual([first.floor, first.complete_from], [FLOOR, FLOOR]);
        await accepted(
          h,
          shares([{ ...share(1, "9"), ...span(91_000, 92_000) }]),
        );
        assert.equal((await h.read("stake-shares")).body.floor, FLOOR);
        // Stake before subnet pools has no live lane to wait for.
        const legacy = (await h.read("legacy-stake")).body;
        assert.deepEqual([legacy.ready, legacy.floor], [true, 4_920_351]);
        // An item the live lane reads has its own; one it never held has the
        // family's.
        for (const scope of ["System.Digest", "Retired.Item"])
          assert.equal(
            (await h.read("storage-values", `?scope=${scope}`)).body.floor,
            FLOOR,
          );
        // A family observed and never filled ends at what it was observed at.
        await h.sql("DELETE FROM childkey_thresholds");
        assert.equal((await h.read("childkey-thresholds")).body.floor, NEXT);
        await h.sql("DELETE FROM hotkey_owners");
        await h.sql("DELETE FROM observations WHERE family = 'hotkey_owners'");
        const none = (await h.read("hotkey-owners")).body;
        assert.deepEqual([none.ready, none.floor], [false, null]);
        await refused(
          h,
          ranges("hotkey-owners", { rows: [] }, TOP),
          409,
          /no live row to end at yet/,
        );
        assert.equal((await h.read("stake-shares")).body.ready, true);
        // A refused post keeps the floor it had fixed.
        await refused(
          h,
          ranges("weights", { rows: [] }, { from: 0, to: FLOOR + 1 }),
          409,
          /live from/,
        );
        assert.equal(
          (await h.sql("SELECT 1 FROM history_floors WHERE family = 'weights'"))
            .length,
          1,
        );
        // Nor is there one for an item of a store the live lane never filled.
        await h.sql("DELETE FROM storage_entries");
        const item = await h.read("storage", "?scope=Proxy.Announcements");
        assert.deepEqual([item.body.ready, item.body.floor], [false, null]);
        // A block the chain core cannot date moves the mark all the same, and
        // is no block an epoch can be read at.
        await accepted(
          h,
          ranges(
            "takes",
            { delegates: [], childkeys: [] },
            {
              from: UNHELD,
              to: FLOOR,
            },
          ),
        );
        assert.equal((await h.read("takes")).body.complete_from, UNHELD);
        await refused(
          h,
          epochs("metagraph", UNHELD, metagraph(1, UNHELD - 10)),
          409,
          /another hash or time/,
        );
        // Without a subnets pass, no netuid can be placed.
        await h.sql("DELETE FROM observations WHERE family = 'subnets'");
        await refused(
          h,
          ranges("weights", { rows: [] }, TOP),
          429,
          /subnets are observed through -1/,
        );
        for (const [family, query] of [
          ["storage-values", ""],
          ["storage-values", `?scope=System.${"A".repeat(200)}`],
          ["stake-shares", "?scope=System.Digest"],
          ["stake-shares", "?scope=x"],
          ["stake-shares", "?after=x"],
        ])
          assert.equal((await h.read(family, query)).status, 400);
      },
    ],
  ];
