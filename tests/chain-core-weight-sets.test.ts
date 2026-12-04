// Migration 0092: each WeightsSet's (span, subnet, uid) beside the columnstore,
// kept by a statement trigger on chain.events and filled for the rows held
// before it by the writer, a slice per insert; and the weights lanes answered
// from them (src/chain-core-weight-sets.ts), held to the answer the rows give.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, describe, test } from "vitest";
import { createPgChainCore } from "../src/chain-core-pg.ts";
import type { ChainCoreRows } from "../src/chain-core-pg.ts";
import { chainCoreProjectionEnv } from "../src/chain-core-projection.ts";
import {
  CHAIN_SERVING_ROLLUP,
  CHAIN_WEIGHTS_ROLLUP,
} from "../src/chain-event-rollup-cold-tier.ts";
import {
  CHAIN_CORE_WEIGHT_SPAN,
  loadChainCoreWeightIdentityRollup,
  loadChainCoreWeightRollup,
} from "../src/chain-core-weight-sets.ts";
import { PROJECTION_LANES } from "../src/projection-lanes.ts";
import { resetModuleState } from "../src/module-state-registry.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";
import {
  weightSetNetuid,
  weightSetNetuidSql,
} from "../src/weight-set-netuid.ts";

const sql = (name: string) =>
  readFileSync(
    new URL(`../migrations/postgres/${name}`, import.meta.url),
    "utf8",
  );
const BEFORE = [
  "0057_chain_core.sql",
  "0058_chain_core_reads.sql",
  "0059_chain_core_block_time.sql",
  "0064_chain_core_extrinsic_keys.sql",
  "0067_chain_core_block_headers.sql",
];
const SPANS = "0092_chain_core_weight_spans.sql";
const MECHANISMS = "0113_chain_core_weight_set_mechanisms.sql";

const BASE = 9_700_000;
const BLOCKS = 3000;
/** 403 s a block: the 7-day window starts part-way through span 9,701, so a
 * reader takes both whole spans and a partial one, and the run holds no
 * 30-day window. */
const STEP = 403_000;
const T0 = Date.parse("2026-10-01T00:00:00Z");
const NOW = T0 + (BLOCKS - 1) * STEP + 1000;
const DAY = 86_400_000;
const hash = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;

afterEach(() => resetModuleState());

/** Block BASE + i's j-th WeightsSet: 97 setters on 12 subnets, every seventh
 * a newtype. Setter 96 is uid 5 on subnet 3's second and third mechanisms
 * (storage indexes 4096 + 3 and 8192 + 3) and, a third of the time, an index
 * whose subnet part is past every subnet (none); setter 95 is undecodable. */
function weightArgs(i: number, j: number): unknown[] {
  const setter = (i * 3 + j * 7 + (i % 5)) % 97;
  if (setter === 96) return [[4099, 8195, 4000][i % 3], 5];
  if (setter === 95) return ["x", 3];
  const netuid = 1 + (setter % 12);
  return setter % 7 === 0 ? [[netuid], setter] : [netuid, setter];
}

/** The projections' own reading of one argument (src/chain-core-projection.ts). */
function position(value: unknown): number | null {
  const n =
    typeof value === "number"
      ? value
      : Array.isArray(value) && typeof value[0] === "number"
        ? value[0]
        : null;
  return n !== null && Number.isInteger(n) && n >= 0 && n <= 65535 ? n : null;
}

function block(i: number): ChainCoreRows {
  const n = BASE + i;
  const at = T0 + i * STEP;
  const events: [string, string, unknown[]][] = [
    ["Balances", "Withdraw", []],
    ...[0, 1, 2].map(
      (j) =>
        ["SubtensorModule", "WeightsSet", weightArgs(i, j)] as [
          string,
          string,
          unknown[],
        ],
    ),
  ];
  // Another pallet's event of the same name is not a WeightsSet.
  if (i % 50 === 7) events.push(["Other", "WeightsSet", [3, 3]]);
  return {
    blockRows: [
      {
        block_number: n,
        block_hash: hash(n),
        spec_version: 497,
        observed_at: at + 900,
      },
    ],
    extrinsicRows: [
      {
        block_number: n,
        extrinsic_index: 0,
        extrinsic_hash: hash(n * 10),
        signer: null,
        call_module: "Timestamp",
        call_function: "set",
        success: true,
        fee_tao: "0",
        tip_tao: "0",
        call_args: JSON.stringify([{ name: "now", value: at }]),
        observed_at: at,
      },
    ],
    chainEventRows: events.map(([pallet, method, args], e) => ({
      block_number: n,
      event_index: e,
      pallet,
      method,
      args: JSON.stringify(args),
      phase: "ApplyExtrinsic",
      extrinsic_index: 0,
      observed_at: at,
    })),
    accountEventRows: [],
  };
}

