// The neuron and validator stores read the state schema's metagraph once the
// producer has observed it whole, and their D1-era documents before
// (src/db/state-neuron-stores.ts over src/db/state-neurons.ts), on a real
// engine (PGlite) holding migrations 0060, 0061, 0070, 0073 and 0089, with every fixture
// written through the state-sync writer.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, test, vi } from "vitest";
import { StateSyncSchema } from "../schemas-src/state-sync.ts";
import { createPgStateSyncStore } from "../src/db/state-sync.ts";
import {
  createStateChainConcentrationStore,
  createStateNeuronAggregateStore,
  createStateNeuronDailyViewStore,
  createStateNeuronHistoryStore,
  createStateNeuronLiveStore,
  createStateNeuronMetricStore,
  createStateNeuronSnapshotStore,
  createStateNeuronSummaryStore,
  createStateNeuronViewStore,
  createStateValidatorEnrichmentStore,
  createStateValidatorHistoryStore,
} from "../src/db/state-neuron-stores.ts";
import {
  CURRENT_NEURONS_MAX_AGE_MS,
  currentNeurons,
  keyHex,
  mechanismVectors,
  raoText,
  slotHistory,
} from "../src/db/state-neurons.ts";
import { createStateWeightVectorsStore } from "../src/db/state-weight-vectors.ts";
import { NEURON_COLUMNS } from "../src/metagraph-neurons.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";
import { encodeAccountId32 } from "../src/ss58.ts";

const k = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
const ss58 = (n: number) =>
  encodeAccountId32(Uint8Array.from(Buffer.from(k(n).slice(2), "hex")))!;
const HOUR = 3_600_000;
const D1 = Date.UTC(2026, 10, 29);
const D2 = Date.UTC(2026, 10, 30);
const D3 = Date.UTC(2026, 11, 1);
const read = (block: number, time: number) => ({
  block_number: block,
  block_hash: `0x${"ab".repeat(32)}`,
  block_time: time,
  chunk: { index: 0, count: 1 },
});
const whole = { from: null, to: null };

interface Uid {
  hotkey: number;
  coldkey?: number;
  reg?: number;
  active?: boolean;
  permit?: boolean;
  consensus?: number;
  incentive?: number;
  dividends?: number;
  trust?: number;
  emission?: string;
  stake?: string;
}
type AxonAt = { uid: number; ip: string; ip_type: 4 | 6; port: number };

function subnet(netuid: number, epoch: number, uids: Uid[], axons: AxonAt[]) {
  const each = <T>(value: (uid: Uid) => T) => uids.map(value);
  return {
    netuid,
    epoch_block: epoch,
    burn: "1",
    moving_price: "0.5",
    hotkeys: each((uid) => k(uid.hotkey)),
    coldkeys: each((uid) => k(uid.coldkey ?? 500)),
    registered_at_block: each((uid) => uid.reg ?? 1),
    active: each((uid) => uid.active ?? true),
    validator_permit: each((uid) => uid.permit ?? false),
    consensus: each((uid) => uid.consensus ?? 0),
    incentive: each((uid) => uid.incentive ?? 0),
    dividends: each((uid) => uid.dividends ?? 0),
    validator_trust: each((uid) => uid.trust ?? 0),
    emission: each((uid) => uid.emission ?? "0"),
    alpha_stake: each(() => "0"),
    tao_stake: each(() => "0"),
    total_stake: each((uid) => uid.stake ?? "0"),
    last_update: each(() => 1),
    axons: axons.map((axon) => ({
      ...axon,
      protocol: 4,
      version: 1,
      block: 1,
    })),
  };
}

// Subnet 1 at each epoch. UID 2 holds the zero account: no neuron, and its
// incentive ranks nobody.
const A = 100,
  B = 101,
  C = 103,
  D = 201,
  E = 999;
const subnetOne = (epoch: number, overrides: Partial<Uid>[] = []) =>
  subnet(
    1,
    epoch,
    [
      {
        hotkey: A,
        reg: 1,
        permit: true,
        consensus: 65535,
        incentive: 30000,
        dividends: 65535,
        trust: 65535,
        emission: "1500000000",
        stake: "12000000000",
      },
      {
        hotkey: B,
        coldkey: 501,
        reg: 60,
        active: false,
        incentive: 30000,
        emission: "999999999",
        stake: "9000000000",
      },
      { hotkey: 0, incentive: 65535 },
      { hotkey: C, coldkey: 503, reg: 0, stake: "100000000000" },
    ].map((uid, index) => ({ ...uid, ...overrides[index] })),
    [
      { uid: 0, ip: "10.0.0.1", ip_type: 4, port: 8091 },
      { uid: 1, ip: "0.0.0.0", ip_type: 4, port: 0 },
      { uid: 3, ip: "::102:304", ip_type: 6, port: 80 },
    ],
  );
const subnetTwo = (epoch: number, stake = "5000000000") =>
  subnet(
    2,
    epoch,
    [
      {
        hotkey: A,
        permit: true,
        emission: "250000000",
        stake,
      },
      { hotkey: D, coldkey: 600, incentive: 100, stake: "7" },
    ],
    [{ uid: 1, ip: "2001:db8::1", ip_type: 6, port: 0 }],
  );
const root = (epoch: number) =>
  subnet(0, epoch, [{ hotkey: 1, permit: true, stake: "1000000000000" }], []);

const migration = (name: string) =>
  readFileSync(
    new URL(`../migrations/postgres/${name}`, import.meta.url),
    "utf8",
  );

async function engine() {
  const db = new PGlite();
  for (const name of [
    "0060_subnet_emission_state.sql",
    "0061_subnet_commitments.sql",
    "0070_state_subnets_and_stake.sql",
    "0073_state_chain_census.sql",
    "0089_state_param_scopes.sql",
    "0117_mechanism_neurons.sql",
    "0122_metagraph_day_passes.sql",
    "0145_state_history.sql",
    "0146_state_history_metagraph.sql",
  ])
    await db.exec(migration(name));
  // The two app tables the validator history and concentration stores read
  // beside the state, as their migrations declare them.
  await db.exec(`CREATE SCHEMA IF NOT EXISTS app;
    CREATE TABLE app.subnet_snapshots (netuid bigint NOT NULL,
      snapshot_date text COLLATE "C" NOT NULL, total_stake_tao double precision,
      tao_in_pool_tao double precision, alpha_in_pool double precision,
      PRIMARY KEY (netuid, snapshot_date));
    CREATE TABLE app.chain_concentration_daily (day text COLLATE "C" PRIMARY KEY);
    SET search_path TO state`);
  const run =
    (runner: PGlite | { query: PGlite["query"] }) =>
    async <T>(text: string, values: unknown[] = []) =>
      (await runner.query(toPositionalPlaceholders(text), values)).rows as T[];
  const state = { query: run(db) };
  const writer = createPgStateSyncStore(
    {
      read: state,
      transaction: (callback) =>
        db.transaction((tx) =>
          callback({ query: run(tx as unknown as PGlite) }),
        ),
    },
    { query: async <T>() => [] as T[] },
  );
  return {
    db,
    state,
    write: (body: unknown) => writer.write(StateSyncSchema.parse(body)),
  };
}

