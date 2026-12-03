// Migration 0105: each Transfer's (span, sender, recipient, valued) beside the
// columnstore, kept by a statement trigger on chain.account_events and filled
// for the rows held before it by the writer, a slice per insert; and the
// transfer lanes answered from them (src/chain-core-transfers.ts), held to the
// card the rows give.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, describe, test } from "vitest";
import { createPgChainCore } from "../src/chain-core-pg.ts";
import type { ChainCoreRows } from "../src/chain-core-pg.ts";
import { chainCoreProjectionEnv } from "../src/chain-core-projection.ts";
import {
  CHAIN_CORE_TRANSFER_SPAN,
  loadChainCoreTransferPairs,
  loadChainCoreTransfers,
} from "../src/chain-core-transfers.ts";
import { PROJECTION_LANES } from "../src/projection-lanes.ts";
import { resetModuleState } from "../src/module-state-registry.ts";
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
const PAIRS = "0105_chain_core_transfer_pairs.sql";

const BASE = 9_700_000;
const BLOCKS = 3000;
/** 403 s a block: the 7-day window starts part-way through a span, so a
 * reader takes whole spans and a partial one, and the run holds no 30-day
 * window. */
const STEP = 403_000;
const T0 = Date.parse("2026-10-01T00:00:00Z");
const NOW = T0 + (BLOCKS - 1) * STEP + 1000;
const DAY = 86_400_000;
const hash = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
const key = (fill: number) => encodeAccountId32(new Uint8Array(32).fill(fill))!;
/** Seven senders and five recipients; the sixth sender is also a recipient. */
const SENDERS = [1, 2, 3, 4, 5, 6, 7].map(key);
const RECIPIENTS = [11, 12, 13, 14, 6].map(key);

afterEach(() => resetModuleState());

type Row = Record<string, unknown>;

/** Block BASE + i: three transfers whose amounts are halves of a TAO, so
 * every sum is exact in a float; every 13th has no amount, every 17th is an
 * account's transfer to itself, every 19th names no sender; and a stake that
 * is not a transfer. */