const range = (from: number, to: number) => {
  const merged: ChainCoreRows = {
    blockRows: [],
    extrinsicRows: [],
    chainEventRows: [],
    accountEventRows: [],
  };
  for (let i = from; i <= to; i += 1) {
    const one = block(i);
    merged.blockRows.push(...one.blockRows);
    merged.extrinsicRows.push(...one.extrinsicRows);
    merged.chainEventRows.push(...one.chainEventRows);
  }
  return merged;
};

/** 0092's decode: no subnet at or past 1024, a mechanism's index included. */
const before0113 = (p: number | null) => (p !== null && p < 1024 ? p : null);

/** What the spans must hold for blocks [0, upTo), from the fixture itself,
 * through 0113's decode or `decode`. */
function expected(upTo = BLOCKS, decode = weightSetNetuid) {
  const spans = new Map<string, [number, number, number]>();
  for (let i = 0; i < upTo; i += 1)
    for (const j of [0, 1, 2]) {
      const [a, b] = weightArgs(i, j);
      const p = position(a);
      const netuid = decode(p);
      const n = BASE + i;
      const key = [
        Math.floor(n / CHAIN_CORE_WEIGHT_SPAN),
        netuid ?? "-",
        position(b) ?? "-",
      ].join(",");
      const held = spans.get(key);
      if (held) {
        held[0] += 1;
        held[2] = Math.max(held[2], n);
      } else spans.set(key, [1, n, n]);
    }
  return Object.fromEntries([...spans].sort(([a], [b]) => (a < b ? -1 : 1)));
}

async function held(db: PGlite) {
  const { rows } = await db.query<{
    span: number;
    netuid: number | null;
    uid: number | null;
    events: number;
    first_block: string;
    last_block: string;
  }>(
    "SELECT span, netuid, uid, events, first_block::text, last_block::text FROM chain.weight_set_spans",
  );
  return Object.fromEntries(
    rows
      .map(
        (row) =>
          [
            [row.span, row.netuid ?? "-", row.uid ?? "-"].join(","),
            [row.events, Number(row.first_block), Number(row.last_block)],
          ] as const,
      )
      .sort(([a], [b]) => (a < b ? -1 : 1)),
  );
}

async function fresh() {
  const db = new PGlite();
  for (const file of BEFORE) await db.exec(sql(file));
  const core = createPgChainCore({
    transaction: (callback) =>
      db.transaction((tx) =>
        callback({
          query: async (text, values = []) =>
            (await tx.query(toPositionalPlaceholders(text), values))
              .rows as never,
        }),
      ),
  });
  const statements: string[] = [];
  const store = {
    query: async (text: string, values: unknown[] = []) => {
      statements.push(text);
      return (await db.query(toPositionalPlaceholders(text), values)).rows;
    },
  };
  const env = {
    NATIVE_PROJECTIONS: "enabled",
    NATIVE_CHAIN_READ_STORE: { tables: [], store },
  };
  return { db, core, env, statements };
}

const fill = async (db: PGlite) =>
  (
    await db.query<{
      first_block: string;
      last_block: string;
      pending_through: string;
    }>(
      "SELECT first_block::text, last_block::text, pending_through::text FROM chain.weight_set_fill",
    )
  ).rows;

const refill = async (db: PGlite) =>
  (
    await db.query<{
      first_block: string;
      last_block: string;
      pending_through: string;
    }>(
      "SELECT first_block::text, last_block::text, pending_through::text FROM chain.weight_set_refill",
    )
  ).rows;

/** 0113's refill driven to its end, a slice at a time. */
async function refilled(db: PGlite) {
  for (let slices = 0; ; slices += 1) {
    const pending = (await refill(db)).filter(
      (record) => Number(record.pending_through) >= Number(record.first_block),
    );
    if (pending.length === 0) return slices;
    assert.ok(slices < 40, "the refill does not finish");
    await db.query("SELECT chain.fill_weight_set_refill()");
  }
}

