// Migration 0079: every WeightsSet event's subnet, uid and block time beside
// the columnstore, kept by a statement trigger on chain.events, filled for the
// events held before it by the writer itself, a slice per insert; and the two
// rollups over it (chain-weights and chain-weight-setters), each held to the
// answer the lakehouse-shaped statements give over the same rows.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { describe, test } from "vitest";
import { createPgChainCore } from "../src/chain-core-pg.ts";
import type { ChainCoreRows } from "../src/chain-core-pg.ts";
import {
  chainCoreLakeTable,
  chainCoreProjectionReader,
  readChainCoreLakeFloors,
} from "../src/chain-core-projection.ts";
import { loadChainCoreWeightSetGroups } from "../src/chain-core-weight-sets.ts";
import {
  CHAIN_WEIGHTS_ROLLUP,
  loadChainEventIdentityRollup,
  loadChainEventRollup,
} from "../src/chain-event-rollup-cold-tier.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";
import { encodeAccountId32 } from "../src/ss58.ts";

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
const KEYS = "0079_chain_core_weight_sets.sql";

const BASE = 9_600_000;
/** An hour a block, so ten days are 240 blocks. */
const T0 = Date.parse("2026-11-01T00:30:00Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const BLOCKS = 240;
const NOW = T0 + BLOCKS * HOUR;
const PAYER = encodeAccountId32(new Uint8Array(32).fill(1))!;
const hash = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;

/**
 * WeightsSet's arguments in every shape the decoder has written: a bare pair,
 * newtypes, a subnet past the decoder's 1024 bound (the reveal hook's garbage),
 * a uid past u16 and a negative subnet. Several per block, so a (subnet, uid)
 * pair repeats across blocks and its first and last differ.
 */
function weightSets(i: number): unknown[][] {
  const sets: unknown[][] = [
    [i % 5, (i * 7) % 11],
    [[(i + 1) % 5], [(i * 3) % 13]],
    [[(i + 2) % 5], 4],
  ];
  if (i % 10 === 3) sets.push([4000 + i, 2]);
  if (i % 17 === 5) sets.push([1, 70_000]);
  if (i % 23 === 7) sets.push([-1, 9]);
  return sets;
}

function block(i: number): ChainCoreRows {
  const n = BASE + i;
  const at = T0 + i * HOUR;
  const events: [string, string, string][] = [
    ["Balances", "Withdraw", "[]"],
    ...weightSets(i).map(
      (args) =>
        ["SubtensorModule", "WeightsSet", JSON.stringify(args)] as [
          string,
          string,
          string,
        ],
    ),
    ["System", "ExtrinsicSuccess", "[]"],
  ];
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
      args,
      phase: "ApplyExtrinsic",
      extrinsic_index: 0,
      observed_at: at,
    })),
    accountEventRows: [
      {
        block_number: n,
        event_index: 0,
        extrinsic_index: 0,
        event_kind: "Withdraw",
        hotkey: null,
        coldkey: PAYER,
        netuid: null,
        uid: null,
        amount_tao: "0.001",
        alpha_amount: null,
        observed_at: at,
      },
    ],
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
    merged.accountEventRows.push(...one.accountEventRows);
  }
  return merged;
};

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
      return (await db.query(toPositionalPlaceholders(text), values))
        .rows as never[];
    },
  };
  const env = {
    NATIVE_PROJECTIONS: "enabled",
    NATIVE_CHAIN_READ_STORE: { tables: ["account_event_rows"], store },
  };
  return { db, core, store, env, statements };
}

/** What the keys must hold, derived from the events through the projection's
 * own derived table (its TypeScript `position` rule, not the migration's SQL
 * function), so the two spellings of the decoder rule are held equal. */
async function expected(db: PGlite) {
  const derived = chainCoreLakeTable("account_events", "mainnet");
  return (
    await db.query<{ k: string }>(
      `SELECT string_agg(concat_ws(',', netuid, uid, n, first_ms, last_ms), ';'
         ORDER BY concat_ws(',', netuid, uid, n, first_ms, last_ms)) AS k FROM (
         SELECT netuid, uid, count(*) AS n, min(observed_at) AS first_ms, max(observed_at) AS last_ms
         FROM ${derived} d WHERE event_kind = 'WeightsSet' GROUP BY netuid, uid) g`,
    )
  ).rows[0]!.k;
}

