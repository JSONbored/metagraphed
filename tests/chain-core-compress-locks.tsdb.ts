// Migration 0099 on TimescaleDB itself: the chain core's inserts and the job
// that compresses it (chain.compress_covered_chunks) no longer wait on each
// other.
//
// A synthetic chain core fills 8 chunks of 1,000 blocks; coverage puts the
// oldest 6 behind the job's two-chunk margin (it reads its margin as the
// fleet's 100,800 blocks, so coverage's top is set that far above the sixth
// chunk). 0068, 0092, 0093 and 0095 are applied over it with their fills
// done. A held chunk stands for the one the job is compressing: it holds the
// chunk's AccessExclusiveLock until it is done. Then:
//
// - before 0099, an insert at the head waits on that chunk until its
//   statement timeout, and 0063's job, meeting a chunk a reader holds, waits
//   out its own and keeps nothing it compressed;
// - after it, inserts at the head land while the chunk is held, lock only
//   their own batch's chunks and derive their relations; a fill slice over
//   the held chunk is a miss the next insert retries, not a failed insert;
// - the job skips the chunk a reader holds, compresses every other covered
//   chunk while the head inserts, and compresses the skipped one on its next
//   run.
//
// The run prints one `chain-core-compress-locks:` line with what it measured.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { Client } from "pg";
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
const CHUNK = 1000;
const CHUNKS = 8;
const BLOCKS = CHUNK * CHUNKS;
/** The chunks the job may compress: all but the newest two. */
const COVERED = CHUNKS - 2;
const HEAD = BASE + BLOCKS;
const PER_BLOCK = 8;
const measured: Record<string, unknown> = {};

let client: Client;

/** The functions 0099 changes: each one's settings, and what it keeps. */
interface Proc {
  fn: string;
  config: string[] | null;
  kept: string;
}
const PROCS = `
  SELECT n.nspname || '.' || p.proname AS fn, p.proconfig AS config,
    concat_ws(' ', p.oid::regprocedure, p.proowner::regrole, p.proacl) AS kept
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE (n.nspname, p.proname) IN (('state', 'relation_row'), ('state', 'admin_actions_in'),
    ('state', 'derive_relations'), ('chain', 'fill_account_events'), ('chain', 'fill_weight_sets'),
    ('chain', 'fill_account_event_rollups'), ('chain', 'compress_covered_chunks'))
  ORDER BY 1`;

/** A chunk an insert's transaction holds a lock on. */
interface Lock {
  family: string;
  start: number;
}

interface Miss {
  first_block: number;
  last_block: number;
}

/** An AccountId32 as the chain core holds it, from a small integer. */
const account = (n: string) =>
  `jsonb_build_array((SELECT jsonb_agg((${n} + k) % 256) FROM generate_series(0, 31) k))`;

/** One insert of `count` blocks from `first`, extrinsics then events, as the
 * writer sends them. A block in ten holds a ProxyAdded and a NewMultisig
 * (whose detail is read from its extrinsic), a block in fifty a Sudo call
 * with its Sudid. */