/** The chain core holding every family of the run whole. */
async function covered(db: PGlite) {
  await db.exec(`
    DELETE FROM chain.coverage;
    INSERT INTO chain.coverage (network_id, family, complete_from, complete_through)
    SELECT 'finney', f, ${BASE}, ${BASE + BLOCKS - 1}
    FROM unnest(ARRAY['blocks', 'extrinsics', 'events', 'account_events']) f;`);
}

describe("the WeightsSet spans' trigger and the writer's fill", () => {
  test("from empty, the trigger keeps every insert's spans, and a re-send counts nothing twice", async () => {
    const { db, core } = await fresh();
    await db.exec(sql(SPANS));
    assert.deepEqual(await fill(db), []);
    for (let at = 0; at < 1200; at += 100)
      await core.write("finney", range(at, at + 99));
    await core.write("finney", range(450, 549));
    assert.deepEqual(await held(db), expected(1200, before0113));
    // NULL is a value of the key: the undecodable and the garbage subnets
    // each fold into one row a span, never one per event.
    const nulls = await db.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM chain.weight_set_spans WHERE netuid IS NULL AND span = $1 GROUP BY uid",
      [Math.floor(BASE / CHAIN_CORE_WEIGHT_SPAN)],
    );
    assert.deepEqual(
      nulls.rows.map((row) => row.n),
      [1, 1],
    );
    await db.close();
  });

  test("the rows held before the spans are folded by the writer's own inserts, a slice each, exactly once", async () => {
    const { db, core } = await fresh();
    // Held before the spans existed, with a hole the backfill fills later.
    await core.write("finney", range(0, 299));
    await core.write("finney", range(310, 1999));
    await db.exec(sql(SPANS));
    assert.deepEqual(await fill(db), [
      {
        first_block: String(BASE),
        last_block: String(BASE + 1999),
        pending_through: String(BASE + 1999),
      },
    ]);
    // The hole, inside the range the fill has not reached: its rows are the
    // fill's to count, and a later slice reaches them.
    await core.write("finney", range(300, 309));
    assert.equal((await fill(db))[0]!.pending_through, String(BASE + 1749));
    for (let at = 2000; at < BLOCKS; at += 100)
      await core.write("finney", range(at, at + 99));
    for (let slices = 0; ; slices += 1) {
      const [record] = await fill(db);
      if (Number(record!.pending_through) < Number(record!.first_block)) break;
      assert.ok(slices < 20, "the fill does not finish");
      await db.query("SELECT chain.fill_weight_sets()");
    }
    assert.deepEqual(await held(db), expected(BLOCKS, before0113));
    await db.close();
  });

  test("the trigger runs as the schema owner: a writer with no grant on the spans still keeps them, and cannot call its functions", async () => {
    const { db, core } = await fresh();
    await db.exec(sql(SPANS));
    await core.write("finney", range(0, 9));
    await db.exec(`
      CREATE ROLE weights_writer NOLOGIN;
      GRANT USAGE ON SCHEMA chain TO weights_writer;
      GRANT SELECT, INSERT ON chain.events, chain.blocks TO weights_writer;`);
    for (const fn of ["chain.index_weight_sets()", "chain.fill_weight_sets()"])
      assert.equal(
        (
          await db.query<{ ok: boolean }>(
            "SELECT has_function_privilege('weights_writer', $1, 'EXECUTE') AS ok",
            [fn],
          )
        ).rows[0]!.ok,
        false,
        fn,
      );
    const kind = (
      await db.query<{ kind: number }>(
        "SELECT kind FROM chain.event_kinds WHERE pallet = 'SubtensorModule' AND name = 'WeightsSet'",
      )
    ).rows[0]!.kind;
    await db.exec("SET ROLE weights_writer");
    try {
      await db.query(
        `INSERT INTO chain.events (network_id, block_number, event_index, kind, phase, args)
         VALUES ('finney', $1, 50, $2, 2, '[9, 200]')`,
        [BASE + 5, kind],
      );
    } finally {
      await db.exec("RESET ROLE");
    }
    const kept = await db.query<{ events: number }>(
      "SELECT events FROM chain.weight_set_spans WHERE netuid = 9 AND uid = 200",
    );
    assert.deepEqual(kept.rows, [{ events: 1 }]);
    await db.close();
  });
});