const metagraph = (block: number, time: number, subnets: unknown[]) => ({
  family: "metagraph",
  ...read(block, time),
  range: whole,
  subnets,
});

/** Every store over the fixture, each falling back to a store that names
 * what it was asked. */
function stores(state: { query: PGlite["query"] | unknown }, app = state) {
  const asked =
    (name: string) =>
    async (...args: unknown[]) =>
      [`fallback ${name}`, ...args] as never;
  const fallback = new Proxy(
    {},
    { get: (_target, name) => asked(String(name)) },
  ) as never;
  const query = state as never;
  return {
    snapshot: createStateNeuronSnapshotStore(query, fallback),
    live: createStateNeuronLiveStore(query, fallback),
    view: createStateNeuronViewStore(query, fallback),
    metric: createStateNeuronMetricStore(query, fallback),
    aggregate: createStateNeuronAggregateStore(query, fallback),
    summary: createStateNeuronSummaryStore(query, fallback),
    history: createStateNeuronHistoryStore(query, fallback),
    daily: createStateNeuronDailyViewStore(query, fallback),
    validators: createStateValidatorHistoryStore(
      query,
      app as never,
      fallback,
      { maxSourceRows: 5, maxDurationMillis: 20_000 },
    ),
    enrichment: createStateValidatorEnrichmentStore(query, fallback),
    concentration: createStateChainConcentrationStore(
      query,
      app as never,
      fallback,
    ),
  };
}

describe("before the producer's first whole metagraph pass", () => {
  test("every read answers from the documents, even with a pass landing", async () => {
    const { db, state, write } = await engine();
    // One chunk of two: rows land, the family is not observed.
    await write({
      ...metagraph(100, D1, [subnetOne(90)]),
      chunk: { index: 0, count: 2 },
      range: { from: 0, to: 1 },
    });
    const s = stores(state);
    const calls: [string, () => Promise<unknown>][] = [
      ["subnetRows", () => s.snapshot.subnetRows(1, false)],
      ["burnOwner", () => s.snapshot.burnOwner(1)],
      ["newestCapture", () => s.live.newestCapture()],
      ["economicsRows", () => s.live.economicsRows(1)],
      ["directoryRows", () => s.live.directoryRows(true)],
      ["rows", () => s.view.rows({ columns: ["uid"] })],
      ["performanceRows", () => s.metric.performanceRows()],
      ["dailyRows", () => s.metric.dailyRows(1, "2026-11-29", ["uid"], 1)],
      ["aggregateRows", () => s.aggregate.aggregateRows()],
      ["completeRows", () => s.summary.completeRows()],
      ["dailyValidators", () => s.summary.dailyValidators("a", "b")],
      ["dailyTotals", () => s.summary.dailyTotals("a", "b")],
      ["subnetHistory", () => s.summary.subnetHistory(1, null, 1)],
      [
        "neuronRows",
        () => s.history.neuronRows(1, 0, { lo: null, hi: null }, 1),
      ],
      [
        "accountRows",
        () => s.history.accountRows("x", 1, { lo: null, hi: null }, 1),
      ],
      ["rows", () => s.daily.rows({ columns: ["uid"], limit: 1 })],
      ["window", () => s.daily.window(7)],
      ["rows", () => s.validators.rows(ss58(A), null, 1)],
      ["prices", () => s.enrichment.prices()],
      ["tempos", () => s.enrichment.tempos()],
      ["identities", () => s.enrichment.identities()],
      ["latestCompletedCapture", () => s.enrichment.latestCompletedCapture()],
      ["pendingDays", () => s.concentration.pendingDays("2026-12-01", 1)],
      ["dailyRows", () => s.concentration.dailyRows("2026-11-29")],
      [
        "put",
        () =>
          s.concentration.put({
            day: "d",
            neuronCount: 1,
            card: "{}",
            capturedAt: null,
            computedAt: 1,
            builderVersion: 1,
          }),
      ],
    ];
    for (const [name, call] of calls) {
      const answer = (await call()) as unknown[];
      assert.equal(answer[0], `fallback ${name}`, name);
    }
    await db.close();
  });
});

