// Migration 0076 on TimescaleDB itself (ADR 0033): the relations derived from
// the chain core's events and extrinsics, with the chain core's fact tables
// as the fleet runs them -- hypertables whose older chunks are compressed.
//
// A synthetic chain core (20 events and 4 extrinsics a block, one block in
// ten holding a proxy and a multisig event, one in fifty an admin call
// through Sudo) fills 6 chunks, the oldest 4 compressed, BEFORE 0076 exists:
// the rows the writer's fill must derive. Then:
//
// - the follower's inserts, a block each, derive their own rows through the
//   trigger and a fill slice each, timed against the same inserts without
//   0076;
// - two writers insert at once while the fill runs, and the backfill inserts
//   below the window;
// - once the fill is done, the derived tables hold exactly what a derivation
//   of every held row gives, and the coverage view says so.
//
// The run prints one `state-relations:` line with what it measured.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { Client } from "pg";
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
/** A tenth of the fleet's 50,400-block chunk, so 6 chunks load in CI. */
const CHUNK = 5040;
const CHUNKS = 6;
const BLOCKS = CHUNK * CHUNKS;
const PER_BLOCK = 20;
const measured: Record<string, unknown> = {};

/** An AccountId32 as the chain core holds it, from a small integer. */
const account = (n: string) =>
  `jsonb_build_array((SELECT jsonb_agg((${n} + k) % 256) FROM generate_series(0, 31) k))`;

/** One insert of `count` blocks from `first`, extrinsics then events, as the
 * writer sends them. Kinds: 1 Transfer, 2 ProxyAdded, 3 NewMultisig, 4
 * Sudid; calls: 1 transfer, 2 Multisig.as_multi, 3 Sudo.sudo. */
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
    SELECT 'finney', b, x,
      1,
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

async function time(sql: string): Promise<number> {
  const started = process.hrtime.bigint();
  await client.query(sql);
  return Number(process.hrtime.bigint() - started) / 1e6;
}

/** What a derivation of every held row gives, against what the tables hold. */
async function derivedMatchesRows() {
  const { rows } = await client.query<Record<string, number>>(`
    SELECT
      (SELECT count(*)::int FROM chain.events e JOIN chain.event_kinds k ON k.kind = e.kind
        WHERE k.name IN ('ProxyAdded', 'NewMultisig')) AS relation_rows,
      (SELECT count(*)::int FROM state.relation_events) AS relations,
      (SELECT count(*)::int FROM state.relation_events WHERE family = 'multisig'
        AND detail -> 'multisig' -> 0 ->> 'threshold' = '2') AS multisig_detailed,
      (SELECT count(*)::int FROM state.relation_events WHERE account IS NULL) AS keyless,
      (SELECT count(*)::int FROM chain.extrinsics WHERE call = 3) AS sudo_rows,
      (SELECT count(*)::int FROM state.admin_actions WHERE via = 'Sudo.sudo' AND call = 'sudo_set_tempo'
        AND success AND netuid IS NOT NULL) AS admin_actions,
      (SELECT count(*)::int FROM state.relation_misses) AS misses`);
  return rows[0]!;
}