const lane = (name: string) =>
  PROJECTION_LANES.find((candidate) => candidate.name === name)!;

/** A card's rows in one order: equal counts have no order the lanes promise. */
function canonical(body: Record<string, unknown> | null) {
  assert.ok(body);
  const windows = body.windows as Record<string, { rows: Row[] }>;
  for (const window of Object.values(windows))
    window.rows = [...window.rows].sort(
      (a, b) =>
        Number(b.weight_sets) - Number(a.weight_sets) ||
        Number(a.netuid ?? -1) - Number(b.netuid ?? -1) ||
        Number(a.uid ?? -1) - Number(b.uid ?? -1),
    );
  return body;
}
type Row = Record<string, unknown>;

describe("0113: a mechanism's sets count toward their subnet", () => {
  test("the three readings of a storage index agree: SQL function, projection SQL and JS", async () => {
    const { db } = await fresh();
    await db.exec(sql(SPANS));
    await db.exec(sql(MECHANISMS));
    const indexes = [
      0,
      3,
      1023,
      1024,
      4000,
      4095,
      4096,
      4099,
      4096 + 1023,
      4096 + 1024,
      8192 + 7,
      3 * 4096 + 128,
      65535,
    ];
    for (const index of indexes) {
      const { rows } = await db.query<{
        fn: number | null;
        newtype: number | null;
        frag: number | null;
      }>(
        `SELECT chain.weight_set_netuid(jsonb_build_array($1::int, 0)) AS fn,
           chain.weight_set_netuid(jsonb_build_array(jsonb_build_array($1::int), 0)) AS newtype,
           ${weightSetNetuidSql("$1::int")} AS frag`,
        [index],
      );
      const js = weightSetNetuid(index);
      assert.equal(rows[0]!.fn, js, `function at ${index}`);
      assert.equal(rows[0]!.newtype, js, `newtype at ${index}`);
      assert.equal(rows[0]!.frag, js, `projection SQL at ${index}`);
    }
    assert.equal(weightSetNetuid(4096 + 5), 5);
    assert.equal(weightSetNetuid(2 * 4096 + 5), 5);
    assert.equal(weightSetNetuid(4000), null);
    assert.equal(weightSetNetuid(null), null);
    assert.equal(weightSetNetuid(-1), null);
    const none = await db.query<{ n: number | null }>(
      `SELECT chain.weight_set_netuid('["x", 3]') AS n`,
    );
    assert.equal(none.rows[0]!.n, null);
    await db.close();
  });

  test("the spans 0092 left without a subnet are cut again, each event once, beside a pending fill and a backfill", async () => {
    const { db, core } = await fresh();
    // Held before the spans, with holes the backfill fills later.
    await core.write("finney", range(0, 299));
    await core.write("finney", range(310, 1499));
    await core.write("finney", range(1510, 1999));
    await db.exec(sql(SPANS));
    // 0092's fill part-way: (1249, 1999] folded through its decode.
    for (let slice = 0; slice < 3; slice += 1)
      await db.query("SELECT chain.fill_weight_sets()");
    assert.equal((await fill(db))[0]!.pending_through, String(BASE + 1249));
    await db.exec(sql(MECHANISMS));
    // The refill reads what 0092's decode folded: above its pending fill.
    assert.deepEqual(await refill(db), [
      {
        first_block: String(BASE + 1250),
        last_block: String(BASE + 1999),
        pending_through: String(BASE + 1999),
      },
    ]);
    const nulls = await db.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM chain.weight_set_spans WHERE netuid IS NULL",
    );
    assert.equal(nulls.rows[0]!.n, 0);
    // A hole in the fill's range, one in the refill's, and new blocks above
    // both: each row counted once, by whichever owns it.
    await core.write("finney", range(300, 309));
    await core.write("finney", range(1500, 1509));
    await core.write("finney", range(2000, 2099));
    for (let slices = 0; ; slices += 1) {
      const [record] = await fill(db);
      if (Number(record!.pending_through) < Number(record!.first_block)) break;
      assert.ok(slices < 20, "the fill does not finish");
      await db.query("SELECT chain.fill_weight_sets()");
    }
    await refilled(db);
    assert.deepEqual(await held(db), expected(2100));
    const third = await db.query<{ events: number }>(
      "SELECT sum(events)::int AS events FROM chain.weight_set_spans WHERE netuid = 3 AND uid = 5",
    );
    assert.ok(third.rows[0]!.events > 0, "subnet 3's other mechanisms");
    await db.close();
  });

  test("the spans do not answer while the refill runs, and the refill is no writer's to call", async () => {
    const made = await fresh();
    await made.core.write("finney", range(0, BLOCKS - 1));
    await made.db.exec(sql(SPANS));
    for (;;) {
      const [record] = await fill(made.db);
      if (Number(record!.pending_through) < Number(record!.first_block)) break;
      await made.db.query("SELECT chain.fill_weight_sets()");
    }
    await made.db.exec(sql(MECHANISMS));
    await covered(made.db);
    const cutoff = NOW - 7 * DAY;
    assert.equal(
      await loadChainCoreWeightRollup(
        made.env,
        "mainnet",
        CHAIN_WEIGHTS_ROLLUP,
        cutoff,
      ),
      null,
    );
    await refilled(made.db);
    assert.equal(
      (
        await loadChainCoreWeightRollup(
          made.env,
          "mainnet",
          CHAIN_WEIGHTS_ROLLUP,
          cutoff,
        )
      )?.kind,
      "answer",
    );
    await made.db.exec("CREATE ROLE weights_refiller NOLOGIN");
    const allowed = await made.db.query<{ ok: boolean }>(
      "SELECT has_function_privilege('weights_refiller', 'chain.fill_weight_set_refill()', 'EXECUTE') AS ok",
    );
    assert.equal(allowed.rows[0]!.ok, false);
    await made.db.close();
  });
});

