// A subnet's registration cost, its registrations and the deregistration
// ranking's daily inputs from the state schema (src/db/subnet-history-state.ts)
// on a real engine (PGlite) holding the chain core and the state migrations,
// filled through the state-sync writer the producer posts to; and the loaders
// behind /subnets/{netuid}/burn-history, /subnets/{netuid}/lifecycle,
// /chain/subnet-lifecycle and /subnets/{netuid}/deregistration-history asking
// the subnet state seam before the app tables.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { beforeEach, describe, test } from "vitest";
import { StateSyncSchema } from "../schemas-src/state-sync.ts";
import { createPgStateSyncStore } from "../src/db/state-sync.ts";
import { createPgSubnetStateStore } from "../src/db/subnet-state.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";
import {
  BURN_HISTORY_MAX_POINTS,
  buildSubnetBurnHistory,
  loadSubnetBurnHistory,
} from "../src/subnet-burn-history.ts";
import { readLatestSubnetBurns } from "../src/subnet-burn-read.ts";
import {
  deregistrationDailyBinds,
  deregistrationDailyInsertSql,
} from "../src/subnet-deregistration-daily.ts";
import { loadDeregistrationHistory } from "../src/subnet-deregistration-history.ts";
import {
  loadChainSubnetLifecycle,
  loadSubnetLifecycle,
} from "../src/subnet-lifecycle-read.ts";
import type { SubnetStateStore } from "../src/subnet-state-store.ts";
import { withRegistrations } from "./helpers/registration-events.ts";
import { subnetStateStub } from "./helpers/subnet-state-stub.ts";

const T0 = Date.UTC(2026, 11, 1, 0, 0, 0);
/** Twelve seconds a block from T0: block 7200 opens the next UTC day. */
const at = (block: number) => T0 + block * 12_000;
const hash = (block: number) => `0x${block.toString(16).padStart(64, "0")}`;
const key = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
const whole = { from: null, to: null };

let db: PGlite;
let store: SubnetStateStore;
const run =
  (runner: PGlite | { query: PGlite["query"] }) =>
  async <T>(text: string, values: unknown[] = []) =>
    (await runner.query(toPositionalPlaceholders(text), values)).rows as T[];

/** A header in the chain core, so a block has a time. */
const header = (block: number) =>
  db.query(
    "INSERT INTO chain.blocks (network_id, block_number, block_hash, spec_version, " +
      "produced_at, extrinsic_count, event_count, fee_rao, tip_rao, observed_at) " +
      "VALUES ('finney', $1, decode($2, 'hex'), 497, to_timestamp($3::double precision / 1000), " +
      "0, 0, 0, 0, now()) ON CONFLICT DO NOTHING",
    [block, hash(block).slice(2), at(block)],
  );

/** The registrations of these tests' reused netuids, as the chain announces
 * them. */
const ANNOUNCED: [number, number][] = [
  [1, 170],
  [2, 280],
  [1, 7280],
  [1, 14400],
];

async function write(body: Record<string, unknown>) {
  const block = body.block_number as number;
  await header(block);
  await createPgStateSyncStore(
    {
      read: { query: run(db) },
      transaction: (callback) =>
        db.transaction((tx) =>
          callback({ query: run(tx as unknown as PGlite) }),
        ),
    },
    withRegistrations({ query: run(db) }, ANNOUNCED),
  ).write(
    StateSyncSchema.parse({
      block_hash: hash(block),
      block_time: at(block),
      chunk: { index: 0, count: 1 },
      ...(body.family === "chain-params" ? {} : { range: whole }),
      ...body,
    }),
  );
}

