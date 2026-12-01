// Migration 0067: an account's event spans and a hotkey's day rollup beside
// the columnstore, kept by a statement trigger on chain.account_events, filled
// for the rows held before it by the writer itself, a slice per insert; and
// the two readers over them (src/chain-core-account-spans.ts,
// src/chain-core-account-days.ts), each held to the answer the rows give.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { beforeAll, describe, test } from "vitest";
import { createPgChainCore } from "../src/chain-core-pg.ts";
import type { ChainCoreRows } from "../src/chain-core-pg.ts";
import { loadIndexedAccountFeedPage } from "../src/indexed-account-feeds.ts";
import { loadChainCoreAccountDays } from "../src/chain-core-account-days.ts";
import { loadAccountHistoryColdTier } from "../src/account-history-cold-tier.ts";
import { currentChainCoreWindowAnswerGeneration } from "../src/chain-core-window.ts";
import {
  CHAIN_CORE_ACCOUNT_SPAN,
  spanRanges,
} from "../src/chain-core-account-spans.ts";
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
  "0066_chain_core_block_headers.sql",
];
const KEYS = "0067_chain_core_account_keys.sql";

const BASE = 9_700_000;
/** An hour a block, so a day is 24 blocks and the run spans 50 days. */
const T0 = Date.parse("2026-10-01T00:30:00Z");
const HOUR = 3_600_000;
const BLOCKS = 1200;
const key = (fill: number) => encodeAccountId32(new Uint8Array(32).fill(fill))!;
const BUSY_COLD = key(1);
const BUSY_HOT = key(2);
const SPARSE = key(3);
const OTHER = key(4);
const QUIET = key(5);
const hash = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;

/** Block BASE + i: the busy pair stakes on subnet i % 3 and pays a fee; the
 * sparse hotkey is staked on subnet 7 every 150th block and sends a transfer
 * every 400th. */
function block(i: number): ChainCoreRows {
  const n = BASE + i;
  const at = T0 + i * HOUR;
  const events: [string, string, Record<string, unknown>][] = [
    [
      "SubtensorModule",
      "StakeAdded",
      { coldkey: BUSY_COLD, hotkey: BUSY_HOT, netuid: i % 3, amount_tao: "1" },
    ],
    ["Balances", "Withdraw", { coldkey: BUSY_COLD, amount_tao: "0.001" }],
  ];
  if (i % 150 === 75)
    events.push([
      "SubtensorModule",
      "StakeAdded",
      { coldkey: OTHER, hotkey: SPARSE, netuid: 7, amount_tao: "2" },
    ]);
  if (i % 400 === 10)
    events.push([
      "Balances",
      "Transfer",
      { hotkey: SPARSE, coldkey: OTHER, amount_tao: "3" },
    ]);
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
    chainEventRows: events.map(([pallet, method], e) => ({
      block_number: n,
      event_index: e,
      pallet,
      method,
      args: "[]",
      phase: "ApplyExtrinsic",
      extrinsic_index: 0,
      observed_at: at,
    })),
    accountEventRows: events.map(([, method, fields], e) => ({
      block_number: n,
      event_index: e,
      extrinsic_index: 0,
      event_kind: method,
      hotkey: null,
      coldkey: null,
      netuid: null,
      uid: null,
      amount_tao: null,
      alpha_amount: null,
      observed_at: at,
      ...fields,
    })),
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
  const env = {
    NATIVE_PROJECTIONS: "enabled",
    NATIVE_CHAIN_READ_STORE: {
      tables: ["account_event_rows"],
      store: {
        query: async (text: string, values: unknown[] = []) =>
          (await db.query(toPositionalPlaceholders(text), values)).rows,
      },
    },
  };
  return { db, core, env };
}

