// The chain core on TimescaleDB itself (ADR 0033): the engine the fleet runs,
// in a disposable CI container, so what the columnstore does with a lookup is
// measured rather than assumed.
//
// A synthetic chain shaped like finney's head (14 extrinsics a block, 8 of
// them signed by about 1,800 accounts a thousand blocks, 47 calls) fills 12
// chunks; the oldest 10 are compressed as chain.compress_covered_chunks would.
// Each lookup the API serves (a rare signer's extrinsics, a rare call's, an
// extrinsic by hash) runs both ways: the Bloom walk over the columnstore, and
// migration 0064's keys. Both must return the same rows, and the keys must
// touch a small fraction of the pages the walk does. The run prints one
// `chain-core-keys:` line with what it measured: bytes per extrinsic, the
// writer's cost with and without the trigger, 0065's fill rate, how the
// Bloom filters are stored, and the pages each lookup touched.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { Client } from "pg";
import {
  chainCoreExtrinsicKeys,
  chainCoreExtrinsicRows,
  CHAIN_CORE_EXTRINSIC_HASH_KEYS,
  CHAIN_CORE_ROW_CLUSTER_BLOCKS,
  type ChainCoreExtrinsicFeed,
} from "../src/chain-core-read.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";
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

const BASE = 9_000_000;
/** A tenth of the fleet's 50,400-block chunk, so 12 chunks load in CI. */
const CHUNK = 5040;
const CHUNKS = 12;
const BLOCKS = CHUNK * CHUNKS;
const PER_BLOCK = 14;
const RARE_SIGNER = 52_001;
const RARE_CALL = 47;
const RARE_SIGNER_BLOCKS = [BASE + 100, BASE + BLOCKS / 2, BASE + BLOCKS - 100];
const COLUMNS =
  "block_number, extrinsic_index, extrinsic_hash, signer, call_module, call_function";

const measured: Record<string, unknown> = {};

/** One writer batch: `count` blocks from `first`, 14 extrinsics each. The
 * signer and call of each position follow finney's head mix. */
function batch(first: number, count: number): string {
  const h = (salt: string) =>
    `abs(('x' || substr(md5(b::text || ':' || i || '${salt}'), 1, 8))::bit(32)::int)`;
  return `
    INSERT INTO chain.extrinsics (network_id, block_number, extrinsic_index,
      extrinsic_hash, signer, call, success, fee_rao, tip_rao, args)
    SELECT 'finney', b, i,
      decode(md5(b || ':' || i) || md5(i || ':' || b), 'hex'),
      CASE WHEN i < 6 THEN NULL
        WHEN i = 13 AND b IN (${RARE_SIGNER_BLOCKS.join(", ")}) THEN ${RARE_SIGNER}
        WHEN i = 13 THEN 1501 + ${h("t")} % 50000
        ELSE 1 + ${h("s")} % 1500 END,
      CASE WHEN i = 0 THEN 1 WHEN i <= 4 THEN 2 WHEN i = 5 THEN 3
        WHEN i <= 8 THEN 4 WHEN i <= 10 THEN 5 WHEN i = 11 THEN 6
        WHEN i = 13 AND b % 2000 = 777 THEN ${RARE_CALL}
        ELSE 7 + ${h("c")} % 40 END,
      b % 50 <> 0, 100000, 0,
      jsonb_build_array(b % 128, i, md5(b::text))
    FROM generate_series(${first}, ${first + count - 1}) b,
      generate_series(0, ${PER_BLOCK - 1}) i
    ON CONFLICT DO NOTHING`;
}

async function time(sql: string): Promise<number> {
  const started = process.hrtime.bigint();
  await client.query(sql);
  return Number(process.hrtime.bigint() - started) / 1e6;
}

/** Pages one statement touched (shared hit + read), and its time. */
async function cost(
  sql: string,
  params: unknown[] = [],
): Promise<{ pages: number; ms: number }> {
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
  };
}