/** One subnet's metagraph with one UID: its burn (rao) and moving price. */
const subnet = (
  netuid: number,
  epoch: number,
  burn: string,
  price = "0.5",
) => ({
  netuid,
  epoch_block: epoch,
  burn,
  moving_price: price,
  hotkeys: [key(100 + netuid)],
  coldkeys: [key(200 + netuid)],
  registered_at_block: [1],
  active: [true],
  validator_permit: [true],
  consensus: [0],
  incentive: [0],
  dividends: [0],
  validator_trust: [0],
  emission: ["0"],
  alpha_stake: ["0"],
  tao_stake: ["0"],
  total_stake: ["0"],
  last_update: [1],
  axons: [],
});
const metagraph = (block: number, subnets: unknown[]) =>
  write({ family: "metagraph", block_number: block, subnets });

const registration = (netuid: number, registered: number) => ({
  netuid,
  registered_at_block: registered,
  owner_hotkey: key(10 + netuid),
  owner_coldkey: key(20 + netuid),
  token_name: "alpha",
  token_symbol: "α",
});
const subnets = (block: number, rows: unknown[]) =>
  write({ family: "subnets", block_number: block, rows });

const migration = (name: string) =>
  readFileSync(
    new URL(`../migrations/postgres/${name}`, import.meta.url),
    "utf8",
  );

