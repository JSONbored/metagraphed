// Migration 0110: each stake event's (hotkey, span, coldkey, kind) beside the
// columnstore, kept by a statement trigger on chain.account_events and filled
// for the rows held before it by the writer, a slice per insert; and a
// validator's nominators answered from them
// (src/chain-core-validator-nominators.ts), held to the fold of the rows.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, describe, test, vi } from "vitest";
import { CHAIN_CORE_ACCOUNT_AGGREGATE_ROWS } from "../src/chain-core-account-feed.ts";
import { createPgChainCore } from "../src/chain-core-pg.ts";
import type { ChainCoreRows } from "../src/chain-core-pg.ts";
import {
  CHAIN_CORE_STAKE_SPAN,
  loadChainCoreValidatorNominators,
} from "../src/chain-core-validator-nominators.ts";
import { loadIndexedValidatorNominators } from "../src/validator-nominators-indexed.ts";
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
  "0065_chain_core_extrinsic_keys_fill.sql",
  "0067_chain_core_block_headers.sql",
  "0068_chain_core_account_keys.sql",
];
const SPANS = "0110_chain_core_stake_nominator_spans.sql";

const BASE = 9_700_000;
const BLOCKS = 3000;
const STEP = 60_000;
const T0 = Date.parse("2026-10-01T00:00:00Z");
/** The core's head: below the newest block written, so a window's last
 * span is partial and the rows above the head are never counted. */
const HEAD = BASE + 2850;
const hash = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
const key = (fill: number) => encodeAccountId32(new Uint8Array(32).fill(fill))!;
const VALIDATOR = key(100);
const OTHER = key(101);
const NOMINATORS = [1, 2, 3, 4, 5].map(key);
const TIED = key(150);
const at = (block: number) => T0 + (block - BASE) * STEP;

afterEach(() => {
  resetModuleState();
  vi.restoreAllMocks();
});

type Row = Record<string, unknown>;

/** Block BASE + i: the validator's stake from one nominator and unstake by
 * another (every 13th stake with no amount, every 17th unstake naming no
 * coldkey), another validator's stake, a stake naming no hotkey, and a
 * transfer. Amounts are halves of a TAO, so every sum is exact in a float. */
function block(i: number): ChainCoreRows {
  const n = BASE + i;
  const time = at(n);
  const events: [string, string, Row][] = [
    [
      "SubtensorModule",
      "StakeAdded",
      {
        hotkey: VALIDATOR,
        coldkey: NOMINATORS[i % 5],
        netuid: 1,
        amount_tao: i % 13 === 0 ? null : String(((i * 7) % 9) / 2),
      },
    ],
    [
      "SubtensorModule",
      "StakeRemoved",
      {
        hotkey: VALIDATOR,
        coldkey: i % 17 === 0 ? null : NOMINATORS[(i * 3) % 5],
        netuid: 1,
        amount_tao: String(((i * 5) % 7) / 2),
      },
    ],
    [
      "SubtensorModule",
      "StakeAdded",
      {
        hotkey: OTHER,
        coldkey: NOMINATORS[i % 3],
        netuid: 2,
        amount_tao: "1",
      },
    ],
    [
      "SubtensorModule",
      "StakeAdded",
      { hotkey: null, coldkey: NOMINATORS[4], amount_tao: "2" },
    ],
    [
      "Balances",
      "Transfer",
      { hotkey: NOMINATORS[0], coldkey: NOMINATORS[1], amount_tao: "3" },
    ],
  ];
  return {
    blockRows: [
      {
        block_number: n,
        block_hash: hash(n),
        spec_version: 497,
        observed_at: time + 900,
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
        call_args: JSON.stringify([{ name: "now", value: time }]),
        observed_at: time,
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
      observed_at: time,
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
      observed_at: time,
      ...fields,
    })),
  };
}

/** Block BASE + i, and on blocks 1000-1041 one more stake to TIED: forty
 * nominators of 1 TAO each, then one of 5 and one of 3, so a page past the
 * two lands inside a tie forty wide. */
function tied(i: number): ChainCoreRows {
  const rows = block(i);
  const j = i - 1000;
  if (j < 0 || j >= 42) return rows;
  const n = BASE + i;
  const fields = {
    hotkey: TIED,
    coldkey: key(10 + j),
    netuid: 1,
    amount_tao: j < 40 ? "1" : j === 40 ? "5" : "3",
  };
  rows.chainEventRows.push({
    block_number: n,
    event_index: 5,
    pallet: "SubtensorModule",
    method: "StakeAdded",
    args: "[]",
    phase: "ApplyExtrinsic",
    extrinsic_index: 0,
    observed_at: at(n),
  });
  rows.accountEventRows.push({
    block_number: n,
    event_index: 5,
    extrinsic_index: 0,
    event_kind: "StakeAdded",
    uid: null,
    alpha_amount: null,
    observed_at: at(n),
    ...fields,
  });
  return rows;
}

