// The day-bucketed extrinsic lanes' windows from the chain core's day rollups
// (migration 0119, src/chain-core-extrinsic-days.ts): the trigger and the
// fill keep chain.extrinsic_days and chain.extrinsic_signer_days, and a
// window's answer is the lanes' own statements' over the derived extrinsics
// table, with only its partial first day read from the rows.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, describe, test } from "vitest";
import { chainCoreProjectionReader } from "../src/chain-core-projection.ts";
import { loadChainCoreExtrinsicDays } from "../src/chain-core-extrinsic-days.ts";
import { resetModuleState } from "../src/module-state-registry.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";

afterEach(() => resetModuleState());

const DAY = 86_400_000;
/** Noon, so a window of whole days starts mid-day. */
const NOW = Date.UTC(2026, 11, 4, 12);
/** Blocks 30 s apart ending at NOW: 9,000 of them, 75 hours. */
const COUNT = 9_000;
/** 6,000 blocks below a 50,400-block partition's start, so the newest
 * 3,000 blocks (the last 25 hours) are the next partition's. */
const FIRST = 9_626_400 - 6_000;
/** Blocks below this are written after 0119 (the history's backfill), and
 * blocks from LATE up after it too (the head, above the fill's range). */
const EARLY = 200;
const LATE = 8_000;
/** Extrinsics from this block up to LATE land after 0119 but inside the
 * fill's range, so they are the fill's to count. */
const MIDDLE = 5_000;
const AT = (g: number) => NOW - (COUNT - 1 - g) * 30_000;
/** A window starting mid-day (2 days back, noon) and one at midnight. */
const MIDDAY = NOW - 2 * DAY;
const MIDNIGHT = NOW - 1.5 * DAY;

/** The lanes' three statements as chainActivityWindowSql and
 * chainFeesWindowSql issue them (no call module). */
const laneSql = (cutoff: number) => {
  const scope = `FROM chain.extrinsics WHERE observed_at >= ${cutoff}`;
  return {
    base:
      "SELECT observed_at / 86400000 AS day_index, COUNT(*) AS extrinsic_count, " +
      "SUM(CASE WHEN success = TRUE THEN 1 ELSE 0 END) AS successful_extrinsics " +
      `${scope} GROUP BY day_index`,
    signers:
      "SELECT observed_at / 86400000 AS day_index, " +
      `COUNT(DISTINCT signer) AS unique_signers ${scope} GROUP BY day_index`,
    daily:
      "SELECT observed_at / 86400000 AS day_index, COUNT(*) AS extrinsic_count, " +
      "SUM(CASE WHEN signer IS NOT NULL THEN 1 ELSE 0 END) AS signed_extrinsic_count, " +
      "SUM(COALESCE(fee_tao, 0)) AS total_fee_tao, " +
      "SUM(COALESCE(tip_tao, 0)) AS total_tip_tao " +
      `${scope} GROUP BY day_index`,
  };
};

type Row = Record<string, unknown>;
type PlanNode = {
  "Node Type": string;
  "Relation Name"?: string;
  Plans?: PlanNode[];
};

const migration = (file: string) =>
  readFileSync(
    new URL(`../migrations/postgres/${file}`, import.meta.url),
    "utf8",
  );

const blocksSql = (from: number, to: number) =>
  "INSERT INTO chain.blocks (network_id, block_number, block_hash, spec_version, " +
  "produced_at, extrinsic_count, event_count, fee_rao, tip_rao, observed_at) " +
  `SELECT 'finney', ${FIRST} + g, decode(lpad(to_hex(${FIRST} + g), 64, '0'), 'hex'), ` +
  `497, to_timestamp((${NOW} - (${COUNT - 1} - g) * 30000) / 1000.0), 3, 5, 0, 0, now() ` +
  `FROM generate_series(${from}, ${to - 1}) g`;

/** Three extrinsics a block: a fifth unsigned, the rest among seven signers;
 * success true, false or unknown; every sixth fee and every fourth tip
 * unknown, every amount whole TAO, so a float sum is exact either way. */
const extrinsicsSql = (from: number, to: number) =>
  "INSERT INTO chain.extrinsics (network_id, block_number, extrinsic_index, signer, " +
  `success, fee_rao, tip_rao) SELECT 'finney', ${FIRST} + g, i, ` +
  "CASE WHEN (g + i) % 5 = 0 THEN NULL ELSE (SELECT account FROM chain.accounts " +
  "ORDER BY account OFFSET (g * 3 + i) % 7 LIMIT 1) END, " +
  "CASE (g + i) % 4 WHEN 0 THEN NULL WHEN 1 THEN false ELSE true END, " +
  "CASE WHEN (g + i) % 6 = 0 THEN NULL ELSE ((g + i) % 3 + 1)::bigint * 1000000000 END, " +
  "CASE WHEN (g * 3 + i) % 4 = 0 THEN NULL ELSE (i::bigint) * 1000000000 END " +
  `FROM generate_series(${from}, ${to - 1}) g, generate_series(0, 2) i`;