/** What the keys must hold: derived from the rows themselves. */
async function expected(db: PGlite) {
  const spans = (
    await db.query<{ k: string }>(
      `SELECT string_agg(k, ';' ORDER BY k) AS k FROM (
         SELECT DISTINCT concat_ws(',', network_id, coldkey, 1, block_number / ${CHAIN_CORE_ACCOUNT_SPAN}) AS k
         FROM chain.account_events WHERE coldkey IS NOT NULL
         UNION SELECT DISTINCT concat_ws(',', network_id, hotkey, 2, block_number / ${CHAIN_CORE_ACCOUNT_SPAN})
         FROM chain.account_events WHERE hotkey IS NOT NULL) s`,
    )
  ).rows[0]!.k;
  const days = (
    await db.query<{ k: string }>(
      `SELECT string_agg(k, ';' ORDER BY k) AS k FROM (
         SELECT concat_ws(',', e.network_id, e.hotkey, (COALESCE(b.produced_at, b.observed_at) AT TIME ZONE 'UTC')::date,
           e.netuid, count(*), min(e.block_number), max(e.block_number), array_agg(DISTINCT e.kind ORDER BY e.kind)) AS k
         FROM chain.account_events e JOIN chain.blocks b ON b.network_id = e.network_id AND b.block_number = e.block_number
         WHERE e.hotkey IS NOT NULL AND e.netuid IS NOT NULL
         GROUP BY e.network_id, e.hotkey, (COALESCE(b.produced_at, b.observed_at) AT TIME ZONE 'UTC')::date,
           e.netuid) d`,
    )
  ).rows[0]!.k;
  return { spans, days };
}

async function held(db: PGlite) {
  const spans = (
    await db.query<{ k: string }>(
      `SELECT string_agg(concat_ws(',', network_id, account, side, span), ';'
         ORDER BY concat_ws(',', network_id, account, side, span)) AS k FROM chain.account_event_spans`,
    )
  ).rows[0]!.k;
  const days = (
    await db.query<{ k: string }>(
      `SELECT string_agg(concat_ws(',', network_id, hotkey, day, netuid, events, first_block, last_block, kinds), ';'
         ORDER BY concat_ws(',', network_id, hotkey, day, netuid, events, first_block, last_block, kinds)) AS k
       FROM chain.account_event_days`,
    )
  ).rows[0]!.k;
  return { spans, days };
}

const fill = async (db: PGlite) =>
  (
    await db.query<{
      first_block: string;
      last_block: string;
      pending_through: string;
    }>(
      "SELECT first_block::text, last_block::text, pending_through::text FROM chain.account_event_fill",
    )
  ).rows;

describe("the account keys' trigger and the writer's fill", () => {
  test("from empty, the trigger keeps every insert's spans and days, and a re-send counts nothing twice", async () => {
    const { db, core } = await fresh();
    await db.exec(sql(KEYS));
    assert.deepEqual(await fill(db), []);
    for (let at = 0; at < 300; at += 100)
      await core.write("finney", range(at, at + 99));
    await core.write("finney", range(150, 249));
    assert.deepEqual(await held(db), await expected(db));
    await db.close();
  });

  test("the rows held before the trigger are folded by the writer's own inserts, a slice each, exactly once", async () => {
    const { db, core } = await fresh();
    // Held before the keys existed, with a hole the backfill fills later.
    await core.write("finney", range(0, 299));
    await core.write("finney", range(310, 799));
    await db.exec(sql(KEYS));
    assert.deepEqual(await fill(db), [
      {
        first_block: String(BASE),
        last_block: String(BASE + 799),
        pending_through: String(BASE + 799),
      },
    ]);
    // The hole, inside the range the fill has not reached: its rows are the
    // fill's to count, and its own insert's slice reaches them.
    await core.write("finney", range(300, 309));
    assert.equal((await fill(db))[0]!.pending_through, String(BASE + 299));
    // The follower's next blocks, each insert folding the next slice.
    await core.write("finney", range(800, 899));
    assert.equal(
      (await fill(db))[0]!.pending_through,
      String(BASE - 1),
      "the fill has passed the first held block",
    );
    await core.write("finney", range(900, BLOCKS - 1));
    assert.deepEqual(await held(db), await expected(db));
    await db.close();
  });

  test("the trigger runs as the schema owner: a writer with no grant on the keys still keeps them, and cannot call either function", async () => {
    const { db, core } = await fresh();
    await db.exec(sql(KEYS));
    await core.write("finney", range(0, 9));
    await db.exec(`
      CREATE ROLE account_writer NOLOGIN;
      GRANT USAGE ON SCHEMA chain TO account_writer;
      GRANT SELECT, INSERT ON chain.account_events, chain.blocks TO account_writer;`);
    for (const fn of [
      "chain.index_account_events()",
      "chain.fill_account_events()",
    ])
      assert.equal(
        (
          await db.query<{ ok: boolean }>(
            "SELECT has_function_privilege('account_writer', $1, 'EXECUTE') AS ok",
            [fn],
          )
        ).rows[0]!.ok,
        false,
        fn,
      );
    const kind = (
      await db.query<{ kind: number }>(
        "SELECT kind FROM chain.event_kinds WHERE name = 'StakeAdded'",
      )
    ).rows[0]!.kind;
    const hot = (
      await db.query<{ account: string }>(
        "SELECT account::text FROM chain.accounts WHERE ss58 = $1",
        [BUSY_HOT],
      )
    ).rows[0]!.account;
    await db.exec("SET ROLE account_writer");
    try {
      await db.query(
        `INSERT INTO chain.account_events (network_id, block_number, event_index, kind, hotkey, netuid)
         VALUES ('finney', $1, 50, $2, $3, 9)`,
        [BASE + 5, kind, hot],
      );
    } finally {
      await db.exec("RESET ROLE");
    }
    const kept = await db.query<{ spans: number; days: number }>(
      `SELECT (SELECT count(*)::int FROM chain.account_event_spans WHERE account = $1 AND side = 2
           AND span = ${Math.floor((BASE + 5) / CHAIN_CORE_ACCOUNT_SPAN)}) AS spans,
         (SELECT count(*)::int FROM chain.account_event_days WHERE hotkey = $1 AND netuid = 9) AS days`,
      [hot],
    );
    assert.deepEqual(kept.rows[0], { spans: 1, days: 1 });
    await db.close();
  });
});