function range(
  from: number,
  to: number,
  make: (i: number) => ChainCoreRows = block,
): ChainCoreRows {
  const merged: ChainCoreRows = {
    blockRows: [],
    extrinsicRows: [],
    chainEventRows: [],
    accountEventRows: [],
  };
  for (let i = from; i <= to; i += 1) {
    const one = make(i);
    merged.blockRows.push(...one.blockRows);
    merged.extrinsicRows.push(...one.extrinsicRows);
    merged.chainEventRows.push(...one.chainEventRows);
    merged.accountEventRows.push(...one.accountEventRows);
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
    NATIVE_CHAIN_READ_STORE: { tables: ["account_event_rows"], store },
  };
  return { db, core, env, statements };
}

const SPAN_COLUMNS =
  "hotkey::text, span, coldkey::text, kind, events, amount_rao::text, " +
  "first_block::text, last_block::text";

/** The spans as held, one line each, in one order. */
async function held(db: PGlite): Promise<string[]> {
  const { rows } = await db.query<Row>(
    `SELECT ${SPAN_COLUMNS} FROM chain.stake_nominator_spans`,
  );
  return rows.map((row) => JSON.stringify(row)).sort();
}

/** The same fold, from the account index's own stake rows. */
async function folded(db: PGlite): Promise<string[]> {
  const { rows } = await db.query<Row>(
    `SELECT ${SPAN_COLUMNS} FROM (SELECT hotkey,
       (block_number / ${CHAIN_CORE_STAKE_SPAN})::integer AS span, coldkey, kind,
       count(*)::integer AS events, sum(amount_rao) AS amount_rao,
       min(block_number) AS first_block, max(block_number) AS last_block
     FROM chain.account_events
     WHERE hotkey IS NOT NULL
       AND kind IN (SELECT kind FROM chain.event_kinds WHERE name IN ('StakeAdded', 'StakeRemoved'))
     GROUP BY 1, 2, 3, 4) f`,
  );
  assert.ok(rows.length > 0);
  return rows.map((row) => JSON.stringify(row)).sort();
}

const fill = async (db: PGlite) =>
  (
    await db.query<Row>(
      "SELECT first_block::text, last_block::text, pending_through::text FROM chain.stake_nominator_fill",
    )
  ).rows;

async function filled(db: PGlite) {
  for (let slices = 0; ; slices += 1) {
    const [record] = await fill(db);
    if (!record || Number(record.pending_through) < Number(record.first_block))
      return;
    assert.ok(slices < 40, "the fill does not finish");
    await db.query("SELECT chain.fill_stake_nominators()");
  }
}

/** The chain core holding every family from BASE through HEAD. */
async function covered(db: PGlite) {
  await db.exec(`
    DELETE FROM chain.coverage;
    INSERT INTO chain.coverage (network_id, family, complete_from, complete_through)
    SELECT 'finney', f, ${BASE}, ${HEAD}
    FROM unnest(ARRAY['blocks', 'extrinsics', 'events', 'account_events']) f;`);
}

