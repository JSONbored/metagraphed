// Migration 0150's job on TimescaleDB itself, where the rows it adds land in
// chunks 0063 has already compressed:
//
// - the refill's inserts, and its delete and insert of a second mechanism's
//   row, take in compressed chunks, and the statement triggers fold them;
// - the job commits each slice, sets its own range, and stops when done;
// - its next run returns every chunk it passed to the columnstore whole, and
//   the rows still read the same;
// - 0155: a slice opens more compressed rows than TimescaleDB lets a statement;
// - 0156: two slices at once refill two ranges, and the totals they share add up;
// - 0157: a slice reads its extrinsics once, however many stake events it holds.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { Client } from "pg";
import { createPgChainCore, type ChainCoreRows } from "../src/chain-core-pg.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";
import { encodeAccountId32 } from "../src/ss58.ts";
import { tsdbFixtureUrl } from "./helpers/pg18-fixture.ts";

const client = new Client({
  connectionString: tsdbFixtureUrl().toString(),
  connectionTimeoutMillis: 5000,
});
const migration = (name: string) =>
  readFileSync(
    new URL(`../migrations/postgres/${name}`, import.meta.url),
    "utf8",
  );

/** Chunks of 20 blocks: eighty blocks fill four. */
const CHUNK = 20;
const BASE = 4_920_000;
const BLOCKS = 80;
const T0 = Date.parse("2025-02-13T00:00:00Z");
const hash = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
const key = (n: number) =>
  Uint8Array.from({ length: 32 }, (_, i) => (n * 31 + i * 7) & 255);
const raw = (n: number) => [Array.from(key(n))];
const ss58 = (n: number) => encodeAccountId32(key(n))!;

/** Each block as the older decoder posted it: an early stake it passed by,
 * and a second mechanism's weights it kept with no subnet. */
function blocks(): ChainCoreRows {
  const out: ChainCoreRows = {
    blockRows: [],
    extrinsicRows: [],
    chainEventRows: [],
    accountEventRows: [],
  };
  for (let i = 0; i < BLOCKS; i += 1) {
    const n = BASE + i;
    const at = T0 + i * 12_000;
    out.blockRows.push({
      block_number: n,
      block_hash: hash(n),
      spec_version: 219,
      observed_at: at,
    });
    out.extrinsicRows.push({
      block_number: n,
      extrinsic_index: 0,
      extrinsic_hash: hash(n * 10),
      signer: ss58(1),
      call_module: "SubtensorModule",
      call_function: "add_stake",
      success: true,
      fee_tao: "0",
      tip_tao: "0",
      call_args: JSON.stringify([
        { name: "hotkey", type: "AccountId32", value: raw(2) },
      ]),
      observed_at: at,
    });
    const event = (index: number, method: string, args: unknown) => ({
      block_number: n,
      event_index: index,
      pallet: "SubtensorModule",
      method,
      args: JSON.stringify(args),
      phase: "ApplyExtrinsic",
      extrinsic_index: 0,
      observed_at: at,
    });
    out.chainEventRows.push(
      event(0, "StakeAdded", [raw(2), 1_000 + i]),
      event(1, "TimelockedWeightsRevealed", [[4096 + 74], raw(3)]),
    );
    out.accountEventRows.push({
      block_number: n,
      event_index: 1,
      extrinsic_index: 0,
      event_kind: "TimelockedWeightsRevealed",
      hotkey: ss58(3),
      coldkey: null,
      netuid: null,
      uid: null,
      amount_tao: null,
      alpha_amount: null,
      observed_at: at,
    });
  }
  return out;
}

const read = async <T>(sql: string) =>
  (await client.query(sql)).rows as unknown as T[];

const chunks = () =>
  read<{ compressed: boolean; partial: boolean }>(`
    SELECT is_compressed AS compressed, 'PARTIAL' = ANY(_timescaledb_functions.chunk_status_text(
      format('%I.%I', chunk_schema, chunk_name)::regclass)) AS partial
    FROM timescaledb_information.chunks
    WHERE hypertable_schema = 'chain' AND hypertable_name = 'account_events'
    ORDER BY range_start_integer`);