/** History before 0119, then the writer after it: the middle's extrinsics
 * (inside the fill's range), the backfill below its first block and the
 * head above its last, each through the trigger. The fill is left pending. */
async function fixture() {
  const db = new PGlite();
  for (const file of [
    "0057_chain_core.sql",
    "0058_chain_core_reads.sql",
    "0059_chain_core_block_time.sql",
  ])
    await db.exec(migration(file));
  await db.exec(`
    SELECT chain.ensure_partitions('finney', ${FIRST}, ${FIRST + COUNT});
    INSERT INTO chain.accounts (public_key, ss58, first_network_id, first_block)
    SELECT decode(repeat(lpad(to_hex(n), 2, '0'), 32), 'hex'),
      repeat('5', 47) || chr(ascii('A') + n), 'finney', 0
    FROM generate_series(1, 7) n;
    ${blocksSql(EARLY, LATE)};
    ${extrinsicsSql(EARLY, MIDDLE)};
    INSERT INTO chain.coverage (network_id, family, complete_from, complete_through)
    VALUES ('finney', 'extrinsics', ${FIRST}, ${FIRST + COUNT - 1}),
      ('finney', 'blocks', ${FIRST}, ${FIRST + COUNT - 1});`);
  await db.exec(migration("0119_chain_core_extrinsic_days.sql"));
  // Each of the writer's inserts is one statement, as the writer's are.
  await db.exec(`${extrinsicsSql(MIDDLE, LATE)};`);
  await db.exec(`${blocksSql(0, EARLY)};`);
  await db.exec(`${extrinsicsSql(0, EARLY)};`);
  await db.exec(`${blocksSql(LATE, COUNT)};`);
  for (let g = LATE; g < COUNT; g += 500)
    await db.exec(`${extrinsicsSql(g, Math.min(g + 500, COUNT))};`);
  const seen: { text: string; values: unknown[] }[] = [];
  const store = {
    query: async <R>(text: string, values: unknown[] = []) => {
      seen.push({ text, values });
      return (await db.query(toPositionalPlaceholders(text), values))
        .rows as R[];
    },
  };
  const env = {
    NATIVE_PROJECTIONS: "enabled",
    NATIVE_CHAIN_READ_STORE: { tables: [], store },
  };
  const floors = {
    mainnet: {
      blocks: { block: FIRST, ms: AT(0) },
      extrinsics: { block: FIRST, ms: AT(0) },
      chain_events: { block: FIRST, ms: AT(0) },
      account_events: { block: FIRST, ms: AT(0) },
    },
  };
  const lane = async (text: string) => {
    const rows = await chainCoreProjectionReader(store, floors)({}, text);
    assert.ok(rows);
    return rows;
  };
  return { db, store, env, seen, lane };
}

async function pending(db: PGlite) {
  const { rows } = await db.query<{ pending_through: number }>(
    "SELECT pending_through FROM chain.extrinsic_day_fill",
  );
  return Number(rows[0]!.pending_through);
}

/** Folds the fill's slices until it is below `below`: by default its first
 * block, the oldest block 0119 found, where it is done. */
async function fillTo(db: PGlite, below = FIRST + EARLY) {
  for (let slices = 0; (await pending(db)) >= below; slices++) {
    assert.ok(slices < 100, "the fill stopped moving");
    await db.query("SELECT chain.fill_extrinsic_days()");
  }
}

/** One line per row of the named columns, numbers as numbers, in order. */
const lines = (rows: Row[], columns: string[]) =>
  rows
    .map((row) =>
      JSON.stringify(columns.map((column) => Number(row[column] ?? 0))),
    )
    .sort();

const BASE = ["day_index", "extrinsic_count", "successful_extrinsics"];
const SIGNERS = ["day_index", "unique_signers"];
const DAILY = [
  "day_index",
  "extrinsic_count",
  "signed_extrinsic_count",
  "total_fee_tao",
  "total_tip_tao",
];

/** The lanes' three answers for a window against ours, each projected onto
 * its own columns. */