describe("the stake spans' trigger and the writer's fill", () => {
  test("from empty, the trigger keeps every insert's spans as the rows fold, and a re-send counts nothing twice", async () => {
    const { db, core } = await fresh();
    await db.exec(sql(SPANS));
    assert.deepEqual(await fill(db), []);
    for (let at = 0; at < 1200; at += 100)
      await core.write("finney", range(at, at + 99));
    await core.write("finney", range(450, 549));
    assert.deepEqual(await held(db), await folded(db));
    // NULL is a value of the key; a stake naming no hotkey and a transfer
    // are not held.
    const { rows } = await db.query<{ unnamed: number; hotkeys: number }>(
      "SELECT count(*) FILTER (WHERE coldkey IS NULL)::int AS unnamed, " +
        "count(DISTINCT hotkey)::int AS hotkeys FROM chain.stake_nominator_spans",
    );
    assert.ok(rows[0]!.unnamed > 0);
    assert.equal(rows[0]!.hotkeys, 2);
    await db.close();
  });

  test("the rows held before the spans are folded by the writer's own inserts, a slice each, exactly once", async () => {
    const { db, core } = await fresh();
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
    await filled(db);
    assert.deepEqual(await held(db), await folded(db));
    await db.close();
  });

  test("the trigger runs as the schema owner: a writer with no grant on the spans still keeps them, and cannot call its functions", async () => {
    const { db, core } = await fresh();
    await db.exec(sql(SPANS));
    await core.write("finney", range(0, 9));
    await db.exec(`
      CREATE ROLE stakes_writer NOLOGIN;
      GRANT USAGE ON SCHEMA chain TO stakes_writer;
      GRANT SELECT, INSERT ON chain.account_events, chain.blocks TO stakes_writer;
      GRANT SELECT ON chain.accounts TO stakes_writer;`);
    for (const fn of [
      "chain.index_stake_nominators()",
      "chain.fill_stake_nominators()",
    ])
      assert.equal(
        (
          await db.query<{ ok: boolean }>(
            "SELECT has_function_privilege('stakes_writer', $1, 'EXECUTE') AS ok",
            [fn],
          )
        ).rows[0]!.ok,
        false,
        fn,
      );
    // An unstake the other validator never had: a key of its own.
    const kind = (
      await db.query<{ kind: number }>(
        "SELECT kind FROM chain.event_kinds WHERE name = 'StakeRemoved'",
      )
    ).rows[0]!.kind;
    await db.exec("SET ROLE stakes_writer");
    try {
      await db.query(
        `INSERT INTO chain.account_events (network_id, block_number, event_index, kind, coldkey, hotkey, amount_rao)
         SELECT 'finney', $1, 50, $2, c.account, h.account, 7
         FROM chain.accounts c, chain.accounts h WHERE c.ss58 = $3 AND h.ss58 = $4`,
        [BASE + 5, kind, NOMINATORS[4], OTHER],
      );
    } finally {
      await db.exec("RESET ROLE");
    }
    assert.deepEqual(await held(db), await folded(db));
    const kept = await db.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM chain.stake_nominator_spans WHERE amount_rao = 7",
    );
    assert.deepEqual(kept.rows, [{ n: 1 }]);
    await db.close();
  });
});

