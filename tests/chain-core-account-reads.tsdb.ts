// The chain core's account reads that ran into the 30 s statement timeout
// (2026-12-03), on TimescaleDB itself: their plans over a compressed account
// index, in the engine the fleet runs.
//
// A synthetic account index shaped like finney's (10 account events a block:
// 5 fee withdrawals, 3 stakes onto 300 validators, a transfer, and a
// registration every 20th block on one of 16 subnets) and 8 WeightsSet events
// a block, over 8 chunks of 5,040 blocks (a tenth of the fleet's chunk), all
// but the newest compressed as chain.compress_covered_chunks would, with
// migration 0068's keys kept by its trigger. Then:
//
// - a subnet's registrations in its last 1,500 blocks: the feed's read
//   against the statement it sent before, on the rendered view from the head
//   to the floor: the same rows, from a fraction of the pages;
// - a validator's nominators (two kinds) through its spans and through the
//   walk: the view's rows, and no plan with a lookup a row (a SubPlan);
// - the transfer leaderboard read for its kind: the whole table's rows, and
//   no chunk of chain.events in its plan, which a WeightsSet read still has.
//
// The run prints one `chain-core-account-reads:` line with what it measured,
// and each new read's plan.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { Client } from "pg";
import { ACCOUNT_EVENTS_COLUMNS } from "../generated/lakehouse/types.ts";
import { loadChainCoreAccountFeed } from "../src/chain-core-account-feed.ts";
import { chainCoreLakeStatement } from "../src/chain-core-projection.ts";
import type { AccountFeedSelector } from "../src/history-account-feed.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";
import { tsdbFixtureUrl } from "./helpers/pg18-fixture.ts";

const url = tsdbFixtureUrl().toString();
const client = new Client({
  connectionString: url,
  connectionTimeoutMillis: 5000,
});
const migration = (name: string) =>
  readFileSync(
    new URL(`../migrations/postgres/${name}`, import.meta.url),
    "utf8",
  );

const BASE = 9_000_000;
/** A tenth of the fleet's 50,400-block chunk, so 8 chunks load in CI. */
const CHUNK = 5040;
const CHUNKS = 8;
const BLOCKS = CHUNK * CHUNKS;
const PER_BLOCK = 10;
const WEIGHT_SETS = 8;
const STEP_S = 12;
const T0 = 1_795_000_000;
/** Kinds, as inserted below. */
const KIND = {
  Withdraw: 1,
  StakeAdded: 2,
  StakeRemoved: 3,
  NeuronRegistered: 4,
  Transfer: 5,
  WeightsSet: 6,
} as const;
/** Ids: signers 1-1,500, validators 2,001-2,300, neurons 3,001-6,000,
 * recipients 7,001-17,000. */
const VALIDATOR = 2001;
const ACCOUNTS = 17_000;
const blockMs = (offset: number) => (T0 + offset * STEP_S) * 1000;

const ss58 = (id: number) =>
  "5" + String(id).padStart(47, "A").replace(/0/g, "z");
const measured: Record<string, unknown> = {};

/** One insert of `count` blocks from `first`, as the writer sends them: a
 * block's rows together, in order, so an uncompressed chunk's heap is laid
 * out by block as the follower's one-block inserts lay it out. */