const summary = () =>
  read(`
    SELECT k.name AS kind, c.ss58 AS coldkey, h.ss58 AS hotkey, e.netuid, count(*)::int AS rows,
      min(e.block_number)::int AS first, max(e.block_number)::int AS last, sum(e.amount_rao)::text AS rao
    FROM chain.account_events e JOIN chain.event_kinds k ON k.kind = e.kind
    LEFT JOIN chain.accounts c ON c.account = e.coldkey LEFT JOIN chain.accounts h ON h.account = e.hotkey
    GROUP BY 1, 2, 3, 4 ORDER BY 1`);

const EXPECTED = [
  {
    kind: "StakeAdded",
    coldkey: ss58(1),
    hotkey: ss58(2),
    netuid: null,
    rows: BLOCKS,
    first: BASE,
    last: BASE + BLOCKS - 1,
    rao: String(1_000 * BLOCKS + (BLOCKS * (BLOCKS - 1)) / 2),
  },
  {
    kind: "TimelockedWeightsRevealed",
    coldkey: null,
    hotkey: ss58(3),
    netuid: 74,
    rows: BLOCKS,
    first: BASE,
    last: BASE + BLOCKS - 1,
    rao: null,
  },
];

describe("the account event refill's job on TimescaleDB", () => {
  before(async () => {
    await client.connect();
    await client.query("CREATE EXTENSION IF NOT EXISTS timescaledb");
    await client.query("DROP SCHEMA IF EXISTS state CASCADE");
    await client.query("DROP SCHEMA IF EXISTS chain CASCADE");
    for (const name of [
      "0057_chain_core.sql",
      "0058_chain_core_reads.sql",
      "0059_chain_core_block_time.sql",
      "0060_subnet_emission_state.sql",
      "0061_subnet_commitments.sql",
      "0063_chain_core_columnstore.sql",
      "0064_chain_core_extrinsic_keys.sql",
      "0067_chain_core_block_headers.sql",
      "0068_chain_core_account_keys.sql",
      "0092_chain_core_weight_spans.sql",
      "0093_chain_core_account_rollups.sql",
      "0095_state_relations.sql",
      "0099_chain_core_compress_locks.sql",
      "0100_chain_core_owner_changes.sql",
      "0105_chain_core_transfer_pairs.sql",
      "0109_chain_core_subnet_event_spans.sql",
      "0110_chain_core_stake_nominator_spans.sql",
      "0118_chain_core_evm_transactions.sql",
      "0150_chain_account_event_refill.sql",
    ])
      await client.query(migration(name));
    for (const table of [
      "chain.events",
      "chain.extrinsics",
      "chain.account_events",
    ])
      await client.query(
        `SELECT set_chunk_time_interval('${table}', ${CHUNK})`,
      );
    const core = createPgChainCore(
      {
        transaction: async (callback) => {
          await client.query("BEGIN");
          try {
            const outcome = await callback({
              query: async <T>(text: string, values: unknown[] = []) =>
                (await client.query(toPositionalPlaceholders(text), values))
                  .rows as T[],
            });
            await client.query("COMMIT");
            return outcome;
          } catch (error) {
            await client.query("ROLLBACK");
            throw error;
          }
        },
      },
      () => undefined,
    );
    await core.write("finney", blocks());
    for (const table of [
      "chain.events",
      "chain.extrinsics",
      "chain.account_events",
    ])
      await client.query(
        `SELECT count(compress_chunk(c, true)) FROM show_chunks('${table}') c`,
      );
    await client.query(
      "UPDATE chain.account_event_refill SET first_block = $1",
      [BASE],
    );
  });

  after(async () => {
    await client.query("DROP SCHEMA IF EXISTS state CASCADE");
    await client.query("DROP SCHEMA IF EXISTS chain CASCADE");
    await client.end();
  });

  it("the check of known stakes locks only the chunks of their own blocks", async () => {
    await client.query("BEGIN");
    try {
      assert.deepEqual(
        await read("SELECT * FROM chain.early_stake_examples()"),
        [],
      );
      // None of the known stakes is in this range: no chunk of it is opened.
      assert.deepEqual(
        await read(`
          SELECT DISTINCT c.chunk_name FROM pg_locks l
          JOIN timescaledb_information.chunks c
            ON l.relation = format('%I.%I', c.chunk_schema, c.chunk_name)::regclass
          WHERE l.pid = pg_backend_pid() AND c.hypertable_schema = 'chain'
            AND c.hypertable_name IN ('events', 'extrinsics')`),
        [],
      );
    } finally {
      await client.query("ROLLBACK");
    }
  });

  it("a slice opens more compressed rows than a statement may by default", async () => {
    // The default is 100,000 rows; this fixture's slice opens 80. The session
    // keeps the lower limit, so every later run here is held to it too.
    await client.query(
      "SET timescaledb.max_tuples_decompressed_per_dml_transaction = 10",
    );
    await assert.rejects(
      client.query("CALL chain.run_account_event_refill(0, '{}')"),
      /tuple decompression limit exceeded by operation/,
    );
    await client.query(
      migration("0155_chain_account_event_refill_decompression.sql"),
    );
    // The limit still stands for a statement outside the function: an update,
    // since a delete of whole batches opens none.
    await assert.rejects(
      client.query(
        "UPDATE chain.account_events SET uid = 1 WHERE network_id = 'finney' AND event_index = 1",
      ),
      /tuple decompression limit exceeded by operation/,
    );
  });

  it("two slices at once take two ranges and share a day's totals", async () => {
    const ranges = () =>
      read(`SELECT first_block::int, last_block::int, pending_through::int
        FROM chain.account_event_refill ORDER BY first_block`);
    assert.deepEqual(
      await chunks(),
      Array.from({ length: BLOCKS / CHUNK }, () => ({
        compressed: true,
        partial: false,
      })),
    );
    await client.query(migration("0156_chain_account_event_refill_ranges.sql"));
    assert.deepEqual(await ranges(), [
      { first_block: BASE, last_block: null, pending_through: null },
    ]);
    // The first slice sets the range; what is left is then cut at 40 blocks.
    await client.query("SELECT chain.fill_account_event_refill(5)");
    assert.deepEqual(
      await read("SELECT chain.split_account_event_refill(40) AS added"),
      [{ added: 1 }],
    );
    const top = BASE + BLOCKS - 1;
    assert.deepEqual(await ranges(), [
      {
        first_block: BASE,
        last_block: BASE + 39,
        pending_through: BASE + 39,
      },
      { first_block: BASE + 40, last_block: top, pending_through: top - 5 },
    ]);
    const second = new Client({
      connectionString: tsdbFixtureUrl().toString(),
      connectionTimeoutMillis: 5000,
    });
    await second.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT chain.fill_account_event_refill(5)");
      // Every block here is of one day, so the second slice waits for the
      // first one's totals, and must then take its rows from what is left.
      const other = second.query("SELECT chain.fill_account_event_refill(5)");
      await new Promise((resolve) => setTimeout(resolve, 500));
      await client.query("COMMIT");
      await other;
    } finally {
      await second.end();
    }
    assert.deepEqual(await ranges(), [
      {
        first_block: BASE,
        last_block: BASE + 39,
        pending_through: BASE + 34,
      },
      { first_block: BASE + 40, last_block: top, pending_through: top - 10 },
    ]);
    assert.deepEqual(
      await read(`SELECT r.netuid, sum(r.events)::int AS events
        FROM chain.account_event_rollups r JOIN chain.event_kinds k ON k.kind = r.kind
        WHERE k.name = 'TimelockedWeightsRevealed' GROUP BY 1 ORDER BY 1`),
      [
        { netuid: -1, events: BLOCKS - 15 },
        { netuid: 74, events: 15 },
      ],
    );
  });

  it("a slice reads its extrinsics once, however many stakes it holds", async () => {
    await client.query(
      migration("0157_chain_account_event_refill_signers.sql"),
    );
    interface PlanNode {
      Alias?: string;
      "Actual Loops": number;
      Plans?: PlanNode[];
    }
    const plans: PlanNode[] = [];
    const collect = ({ message }: { message?: string }) => {
      const json = message?.indexOf("{") ?? -1;
      if (!message?.includes("plan:") || json < 0) return;
      const plan = JSON.parse(message.slice(json)) as {
        "Query Text": string;
        Plan: PlanNode;
      };
      if (plan["Query Text"].includes("signed AS MATERIALIZED"))
        plans.push(plan.Plan);
    };
    await client.query("LOAD 'auto_explain'");
    client.on("notice", collect);
    await client.query("BEGIN");
    try {
      await client.query(`
        SET LOCAL auto_explain.log_min_duration = 0;
        SET LOCAL auto_explain.log_analyze = on;
        SET LOCAL auto_explain.log_nested_statements = on;
        SET LOCAL auto_explain.log_format = json;
        SET LOCAL max_parallel_workers_per_gather = 0;
        SET LOCAL client_min_messages = log`);
      await client.query("SELECT chain.fill_account_event_refill(5)");
      await client.query("COMMIT");
    } finally {
      client.off("notice", collect);
    }
    assert.equal(plans.length, 1);
    const loops: number[] = [];
    const walk = (node: PlanNode) => {
      if (/^x(_\d+)?$/.test(node.Alias ?? "")) loops.push(node["Actual Loops"]);
      node.Plans?.forEach(walk);
    };
    walk(plans[0]!);
    assert.deepEqual([...new Set(loops)], [1]);
  });

  it("adds and attributes rows in compressed chunks, folded into the rollups", async () => {
    await client.query("CALL chain.run_account_event_refill(0, '{}')");
    assert.deepEqual(await summary(), EXPECTED);
    assert.ok(
      (await chunks()).every((chunk) => chunk.partial),
      "the refill's rows sit outside the columnstore until its next run",
    );
    assert.deepEqual(
      await read(`SELECT max(last_block)::int AS last_block, min(pending_through)::int AS pending_through,
          sum(added)::int AS added, sum(attributed)::int AS attributed, sum(unread)::int AS unread
        FROM chain.account_event_refill`),
      [
        {
          last_block: BASE + BLOCKS - 1,
          pending_through: BASE - 1,
          added: BLOCKS,
          attributed: BLOCKS,
          unread: 0,
        },
      ],
    );
    assert.deepEqual(
      await read(`SELECT k.name AS kind, r.side, r.netuid, sum(r.events)::int AS events
        FROM chain.account_event_rollups r JOIN chain.event_kinds k ON k.kind = r.kind
        GROUP BY 1, 2, 3 ORDER BY 1, 2, 3`),
      [
        { kind: "StakeAdded", side: 1, netuid: -1, events: BLOCKS },
        { kind: "StakeAdded", side: 2, netuid: -1, events: BLOCKS },
        {
          kind: "TimelockedWeightsRevealed",
          side: 2,
          netuid: 74,
          events: BLOCKS,
        },
      ],
    );
  });

  it("a chunk being written is left for a later run, never the end of this one", async () => {
    const writer = new Client({
      connectionString: tsdbFixtureUrl().toString(),
      connectionTimeoutMillis: 5000,
    });
    await writer.connect();
    try {
      await writer.query("BEGIN");
      await writer.query(
        `INSERT INTO chain.account_events (network_id, block_number, event_index, kind, hotkey)
         SELECT network_id, block_number, 9, kind, hotkey FROM chain.account_events
         WHERE block_number = $1 AND event_index = 1`,
        [BASE],
      );
      await client.query(
        `CALL chain.run_account_event_refill(0, '{"budget": "60 seconds"}')`,
      );
      assert.equal((await chunks())[0]!.partial, true);
    } finally {
      await writer.query("ROLLBACK");
      await writer.end();
    }
    assert.deepEqual(await summary(), EXPECTED);
  });

  it("its next run leaves no chunk it passed partly compressed, and adds nothing", async () => {
    await client.query("CALL chain.run_account_event_refill(0, NULL)");
    assert.deepEqual(
      await chunks(),
      Array.from({ length: BLOCKS / CHUNK }, () => ({
        compressed: true,
        partial: false,
      })),
    );
    assert.deepEqual(await summary(), EXPECTED);
  });
});