describe("after the producer's passes", () => {
  let fixture: Awaited<ReturnType<typeof engine>>;
  let s: ReturnType<typeof stores>;
  const P5 = D3 + 9 * HOUR;

  beforeAll(async () => {
    fixture = await engine();
    const { write, db } = fixture;
    await write({
      family: "subnet-hyperparams",
      ...read(10, D1 + HOUR),
      range: whole,
      rows: [
        { netuid: 1, name: "immunity_period", kind: "u16", value: "50" },
        { netuid: 2, name: "immunity_period", kind: "u16", value: "0" },
      ],
    });
    await write({
      family: "takes",
      ...read(10, D1 + HOUR),
      delegates: [{ hotkey: k(A), take: 11796 }],
      childkeys: [],
    });
    await write(
      metagraph(100, D1 + 10 * HOUR, [root(95), subnetOne(90), subnetTwo(50)]),
    );
    // Day one's later epoch: A alone at the top.
    await write(
      metagraph(200, D1 + 20 * HOUR, [
        root(95),
        subnetOne(190, [{ incentive: 40000, stake: "15000000000" }]),
        subnetTwo(50),
      ]),
    );
    await write({
      family: "takes",
      ...read(250, D2 + HOUR),
      delegates: [{ hotkey: k(A), take: 6554 }],
      childkeys: [],
    });
    // Day two: UID 1 changes hands to E.
    const reregistered = [
      { incentive: 40000, stake: "15000000000" },
      { hotkey: E, coldkey: 502, reg: 280, incentive: 10, stake: "3" },
    ];
    await write(
      metagraph(300, D2 + 12 * HOUR, [
        root(295),
        subnetOne(290, reregistered),
        subnetTwo(250, "6000000000"),
      ]),
    );
    // Day three: stake moves inside subnet 1's epoch (no epoch row), and
    // subnet 2 runs an epoch.
    const moved = [
      { ...reregistered[0], stake: "16000000000" },
      reregistered[1],
    ];
    await write(
      metagraph(400, D3 + 8 * HOUR, [
        root(295),
        subnetOne(290, moved),
        subnetTwo(390, "6000000000"),
      ]),
    );
    // A pass that changed nothing: no row is rewritten, all hold as of it.
    await write(
      metagraph(500, P5, [
        root(295),
        subnetOne(290, moved),
        subnetTwo(390, "6000000000"),
      ]),
    );
    await db.exec(`INSERT INTO app.subnet_snapshots VALUES
      (1, '2026-11-29', 40, 10, 20), (1, '2026-11-30', 41, 30, 0),
      (2, '2026-11-29', 50, 4, 8);
      INSERT INTO app.chain_concentration_daily VALUES ('2026-11-29')`);
    s = stores(fixture.state);
  });
  afterAll(() => fixture.db.close());

  const rowA = {
    uid: 0,
    hotkey: ss58(A),
    coldkey: ss58(500),
    active: 1,
    validator_permit: 1,
    rank: 1,
    trust: 0,
    validator_trust: 1,
    consensus: 1,
    incentive: 40000 / 65535,
    dividends: 1,
    emission_tao: "1.5",
    stake_tao: "16",
    registered_at_block: 1,
    is_immunity_period: 0,
    axon: "10.0.0.1:8091",
    block_number: 500,
    captured_at: P5,
    take: 6554 / 65535,
  };

  test("a subnet's current neurons keep the documents' row contract", async () => {
    const rows = await s.snapshot.subnetRows(1, false);
    assert.deepEqual(Object.keys(rows[0]), NEURON_COLUMNS.split(", "));
    assert.deepEqual(rows, [
      rowA,
      {
        uid: 1,
        hotkey: ss58(E),
        coldkey: ss58(502),
        active: 0,
        validator_permit: 0,
        rank: 2,
        trust: 0,
        validator_trust: 0,
        consensus: 0,
        incentive: 10 / 65535,
        dividends: 0,
        emission_tao: "0.999999999",
        stake_tao: "0.000000003",
        registered_at_block: 280,
        // 220 blocks past its registration, beyond the subnet's 50.
        is_immunity_period: 0,
        // E announces 0.0.0.0, which serves nothing.
        axon: null,
        block_number: 500,
        captured_at: P5,
        take: null,
      },
      {
        uid: 3,
        hotkey: ss58(C),
        coldkey: ss58(503),
        active: 1,
        validator_permit: 0,
        rank: null,
        trust: 0,
        validator_trust: 0,
        consensus: 0,
        incentive: 0,
        dividends: 0,
        emission_tao: "0",
        stake_tao: "100",
        registered_at_block: 0,
        is_immunity_period: 0,
        axon: "1.2.3.4:80",
        block_number: 500,
        captured_at: P5,
        take: null,
      },
    ]);
    assert.deepEqual(await s.snapshot.subnetRows(1, true), [rowA]);
    assert.deepEqual(await s.snapshot.subnetRows(70000, false), []);
    await assert.rejects(s.snapshot.subnetRows(1.5, false), TypeError);
    assert.deepEqual(await s.snapshot.burnOwner(4), ["fallback burnOwner", 4]);
  });

  test("the live reads: newest capture, economics and the directory", async () => {
    assert.equal(await s.live.newestCapture(), P5);
    assert.deepEqual(await s.live.economicsRows(2), [
      {
        uid: 0,
        hotkey: ss58(A),
        stake_tao: "6",
        validator_permit: 1,
        dividends: 0,
        active: 1,
        take: 6554 / 65535,
        block_number: 500,
        captured_at: P5,
      },
      {
        uid: 1,
        hotkey: ss58(D),
        stake_tao: "0.000000007",
        validator_permit: 0,
        dividends: 0,
        active: 1,
        take: null,
        block_number: 500,
        captured_at: P5,
      },
    ]);
    assert.deepEqual(await s.live.economicsRows(-1), []);
    // Every subnet but root, each row naming its subnet.
    assert.deepEqual(
      (await s.live.economicsRows()).map((row) => [row.netuid, row.uid]),
      [
        [1, 0],
        [1, 1],
        [1, 3],
        [2, 0],
        [2, 1],
      ],
    );
    // By hotkey, then the larger stake: A's 16 on subnet 1 before its 6.
    const directory = await s.live.directoryRows();
    assert.deepEqual(
      directory.map((row) => [row.hotkey, row.netuid]),
      [
        [ss58(1), 0],
        [ss58(A), 1],
        [ss58(A), 2],
        [ss58(C), 1],
        [ss58(D), 2],
        [ss58(E), 1],
      ].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
    );
    assert.deepEqual(directory[0] && Object.keys(directory[0]), [
      "netuid",
      "uid",
      "hotkey",
      "coldkey",
      "validator_permit",
      "emission_tao",
      "stake_tao",
      "block_number",
      "captured_at",
    ]);
    const validators = await s.live.directoryRows(true);
    assert.deepEqual(
      validators.find((row) => row.netuid === 2),
      {
        netuid: 2,
        uid: 0,
        hotkey: ss58(A),
        coldkey: ss58(500),
        validator_trust: 0,
        emission_tao: "0.25",
        stake_tao: "6",
        block_number: 500,
        captured_at: P5,
        take: 6554 / 65535,
      },
    );
    assert.equal(validators.length, 3);
  });

  test("the view filters, orders by amount and projects", async () => {
    assert.deepEqual(
      await s.view.rows({
        columns: ["netuid", "uid", "stake_tao"],
        hotkeys: [ss58(A), ss58(D), "not-a-key", ss58(A)],
        order: [{ column: "stake_tao", descending: true }],
      }),
      [
        { netuid: 1, uid: 0, stake_tao: "16" },
        { netuid: 2, uid: 0, stake_tao: "6" },
        { netuid: 2, uid: 1, stake_tao: "0.000000007" },
      ],
    );
    // Rank orders null first; ties keep subnet and UID order.
    assert.deepEqual(
      await s.view.rows({
        columns: ["uid", "rank"],
        netuid: 1,
        order: [{ column: "rank" }],
      }),
      [
        { uid: 3, rank: null },
        { uid: 0, rank: 1 },
        { uid: 1, rank: 2 },
      ],
    );
    // Axons order null first, then by their text's bytes; a full tie keeps
    // the UIDs' order.
    assert.deepEqual(
      await s.view.rows({
        columns: ["uid", "axon"],
        netuid: 1,
        order: [{ column: "axon" }],
      }),
      [
        { uid: 1, axon: null },
        { uid: 3, axon: "1.2.3.4:80" },
        { uid: 0, axon: "10.0.0.1:8091" },
      ],
    );
    assert.deepEqual(
      await s.view.rows({
        columns: ["uid"],
        netuid: 1,
        order: [{ column: "active", descending: true }],
      }),
      [{ uid: 0 }, { uid: 3 }, { uid: 1 }],
    );
    assert.deepEqual(
      await s.view.rows({
        columns: ["uid", "hotkey", "emission_tao"],
        excludeRoot: true,
        validatorsOnly: true,
        order: [{ column: "emission_tao" }, { column: "hotkey" }],
        limit: 1,
      }),
      [{ uid: 0, hotkey: ss58(A), emission_tao: "0.25" }],
    );
    assert.deepEqual(
      await s.view.rows({ columns: ["netuid"], hotkey: ss58(A), uid: 0 }),
      [{ netuid: 1 }, { netuid: 2 }],
    );
    // The default order, and a hotkey with a different network's prefix.
    assert.equal((await s.view.rows({ columns: ["uid"] })).length, 6);
    const kusama = encodeAccountId32(
      Uint8Array.from(Buffer.from(k(A).slice(2), "hex")),
      2,
    )!;
    for (const query of [
      { columns: ["uid"], hotkey: kusama },
      { columns: ["uid"], netuid: 65536 },
      { columns: ["uid"], uid: -1 },
    ])
      assert.deepEqual(await s.view.rows(query), []);
    await assert.rejects(s.view.rows({ columns: ["nope"] }), TypeError);
    await assert.rejects(
      s.view.rows({ columns: ["uid"], netuid: 0.5 }),
      /identity/,
    );
    await assert.rejects(
      s.view.rows({ columns: ["uid"], hotkey: 7 as never }),
      /hotkey/,
    );
  });

  test("performance reads the current metagraph; daily metrics each day's", async () => {
    const performance = await s.metric.performanceRows();
    assert.equal(performance.length, 6);
    assert.deepEqual(performance[1], {
      incentive: 40000 / 65535,
      dividends: 1,
      trust: 0,
      consensus: 1,
      validator_trust: 1,
      active: 1,
      validator_permit: 1,
      netuid: 1,
      captured_at: P5,
    });
    // Newest day first. Subnet 1 ran no epoch on day three, so its days are
    // the first two.
    assert.deepEqual(
      await s.metric.dailyRows(
        1,
        "2026-11-29",
        ["snapshot_date", "uid", "hotkey", "rank", "block_number"],
        4,
      ),
      [
        {
          snapshot_date: "2026-11-30",
          uid: 0,
          hotkey: ss58(A),
          rank: 1,
          block_number: 300,
        },
        {
          snapshot_date: "2026-11-30",
          uid: 1,
          hotkey: ss58(E),
          rank: 2,
          block_number: 300,
        },
        {
          snapshot_date: "2026-11-30",
          uid: 3,
          hotkey: ss58(C),
          rank: null,
          block_number: 300,
        },
        {
          snapshot_date: "2026-11-29",
          uid: 0,
          hotkey: ss58(A),
          rank: 1,
          block_number: 200,
        },
      ],
    );
    assert.deepEqual(await s.metric.dailyRows(1, null, ["uid"], 1), []);
    assert.deepEqual(
      await s.metric.dailyRows(-1, "2026-11-29", ["uid"], 1),
      [],
    );
    for (const [columns, limit] of [
      [["uid"], 0],
      [[], 1],
      [["uid", "uid"], 1],
      [["netuid"], 1],
    ] as const)
      await assert.rejects(
        s.metric.dailyRows(1, "2026-11-29", columns, limit),
        TypeError,
      );
    await assert.rejects(
      s.metric.dailyRows(1, "29 November", ["uid"], 1),
      /day/,
    );
  });

  test("aggregates and completeness come from the current metagraph", async () => {
    assert.deepEqual(await s.aggregate.aggregateRows(), [
      {
        netuid: 0,
        uid_count: 1,
        validator_count: 1,
        total_stake_alpha: 1000,
        max_stake_alpha: 1000,
      },
      {
        netuid: 1,
        uid_count: 3,
        validator_count: 1,
        total_stake_alpha: 116.000000003,
        max_stake_alpha: 100,
      },
      {
        netuid: 2,
        uid_count: 2,
        validator_count: 1,
        total_stake_alpha: 6.000000007,
        max_stake_alpha: 6,
      },
    ]);
    assert.deepEqual(await s.summary.completeRows(), [
      { netuid: 0, block_number: 500 },
      { netuid: 1, block_number: 500 },
      { netuid: 2, block_number: 500 },
    ]);
  });

  test("the daily rollups take each subnet's last epoch of each day", async () => {
    assert.deepEqual(
      await s.summary.dailyValidators("2026-11-29", "2026-12-01"),
      [
        {
          snapshot_date: "2026-11-29",
          netuid: 0,
          hotkey: ss58(1),
          validator_permit: 1,
        },
        {
          snapshot_date: "2026-11-29",
          netuid: 1,
          hotkey: ss58(A),
          validator_permit: 1,
        },
        {
          snapshot_date: "2026-11-29",
          netuid: 2,
          hotkey: ss58(A),
          validator_permit: 1,
        },
        {
          snapshot_date: "2026-12-01",
          netuid: 2,
          hotkey: ss58(A),
          validator_permit: 1,
        },
      ],
    );
    assert.deepEqual(
      await s.summary.dailyTotals("2026-11-29", "2026-11-30"),
      [
        [0, "2026-11-29", 1, 1, 1000, 0],
        [0, "2026-11-30", 1, 1, 1000, 0],
        [1, "2026-11-29", 3, 1, 124, 2.499999999],
        [1, "2026-11-30", 3, 1, 115.000000003, 2.499999999],
        [2, "2026-11-29", 2, 1, 5.000000007, 0.25],
        [2, "2026-11-30", 2, 1, 6.000000007, 0.25],
      ].map(([netuid, day, neurons, validators, stake, emission]) => ({
        netuid,
        snapshot_date: day,
        neuron_count: neurons,
        validator_count: validators,
        total_stake_tao: stake,
        total_emission_tao: emission,
      })),
    );
    assert.deepEqual(
      (await s.summary.subnetHistory(2, "", 5)).map((row) => [
        row.snapshot_date,
        row.total_stake_tao,
      ]),
      [
        ["2026-12-01", 6.000000007],
        ["2026-11-30", 6.000000007],
        ["2026-11-29", 5.000000007],
      ],
    );
    assert.deepEqual(
      (await s.summary.subnetHistory(2, "2026-11-30", 5, "2026-12-01")).map(
        (row) => row.snapshot_date,
      ),
      ["2026-11-30"],
    );
    assert.deepEqual(await s.summary.subnetHistory(2, null, 1), [
      {
        snapshot_date: "2026-12-01",
        neuron_count: 2,
        validator_count: 1,
        total_stake_tao: 6.000000007,
        total_emission_tao: 0.25,
      },
    ]);
    assert.deepEqual(await s.summary.subnetHistory(70000, null, 1), []);
    await assert.rejects(s.summary.subnetHistory(1, null, 0), TypeError);
    await assert.rejects(s.summary.subnetHistory(0.5, null, 1), TypeError);
  });

  test("a UID's history follows the slot across the neurons that held it", async () => {
    const rows = await s.history.neuronRows(1, 1, { lo: null, hi: null }, 5);
    assert.deepEqual(
      rows.map((row) => [
        row.snapshot_date,
        row.hotkey,
        row.rank,
        row.is_immunity_period,
        row.axon,
      ]),
      [
        // E, registered at 280 with an immunity of 50 at block 300.
        ["2026-11-30", ss58(E), 2, true, null],
        // B at day one's last epoch: A's incentive rose, the zero-account
        // UID's 65535 counts for nobody, and B's 40 blocks of immunity ran
        // out by block 200. B's axon was 0.0.0.0, which serves nothing.
        ["2026-11-29", ss58(B), 2, false, null],
      ],
    );
    assert.deepEqual(Object.keys(rows[0]), [
      "snapshot_date",
      "uid",
      "hotkey",
      "coldkey",
      "active",
      "validator_permit",
      "rank",
      "trust",
      "validator_trust",
      "consensus",
      "incentive",
      "dividends",
      "emission_tao",
      "stake_tao",
      "registered_at_block",
      "is_immunity_period",
      "axon",
      "block_number",
      "captured_at",
      "take",
    ]);
    // A ties no one at day one's last epoch and leads it.
    const [a] = await s.history.neuronRows(
      1,
      0,
      { lo: "2026-11-29", hi: "2026-11-30" },
      5,
    );
    // The cold tier's row shape: flags as booleans, amounts as numbers.
    assert.deepEqual(a, {
      ...rowA,
      active: true,
      validator_permit: true,
      is_immunity_period: false,
      emission_tao: 1.5,
      snapshot_date: "2026-11-29",
      stake_tao: 15,
      block_number: 200,
      captured_at: D1 + 20 * HOUR,
      take: 11796 / 65535,
    });
    assert.deepEqual(
      await s.history.neuronRows(1, 2, { lo: null, hi: null }, 5),
      [],
    );
    assert.deepEqual(
      await s.history.neuronRows(1, 70000, { lo: null, hi: null }, 5),
      [],
    );
    await assert.rejects(
      s.history.neuronRows(1, 1, { lo: null, hi: null }, 0),
      /limit/,
    );
    await assert.rejects(
      s.history.neuronRows(1, 1.5, { lo: null, hi: null }, 1),
      /identity/,
    );
    assert.deepEqual(
      await s.history.accountRows("x", 1, { lo: null, hi: null }, 1),
      ["fallback accountRows", "x", 1, { lo: null, hi: null }, 1],
    );
  });

  test("the daily view and its window", async () => {
    assert.deepEqual(
      await s.daily.rows({
        netuid: 2,
        columns: ["snapshot_date", "netuid", "uid", "axon", "updated_at"],
        oldestFirst: true,
        sameDayOrder: "shard",
        limit: 3,
      }),
      [
        {
          snapshot_date: "2026-11-29",
          netuid: 2,
          uid: 0,
          axon: null,
          updated_at: D1 + 10 * HOUR,
        },
        {
          snapshot_date: "2026-11-29",
          netuid: 2,
          uid: 1,
          axon: "2001:db8::1",
          updated_at: D1 + 10 * HOUR,
        },
        {
          snapshot_date: "2026-11-30",
          netuid: 2,
          uid: 0,
          axon: null,
          updated_at: D2 + 12 * HOUR,
        },
      ],
    );
    assert.deepEqual(
      (
        await s.daily.rows({
          columns: ["snapshot_date", "netuid", "uid"],
          days: ["2026-11-30", "2026-11-29"],
          fromDay: "2026-11-30",
          beforeDay: "2026-12-01",
          limit: 100,
        })
      ).map((row) => Object.values(row).join("/")),
      [
        "2026-11-30/0/0",
        "2026-11-30/1/0",
        "2026-11-30/1/1",
        "2026-11-30/1/3",
        "2026-11-30/2/0",
        "2026-11-30/2/1",
      ],
    );
    // Named days alone bound the read by the oldest of them.
    assert.deepEqual(
      await s.daily.rows({
        netuid: 1,
        columns: ["snapshot_date", "block_number"],
        days: ["2026-12-01", "2026-11-29"],
        limit: 1,
      }),
      [{ snapshot_date: "2026-11-29", block_number: 200 }],
    );
    assert.deepEqual(
      await s.daily.rows({ columns: ["uid"], days: [], limit: 1 }),
      [],
    );
    assert.deepEqual(
      await s.daily.rows({ columns: ["uid"], netuid: -1, limit: 1 }),
      [],
    );
    await assert.rejects(
      s.daily.rows({ columns: ["uid"], netuid: 0.5, limit: 1 }),
      TypeError,
    );
    await assert.rejects(
      s.daily.rows({ columns: ["uid"], limit: 0 }),
      TypeError,
    );
    assert.deepEqual(await s.daily.window(1), {
      startDate: "2026-11-30",
      endDate: "2026-12-01",
    });
    assert.deepEqual(await s.daily.window(null, 1), {
      startDate: "2026-11-29",
      endDate: "2026-11-30",
    });
    assert.deepEqual(await s.daily.window(0, 3), {
      startDate: null,
      endDate: null,
    });
    assert.deepEqual(await s.daily.window(7, 70000), {
      startDate: null,
      endDate: null,
    });
    await assert.rejects(s.daily.window(-1), TypeError);
    await assert.rejects(s.daily.window(1.5), TypeError);
  });

  test("a validator's history prices each day's subnet amounts", async () => {
    assert.deepEqual(await s.validators.rows(ss58(A), "2026-11-29", 2, 1), [
      {
        snapshot_date: "2026-11-30",
        subnet_count: 1,
        netuid: 1,
        uid: 0,
        stake_alpha: "15",
        emission_alpha: "1.5",
        validator_trust: 1,
        consensus: 1,
        dividends: 1,
        take: 6554 / 65535,
        validator_permit: 1,
        subnet_total_stake: 41,
        // The pool held no alpha that day: no price.
        total_stake_tao: null,
        total_emission_tao: null,
      },
      {
        snapshot_date: "2026-11-29",
        subnet_count: 1,
        netuid: 1,
        uid: 0,
        stake_alpha: "15",
        emission_alpha: "1.5",
        validator_trust: 1,
        consensus: 1,
        dividends: 1,
        take: 11796 / 65535,
        validator_permit: 1,
        subnet_total_stake: 40,
        total_stake_tao: 7.5,
        total_emission_tao: 0.75,
      },
    ]);
    // A day without the subnet's snapshot has no pool to price by.
    assert.deepEqual(
      (await s.validators.rows(ss58(A), "2026-12-01", 1, 2)).map((row) => [
        row.snapshot_date,
        row.subnet_total_stake,
        row.total_stake_tao,
      ]),
      [["2026-12-01", null, null]],
    );
    assert.deepEqual(await s.validators.rows(ss58(A), null, 2), [
      {
        snapshot_date: "2026-12-01",
        subnet_count: 1,
        total_stake_tao: null,
        total_emission_tao: null,
      },
      {
        snapshot_date: "2026-11-30",
        subnet_count: 2,
        total_stake_tao: null,
        total_emission_tao: null,
      },
    ]);
    // Root's amounts are TAO; days without a permit are skipped.
    assert.deepEqual(await s.validators.rows(ss58(1), "2026-11-29", 1), [
      {
        snapshot_date: "2026-11-30",
        subnet_count: 1,
        total_stake_tao: 1000,
        total_emission_tao: 0,
      },
    ]);
    assert.deepEqual(await s.validators.rows(ss58(D), null, 5), []);
    // Day one across subnets: 7.5 on subnet 1 and 2.5 on subnet 2.
    assert.deepEqual((await s.validators.rows(ss58(A), null, 3)).at(-1), {
      snapshot_date: "2026-11-29",
      subnet_count: 2,
      total_stake_tao: 10,
      total_emission_tao: 0.875,
    });
    assert.deepEqual(await s.validators.rows("nobody", null, 1), []);
    assert.deepEqual(await s.validators.rows(ss58(A), null, 1, -1), []);
    assert.deepEqual(await s.validators.rows(ss58(E), null, 1, 2), []);
    await assert.rejects(s.validators.rows(ss58(A), null, 0), TypeError);
    await assert.rejects(s.validators.rows(ss58(A), null, 1, 0.5), TypeError);
    const budgeted = (maxSourceRows: number, maxDurationMillis = 20_000) =>
      createStateValidatorHistoryStore(
        fixture.state,
        fixture.state,
        s.validators,
        {
          maxSourceRows,
          maxDurationMillis,
        },
      );
    // A page of ten days reads A's five subnet-days, past a budget of four.
    await assert.rejects(budgeted(4).rows(ss58(A), null, 10), /source budget/);
    // A page of one day reads one day of each subnet, inside it.
    assert.equal((await budgeted(4).rows(ss58(A), null, 1)).length, 1);
    // A read past its deadline fails as the documents' did.
    const slow = {
      query: async <T>(text: string, values?: unknown[]) => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return fixture.state.query<T>(text, values);
      },
    };
    await assert.rejects(
      createStateValidatorHistoryStore(slow, slow, s.validators, {
        maxSourceRows: 4,
        maxDurationMillis: 1,
      }).rows(ss58(A), null, 1),
      /work deadline/,
    );
  });

  test("a history page walks at most its own days of each subnet", async () => {
    // The window is never sorted whole (no DISTINCT ON over every epoch row
    // in range): a walk steps one index probe a day and stops at the page.
    const seen: { text: string; values: unknown[] }[] = [];
    const spy = {
      query: async <T>(text: string, values: unknown[] = []) => {
        seen.push({ text, values });
        return fixture.state.query<T>(text, values);
      },
    };
    const page = await slotHistory(spy, 1, 1, {}, 1);
    assert.equal(page.length, 1);
    const [statement] = seen.filter(({ text }) => text.includes("picked"));
    assert.ok(!statement.text.includes("DISTINCT ON"));
    assert.match(statement.text, /WITH RECURSIVE w\(day, k\)/);
    assert.match(statement.text, /w\.k < \?/);
    // Days held: every UTC day subnet 1 has an epoch on; a page of one
    // picks one, a page of all picks them all.
    const [{ days }] = await fixture.state.query<{ days: number }>(
      "SELECT count(DISTINCT (block_time AT TIME ZONE 'UTC')::date)::integer AS days " +
        "FROM metagraph_epochs WHERE netuid = 1",
    );
    assert.ok(days > 1);
    // UID 0 is held on every day the subnet has an epoch.
    assert.equal((await slotHistory(spy, 1, 0, {}, 1)).length, 1);
    assert.equal((await slotHistory(spy, 1, 0, {}, days + 5)).length, days);
  });

  test("enrichment's completed capture and the concentration days", async () => {
    assert.equal(await s.enrichment.latestCompletedCapture(), P5);
    for (const name of ["prices", "tempos", "identities"] as const)
      assert.deepEqual(await s.enrichment[name](), [`fallback ${name}`]);
    assert.deepEqual(await s.concentration.pendingDays("2026-12-01", 5), [
      "2026-11-30",
    ]);
    assert.deepEqual(await s.concentration.pendingDays("2026-12-02", 1), [
      "2026-12-01",
    ]);
    assert.deepEqual(await s.concentration.dailyRows("2026-12-01"), [
      {
        stake_tao: "6",
        emission_tao: "0.25",
        validator_permit: 1,
        captured_at: D3 + 8 * HOUR,
        coldkey: ss58(500),
        netuid: 2,
      },
      {
        stake_tao: "0.000000007",
        emission_tao: "0",
        validator_permit: 0,
        captured_at: D3 + 8 * HOUR,
        coldkey: ss58(600),
        netuid: 2,
      },
    ]);
  });
});