describe("the readers over the keys", () => {
  let db: PGlite;
  let env: Awaited<ReturnType<typeof fresh>>["env"];
  beforeAll(async () => {
    const made = await fresh();
    db = made.db;
    env = made.env;
    await db.exec(sql(KEYS));
    for (let at = 0; at < BLOCKS; at += 100)
      await made.core.write("finney", range(at, at + 99));
  });

  /** The same page twice: through the spans, then through one walk of the
   * window, which a pending fill forces. */
  async function bothWays<T>(read: () => Promise<T>) {
    const keyed = await read();
    await db.exec(
      `INSERT INTO chain.account_event_fill VALUES ('finney', ${BASE}, ${BASE}, ${BASE})`,
    );
    try {
      return { keyed, walked: await read() };
    } finally {
      await db.exec("DELETE FROM chain.account_event_fill");
    }
  }

  const positions = (
    rows:
      | { block_number: number | null; event_index: number | null }[]
      | null
      | undefined,
  ) => (rows ?? []).map((row) => [row.block_number, row.event_index]);

  test("a sparse account's pages, filters and cursor answer as the walk does", async () => {
    const both = (account: string, extra: Record<string, unknown> = {}) =>
      (["hotkey", "coldkey"] as const).map((side) => ({
        side,
        account,
        ...extra,
      }));
    for (const [selectors, limit, offset] of [
      [both(SPARSE), 5, 0],
      [both(SPARSE), 12, 3],
      [both(SPARSE, { kind: "Transfer" }), 10, 0],
      [both(SPARSE, { netuid: 7 }), 4, 0],
      [both(SPARSE, { counterparty: OTHER }), 6, 0],
      [both(SPARSE, { blockStart: BASE + 200, blockEnd: BASE + 900 }), 20, 0],
      [
        both(SPARSE, {
          observedStart: T0 + 300 * HOUR,
          observedEnd: T0 + 1000 * HOUR,
        }),
        20,
        0,
      ],
      [both(SPARSE, { cursor: [T0 + 700 * HOUR, BASE + 700, 0] }), 3, 0],
      [both(BUSY_HOT), 7, 0],
      [both(BUSY_COLD, { kind: "Withdraw" }), 5, 2],
      [both(QUIET), 5, 0],
      [both(SPARSE, { kind: "NoSuchKind" }), 5, 0],
      [both(SPARSE, { counterparty: QUIET }), 5, 0],
    ] as const) {
      const { keyed, walked } = await bothWays(() =>
        loadIndexedAccountFeedPage(env, selectors as never, limit, offset),
      );
      assert.deepEqual(
        positions(keyed),
        positions(walked),
        JSON.stringify(selectors),
      );
      assert.deepEqual(keyed, walked);
    }
    // The sparse account's rows really are spread: 8 stakes and 3 transfers
    // in 11 spans of the window's 12.
    const all = await loadIndexedAccountFeedPage(env, both(SPARSE), 50);
    assert.equal(all!.length, 11);
  });

  test("an aggregate reads every span of a sparse account, and walks the window for a busy one", async () => {
    const { keyed, walked } = await bothWays(async () => {
      const rows = await loadIndexedAccountFeedPage(
        env,
        [{ side: "coldkey", account: BUSY_COLD, blockStart: BASE }],
        3000,
      );
      return positions(rows);
    });
    assert.deepEqual(keyed, walked);
    assert.equal(keyed.length, 2 * BLOCKS);
  });

  test("merged spans are ranges clipped to the request", () => {
    assert.deepEqual(spanRanges([105, 104, 100], 10_450, 10_599), [
      [10_450, 10_599],
    ]);
    assert.deepEqual(spanRanges([105, 104, 100], 0, 99_999), [
      [10_400, 10_599],
      [10_000, 10_099],
    ]);
    assert.deepEqual(spanRanges([7], 900, 650), []);
  });

  test("a hotkey's days from the rollup are the fold of its rows", async () => {
    const fold = async (hotkey: string, netuid?: number) =>
      (
        await db.query<Record<string, unknown>>(
          `SELECT day, netuid, count(*)::int AS event_count, min(block_number)::int AS first_block,
             max(block_number)::int AS last_block, string_agg(DISTINCT event_kind, ',' ORDER BY event_kind) AS event_kinds
           FROM (SELECT to_char(to_timestamp(observed_at / 1000.0) AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day, *
             FROM chain.account_event_rows WHERE hotkey = $1 AND netuid IS NOT NULL
               ${netuid === undefined ? "" : `AND netuid = ${netuid}`}) r
           GROUP BY day, netuid ORDER BY day DESC, netuid DESC`,
          [hotkey],
        )
      ).rows;
    const days = await loadChainCoreAccountDays(env, BUSY_HOT, {
      startMs: Date.parse("2026-10-02T00:00:00Z"),
      need: 1000,
    });
    // The window's first day is whole only from genesis, so from the 2nd.
    const folded = (await fold(BUSY_HOT)).filter(
      (row) => String(row.day) >= "2026-10-02",
    );
    assert.equal(days!.olderThanMs, null);
    assert.deepEqual(days!.rows, folded);
    assert.equal(folded.length, 3 * 49);
    const one = await loadChainCoreAccountDays(env, SPARSE, {
      startMs: Date.parse("2026-10-02T00:00:00Z"),
      endMs: Date.parse("2026-10-30T23:59:59.999Z"),
      netuid: 7,
      need: 10,
    });
    assert.deepEqual(
      one!.rows,
      (await fold(SPARSE, 7)).filter(
        (row) =>
          String(row.day) >= "2026-10-02" && String(row.day) <= "2026-10-30",
      ),
    );
  });

  test("the history route answers a page the rollup fills, and labels one reaching below the window", async () => {
    const before = currentChainCoreWindowAnswerGeneration();
    const busy = (await loadAccountHistoryColdTier(env as never, BUSY_HOT, {
      limit: 5,
    })) as { days: Record<string, unknown>[] } | null;
    assert.equal(busy!.days.length, 5);
    assert.equal(busy!.days[0]!.day, "2026-11-19");
    assert.equal(currentChainCoreWindowAnswerGeneration(), before);
    // The sparse hotkey's groups do not fill the page, and nothing below the
    // window can be read: the rollup's whole days, labelled.
    const sparse = (await loadAccountHistoryColdTier(env as never, SPARSE, {
      limit: 50,
    })) as { days: Record<string, unknown>[] } | null;
    assert.equal(sparse!.days.length, 8);
    assert.equal(currentChainCoreWindowAnswerGeneration(), before + 1);
    // A request inside the window's whole days is whole, and not labelled.
    const inside = (await loadAccountHistoryColdTier(env as never, SPARSE, {
      limit: 50,
      from: "2026-10-05",
    })) as { days: Record<string, unknown>[] } | null;
    // Its first stake (block 75) is on 2026-10-04, before the request.
    assert.equal(inside!.days.length, 7);
    assert.equal(currentChainCoreWindowAnswerGeneration(), before + 1);
  });

  test("while the fill is pending the rollup does not answer, so no day is short", async () => {
    await db.exec(
      `INSERT INTO chain.account_event_fill VALUES ('finney', ${BASE}, ${BASE + 10}, ${BASE + 10})`,
    );
    try {
      assert.equal(
        await loadChainCoreAccountDays(env, BUSY_HOT, { startMs: 0, need: 5 }),
        undefined,
      );
    } finally {
      await db.exec("DELETE FROM chain.account_event_fill");
    }
  });
});