function batch(first: number, count: number): string {
  const last = first + count - 1;
  return `
    SELECT chain.ensure_partitions('finney', ${first}, ${last});
    INSERT INTO chain.blocks (network_id, block_number, block_hash, spec_version, produced_at,
      extrinsic_count, event_count, fee_rao, tip_rao, observed_at)
    SELECT 'finney', b, decode(lpad(to_hex(b), 64, '0'), 'hex'), 497,
      to_timestamp(1795000000 + (b - ${BASE}) * 12), 4, ${PER_BLOCK}, 0, 0, now()
    FROM generate_series(${first}, ${last}) b
    ON CONFLICT DO NOTHING;
    INSERT INTO chain.extrinsics (network_id, block_number, extrinsic_index, signer, call, success, args)
    SELECT 'finney', b, x, 1,
      CASE WHEN x = 1 AND b % 10 = 0 THEN 2 WHEN x = 2 AND b % 50 = 0 THEN 3 ELSE 1 END,
      true,
      CASE WHEN x = 1 AND b % 10 = 0 THEN jsonb_build_array(
          jsonb_build_object('name', 'threshold', 'type', 'u16', 'value', 2),
          jsonb_build_object('name', 'other_signatories', 'type', 'Vec<AccountId32>',
            'value', jsonb_build_array(${account("7")}, ${account("8")})))
        WHEN x = 2 AND b % 50 = 0 THEN jsonb_build_array(jsonb_build_object('name', 'call', 'type', 'RuntimeCall',
          'value', jsonb_build_object('name', 'AdminUtils', 'values', jsonb_build_array(
            jsonb_build_object('name', 'sudo_set_tempo', 'values',
              jsonb_build_object('netuid', jsonb_build_array(b % 128), 'tempo', 360))))))
        ELSE '[]'::jsonb END
    FROM generate_series(${first}, ${last}) b, generate_series(0, 3) x
    ON CONFLICT DO NOTHING;
    INSERT INTO chain.events (network_id, block_number, event_index, kind, phase, extrinsic_index, args)
    SELECT 'finney', b, i,
      CASE WHEN i = 1 AND b % 10 = 0 THEN 2 WHEN i = 2 AND b % 10 = 0 THEN 3
        WHEN i = 3 AND b % 50 = 0 THEN 4 ELSE 1 END,
      1, CASE WHEN i = 2 THEN 1 WHEN i = 3 THEN 2 ELSE 0 END,
      CASE WHEN i = 1 AND b % 10 = 0 THEN jsonb_build_object('delegator', ${account("(b % 200)")},
          'delegatee', ${account("((b + 1) % 200)")},
          'proxy_type', jsonb_build_object('name', 'Any', 'values', '[]'::jsonb), 'delay', 0)
        WHEN i = 2 AND b % 10 = 0 THEN jsonb_build_object('approving', ${account("9")},
          'multisig', ${account("(b % 50)")}, 'call_hash', (SELECT jsonb_agg(b % 256 + 0 * g) FROM generate_series(0, 31) g))
        WHEN i = 3 AND b % 50 = 0 THEN jsonb_build_object('sudo_result',
          jsonb_build_object('name', 'Ok', 'values', jsonb_build_array('[]'::jsonb)))
        ELSE jsonb_build_object('from', ${account("1")}, 'to', ${account("2")}, 'amount', 5) END
    FROM generate_series(${first}, ${last}) b, generate_series(0, ${PER_BLOCK - 1}) i
    ON CONFLICT DO NOTHING;`;
}

async function time(on: Client, sql: string): Promise<number> {
  const started = process.hrtime.bigint();
  await on.query(sql);
  return Number(process.hrtime.bigint() - started) / 1e6;
}

/** The chunk of `family` whose first block is `start`, qualified. */
async function chunk(family: string, start: number): Promise<string> {
  const { rows } = await client.query<{ chunk: string }>(
    `SELECT format('%I.%I', chunk_schema, chunk_name) AS chunk
     FROM timescaledb_information.chunks
     WHERE hypertable_schema = 'chain' AND hypertable_name = $1 AND range_start_integer = $2`,
    [family, start],
  );
  assert.equal(rows.length, 1, `${family}'s chunk from ${start}`);
  return rows[0]!.chunk;
}

/** A session holding `chunks` in `mode` until `release` is called. */
async function hold(
  chunks: readonly string[],
  mode: string,
): Promise<() => Promise<void>> {
  const holder = await connect();
  await holder.query("BEGIN");
  await holder.query(`LOCK TABLE ${chunks.join(", ")} IN ${mode} MODE`);
  return async () => {
    await holder.query("COMMIT");
    await holder.end();
  };
}