function accountBatch(first: number, count: number): string {
  const h = (salt: string) =>
    `abs(('x' || substr(md5(b::text || ':' || i || '${salt}'), 1, 8))::bit(32)::int)`;
  const registers = `(i = 9 AND b % 20 = 0)`;
  return `
    INSERT INTO chain.account_events (network_id, block_number, event_index, extrinsic_index, kind,
      coldkey, hotkey, netuid, uid, amount_rao, alpha_rao)
    SELECT 'finney', b, i, i,
      CASE WHEN ${registers} THEN ${KIND.NeuronRegistered} WHEN i < 5 OR i = 9 THEN ${KIND.Withdraw}
        WHEN i < 7 THEN ${KIND.StakeAdded} WHEN i = 7 THEN ${KIND.StakeRemoved} ELSE ${KIND.Transfer} END,
      CASE WHEN i = 8 THEN 7001 + ${h("r")} % 10000 ELSE 1 + ${h("c")} % 1500 END,
      CASE WHEN ${registers} THEN 3001 + ${h("n")} % 3000
        WHEN i BETWEEN 5 AND 7 THEN ${VALIDATOR} + ${h("v")} % 300
        WHEN i = 8 THEN 1 + ${h("s")} % 1500 END,
      CASE WHEN ${registers} THEN (b / 20) % 16 WHEN i BETWEEN 5 AND 7 THEN ${h("u")} % 16 END,
      CASE WHEN ${registers} THEN ${h("i")} % 256 END,
      1000000 + i, CASE WHEN i BETWEEN 5 AND 7 THEN 2000000 END
    FROM generate_series(${first}, ${first + count - 1}) b, generate_series(0, ${PER_BLOCK - 1}) i
    ORDER BY b, i
    ON CONFLICT DO NOTHING`;
}

function weightsBatch(first: number, count: number): string {
  return `
    INSERT INTO chain.events (network_id, block_number, event_index, kind, phase, extrinsic_index, args)
    SELECT 'finney', b, i, ${KIND.WeightsSet}, 1, i, jsonb_build_array(1 + (b + i) % 64, (b * 7 + i) % 64)
    FROM generate_series(${first}, ${first + count - 1}) b, generate_series(0, ${WEIGHT_SETS - 1}) i
    ORDER BY b, i
    ON CONFLICT DO NOTHING`;
}

type Plan = { pages: number; ms: number; json: string };

async function explain(sql: string, params: unknown[] = []): Promise<Plan> {
  const { rows } = await client.query<{ "QUERY PLAN": unknown }>(
    `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${toPositionalPlaceholders(sql)}`,
    params,
  );
  const [plan] = rows[0]!["QUERY PLAN"] as {
    Plan: Record<string, number>;
    "Execution Time": number;
  }[];
  return {
    pages:
      (plan!.Plan["Shared Hit Blocks"] ?? 0) +
      (plan!.Plan["Shared Read Blocks"] ?? 0),
    ms: plan!["Execution Time"],
    json: JSON.stringify(plan),
  };
}

async function printPlan(name: string, sql: string, params: unknown[] = []) {
  const { rows } = await client.query<{ "QUERY PLAN": string }>(
    `EXPLAIN (ANALYZE, BUFFERS, COSTS OFF, TIMING OFF) ${toPositionalPlaceholders(sql)}`,
    params,
  );
  for (const row of rows)
    console.log(`chain-core-account-reads-plan ${name}: ${row["QUERY PLAN"]}`);
}

/** A plan that runs a subquery once for each row of its outer node. */
const lookupARow = (plan: Plan) =>
  /"Parent Relationship":\s*"SubPlan"/.test(plan.json);

/** The feed's reads over this database, each statement explained as it runs. */
function explainedEnv() {
  const sent: { text: string; values: unknown[]; plan: Plan }[] = [];
  const env = {
    NATIVE_PROJECTIONS: "enabled",
    NATIVE_CHAIN_READ_STORE: {
      tables: ["account_event_rows"],
      store: {
        query: async (text: string, values: unknown[] = []) => {
          sent.push({ text, values, plan: await explain(text, values) });
          return (await client.query(toPositionalPlaceholders(text), values))
            .rows;
        },
      },
    },
  };
  const spent = () => ({
    pages: sent.reduce((sum, one) => sum + one.plan.pages, 0),
    ms: sent.reduce((sum, one) => sum + one.plan.ms, 0),
    statements: sent.length,
  });
  return { env, sent, spent };
}

type Position = [number, number];