test("subnet rows stay live while a newer walk blocks network certification", async () => {
  const { db, state, write } = await engine();
  const s = stores(state);
  await write(metagraph(100, D1, [root(95), subnetTwo(50)]));
  await write(metagraph(200, D2, [root(95), subnetTwo(50)]));
  // The next pass's first chunk moves root alone.
  await write({
    ...metagraph(300, D3, [root(295)]),
    chunk: { index: 0, count: 2 },
    range: { from: 0, to: 1 },
  });
  assert.deepEqual(await s.summary.completeRows(), []);
  assert.equal(await s.live.newestCapture(), 0);
  assert.equal(await s.enrichment.latestCompletedCapture(), D2);
  assert.deepEqual(await s.summary.observedPass!(), {
    capturedAt: D2,
    rows: null,
  });
  assert.equal((await s.snapshot.subnetRows(0, false))[0].block_number, 300);
  assert.deepEqual(
    (await s.snapshot.subnetRows(2, false)).map((row) => [
      row.block_number,
      row.captured_at,
    ]),
    [
      [200, D2],
      [200, D2],
    ],
  );
  // The second chunk certifies the remaining root row.
  await write({
    ...metagraph(300, D3, []),
    chunk: { index: 1, count: 2 },
    range: { from: 2, to: null },
  });
  assert.deepEqual(await s.summary.completeRows(), [
    { netuid: 0, block_number: 300 },
  ]);
  assert.equal(await s.live.newestCapture(), D3);
  assert.equal(await s.enrichment.latestCompletedCapture(), D3);

  // A deletion can leave the maximum row timestamp unchanged. It must
  // still invalidate certification, even with no changed rows left.
  await write(metagraph(400, D3 + HOUR, [root(295), subnetTwo(350)]));
  await write({
    ...metagraph(500, D3 + 2 * HOUR, []),
    chunk: { index: 1, count: 2 },
    range: { from: 2, to: null },
  });
  assert.deepEqual(await s.summary.completeRows(), []);
  assert.equal(await s.live.newestCapture(), 0);
  assert.equal(await s.enrichment.latestCompletedCapture(), D3 + HOUR);
  await write({
    ...metagraph(500, D3 + 2 * HOUR, []),
    chunk: { index: 0, count: 2 },
    range: { from: 0, to: 1 },
  });
  assert.equal(await s.live.newestCapture(), 0);
  assert.deepEqual(await s.summary.observedPass!(), {
    capturedAt: D3 + 2 * HOUR,
    rows: [],
  });
  assert.deepEqual(await s.aggregate.aggregateRows(), []);
  await db.close();
});

