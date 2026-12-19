import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, test } from "vitest";
import {
  CHAIN_CORE_CALL_SPAN,
  CHAIN_CORE_EXTRINSIC_ROW,
  chainCoreExtrinsicKeys,
  chainCoreExtrinsicRows,
  type ChainCoreExtrinsicFeed,
} from "../src/chain-core-read.ts";
import {
  loadExtrinsicHotTier,
  loadExtrinsicsHeadHotTier,
} from "../src/chain-core-detail.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";
import { loadAccountSigningActivity } from "../src/chain-core-signing-activity.ts";
import { loadAccountExtrinsicsColdTier } from "../src/extrinsics-cold-tier.ts";

// Migration 0064's tables, written by its trigger from plain inserts: a rare
// call in one block of each of 70 spans, a busy call in every block, a signer
// with one extrinsic in each tenth span, and two extrinsics sharing one hash.
const BASE = 9_000_000;
const SPANS = 70;
/** Where in its span each AdminUtils call sits. */
const MID = CHAIN_CORE_CALL_SPAN / 2;
const BLOCKS = SPANS * CHAIN_CORE_CALL_SPAN;
const RARE_SIGNER = "5C4hrfjw9DjXZTzV3MwzrrAr9P1MJhSrvWGWqi1eSuyUpnhM";
const BUSY_SIGNER = "5C62Ck4UrFPiBtoCmeSrgF7x9yv9mn38446dhCpsi2mLHiFT";
const SHARED = `0x${"ab".repeat(32)}`;

const migration = (name: string) =>
  readFileSync(
    new URL(`../migrations/postgres/${name}`, import.meta.url),
    "utf8",
  );

let db: PGlite;
const seen: string[] = [];
const store = {
  query: async <Row>(text: string, values: unknown[] = []) => {
    seen.push(text);
    return (await db.query(toPositionalPlaceholders(text), values))
      .rows as Row[];
  },
};
const env = {
  NATIVE_PROJECTIONS: "enabled",
  NATIVE_CHAIN_READ_STORE: { tables: [], store },
};

beforeAll(async () => {
  db = new PGlite();
  for (const name of [
    "0057_chain_core.sql",
    "0058_chain_core_reads.sql",
    "0059_chain_core_block_time.sql",
    "0064_chain_core_extrinsic_keys.sql",
  ])
    await db.exec(migration(name));
  await db.exec(`
    SELECT chain.ensure_partitions('finney', ${BASE}, ${BASE + BLOCKS});
    INSERT INTO chain.accounts (public_key, ss58, first_network_id, first_block) VALUES
      (decode(repeat('01', 32), 'hex'), '${RARE_SIGNER}', 'finney', ${BASE}),
      (decode(repeat('02', 32), 'hex'), '${BUSY_SIGNER}', 'finney', ${BASE});
    INSERT INTO chain.calls (pallet, name) VALUES
      ('Timestamp', 'set'), ('AdminUtils', 'sudo_set_tempo'),
      ('AdminUtils', 'sudo_set_kappa'), ('Sudo', 'sudo');
    INSERT INTO chain.blocks (network_id, block_number, block_hash, spec_version,
      produced_at, extrinsic_count, event_count, fee_rao, tip_rao, observed_at)
    SELECT 'finney', ${BASE} + g, decode(lpad(to_hex(${BASE} + g), 64, '0'), 'hex'), 497,
      to_timestamp(1795000000 + g * 12), 2, 0, 0, 0, now()
    FROM generate_series(0, ${BLOCKS - 1}) g;`);
  // Two statements, as two writer batches: the trigger reads each one's rows.
  for (const [from, to] of [
    [0, BLOCKS / 2 - 1],
    [BLOCKS / 2, BLOCKS - 1],
  ])
    await db.exec(`
      INSERT INTO chain.extrinsics (network_id, block_number, extrinsic_index,
        extrinsic_hash, signer, call, success)
      SELECT 'finney', ${BASE} + g, 0,
        CASE WHEN g IN (10, 20) THEN decode('${SHARED.slice(2)}', 'hex')
          ELSE decode(md5(g::text) || md5(g::text), 'hex') END,
        NULL, (SELECT call FROM chain.calls WHERE pallet = 'Timestamp'), true
      FROM generate_series(${from}, ${to}) g
      UNION ALL
      SELECT 'finney', ${BASE} + g, 1, decode(md5('x' || g) || md5('x' || g), 'hex'),
        (SELECT account FROM chain.accounts WHERE ss58 =
          CASE WHEN g % ${CHAIN_CORE_CALL_SPAN * 10} = ${MID} THEN '${RARE_SIGNER}' ELSE '${BUSY_SIGNER}' END),
        (SELECT call FROM chain.calls WHERE pallet = 'AdminUtils' AND name =
          CASE WHEN (g / ${CHAIN_CORE_CALL_SPAN}) % 2 = 0 THEN 'sudo_set_tempo' ELSE 'sudo_set_kappa' END),
        g % 3 <> 0
      FROM generate_series(${from}, ${to}) g WHERE g % ${CHAIN_CORE_CALL_SPAN} = ${MID}
      ON CONFLICT DO NOTHING`);
});