describe("the relations derived from the chain core on TimescaleDB", () => {
  before(async () => {
    await client.connect();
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
    for (const table of ["chain.events", "chain.extrinsics"])
      await client.query(
        `SELECT set_chunk_time_interval('${table}', ${CHUNK})`,
      );
    await client.query(`
      INSERT INTO chain.accounts (public_key, ss58, first_network_id, first_block)
      VALUES (decode(repeat('01', 32), 'hex'), '5C4hrfjw9DjXZTzV3MwzrrAr9P1MJhSrvWGWqi1eSuyUpnhM', 'finney', 0);
      INSERT INTO chain.event_kinds (pallet, name) VALUES
        ('Balances', 'Transfer'), ('Proxy', 'ProxyAdded'), ('Multisig', 'NewMultisig'), ('Sudo', 'Sudid');
      INSERT INTO chain.calls (pallet, name) VALUES
        ('Balances', 'transfer_keep_alive'), ('Multisig', 'as_multi'), ('Sudo', 'sudo');
      INSERT INTO chain.coverage (network_id, family, complete_from, complete_through)
      SELECT 'finney', f, ${BASE}, ${BASE + BLOCKS - 1}
      FROM unnest(ARRAY['blocks', 'extrinsics', 'events', 'account_events']) f;`);
    let bare = 0;
    for (let at = 0; at < BLOCKS; at += 504)
      bare += await time(batch(BASE + at, 504));
    for (const table of ["chain.events", "chain.extrinsics"])
      await client.query(`
        SELECT compress_chunk(c, true) FROM (
          SELECT c FROM show_chunks('${table}') c ORDER BY 1 LIMIT ${CHUNKS - 2}) s`);
    await client.query("ANALYZE");
    let single = 0;
    for (let at = 0; at < 20; at += 1)
      single += await time(batch(BASE + BLOCKS + at, 1));
    measured.migration_ms = await time(migration("0076_state_relations.sql"));
    measured.writer = {
      ms_per_block_bulk_without_0076: bare / BLOCKS,
      ms_per_block_without_0076: single / 20,
    };
  });

  after(async () => {
    console.log(`state-relations: ${JSON.stringify(measured)}`);
    await client.query("DROP SCHEMA IF EXISTS state CASCADE");
    await client.query("DROP SCHEMA IF EXISTS chain CASCADE");
    await client.end();
  });

  it("derives the rows held before it, a slice per insert, exactly, with two writers and the backfill inserting", async () => {
    const fill = await client.query(
      "SELECT first_block::int, last_block::int, pending_through::int FROM state.relation_fill",
    );
    assert.deepEqual(fill.rows, [
      {
        first_block: BASE,
        last_block: BASE + BLOCKS + 19,
        pending_through: BASE + BLOCKS + 19,
      },
    ]);
    let withSlice = 0;
    for (let at = 20; at < 40; at += 1)
      withSlice += await time(batch(BASE + BLOCKS + at, 1));
    const second = new Client({
      connectionString: url,
      connectionTimeoutMillis: 5000,
    });
    await second.connect();
    try {
      await Promise.all([
        (async () => {
          for (let at = 40; at < 100; at += 2)
            await client.query(batch(BASE + BLOCKS + at, 1));
        })(),
        (async () => {
          for (let at = 41; at < 100; at += 2)
            await second.query(batch(BASE + BLOCKS + at, 1));
        })(),
        (async () => {
          // The backfill, below the window, into a chunk of its own.
          for (let at = 1; at <= 60; at += 1)
            await second.query(batch(BASE - at * 10, 1));
        })(),
      ]);
    } finally {
      await second.end();
    }
    let slices = 0;
    let sliceMs = 0;
    for (;;) {
      const pending = await client.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM state.relation_fill WHERE pending_through >= first_block",
      );
      if (pending.rows[0]!.n === 0) break;
      sliceMs += await time("SELECT state.fill_relations()");
      slices += 1;
      assert.ok(slices < 400, "the fill does not finish");
    }
    let derived = 0;
    for (let at = 100; at < 120; at += 1)
      derived += await time(batch(BASE + BLOCKS + at, 1));
    measured.writer = {
      ...(measured.writer as object),
      ms_per_block_with_trigger_and_slice: withSlice / 20,
      ms_per_block_with_trigger: derived / 20,
    };
    measured.fill = {
      slices,
      ms_per_slice: slices === 0 ? 0 : sliceMs / slices,
    };
    const matched = await derivedMatchesRows();
    measured.derived = matched;
    assert.equal(matched.misses, 0);
    assert.equal(matched.relations, matched.relation_rows);
    assert.equal(matched.keyless, 0);
    assert.equal(matched.multisig_detailed, matched.relation_rows / 2);
    assert.equal(matched.admin_actions, matched.sudo_rows);
    assert.ok(
      matched.relations > 6000,
      "every chunk, compressed or not, was derived",
    );
  });

  it("states its coverage once the fill is done", async () => {
    await client.query(
      `UPDATE chain.coverage SET complete_from = ${BASE - 600}, complete_through = ${BASE + BLOCKS + 119}
       WHERE network_id = 'finney'`,
    );
    const { rows } = await client.query(
      "SELECT complete_from::int, complete_through::int, derived FROM state.relation_coverage",
    );
    assert.deepEqual(rows, [
      {
        complete_from: BASE - 600,
        complete_through: BASE + BLOCKS + 119,
        derived: true,
      },
    ]);
  });
});