function block(i: number): ChainCoreRows {
  const n = BASE + i;
  const at = T0 + i * STEP;
  const events: [string, string, Row][] = [0, 1, 2].map((j) => {
    const s = SENDERS[(i * 3 + j) % SENDERS.length]!;
    const r = RECIPIENTS[(i + j * 2) % RECIPIENTS.length]!;
    return [
      "Balances",
      "Transfer",
      {
        hotkey: (i + j) % 19 === 0 ? null : s,
        coldkey: (i + j) % 17 === 0 ? s : r,
        amount_tao: (i + j) % 13 === 0 ? null : String(((i * 7 + j) % 9) / 2),
      },
    ];
  });
  events.push([
    "SubtensorModule",
    "StakeAdded",
    {
      hotkey: SENDERS[0],
      coldkey: RECIPIENTS[0],
      netuid: 1,
      amount_tao: "4",
    },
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

function range(from: number, to: number): ChainCoreRows {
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
}

/** Blocks BASE + from..to, each of `ties` one-TAO transfers from its own
 * sender to its own recipient: every account and every pair ties on volume
 * and count. */
function tiedRange(from: number, to: number, ties: number): ChainCoreRows {
  const merged = range(from, to);
  merged.chainEventRows = [];
  merged.accountEventRows = [];
  for (let i = from; i <= to; i += 1)
    for (let e = 0; e < ties; e += 1) {
      const at = T0 + i * STEP;
      merged.chainEventRows.push({
        block_number: BASE + i,
        event_index: e,
        pallet: "Balances",
        method: "Transfer",
        args: "[]",
        phase: "ApplyExtrinsic",
        extrinsic_index: 0,
        observed_at: at,
      });
      merged.accountEventRows.push({
        block_number: BASE + i,
        event_index: e,
        extrinsic_index: 0,
        event_kind: "Transfer",
        hotkey: key(100 + e),
        coldkey: key(180 + e),
        netuid: null,
        uid: null,
        amount_tao: "1",
        alpha_amount: null,
        observed_at: at,
      });
    }
  return merged;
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

const SPAN_COLUMNS =
  "span, sender::text, recipient::text, valued, transfers, amount_rao::text, " +
  "first_block::text, last_block::text";

/** The spans as held, one line each, in one order. */
async function held(db: PGlite): Promise<string[]> {
  const { rows } = await db.query<Row>(
    `SELECT ${SPAN_COLUMNS} FROM chain.transfer_pair_spans`,
  );
  return rows.map((row) => JSON.stringify(row)).sort();
}

/** The same fold, from the account index's own Transfer rows. */
async function folded(db: PGlite): Promise<string[]> {
  const { rows } = await db.query<Row>(
    `SELECT ${SPAN_COLUMNS} FROM (SELECT (block_number / ${CHAIN_CORE_TRANSFER_SPAN})::integer AS span,
       hotkey AS sender, coldkey AS recipient, COALESCE(amount_rao >= 0, false) AS valued,
       count(*)::integer AS transfers, sum(amount_rao) AS amount_rao,
       min(block_number) AS first_block, max(block_number) AS last_block
     FROM chain.account_events
     WHERE kind IN (SELECT kind FROM chain.event_kinds WHERE name = 'Transfer')
     GROUP BY 1, 2, 3, 4) f`,
  );
  assert.ok(rows.length > 0);
  return rows.map((row) => JSON.stringify(row)).sort();
}

const fill = async (db: PGlite) =>
  (
    await db.query<Row>(
      "SELECT first_block::text, last_block::text, pending_through::text FROM chain.transfer_pair_fill",
    )
  ).rows;

async function filled(db: PGlite) {
  for (let slices = 0; ; slices += 1) {
    const [record] = await fill(db);
    if (!record || Number(record.pending_through) < Number(record.first_block))
      return;
    assert.ok(slices < 40, "the fill does not finish");
    await db.query("SELECT chain.fill_transfer_pairs()");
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

describe("the transfer spans' trigger and the writer's fill", () => {
  test("from empty, the trigger keeps every insert's spans as the rows fold, and a re-send counts nothing twice", async () => {
    const { db, core } = await fresh();
    await db.exec(sql(PAIRS));
    assert.deepEqual(await fill(db), []);
    for (let at = 0; at < 1200; at += 100)
      await core.write("finney", range(at, at + 99));
    await core.write("finney", range(450, 549));
    assert.deepEqual(await held(db), await folded(db));
    // NULL is a value of the key, and a stake is not a transfer.
    const { rows } = await db.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM chain.transfer_pair_spans WHERE sender IS NULL",
    );
    assert.ok(rows[0]!.n > 0);
    await db.close();
  });

  test("the rows held before the spans are folded by the writer's own inserts, a slice each, exactly once", async () => {
    const { db, core } = await fresh();
    await core.write("finney", range(0, 299));
    await core.write("finney", range(310, 1999));
    await db.exec(sql(PAIRS));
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
    await filled(db);
    assert.deepEqual(await held(db), await folded(db));
    await db.close();
  });

  test("the trigger runs as the schema owner: a writer with no grant on the spans still keeps them, and cannot call its functions", async () => {
    const { db, core } = await fresh();
    await db.exec(sql(PAIRS));
    await core.write("finney", range(0, 9));
    await db.exec(`
      CREATE ROLE transfers_writer NOLOGIN;
      GRANT USAGE ON SCHEMA chain TO transfers_writer;
      GRANT SELECT, INSERT ON chain.account_events, chain.blocks TO transfers_writer;
      GRANT SELECT ON chain.accounts TO transfers_writer;`);
    for (const fn of [
      "chain.index_transfer_pairs()",
      "chain.fill_transfer_pairs()",
    ])
      assert.equal(
        (
          await db.query<{ ok: boolean }>(
            "SELECT has_function_privilege('transfers_writer', $1, 'EXECUTE') AS ok",
            [fn],
          )
        ).rows[0]!.ok,
        false,
        fn,
      );
    const kind = (
      await db.query<{ kind: number }>(
        "SELECT kind FROM chain.event_kinds WHERE name = 'Transfer'",
      )
    ).rows[0]!.kind;
    await db.exec("SET ROLE transfers_writer");
    try {
      await db.query(
        `INSERT INTO chain.account_events (network_id, block_number, event_index, kind, coldkey, hotkey, amount_rao)
         SELECT 'finney', $1, 50, $2, min(account), max(account), 7 FROM chain.accounts`,
        [BASE + 5, kind],
      );
    } finally {
      await db.exec("RESET ROLE");
    }
    assert.deepEqual(await held(db), await folded(db));
    const kept = await db.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM chain.transfer_pair_spans WHERE amount_rao = 7",
    );
    assert.deepEqual(kept.rows, [{ n: 1 }]);
    await db.close();
  });
});

const lane = (name: string) =>
  PROJECTION_LANES.find((candidate) => candidate.name === name)!;

describe("the transfer lanes over the spans", () => {
  async function loaded() {
    const made = await fresh();
    await made.core.write("finney", range(0, 999));
    await made.db.exec(sql(PAIRS));
    for (let at = 1000; at < BLOCKS; at += 100)
      await made.core.write("finney", range(at, at + 99));
    await filled(made.db);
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
      "UPDATE chain.transfer_pair_fill SET pending_through = last_block",
    );
    made.statements.length = 0;
    const rows = await lane(name).compute(env!, "mainnet");
    const rowReads = [...made.statements];
    await made.db.exec(
      "UPDATE chain.transfer_pair_fill SET pending_through = first_block - 1",
    );
    return { spans, rows, spanReads, rowReads };
  }

  test("chain-transfers: the spans give the rows' card, totals and both leaderboards", async () => {
    const made = await loaded();
    const { spans, rows, spanReads, rowReads } = await bothWays(
      made,
      "chain-transfers",
    );
    assert.deepEqual(spans, rows);
    assert.deepEqual(Object.keys(spans!.windows as object), ["7d"]);
    const window = (spans!.windows as Record<string, Row>)["7d"]!;
    assert.equal((window.senders as Row[]).length, SENDERS.length);
    assert.ok((window.receivers as Row[]).length > RECIPIENTS.length);
    assert.ok(Number((window.totals as Row).transfer_count) > 1000);
    // The rows' statements read the derived account table; the spans' read
    // the account index only for the window's partial first span.
    assert.ok(rowReads.some((text) => text.includes("chain.account_events")));
    const spanRead = spanReads.filter((text) =>
      text.includes("FROM chain.transfer_pair_spans"),
    );
    assert.equal(spanRead.length, 1, "one statement a window");
    assert.ok(spanReads.every((text) => !text.includes("JOIN chain.blocks b")));
    await made.db.close();
  });

  test("chain-transfer-pairs: the spans give the rows' card, both sorts and the totals", async () => {
    const made = await loaded();
    const { spans, rows } = await bothWays(made, "chain-transfer-pairs");
    assert.deepEqual(spans, rows);
    const window = (spans!.windows as Record<string, Row>)["7d"]!;
    const sorts = window.sorts as Record<string, Row[]>;
    assert.ok(sorts.volume!.length > 10);
    assert.deepEqual(
      new Set(
        sorts.volume!.map((row) => `${row.from_address}>${row.to_address}`),
      ),
      new Set(
        sorts.count!.map((row) => `${row.from_address}>${row.to_address}`),
      ),
    );
    // No pair is an account's transfer to itself, and none names no sender.
    for (const row of sorts.volume!) {
      assert.notEqual(row.from_address, row.to_address);
      assert.ok(row.from_address);
    }
    await made.db.close();
  });

  test("the window's first block is inside a span, so both the spans and the edge's rows are read", async () => {
    const made = await loaded();
    const { rows } = await made.db.query<{ first: string }>(
      "SELECT min(block_number)::text AS first FROM chain.blocks WHERE produced_at >= to_timestamp($1::float8 / 1000)",
      [NOW - 7 * DAY],
    );
    const first = Number(rows[0]!.first);
    assert.notEqual(first % CHAIN_CORE_TRANSFER_SPAN, 0);
    assert.ok(first > BASE + 1000 && first < BASE + 2000, String(first));
    await made.db.close();
  });

  test("the spans answer only a window they hold: not below the floor, and not while the fill has its blocks to fold", async () => {
    const made = await loaded();
    const cutoff = NOW - 7 * DAY;
    const first = Number(
      (
        await made.db.query<{ first: string }>(
          "SELECT min(block_number)::text AS first FROM chain.blocks WHERE produced_at >= to_timestamp($1::float8 / 1000)",
          [cutoff],
        )
      ).rows[0]!.first,
    );
    const both = async () => [
      await loadChainCoreTransfers(made.env, "mainnet", cutoff, 100),
      await loadChainCoreTransferPairs(made.env, "mainnet", cutoff, 100),
    ];
    for (const answer of await both()) assert.ok(answer);
    // The fill still folding blocks below the window's first: answered. Its
    // range is stretched past the window's first block, where the fixture's
    // migration (run at block 999) left it short.
    await made.db.exec(
      `UPDATE chain.transfer_pair_fill SET last_block = greatest(last_block, ${first}), pending_through = ${first - 1}`,
    );
    for (const answer of await both()) assert.ok(answer);
    // ... but not the window's own first block.
    await made.db.exec(
      `UPDATE chain.transfer_pair_fill SET pending_through = ${first}`,
    );
    assert.deepEqual(await both(), [null, null]);
    await made.db.exec(
      "UPDATE chain.transfer_pair_fill SET pending_through = first_block - 1",
    );
    await made.db.exec(
      `UPDATE chain.coverage SET complete_from = ${BASE + 2500} WHERE family = 'account_events'`,
    );
    assert.deepEqual(await both(), [null, null]);
    await made.db.close();
  });

  test("a run of tied volumes is bounded by the statement itself: at most the limit per leaderboard, the first addresses in byte order", async () => {
    const made = await fresh();
    await made.db.exec(sql(PAIRS));
    const ties = 40;
    await made.core.write("finney", tiedRange(BLOCKS - 10, BLOCKS - 1, ties));
    await covered(made.db);
    const answers: Row[][] = [];
    const inner = made.env.NATIVE_CHAIN_READ_STORE.store;
    const env = {
      ...made.env,
      NATIVE_CHAIN_READ_STORE: {
        tables: [],
        store: {
          query: async (text: string, values: unknown[] = []) => {
            const rows = (await inner.query(text, values)) as Row[];
            answers.push(rows);
            return rows;
          },
        },
      },
    };
    const first = (fills: number[]) =>
      fills
        .map(key)
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
        .slice(0, 5);
    const senders = Array.from({ length: ties }, (_, e) => 100 + e);
    const cutoff = NOW - 7 * DAY;
    const transfers = await loadChainCoreTransfers(env, "mainnet", cutoff, 5);
    const parts = (part: string) =>
      answers.at(-1)!.filter((row) => row.part === part).length;
    assert.equal(parts("sender"), 5);
    assert.equal(parts("receiver"), 5);
    assert.deepEqual(
      transfers!.senders.map((entry) => entry.address),
      first(senders),
    );
    assert.equal(transfers!.senders[0]!.volume_tao, 10);
    const pairs = await loadChainCoreTransferPairs(env, "mainnet", cutoff, 5);
    assert.equal(parts("volume"), 5);
    assert.equal(parts("count"), 5);
    for (const board of [pairs!.volume, pairs!.count])
      assert.deepEqual(
        board.map((entry) => entry.from_address),
        first(senders),
      );
    assert.equal(Number(pairs!.totals[0]!.unique_pairs), ties);
    await made.db.close();
  });

  test("a window after the newest block is a measured quiet window, and a core without the spans is not answered", async () => {
    const made = await loaded();
    const quiet = await loadChainCoreTransfers(
      made.env,
      "mainnet",
      NOW + DAY,
      100,
    );
    assert.deepEqual(quiet!.senders, []);
    assert.equal(Number(quiet!.totals[0]!.transfer_count), 0);
    assert.equal(quiet!.totals[0]!.newest_observed, null);
    const pairs = await loadChainCoreTransferPairs(
      made.env,
      "mainnet",
      NOW + DAY,
      100,
    );
    assert.deepEqual(pairs!.volume, []);
    assert.equal(Number(pairs!.totals[0]!.unique_pairs), 0);
    await made.db.close();
    const bare = await fresh();
    await bare.core.write("finney", range(0, 9));
    assert.equal(
      await loadChainCoreTransfers(bare.env, "mainnet", T0, 100),
      null,
    );
    await bare.db.close();
  });
});

describe("the spans' readers, at their edges", () => {
  const WINDOW = { floor: 10, pending: null, first_block: 1500 };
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
              const answer = text.includes("AS first_block") ? window : parts;
              if (answer instanceof Error) throw answer;
              return Array.isArray(answer) ? answer : [answer];
            },
          },
        },
      },
    };
  }

  test("declines with no store, a cutoff that is no time, or a window it does not hold", async () => {
    assert.equal(await loadChainCoreTransfers({}, "mainnet", 1, 5), null);
    assert.equal(await loadChainCoreTransferPairs({}, "mainnet", 1, 5), null);
    for (const cutoff of [-1, 1.5])
      for (const load of [loadChainCoreTransfers, loadChainCoreTransferPairs])
        assert.equal(await load(store(WINDOW).env, "mainnet", cutoff, 5), null);
    for (const window of [
      { ...WINDOW, floor: null },
      { ...WINDOW, first_block: "x" },
      { ...WINDOW, floor: 2000 },
      { ...WINDOW, pending: 1500 },
      { ...WINDOW, pending: "x" },
      new Error("down"),
    ])
      for (const load of [loadChainCoreTransfers, loadChainCoreTransferPairs]) {
        const { env, reads } = store(window, [{ part: "total" }]);
        assert.equal(await load(env, "mainnet", 1, 5), null);
        assert.equal(reads.length, 1, JSON.stringify(window));
      }
  });

  test("declines when the span read fails or returns no total", async () => {
    for (const parts of [new Error("timeout"), [{ part: "sender" }]])
      for (const load of [loadChainCoreTransfers, loadChainCoreTransferPairs])
        assert.equal(
          await load(store(WINDOW, parts).env, "mainnet", 1, 5),
          null,
        );
  });

  test("reads the window from its first whole span, and the edge below it from the rows", async () => {
    const { env, reads } = store(
      { ...WINDOW, pending: 1499, first_block: "1500" },
      [{ part: "total" }],
    );
    await loadChainCoreTransferPairs(env, "mainnet", 7, 3);
    assert.deepEqual(reads[0]!.values, [
      "finney",
      "finney",
      "finney",
      7,
      "finney",
    ]);
    assert.deepEqual(reads[1]!.values, [
      "finney",
      2,
      "finney",
      1500,
      2000,
      3,
      3,
      3,
      3,
      "finney",
      "finney",
      3,
    ]);
  });

  test("orders a leaderboard as the rows' statement does: a NULL volume first, then by volume, count and address, to its limit", async () => {
    const row = (part: string, address: string, rao: string | null, n = 1) => ({
      part,
      address,
      rao,
      volume_tao: rao === null ? null : Number(rao) / 1e9,
      transfer_count: n,
    });
    const transfers = await loadChainCoreTransfers(
      store(WINDOW, [
        { part: "total", transfer_count: 9, volume_tao: 1, newest_observed: 5 },
        row("sender", "5B", "200"),
        row("sender", "5A", "200"),
        row("sender", "5C", null),
        row("sender", "5D", "900"),
        row("sender", "5A", "200"),
        row("sender", "5E", null),
        row("receiver", "5Z", "1"),
      ]).env,
      "mainnet",
      1,
      5,
    );
    assert.deepEqual(
      transfers!.senders.map((entry) => entry.address),
      ["5C", "5E", "5D", "5A", "5A"],
    );
    assert.deepEqual(transfers!.receivers, [
      { address: "5Z", volume_tao: 1e-9, transfer_count: 1 },
    ]);
    const pair = (part: string, from: string, rao: string, n: number) => ({
      part,
      from_address: from,
      to_address: "5T",
      rao,
      volume_tao: Number(rao) / 1e9,
      transfer_count: n,
      last_block: 4,
      newest_observed: 8,
    });
    const pairs = await loadChainCoreTransferPairs(
      store(WINDOW, [
        { part: "total", total_count: "4", unique_pairs: 3 },
        pair("volume", "5B", "10", 1),
        pair("volume", "5A", "10", 2),
        pair("volume", "5C", "30", 1),
        pair("count", "5B", "10", 1),
        pair("count", "5A", "10", 2),
        pair("count", "5C", "30", 1),
      ]).env,
      "mainnet",
      1,
      2,
    );
    assert.deepEqual(
      pairs!.volume.map((entry) => entry.from_address),
      ["5C", "5A"],
    );
    assert.deepEqual(
      pairs!.count.map((entry) => entry.from_address),
      ["5A", "5C"],
    );
    assert.equal(pairs!.totals[0]!.transfer_count, "4");
    assert.equal(pairs!.volume[0]!.last_observed_at, 8);
  });
});