test("amounts render exactly and keys only in this network's format", () => {
  assert.equal(raoText(0n), "0");
  assert.equal(raoText(5_000_000_000n), "5");
  assert.equal(raoText(1_500_000_000n), "1.5");
  assert.equal(raoText(9_223_372_036_854_775_807n), "9223372036.854775807");
  assert.equal(keyHex(ss58(A)), k(A).slice(2));
  assert.equal(keyHex(""), null);
});

describe("the network-wide current read is shared until a joined family writes (#13579)", () => {
  /** The engine's state, counting whole-network current reads: the
   * statement every /chain/* route, /validators/economics and /accounts ran
   * per request. */
  async function counted() {
    const fixture = await engine();
    await fixture.write({
      family: "subnet-hyperparams",
      ...read(10, D1 + HOUR),
      range: whole,
      rows: [{ netuid: 1, name: "immunity_period", kind: "u16", value: "50" }],
    });
    await fixture.write({
      family: "takes",
      ...read(10, D1 + HOUR),
      delegates: [{ hotkey: k(A), take: 11796 }],
      childkeys: [],
    });
    await fixture.write(
      metagraph(100, D1 + 10 * HOUR, [root(95), subnetOne(90), subnetTwo(50)]),
    );
    const reads = {
      network: 0,
      fail: false,
      hold: undefined as Promise<void> | undefined,
    };
    const state = {
      async query<T>(text: string, values: unknown[] = []) {
        if (
          text.includes("generate_series(") &&
          text.includes("FROM metagraph_current c") &&
          !text.includes("GROUP BY")
        ) {
          reads.network += 1;
          const hold = reads.hold;
          reads.hold = undefined;
          if (hold) await hold;
          if (reads.fail || hold) {
            reads.fail = false;
            throw new Error("connection reset");
          }
        }
        return fixture.state.query<T>(text, values);
      },
    };
    return { ...fixture, state, reads, s: stores(state) };
  }

  test("every network-wide read in one pass shares one statement", async () => {
    const { db, reads, s, state } = await counted();
    const concentration = await s.view.rows({
      columns: ["stake_tao", "coldkey", "netuid"],
    });
    const [yieldRows, performance, economics, validators, everyone] =
      await Promise.all([
        s.view.rows({ columns: ["netuid", "stake_tao"], excludeRoot: true }),
        s.metric.performanceRows(),
        s.live.economicsRows(),
        s.live.directoryRows(true),
        s.live.directoryRows(false),
      ]);
    assert.equal(reads.network, 1);
    // Root's one, subnet 1's three (UID 2 holds no neuron), subnet 2's two.
    assert.equal(concentration.length, 6);
    assert.equal(performance.length, 6);
    // The root and permit filters apply after rank, as the statement's did.
    assert.ok(yieldRows.every((row) => row.netuid !== 0));
    assert.ok(economics.every((row) => row.netuid !== 0));
    assert.equal(validators.length, 3);
    assert.equal(everyone.length, 6);
    // An order sorts a copy: the shared read keeps subnet and UID order.
    await s.view.rows({
      columns: ["netuid", "uid"],
      order: [{ column: "stake_tao", descending: true }],
    });
    const again = await currentNeurons(state);
    assert.deepEqual(
      again.map((neuron) => [neuron.netuid, neuron.uid]),
      [
        [0, 0],
        [1, 0],
        [1, 1],
        [1, 3],
        [2, 0],
        [2, 1],
      ],
    );
    assert.equal(reads.network, 1);
    // Shared neurons cannot be changed under a later request.
    assert.throws(() => {
      (again[0] as { uid: number }).uid = 9;
    }, TypeError);
    await db.close();
  });

  test("a landed chunk of any joined family reads again", async () => {
    const { db, reads, s, write } = await counted();
    await s.metric.performanceRows();
    // The next metagraph pass's first chunk moves root alone.
    await write({
      ...metagraph(300, D2, [root(295)]),
      chunk: { index: 0, count: 2 },
      range: { from: 0, to: 1 },
    });
    const moved = await s.view.rows({ columns: ["netuid", "block_number"] });
    assert.equal(reads.network, 2);
    assert.equal(moved.find((row) => row.netuid === 0)?.block_number, 300);
    await s.view.rows({ columns: ["netuid"] });
    assert.equal(reads.network, 2);
    await write({
      family: "takes",
      ...read(310, D2 + HOUR),
      delegates: [{ hotkey: k(A), take: 0 }],
      childkeys: [],
    });
    await s.live.economicsRows();
    assert.equal(reads.network, 3);
    await write({
      family: "subnet-hyperparams",
      ...read(320, D2 + HOUR),
      range: whole,
      rows: [{ netuid: 1, name: "immunity_period", kind: "u16", value: "0" }],
    });
    await s.live.directoryRows();
    assert.equal(reads.network, 4);
    await db.close();
  });

  test("a scoped read is its own statement and never the shared one's", async () => {
    const { db, reads, s } = await counted();
    await s.snapshot.subnetRows(1, false);
    await s.view.rows({ columns: ["uid"], netuid: 1 });
    await s.live.economicsRows(1);
    assert.equal(reads.network, 0);
    await db.close();
  });

  test("a read that fails after a write replaced it leaves the replacement shared", async () => {
    const { db, reads, s, write } = await counted();
    let release!: () => void;
    reads.hold = new Promise((resolve) => (release = resolve));
    const stale = s.metric.performanceRows();
    await vi.waitFor(() => assert.equal(reads.network, 1));
    await write({
      family: "takes",
      ...read(310, D2 + HOUR),
      delegates: [{ hotkey: k(A), take: 0 }],
      childkeys: [],
    });
    assert.equal((await s.metric.performanceRows()).length, 6);
    assert.equal(reads.network, 2);
    release();
    await assert.rejects(stale, /connection reset/);
    await s.metric.performanceRows();
    assert.equal(reads.network, 2);
    await db.close();
  });

  test("a state with no walk yet shares its empty read", async () => {
    const { db, state } = await engine();
    assert.deepEqual(await currentNeurons(state), []);
    await db.close();
  });

  test("a failed read is read again, and the age bound reads again", async () => {
    const { db, reads, s } = await counted();
    reads.fail = true;
    await assert.rejects(s.metric.performanceRows(), /connection reset/);
    assert.equal((await s.metric.performanceRows()).length, 6);
    assert.equal(reads.network, 2);
    const now = Date.now();
    const clock = vi
      .spyOn(Date, "now")
      .mockReturnValue(now + CURRENT_NEURONS_MAX_AGE_MS + 1);
    try {
      await s.metric.performanceRows();
      assert.equal(reads.network, 3);
      await s.metric.performanceRows();
      assert.equal(reads.network, 3);
    } finally {
      clock.mockRestore();
    }
    await db.close();
  });
});