async function agrees(
  env: unknown,
  lane: (text: string) => Promise<Row[]>,
  cutoff: number,
) {
  const ours = await loadChainCoreExtrinsicDays(env, "mainnet", cutoff);
  assert.ok(ours, `no answer at ${cutoff}`);
  const sql = laneSql(cutoff);
  for (const [statement, columns] of [
    [sql.base, BASE],
    [sql.signers, SIGNERS],
    [sql.daily, DAILY],
  ] as const) {
    const rows = await lane(statement);
    assert.ok(rows.length > 0);
    assert.deepEqual(lines(ours, [...columns]), lines(rows, [...columns]));
  }
  return ours;
}

async function plan(db: PGlite, text: string, values: unknown[]) {
  const { rows } = await db.query<{ "QUERY PLAN": [{ Plan: PlanNode }] }>(
    `EXPLAIN (FORMAT JSON) ${toPositionalPlaceholders(text)}`,
    values,
  );
  return rows[0]!["QUERY PLAN"][0].Plan;
}

/** Every relation a plan scans whose name starts with `prefix`. */
const scans = (node: PlanNode, prefix: string): string[] => [
  ...(node["Relation Name"]?.startsWith(prefix) ? [node["Relation Name"]] : []),
  ...(node.Plans ?? []).flatMap((child) => scans(child, prefix)),
];

describe("migration 0119's day rollups", () => {
  test("hold every day's counts and signers once the fill is done, whichever path wrote each row", async () => {
    const { db } = await fixture();
    await fillTo(db);
    const raw = await db.query<Row>(
      "SELECT chain.epoch_ms(COALESCE(b.produced_at, b.observed_at)) / 86400000 AS day, " +
        "count(*) AS extrinsics, count(*) FILTER (WHERE x.success) AS successful, " +
        "count(x.signer) AS signed, sum(COALESCE(x.fee_rao, 0)) AS fee_rao, " +
        "sum(COALESCE(x.tip_rao, 0)) AS tip_rao, count(DISTINCT x.signer) AS signers " +
        "FROM chain.extrinsics x JOIN chain.blocks b USING (network_id, block_number) " +
        "GROUP BY 1",
    );
    const rolled = await db.query<Row>(
      "SELECT d.day, d.extrinsics, d.successful, d.signed, d.fee_rao, d.tip_rao, " +
        "(SELECT count(*) FROM chain.extrinsic_signer_days s WHERE s.network_id = d.network_id " +
        "AND s.day = d.day) AS signers FROM chain.extrinsic_days d",
    );
    const columns = [
      "day",
      "extrinsics",
      "successful",
      "signed",
      "fee_rao",
      "tip_rao",
      "signers",
    ];
    assert.ok(raw.rows.length >= 4);
    assert.deepEqual(lines(rolled.rows, columns), lines(raw.rows, columns));
    // Every commit folded its parts: none is left for a reader to miss.
    const { rows } = await db.query<{ n: number }>(
      "SELECT count(*) AS n FROM chain.extrinsic_day_parts",
    );
    assert.equal(Number(rows[0]!.n), 0);
    // A slice past the end is nothing.
    await db.query("SELECT chain.fill_extrinsic_days()");
    assert.equal(await pending(db), FIRST + EARLY - 1);
    await db.close();
  });
});