afterAll(async () => {
  await db.close();
});

const feed = (
  filters: Partial<ChainCoreExtrinsicFeed>,
): ChainCoreExtrinsicFeed => ({ network: "finney", limit: 25, ...filters });
const blocks = (keys: readonly (readonly [number, number])[]) =>
  keys.map(([block]) => block);
const rareBlocks = (count: number) =>
  Array.from(
    { length: count },
    (_, i) => BASE + (SPANS - 1 - i) * CHAIN_CORE_CALL_SPAN + MID,
  );

test("the account card counts only the requested signer in certified coverage", async () => {
  const floor = BASE + 1_000;
  const head = BASE + 5_000;
  await db.query(
    `INSERT INTO chain.coverage (network_id, family, complete_from, complete_through)
     SELECT 'finney', family, $1, $2
     FROM unnest(ARRAY['extrinsics', 'events', 'account_events']) AS families(family)`,
    [floor, head],
  );
  try {
    seen.length = 0;
    const activity = await loadAccountSigningActivity(env, RARE_SIGNER);
    assert.equal(seen.length, 1);
    assert.match(seen[0]!, /FROM chain\.extrinsic_signers s/);
    assert.doesNotMatch(seen[0]!, /FROM chain\.extrinsics\b/);

    const page = await loadAccountExtrinsicsColdTier(env, RARE_SIGNER, {
      limit: 25,
      blockStart: floor,
      blockEnd: head,
    });
    assert.equal(page?.extrinsics.length, 4);
    assert.equal(activity?.tx_count, page?.extrinsics.length);
    assert.equal(activity?.last_tx_block, page?.extrinsics[0]?.block_number);
    assert.equal(activity?.last_tx_at, page?.extrinsics[0]?.observed_at);
    assert.equal(activity?.indexed_from_block, floor);
    assert.equal(activity?.indexed_through_block, head);
    assert.equal(activity?.tx_count_capped, false);

    const quiet = await loadAccountSigningActivity(
      env,
      "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5",
    );
    assert.equal(quiet?.tx_count, 0);
    assert.equal(quiet?.last_tx_block, null);
    assert.equal(quiet?.last_tx_at, null);
    assert.equal(quiet?.modules_called_capped, false);
  } finally {
    await db.query("DELETE FROM chain.coverage WHERE network_id = 'finney'");
  }
});