// Sub-millisecond execution times are sensitive to a single scheduling pause.
// Warm both shapes by checking their results first, then alternate which runs
// first. Compare the median full page in each shape, including every probe.
async function pageCosts(
  render: ReturnType<typeof chainCoreExtrinsicRows>,
  keys: [number, number][],
) {
  const probes = keys.map((key) =>
    chainCoreExtrinsicRows(COLUMNS, "finney", [key]),
  );
  const read = async (queries: (typeof render)[]) => {
    const rows: unknown[] = [];
    for (const { sql, params } of queries) {
      const result = await client.query(toPositionalPlaceholders(sql), params);
      rows.push(...result.rows);
    }
    return rows;
  };
  assert.deepEqual(await read([render]), await read(probes));

  const measure = async (queries: (typeof render)[]) => {
    let ms = 0;
    let pages = 0;
    for (const { sql, params } of queries) {
      const spent = await cost(sql, params);
      ms += spent.ms;
      pages += spent.pages;
    }
    return { ms, pages };
  };
  const together = [];
  const apart = [];
  for (let round = 0; round < 7; round++) {
    if (round % 2 === 0) together.push(await measure([render]));
    apart.push(await measure(probes));
    if (round % 2 === 1) together.push(await measure([render]));
  }
  const median = (samples: { ms: number; pages: number }[]) =>
    samples.sort((a, b) => a.ms - b.ms)[Math.floor(samples.length / 2)]!;
  return { together: median(together), apart: median(apart) };
}

/** One statement's plan with its buffers, printed whole for the run's log
 * and returned for assertions on its shape. */
async function plan(name: string, sql: string, params: unknown[] = []) {
  const { rows } = await client.query<{ "QUERY PLAN": string }>(
    `EXPLAIN (ANALYZE, BUFFERS, COSTS OFF, TIMING OFF) ${toPositionalPlaceholders(sql)}`,
    params,
  );
  let text = "";
  for (const row of rows) {
    text += `${row["QUERY PLAN"]}\n`;
    console.log(`chain-core-plan ${name}: ${row["QUERY PLAN"]}`);
  }
  return text;
}

/** One statement's plan text, for an assertion on its shape. */
async function planText(sql: string, params: unknown[] = []) {
  const { rows } = await client.query<{ "QUERY PLAN": string }>(
    `EXPLAIN (ANALYZE, BUFFERS, COSTS OFF, TIMING OFF) ${toPositionalPlaceholders(sql)}`,
    params,
  );
  return rows.map((row) => row["QUERY PLAN"]).join("\n");
}

/** The API's own read of a page's keys, every statement costed as it runs. */
async function keysCosted(feed: ChainCoreExtrinsicFeed) {
  let pages = 0;
  let ms = 0;
  let statements = 0;
  const spent: { pages: number; sql: string; params: unknown[] }[] = [];
  const keys = await chainCoreExtrinsicKeys(
    {
      query: async <Row>(text: string, values: unknown[] = []) => {
        const one = await cost(text, values);
        pages += one.pages;
        ms += one.ms;
        statements += 1;
        spent.push({ pages: one.pages, sql: text, params: values });
        return (await client.query(toPositionalPlaceholders(text), values))
          .rows as Row[];
      },
    },
    feed,
  );
  const costliest = spent.sort((a, b) => b.pages - a.pages)[0];
  return { keys, pages, ms, statements, costliest };
}

const keyList = (
  rows: { block_number: unknown; extrinsic_index: unknown }[],
): [number, number][] =>
  rows.map((row) => [Number(row.block_number), Number(row.extrinsic_index)]);