/** The uncompressed covered chunks, per family, by first block. */
async function uncompressed(): Promise<Record<string, number[]>> {
  const { rows } = await client.query<{ family: string; starts: number[] }>(`
    SELECT hypertable_name AS family, array_agg(range_start_integer::int ORDER BY range_start_integer) AS starts
    FROM timescaledb_information.chunks
    WHERE hypertable_schema = 'chain' AND hypertable_name IN ('events', 'extrinsics')
      AND NOT is_compressed AND range_start_integer < ${BASE + COVERED * CHUNK}
    GROUP BY 1 ORDER BY 1`);
  return Object.fromEntries(rows.map((r) => [r.family, r.starts]));
}

const coveredStarts = Array.from(
  { length: COVERED },
  (_, i) => BASE + i * CHUNK,
);

const timedOut = (error: unknown) =>
  error instanceof Error && "code" in error && error.code === "57014";

describe("the chain core's inserts and its compress job on TimescaleDB", () => {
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
    await client.query(`
      INSERT INTO chain.accounts (public_key, ss58, first_network_id, first_block)
      VALUES (decode(repeat('01', 32), 'hex'), '5C4hrfjw9DjXZTzV3MwzrrAr9P1MJhSrvWGWqi1eSuyUpnhM', 'finney', 0);
      INSERT INTO chain.event_kinds (pallet, name) VALUES
        ('Balances', 'Transfer'), ('Proxy', 'ProxyAdded'), ('Multisig', 'NewMultisig'), ('Sudo', 'Sudid');
      INSERT INTO chain.calls (pallet, name) VALUES
        ('Balances', 'transfer_keep_alive'), ('Multisig', 'as_multi'), ('Sudo', 'sudo');`);
    for (let at = 0; at < BLOCKS; at += 500)
      await client.query(batch(BASE + at, 500));
    for (const name of [
      "0068_chain_core_account_keys.sql",
      "0092_chain_core_weight_spans.sql",
      "0093_chain_core_account_rollups.sql",
      "0095_state_relations.sql",
    ])
      await client.query(migration(name));
    // Every fill done, so an insert reads only its own batch unless a test
    // gives it a slice; coverage's top 100,800 blocks above the sixth chunk.
    await client.query(`
      UPDATE chain.account_event_fill SET pending_through = first_block - 1;
      UPDATE chain.weight_set_fill SET pending_through = first_block - 1;
      UPDATE chain.account_event_rollup_fill SET pending_through = first_block - 1;
      UPDATE state.relation_fill SET pending_through = first_block - 1;
      INSERT INTO chain.coverage (network_id, family, complete_from, complete_through)
      SELECT 'finney', f, ${BASE}, ${BASE + COVERED * CHUNK - 1 + 100800}
      FROM unnest(ARRAY['blocks', 'extrinsics', 'events', 'account_events']) f;
      ANALYZE;`);
  });

  after(async () => {
    console.log(`chain-core-compress-locks: ${JSON.stringify(measured)}`);
    await client.query("DROP SCHEMA IF EXISTS state CASCADE");
    await client.query("DROP SCHEMA IF EXISTS chain CASCADE");
    await client.end();
  });

  it("before 0099: an insert waits on the chunk being compressed, and the job on a reader", async () => {
    const release = await hold(
      [await chunk("events", BASE), await chunk("extrinsics", BASE)],
      "ACCESS EXCLUSIVE",
    );
    const writer = await connect();
    try {
      await writer.query("SET statement_timeout = '5s'");
      await assert.rejects(writer.query(batch(HEAD, 1)), timedOut);
    } finally {
      await writer.end();
      await release();
    }

    const releaseReader = await hold(
      [await chunk("events", BASE + 3 * CHUNK)],
      "ACCESS SHARE",
    );
    const job = await connect();
    try {
      await job.query("SET statement_timeout = '5s'");
      await assert.rejects(
        job.query("CALL chain.compress_covered_chunks(0, '{}')"),
        timedOut,
      );
    } finally {
      await job.end();
      await releaseReader();
    }
    // One run was one transaction: what it compressed before the wait is
    // undone with it.
    assert.deepEqual(await uncompressed(), {
      events: coveredStarts,
      extrinsics: coveredStarts,
    });
  });

  it("applies in one transaction, keeping every name, owner and grant", async () => {
    const held = (await client.query<Proc>(PROCS)).rows;
    const file = migration("0099_chain_core_compress_locks.sql");
    measured.migration_ms = await time(client, `BEGIN; ${file}; COMMIT;`);
    const { rows } = await client.query<Proc>(PROCS);
    assert.deepEqual(
      rows.map((r) => r.kept),
      held.map((r) => r.kept),
    );
    const config = Object.fromEntries(rows.map((r) => [r.fn, r.config]));
    assert.equal(rows.length, 7);
    // A procedure with a SET clause cannot commit.
    assert.equal(config["chain.compress_covered_chunks"], null);
    for (const fn of ["state.relation_row", "state.admin_actions_in"])
      assert.ok(
        config[fn]?.includes("plan_cache_mode=force_custom_plan"),
        `${fn} plans each call with its own values`,
      );
    for (const fn of [
      "state.derive_relations",
      "chain.fill_account_events",
      "chain.fill_weight_sets",
      "chain.fill_account_event_rollups",
    ]) {
      assert.ok(
        config[fn]?.includes("plan_cache_mode=force_custom_plan"),
        `${fn} plans each slice with its own blocks`,
      );
      assert.ok(
        config[fn]?.includes("lock_timeout=2s"),
        `${fn} gives a held chunk up`,
      );
      assert.ok(
        config[fn]?.some((setting) => setting.startsWith("search_path=")),
        `${fn} keeps its search_path`,
      );
    }
  });

  it("after 0099: inserts at the head land while a chunk is held, locking only their own chunks", async () => {
    const release = await hold(
      [await chunk("events", BASE), await chunk("extrinsics", BASE)],
      "ACCESS EXCLUSIVE",
    );
    const writer = await connect();
    let ms = 0;
    try {
      await writer.query("SET statement_timeout = '5s'");
      // More than the five custom plans a plan cache tries before it may
      // settle on a generic one.
      for (let at = 0; at < 8; at += 1)
        ms += await time(writer, batch(HEAD + at, 1));
      await writer.query("BEGIN");
      await writer.query(batch(HEAD + 10, 1));
      const { rows: locks } = await writer.query<Lock>(`
        SELECT c.hypertable_name AS family, c.range_start_integer::int AS start
        FROM pg_locks l
        JOIN timescaledb_information.chunks c
          ON l.relation = format('%I.%I', c.chunk_schema, c.chunk_name)::regclass::oid
        WHERE l.pid = pg_backend_pid() AND l.locktype = 'relation' AND c.hypertable_schema = 'chain'
        ORDER BY 1, 2`);
      await writer.query("COMMIT");
      measured.head_locks = locks;
      assert.ok(
        locks.some((r) => r.family === "events" && r.start === HEAD),
        "the insert's own chunk is among its locks",
      );
      assert.deepEqual(
        locks.filter((r) => r.start !== HEAD),
        [],
        "no chunk outside the batch's is locked",
      );
    } finally {
      await writer.end();
      await release();
    }
    measured.head_ms_per_block_while_held = ms / 8;
    const { rows } = await client.query<Record<string, number>>(`
      SELECT
        (SELECT count(*)::int FROM state.relation_events WHERE block_number >= ${HEAD}) AS relations,
        (SELECT count(*)::int FROM state.relation_events WHERE block_number >= ${HEAD} AND family = 'multisig'
          AND detail -> 'multisig' -> 0 ->> 'threshold' = '2') AS multisig_detailed,
        (SELECT count(*)::int FROM state.admin_actions WHERE block_number >= ${HEAD} AND via = 'Sudo.sudo'
          AND call = 'sudo_set_tempo' AND success) AS admin_actions,
        (SELECT count(*)::int FROM state.relation_misses) AS misses`);
    // Blocks HEAD and HEAD + 10 hold relations; HEAD a Sudo call.
    assert.deepEqual(rows[0], {
      relations: 4,
      multisig_detailed: 2,
      admin_actions: 1,
      misses: 0,
    });
  });

  it("after 0099: a fill slice over a held chunk is a miss the next insert retries, not a failed insert", async () => {
    const top = BASE + 3 * CHUNK - 1;
    await client.query(
      `UPDATE state.relation_fill SET pending_through = ${top} WHERE network_id = 'finney'`,
    );
    const release = await hold(
      [
        await chunk("events", BASE + 2 * CHUNK),
        await chunk("extrinsics", BASE + 2 * CHUNK),
      ],
      "ACCESS EXCLUSIVE",
    );
    const writer = await connect();
    try {
      await writer.query("SET statement_timeout = '5s'");
      const insert = batch(HEAD + 20, 1);
      measured.head_ms_with_held_slice = await time(writer, insert);
    } finally {
      await writer.end();
      await release();
    }
    const missed = await client.query<Miss>(
      "SELECT first_block::int, last_block::int FROM state.relation_misses ORDER BY 1",
    );
    const slice = { first_block: top - 249, last_block: top };
    assert.deepEqual(missed.rows, [slice]);
    await client.query(
      "UPDATE state.relation_misses SET retry_at = clock_timestamp() - interval '1 second'",
    );
    await client.query(batch(HEAD + 30, 1));
    const { rows } = await client.query<Record<string, number>>(`
      SELECT
        (SELECT count(*)::int FROM state.relation_misses) AS misses,
        (SELECT count(*)::int FROM state.relation_events
          WHERE block_number BETWEEN ${top - 249} AND ${top}) AS relations`);
    // Blocks top - 249 .. top: 25 in ten hold a relation pair.
    assert.deepEqual(rows[0], { misses: 0, relations: 50 });
  });

  it("after 0099: the job skips a chunk a reader holds, compresses the rest while the head inserts, and the skipped one next run", async () => {
    const releaseReader = await hold(
      [await chunk("events", BASE + 3 * CHUNK)],
      "ACCESS SHARE",
    );
    const job = await connect();
    const writer = await connect();
    const logged: string[] = [];
    job.on("notice", (notice) => {
      if (notice.message?.includes("chain.compress_covered_chunks"))
        logged.push(notice.message);
    });
    try {
      await job.query(
        "SET statement_timeout = '60s'; SET client_min_messages = log",
      );
      await writer.query("SET statement_timeout = '5s'");
      const [jobMs, writes] = await Promise.all([
        time(job, "CALL chain.compress_covered_chunks(0, '{}')"),
        (async () => {
          let ms = 0;
          for (let at = 40; at < 50; at += 1)
            ms += await time(writer, batch(HEAD + at, 1));
          return ms;
        })(),
      ]);
      measured.job = {
        first_run_ms: jobMs,
        head_ms_per_block_during: writes / 10,
      };
    } finally {
      await writer.end();
      await releaseReader();
    }
    assert.equal(logged.length, 1, "the skipped chunk is logged");
    assert.match(logged[0]!, /skipped, its locks are held/);
    assert.deepEqual(await uncompressed(), { events: [BASE + 3 * CHUNK] });
    try {
      await job.query("CALL chain.compress_covered_chunks(0, '{}')");
    } finally {
      await job.end();
    }
    assert.deepEqual(await uncompressed(), {});
    const newest = await client.query<{ n: number }>(`
      SELECT count(*)::int AS n FROM timescaledb_information.chunks
      WHERE hypertable_schema = 'chain' AND is_compressed
        AND range_start_integer >= ${BASE + COVERED * CHUNK}`);
    assert.equal(newest.rows[0]!.n, 0, "the newest two chunks stay as rows");
  });
});