async function held(db: PGlite) {
  return (
    await db.query<{ k: string }>(
      `SELECT string_agg(concat_ws(',', netuid, uid, n, first_ms, last_ms), ';'
         ORDER BY concat_ws(',', netuid, uid, n, first_ms, last_ms)) AS k FROM (
         SELECT netuid, uid, count(*) AS n, min(observed_ms) AS first_ms, max(observed_ms) AS last_ms
         FROM chain.weight_sets GROUP BY netuid, uid) g`,
    )
  ).rows[0]!.k;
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

/** Every value a statement returns as a number where it is one, so an answer
 * from the database and one built in code compare by meaning. */
function numbers<T>(value: T): T {
  if (Array.isArray(value)) return value.map(numbers) as T;
  if (value && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, cell]) => [key, numbers(cell)]),
    ) as T;
  if (typeof value === "string" && /^-?\d+$/.test(value))
    return Number(value) as T;
  if (typeof value === "bigint") return Number(value) as T;
  return value;
}

const byKey = (rows: Record<string, unknown>[]) =>
  [...rows].sort((a, b) =>
    `${a.netuid},${a.uid}`.localeCompare(`${b.netuid},${b.uid}`),
  );

/** The lakehouse-shaped statements over the same rows, as the projection
 * lane ran them before 0079: no key table in the env, the chain core's
 * reader as the query. */
async function lakehouse(store: { query: never }) {
  const floors = {
    mainnet: await readChainCoreLakeFloors(store as never, "mainnet"),
  };
  return chainCoreProjectionReader(store as never, floors);
}

describe("the WeightsSet keys' trigger and the writer's fill", () => {
  test("from empty, the trigger keys every insert's WeightsSet events with the decoder's rule, and a re-send keys nothing twice", async () => {
    const { db, core } = await fresh();
    await db.exec(sql(KEYS));
    assert.deepEqual(await fill(db), []);
    for (let at = 0; at < BLOCKS; at += 60)
      await core.write("finney", range(at, at + 59));
    await core.write("finney", range(100, 159));
    assert.equal(await held(db), await expected(db));
    const counts = (
      await db.query<{ keys: number; events: number; nulls: number }>(
        `SELECT (SELECT count(*)::int FROM chain.weight_sets) AS keys,
           (SELECT count(*)::int FROM chain.events e JOIN chain.event_kinds k ON k.kind = e.kind
             WHERE k.name = 'WeightsSet') AS events,
           (SELECT count(*)::int FROM chain.weight_sets WHERE netuid IS NULL) AS nulls`,
      )
    ).rows[0]!;
    assert.equal(counts.keys, counts.events);
    // The garbage subnets and the negative one are no subnet, never a guess.
    assert.ok(counts.nulls > 0);
    await db.close();
  });

  test("the events held before the trigger are keyed by the writer's own inserts, a slice each", async () => {
    const { db, core } = await fresh();
    await core.write("finney", range(0, 99));
    await core.write("finney", range(110, 199));
    await db.exec(sql(KEYS));
    assert.deepEqual(await fill(db), [
      {
        first_block: String(BASE),
        last_block: String(BASE + 199),
        pending_through: String(BASE + 199),
      },
    ]);
    // The backfill's hole, keyed by the trigger, and one slice reaches the
    // whole held range (250 blocks a slice).
    await core.write("finney", range(100, 109));
    assert.equal((await fill(db))[0]!.pending_through, String(BASE - 1));
    await core.write("finney", range(200, BLOCKS - 1));
    assert.equal(await held(db), await expected(db));
    await db.close();
  });

  test("the trigger runs as the schema owner: a writer with no grant on the keys still keeps them, and cannot call either function", async () => {
    const { db, core } = await fresh();
    await db.exec(sql(KEYS));
    await core.write("finney", range(0, 9));
    await db.exec(`
      CREATE ROLE event_writer NOLOGIN;
      GRANT USAGE ON SCHEMA chain TO event_writer;
      GRANT SELECT, INSERT ON chain.events, chain.blocks, chain.event_kinds TO event_writer;`);
    for (const fn of ["chain.index_weight_sets()", "chain.fill_weight_sets()"])
      assert.equal(
        (
          await db.query<{ ok: boolean }>(
            "SELECT has_function_privilege('event_writer', $1, 'EXECUTE') AS ok",
            [fn],
          )
        ).rows[0]!.ok,
        false,
        fn,
      );
    const kind = (
      await db.query<{ kind: number }>(
        "SELECT kind FROM chain.event_kinds WHERE name = 'WeightsSet'",
      )
    ).rows[0]!.kind;
    await db.exec("SET ROLE event_writer");
    try {
      await db.query(
        `INSERT INTO chain.events (network_id, block_number, event_index, kind, phase, extrinsic_index, args)
         VALUES ('finney', $1, 90, $2, 0, NULL, '[[9], 33]'::jsonb)`,
        [BASE + 5, kind],
      );
    } finally {
      await db.exec("RESET ROLE");
    }
    const kept = await db.query<{ netuid: number; uid: number; at: string }>(
      `SELECT netuid, uid, observed_ms::text AS at FROM chain.weight_sets
       WHERE block_number = $1 AND event_index = 90`,
      [BASE + 5],
    );
    // The block's own time (its Timestamp.set), as the derived table reads it.
    assert.deepEqual(kept.rows, [
      { netuid: 9, uid: 33, at: String(T0 + 5 * HOUR) },
    ]);
    await db.close();
  });
});