describe("the weights lanes over the spans", () => {
  async function loaded() {
    const made = await fresh();
    await made.core.write("finney", range(0, 999));
    await made.db.exec(sql(SPANS));
    for (let at = 1000; at < BLOCKS; at += 100)
      await made.core.write("finney", range(at, at + 99));
    for (;;) {
      const [record] = await fill(made.db);
      if (Number(record!.pending_through) < Number(record!.first_block)) break;
      await made.db.query("SELECT chain.fill_weight_sets()");
    }
    await made.db.exec(sql(MECHANISMS));
    await refilled(made.db);
    await covered(made.db);
    return made;
  }

  /** One lane's card through the spans, then through the rows, which a
   * pending fill forces. */
  async function bothWays(
    made: Awaited<ReturnType<typeof loaded>>,
    name: string,
  ) {
    const env = await chainCoreProjectionEnv(
      made.env as unknown as Env,
      ["mainnet"],
      NOW,
    );
    made.statements.length = 0;
    const spans = await lane(name).compute(env!, "mainnet");
    const spanReads = [...made.statements];
    await made.db.exec(
      "UPDATE chain.weight_set_fill SET pending_through = first_block",
    );
    made.statements.length = 0;
    const rows = await lane(name).compute(env!, "mainnet");
    const rowReads = [...made.statements];
    await made.db.exec(
      "UPDATE chain.weight_set_fill SET pending_through = first_block - 1",
    );
    return { spans, rows, spanReads, rowReads };
  }

  test("chain-weights: the spans give the rows' card, without reading the events' window", async () => {
    const made = await loaded();
    const { spans, rows, spanReads, rowReads } = await bothWays(
      made,
      "chain-weights",
    );
    assert.deepEqual(canonical(spans), canonical(rows));
    const window = (spans!.windows as Record<string, { rows: Row[] }>)["7d"];
    assert.ok(window && window.rows.length === 12, "every subnet, once");
    assert.deepEqual(Object.keys(spans!.windows as object), ["7d"]);
    // The rows' statements read the derived account table; the spans' never do.
    assert.ok(rowReads.some((text) => text.includes("FROM chain.events e")));
    assert.ok(
      spanReads.every((text) => !text.includes("FROM chain.account_events")),
    );
    assert.ok(
      spanReads.some((text) => text.includes("FROM chain.weight_set_spans")),
    );
    await made.db.close();
  });

  test("chain-weight-setters: the spans give the rows' leaderboard and totals", async () => {
    const made = await loaded();
    const { spans, rows } = await bothWays(made, "chain-weight-setters");
    assert.deepEqual(canonical(spans), canonical(rows));
    const window = (
      spans!.windows as Record<string, { rows: Row[]; totals: Row }>
    )["7d"]!;
    // 95 setters on their subnets, and uid 5 on subnet 3 through its other
    // mechanisms; the sets with no subnet are no setter and in no total.
    assert.equal(window.rows.length, 96);
    assert.equal(Number(window.totals.distinct_setters), 96);
    assert.ok(
      window.rows.every((row) => row.netuid !== null),
      "no pair without a subnet",
    );
    assert.ok(
      window.rows.some((row) => row.netuid === 3 && row.uid === 5),
      "a second mechanism's sets count toward their subnet",
    );
    await made.db.close();
  });

  test("the window's first block is inside a span, so both the spans and the edge's events are read", async () => {
    const made = await loaded();
    const { rows } = await made.db.query<{ first: string }>(
      "SELECT min(block_number)::text AS first FROM chain.blocks WHERE produced_at >= to_timestamp($1::float8 / 1000)",
      [NOW - 7 * DAY],
    );
    const first = Number(rows[0]!.first);
    assert.notEqual(first % CHAIN_CORE_WEIGHT_SPAN, 0);
    assert.ok(first > BASE + 1000 && first < BASE + 2000, String(first));
    await made.db.close();
  });

  test("the spans answer only a whole window: not below the events' floor, not while the fill runs, and only WeightsSet", async () => {
    const made = await loaded();
    const cutoff = NOW - 7 * DAY;
    const answer = await loadChainCoreWeightRollup(
      made.env,
      "mainnet",
      CHAIN_WEIGHTS_ROLLUP,
      cutoff,
    );
    assert.equal(answer?.kind, "answer");
    assert.equal(
      await loadChainCoreWeightRollup(
        made.env,
        "mainnet",
        CHAIN_SERVING_ROLLUP,
        cutoff,
      ),
      null,
    );
    await made.db.exec(
      `UPDATE chain.coverage SET complete_from = ${BASE + 2500} WHERE family = 'events'`,
    );
    assert.equal(
      await loadChainCoreWeightRollup(
        made.env,
        "mainnet",
        CHAIN_WEIGHTS_ROLLUP,
        cutoff,
      ),
      null,
    );
    await covered(made.db);
    await made.db.exec(
      "UPDATE chain.weight_set_fill SET pending_through = first_block",
    );
    assert.equal(
      await loadChainCoreWeightIdentityRollup(
        made.env,
        "mainnet",
        CHAIN_WEIGHTS_ROLLUP,
        cutoff,
      ),
      null,
    );
    await made.db.close();
  });

  test("a window after the newest block is a measured quiet window, and a core without the spans is not answered", async () => {
    const made = await loaded();
    assert.deepEqual(
      await loadChainCoreWeightRollup(
        made.env,
        "mainnet",
        CHAIN_WEIGHTS_ROLLUP,
        NOW + DAY,
      ),
      { kind: "empty" },
    );
    await made.db.close();
    const bare = await fresh();
    await bare.core.write("finney", range(0, 9));
    assert.equal(
      await loadChainCoreWeightRollup(
        bare.env,
        "mainnet",
        CHAIN_WEIGHTS_ROLLUP,
        T0,
      ),
      null,
    );
    await bare.db.close();
  });
});

