// Migration 0106 on TimescaleDB itself: the chain core's writer, four
// batches at once, takes its locks in one order, so concurrent batches queue
// instead of deadlocking (13 deadlocks in 50 minutes with four backfill posts
// in flight, 2026-12-03).
//
// The real writer (src/chain-core-pg.ts) over every chain-core migration and
// insert trigger, with chunks of 160 blocks so the batches keep reaching
// chunks that do not exist yet. Then:
//
// - four writers, each its own connection, write 16-block batches over the
//   same 64 blocks a round, two of them offset by 8 (overlapping and
//   adjacent ranges), two ascending and two descending, every batch with the
//   same 24 calls and a call, an event kind and an account new to the round:
//   none deadlocks, and the call spans are what the extrinsics fold to;
// - two batches in one span, each holding its first call-span key before
//   either takes a second (a barrier the test holds), deadlock when each
//   takes the keys in its own order (one ascending, one descending), and
//   queue when both take them in 0106's one order;
// - a batch that reaches a new chunk while another transaction holds a
//   catalogue table's RowExclusiveLock waits for it before inserting
//   anything, so that transaction's insert of a key the batch also brings
//   lands; with 0063's ensure_partitions, which left the chunk to the
//   insert, the two deadlock.
//
// The run prints one `chain-core-write-locks:` line with what it measured.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { Client } from "pg";
import { createPgChainCore } from "../src/chain-core-pg.ts";
import type { ChainCoreRows, ChainCoreStore } from "../src/chain-core-pg.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";
import { encodeAccountId32 } from "../src/ss58.ts";
import { tsdbFixtureUrl } from "./helpers/pg18-fixture.ts";

const url = tsdbFixtureUrl().toString();
const connect = async (): Promise<Client> => {
  const opened = new Client({
    connectionString: url,
    connectionTimeoutMillis: 5000,
  });
  await opened.connect();
  return opened;
};
const migration = (name: string) =>
  readFileSync(
    new URL(`../migrations/postgres/${name}`, import.meta.url),
    "utf8",
  );

const BASE = 9_000_000;
/** Chunks of 160 blocks, so a round of 64 reaches a new one every few. */
const CHUNK = 160;
const ROUND = 64;
const BATCH = 16;
const CALLS = 24;
const WRITERS = 4;
const T0 = 1_795_000_000_000;
const STEP = 12_000;
const measured: Record<string, unknown> = {};

const account = (...bytes: number[]) => {
  const key = new Uint8Array(32);
  key.set(bytes);
  return encodeAccountId32(key)!;
};
/** The accounts every batch names, and each round's new one. */
const SHARED = Array.from({ length: CALLS }, (_, j) => account(1, j));
const fresh = (round: number) => account(2, round);

/** Block `n` of `round`: Timestamp.set, then CALLS signed extrinsics with the
 * same calls in every block and one call new to the round, each with an
 * event, and a transfer between two of the shared accounts and the round's
 * own. */
function block(n: number, round: number): ChainCoreRows {
  const at = T0 + (n - BASE) * STEP;
  const calls: [string, string, string | null][] = [
    ["Timestamp", "set", null],
    ...SHARED.map(
      (signer, j) =>
        ["Shared", `call_${j}`, signer] as [string, string, string],
    ),
    [`Round${round}`, "call", fresh(round)],
  ];
  const hash = (value: number) => `0x${value.toString(16).padStart(64, "0")}`;
  return {
    blockRows: [
      {
        block_number: n,
        block_hash: hash(n),
        spec_version: 497,
        observed_at: at + 900,
      },
    ],
    extrinsicRows: calls.map(([pallet, name, signer], i) => ({
      block_number: n,
      extrinsic_index: i,
      extrinsic_hash: hash(n * 100 + i),
      signer,
      call_module: pallet,
      call_function: name,
      success: true,
      fee_tao: "0",
      tip_tao: "0",
      call_args: i === 0 ? JSON.stringify([{ name: "now", value: at }]) : "[]",
      observed_at: at,
    })),
    chainEventRows: calls.map((_, i) => ({
      block_number: n,
      event_index: i,
      pallet: i === calls.length - 1 ? `Round${round}` : "Balances",
      method: i === calls.length - 1 ? "Event" : "Transfer",
      args: "[]",
      phase: "ApplyExtrinsic",
      extrinsic_index: i,
      observed_at: at,
    })),
    accountEventRows: calls.slice(1, -1).map((_, j) => ({
      block_number: n,
      event_index: j + 1,
      extrinsic_index: j + 1,
      event_kind: "Transfer",
      hotkey: SHARED[j],
      coldkey: j % 2 === 0 ? SHARED[(j + 1) % CALLS] : fresh(round),
      netuid: null,
      uid: null,
      amount_tao: "1",
      alpha_amount: null,
      observed_at: at,
    })),
  };
}