describe("a validator's nominators over the spans", () => {
  async function loaded(make: (i: number) => ChainCoreRows = block) {
    const made = await fresh();
    await made.core.write("finney", range(0, 999, make));
    await made.db.exec(sql(SPANS));
    for (let at = 1000; at < BLOCKS; at += 100)
      await made.core.write("finney", range(at, at + 99, make));
    await filled(made.db);
    await covered(made.db);
    return made;
  }

  /** The page through the spans, then through the rows' fold, which a
   * pending fill forces. */
  async function bothWays(
    made: Awaited<ReturnType<typeof loaded>>,
    hotkey: string,
    cutoff: number,
    query: Parameters<typeof loadIndexedValidatorNominators>[3],
  ) {
    made.statements.length = 0;
    const spans = await loadIndexedValidatorNominators(
      made.env,
      hotkey,
      cutoff,
      query,
    );
    const spanReads = [...made.statements];
    await made.db.exec(
      `UPDATE chain.stake_nominator_fill SET last_block = ${BASE + BLOCKS - 1}, pending_through = ${BASE + BLOCKS - 1}`,
    );
    made.statements.length = 0;
    try {
      const rows = await loadIndexedValidatorNominators(
        made.env,
        hotkey,
        cutoff,
        query,
      );
      return { spans, rows, spanReads, rowReads: [...made.statements] };
    } finally {
      await made.db.exec(
        "UPDATE chain.stake_nominator_fill SET pending_through = first_block - 1",
      );
    }
  }

  test("every sort, page and nominator filter is the rows' fold, at a partial span, a span's edge and inside one span", async () => {
    const made = await loaded();
    // A window from part-way through a span (a whole span and both edges),
    // from a span's first block, and from inside the head's own span; the
    // head (HEAD) is part-way through its span.
    for (const first of [BASE + 234, BASE + 1000, BASE + 2400, BASE + 2800]) {
      const cutoff = at(first) - 30_000;
      for (const sort of ["net_staked", "gross_staked", "last_activity"])
        for (const [limit, offset] of [
          [2, 0],
          [3, 2],
          [50, 0],
        ] as const) {
          const query = { coldkey: null, sort, limit, offset };
          const { spans, rows, spanReads, rowReads } = await bothWays(
            made,
            VALIDATOR,
            cutoff,
            query,
          );
          const label = JSON.stringify({ first, ...query });
          assert.ok(rows && rows.totalCount > 3, label);
          assert.deepEqual(spans, rows, label);
          assert.ok(
            spanReads.some((text) =>
              text.includes("FROM chain.stake_nominator_spans"),
            ),
            label,
          );
          assert.ok(
            rowReads.every(
              (text) => !text.includes("FROM chain.stake_nominator_spans s"),
            ),
            label,
          );
        }
    }
    // One nominator's own flow, a nominator with none, the unnamed coldkey
    // group's place, and another validator's.
    for (const [hotkey, coldkey] of [
      [VALIDATOR, NOMINATORS[2]!],
      [OTHER, NOMINATORS[4]!],
      [OTHER, NOMINATORS[1]!],
    ] as const) {
      const query = { coldkey, sort: "net_staked", limit: 10, offset: 0 };
      const { spans, rows } = await bothWays(
        made,
        hotkey,
        at(BASE + 1500),
        query,
      );
      assert.deepEqual(spans, rows, `${hotkey} ${coldkey}`);
    }
    const all = await loadChainCoreValidatorNominators(
      made.env,
      VALIDATOR,
      at(BASE + 100),
      { sort: "net_staked", limit: 10, offset: 0 },
    );
    assert.ok(all!.rows.some((row) => row.coldkey === null));
    await made.db.close();
    // Thirty-nine comparisons, each folding the rows and reading the spans on
    // PGlite: 62 s on CI's shared shard (run 47099044985), past the suite's
    // 30 s default, so this test names its own bound.
  }, 240_000);

  test("nominators tied at the page's edge stay in the database: only the page's rows leave it, as the fold orders them", async () => {
    const made = await loaded(tied);
    // Every row the spans' statement sends back, as the driver hands it.
    const store = made.env.NATIVE_CHAIN_READ_STORE.store;
    const query = store.query;
    const left: Row[][] = [];
    store.query = async (text: string, values: unknown[] = []) => {
      const rows = await query(text, values);
      if (text.includes("WITH spans_read AS")) left.push(rows as Row[]);
      return rows;
    };
    for (const sort of ["net_staked", "gross_staked"]) {
      left.length = 0;
      const page = { coldkey: null, sort, limit: 2, offset: 1 };
      const { spans, rows } = await bothWays(made, TIED, at(BASE + 500), page);
      // The fold is the oracle: forty-two nominators, the page's three rows
      // the 5 TAO, the 3 TAO and the first of the forty tied at 1 TAO.
      assert.deepEqual(spans, rows, sort);
      assert.equal(rows!.totalCount, 42, sort);
      assert.deepEqual(
        rows!.rows.map((row) => row.net_staked_tao),
        [5, 3, 1],
        sort,
      );
      // The statement ran once and sent back its total and those three rows,
      // not the forty its tie ranks level at the page's edge.
      assert.equal(left.length, 1, sort);
      const sent = left[0]!.filter((row) => row.part === "row");
      assert.deepEqual(
        sent.map((row) => row.coldkey).sort(),
        rows!.rows.map((row) => row.coldkey).sort(),
        sort,
      );
      assert.equal(left[0]!.length, 1 + 3, sort);
    }
    await made.db.close();
  }, 240_000);

  test("past the rows' fold's bound the statement stops reading and the read declines, as the fold declines", async () => {
    const made = await loaded();
    const query = { coldkey: null, sort: "net_staked", limit: 10, offset: 0 };
    const cutoff = at(BASE + 500);
    const store = made.env.NATIVE_CHAIN_READ_STORE.store;
    const read = store.query;
    const totals: Row[] = [];
    store.query = async (text: string, values: unknown[] = []) => {
      const rows = (await read(text, values)) as Row[];
      if (text.includes("WITH spans_read AS"))
        totals.push(rows.find((row) => row.part === "total")!);
      return rows;
    };
    const answered = await loadChainCoreValidatorNominators(
      made.env,
      VALIDATOR,
      cutoff,
      query,
    );
    assert.ok(answered && answered.totalCount > 3);
    const held = Number(totals[0]!.read_rows);
    assert.ok(held > 0 && held <= CHAIN_CORE_ACCOUNT_AGGREGATE_ROWS, `${held}`);
    // One span row more than the bound, each a nominator of its own, in a
    // span inside the window: the groups alone would pass the bound.
    await made.db.exec("BEGIN");
    try {
      await made.db.query(
        "INSERT INTO chain.stake_nominator_spans (network_id, hotkey, span, coldkey, kind, events, " +
          "amount_rao, first_block, last_block) " +
          "SELECT 'finney', (SELECT account FROM chain.accounts WHERE ss58 = $1), $2, 1000000 + g, " +
          "(SELECT kind FROM chain.event_kinds WHERE name = 'StakeAdded'), 1, 500000000, $3, $3 " +
          `FROM generate_series(1, ${CHAIN_CORE_ACCOUNT_AGGREGATE_ROWS + 1 - held}) g`,
        [VALIDATOR, (BASE + 1000) / CHAIN_CORE_STAKE_SPAN, BASE + 1000],
      );
      totals.length = 0;
      assert.equal(
        await loadChainCoreValidatorNominators(
          made.env,
          VALIDATOR,
          cutoff,
          query,
        ),
        undefined,
      );
      // The statement read one row past the bound and no more, and grouped
      // and ranked only those: then the read declined.
      assert.equal(totals.length, 1);
      assert.equal(
        Number(totals[0]!.read_rows),
        CHAIN_CORE_ACCOUNT_AGGREGATE_ROWS + 1,
      );
      assert.ok(
        Number(totals[0]!.event_count) <= CHAIN_CORE_ACCOUNT_AGGREGATE_ROWS + 1,
      );
      // At the bound itself it still answers, every group counted.
      await made.db.query(
        "DELETE FROM chain.stake_nominator_spans WHERE coldkey = 1000001",
      );
      totals.length = 0;
      const atBound = await loadChainCoreValidatorNominators(
        made.env,
        VALIDATOR,
        cutoff,
        query,
      );
      assert.equal(
        Number(totals[0]!.read_rows),
        CHAIN_CORE_ACCOUNT_AGGREGATE_ROWS,
      );
      assert.equal(
        atBound!.totalCount,
        answered!.totalCount + CHAIN_CORE_ACCOUNT_AGGREGATE_ROWS - held,
      );
    } finally {
      await made.db.exec("ROLLBACK");
    }
    await made.db.close();
  }, 240_000);

  test("an unknown validator, nominator or window past the head has no nominators, as the fold has none", async () => {
    const made = await loaded();
    const query = { coldkey: null, sort: "net_staked", limit: 10, offset: 0 };
    for (const [hotkey, cutoff, coldkey] of [
      [key(200), at(BASE + 1500), null],
      [VALIDATOR, at(BASE + 1500), key(201)],
      [VALIDATOR, at(HEAD) + 1000, null],
    ] as const) {
      const { spans, rows } = await bothWays(made, hotkey, cutoff, {
        ...query,
        coldkey,
      });
      assert.deepEqual(spans, { rows: [], totalCount: 0 });
      assert.deepEqual(rows, spans);
    }
    await made.db.close();
  });

  test("the spans answer only a window they hold: not below the floor, and not while the fill has its blocks to fold", async () => {
    const made = await loaded();
    const query = { sort: "net_staked", limit: 10, offset: 0 };
    const cutoff = at(BASE + 1500) - 30_000;
    const answer = () =>
      loadChainCoreValidatorNominators(made.env, VALIDATOR, cutoff, query);
    assert.ok(await answer());
    // The fill still folding blocks below the window's first: answered. Its
    // range is stretched past the window, where the fixture's migration (run
    // at block 999) left it short.
    await made.db.exec(
      `UPDATE chain.stake_nominator_fill SET last_block = ${BASE + 1500}, pending_through = ${BASE + 1499}`,
    );
    assert.ok(await answer());
    await made.db.exec(
      `UPDATE chain.stake_nominator_fill SET pending_through = ${BASE + 1500}`,
    );
    assert.equal(await answer(), undefined);
    await made.db.exec(
      "UPDATE chain.stake_nominator_fill SET pending_through = first_block - 1",
    );
    await made.db.exec(
      `UPDATE chain.coverage SET complete_from = ${BASE + 2000} WHERE family = 'account_events'`,
    );
    assert.equal(await answer(), undefined);
    // No core, no cutoff, or a sort it does not rank: nothing to answer from.
    assert.equal(
      await loadChainCoreValidatorNominators({}, VALIDATOR, cutoff, query),
      undefined,
    );
    assert.equal(
      await loadChainCoreValidatorNominators(made.env, VALIDATOR, 0, query),
      undefined,
    );
    assert.equal(
      await loadChainCoreValidatorNominators(made.env, VALIDATOR, cutoff, {
        ...query,
        sort: "stake",
      }),
      undefined,
    );
    await made.db.close();
  });
});