describe("the spans' readers, at their edges", () => {
  /** A chain core whose window read answers `window` and whose span read
   * answers `parts`, or throws when either is an Error. */
  function store(window: Row | Error, parts: Row[] | Error = []) {
    const reads: { text: string; values: unknown[] }[] = [];
    return {
      reads,
      env: {
        NATIVE_CHAIN_READ_STORE: {
          tables: [],
          store: {
            query: async (text: string, values: unknown[] = []) => {
              reads.push({ text, values });
              const answer = text.includes("AS keyed") ? window : parts;
              if (answer instanceof Error) throw answer;
              return Array.isArray(answer) ? answer : [answer];
            },
          },
        },
      },
    };
  }
  const whole = { floor: 100, keyed: true, first_block: 1500, kind: 7 };

  test("nothing is asked without a chain core, a usable cutoff or a WeightsSet spec", async () => {
    const bound = store(whole);
    for (const cutoff of [-1, 1.5, Number.NaN])
      assert.equal(
        await loadChainCoreWeightRollup(
          bound.env,
          "mainnet",
          CHAIN_WEIGHTS_ROLLUP,
          cutoff,
        ),
        null,
      );
    assert.equal(
      await loadChainCoreWeightIdentityRollup(
        bound.env,
        "mainnet",
        CHAIN_SERVING_ROLLUP,
        1,
      ),
      null,
    );
    assert.equal(bound.reads.length, 0);
    assert.equal(
      await loadChainCoreWeightRollup({}, "mainnet", CHAIN_WEIGHTS_ROLLUP, 1),
      null,
    );
    assert.equal(
      await loadChainCoreWeightIdentityRollup(
        {},
        "mainnet",
        CHAIN_WEIGHTS_ROLLUP,
        1,
      ),
      null,
    );
  });

  test("a read that fails, or answers without its network or totals row, is no answer", async () => {
    for (const [window, parts] of [
      [new Error("down"), []],
      [whole, new Error("down")],
      [whole, []],
    ] as [Row | Error, Row[] | Error][]) {
      const bound = store(window, parts);
      assert.equal(
        await loadChainCoreWeightRollup(
          bound.env,
          "mainnet",
          CHAIN_WEIGHTS_ROLLUP,
          1,
        ),
        null,
      );
      assert.equal(
        await loadChainCoreWeightIdentityRollup(
          bound.env,
          "mainnet",
          CHAIN_WEIGHTS_ROLLUP,
          1,
        ),
        null,
      );
    }
  });

  test("an unreadable window, or one that starts below the events' floor, is no answer", async () => {
    for (const window of [
      { ...whole, floor: null },
      { ...whole, first_block: "x" },
      { ...whole, keyed: false },
      { ...whole, floor: 2000 },
    ]) {
      const bound = store(window, [{ part: "network" }]);
      assert.equal(
        await loadChainCoreWeightRollup(
          bound.env,
          "mainnet",
          CHAIN_WEIGHTS_ROLLUP,
          1,
        ),
        null,
      );
      assert.equal(bound.reads.length, 1, "the spans are never read");
    }
  });

  test("subnets with equal counts are ordered by subnet, and a count the driver hands back as a bigint is read", async () => {
    const bound = store(whole, [
      {
        part: "subnet",
        netuid: 5,
        weight_sets: "3",
        distinct_setters: "1",
        newest_observed: "5",
      },
      {
        part: "subnet",
        netuid: 2,
        weight_sets: "3",
        distinct_setters: "2",
        newest_observed: "2",
      },
      {
        part: "subnet",
        netuid: 9,
        weight_sets: "4",
        distinct_setters: "1",
        newest_observed: "9",
      },
      {
        part: "network",
        distinct_setters: "4",
        newest_observed: "9",
        subnet_count: 3n,
      },
    ]);
    const answer = await loadChainCoreWeightRollup(
      bound.env,
      "mainnet",
      CHAIN_WEIGHTS_ROLLUP,
      1,
    );
    assert.ok(answer?.kind === "answer");
    assert.deepEqual(
      answer.rollup.rows.map((row) => row.netuid),
      [9, 2, 5],
    );
    // Each subnet keeps its own newest set, which the per-subnet card serves
    // from the stored rows; the network's newest is not any one subnet's.
    assert.deepEqual(
      answer.rollup.rows.map((row) => row.last_observed),
      ["9", "2", "5"],
    );
    assert.equal(answer.rollup.subnetCount, 3);
  });

  test("the window's statement reads whole spans from the first whole one and the edge below it, with no kind before one is seen", async () => {
    const bound = store({ ...whole, kind: null }, [
      {
        part: "total",
        weight_sets: "0",
        newest_observed: null,
        distinct_setters: "0",
      },
    ]);
    assert.deepEqual(
      await loadChainCoreWeightIdentityRollup(
        bound.env,
        "mainnet",
        CHAIN_WEIGHTS_ROLLUP,
        1,
        0,
      ),
      { kind: "empty" },
    );
    // Span 2 is whole from block 2,000; blocks 1,500 to 1,999 are the edge.
    // A limit the lanes never send falls back to the route's default page.
    assert.deepEqual(bound.reads[1]!.values, [
      "finney",
      2,
      "finney",
      1500,
      2000,
      null,
      "finney",
      "finney",
      200,
    ]);
  });
});