test("the trigger writes every inserted extrinsic's keys, and 0065 rebuilds the same tables", async () => {
  const counts = async () =>
    (
      await db.query<{ signers: number; hashes: number; spans: number }>(
        `SELECT (SELECT count(*)::int FROM chain.extrinsic_signers) AS signers,
           (SELECT count(*)::int FROM chain.extrinsic_hashes) AS hashes,
           (SELECT count(*)::int FROM chain.extrinsic_call_spans) AS spans`,
      )
    ).rows[0];
  const before = await counts();
  // One signed AdminUtils call per span; a Timestamp in every block, two of
  // them sharing one hash; each call's spans (Timestamp in all 70, each
  // AdminUtils call in the 35 spans of its parity).
  assert.deepEqual(before, {
    signers: SPANS,
    hashes: BLOCKS + SPANS,
    spans: SPANS + SPANS,
  });
  const snapshot = async () =>
    (
      await db.query(
        "SELECT * FROM chain.extrinsic_signers ORDER BY 1, 2, 3, 4",
      )
    ).rows;
  const signers = await snapshot();
  await db.exec(
    "TRUNCATE chain.extrinsic_signers, chain.extrinsic_hashes, chain.extrinsic_call_spans",
  );
  await db.exec(migration("0065_chain_core_extrinsic_keys_fill.sql"));
  assert.deepEqual(await counts(), before);
  assert.deepEqual(await snapshot(), signers);
});

test("a rare call's page walks only the spans that hold it, newest first, past one span read", async () => {
  seen.length = 0;
  const keys = await chainCoreExtrinsicKeys(
    store,
    feed({ module: "AdminUtils", callFunction: "sudo_set_tempo" }),
  );
  // Every other span holds sudo_set_tempo (the even ones).
  const even = rareBlocks(SPANS).filter(
    (block) => ((block - BASE - MID) / CHAIN_CORE_CALL_SPAN) % 2 === 0,
  );
  assert.deepEqual(blocks(keys), even.slice(0, 25));
  // One id read, one span read and five growing span groups (1+2+4+8+16).
  assert.equal(
    seen.filter((sql) => /extrinsic_call_spans/.test(sql)).length,
    1,
  );
  assert.equal(
    seen.filter((sql) => /FROM chain\.extrinsics x/.test(sql)).length,
    5,
  );
  // A pallet's calls together: one per span, and more spans than one span
  // read holds, so the walk reads on below the first 64.
  seen.length = 0;
  const pallet = await chainCoreExtrinsicKeys(
    store,
    feed({ module: "AdminUtils", limit: 70 }),
  );
  assert.deepEqual(blocks(pallet), rareBlocks(SPANS));
  assert.equal(
    seen.filter((sql) => /extrinsic_call_spans/.test(sql)).length,
    2,
  );
});

test("a call page keeps the feed's window, cursor and outcome, and a common call fills from one span", async () => {
  const windowed = await chainCoreExtrinsicKeys(
    store,
    feed({
      module: "AdminUtils",
      blockStart: BASE + 10 * CHAIN_CORE_CALL_SPAN,
      blockEnd: BASE + 12 * CHAIN_CORE_CALL_SPAN + MID - 1,
    }),
  );
  assert.deepEqual(blocks(windowed), [
    BASE + 11 * CHAIN_CORE_CALL_SPAN + MID,
    BASE + 10 * CHAIN_CORE_CALL_SPAN + MID,
  ]);
  const after = await chainCoreExtrinsicKeys(
    store,
    feed({ module: "AdminUtils", limit: 2, cursor: [rareBlocks(1)[0]!, 1] }),
  );
  assert.deepEqual(blocks(after), rareBlocks(3).slice(1));
  const failed = await chainCoreExtrinsicKeys(
    store,
    feed({ module: "AdminUtils", success: false, limit: 3 }),
  );
  for (const [block] of failed)
    assert.equal((block - BASE) % 3, 0, `block ${block} failed`);
  assert.equal(
    (
      await chainCoreExtrinsicKeys(
        store,
        feed({ module: "AdminUtils", block: rareBlocks(1)[0]! }),
      )
    ).length,
    1,
  );
  seen.length = 0;
  const common = await chainCoreExtrinsicKeys(
    store,
    feed({ module: "Timestamp" }),
  );
  assert.equal(common.length, 25);
  assert.equal(common[0]![0], BASE + BLOCKS - 1);
  assert.equal(
    seen.filter((sql) => /FROM chain\.extrinsics x/.test(sql)).length,
    1,
  );
  // A call the core never decoded reads no span.
  seen.length = 0;
  assert.deepEqual(
    await chainCoreExtrinsicKeys(store, feed({ module: "Sudo" })),
    [],
  );
  assert.equal(
    seen.filter((sql) => /FROM chain\.extrinsics x/.test(sql)).length,
    0,
  );
});