/** Blocks from..to of `round`, merged as one batch, in `order`. */
function batch(
  from: number,
  to: number,
  round: number,
  order: "asc" | "desc",
): ChainCoreRows {
  const merged: ChainCoreRows = {
    blockRows: [],
    extrinsicRows: [],
    chainEventRows: [],
    accountEventRows: [],
  };
  for (let n = from; n <= to; n += 1) {
    const one = block(n, round);
    merged.blockRows.push(...one.blockRows);
    merged.extrinsicRows.push(...one.extrinsicRows);
    merged.chainEventRows.push(...one.chainEventRows);
    merged.accountEventRows.push(...one.accountEventRows);
  }
  if (order === "desc")
    for (const rows of Object.values(merged) as unknown[][]) rows.reverse();
  return merged;
}

/** A writer on its own connection; `probe` is set in each transaction. */
interface Writer {
  client: Client;
  core: ChainCoreStore;
  probe: string;
}

async function writer(probe: string): Promise<Writer> {
  const client = await connect();
  const core = createPgChainCore(
    {
      transaction: async (callback) => {
        await client.query("BEGIN");
        try {
          await client.query(
            "SELECT set_config('chain.lock_order_probe', $1, true)",
            [probe],
          );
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
    () => {},
  );
  return { client, core, probe };
}

const deadlocked = (error: unknown) =>
  error instanceof Error && "code" in error && error.code === "40P01";

let client: Client;
let writers: Writer[] = [];
let round = 0;

/** One round: the writers' batches over the round's 64 blocks at once.
 * Writers 0 and 2 go ascending, 1 and 3 descending; 2 and 3 are offset by
 * half a batch. Every deadlock is counted; any other failure is thrown. */
async function race(): Promise<{ deadlocks: number; ms: number }> {
  round += 1;
  const first = BASE + (round - 1) * ROUND;
  let deadlocks = 0;
  const started = performance.now();
  await Promise.all(
    writers.map(async (w, index) => {
      const offset = index >= 2 ? BATCH / 2 : 0;
      const starts: number[] = [];
      for (let at = first + offset; at < first + ROUND; at += BATCH)
        starts.push(at);
      const order = index % 2 === 0 ? "asc" : "desc";
      if (order === "desc") starts.reverse();
      for (const at of starts) {
        try {
          await w.core.write(
            "finney",
            batch(
              at,
              Math.min(at + BATCH - 1, first + ROUND - 1),
              round,
              order,
            ),
          );
        } catch (error) {
          if (!deadlocked(error)) throw error;
          deadlocks += 1;
        }
      }
    }),
  );
  return { deadlocks, ms: performance.now() - started };
}

/** Whether the call spans hold exactly the extrinsics' (call, span) set. */
async function callSpansMatch() {
  const { rows } = await client.query<{ missing: number; extra: number }>(`
    WITH folded AS (SELECT DISTINCT network_id, call, (block_number / 100)::integer AS span
      FROM chain.extrinsics WHERE call IS NOT NULL),
    held AS (SELECT network_id, call, span FROM chain.extrinsic_call_spans)
    SELECT (SELECT count(*)::int FROM (SELECT * FROM folded EXCEPT SELECT * FROM held) m) AS missing,
      (SELECT count(*)::int FROM (SELECT * FROM held EXCEPT SELECT * FROM folded) x) AS extra`);
  assert.deepEqual(rows[0], { missing: 0, extra: 0 });
}

const procedure = async (name: string) =>
  (
    await client.query<{ def: string }>(
      `SELECT pg_get_functiondef('${name}'::regprocedure) AS def`,
    )
  ).rows[0]!.def;

describe("the chain core's concurrent writes on TimescaleDB", () => {
  before(async () => {
    client = await connect();
    await client.query("CREATE EXTENSION IF NOT EXISTS timescaledb");
    // The suite's files share one database: each starts and ends with no
    // chain or state schema of its own.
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
    await client.query(migration("0106_chain_core_write_lock_order.sql"));
    writers = await Promise.all(
      Array.from({ length: WRITERS }, (_, index) =>
        writer(index % 2 === 0 ? "asc" : "desc"),
      ),
    );
  });

  after(async () => {
    console.log(`chain-core-write-locks: ${JSON.stringify(measured)}`);
    for (const w of writers) await w.client.end();
    await client.query("DROP SCHEMA IF EXISTS state CASCADE");
    await client.query("DROP SCHEMA IF EXISTS chain CASCADE");
    await client.end();
  });

  it("four writers over overlapping and adjacent ranges in opposite orders queue rather than deadlock", async () => {
    const chunks = async () =>
      Number(
        (
          await client.query<{ n: string }>(
            "SELECT count(*) AS n FROM timescaledb_information.chunks WHERE hypertable_schema = 'chain'",
          )
        ).rows[0]!.n,
      );
    const chunksBefore = await chunks();
    let deadlocks = 0;
    let ms = 0;
    const ROUNDS = 10;
    for (let at = 0; at < ROUNDS; at += 1) {
      const result = await race();
      deadlocks += result.deadlocks;
      ms += result.ms;
    }
    const made = (await chunks()) - chunksBefore;
    measured.ordered = {
      rounds: ROUNDS,
      batches: ROUNDS * WRITERS * (ROUND / BATCH),
      chunks_made: made,
      deadlocks,
      ms_per_round: ms / ROUNDS,
    };
    assert.equal(deadlocks, 0);
    // The rounds reached new chunks, made inside the race.
    assert.ok(made >= 3 * 3, `chunks made: ${made}`);
    const { rows } = await client.query<{ blocks: string; low: string }>(
      "SELECT count(*) AS blocks, min(block_number) AS low FROM chain.blocks",
    );
    assert.equal(Number(rows[0]!.blocks), ROUNDS * ROUND);
    assert.equal(Number(rows[0]!.low), BASE);
    await callSpansMatch();
  });

  it("two batches in one span meeting their call spans in opposite orders deadlock, and in one order queue", async () => {
    const ordered = await procedure("chain.index_extrinsics()");
    // 0106's function with the call spans inserted a key at a time, 50 ms
    // apart, as a large batch's insert takes time between its keys: in each
    // writer's own order (writer 0 ascending, writer 1 descending), or in
    // the one order 0106 gives them.
    const BARRIER = 4_242_424;
    // 0106's function with the call spans inserted a key at a time in each
    // writer's own order (writer 0 ascending, writer 1 descending) or in the
    // one order 0106 gives them. After its first key a batch waits at a
    // barrier the test holds, so both batches hold their first key before
    // either takes a second: in opposite orders each then needs the key the
    // other holds, whatever the runner's speed.
    const looped = (order: string) => `
      CREATE OR REPLACE FUNCTION chain.index_extrinsics() RETURNS trigger
      LANGUAGE plpgsql SET search_path = pg_catalog, chain AS $$
      DECLARE k record; waited boolean := false;
      BEGIN
        INSERT INTO chain.extrinsic_signers (network_id, signer, block_number, extrinsic_index)
        SELECT network_id, signer, block_number, extrinsic_index FROM inserted
        WHERE signer IS NOT NULL ORDER BY 1, 2, 3, 4 ON CONFLICT DO NOTHING;
        INSERT INTO chain.extrinsic_hashes (network_id, hash_prefix, block_number, extrinsic_index)
        SELECT network_id, chain.hash_prefix(extrinsic_hash), block_number, extrinsic_index FROM inserted
        WHERE extrinsic_hash IS NOT NULL ORDER BY 1, 2, 3, 4 ON CONFLICT DO NOTHING;
        FOR k IN SELECT network_id, call, (block_number / 100)::integer AS span FROM inserted
          WHERE call IS NOT NULL GROUP BY 1, 2, 3 ORDER BY ${order} LOOP
          INSERT INTO chain.extrinsic_call_spans (network_id, call, span)
          VALUES (k.network_id, k.call, k.span) ON CONFLICT DO NOTHING;
          IF NOT waited THEN
            PERFORM pg_advisory_xact_lock_shared(${BARRIER});
            waited := true;
          END IF;
        END LOOP;
        RETURN NULL;
      END $$`;
    const [ascending, descending] = writers as [Writer, Writer];
    assert.equal(ascending.probe, "asc");
    assert.equal(descending.probe, "desc");
    const pids = await Promise.all(
      [ascending, descending].map(
        async (w) =>
          (
            await w.client.query<{ pid: number }>(
              "SELECT pg_backend_pid() AS pid",
            )
          ).rows[0]!.pid,
      ),
    );
    let next = BASE + 2_000_000;
    /** Two adjacent batches in a new span at once, its chunk already made (by
     * a block in the chunk's next span) and every catalogue entry already
     * held, so the call spans are the first keys the two share. The span
     * starts a chunk (800 blocks is five chunks and eight spans). */
    const meet = async (order: string) => {
      next += 800;
      const first = next;
      await ascending.core.write(
        "finney",
        batch(first + 150, first + 150, 1, "asc"),
      );
      // The keys are new to the span: what makes the two batches meet.
      const { rows: held } = await client.query<{ n: string }>(
        "SELECT count(*) AS n FROM chain.extrinsic_call_spans WHERE span = $1",
        [first / 100],
      );
      assert.equal(Number(held[0]!.n), 0);
      await client.query(looped(order));
      await client.query(`SELECT pg_advisory_lock(${BARRIER})`);
      let released = false;
      const release = async () => {
        if (released) return;
        released = true;
        await client.query(`SELECT pg_advisory_unlock(${BARRIER})`);
      };
      try {
        const writes = Promise.allSettled([
          ascending.core.write("finney", batch(first, first + 15, 1, "asc")),
          descending.core.write(
            "finney",
            batch(first + 16, first + 31, 1, "asc"),
          ),
        ]);
        // Both batches stopped on a lock: at the barrier, or (in one order)
        // the second on the first's key.
        for (let at = 0; ; at += 1) {
          const { rows } = await client.query<{ waiting: string }>(
            "SELECT count(*) AS waiting FROM pg_stat_activity WHERE pid = ANY($1) AND wait_event_type = 'Lock'",
            [pids],
          );
          if (Number(rows[0]!.waiting) === 2) break;
          assert.ok(at < 1000, "the batches never both waited");
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
        await release();
        const settled = await writes;
        const failed = settled.flatMap((result) =>
          result.status === "rejected" ? [result.reason as unknown] : [],
        );
        assert.deepEqual(
          failed.filter((error) => !deadlocked(error)),
          [],
        );
        return failed.length;
      } finally {
        await release();
        await client.query(ordered);
      }
    };
    const each = await meet(
      "CASE WHEN current_setting('chain.lock_order_probe', true) = 'desc' THEN -call ELSE call END",
    );
    const one = await meet("call");
    measured.call_spans = { each_writers_order: each, one_order: one };
    assert.equal(each, 1);
    assert.equal(one, 0);
    await callSpansMatch();
  });

  it("a batch that makes a chunk takes the catalogue's locks before anything else, so it never waits on a writer that waits on it", async () => {
    const current = await procedure(
      "chain.ensure_partitions(text,bigint,bigint)",
    );
    // 0063's: the range checked, the chunk left to the insert.
    const deferred = current.replace(
      /\n\s*-- Each chain hypertable's interval[\s\S]*RETURN 1;/,
      "\n  RETURN 0;",
    );
    assert.notEqual(deferred, current);
    const outcome = async (definition: string) => {
      await client.query(definition);
      round += 1;
      // A chunk no batch has reached, the round's new call in its batch.
      const first = BASE + 1_000_000 + round * CHUNK;
      const other = await connect();
      const maker = writers[0]!;
      const errors: unknown[] = [];
      try {
        await other.query("BEGIN");
        await other.query(
          `INSERT INTO chain.accounts (public_key, ss58, first_network_id, first_block)
           VALUES (decode(repeat('7f', 32), 'hex') , $1, 'finney', 0) ON CONFLICT DO NOTHING`,
          [account(...Array(32).fill(0x7f))],
        );
        const [{ pid }] = (
          await maker.client.query<{ pid: number }>(
            "SELECT pg_backend_pid() AS pid",
          )
        ).rows as [{ pid: number }];
        const write = maker.core
          .write("finney", batch(first, first + BATCH - 1, round, "asc"))
          .catch((error: unknown) => {
            errors.push(error);
          });
        // The batch waits on the other transaction's lock.
        for (let at = 0; ; at += 1) {
          const { rows } = await client.query<{ waiting: boolean }>(
            "SELECT wait_event_type = 'Lock' AS waiting FROM pg_stat_activity WHERE pid = $1",
            [pid],
          );
          if (rows[0]?.waiting) break;
          assert.ok(at < 500, "the batch never waited");
          await new Promise((resolve) => setTimeout(resolve, 20));
        }
        try {
          await other.query(
            "INSERT INTO chain.calls (pallet, name) VALUES ($1, 'call') ON CONFLICT DO NOTHING",
            [`Round${round}`],
          );
          await other.query("COMMIT");
        } catch (error) {
          errors.push(error);
          await other.query("ROLLBACK");
        }
        await write;
      } finally {
        await other.end();
      }
      const held = await client.query(
        "SELECT FROM chain.blocks WHERE network_id = 'finney' AND block_number BETWEEN $1 AND $2",
        [first, first + BATCH - 1],
      );
      return {
        deadlocks: errors.filter(deadlocked).length,
        other: errors.filter((error) => !deadlocked(error)),
        landed: held.rowCount,
      };
    };
    const deferredOutcome = await outcome(deferred);
    const lockedOutcome = await outcome(current);
    measured.chunk = { deferred: deferredOutcome, locked: lockedOutcome };
    assert.deepEqual(deferredOutcome.other, []);
    assert.equal(deferredOutcome.deadlocks, 1);
    assert.deepEqual(lockedOutcome, { deadlocks: 0, other: [], landed: BATCH });
    await callSpansMatch();
  });
});