async function feed(
  env: unknown,
  selectors: AccountFeedSelector[],
): Promise<Position[]> {
  const rows = await loadChainCoreAccountFeed(
    env,
    selectors,
    "mainnet",
    true,
    async (streams) => {
      const out: Position[] = [];
      for (const stream of streams)
        for await (const entry of stream)
          out.push([entry.row.block_number!, entry.row.event_index!]);
      return out;
    },
  );
  assert.ok(rows, JSON.stringify(selectors));
  return rows;
}

const positions = (rows: { block_number: unknown; event_index: unknown }[]) =>
  rows.map((row): Position => [
    Number(row.block_number),
    Number(row.event_index),
  ]);

/** The statements that read rows of the account index. */
const rowReads = <T extends { text: string }>(sent: T[]) =>
  sent.filter(({ text }) => text.includes("FROM chain.account_events e"));

describe("the chain core's account reads on TimescaleDB", () => {
  before(async () => {
    await client.connect();
    await client.query("CREATE EXTENSION IF NOT EXISTS timescaledb");
    // The suite's files share one database: each starts and ends with no
    // chain schema of its own.
    await client.query("DROP SCHEMA IF EXISTS chain CASCADE");
    for (const name of [
      "0057_chain_core.sql",
      "0058_chain_core_reads.sql",
      "0059_chain_core_block_time.sql",
      "0063_chain_core_columnstore.sql",
      "0064_chain_core_extrinsic_keys.sql",
      "0067_chain_core_block_headers.sql",
      // Before any row, so its trigger keeps the keys and no fill is pending.
      "0068_chain_core_account_keys.sql",
    ])
      await client.query(migration(name));
    for (const table of ["account_events", "events"])
      await client.query(
        `SELECT set_chunk_time_interval('chain.${table}', ${CHUNK})`,
      );
    await client.query(`
      INSERT INTO chain.accounts (public_key, ss58, first_network_id, first_block)
      SELECT decode(lpad(to_hex(g), 64, '0'), 'hex'), '5' || translate(lpad(g::text, 47, 'A'), '0', 'z'), 'finney', ${BASE}
      FROM generate_series(1, ${ACCOUNTS}) g;
      INSERT INTO chain.event_kinds (kind, pallet, name) OVERRIDING SYSTEM VALUE VALUES
        (${KIND.Withdraw}, 'Balances', 'Withdraw'), (${KIND.StakeAdded}, 'SubtensorModule', 'StakeAdded'),
        (${KIND.StakeRemoved}, 'SubtensorModule', 'StakeRemoved'),
        (${KIND.NeuronRegistered}, 'SubtensorModule', 'NeuronRegistered'),
        (${KIND.Transfer}, 'Balances', 'Transfer'), (${KIND.WeightsSet}, 'SubtensorModule', 'WeightsSet');
      INSERT INTO chain.blocks (network_id, block_number, block_hash, spec_version,
        produced_at, extrinsic_count, event_count, fee_rao, tip_rao, observed_at)
      SELECT 'finney', b, decode(lpad(to_hex(b), 64, '0'), 'hex'), 497,
        to_timestamp(${T0} + (b - ${BASE}) * ${STEP_S}), 1, ${PER_BLOCK + WEIGHT_SETS}, 0, 0, now()
      FROM generate_series(${BASE}, ${BASE + BLOCKS - 1}) b;
      INSERT INTO chain.coverage (network_id, family, complete_from, complete_through)
      SELECT 'finney', f, ${BASE}, ${BASE + BLOCKS - 1}
      FROM unnest(ARRAY['blocks', 'extrinsics', 'events', 'account_events']) f;`);
    for (let at = 0; at < BLOCKS; at += 504) {
      await client.query(accountBatch(BASE + at, 504));
      await client.query(weightsBatch(BASE + at, 504));
    }
    for (const table of ["account_events", "events"])
      await client.query(`
        SELECT compress_chunk(c, true) FROM (
          SELECT c FROM show_chunks('chain.${table}') c ORDER BY 1 LIMIT ${CHUNKS - 1}) s`);
    await client.query("ANALYZE");
    const { rows } = await client.query<{ keyed: boolean }>(
      "SELECT NOT EXISTS (SELECT FROM chain.account_event_fill WHERE pending_through >= first_block) AS keyed",
    );
    assert.equal(rows[0]!.keyed, true);
  });

  after(async () => {
    console.log(`chain-core-account-reads: ${JSON.stringify(measured)}`);
    await client.query("DROP SCHEMA IF EXISTS chain CASCADE");
    await client.end();
  });

  it("reads a subnet's registrations over its window's blocks, not from the head to the floor", async () => {
    const start = blockMs(BLOCKS - 1500);
    const selector: AccountFeedSelector = {
      side: "all",
      account: "*",
      kind: "NeuronRegistered",
      netuid: 3,
      observedStart: start,
    };
    const fresh = explainedEnv();
    const rows = await feed(fresh.env, [selector]);
    // The statement this read sent before (2026-12-03's log): the rendered
    // view, its kind a name and its window a block time no index bounds.
    const columns = ACCOUNT_EVENTS_COLUMNS.join(", ");
    const before =
      `SELECT ${columns} FROM ((SELECT ${columns} FROM chain.account_event_rows ` +
      "WHERE network_id = ? AND block_number >= ? AND block_number <= ? " +
      "AND block_number >= ? AND block_number <= ? AND observed_at >= ? AND observed_at <= ? " +
      "AND event_kind = ? AND netuid = ? " +
      "ORDER BY block_number DESC, event_index DESC LIMIT ?)) selected " +
      "ORDER BY observed_at DESC, block_number DESC, event_index DESC LIMIT ?";
    const params = [
      "finney",
      BASE,
      BASE + BLOCKS - 1,
      0,
      0xffffffff,
      start,
      Number.MAX_SAFE_INTEGER,
      "NeuronRegistered",
      3,
      50_000,
      50_000,
    ];
    const old = await explain(before, params);
    assert.deepEqual(
      rows,
      positions(
        (await client.query(toPositionalPlaceholders(before), params)).rows,
      ),
    );
    assert.ok(rows.length >= 4, `${rows.length} registrations`);
    const reads = rowReads(fresh.sent);
    assert.equal(reads.length, 1);
    assert.equal(lookupARow(reads[0]!.plan), false);
    const spent = fresh.spent();
    measured.registrations = {
      rows: rows.length,
      fresh: spent,
      before: { pages: old.pages, ms: old.ms },
    };
    await printPlan("registrations", reads[0]!.text, reads[0]!.values);
    assert.ok(
      spent.pages * 2 < old.pages,
      `fresh ${spent.pages} pages, before ${old.pages}`,
    );
  });

  it("reads a validator's nominators, both kinds at once, with no lookup a row, through its spans and through the walk", async () => {
    const start = blockMs(BLOCKS - 6000);
    const selectors = (["StakeAdded", "StakeRemoved"] as const).map(
      (kind): AccountFeedSelector => ({
        side: "hotkey",
        account: ss58(VALIDATOR),
        kind,
        observedStart: start,
      }),
    );
    const expected = positions(
      (
        await client.query(
          "SELECT block_number, event_index FROM chain.account_event_rows " +
            "WHERE network_id = 'finney' AND hotkey = $1 AND event_kind IN ('StakeAdded', 'StakeRemoved') " +
            "AND observed_at >= $2 ORDER BY block_number DESC, event_index DESC",
          [ss58(VALIDATOR), start],
        )
      ).rows,
    );
    assert.ok(expected.length > 20, `${expected.length} stakes`);
    const spans = explainedEnv();
    assert.deepEqual(await feed(spans.env, selectors), expected);
    assert.ok(
      spans.sent.some(({ text }) => text.includes("account_event_spans")),
    );
    // The walk: the keys' fill pending, as while 0068 folds older rows.
    await client.query(
      `INSERT INTO chain.account_event_fill VALUES ('finney', ${BASE}, ${BASE}, ${BASE})`,
    );
    const walk = explainedEnv();
    try {
      assert.deepEqual(await feed(walk.env, selectors), expected);
    } finally {
      await client.query("DELETE FROM chain.account_event_fill");
    }
    for (const [way, sent] of [
      ["spans", spans.sent],
      ["walk", walk.sent],
    ] as const) {
      const reads = rowReads(sent);
      assert.ok(reads.length > 0, way);
      for (const read of reads)
        assert.equal(lookupARow(read.plan), false, `${way}: ${read.text}`);
    }
    assert.equal(rowReads(walk.sent).length, 1, "one walk for both kinds");
    measured.nominators = {
      rows: expected.length,
      spans: spans.spent(),
      walk: walk.spent(),
    };
    const [walked] = rowReads(walk.sent);
    await printPlan("nominators-walk", walked!.text, walked!.values);
  });

  it("reads the transfer leaderboard from the account index alone, as the whole table answers it", async () => {
    const floors = {
      mainnet: { account_events: { ms: blockMs(0), block: BASE } },
    } as unknown as Parameters<typeof chainCoreLakeStatement>[1];
    const first = { mainnet: BASE + BLOCKS - 8000 };
    const cutoff = blockMs(BLOCKS - 8000);
    const transfers =
      "SELECT hotkey AS from_address, coldkey AS to_address, COUNT(*) AS transfer_count, " +
      "MAX(block_number) AS last_block FROM chain.account_events " +
      `WHERE event_kind = 'Transfer' AND observed_at >= ${cutoff} ` +
      "AND hotkey IS NOT NULL AND coldkey IS NOT NULL AND hotkey <> coldkey " +
      "GROUP BY hotkey, coldkey ORDER BY transfer_count DESC, from_address, to_address LIMIT 100";
    const weights =
      "SELECT COUNT(*) AS n FROM chain.account_events " +
      `WHERE event_kind = 'WeightsSet' AND observed_at >= ${cutoff}`;
    const eventChunks = (
      await client.query<{ name: string }>(
        "SELECT c.chunk_name AS name FROM timescaledb_information.chunks c " +
          "WHERE c.hypertable_schema = 'chain' AND c.hypertable_name = 'events'",
      )
    ).rows.map((row) => row.name);
    assert.ok(eventChunks.length >= CHUNKS);
    const readsEvents = (plan: Plan) =>
      eventChunks.some((name) => plan.json.includes(`"${name}"`)) ||
      /"Relation Name":\s*"events"/.test(plan.json);

    const whole = chainCoreLakeStatement(transfers, floors, first)!;
    const narrowed = chainCoreLakeStatement(transfers, floors, first, {
      names: ["Transfer"],
      ids: [KIND.Transfer],
    })!;
    assert.ok(whole && narrowed);
    assert.deepEqual(
      (await client.query(narrowed)).rows,
      (await client.query(whole)).rows,
    );
    assert.equal((await client.query(narrowed)).rows.length, 100);
    const [wholePlan, narrowedPlan] = [
      await explain(whole),
      await explain(narrowed),
    ];
    assert.equal(readsEvents(narrowedPlan), false);
    // The same probe sees chain.events where a read still needs it.
    const weightsPlan = await explain(
      chainCoreLakeStatement(weights, floors, first, {
        names: ["WeightsSet"],
        ids: [KIND.WeightsSet],
      })!,
    );
    assert.equal(readsEvents(weightsPlan), true);
    measured.transfers = {
      whole: {
        pages: wholePlan.pages,
        ms: wholePlan.ms,
        reads_events: readsEvents(wholePlan),
      },
      narrowed: { pages: narrowedPlan.pages, ms: narrowedPlan.ms },
    };
    await printPlan("transfers", narrowed);
  });
});