describe("the chain core's extrinsic keys on TimescaleDB", () => {
  before(async () => {
    await client.connect();
    await client.query("CREATE EXTENSION IF NOT EXISTS timescaledb");
    for (const name of [
      "0057_chain_core.sql",
      "0058_chain_core_reads.sql",
      "0059_chain_core_block_time.sql",
      "0063_chain_core_columnstore.sql",
      "0064_chain_core_extrinsic_keys.sql",
      "0067_chain_core_block_headers.sql",
      "0140_chain_accounts_cover_ss58.sql",
    ])
      await client.query(migration(name));
    await client.query(
      `SELECT set_chunk_time_interval('chain.extrinsics', ${CHUNK})`,
    );
    await client.query(`
      INSERT INTO chain.accounts (public_key, ss58, first_network_id, first_block)
      SELECT decode(lpad(to_hex(g), 64, '0'), 'hex'),
        '5' || translate(lpad(g::text, 47, 'A'), '0', 'z'), 'finney', ${BASE}
      FROM generate_series(1, ${RARE_SIGNER}) g;
      INSERT INTO chain.calls (pallet, name) VALUES
        ('Timestamp', 'set'), ('Drand', 'write_pulse'), ('MevShield', 'announce_next_key'),
        ('SubtensorModule', 'commit_timelocked_mechanism_weights'),
        ('Commitments', 'set_commitment'), ('SubtensorModule', 'set_mechanism_weights');
      INSERT INTO chain.calls (pallet, name)
      SELECT 'Misc', 'call_' || g FROM generate_series(7, 46) g;
      INSERT INTO chain.calls (pallet, name) VALUES ('AdminUtils', 'sudo_set_tempo');
      INSERT INTO chain.blocks (network_id, block_number, block_hash, spec_version,
        produced_at, extrinsic_count, event_count, fee_rao, tip_rao, observed_at)
      SELECT 'finney', b, decode(lpad(to_hex(b), 64, '0'), 'hex'), 497,
        to_timestamp(1795000000 + (b - ${BASE}) * 12), ${PER_BLOCK}, 0, 0, 0, now()
      FROM generate_series(${BASE}, ${BASE + BLOCKS - 1}) b;`);
    // The covering index answers index-only once the visibility map is
    // current, and the fixture's inserts leave it unset.
    await client.query("VACUUM (ANALYZE) chain.accounts");
    // Chunks 0..9 as the writer sends them, 500 blocks a statement, with the
    // trigger; chunk 10 without it and chunk 11 with it, each timed whole.
    for (let at = 0; at < CHUNK * 10; at += 500)
      await client.query(batch(BASE + at, 500));
    await client.query(
      "ALTER TABLE chain.extrinsics DISABLE TRIGGER index_extrinsics",
    );
    let bare = 0;
    for (let at = CHUNK * 10; at < CHUNK * 11; at += 504)
      bare += await time(batch(BASE + at, 504));
    await client.query(
      "ALTER TABLE chain.extrinsics ENABLE TRIGGER index_extrinsics",
    );
    let keyed = 0;
    for (let at = CHUNK * 11; at < CHUNK * 12; at += 504)
      keyed += await time(batch(BASE + at, 504));
    const rows = CHUNK * PER_BLOCK;
    measured.writer = {
      us_per_extrinsic_without_trigger: (bare * 1000) / rows,
      us_per_extrinsic_with_trigger: (keyed * 1000) / rows,
    };
    // The oldest ten chunks into the columnstore, as compress_covered_chunks
    // moves every chunk two behind the newest.
    await client.query(`
      SELECT compress_chunk(c, true) FROM (
        SELECT c FROM show_chunks('chain.extrinsics') c ORDER BY 1 LIMIT 10) s`);
    await client.query("ANALYZE");
    // 0065 from empty, over the compressed and the open chunks.
    await client.query(
      "TRUNCATE chain.extrinsic_signers, chain.extrinsic_hashes, chain.extrinsic_call_spans",
    );
    const fill = await time(
      migration("0065_chain_core_extrinsic_keys_fill.sql"),
    );
    measured.fill = {
      ms: fill,
      extrinsics_per_second: (BLOCKS * PER_BLOCK) / (fill / 1000),
    };
    await client.query("ANALYZE");
  });

  after(async () => {
    console.log(`chain-core-keys: ${JSON.stringify(measured)}`);
    await client.end();
  });

  it("keeps every extrinsic's keys, the compressed chunks' included", async () => {
    const { rows } = await client.query<Record<string, number>>(`
      SELECT (SELECT count(*)::int FROM chain.extrinsics WHERE signer IS NOT NULL) AS signed,
        (SELECT count(*)::int FROM chain.extrinsic_signers) AS signer_keys,
        (SELECT count(*)::int FROM chain.extrinsics) AS extrinsics,
        (SELECT count(*)::int FROM chain.extrinsic_hashes) AS hash_keys,
        (SELECT count(DISTINCT (call, block_number / 100))::int FROM chain.extrinsics) AS spans,
        (SELECT count(*)::int FROM chain.extrinsic_call_spans) AS span_keys`);
    const counts = rows[0]!;
    assert.equal(counts.signer_keys, counts.signed);
    assert.equal(counts.hash_keys, counts.extrinsics);
    assert.equal(counts.span_keys, counts.spans);
    assert.equal(counts.extrinsics, BLOCKS * PER_BLOCK);
    // An insert landing in a compressed chunk writes its keys too.
    await client.query(`
      INSERT INTO chain.extrinsics (network_id, block_number, extrinsic_index,
        extrinsic_hash, signer, call, success)
      VALUES ('finney', ${BASE + 7}, 99, decode(repeat('ee', 32), 'hex'), ${RARE_SIGNER - 1}, ${RARE_CALL}, true)`);
    const late = await client.query<{ n: number }>(`
      SELECT count(*)::int AS n FROM chain.extrinsic_signers
      WHERE signer = ${RARE_SIGNER - 1} AND block_number = ${BASE + 7} AND extrinsic_index = 99`);
    assert.equal(late.rows[0]!.n, 1);
    await client.query(
      `DELETE FROM chain.extrinsics WHERE block_number = ${BASE + 7} AND extrinsic_index = 99`,
    );
    await client.query(
      `DELETE FROM chain.extrinsic_signers WHERE block_number = ${BASE + 7} AND extrinsic_index = 99`,
    );
    await client.query(
      `DELETE FROM chain.extrinsic_hashes WHERE block_number = ${BASE + 7} AND extrinsic_index = 99`,
    );
  });

  it("measures what the keys cost beside the columnstore", async () => {
    const { rows } = await client.query<Record<string, number>>(`
      SELECT (SELECT sum(after_compression_total_bytes)::bigint FROM chunk_columnstore_stats('chain.extrinsics')) AS compressed,
        (SELECT count(*) FROM chain.extrinsics) AS extrinsics,
        (SELECT count(*) FROM chain.extrinsics WHERE signer IS NOT NULL) AS signed,
        pg_total_relation_size('chain.extrinsic_signers') AS signers,
        pg_total_relation_size('chain.extrinsic_hashes') AS hashes,
        pg_total_relation_size('chain.extrinsic_call_spans') AS spans,
        (SELECT count(*) FROM chain.extrinsic_call_spans) AS span_rows`);
    const r = Object.fromEntries(
      Object.entries(rows[0]!).map(([key, value]) => [key, Number(value)]),
    );
    const compressedRows = CHUNK * 10 * PER_BLOCK;
    measured.bytes = {
      columnstore_per_extrinsic: r.compressed! / compressedRows,
      signer_keys_per_signed_extrinsic: r.signers! / r.signed!,
      hash_keys_per_extrinsic: r.hashes! / r.extrinsics!,
      call_spans_total: r.spans,
      call_span_rows: r.span_rows,
      keys_per_extrinsic: (r.signers! + r.hashes! + r.spans!) / r.extrinsics!,
    };
    // How each Bloom filter is stored on a compressed chunk.
    const table = (
      await client.query<{ name: string }>(`
        SELECT format('%I.%I', n.nspname, c.relname) AS name
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE c.relkind = 'r'
          AND c.relname LIKE '%\\_chunk\\_compressed'
          AND EXISTS (SELECT FROM pg_attribute a WHERE a.attrelid = c.oid
            AND a.attname LIKE '%bloom%signer%')
        ORDER BY c.oid LIMIT 1`)
    ).rows[0]!.name;
    const blooms = (
      await client.query<{ attname: string; attstorage: string }>(
        `SELECT attname, attstorage FROM pg_attribute
         WHERE attrelid = $1::regclass AND attname LIKE '%bloom%' AND NOT attisdropped`,
        [table],
      )
    ).rows;
    assert.ok(blooms.length >= 3, `Bloom columns on ${table}`);
    const stored: Record<string, unknown> = {};
    for (const { attname, attstorage } of blooms) {
      const column = `"${attname.replace(/"/g, '""')}"`;
      const { rows: held } = await client.query<Record<string, number>>(
        `SELECT count(*)::int AS batches,
           count(*) FILTER (WHERE pg_column_toast_chunk_id(${column}) IS NOT NULL)::int AS out_of_line,
           avg(pg_column_size(${column}))::int AS bytes
         FROM ${table}`,
      );
      stored[attname] = { storage: attstorage, ...held[0] };
    }
    measured.blooms = stored;
  });

  it("answers a rare signer from its keys, touching a fraction of the walk's pages", async () => {
    const walk = await cost(
      "SELECT x.block_number, x.extrinsic_index FROM chain.extrinsics x " +
        `WHERE x.network_id = 'finney' AND x.signer = ${RARE_SIGNER} ` +
        "ORDER BY x.block_number DESC, x.extrinsic_index DESC LIMIT 25",
    );
    const walked = keyList(
      (
        await client.query(
          "SELECT block_number, extrinsic_index FROM chain.extrinsics " +
            `WHERE network_id = 'finney' AND signer = ${RARE_SIGNER} ` +
            "ORDER BY block_number DESC, extrinsic_index DESC LIMIT 25",
        )
      ).rows,
    );
    await plan(
      "signer-walk",
      "SELECT x.block_number, x.extrinsic_index FROM chain.extrinsics x " +
        `WHERE x.network_id = 'finney' AND x.signer = ${RARE_SIGNER} ` +
        "ORDER BY x.block_number DESC, x.extrinsic_index DESC LIMIT 25",
    );
    const ss58 = `5${String(RARE_SIGNER).padStart(47, "A").replace(/0/g, "z")}`;
    const keyed = await keysCosted({
      network: "finney",
      limit: 25,
      signer: ss58,
    });
    assert.deepEqual(keyed.keys, walked);
    assert.deepEqual(
      keyed.keys.map(([block]) => block),
      [...RARE_SIGNER_BLOCKS].reverse(),
    );
    const render = chainCoreExtrinsicRows(COLUMNS, "finney", keyed.keys);
    const rendered = await cost(render.sql, render.params);
    measured.rare_signer = {
      walk,
      keys: { pages: keyed.pages, ms: keyed.ms, statements: keyed.statements },
      render: rendered,
    };
    await plan("signer-render", render.sql, render.params);
    assert.ok(
      (keyed.pages + rendered.pages) * 10 < walk.pages,
      `keys ${keyed.pages} + render ${rendered.pages} pages, walk ${walk.pages}`,
    );
    assert.ok(
      keyed.pages * 10 < walk.pages,
      `keys ${keyed.pages} pages, walk ${walk.pages}`,
    );
  });

  it("renders a burst of nearby keys from one decompression, not one a key (#13723)", async () => {
    // An owner's page: bursts of extrinsics in adjacent blocks, deep in a
    // compressed chunk. One lookup a key decompressed the same batch for
    // every key in it.
    const keys: [number, number][] = [];
    for (const block of [BASE + 303, BASE + 302, BASE + 301, BASE + 300])
      for (const index of [9, 8, 7, 6]) keys.push([block, index]);
    assert.ok(keys[0]![0] - keys.at(-1)![0] <= CHAIN_CORE_ROW_CLUSTER_BLOCKS);
    const render = chainCoreExtrinsicRows(COLUMNS, "finney", keys);
    // The discriminating shape: one lookup for the run, where the old
    // render issued sixteen.
    assert.equal(render.sql.split(" UNION ALL ").length, 1);
    const together = await cost(render.sql, render.params);
    let apart = 0;
    const rows: unknown[] = [];
    for (const key of keys) {
      const one = chainCoreExtrinsicRows(COLUMNS, "finney", [key]);
      apart += (await cost(one.sql, one.params)).pages;
      rows.push(
        ...(await client.query(toPositionalPlaceholders(one.sql), one.params))
          .rows,
      );
    }
    const read = (
      await client.query(toPositionalPlaceholders(render.sql), render.params)
    ).rows;
    assert.deepEqual(read, rows);
    assert.deepEqual(
      read.map((row) => {
        const { block_number, extrinsic_index } = row as Record<
          string,
          unknown
        >;
        return [block_number, extrinsic_index].map(Number);
      }),
      keys,
    );
    measured.burst_render = { together, apart_pages: apart };
    await plan("burst-render", render.sql, render.params);
    // The signer's address is answered from the covering index alone:
    // 0140 holds ss58 beside the identity key, so the lateral's lookup
    // fetches no heap pages.
    assert.match(
      await planText(render.sql, render.params),
      /Index Only Scan using accounts_account_ss58 on accounts a[\s\S]*?Heap Fetches: 0/,
    );
    // Each row's block, account and call lookups cost the same both ways;
    // the batch is what the run reads once instead of sixteen times.
    assert.ok(
      together.pages * 2 < apart,
      `one run ${together.pages} pages, one lookup a key ${apart}`,
    );
    // Keys farther apart than a run stay separate lookups, so a sparse
    // account never opens the chunks between its keys.
    const far = chainCoreExtrinsicRows(COLUMNS, "finney", [
      [BASE + BLOCKS - 100, 13],
      [BASE + 100, 13],
    ]);
    assert.equal(far.sql.split(" UNION ALL ").length, 2);

    // Root calls are sparse across the whole table, not one nearby run. Exact
    // VALUES keys avoid a UNION arm per key while preserving row identity and
    // order; each remains a primary-key lookup.
    const sparseKeys = Array.from(
      { length: 100 },
      (_, index) => [BASE + BLOCKS - 100 - index * 100, 13] as [number, number],
    );
    const sparse = chainCoreExtrinsicRows(COLUMNS, "finney", sparseKeys);
    assert.equal(sparse.sql.split(" UNION ALL ").length, 1);
    const togetherSparse = await cost(sparse.sql, sparse.params);
    const sparseRead = (
      await client.query(toPositionalPlaceholders(sparse.sql), sparse.params)
    ).rows;
    assert.deepEqual(
      sparseRead.map((row) => {
        const { block_number, extrinsic_index } = row as Record<
          string,
          unknown
        >;
        return [block_number, extrinsic_index].map(Number);
      }),
      sparseKeys,
    );
    let apartSparse = 0;
    const expectedSparse: unknown[] = [];
    for (const key of sparseKeys) {
      const one = chainCoreExtrinsicRows(COLUMNS, "finney", [key]);
      apartSparse += (await cost(one.sql, one.params)).pages;
      expectedSparse.push(
        ...(await client.query(toPositionalPlaceholders(one.sql), one.params))
          .rows,
      );
    }
    assert.deepEqual(sparseRead, expectedSparse);
    measured.sparse_render = {
      together: togetherSparse,
      apart_pages: apartSparse,
    };
    const sparsePlan = await plan("sparse-render", sparse.sql, sparse.params);
    // The exact-keys read must stay a key-driven nested loop: the regression
    // this guards (#14213's run) pulled the row render up and hash-joined the
    // key list against a parallel append that decompressed every chunk the
    // keys span. Runtime chunk exclusion is what keeps each key's probe on
    // its own chunk.
    assert.match(sparsePlan, /Custom Scan \(ChunkAppend\) on extrinsics/);
    assert.match(sparsePlan, /Chunks excluded during runtime/);
    assert.doesNotMatch(sparsePlan, /Hash Join/);
    // The exact-VALUES read must never cost more than one lookup a key: it
    // renders the same rows in one statement, so a shared plan can only save
    // the lookups whose values repeat. These keys sit 100 blocks apart in the
    // open chunks, where no two share a heap page, index leaf or compressed
    // batch, so the burst's 2x win has nothing to share into and a 2x bar is
    // invalid for this fixture (#14212).
    assert.ok(
      togetherSparse.pages <= apartSparse,
      `exact sparse keys ${togetherSparse.pages} pages, one lookup a key ${apartSparse}`,
    );
  });

  it("clusters keys across one compressed batch's blocks into one decompression", async () => {
    // A page whose keys spread across the ~70 blocks one compressed batch
    // covers: 16 keys, 4 blocks apart, span 60, inside chunk 1's columnstore.
    // The old 32-block window split this page in two and decompressed the
    // same batch twice; 64 reads it once.
    const keys: [number, number][] = Array.from(
      { length: 16 },
      (_, index) => [BASE + 3060 - index * 4, 0] as [number, number],
    );
    assert.ok(keys[0]![0] - keys.at(-1)![0] <= CHAIN_CORE_ROW_CLUSTER_BLOCKS);
    const render = chainCoreExtrinsicRows(COLUMNS, "finney", keys);
    // The discriminating shape: one lookup for the page, where the old
    // window issued two.
    assert.equal(render.sql.split(" UNION ALL ").length, 1);
    const together = await cost(render.sql, render.params);
    const read = (
      await client.query(toPositionalPlaceholders(render.sql), render.params)
    ).rows;
    let apart = 0;
    const rows: unknown[] = [];
    for (const key of keys) {
      const one = chainCoreExtrinsicRows(COLUMNS, "finney", [key]);
      apart += (await cost(one.sql, one.params)).pages;
      rows.push(
        ...(await client.query(toPositionalPlaceholders(one.sql), one.params))
          .rows,
      );
    }
    assert.deepEqual(read, rows);
    assert.deepEqual(
      read.map((row) => {
        const { block_number, extrinsic_index } = row as Record<
          string,
          unknown
        >;
        return [block_number, extrinsic_index].map(Number);
      }),
      keys,
    );
    measured.batch_render = { together, apart_pages: apart };
    await plan("batch-render", render.sql, render.params);
    // Every key shares the batch its neighbours decompress: one run reads
    // the batch once where a lookup a key read it sixteen times.
    assert.ok(
      together.pages * 2 < apart,
      `one run ${together.pages} pages, one lookup a key ${apart}`,
    );

    // On the open chunks there is no batch to share, and the planner reads
    // the blocks a run spans whatever shape carries the keys: a block range
    // over the span and a disjunct of exact equalities both measured 277
    // pages against 128 for sixteen probes, which never touched the primary
    // key the way a probe a key does. What the run buys here is the
    // statement: one round trip instead of sixteen, so the bar is the wall
    // clock, not the buffer touches.
    const openKeys: [number, number][] = Array.from(
      { length: 16 },
      (_, index) => [BASE + 56260 - index * 4, 0] as [number, number],
    );
    assert.ok(
      openKeys[0]![0] - openKeys.at(-1)![0] <= CHAIN_CORE_ROW_CLUSTER_BLOCKS,
    );
    const openRender = chainCoreExtrinsicRows(COLUMNS, "finney", openKeys);
    assert.equal(openRender.sql.split(" UNION ALL ").length, 1);
    const open = await pageCosts(openRender, openKeys);
    measured.open_render = {
      together: open.together,
      apart_pages: open.apart.pages,
      apart_ms: open.apart.ms,
    };
    await plan("open-render", openRender.sql, openRender.params);
    assert.ok(
      open.together.ms <= open.apart.ms,
      `one run ${open.together.ms} ms, one lookup a key ${open.apart.ms} ms`,
    );

    // The window also decides which shape a page takes: wider runs mean
    // fewer of them, and a page that crosses under the four-run line leaves
    // the exact-VALUES path for run lookups. Ten keys twenty blocks apart
    // span 180: three runs under this window, five — and so the
    // exact-VALUES path — under the old one. Three lookups still beat ten
    // statements, so this bar too is the wall clock.
    const spreadKeys: [number, number][] = Array.from(
      { length: 10 },
      (_, index) => [BASE + 56180 - index * 20, 0] as [number, number],
    );
    const spreadRender = chainCoreExtrinsicRows(COLUMNS, "finney", spreadKeys);
    assert.equal(spreadRender.sql.split(" UNION ALL ").length, 3);
    const spread = await pageCosts(spreadRender, spreadKeys);
    measured.spread_render = {
      together: spread.together,
      apart_pages: spread.apart.pages,
      apart_ms: spread.apart.ms,
    };
    await plan("spread-render", spreadRender.sql, spreadRender.params);
    assert.ok(
      spread.together.ms <= spread.apart.ms,
      `spread runs ${spread.together.ms} ms, one lookup a key ${spread.apart.ms} ms`,
    );
  });

  it("answers a rare call from its spans, touching a fraction of the walk's pages", async () => {
    const walkSql =
      "SELECT x.block_number, x.extrinsic_index FROM chain.extrinsics x " +
      `WHERE x.network_id = 'finney' AND x.call = ANY('{${RARE_CALL}}'::smallint[]) ` +
      "ORDER BY x.block_number DESC, x.extrinsic_index DESC LIMIT 25";
    const walk = await cost(walkSql);
    const walked = keyList((await client.query(walkSql)).rows);
    const keyed = await keysCosted({
      network: "finney",
      limit: 25,
      module: "AdminUtils",
    });
    assert.deepEqual(keyed.keys, walked);
    assert.equal(keyed.keys.length, 25);
    // One span's walk, the unit a rare call's page pays per row it finds.
    const span = Math.floor(keyed.keys[0]![0] / 100);
    const one =
      "SELECT x.block_number, x.extrinsic_index FROM chain.extrinsics x " +
      `WHERE x.network_id = 'finney' AND x.block_number BETWEEN ${span * 100} AND ${span * 100 + 99} ` +
      `AND x.call = ANY('{${RARE_CALL}}'::smallint[]) ` +
      "ORDER BY x.block_number DESC, x.extrinsic_index DESC LIMIT 25";
    measured.rare_call = {
      walk,
      keys: { pages: keyed.pages, ms: keyed.ms, statements: keyed.statements },
      one_span: await cost(one),
      compressed_batches: Number(
        (
          await client.query<{ n: string }>(
            `SELECT sum(c.reltuples)::bigint AS n FROM pg_class c
             JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE c.relname LIKE '%\\_chunk\\_compressed'`,
          )
        ).rows[0]!.n,
      ),
    };
    await plan("call-walk", walkSql);
    await plan("call-one-span", one);
    if (keyed.costliest)
      await plan("call-costliest", keyed.costliest.sql, keyed.costliest.params);
    // A span costs its own batches, whatever the window: on a compressed
    // chunk, one bounded scan. (Buffer touches, not distinct pages: an open
    // chunk's heap revisits the same few pages, which the walk's total counts
    // too, so the two totals are not compared at this test's scale.)
    assert.ok(
      (measured.rare_call as { one_span: { pages: number } }).one_span.pages <=
        100,
    );
    assert.ok(keyed.statements <= 8, `${keyed.statements} statements`);
    // A common call fills from its newest span.
    const common = await keysCosted({
      network: "finney",
      limit: 25,
      module: "SubtensorModule",
    });
    assert.equal(common.keys.length, 25);
    measured.common_call = {
      pages: common.pages,
      ms: common.ms,
      statements: common.statements,
    };
  });

  it("answers a hash from its keys, touching a fraction of the walk's pages", async () => {
    const block = BASE + 1234;
    const hex = (
      await client.query<{ hex: string }>(
        `SELECT encode(extrinsic_hash, 'hex') AS hex FROM chain.extrinsics
         WHERE network_id = 'finney' AND block_number = ${block} AND extrinsic_index = 9`,
      )
    ).rows[0]!.hex;
    const walk = await cost(
      "SELECT block_number, extrinsic_index FROM chain.extrinsics " +
        `WHERE network_id = 'finney' AND extrinsic_hash = decode('${hex}', 'hex') ` +
        "ORDER BY block_number DESC LIMIT 1",
    );
    const keys = await cost(CHAIN_CORE_EXTRINSIC_HASH_KEYS, ["finney", hex]);
    const found = keyList(
      (
        await client.query(
          toPositionalPlaceholders(CHAIN_CORE_EXTRINSIC_HASH_KEYS),
          ["finney", hex],
        )
      ).rows,
    );
    assert.deepEqual(found, [[block, 9]]);
    const render = chainCoreExtrinsicRows(COLUMNS, "finney", found, hex);
    const rendered = await cost(render.sql, render.params);
    measured.hash = { walk, keys, render: rendered };
    await plan("hash-render", render.sql, render.params);
    await plan(
      "hash-walk",
      "SELECT block_number, extrinsic_index FROM chain.extrinsics " +
        `WHERE network_id = 'finney' AND extrinsic_hash = decode('${hex}', 'hex') ` +
        "ORDER BY block_number DESC LIMIT 1",
    );
    assert.ok(
      (keys.pages + rendered.pages) * 10 < walk.pages,
      `keys ${keys.pages} + render ${rendered.pages} pages, walk ${walk.pages}`,
    );
  });
});