test("a signer's page is its own keys, with any call or outcome checked on each row", async () => {
  seen.length = 0;
  const rare = await chainCoreExtrinsicKeys(
    store,
    feed({ signer: RARE_SIGNER }),
  );
  assert.deepEqual(
    blocks(rare),
    Array.from(
      { length: SPANS / 10 },
      (_, i) => BASE + (SPANS / 10 - 1 - i) * 10 * CHAIN_CORE_CALL_SPAN + MID,
    ),
  );
  assert.ok(seen.every((sql) => !/FROM chain\.extrinsics x/.test(sql)));
  const busy = await chainCoreExtrinsicKeys(
    store,
    feed({
      signer: BUSY_SIGNER,
      callFunction: "sudo_set_kappa",
      success: true,
      cursor: [rareBlocks(1)[0]!, 0],
      limit: 3,
    }),
  );
  for (const [block] of busy) {
    const span = (block - BASE - MID) / CHAIN_CORE_CALL_SPAN;
    assert.equal(span % 2, 1);
    assert.notEqual((block - BASE) % 3, 0);
    assert.notEqual(span % 10, 0);
  }
  assert.equal(busy.length, 3);
  const timed = await chainCoreExtrinsicKeys(
    store,
    feed({
      signer: RARE_SIGNER,
      floorObservedAt: (1795000000 + 20 * CHAIN_CORE_CALL_SPAN * 12) * 1000,
      ceilingObservedAt: (1795000000 + 40 * CHAIN_CORE_CALL_SPAN * 12) * 1000,
    }),
  );
  assert.deepEqual(blocks(timed), [
    BASE + 30 * CHAIN_CORE_CALL_SPAN + MID,
    BASE + 20 * CHAIN_CORE_CALL_SPAN + MID,
  ]);
});

test("the hot tier's account page and hash lookup read the keys", async () => {
  const page = await loadExtrinsicsHeadHotTier(env, {
    limit: 2,
    ceilingObservedAt: null,
    signer: RARE_SIGNER,
  });
  assert.deepEqual(
    page?.map((row) => [Number(row.block_number), row.signer]),
    [
      [BASE + 60 * CHAIN_CORE_CALL_SPAN + MID, RARE_SIGNER],
      [BASE + 50 * CHAIN_CORE_CALL_SPAN + MID, RARE_SIGNER],
    ],
  );
  const hashOf = (
    await db.query<{ hash: string }>(
      `SELECT '0x' || encode(extrinsic_hash, 'hex') AS hash FROM chain.extrinsics
       WHERE block_number = ${BASE + 33} AND extrinsic_index = 0`,
    )
  ).rows[0]!.hash;
  const found = (await loadExtrinsicHotTier(env, hashOf)) as {
    extrinsic: { block_number: number; extrinsic_index: number } | null;
  } | null;
  assert.equal(Number(found?.extrinsic?.block_number), BASE + 33);
  // Two extrinsics with one hash: the newest holder.
  const shared = (await loadExtrinsicHotTier(env, SHARED)) as {
    extrinsic: { block_number: number } | null;
  } | null;
  assert.equal(Number(shared?.extrinsic?.block_number), BASE + 20);
  // Same first 8 bytes, another hash: the row's own hash refuses it.
  const lookalike = `${hashOf.slice(0, 18)}${"0".repeat(48)}`;
  assert.equal(await loadExtrinsicHotTier(env, lookalike), null);
  assert.equal(await loadExtrinsicHotTier(env, `0x${"cd".repeat(32)}`), null);
});

