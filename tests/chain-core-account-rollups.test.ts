// Migration 0093: each account's (side, UTC day, kind, subnet) totals beside
// the columnstore, kept by a statement trigger on chain.account_events and
// filled for the rows held before it by the writer itself, a slice per
// insert; and the readers over it (src/chain-core-account-rollups.ts), each
// held to the answer the rows' fold gives.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, beforeAll, describe, test, vi } from "vitest";
import { createPgChainCore } from "../src/chain-core-pg.ts";
import type { ChainCoreRows } from "../src/chain-core-pg.ts";
import {
  CHAIN_CORE_ACCOUNT_AGGREGATE_ROWS,
  loadChainCoreAccountGroups,
  loadChainCoreAccountTotals,
} from "../src/chain-core-account-feed.ts";
import {
  CHAIN_CORE_ACCOUNT_GROUPS,
  readAccountRollupGroups,
} from "../src/chain-core-account-rollups.ts";
import { loadIndexedAccountFeedGroups } from "../src/indexed-account-feeds.ts";
import { loadArchiveAccountGroups } from "../src/archive-account-feeds.ts";
import {
  loadAccountPrometheusColdTier,
  loadAccountRegistrationsColdTier,
  loadAccountServingColdTier,
  loadAccountStakeFlowColdTier,
  loadAccountSummaryColdTier,
} from "../src/account-feeds-cold-tier.ts";
import type { AccountFeedSelector } from "../src/history-account-feed.ts";
import type { AccountFeedGroup } from "../src/history-account-feed-groups.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";
import { RetainedHistoryUnavailableError } from "../src/retained-history-store.ts";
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
  "0068_chain_core_account_keys.sql",
];
const ROLLUPS = "0093_chain_core_account_rollups.sql";

const BASE = 9_700_000;
/** An hour a block, from half past midnight: a day is 24 blocks, block i on
 * day i / 24, and the run spans 50 days. */
const T0 = Date.parse("2026-10-01T00:30:00Z");
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const BLOCKS = 1200;
const HEAD_MS = T0 + (BLOCKS - 1) * HOUR;
const key = (fill: number) => encodeAccountId32(new Uint8Array(32).fill(fill))!;
const COLD = key(1);
const HOT = key(2);
const OTHER = key(4);
const QUIET = key(5);
const SELF = key(6);
const hash = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;

/** Block BASE + i. The cold key stakes onto the hot one on subnet i % 3 and
 * pays a fee every block, and unstakes every 5th; the hot key moves stake
 * every 4th (one amount in two missing) and serves its axon every 7th (no
 * amount at all). SELF is its own coldkey and hotkey every 40th block, sends
 * a transfer every 60th and receives one every 90th. */