describe("a mechanism's own neurons (#13162)", () => {
  test("weight vectors, registrations and bonds exclude unfinished passes", async () => {
    const { db, write, state } = await engine();
    const vectors = createStateWeightVectorsStore(state);
    const first = { index: 0, count: 2 };
    const last = { index: 1, count: 2 };
    const weights = (block: number) => ({
      family: "weights",
      ...read(block, D1 + block),
      rows: [{ netuid_index: 1, uid: 0, targets: [1], weights: [block] }],
    });
    const bonds = (block: number) => ({
      family: "bonds",
      ...read(block, D1 + block),
      subnets: [
        {
          netuid_index: 1,
          epoch_block: block,
          uids: [0],
          targets: [1],
          bonds: [block],
        },
      ],
    });
    await write(metagraph(100, D1, [subnetOne(90)]));
    await write(weights(100));
    await write(bonds(100));
    const previous = await vectors.vectors(1);
    assert.deepEqual(previous, {
      observed_ms: D1 + 100,
      rows: [{ uid: 0, hotkey: ss58(A), targets: [1], weights: [100] }],
    });
    assert.deepEqual(await vectors.vectors(2), {
      observed_ms: D1 + 100,
      rows: [],
    });

    await write({
      ...metagraph(200, D2, [subnetOne(190, [{ hotkey: E }])]),
      range: { from: null, to: 1 },
      chunk: first,
    });
    assert.deepEqual(await vectors.vectors(1), previous);
    await write({ ...weights(200), chunk: first });
    await write({ ...bonds(200), chunk: first });
    assert.equal(await vectors.vectors(1), null);
    const pending = await mechanismVectors(state, 1, 0);
    assert.equal(pending.weights, null);
    assert.deepEqual(pending.bonds?.get(0)?.values, [100]);

    await write({
      ...metagraph(200, D2, []),
      range: { from: 2, to: null },
      chunk: last,
    });
    await write({ ...weights(200), chunk: last });
    await write({ ...bonds(200), chunk: last });
    assert.deepEqual(await vectors.vectors(1), {
      observed_ms: D1 + 200,
      rows: [{ uid: 0, hotkey: ss58(E), targets: [1], weights: [200] }],
    });
    const completed = await mechanismVectors(state, 1, 0);
    assert.deepEqual(completed.weights?.get(0)?.values, [200]);
    assert.deepEqual(completed.bonds?.get(0)?.values, [200]);
    await db.close();
  });

  test("incentive and rank are the mechanism's, the rest the subnet's", async () => {
    const { db, write, state } = await engine();
    const s = stores(state);
    assert.equal(await s.snapshot.mechanismRows!(1, 1, false), null);
    await write(
      metagraph(10, D1 + HOUR, [
        {
          ...subnetOne(5),
          // UID 3's element is past the chain's array: a ValueQuery 0.
          mechanisms: [
            { mechid: 1, incentive: [0, 65535, 0], last_update: [5, 6, 7] },
          ],
        },
      ]),
    );
    const pick = (rows: Record<string, unknown>[] | null) =>
      rows?.map(({ uid, rank, incentive, dividends, weights, bonds }) => ({
        uid,
        rank,
        incentive,
        dividends,
        weights,
        bonds,
      }));
    // No weights or bonds pass yet: each vector is unknown, not empty.
    assert.deepEqual(pick(await s.snapshot.mechanismRows!(1, 1, false)), [
      {
        uid: 0,
        rank: null,
        incentive: 0,
        dividends: 1,
        weights: null,
        bonds: null,
      },
      {
        uid: 1,
        rank: 1,
        incentive: 1,
        dividends: 0,
        weights: null,
        bonds: null,
      },
      {
        uid: 3,
        rank: null,
        incentive: 0,
        dividends: 0,
        weights: null,
        bonds: null,
      },
    ]);
    // Mechanism 0 is the subnet's own metagraph.
    const zero = await s.snapshot.mechanismRows!(1, 0, false);
    assert.equal(zero?.[0].incentive, 30000 / 65535);
    // A mechanism the subnet does not run has no neurons.
    assert.deepEqual(await s.snapshot.mechanismRows!(1, 2, false), []);

    await write({
      family: "weights",
      ...read(11, D1 + 2 * HOUR),
      rows: [
        { netuid_index: 1 + 4096, uid: 1, targets: [0], weights: [65535] },
        { netuid_index: 1, uid: 1, targets: [3], weights: [7] },
      ],
    });
    const rows = await s.snapshot.mechanismRows!(1, 1, false);
    const vectors = rows?.map(({ uid, weight_targets, weights, bonds }) => ({
      uid,
      weight_targets,
      weights,
      bonds,
    }));
    // Each UID reads its mechanism's index only; one with no row is empty.
    assert.deepEqual(vectors, [
      { uid: 0, weight_targets: [], weights: [], bonds: null },
      { uid: 1, weight_targets: [0], weights: [65535], bonds: null },
      { uid: 3, weight_targets: [], weights: [], bonds: null },
    ]);

    await write({
      family: "bonds",
      ...read(12, D1 + 3 * HOUR),
      subnets: [
        {
          netuid_index: 1 + 4096,
          epoch_block: 5,
          uids: [1, 1, 3],
          targets: [0, 3, 1],
          bonds: [10, 20, 30],
        },
      ],
    });
    // One UID reads its own row and vectors alone, its rank the subnet's.
    const one = await s.snapshot.mechanismRows!(1, 1, false, 1);
    assert.deepEqual(
      one?.map(({ uid, rank, weights, bond_targets, bonds }) => ({
        uid,
        rank,
        weights,
        bond_targets,
        bonds,
      })),
      [
        {
          uid: 1,
          rank: 1,
          weights: [65535],
          bond_targets: [0, 3],
          bonds: [10, 20],
        },
      ],
    );
    const three = await s.snapshot.mechanismRows!(1, 1, false, 3);
    assert.deepEqual(
      three?.map(({ uid, weights, bond_targets, bonds }) => ({
        uid,
        weights,
        bond_targets,
        bonds,
      })),
      [{ uid: 3, weights: [], bond_targets: [1], bonds: [30] }],
    );
    // The whole mechanism reads every UID's triplets in UID order.
    const all = await s.snapshot.mechanismRows!(1, 1, false);
    assert.deepEqual(
      all?.map(({ uid, bonds }) => [uid, bonds]),
      [
        [0, []],
        [1, [10, 20]],
        [3, [30]],
      ],
    );
    // A netuid the state cannot hold has no neurons.
    assert.deepEqual(await s.snapshot.mechanismRows!(70000, 1, false), []);
    // A UID the bonds pass holds nothing for reads an empty vector.
    const zeroRow = (await s.snapshot.mechanismRows!(1, 1, false, 0))?.[0];
    assert.deepEqual([zeroRow?.bond_targets, zeroRow?.bonds], [[], []]);
    // No storage index past the runtime's sixteen mechanisms.
    await assert.rejects(
      mechanismVectors(state as never, 1, 16),
      /Invalid native mechanism identity/,
    );
    await db.close();
  });
});