beforeEach(async () => {
  db = new PGlite();
  for (const name of [
    "0012_economic_history.sql",
    "0057_chain_core.sql",
    "0060_subnet_emission_state.sql",
    "0061_subnet_commitments.sql",
    "0070_state_subnets_and_stake.sql",
    "0073_state_chain_census.sql",
    "0089_state_param_scopes.sql",
    "0117_mechanism_neurons.sql",
    "0122_metagraph_day_passes.sql",
    "0128_state_subnet_history.sql",
    "0145_state_history.sql",
    "0148_state_registration_rewrites.sql",
  ])
    await db.exec(migration(name));
  const poolDays = migration("0080_market_pool_days.sql").match(
    /CREATE TABLE market\.pool_days \([\s\S]*?CREATE INDEX pool_days_day[^;]*;/,
  )![0];
  await db.exec(`CREATE SCHEMA market; ${poolDays}
    SET search_path TO state, chain;`);
  store = createPgSubnetStateStore({ query: run(db) }, { query: run(db) });
});

describe("before the producer has observed a family", () => {
  test("each read declines, so the caller keeps the app table's answer", async () => {
    assert.equal(await store.burnHistory(1, 0, 10), null);
    assert.equal(await store.latestBurns(), null);
    assert.equal(await store.lifecycle(null, { limit: 5, offset: 0 }), null);
    assert.equal(await store.deregistrationDays("2026-12-01"), null);
    // The metagraph alone cannot supply synchronized prices and parameters.
    await metagraph(100, [subnet(1, 90, "1")]);
    await subnets(100, [registration(1, 50)]);
    assert.equal(await store.deregistrationDays("2026-12-01"), null);
    assert.notEqual(await store.burnHistory(1, 0, 10), null);
  });
});

function burnPoint(
  block: number,
  epoch: number,
  cost: number,
  registered: number | null = null,
) {
  return {
    block_number: block,
    epoch_block: epoch,
    registered_at_block: registered,
    observed_at: at(block),
    burn_tao: cost,
  };
}

describe("the registration cost", () => {
  test("the timed cursor keeps adjacent milliseconds and the last measured zero", async () => {
    await db.exec("SET search_path TO app");
    await db.query(
      "INSERT INTO subnet_burn_history(netuid,observed_at,burn_tao) " +
        "VALUES (7,$1,0),(7,$2,1),(7,$3,2),(74,$2,9)",
      [T0, T0 + 1, T0 + 2],
    );
    const read = async (before?: string) => {
      const page = await loadSubnetBurnHistory({ query: run(db) }, 7, {
        windowDays: null,
        series: "timed",
        now: () => T0 + 200 * 86_400_000,
        limit: 2,
        before,
      });
      assert.equal(page?.series, "timed");
      return buildSubnetBurnHistory(page?.rows, 7, {
        window: "all",
        series: page?.series,
        limit: 2,
      });
    };
    const first = await read();
    assert.equal(first.point_count, 2);
    assert.equal(first.current_burn_tao, 2);
    assert.equal(first.next_before, new Date(T0 + 1).toISOString());
    const last = await read(String(first.next_before));
    assert.deepEqual(last.points, [
      {
        observed_at: new Date(T0).toISOString(),
        burn_tao: 0,
        block_number: null,
        epoch_block: null,
        registered_at_block: null,
      },
    ]);
    assert.equal(last.next_before, null);
  });

  test("pages across a reused netuid without borrowing the newer registration", async () => {
    await subnets(90, [registration(1, 50)]);
    await metagraph(100, [subnet(1, 90, "0")]);
    await subnets(180, [registration(1, 170)]);
    await metagraph(200, [subnet(1, 190, "3000000000")]);
    assert.deepEqual(await store.burnHistory(1, 0, 1), [
      burnPoint(200, 190, 3, 170),
    ]);
    assert.deepEqual(await store.burnHistory(1, 0, 1, at(200)), [
      burnPoint(100, 90, 0, 50),
    ]);
    assert.deepEqual(await store.burnHistory(1, 0, 1, at(100)), []);
  });

  test("is one point per epoch and the newest pass, newest first", async () => {
    await metagraph(100, [subnet(1, 90, "2000000000"), subnet(2, 90, "0")]);
    await metagraph(200, [subnet(1, 190, "3000000000"), subnet(2, 190, "0")]);
    // Between epochs the burn moves: the newest pass holds it.
    await metagraph(250, [subnet(1, 190, "3500000000"), subnet(2, 190, "0")]);

    assert.deepEqual(await store.burnHistory(1, 0, 10), [
      burnPoint(250, 190, 3.5),
      burnPoint(200, 190, 3),
      burnPoint(100, 90, 2),
    ]);
    assert.deepEqual(await store.burnHistory(1, 0, 1), [
      burnPoint(250, 190, 3.5),
    ]);
    assert.deepEqual(await store.burnHistory(1, at(150), 10), [
      burnPoint(250, 190, 3.5),
      burnPoint(200, 190, 3),
    ]);
    // A true zero is a price, and the newest pass that matches the newest
    // epoch is one point, not two.
    assert.deepEqual(await store.burnHistory(2, 0, 10), [
      burnPoint(200, 190, 0),
      burnPoint(100, 90, 0),
    ]);
    assert.deepEqual(await store.burnHistory(9, 0, 10), []);
    assert.deepEqual(await store.latestBurns(), [
      { netuid: 1, burn_tao: 3.5 },
      { netuid: 2, burn_tao: 0 },
    ]);
  });
});

describe("a subnet whose epoch does not run (0122)", () => {
  test("keeps a point for each UTC day from its day pass", async () => {
    // Root's epoch block never moves: one epoch row at 100, then a day
    // pass once a day has passed since it, and the newest pass.
    await metagraph(100, [subnet(0, 90, "1000000000")]);
    await metagraph(7400, [subnet(0, 90, "2000000000")]);
    // Later the same UTC day: the day already holds its pass.
    await metagraph(7500, [subnet(0, 90, "2500000000")]);
    assert.deepEqual(await store.burnHistory(0, 0, 10), [
      burnPoint(7500, 90, 2.5),
      burnPoint(7400, 90, 2),
      burnPoint(100, 90, 1),
    ]);
  });
});

describe("registrations", () => {
  /** Netuid 1 registered at 50 and is gone at 400; netuid 2, registered at
   * 60 (a block the chain core holds no header for), is pruned by the
   * registration at 280 that reuses its netuid. */
  const seed = async () => {
    await header(50);
    await header(280);
    await subnets(100, [registration(1, 50), registration(2, 60)]);
    await subnets(300, [
      { ...registration(1, 50), token_symbol: "β" },
      registration(2, 280),
    ]);
    await subnets(400, [registration(2, 280)]);
  };

  test("are each registration and its end, newest first", async () => {
    await seed();
    const event = (
      netuid: number,
      name: string,
      block: number,
      time = at(block),
      predates = false,
    ) => ({
      netuid,
      event: name,
      block_number: block,
      observed_at: time,
      predates_capture: predates,
    });
    assert.deepEqual(await store.lifecycle(null, { limit: 10, offset: 0 }), [
      event(1, "deregistered", 400),
      // At one block the registration follows the deregistration it pruned.
      event(2, "registered", 280),
      event(2, "deregistered", 280),
      // No header for its block: dated by the first pass that held it.
      event(2, "registered", 60, at(100), true),
      event(1, "registered", 50),
    ]);
    assert.deepEqual(await store.lifecycle(1, { limit: 10, offset: 0 }), [
      event(1, "deregistered", 400),
      event(1, "registered", 50),
    ]);
    assert.deepEqual(await store.lifecycle(1, { limit: 1, offset: 1 }), [
      event(1, "registered", 50),
    ]);
    assert.deepEqual(
      await store.lifecycle(null, { limit: 10, offset: 0, sinceMs: at(200) }),
      [
        event(1, "deregistered", 400),
        event(2, "registered", 280),
        event(2, "deregistered", 280),
      ],
    );
    assert.deepEqual(await store.lifecycle(7, { limit: 10, offset: 0 }), []);
  });

  test("at one block are in netuid order, and an undated one takes the pass's time", async () => {
    await header(40);
    await subnets(100, [registration(3, 40), registration(4, 40)]);
    // The first pass's header is gone too: the observation dates it.
    await subnets(150, [
      registration(3, 40),
      registration(4, 40),
      registration(5, 30),
    ]);
    await db.query("DELETE FROM chain.blocks WHERE block_number = 150");
    assert.deepEqual(
      (await store.lifecycle(null, { limit: 10, offset: 0, sinceMs: 0 }))!.map(
        (event) => [event.netuid, event.observed_at, event.predates_capture],
      ),
      [
        [5, at(150), true],
        [3, at(40), false],
        [4, at(40), false],
      ],
    );
  });

  test("are what the lifecycle loaders publish", async () => {
    await seed();
    const env = { SUBNET_STATE_STORE: store };
    const entries = await loadSubnetLifecycle(env, 1, {
      limit: 10,
      offset: 0,
    });
    assert.deepEqual(entries, [
      {
        netuid: 1,
        event: "deregistered",
        block_number: 400,
        observed_at: new Date(at(400)).toISOString(),
        predates_capture: false,
      },
      {
        netuid: 1,
        event: "registered",
        block_number: 50,
        observed_at: new Date(at(50)).toISOString(),
        predates_capture: false,
      },
    ]);
    const chain = await loadChainSubnetLifecycle(env, {
      limit: 2,
      offset: 0,
      sinceMs: null,
    });
    assert.deepEqual(
      chain!.map((entry) => [entry.netuid, entry.event]),
      [
        [1, "deregistered"],
        [2, "registered"],
      ],
    );
  });
});

describe("the deregistration inputs", () => {
  const params = (block: number, immunity: string) =>
    write({
      family: "chain-params",
      block_number: block,
      rows: [{ name: "network_immunity_period", kind: "u64", value: immunity }],
    });
  const mechanisms = (block: number, epoch: number) =>
    write({
      family: "subnet-values",
      block_number: block,
      subnets: [
        { netuid: 1, epoch_block: epoch, values: { subnet_mechanism: "1" } },
        { netuid: 2, epoch_block: epoch, values: { subnet_mechanism: "0" } },
      ],
    });

  async function market(block: number, prices: (number | null)[]) {
    for (const [netuid, price] of prices.entries()) {
      await db.query(
        "INSERT INTO market.pool_days (netuid, block_number, day, sampled, observed_at, alpha_price) " +
          "VALUES ($1, $2, (to_timestamp($3::double precision / 1000) AT TIME ZONE 'UTC')::date, " +
          "true, to_timestamp($3::double precision / 1000), $4) " +
          "ON CONFLICT (netuid, day) DO UPDATE SET block_number = EXCLUDED.block_number, " +
          "observed_at = EXCLUDED.observed_at, alpha_price = EXCLUDED.alpha_price",
        [netuid, block, at(block), price],
      );
    }
  }

  async function captured(day: string, netuid: number, block: number) {
    await db.query(
      "INSERT INTO app.subnet_deregistration_daily (netuid, snapshot_date, " +
        "moving_price, registered_at_block, subnet_mechanism, network_immunity_period, " +
        "pinned_block, captured_at) VALUES ($1, $2, 0.125, $3, 1, 1500, $4, $5)",
      [netuid, day, netuid === 1 ? 50 : 60, block, at(block)],
    );
  }

  const day = (
    date: string,
    netuid: number,
    price: number,
    registered: number,
    mechanism: number,
    pinned: number,
    immunity = 1000,
  ) => ({
    snapshot_date: date,
    netuid,
    moving_price: price,
    registered_at_block: registered,
    subnet_mechanism: mechanism,
    network_immunity_period: immunity,
    pinned_block: pinned,
    captured_at: at(pinned),
  });

  test("a missing day needs adjacent headers across midnight and unique registrations", async () => {
    const gap = () =>
      store.missingDeregistrationClose!("2026-12-01", "2026-12-04");
    // A partial capture is still evidence. Do not repair over it.
    await captured("2026-12-03", 1, 15000);
    await header(14399);
    await header(14401);
    await assert.rejects(gap, /block boundary/);
    await header(14400);
    await assert.rejects(gap, /registration history/);
    await subnets(100, [registration(1, 50), registration(2, 60)]);
    await subnets(14400, [registration(1, 14400)]);
    assert.deepEqual(await gap(), {
      day: "2026-12-02",
      block: 14399,
      hash: hash(14399),
      producedAt: at(14399),
      registrations: new Map([
        [1, 50],
        [2, 60],
      ]),
    });
    await db.exec(
      "UPDATE state.subnets SET valid_from = 14399 " +
        "WHERE netuid = 1 AND valid_from = 14400",
    );
    await assert.rejects(gap, /registration history/);
  });

  test("a racing observation rejects the whole close and preserves the earlier capture", async () => {
    const gap = () =>
      store.missingDeregistrationClose!("2026-12-01", "2026-12-02");
    await subnets(100, [registration(1, 50), registration(2, 60)]);
    await header(7199);
    await header(7200);
    const target = await gap();
    assert.equal(target?.day, "2026-12-01");
    await captured("2026-12-01", 2, 300);
    await db.exec("SET search_path TO app, state, chain");
    const rows = [
      day("2026-12-01", 1, 0, 50, 1, 7199),
      day("2026-12-01", 2, 1, 60, 0, 7199),
    ];
    await assert.rejects(
      db.query(
        deregistrationDailyInsertSql(rows.length),
        deregistrationDailyBinds(rows),
      ),
      /duplicate key/,
    );
    assert.equal(await gap(), null);
    assert.deepEqual(
      await run(db)(
        "SELECT netuid::int, pinned_block::int, moving_price FROM app.subnet_deregistration_daily",
      ),
      [{ netuid: 2, pinned_block: 300, moving_price: 0.125 }],
    );
  });

  test("one market pin covers every registration, even without an epoch that day", async () => {
    await subnets(100, [registration(1, 50), registration(2, 60)]);
    await metagraph(110, [subnet(1, 90, "1"), subnet(2, 90, "1")]);
    await metagraph(200, [subnet(1, 190, "1", "0.75"), subnet(2, 90, "1")]);
    await market(210, [0, 0.5, 1]);
    await mechanisms(250, 240);
    await params(250, "1000");
    // All parameter evidence is later than the sample.
    assert.deepEqual(await store.deregistrationDays("2026-12-01"), []);
    await market(300, [0, 0.25, 1.5]);
    await market(400, [0, 0, 1.75]);
    await subnets(7210, [registration(1, 50)]);
    await market(7300, [0, 2]);
    await params(7400, "2000");

    const first = [
      day("2026-12-01", 1, 0, 50, 1, 400),
      day("2026-12-01", 2, 1.75, 60, 0, 400),
    ];
    const second = [day("2026-12-02", 1, 2, 50, 1, 7300)];
    assert.deepEqual(await store.deregistrationDays("2026-12-01"), [
      ...first,
      ...second,
    ]);
    assert.deepEqual(
      await store.deregistrationDays("2026-12-01", "2026-12-02"),
      first,
    );
    assert.deepEqual(await store.deregistrationDays("2026-12-02"), second);
    assert.equal(
      await store.priorDeregistrationDay!("2026-12-02"),
      "2026-12-01",
    );
    assert.equal(await store.priorDeregistrationDay!("2026-12-01"), null);

    const rows = await loadDeregistrationHistory(
      null,
      { window: "7d", nowMs: at(7400) },
      { SUBNET_STATE_STORE: store },
    );
    assert.equal(rows!.length, 3);
  });

  test("a complete daily capture survives an incomplete market and the census start", async () => {
    await subnets(100, [registration(1, 50), registration(2, 60)]);
    await mechanisms(250, 240);
    await params(250, "1000");
    await market(300, [0, null, 0.5]);
    await captured("2026-12-01", 1, 150);
    assert.deepEqual(await store.deregistrationDays("2026-12-01"), []);
    await captured("2026-12-01", 2, 150);
    assert.equal(
      await store.priorDeregistrationDay!("2026-12-02"),
      "2026-12-01",
    );
    await captured("2026-12-02", 1, 7300);
    await captured("2026-12-02", 2, 7301);
    // Day two has the same number of rows but two different pins.
    assert.deepEqual(await store.deregistrationDays("2026-12-01"), [
      day("2026-12-01", 1, 0.125, 50, 1, 150, 1500),
      day("2026-12-01", 2, 0.125, 60, 1, 150, 1500),
    ]);
  });

  test("missing peers and a prior registration's mechanism cannot establish rank", async () => {
    await subnets(100, [registration(1, 50), registration(2, 60)]);
    await mechanisms(150, 140);
    await params(150, "1000");
    await market(200, [0, 0.25]);
    await db.query(
      "INSERT INTO market.pool_days (netuid, block_number, day, sampled, observed_at, alpha_price) " +
        "VALUES (2, 200, '2026-12-01', false, now(), 0.125)",
    );
    await subnets(7300, [registration(1, 7280), registration(2, 60)]);
    await market(7400, [0, 0.25, 0.5]);
    assert.deepEqual(await store.deregistrationDays("2026-12-01"), []);
  });
});

describe("the loaders", () => {
  const refusing = {
    query: async () => {
      throw new Error("the app table was read");
    },
  };

  test("answer from the state once it holds the family", async () => {
    const env = {
      SUBNET_STATE_STORE: subnetStateStub({
        burnHistory: async (netuid, sinceMs, limit) => [
          { observed_at: sinceMs, burn_tao: netuid + limit },
        ],
        latestBurns: async () => [{ netuid: 3, burn_tao: 0.5 }],
        deregistrationDays: async (since) => [{ snapshot_date: since }],
      }),
    };
    assert.deepEqual(
      await loadSubnetBurnHistory(
        refusing,
        4,
        { windowDays: 1, now: () => 86_400_000 },
        env,
      ),
      {
        series: "metagraph",
        rows: [{ observed_at: 0, burn_tao: 4 + BURN_HISTORY_MAX_POINTS + 1 }],
      },
    );
    assert.deepEqual(await readLatestSubnetBurns(refusing, env), [
      { netuid: 3, burn_tao: 0.5 },
    ]);
    assert.deepEqual(await readLatestSubnetBurns(undefined, env), [
      { netuid: 3, burn_tao: 0.5 },
    ]);
    assert.deepEqual(await readLatestSubnetBurns(undefined, {}), []);
    assert.deepEqual(
      await loadDeregistrationHistory(
        refusing,
        { window: "7d", nowMs: Date.UTC(2026, 11, 8) },
        env,
      ),
      [{ snapshot_date: "2026-12-01" }],
    );
  });

  test("read the app table until then", async () => {
    const env = { SUBNET_STATE_STORE: subnetStateStub() };
    const asked: string[] = [];
    const table = {
      query: async <T>(text: string) => {
        asked.push(text);
        return [{ from: "app" }] as T[];
      },
    };
    assert.deepEqual(
      await loadSubnetBurnHistory(table, 1, { windowDays: 1 }, env),
      { series: "timed", rows: [{ from: "app" }] },
    );
    assert.deepEqual(await readLatestSubnetBurns(table, env), [
      { from: "app" },
    ]);
    assert.deepEqual(await readLatestSubnetBurns(null, env), []);
    assert.deepEqual(
      await loadDeregistrationHistory(table, { window: "7d" }, env),
      [{ from: "app" }],
    );
    assert.equal(asked.length, 3);
    // An unbound state store is the same as one that declines.
    assert.deepEqual(
      await loadSubnetBurnHistory(table, 1, { windowDays: 1 }, {}),
      { series: "timed", rows: [{ from: "app" }] },
    );
  });

  test("explicit histories never substitute another series", async () => {
    const env = {
      SUBNET_STATE_STORE: subnetStateStub({
        burnHistory: async () => {
          throw new Error("the metagraph should not be read");
        },
      }),
    };
    const db = { query: async <T>() => [{ burn_tao: 0 }] as T[] };
    assert.deepEqual(
      await loadSubnetBurnHistory(
        db,
        7,
        { windowDays: null, series: "timed" },
        env,
      ),
      { series: "timed", rows: [{ burn_tao: 0 }] },
    );
    assert.equal(
      await loadSubnetBurnHistory(db, 7, {
        windowDays: null,
        series: "metagraph",
      }),
      null,
    );
  });

  test("decline when the state read fails, rather than read the table", async () => {
    const failing = async () => {
      throw new Error("state unavailable");
    };
    const env = {
      SUBNET_STATE_STORE: subnetStateStub({
        burnHistory: failing,
        lifecycle: failing,
        deregistrationDays: failing,
      }),
    };
    assert.equal(
      await loadSubnetBurnHistory(refusing, 1, { windowDays: 1 }, env),
      null,
    );
    assert.equal(
      await loadDeregistrationHistory(refusing, { window: "7d" }, env),
      null,
    );
    assert.equal(
      await loadSubnetLifecycle(env, 1, { limit: 1, offset: 0 }),
      null,
    );
    assert.equal(
      await loadChainSubnetLifecycle(env, { limit: 1, offset: 0 }),
      null,
    );
  });

  test("an injected store answers for the lifecycle, as before", async () => {
    const env = {
      SUBNET_STATE_STORE: subnetStateStub({
        lifecycle: async () => {
          throw new Error("the state was read");
        },
      }),
    };
    const injected = {
      query: async <T>() =>
        [
          {
            netuid: 5,
            event: "registered",
            block_number: 9,
            observed_at: at(9),
            predates_capture: false,
          },
        ] as T[],
      first: async () => null,
    };
    const rows = await loadSubnetLifecycle(
      env,
      5,
      { limit: 1, offset: 0 },
      injected as never,
    );
    assert.equal(rows![0]!.block_number, 9);
  });
});