// Each test builds a PGlite chain core of 9,000 blocks with 0119 applied
// (about 20 s in CI's shared shard), and the first fills it twice (39 s),
// past the suite's 30 s budget: this file says so itself, as
// vitest.config.ts asks.
describe("loadChainCoreExtrinsicDays", { timeout: 90_000 }, () => {
  test("answers a mid-day and a midnight window as the lanes' statements do, once the fill holds its whole days", async () => {
    const { db, env, lane } = await fixture();
    // The window's whole days start at the first block of the day after its
    // cutoff, which the fill has not reached: the rows answer.
    const whole = FIRST + Math.ceil((MIDDAY - AT(0)) / 30_000) + 1440;
    assert.ok((await pending(db)) >= whole);
    assert.equal(
      await loadChainCoreExtrinsicDays(env, "mainnet", MIDDAY),
      null,
    );
    // Once the fill is below them, the rollups answer, before it is done.
    await fillTo(db, whole);
    assert.ok((await pending(db)) >= FIRST + EARLY);
    const ours = await agrees(env, lane, MIDDAY);
    // The partial first day and every day after it, today's among them.
    assert.equal(ours.length, 3);
    assert.equal(Number(ours[0]!.day_index), Math.floor(MIDDAY / DAY));
    assert.deepEqual(Object.keys(ours[0]!).sort(), [
      "day_index",
      "extrinsic_count",
      "signed_extrinsic_count",
      "successful_extrinsics",
      "total_fee_tao",
      "total_tip_tao",
      "unique_signers",
    ]);
    // A window starting at midnight has no partial day.
    assert.equal((await agrees(env, lane, MIDNIGHT)).length, 2);
    await fillTo(db);
    await agrees(env, lane, MIDDAY);
    // A window past the newest block holds nothing.
    assert.deepEqual(
      await loadChainCoreExtrinsicDays(env, "mainnet", NOW + DAY),
      [],
    );
    await db.close();
  });

  test("reads the extrinsics of the partial first day's partition alone, where the lanes' statement reads the head's too", async () => {
    const { db, env, seen, lane } = await fixture();
    await fillTo(db);
    await loadChainCoreExtrinsicDays(env, "mainnet", MIDDAY);
    const ours = seen.at(-1)!;
    assert.match(ours.text, /FROM chain\.extrinsic_days d/);
    const read = scans(await plan(db, ours.text, ours.values), "extrinsics");
    assert.equal(new Set(read).size, 1, read.join(", "));
    // The lanes' statement over the derived table reads every partition the
    // window holds: the predicate tells the two apart.
    await lane(laneSql(MIDDAY).base);
    const rows = seen.at(-1)!;
    const all = scans(await plan(db, rows.text, rows.values), "extrinsics");
    assert.equal(new Set(all).size, 2, all.join(", "));
    await db.close();
  });

  test("declines what the core cannot answer whole", async () => {
    const { db, env } = await fixture();
    await fillTo(db);
    assert.equal(await loadChainCoreExtrinsicDays({}, "mainnet", MIDDAY), null);
    assert.equal(await loadChainCoreExtrinsicDays(env, "mainnet", -1), null);
    assert.equal(await loadChainCoreExtrinsicDays(env, "mainnet", 1.5), null);
    // A block with no time of its own, read inside the mid-day window: the
    // rows answer that window, while a window starting after it was read
    // still comes from the rollups.
    const untimed = (at: string) =>
      db.exec(
        `UPDATE chain.blocks SET produced_at = ${at}, observed_at = to_timestamp(${(MIDDAY + 3_600_000) / 1000}) ` +
          `WHERE block_number = ${FIRST + 100}`,
      );
    await untimed("NULL");
    assert.equal(
      await loadChainCoreExtrinsicDays(env, "mainnet", MIDDAY),
      null,
    );
    assert.ok(await loadChainCoreExtrinsicDays(env, "mainnet", MIDNIGHT));
    await untimed(`to_timestamp(${AT(100) / 1000})`);
    assert.ok(await loadChainCoreExtrinsicDays(env, "mainnet", MIDDAY));
    // A window below the extrinsics' floor.
    await db.exec(
      `UPDATE chain.coverage SET complete_from = ${FIRST + COUNT - 10} WHERE family = 'extrinsics'`,
    );
    assert.equal(
      await loadChainCoreExtrinsicDays(env, "mainnet", MIDDAY),
      null,
    );
    // No coverage at all.
    await db.exec("DELETE FROM chain.coverage");
    assert.equal(
      await loadChainCoreExtrinsicDays(env, "mainnet", MIDDAY),
      null,
    );
    await db.close();
    const fake = (window: Row | Error) => ({
      NATIVE_CHAIN_READ_STORE: {
        tables: [],
        store: {
          query: async (text: string) => {
            if (window instanceof Error) throw window;
            if (text.includes("AS window_first")) return [window];
            return [{ day_index: 1 }];
          },
        },
      },
    });
    const answer = (window: Row | Error) =>
      loadChainCoreExtrinsicDays(fake(window), "mainnet", MIDDAY);
    const held = {
      floor: 1,
      window_first: 2,
      whole_first: 3,
      untimed: false,
    };
    assert.deepEqual(await answer(held), [{ day_index: 1 }]);
    assert.deepEqual(await answer({ ...held, pending: 2 }), [{ day_index: 1 }]);
    assert.equal(await answer({ ...held, pending: 3 }), null);
    assert.equal(await answer({ ...held, pending: "x" }), null);
    assert.equal(await answer({ ...held, whole_first: 1 }), null);
    assert.equal(await answer({ ...held, floor: 3 }), null);
    assert.equal(await answer({ ...held, floor: null }), null);
    assert.equal(await answer({ ...held, untimed: true }), null);
    assert.equal(await answer({ ...held, untimed: undefined }), null);
    assert.equal(await answer(new Error("down")), null);
  });
});