function block(i: number): ChainCoreRows {
  const n = BASE + i;
  const at = T0 + i * HOUR;
  const events: [string, string, Record<string, unknown>][] = [
    [
      "SubtensorModule",
      "StakeAdded",
      {
        coldkey: COLD,
        hotkey: HOT,
        netuid: i % 3,
        amount_tao: "1.5",
        alpha_amount: "2",
      },
    ],
    ["Balances", "Withdraw", { coldkey: COLD, amount_tao: "0.001" }],
  ];
  if (i % 5 === 0)
    events.push([
      "SubtensorModule",
      "StakeRemoved",
      { coldkey: COLD, hotkey: HOT, netuid: i % 3, amount_tao: "0.5" },
    ]);
  if (i % 4 === 0)
    events.push([
      "SubtensorModule",
      "StakeMoved",
      {
        coldkey: OTHER,
        hotkey: HOT,
        netuid: 1,
        amount_tao: i % 8 === 0 ? null : "0.25",
      },
    ]);
  if (i % 7 === 0)
    events.push([
      "SubtensorModule",
      "AxonServed",
      { hotkey: HOT, netuid: i % 3 },
    ]);
  if (i % 40 === 3)
    events.push([
      "SubtensorModule",
      "StakeAdded",
      { coldkey: SELF, hotkey: SELF, netuid: 5, amount_tao: "3" },
    ]);
  if (i % 60 === 11)
    events.push([
      "Balances",
      "Transfer",
      { hotkey: SELF, coldkey: OTHER, amount_tao: "4" },
    ]);
  if (i % 90 === 17)
    events.push([
      "Balances",
      "Transfer",
      { hotkey: OTHER, coldkey: SELF, amount_tao: "6" },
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

type Store = { query: (text: string, values?: unknown[]) => Promise<unknown> };
const bound = (store: Store) => ({
  NATIVE_PROJECTIONS: "enabled",
  NATIVE_CHAIN_READ_STORE: { tables: ["account_event_rows"], store },
});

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
  const env = bound({
    query: async (text: string, values: unknown[] = []) =>
      (await db.query(toPositionalPlaceholders(text), values)).rows,
  });
  return { db, core, env };
}

/** What the rollup must hold: derived from the rows themselves, one side a
 * row, as the readers' sides define them. */
async function expected(db: PGlite) {
  return (
    await db.query<{ k: string | null }>(
      `SELECT string_agg(k, ';' ORDER BY k) AS k FROM (
         SELECT concat_ws(',', e.network_id, s.account, s.side,
           (COALESCE(b.produced_at, b.observed_at) AT TIME ZONE 'UTC')::date, e.kind, COALESCE(e.netuid, -1),
           count(*), COALESCE(sum(e.amount_rao)::text, 'none'), COALESCE(sum(e.alpha_rao)::text, 'none'),
           min(e.block_number), max(e.block_number)) AS k
         FROM chain.account_events e
         JOIN chain.blocks b ON b.network_id = e.network_id AND b.block_number = e.block_number
         CROSS JOIN LATERAL (
           SELECT e.coldkey AS account, CASE WHEN e.coldkey = e.hotkey THEN 3 ELSE 1 END AS side
           WHERE e.coldkey IS NOT NULL
           UNION ALL SELECT e.hotkey, 2 WHERE e.hotkey IS NOT NULL AND e.hotkey IS DISTINCT FROM e.coldkey) s
         GROUP BY e.network_id, s.account, s.side, (COALESCE(b.produced_at, b.observed_at) AT TIME ZONE 'UTC')::date,
           e.kind, COALESCE(e.netuid, -1)) d`,
    )
  ).rows[0]!.k;
}

async function held(db: PGlite) {
  return (
    await db.query<{ k: string | null }>(
      `SELECT string_agg(k, ';' ORDER BY k) AS k FROM (
         SELECT concat_ws(',', network_id, account, side, day, kind, netuid, events,
           COALESCE(amount_rao::text, 'none'), COALESCE(alpha_rao::text, 'none'), first_block, last_block) AS k
         FROM chain.account_event_rollups) r`,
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
      "SELECT first_block::text, last_block::text, pending_through::text FROM chain.account_event_rollup_fill",
    )
  ).rows;

/** A fill with every block the readers ask for still to fold: the rows'
 * fold is then all there is. */
const PENDING = `INSERT INTO chain.account_event_rollup_fill VALUES ('finney', ${BASE}, ${BASE + 10_000}, ${BASE + 10_000})`;

describe("the rollup's trigger and the writer's fill", () => {
  test("from empty, the trigger keeps every insert's totals, and a re-send counts nothing twice", async () => {
    const { db, core } = await fresh();
    await db.exec(sql(ROLLUPS));
    assert.deepEqual(await fill(db), []);
    for (let at = 0; at < 300; at += 100)
      await core.write("finney", range(at, at + 99));
    await core.write("finney", range(150, 249));
    const want = await expected(db);
    assert.equal(await held(db), want);
    // Every side is held: as coldkey only, as hotkey only, and as both.
    assert.deepEqual(
      (
        await db.query<{ side: number }>(
          "SELECT DISTINCT side FROM chain.account_event_rollups ORDER BY side",
        )
      ).rows.map((row) => row.side),
      [1, 2, 3],
    );
    await db.close();
  });

  test("the rows held before it are folded by the writer's own inserts, a slice each, exactly once", async () => {
    const { db, core } = await fresh();
    // Held before the rollup existed, with a hole the backfill fills later.
    await core.write("finney", range(100, 399));
    await core.write("finney", range(410, 799));
    await db.exec(sql(ROLLUPS));
    assert.deepEqual(await fill(db), [
      {
        first_block: String(BASE + 100),
        last_block: String(BASE + 799),
        pending_through: String(BASE + 799),
      },
    ]);
    // The hole, inside the range the fill has not reached: its rows are the
    // fill's to count, and a later slice reaches them. A re-send of blocks
    // held whole writes no account event, so no trigger fires and no slice
    // rides on it.
    await core.write("finney", range(400, 409));
    assert.equal((await fill(db))[0]!.pending_through, String(BASE + 549));
    await core.write("finney", range(200, 210));
    assert.equal((await fill(db))[0]!.pending_through, String(BASE + 549));
    // The backfill below the fill's first block: the trigger's to count.
    await core.write("finney", range(0, 99));
    const reached = [(await fill(db))[0]!.pending_through];
    // The follower's next blocks, each insert folding the next 250 blocks.
    for (let at = 800; at < 1000; at += 100) {
      await core.write("finney", range(at, at + 99));
      reached.push((await fill(db))[0]!.pending_through);
    }
    assert.deepEqual(reached, [
      String(BASE + 299),
      String(BASE + 99),
      String(BASE + 99),
    ]);
    assert.equal(await held(db), await expected(db));
    await db.close();
  });

  test("a slice that fails is a warning, and the insert it rides on lands", async () => {
    const { db, core } = await fresh();
    await core.write("finney", range(0, 9));
    await db.exec(sql(ROLLUPS));
    // A record the fill cannot write back: its slice fails, inside its own
    // subtransaction, and the follower's block is written regardless.
    await db.exec(`
      ALTER TABLE chain.account_event_rollup_fill ADD CONSTRAINT frozen CHECK (pending_through = ${BASE + 9});`);
    await core.write("finney", range(10, 10));
    assert.equal((await fill(db))[0]!.pending_through, String(BASE + 9));
    assert.equal(
      (
        await db.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM chain.account_events WHERE block_number = ${BASE + 10}`,
        )
      ).rows[0]!.n,
      block(10).accountEventRows.length,
    );
    await db.close();
  });

  test("the trigger runs as the schema owner: a writer with no grant on the rollup still keeps it, and cannot call either function", async () => {
    const { db, core } = await fresh();
    await db.exec(sql(ROLLUPS));
    await core.write("finney", range(0, 9));
    await db.exec(`
      CREATE ROLE rollup_writer NOLOGIN;
      GRANT USAGE ON SCHEMA chain TO rollup_writer;
      GRANT SELECT, INSERT ON chain.account_events, chain.blocks TO rollup_writer;`);
    for (const fn of [
      "chain.roll_up_account_events()",
      "chain.fill_account_event_rollups()",
    ])
      assert.equal(
        (
          await db.query<{ ok: boolean }>(
            "SELECT has_function_privilege('rollup_writer', $1, 'EXECUTE') AS ok",
            [fn],
          )
        ).rows[0]!.ok,
        false,
        fn,
      );
    for (const table of [
      "chain.account_event_rollups",
      "chain.account_event_rollup_fill",
    ])
      assert.equal(
        (
          await db.query<{ ok: boolean }>(
            "SELECT has_table_privilege('rollup_writer', $1, 'INSERT') AS ok",
            [table],
          )
        ).rows[0]!.ok,
        false,
        table,
      );
    const kind = (
      await db.query<{ kind: number }>(
        "SELECT kind FROM chain.event_kinds WHERE name = 'StakeAdded'",
      )
    ).rows[0]!.kind;
    const hot = (
      await db.query<{ account: string }>(
        "SELECT account::text FROM chain.accounts WHERE ss58 = $1",
        [HOT],
      )
    ).rows[0]!.account;
    await db.exec("SET ROLE rollup_writer");
    try {
      await db.query(
        `INSERT INTO chain.account_events (network_id, block_number, event_index, kind, hotkey, netuid, amount_rao)
         VALUES ('finney', $1, 50, $2, $3, 9, 7)`,
        [BASE + 5, kind, hot],
      );
    } finally {
      await db.exec("RESET ROLE");
    }
    assert.deepEqual(
      (
        await db.query<Record<string, unknown>>(
          `SELECT side, events, amount_rao::text AS tao FROM chain.account_event_rollups
           WHERE account = $1 AND netuid = 9`,
          [hot],
        )
      ).rows,
      [{ side: 2, events: 1, tao: "7" }],
    );
    await db.close();
  });
});

/** A group's comparable form: the fold sums TAO as floats, the rollup as
 * exact rao, so amounts compare to the rao. */
const normal = (groups: AccountFeedGroup[] | null | undefined) =>
  groups == null
    ? groups
    : groups
        .map((g) => [
          g.event_kind,
          g.netuid,
          g.event_count,
          g.first_block,
          g.last_block,
          g.first_observed,
          g.last_observed,
          g.total_tao === null ? null : Number(g.total_tao.toFixed(9)),
          g.total_alpha === null ? null : Number(g.total_alpha.toFixed(9)),
        ])
        .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));

/** The selectors a windowed route builds (indexedAccountWindow): each kind on
 * each side, from one start time. */
const windowed = (
  account: string,
  kinds: (string | null)[],
  sides: ("hotkey" | "coldkey")[],
  observedStart?: number,
): AccountFeedSelector[] =>
  kinds.flatMap((kind) =>
    sides.map((side) => ({
      side,
      account,
      ...(kind === null ? {} : { kind }),
      ...(observedStart === undefined ? {} : { observedStart }),
    })),
  );

describe("the readers over the rollup", () => {
  let db: PGlite;
  let env: ReturnType<typeof bound>;
  beforeAll(async () => {
    const made = await fresh();
    db = made.db;
    env = made.env;
    await db.exec(sql(ROLLUPS));
    for (let at = 0; at < BLOCKS; at += 100)
      await made.core.write("finney", range(at, at + 99));
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** The same read twice: from the rollup, then from the rows' fold, which a
   * pending fill forces. */
  async function bothWays<T>(read: () => Promise<T>) {
    const rolled = await read();
    await db.exec(PENDING);
    try {
      return { rolled, folded: await read() };
    } finally {
      await db.exec("DELETE FROM chain.account_event_rollup_fill");
    }
  }

  test("a windowed fold from the rollup is the rows' fold: partial first days, midnights, the head's day, every side", async () => {
    const STAKES = ["StakeAdded", "StakeRemoved"];
    const cases: [string, AccountFeedSelector[]][] = [];
    for (const [label, start] of [
      ["7 days, from mid-morning", HEAD_MS - 7 * DAY - 3.25 * HOUR],
      ["30 days, at a block's own time", HEAD_MS - 30 * DAY],
      ["a midnight", Date.parse("2026-11-03T00:00:00Z")],
      ["the floor's own time", T0],
      ["inside the head's day", HEAD_MS - 2 * HOUR - 1],
    ] as const) {
      cases.push(
        [
          `${label}: stake flow`,
          windowed(HOT, STAKES, ["hotkey", "coldkey"], start),
        ],
        [
          `${label}: the coldkey's fees`,
          windowed(COLD, ["Withdraw"], ["hotkey", "coldkey"], start),
        ],
        [
          `${label}: stake moves, an amount in two missing`,
          windowed(HOT, ["StakeMoved"], ["hotkey", "coldkey"], start),
        ],
        [
          `${label}: serving, no amounts`,
          windowed(HOT, ["AxonServed"], ["hotkey"], start),
        ],
        [
          `${label}: an account on both sides, every kind`,
          windowed(SELF, [null], ["hotkey", "coldkey"], start),
        ],
        [
          `${label}: its coldkey side`,
          windowed(SELF, [null], ["coldkey"], start),
        ],
        [
          `${label}: its hotkey side`,
          windowed(SELF, ["StakeAdded", "Transfer"], ["hotkey"], start),
        ],
      );
    }
    let answered = 0;
    for (const [label, selectors] of cases) {
      const { rolled, folded } = await bothWays(() =>
        loadIndexedAccountFeedGroups(env, selectors),
      );
      assert.ok(Array.isArray(rolled), label);
      assert.deepEqual(normal(rolled), normal(folded), label);
      if (rolled.length > 0) answered += 1;
    }
    assert.ok(answered >= 30, `${answered} of ${cases.length} non-empty`);
  });

  test("while the fill runs, a range wholly above what it has still to fold answers from the rollup, and one reaching into it declines", async () => {
    const STAKES = ["StakeAdded", "StakeRemoved"];
    // Seven days back starts near block BASE + 1030; thirty near BASE + 480.
    const recent = windowed(
      HOT,
      STAKES,
      ["hotkey", "coldkey"],
      HEAD_MS - 7 * DAY,
    );
    const older = windowed(
      HOT,
      STAKES,
      ["hotkey", "coldkey"],
      HEAD_MS - 30 * DAY,
    );
    const whole = await loadChainCoreAccountGroups(env, recent, "mainnet");
    assert.ok(whole && whole.length > 0);
    const byBlock = (low: number) =>
      readAccountRollupGroups(
        env.NATIVE_CHAIN_READ_STORE.store as never,
        "finney",
        {
          account: HOT,
          sides: new Set(["hotkey", "coldkey"] as const),
          kinds: null,
          low,
          head: BASE + BLOCKS - 1,
        },
      );
    // The fill has folded down to block BASE + 601: BASE to BASE + 600 are
    // still its to fold.
    await db.exec(
      `INSERT INTO chain.account_event_rollup_fill VALUES ('finney', ${BASE}, ${BASE + BLOCKS - 1}, ${BASE + 600})`,
    );
    try {
      assert.deepEqual(
        normal(await loadChainCoreAccountGroups(env, recent, "mainnet")),
        normal(whole),
      );
      // Reaching into them, the rollup declines and the rows' fold answers.
      assert.equal(
        await loadChainCoreAccountGroups(env, older, "mainnet"),
        undefined,
      );
      assert.ok((await loadIndexedAccountFeedGroups(env, older))!.length > 0);
      // By block, the first block above them is the lowest a read starts at.
      assert.equal(await byBlock(BASE + 600), undefined);
      assert.deepEqual(
        normal(await byBlock(BASE + 601)),
        normal(
          await loadIndexedAccountFeedGroups(
            env,
            (["hotkey", "coldkey"] as const).map((side) => ({
              side,
              account: HOT,
              blockStart: BASE + 601,
            })),
          ),
        ),
      );
    } finally {
      await db.exec("DELETE FROM chain.account_event_rollup_fill");
    }
  });

  test("the rollup answers what the fold answers with nothing, and declines what it declines", async () => {
    const at = HEAD_MS - 7 * DAY;
    for (const selectors of [
      windowed(QUIET, ["StakeAdded"], ["hotkey", "coldkey"], at),
      windowed(HOT, ["NoSuchKind"], ["hotkey"], at),
      windowed(HOT, ["Withdraw"], ["hotkey"], at),
      // After the head: nothing in the window yet.
      windowed(HOT, ["StakeAdded"], ["hotkey"], HEAD_MS + DAY),
    ]) {
      const { rolled, folded } = await bothWays(() =>
        loadIndexedAccountFeedGroups(env, selectors),
      );
      assert.deepEqual(rolled, [], JSON.stringify(selectors));
      assert.deepEqual(folded, []);
    }
    // Starting before the floor's own time, the window cannot be whole:
    // neither answers, and the route says the history is unavailable.
    const below = windowed(HOT, ["StakeAdded"], ["hotkey"], T0 - 1);
    assert.equal(
      await loadChainCoreAccountGroups(env, below, "mainnet"),
      undefined,
    );
    await assert.rejects(
      loadIndexedAccountFeedGroups(env, below),
      RetainedHistoryUnavailableError,
    );
  });

  test("an account's totals above a cut are the rows' fold, the cut's day read from its rows", async () => {
    for (const account of [COLD, HOT, SELF]) {
      for (const above of [BASE - 1, BASE + 507, BASE + 1195]) {
        const both = (["hotkey", "coldkey"] as const).map((side) => ({
          side,
          account,
        }));
        const { rolled, folded } = await bothWays(() =>
          loadChainCoreAccountTotals(env, both, "mainnet", above),
        );
        const fold = await loadIndexedAccountFeedGroups(
          env,
          both.map((selector) => ({ ...selector, blockStart: above + 1 })),
        );
        assert.deepEqual(normal(rolled), normal(fold), `${account} ${above}`);
        assert.deepEqual(normal(folded), normal(fold));
      }
    }
    // One side alone, and two accounts' sides, which only the rows answer.
    const pair = [
      { side: "hotkey" as const, account: HOT },
      { side: "coldkey" as const, account: SELF },
    ];
    assert.deepEqual(
      normal(
        await loadChainCoreAccountTotals(env, pair, "mainnet", BASE + 600),
      ),
      normal(
        await loadIndexedAccountFeedGroups(
          env,
          pair.map((selector) => ({ ...selector, blockStart: BASE + 601 })),
        ),
      ),
    );
    const cold = [{ side: "coldkey" as const, account: SELF }];
    assert.deepEqual(
      normal(await loadChainCoreAccountTotals(env, cold, "mainnet", BASE - 1)),
      normal(
        await loadIndexedAccountFeedGroups(env, [
          { ...cold[0]!, blockStart: BASE },
        ]),
      ),
    );
  });

  test("the windowed routes answer from the rollup as they did from the rows", async () => {
    // Now is a quarter past five on the day after the head's.
    vi.spyOn(Date, "now").mockReturnValue(HEAD_MS + 4.75 * HOUR);
    for (const window of ["7d", "30d"]) {
      const { rolled, folded } = await bothWays(() =>
        loadAccountStakeFlowColdTier(env as never, HOT, { window }),
      );
      assert.ok(rolled!.data.subnets.length === 3, window);
      assert.deepEqual(rolled!.data, folded!.data, window);
      assert.equal(rolled!.generatedAt, folded!.generatedAt);
      const registrations = await bothWays(() =>
        loadAccountRegistrationsColdTier(env as never, HOT, { window }),
      );
      assert.deepEqual(registrations.rolled, registrations.folded);
    }
    // 90 days reach below the floor: neither the rollup nor the rows answer.
    await assert.rejects(
      loadAccountStakeFlowColdTier(env as never, HOT, { window: "90d" }),
      RetainedHistoryUnavailableError,
    );
  });

  test("an account's prometheus footprint is stamped with its newest announcement, as its serving is", async () => {
    vi.spyOn(Date, "now").mockReturnValue(HEAD_MS + 4.75 * HOUR);
    // The fixture announces no telemetry endpoint, as the chain has not
    // lately: a measured zero, unstamped, as every sibling's empty is.
    const none = await loadAccountPrometheusColdTier(env as never, HOT, {
      window: "7d",
    });
    assert.ok(none);
    assert.equal(none.data.total_announcements, 0);
    assert.equal(none.data.degraded, undefined);
    assert.equal(none.generatedAt, null);
    const serving = await loadAccountServingColdTier(env as never, HOT, {
      window: "7d",
    });
    assert.ok(serving?.generatedAt, "serving is stamped");
    // One announcement in the head's day, three blocks below the head.
    const at = BLOCKS - 3;
    await db.exec("BEGIN");
    try {
      await db.exec(`
        INSERT INTO chain.event_kinds (pallet, name)
          VALUES ('SubtensorModule', 'PrometheusServed');
        INSERT INTO chain.account_events
          (network_id, block_number, event_index, kind, hotkey, netuid)
        SELECT 'finney', ${BASE + at}, 90, k.kind, a.account, 4
        FROM chain.event_kinds k, chain.accounts a
        WHERE k.name = 'PrometheusServed' AND a.ss58 = '${HOT}';`);
      const { rolled, folded } = await bothWays(() =>
        loadAccountPrometheusColdTier(env as never, HOT, { window: "7d" }),
      );
      assert.ok(rolled);
      assert.equal(rolled.data.total_announcements, 1);
      assert.equal(rolled.data.dominant_netuid, 4);
      assert.equal(rolled.generatedAt, new Date(T0 + at * HOUR).toISOString());
      assert.deepEqual(rolled, folded);
    } finally {
      await db.exec("ROLLBACK");
    }
  });

  test("only one account's sides crossed with its kinds, from one start time, read the rollup", async () => {
    const refused: Store = {
      query: async () => {
        throw new Error("a refused selection reads nothing");
      },
    };
    const at = HEAD_MS - DAY;
    for (const selectors of [
      [],
      [{ side: "all" as const, account: "*", observedStart: at }],
      [
        { side: "hotkey" as const, account: HOT, observedStart: at },
        { side: "coldkey" as const, account: COLD, observedStart: at },
      ],
      [
        { side: "hotkey" as const, account: HOT, observedStart: at },
        { side: "coldkey" as const, account: HOT, observedStart: at + 1 },
      ],
      [{ side: "hotkey" as const, account: HOT, observedStart: at, netuid: 1 }],
      [{ side: "hotkey" as const, account: HOT, blockStart: BASE }],
      [
        { side: "hotkey" as const, account: HOT, kind: "StakeAdded" },
        { side: "hotkey" as const, account: HOT, kind: "StakeAdded" },
      ],
      // Not every side with every kind.
      [
        { side: "hotkey" as const, account: HOT, kind: "StakeAdded" },
        { side: "coldkey" as const, account: HOT, kind: "StakeRemoved" },
      ],
      // Every kind beside one kind.
      [
        { side: "hotkey" as const, account: HOT },
        { side: "hotkey" as const, account: HOT, kind: "StakeAdded" },
      ],
    ] as AccountFeedSelector[][])
      assert.equal(
        await loadChainCoreAccountGroups(bound(refused), selectors, "mainnet"),
        undefined,
        JSON.stringify(selectors),
      );
    // No core bound: nothing to answer from.
    assert.equal(
      await loadChainCoreAccountGroups(
        {},
        windowed(HOT, ["StakeAdded"], ["hotkey"], at),
        "mainnet",
      ),
      undefined,
    );
  });

  test("a failed rollup read is logged and the rows answer as before", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const failing = (thrown: unknown) =>
      bound({
        query: async (text: string, values: unknown[] = []) => {
          if (text.includes("account_event_rollup")) throw thrown;
          return (await db.query(toPositionalPlaceholders(text), values)).rows;
        },
      });
    const both = (["hotkey", "coldkey"] as const).map((side) => ({
      side,
      account: HOT,
    }));
    for (const thrown of [new Error("statement timeout"), "dropped"]) {
      assert.deepEqual(
        normal(
          await loadChainCoreAccountTotals(
            failing(thrown),
            both,
            "mainnet",
            BASE + 900,
          ),
        ),
        normal(
          await loadChainCoreAccountTotals(env, both, "mainnet", BASE + 900),
        ),
      );
      const selectors = windowed(
        HOT,
        ["StakeAdded"],
        ["hotkey"],
        HEAD_MS - DAY,
      );
      assert.equal(
        await loadChainCoreAccountGroups(failing(thrown), selectors, "mainnet"),
        undefined,
      );
      assert.deepEqual(
        normal(await loadIndexedAccountFeedGroups(failing(thrown), selectors)),
        normal(await loadIndexedAccountFeedGroups(env, selectors)),
      );
    }
    const logged = errors.mock.calls.map(([line]) => JSON.parse(String(line)));
    assert.deepEqual(
      logged.map((line) => [line.event, line.ok, line.reason]),
      [
        ["chain-core-account-rollup", false, "statement timeout"],
        ["chain-core-account-rollup", false, "statement timeout"],
        ["chain-core-account-rollup", false, "statement timeout"],
        ["chain-core-account-rollup", false, "dropped"],
        ["chain-core-account-rollup", false, "dropped"],
        ["chain-core-account-rollup", false, "dropped"],
      ],
    );
  });

  test("a plan or a total the rollup cannot vouch for declines", async () => {
    const plan = {
      rolled: true,
      account: "7",
      kinds: "1,2",
      low: String(BASE),
      start_day: "2026-10-01",
      head_day: "2026-11-19",
      day: null,
      lo: null,
      hi: null,
    };
    const group = {
      event_kind: "StakeAdded",
      netuid: "1",
      event_count: "3",
      total_tao: "4.5",
      total_alpha: null,
      first_block: String(BASE),
      last_block: String(BASE + 2),
      first_observed: String(T0),
      last_observed: String(T0 + 2 * HOUR),
      inside: true,
    };
    const answering = (planRows: unknown[], groups: unknown[]) => ({
      query: async <Row>(text: string) =>
        (text.includes("account_event_rollup_fill")
          ? planRows
          : groups) as Row[],
    });
    const request = {
      account: HOT,
      sides: new Set(["hotkey" as const]),
      kinds: null,
      low: BASE,
      head: BASE + BLOCKS - 1,
    };
    const read = (planRows: unknown[], groups: unknown[] = [group]) =>
      readAccountRollupGroups(answering(planRows, groups), "finney", request);
    assert.deepEqual(await read([plan]), [
      {
        event_kind: "StakeAdded",
        netuid: 1,
        event_count: 3,
        total_tao: 4.5,
        total_alpha: null,
        first_block: BASE,
        last_block: BASE + 2,
        first_observed: T0,
        last_observed: T0 + 2 * HOUR,
      },
    ]);
    // A fill still to run, a plan with no rows, or no days to cut by.
    for (const rows of [
      [{ ...plan, rolled: false }],
      [],
      [{ ...plan, start_day: null }],
      [{ ...plan, head_day: null }],
    ])
      assert.equal(await read(rows), undefined, JSON.stringify(rows));
    // A day summed whole that reaches outside the range, or past the fold's
    // group bound.
    assert.equal(await read([plan], [{ ...group, inside: false }]), undefined);
    assert.equal(
      await read([plan], new Array(CHAIN_CORE_ACCOUNT_GROUPS + 1).fill(group)),
      undefined,
    );
    assert.deepEqual(
      (await read([plan], [{ ...group, event_kind: null }]))!.map(
        (g) => g.event_kind,
      ),
      [null],
    );
  });
});

describe("a busy account past the rows' bound", () => {
  /** 30 of a validator's events a block, a block an hour for 100 days:
   * 72,000 events, past the 50,000 any fold of rows may read. */
  const BUSY_BLOCKS = 2400;
  const PER_BLOCK = 30;
  const VALIDATOR = key(9);
  const NOMINATOR = key(10);
  let db: PGlite;
  let env: ReturnType<typeof bound>;

  beforeAll(async () => {
    const made = await fresh();
    db = made.db;
    env = made.env;
    await db.exec(sql(ROLLUPS));
    await made.core.write("finney", range(0, 0));
    const first = BASE + 1;
    const last = BASE + BUSY_BLOCKS;
    await db.exec(`
      SELECT chain.ensure_partitions('finney', ${first}, ${last});
      INSERT INTO chain.accounts (public_key, ss58, first_network_id, first_block)
      VALUES (decode(repeat('09', 32), 'hex'), '${VALIDATOR}', 'finney', ${first}),
        (decode(repeat('0a', 32), 'hex'), '${NOMINATOR}', 'finney', ${first});
      INSERT INTO chain.blocks (network_id, block_number, block_hash, spec_version,
        produced_at, extrinsic_count, event_count, fee_rao, tip_rao, observed_at)
      SELECT 'finney', b, decode(lpad(to_hex(b), 64, '0'), 'hex'), 497,
        to_timestamp(${T0 / 1000} + (b - ${BASE}) * 3600), 0, ${PER_BLOCK}, 0, 0, now()
      FROM generate_series(${first}, ${last}) b;
      INSERT INTO chain.account_events (network_id, block_number, event_index, kind, coldkey, hotkey,
        netuid, amount_rao, alpha_rao)
      SELECT 'finney', b, i, (SELECT kind FROM chain.event_kinds
          WHERE name = CASE WHEN i % 3 = 0 THEN 'StakeRemoved' ELSE 'StakeAdded' END),
        (SELECT account FROM chain.accounts WHERE ss58 = '${NOMINATOR}'),
        (SELECT account FROM chain.accounts WHERE ss58 = '${VALIDATOR}'),
        (b + i) % 4, 1000000000 + i, 2000000000
      FROM generate_series(${first}, ${last}) b, generate_series(1, ${PER_BLOCK}) i;
      UPDATE chain.coverage SET complete_through = ${last};`);
  }, 120_000);

  /** The ground truth: the view's rows grouped in SQL. */
  async function truth(where: string) {
    return (
      await db.query<Record<string, unknown>>(
        `SELECT event_kind, netuid, count(*)::int AS event_count,
           (sum(amount_tao::numeric))::float8 AS total_tao, (sum(alpha_amount::numeric))::float8 AS total_alpha,
           min(block_number)::int AS first_block, max(block_number)::int AS last_block,
           min(observed_at)::float8 AS first_observed, max(observed_at)::float8 AS last_observed
         FROM chain.account_event_rows WHERE hotkey = $1 AND ${where}
         GROUP BY event_kind, netuid`,
        [VALIDATOR],
      )
    ).rows as unknown as AccountFeedGroup[];
  }

  test("its windowed stake flow is answered whole from the rollup, where the rows' fold declined", async () => {
    const start = T0 + 20 * DAY + 7 * HOUR;
    const selectors = windowed(
      VALIDATOR,
      ["StakeAdded", "StakeRemoved"],
      ["hotkey", "coldkey"],
      start,
    );
    const groups = await loadIndexedAccountFeedGroups(env, selectors);
    const events = groups!.reduce((sum, g) => sum + g.event_count, 0);
    assert.ok(events > CHAIN_CORE_ACCOUNT_AGGREGATE_ROWS, `${events} events`);
    assert.deepEqual(
      normal(groups),
      normal(await truth(`observed_at >= ${start}`)),
    );
    // While the fill runs, the rows' fold is all there is, and it declines.
    await db.exec(PENDING);
    try {
      await assert.rejects(
        loadIndexedAccountFeedGroups(env, selectors),
        RetainedHistoryUnavailableError,
      );
    } finally {
      await db.exec("DELETE FROM chain.account_event_rollup_fill");
    }
  });

  test("its summary is its lifetime, from the rollup alone, where the rows' totals declined", async () => {
    const both = (["hotkey", "coldkey"] as const).map((side) => ({
      side,
      account: VALIDATOR,
    }));
    const totals = await loadChainCoreAccountTotals(env, both, "mainnet", BASE);
    assert.equal(
      totals!.reduce((sum, g) => sum + g.event_count, 0),
      BUSY_BLOCKS * PER_BLOCK,
    );
    assert.deepEqual(normal(totals), normal(await truth("true")));
    await db.exec(PENDING);
    try {
      assert.equal(
        await loadChainCoreAccountTotals(env, both, "mainnet", BASE),
        undefined,
      );
    } finally {
      await db.exec("DELETE FROM chain.account_event_rollup_fill");
    }
    // A core holding every block from genesis answers the summary's lifetime
    // itself: the account summary route, whole.
    await db.exec(`
      INSERT INTO chain.blocks (network_id, block_number, block_hash, spec_version,
        produced_at, extrinsic_count, event_count, fee_rao, tip_rao, observed_at)
      VALUES ('finney', 0, decode(repeat('00', 32), 'hex'), 1,
        '2026-10-01T00:00:00Z', 0, 0, 0, 0, now());
      UPDATE chain.coverage SET complete_from = 0;`);
    try {
      const lifetime = await loadArchiveAccountGroups(env, both, "mainnet");
      assert.equal(lifetime!.whole, true);
      assert.deepEqual(normal(lifetime!.groups), normal(await truth("true")));
      const summary = await loadAccountSummaryColdTier(env as never, VALIDATOR);
      assert.equal(summary.declined, undefined);
      assert.equal(summary.complete, true);
      assert.equal(summary.scanned, BUSY_BLOCKS * PER_BLOCK);
    } finally {
      await db.exec(`
        UPDATE chain.coverage SET complete_from = ${BASE};
        DELETE FROM chain.blocks WHERE block_number = 0;`);
    }
  });
});