test("a rendered row is the view's row, column for column", async () => {
  const range = `BETWEEN ${BASE} AND ${BASE + 15 * CHAIN_CORE_CALL_SPAN}`;
  const view = await db.query(
    `SELECT * FROM chain.extrinsic_rows WHERE network_id = 'finney' AND block_number ${range} ` +
      "ORDER BY block_number, extrinsic_index",
  );
  const rendered = await db.query(
    `SELECT * FROM (${CHAIN_CORE_EXTRINSIC_ROW} WHERE x.network_id = 'finney' ` +
      `AND x.block_number ${range}) r ORDER BY block_number, extrinsic_index`,
  );
  assert.deepEqual(
    rendered.fields.map((field) => [field.name, field.dataTypeID]),
    view.fields.map((field) => [field.name, field.dataTypeID]),
  );
  // A Timestamp in every block of 15 spans and the next block, and the
  // AdminUtils call in the middle of each of the 15 spans.
  assert.equal(view.rows.length, 15 * CHAIN_CORE_CALL_SPAN + 1 + 15);
  assert.deepEqual(rendered.rows, view.rows);
});

test("sparse exact-key rows and nearby burst reads agree (#14212)", async () => {
  // Six runs -- a burst of adjacent blocks and five lone keys far apart --
  // take the sparse exact-VALUES path, whose key relation once exposed a
  // block_number beside the row's and failed the unqualified projection as
  // ambiguous. The burst reads through its one-range lookup, the lone keys
  // one lookup each; every path renders the same rows.
  const columns =
    "block_number, extrinsic_index, extrinsic_hash, signer, call_module, call_function";
  const burst: [number, number][] = [
    [BASE + 303, 0],
    [BASE + 302, 0],
    [BASE + 301, 0],
    [BASE + 300, 0],
  ];
  const lone: [number, number][] = [
    [BASE + 1000, 0],
    [BASE + 2500, 0],
    [BASE + 4000, 0],
    [BASE + 5500, 0],
    [BASE + 6900, 0],
  ];
  const keys = [...burst, ...lone];
  const sparse = chainCoreExtrinsicRows(columns, "finney", keys);
  // The discriminating shape: exact VALUES keys, no UNION arm.
  assert.match(sparse.sql, /FROM \(VALUES /);
  assert.equal(sparse.sql.split(" UNION ALL ").length, 1);
  const rendered = await db.query(
    toPositionalPlaceholders(sparse.sql),
    sparse.params,
  );
  const apart: Record<string, unknown>[] = [];
  const together = chainCoreExtrinsicRows(columns, "finney", burst);
  apart.push(
    ...(
      await db.query<Record<string, unknown>>(
        toPositionalPlaceholders(together.sql),
        together.params,
      )
    ).rows,
  );
  for (const key of lone) {
    const one = chainCoreExtrinsicRows(columns, "finney", [key]);
    apart.push(
      ...(
        await db.query<Record<string, unknown>>(
          toPositionalPlaceholders(one.sql),
          one.params,
        )
      ).rows,
    );
  }
  apart.sort(
    (a, b) =>
      Number(b.block_number) - Number(a.block_number) ||
      Number(b.extrinsic_index) - Number(a.extrinsic_index),
  );
  assert.deepEqual(
    rendered.rows.map((row) => {
      const { block_number, extrinsic_index } = row as Record<string, unknown>;
      return [block_number, extrinsic_index].map(Number);
    }),
    [...keys].sort((a, b) => b[0] - a[0] || b[1] - a[1]),
  );
  assert.deepEqual(rendered.rows, apart);
});
