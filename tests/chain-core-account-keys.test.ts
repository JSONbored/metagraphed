// Migration 0068: an account's event spans and a hotkey's day rollup beside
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
import { loadChainCoreAccountFeed } from "../src/chain-core-account-feed.ts";
import { RetainedHistoryUnavailableError } from "../src/retained-history-store.ts";
import {
  loadChainCoreAccountDays,
  loadChainCoreBlockTime,
} from "../src/chain-core-account-days.ts";
import {
  accountHistoryGeneratedAt,
  loadAccountHistoryColdTier,
} from "../src/account-history-cold-tier.ts";
import { currentChainCoreWindowAnswerGeneration } from "../src/chain-core-window.ts";
import {
  CHAIN_CORE_ACCOUNT_AGGREGATE_SPANS,
  CHAIN_CORE_ACCOUNT_SPAN,
  spanRanges,
  spanSelectors,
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
  "0067_chain_core_block_headers.sql",
];
const KEYS = "0068_chain_core_account_keys.sql";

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
    // fill's to count, and a later slice reaches them.
    await core.write("finney", range(300, 309));
    assert.equal((await fill(db))[0]!.pending_through, String(BASE + 549));
    // The follower's next blocks, each insert folding the next 250 blocks.
    const reached: string[] = [];
    for (let at = 800; at < BLOCKS; at += 100) {
      await core.write("finney", range(at, at + 99));
      reached.push((await fill(db))[0]!.pending_through);
    }
    assert.deepEqual(reached.slice(0, 3), [
      String(BASE + 299),
      String(BASE + 49),
      String(BASE - 1),
    ]);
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
      [both(SPARSE, { observedEnd: T0 + 100_000 * HOUR }), 20, 0],
      [both(SPARSE, { blockStart: BASE + 900, blockEnd: BASE + 800 }), 5, 0],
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

  test("only selectors that each name one account's side read through spans", () => {
    const one = { side: "hotkey" as const, account: SPARSE };
    assert.deepEqual(spanSelectors([one]), [one]);
    assert.equal(spanSelectors([one, { side: "all", account: SPARSE }]), null);
    assert.equal(spanSelectors([{ side: "coldkey", account: "*" }]), null);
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

  test("a history page is stamped with its newest group's block time, as the event feed stamps its newest row", async () => {
    // The busy hotkey stakes in every block, so its newest group ends in the
    // head's block, which is the newest row its event feed holds.
    const busy = (await loadAccountHistoryColdTier(env as never, BUSY_HOT, {
      limit: 5,
    }))!;
    const stamp = await accountHistoryGeneratedAt(env as never, busy);
    assert.equal(stamp, new Date(T0 + (BLOCKS - 1) * HOUR).toISOString());
    const feed = await loadIndexedAccountFeedPage(
      env,
      [{ side: "hotkey", account: BUSY_HOT }],
      1,
    );
    assert.equal(stamp, new Date(feed![0]!.observed_at!).toISOString());
    // A later page is stamped with its own newest group: the day before the
    // head's, whose last block is 23:30 that day.
    const later = (await loadAccountHistoryColdTier(env as never, BUSY_HOT, {
      limit: 3,
      offset: 3,
    }))!;
    assert.equal(later.days[0]!.day, "2026-11-18");
    assert.equal(
      await accountHistoryGeneratedAt(env as never, later),
      "2026-11-18T23:30:00.000Z",
    );
    // A page with no group carries no stamp, as every sibling's empty does.
    const quiet = (await loadAccountHistoryColdTier(env as never, QUIET, {
      limit: 5,
    }))!;
    assert.deepEqual(quiet.days, []);
    assert.equal(await accountHistoryGeneratedAt(env as never, quiet), null);
  });

  test("no core, a block it does not hold, a time it cannot read, or a failed read leaves the page unstamped", async () => {
    const page = (await loadAccountHistoryColdTier(env as never, BUSY_HOT, {
      limit: 1,
    }))!;
    assert.equal(
      await loadChainCoreBlockTime(env, BASE + 7),
      new Date(T0 + 7 * HOUR).toISOString(),
    );
    const answering = (query: () => Promise<unknown[]>) => ({
      NATIVE_CHAIN_READ_STORE: { store: { query } },
    });
    for (const bound of [
      {},
      answering(async () => []),
      answering(async () => [{ at: null }]),
      answering(async () => [{ at: "x" }]),
      answering(async () => {
        throw new Error("canceling statement due to statement timeout");
      }),
    ])
      assert.equal(await accountHistoryGeneratedAt(bound as never, page), null);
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

  test("an aggregate over an account in more spans than a walk of them is worth walks the window", async () => {
    // The directory answers as for an account busy across the window.
    const busy = {
      ...env,
      NATIVE_CHAIN_READ_STORE: {
        tables: ["account_event_rows"],
        store: {
          query: async (text: string, values: unknown[] = []) =>
            text.includes("FROM chain.account_event_spans")
              ? Array.from(
                  { length: CHAIN_CORE_ACCOUNT_AGGREGATE_SPANS + 1 },
                  (_, i) => ({ span: 97_011 - i }),
                )
              : env.NATIVE_CHAIN_READ_STORE.store.query(text, values),
        },
      },
    };
    const selectors = [
      { side: "hotkey" as const, account: SPARSE, blockStart: BASE },
    ];
    const read = (bound: unknown) =>
      loadChainCoreAccountFeed(
        bound,
        selectors,
        "mainnet",
        true,
        async (streams) => {
          const rows: number[] = [];
          for (const stream of streams)
            for await (const entry of stream)
              rows.push(entry.row.block_number!);
          return rows;
        },
      );
    const walked = await read(busy);
    assert.deepEqual(walked, await read(env));
    assert.equal(walked!.length, 11);
  });

  test("a page reads past a full directory read of spans its filters leave empty", async () => {
    // 300 spans of one hotkey's stakes on subnet 9 below the window's newest,
    // then one transfer older than all of them: the page asks for the
    // transfer, so the walk reads 256 spans, finds nothing, and reads on.
    const { db: deep, core, env: deepEnv } = await fresh();
    await deep.exec(sql(KEYS));
    await core.write("finney", range(0, 0));
    const id = (ss58: string) =>
      deep
        .query<{ account: string }>(
          "SELECT account::text FROM chain.accounts WHERE ss58 = $1",
          [ss58],
        )
        .then((r) => r.rows[0]!.account);
    const [hot, cold] = [await id(BUSY_HOT), await id(BUSY_COLD)];
    const top = BASE + 31_000;
    await deep.exec(`
      SELECT chain.ensure_partitions('finney', ${BASE}, ${top});
      INSERT INTO chain.blocks (network_id, block_number, block_hash, spec_version,
        produced_at, extrinsic_count, event_count, fee_rao, tip_rao, observed_at)
      SELECT 'finney', b, decode(lpad(to_hex(b), 64, '0'), 'hex'), 497,
        to_timestamp(${T0 / 1000} + (b - ${BASE}) * 12), 0, 1, 0, 0, now()
      FROM generate_series(${BASE + 1}, ${top}) b;
      INSERT INTO chain.account_events (network_id, block_number, event_index, kind, coldkey, hotkey, netuid)
      SELECT 'finney', ${BASE + 500} + g * 100, 0,
        (SELECT kind FROM chain.event_kinds WHERE name = 'StakeAdded'), ${cold}, ${hot}, 9
      FROM generate_series(0, 299) g;
      INSERT INTO chain.event_kinds (pallet, name) VALUES ('Balances', 'Transfer');
      INSERT INTO chain.account_events (network_id, block_number, event_index, kind, coldkey, hotkey)
      SELECT 'finney', ${BASE + 200}, 5, kind, ${cold}, ${hot} FROM chain.event_kinds WHERE name = 'Transfer';
      UPDATE chain.coverage SET complete_from = ${BASE}, complete_through = ${top};`);
    const page = await loadIndexedAccountFeedPage(
      deepEnv,
      [
        {
          side: "hotkey",
          account: BUSY_HOT,
          kind: "Transfer",
          blockStart: BASE,
        },
      ],
      5,
    );
    assert.deepEqual(
      page!.map((row) => [row.block_number, row.event_kind]),
      [[BASE + 200, "Transfer"]],
    );
    await deep.close();
  });

  test("the rollup's edges: no core, no whole window, a request below or above the whole days, and genesis", async () => {
    assert.equal(
      await loadChainCoreAccountDays({}, BUSY_HOT, { startMs: 0, need: 5 }),
      undefined,
    );
    assert.equal(
      await loadChainCoreAccountDays(
        env,
        BUSY_HOT,
        { startMs: 0, need: 5 },
        "testnet",
      ),
      undefined,
    );
    // Wholly before the first whole day: nothing from the rollup, and the
    // caller reads those days from the rows.
    assert.deepEqual(
      await loadChainCoreAccountDays(env, BUSY_HOT, {
        startMs: 0,
        endMs: Date.parse("2026-10-01T23:59:59.999Z"),
        need: 5,
      }),
      { rows: [], olderThanMs: Date.parse("2026-10-02T00:00:00Z") },
    );
    // Wholly after the head: whole, and empty.
    assert.deepEqual(
      await loadChainCoreAccountDays(env, BUSY_HOT, {
        startMs: Date.parse("2027-01-01T00:00:00Z"),
        need: 5,
      }),
      { rows: [], olderThanMs: null },
    );
    // From genesis the floor's own day is whole too.
    await db.exec(`
      INSERT INTO chain.blocks (network_id, block_number, block_hash, spec_version,
        produced_at, extrinsic_count, event_count, fee_rao, tip_rao, observed_at)
      VALUES ('finney', 0, decode(repeat('00', 32), 'hex'), 1,
        '2026-10-01T00:00:00Z', 0, 0, 0, 0, now());
      UPDATE chain.coverage SET complete_from = 0 WHERE family = 'account_events';`);
    try {
      const genesis = await loadChainCoreAccountDays(env, BUSY_HOT, {
        startMs: 0,
        need: 1000,
      });
      assert.equal(genesis!.olderThanMs, null);
      assert.equal(genesis!.rows.at(-1)!.day, "2026-10-01");
    } finally {
      await db.exec(`
        UPDATE chain.coverage SET complete_from = ${BASE} WHERE family = 'account_events';
        DELETE FROM chain.blocks WHERE block_number = 0;`);
    }
  });

  test("an account with no days in the window and an unreadable past is the window's empty series, labelled", async () => {
    // A coldkey, or a hotkey quiet since the floor: the rollup holds every
    // day of the window, none of them its, and the days below cannot be read.
    // The event feed answers that as an empty window; so does the history.
    const before = currentChainCoreWindowAnswerGeneration();
    const quiet = (await loadAccountHistoryColdTier(env as never, QUIET, {
      limit: 5,
    })) as { days: Record<string, unknown>[] } | null;
    assert.deepEqual(quiet!.days, []);
    assert.equal(currentChainCoreWindowAnswerGeneration(), before + 1);
    // With no window at all neither the rollup nor the rows can answer, and
    // the unreadable past still declines.
    await db.exec(`
      CREATE TEMP TABLE held_coverage AS
        SELECT * FROM chain.coverage WHERE family = 'account_events';
      DELETE FROM chain.coverage WHERE family = 'account_events';`);
    try {
      await assert.rejects(
        loadAccountHistoryColdTier(env as never, QUIET, { limit: 5 }),
        RetainedHistoryUnavailableError,
      );
    } finally {
      await db.exec(`
        INSERT INTO chain.coverage SELECT * FROM held_coverage;
        DROP TABLE held_coverage;`);
    }
  });
});