describe("the nominators' read on a store's answers", () => {
  const query = { sort: "net_staked", limit: 10, offset: 0 };
  const WINDOW = {
    floor: "100",
    head: "4000",
    floor_ms: "1000",
    pending: null,
    hotkey: "7",
    coldkey: null,
    kinds: "2,3",
  };
  const ROW = {
    part: "row",
    coldkey: "5Nominator",
    event_count: "2",
    staked_tao: 1.5,
    unstaked_tao: null,
    net_staked_tao: 1.5,
    gross_staked_tao: 1.5,
    last_observed: "9000",
  };
  /** A store answering the window, its blocks and the grouped read. */
  const fake = (window: Row | undefined, parts: Row[] = []) => ({
    NATIVE_CHAIN_READ_STORE: {
      store: {
        query: async (text: string) => {
          if (text.includes("chain.coverage")) return window ? [window] : [];
          if (text.includes("AS high")) return [{ low: 2000, high: 4000 }];
          if (text.includes("WITH spans_read AS")) return parts;
          throw new Error(`unexpected statement ${text}`);
        },
      },
    },
  });
  const read = (env: unknown) =>
    loadChainCoreValidatorNominators(env, "5Validator", 5000, query);

  test("a window it cannot read declines, and one with no stake kinds has none", async () => {
    for (const window of [
      undefined,
      { ...WINDOW, floor: null },
      { ...WINDOW, head: "50" },
      { ...WINDOW, floor_ms: null },
      { ...WINDOW, floor_ms: "6000" },
      { ...WINDOW, pending: "not a block" },
    ])
      assert.equal(await read(fake(window)), undefined, JSON.stringify(window));
    assert.deepEqual(await read(fake({ ...WINDOW, kinds: null })), {
      rows: [],
      totalCount: 0,
    });
  });

  test("its rows are read as the fold's cells, and an unreadable one fails the read, logged", async () => {
    const total = { part: "total", event_count: "1", read_rows: "2" };
    assert.deepEqual(await read(fake(WINDOW, [total, ROW])), {
      rows: [
        {
          coldkey: "5Nominator",
          staked_tao: 1.5,
          unstaked_tao: 0,
          net_staked_tao: 1.5,
          gross_staked_tao: 1.5,
          event_count: 2,
          last_observed: 9000,
        },
      ],
      totalCount: 1,
    });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const parts of [
      [ROW],
      [total, { ...ROW, event_count: null }],
      [total, { ...ROW, staked_tao: "not a sum" }],
      [{ ...total, read_rows: null }, ROW],
    ])
      assert.equal(await read(fake(WINDOW, parts)), undefined);
    assert.equal(logged.mock.calls.length, 4);
    assert.match(
      String(logged.mock.calls[0]![0]),
      /"event":"chain-core-validator-nominators","ok":false/,
    );
    const thrown = {
      NATIVE_CHAIN_READ_STORE: {
        store: {
          query: async () => {
            throw "refused";
          },
        },
      },
    };
    assert.equal(await read(thrown), undefined);
    assert.match(String(logged.mock.calls[4]![0]), /"reason":"refused"/);
    // Past the fold's bound the read declines, as the fold does: no failure.
    assert.equal(
      await read(fake(WINDOW, [{ ...total, read_rows: "50001" }, ROW])),
      undefined,
    );
    assert.equal(logged.mock.calls.length, 5);
  });

  test("ties at the page's edge are ordered as the fold orders them: a NULL cell first, a NULL coldkey last", async () => {
    const total = { part: "total", event_count: "4", read_rows: "9" };
    const rows = [
      { ...ROW, coldkey: null, net_staked_tao: 1 },
      { ...ROW, coldkey: "5B", net_staked_tao: 1 },
      { ...ROW, coldkey: "5A", net_staked_tao: 1 },
      { ...ROW, coldkey: "5C", net_staked_tao: null },
      { ...ROW, coldkey: "5D", net_staked_tao: 2 },
      { ...ROW, coldkey: "5E", net_staked_tao: 1 },
    ];
    const answer = await loadChainCoreValidatorNominators(
      fake(WINDOW, [total, ...rows]),
      "5Validator",
      5000,
      { ...query, limit: 4, offset: 1 },
    );
    assert.deepEqual(
      answer!.rows.map((row) => row.coldkey),
      ["5C", "5D", "5A", "5B", "5E"],
    );
  });
});