describe("the WeightsSet rollups over the keys", () => {
  test("chain-weights' rollup answers from the keys what the statements answer from the events, at 1 and 7 days", async () => {
    const { db, core, store, env, statements } = await fresh();
    await core.write("finney", range(0, BLOCKS - 1));
    await db.exec(sql(KEYS));
    await core.write("finney", range(0, 9));
    assert.equal((await fill(db))[0]!.pending_through, String(BASE - 1));
    const query = await lakehouse(store as never);
    for (const windowDays of [1, 7]) {
      const before = await loadChainEventRollup({}, CHAIN_WEIGHTS_ROLLUP, {
        windowDays,
        now: NOW,
        query,
      });
      statements.length = 0;
      const keyed = await loadChainEventRollup(env, CHAIN_WEIGHTS_ROLLUP, {
        windowDays,
        now: NOW,
      });
      assert.ok(
        statements.some((text) => text.includes("FROM chain.weight_sets")),
        "the answer came from the keys",
      );
      assert.equal(before.kind, "answer");
      assert.equal(keyed.kind, "answer");
      if (before.kind !== "answer" || keyed.kind !== "answer") return;
      const old = numbers(before.rollup);
      assert.deepEqual(
        byKey(keyed.rollup.rows),
        byKey(old.rows),
        `${windowDays}d rows`,
      );
      assert.deepEqual(keyed.rollup.networkDistinct, old.networkDistinct);
      assert.equal(keyed.rollup.subnetCount, old.subnetCount);
      // Most active first.
      const counts = keyed.rollup.rows.map((row) => Number(row.weight_sets));
      assert.deepEqual(
        counts,
        [...counts].sort((a, b) => b - a),
      );
    }
    await db.close();
  });

  test("chain-weight-setters' rollup answers from the keys what the statements answer, chain-wide and for one subnet, totals over every group and the page capped", async () => {
    const { db, core, store, env } = await fresh();
    await core.write("finney", range(0, BLOCKS - 1));
    await db.exec(sql(KEYS));
    await core.write("finney", range(0, 9));
    const query = await lakehouse(store as never);
    for (const netuid of [undefined, 2]) {
      const before = await loadChainEventIdentityRollup(
        {},
        CHAIN_WEIGHTS_ROLLUP,
        { windowDays: 7, now: NOW, limit: 1000, netuid, query },
      );
      const keyed = await loadChainEventIdentityRollup(
        env,
        CHAIN_WEIGHTS_ROLLUP,
        { windowDays: 7, now: NOW, limit: 1000, netuid },
      );
      assert.equal(before.kind, "answer");
      assert.equal(keyed.kind, "answer");
      if (before.kind !== "answer" || keyed.kind !== "answer") return;
      const old = numbers(before.rollup);
      assert.deepEqual(
        byKey(keyed.rollup.rows),
        byKey(old.rows),
        `netuid ${netuid}`,
      );
      assert.deepEqual(keyed.rollup.totals, old.totals);
      if (netuid !== undefined)
        assert.ok(keyed.rollup.rows.every((row) => row.netuid === netuid));
    }
    const capped = await loadChainEventIdentityRollup(
      env,
      CHAIN_WEIGHTS_ROLLUP,
      {
        windowDays: 7,
        now: NOW,
        limit: 5,
      },
    );
    const whole = await loadChainEventIdentityRollup(
      env,
      CHAIN_WEIGHTS_ROLLUP,
      {
        windowDays: 7,
        now: NOW,
        limit: 1000,
      },
    );
    assert.equal(capped.kind, "answer");
    assert.equal(whole.kind, "answer");
    if (capped.kind !== "answer" || whole.kind !== "answer") return;
    assert.equal(capped.rollup.rows.length, 5);
    assert.deepEqual(capped.rollup.totals, whole.rollup.totals);
    assert.deepEqual(
      capped.rollup.rows.map((row) => row.weight_sets),
      whole.rollup.rows.slice(0, 5).map((row) => row.weight_sets),
    );
    await db.close();
  });

  test("an empty window is a measured empty, as the statements say", async () => {
    const { db, core, env } = await fresh();
    await core.write("finney", range(0, BLOCKS - 1));
    await db.exec(sql(KEYS));
    await core.write("finney", range(0, 9));
    const later = NOW + 30 * DAY;
    // The window lies wholly after the newest event: the keys hold nothing in
    // it, so both rollups measure an empty window.
    assert.deepEqual(
      await loadChainCoreWeightSetGroups(env, "mainnet", later - DAY),
      [],
    );
    assert.deepEqual(
      await loadChainEventRollup(env, CHAIN_WEIGHTS_ROLLUP, {
        windowDays: 1,
        now: later,
      }),
      { kind: "empty" },
    );
    assert.deepEqual(
      await loadChainEventIdentityRollup(env, CHAIN_WEIGHTS_ROLLUP, {
        windowDays: 1,
        now: later,
      }),
      { kind: "empty" },
    );
    await db.close();
  });

  test("the keys answer nothing they cannot hold whole, and the statements answer instead", async () => {
    const { db, core, store, env, statements } = await fresh();
    await core.write("finney", range(0, BLOCKS - 1));
    // Before 0079: no table, so the reader declines and the statements run.
    assert.equal(
      await loadChainCoreWeightSetGroups(env, "mainnet", NOW - 7 * DAY),
      undefined,
    );
    await db.exec(sql(KEYS));
    // No chain core bound at all.
    assert.equal(
      await loadChainCoreWeightSetGroups({}, "mainnet", NOW - 7 * DAY),
      undefined,
    );
    // The fill still above the window: the held events are not keyed yet.
    assert.equal(
      (await fill(db))[0]!.pending_through,
      String(BASE + BLOCKS - 1),
    );
    assert.equal(
      await loadChainCoreWeightSetGroups(env, "mainnet", NOW - 7 * DAY),
      undefined,
    );
    const query = await lakehouse(store as never);
    statements.length = 0;
    const answered = await loadChainEventRollup(env, CHAIN_WEIGHTS_ROLLUP, {
      windowDays: 7,
      now: NOW,
      query,
    });
    assert.equal(answered.kind, "answer");
    assert.ok(
      statements.some((text) => text.includes("WeightsSet")),
      "the statements answered while the fill was short",
    );
    // A window reaching below the events the core holds whole.
    await core.write("finney", range(0, 9));
    assert.notEqual(
      await loadChainCoreWeightSetGroups(env, "mainnet", NOW - 7 * DAY),
      undefined,
    );
    assert.equal(
      await loadChainCoreWeightSetGroups(env, "mainnet", T0 - DAY),
      undefined,
    );
    await db.close();
  });
});
