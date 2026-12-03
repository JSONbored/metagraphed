// Migration 0109: each subnet's (span, kind) totals and each (kind,
// participant)'s newest block beside the columnstore, kept by a statement
// trigger on chain.account_events and filled for the rows held before it by
// the writer, a slice per insert; and a subnet's event summary answered from
// them (src/chain-core-subnet-event-summary.ts), held to the fold of the rows.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, describe, test, vi } from "vitest";
import { createPgChainCore } from "../src/chain-core-pg.ts";
import type { ChainCoreRows } from "../src/chain-core-pg.ts";
import {
  CHAIN_CORE_SUBNET_SPAN,
  loadChainCoreSubnetEventSummary,
} from "../src/chain-core-subnet-event-summary.ts";
import { loadIndexedSubnetEventSummaryRows } from "../src/subnet-indexed-aggregates.ts";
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
const SPANS = "0109_chain_core_subnet_event_spans.sql";

const BASE = 9_700_000;
/** Blocks BASE to BASE + 2850: the head is part-way through its span. */
const BLOCKS = 2851;
const HEAD = BASE + BLOCKS - 1;
const STEP = 60_000;
const T0 = Date.parse("2026-10-01T00:00:00Z");
const hash = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
const key = (fill: number) => encodeAccountId32(new Uint8Array(32).fill(fill))!;
const HOTKEYS = [1, 2, 3, 4].map(key);
const COLDKEYS = [11, 12, 13, 14, 15, 16, 17].map(key);
/** The blocks the sparse subnet 3 has an event in. */
const SPARSE = [100, 1500, 2700];
const at = (block: number) => T0 + (block - BASE) * STEP;

afterEach(() => {
  resetModuleState();
  vi.restoreAllMocks();
});

type Row = Record<string, unknown>;

/** Block BASE + i on subnets 1 and 2 (and 3, sparsely): stakes and unstakes
 * (every 13th stake with no amount, every 11th unstake naming no coldkey), a
 * UID's event naming no hotkey, a stake of the same name from another pallet,
 * and a transfer naming no subnet. Amounts are halves of a TAO, so every sum
 * is exact in a float. */
function block(i: number): ChainCoreRows {
  const n = BASE + i;
  const time = at(n);
  const events: [string, string, Row][] = [
    [
      "SubtensorModule",
      "StakeAdded",
      {
        hotkey: HOTKEYS[i % 4],
        coldkey: COLDKEYS[i % 7],
        netuid: 1,
        amount_tao: i % 13 === 0 ? null : String(((i * 7) % 9) / 2),
        alpha_amount: "1",
      },
    ],
    [
      "SubtensorModule",
      "StakeRemoved",
      {
        hotkey: HOTKEYS[(i + 1) % 4],
        coldkey: i % 11 === 0 ? null : COLDKEYS[(i * 3) % 7],
        netuid: 1,
        amount_tao: String(((i * 5) % 7) / 2),
      },
    ],
    [
      "SubtensorModule",
      "AxonServed",
      { coldkey: COLDKEYS[i % 7], uid: i % 5, netuid: 1 },
    ],
    [
      "Swap",
      "StakeAdded",
      {
        hotkey: HOTKEYS[3],
        coldkey: COLDKEYS[(i * 2) % 7],
        netuid: i % 10 === 0 ? 1 : 2,
        amount_tao: "0.5",
      },
    ],
    [
      "Balances",
      "Transfer",
      { hotkey: COLDKEYS[0], coldkey: COLDKEYS[1], amount_tao: "3" },
    ],
  ];
  if (SPARSE.includes(i))
    events.push([
      "SubtensorModule",
      "StakeAdded",
      { hotkey: HOTKEYS[0], coldkey: COLDKEYS[0], netuid: 3, amount_tao: "2" },
    ]);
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

function range(from: number, to: number): ChainCoreRows {
  const merged: ChainCoreRows = {
    blockRows: [],
    extrinsicRows: [],
    chainEventRows: [],
    accountEventRows: [],
  };
  for (let i = from; i <= Math.min(to, BLOCKS - 1); i += 1) {
    const one = block(i);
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

/** The spans and participants as held, one line each, in one order. */
async function held(db: PGlite): Promise<string[]> {
  const spans = await db.query<Row>(
    "SELECT netuid, span, kind, events, amount_rao::text, alpha_rao::text, " +
      "first_block::text, last_block::text FROM chain.subnet_event_spans",
  );
  const actors = await db.query<Row>(
    "SELECT netuid, kind, role, actor::text, last_block::text FROM chain.subnet_event_actors",
  );
  return [...spans.rows, ...actors.rows]
    .map((row) => JSON.stringify(row))
    .sort();
}

/** The same folds, from the account index's own rows. */
async function folded(db: PGlite): Promise<string[]> {
  const spans = await db.query<Row>(
    `SELECT netuid, (block_number / ${CHAIN_CORE_SUBNET_SPAN})::integer AS span, kind,
       count(*)::integer AS events, sum(amount_rao)::text AS amount_rao,
       sum(alpha_rao)::text AS alpha_rao, min(block_number)::text AS first_block,
       max(block_number)::text AS last_block
     FROM chain.account_events WHERE netuid IS NOT NULL GROUP BY 1, 2, 3`,
  );
  const actors = await db.query<Row>(
    `SELECT netuid, kind, role, actor::text, max(block_number)::text AS last_block FROM (
       SELECT netuid, kind, 1::smallint AS role, hotkey AS actor, block_number FROM chain.account_events
         WHERE netuid IS NOT NULL AND hotkey IS NOT NULL
       UNION ALL SELECT netuid, kind, 2::smallint, uid::bigint, block_number FROM chain.account_events
         WHERE netuid IS NOT NULL AND hotkey IS NULL AND uid IS NOT NULL
       UNION ALL SELECT netuid, kind, 3::smallint, coldkey, block_number FROM chain.account_events
         WHERE netuid IS NOT NULL AND coldkey IS NOT NULL) p
     GROUP BY 1, 2, 3, 4`,
  );
  assert.ok(spans.rows.length > 0 && actors.rows.length > 0);
  return [...spans.rows, ...actors.rows]
    .map((row) => JSON.stringify(row))
    .sort();
}

const fill = async (db: PGlite) =>
  (
    await db.query<Row>(
      "SELECT first_block::text, last_block::text, pending_through::text FROM chain.subnet_event_fill",
    )
  ).rows;

async function filled(db: PGlite) {
  for (let slices = 0; ; slices += 1) {
    const [record] = await fill(db);
    if (!record || Number(record.pending_through) < Number(record.first_block))
      return;
    assert.ok(slices < 40, "the fill does not finish");
    await db.query("SELECT chain.fill_subnet_events()");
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

describe("the subnet spans' trigger and the writer's fill", () => {
  test("from empty, the trigger keeps every insert's spans and participants as the rows fold, and a re-send counts nothing twice", async () => {
    const { db, core } = await fresh();
    await db.exec(sql(SPANS));
    assert.deepEqual(await fill(db), []);
    for (let at = 0; at < 1200; at += 100)
      await core.write("finney", range(at, at + 99));
    await core.write("finney", range(450, 549));
    assert.deepEqual(await held(db), await folded(db));
    // A UID is a participant only where its event names no hotkey; an event
    // naming no subnet is not held.
    const { rows } = await db.query<{ uids: number; subnets: number }>(
      "SELECT (SELECT count(*)::int FROM chain.subnet_event_actors WHERE role = 2) AS uids, " +
        "(SELECT count(DISTINCT netuid)::int FROM chain.subnet_event_spans) AS subnets",
    );
    assert.deepEqual(rows[0], { uids: 5, subnets: 3 });
    // An older block re-sent counts nothing, and moves no participant's
    // newest block.
    await core.write("finney", range(0, 9));
    assert.deepEqual(await held(db), await folded(db));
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
      CREATE ROLE subnets_writer NOLOGIN;
      GRANT USAGE ON SCHEMA chain TO subnets_writer;
      GRANT SELECT, INSERT ON chain.account_events, chain.blocks TO subnets_writer;
      GRANT SELECT ON chain.accounts TO subnets_writer;`);
    for (const fn of [
      "chain.index_subnet_events()",
      "chain.fill_subnet_events()",
    ])
      assert.equal(
        (
          await db.query<{ ok: boolean }>(
            "SELECT has_function_privilege('subnets_writer', $1, 'EXECUTE') AS ok",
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
    await db.exec("SET ROLE subnets_writer");
    try {
      // A transfer on a subnet no other event is on: a key of its own.
      await db.query(
        `INSERT INTO chain.account_events (network_id, block_number, event_index, kind, coldkey, hotkey,
           netuid, amount_rao)
         SELECT 'finney', $1, 50, $2, min(account), max(account), 9, 7 FROM chain.accounts`,
        [BASE + 5, kind],
      );
    } finally {
      await db.exec("RESET ROLE");
    }
    assert.deepEqual(await held(db), await folded(db));
    const kept = await db.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM chain.subnet_event_spans WHERE netuid = 9 AND amount_rao = 7",
    );
    assert.deepEqual(kept.rows, [{ n: 1 }]);
    await db.close();
  });
});

describe("a subnet's event summary over the spans", () => {
  async function loaded() {
    const made = await fresh();
    await made.core.write("finney", range(0, 999));
    await made.db.exec(sql(SPANS));
    for (let at = 1000; at < BLOCKS; at += 100)
      await made.core.write("finney", range(at, at + 99));
    await filled(made.db);
    await covered(made.db);
    return made;
  }

  /** The summary through the spans, then through the rows' fold, which a
   * pending fill forces. Kinds in name order; the fold keeps them in the
   * order it met them. */
  async function bothWays(
    made: Awaited<ReturnType<typeof loaded>>,
    netuid: number,
    cutoff: number,
    limit: number,
  ) {
    const byName = (
      answer: Awaited<ReturnType<typeof loadIndexedSubnetEventSummaryRows>>,
    ) =>
      answer && {
        kinds: [...answer.kinds].sort((a, b) =>
          String(a.event_kind) < String(b.event_kind) ? -1 : 1,
        ),
        recent: answer.recent,
      };
    made.statements.length = 0;
    const spans = byName(
      await loadIndexedSubnetEventSummaryRows(made.env, netuid, cutoff, limit),
    );
    const spanReads = [...made.statements];
    await made.db.exec(
      `UPDATE chain.subnet_event_fill SET last_block = ${HEAD}, pending_through = ${HEAD}`,
    );
    made.statements.length = 0;
    try {
      const rows = byName(
        await loadIndexedSubnetEventSummaryRows(
          made.env,
          netuid,
          cutoff,
          limit,
        ),
      );
      return { spans, rows, spanReads, rowReads: [...made.statements] };
    } finally {
      await made.db.exec(
        "UPDATE chain.subnet_event_fill SET pending_through = first_block - 1",
      );
    }
  }

  // 36 windows each read twice through PGlite: about 34 s on a CI shard,
  // over the suite default of 30 s.
  test("every subnet, window and page is the rows' fold: kinds, sums, participants and recent events", async () => {
    const made = await loaded();
    // A window from part-way through a span (a whole span and both edges),
    // from a span's first block, and from inside the head's own span; the
    // head (HEAD) is part-way through its span.
    for (const first of [BASE + 234, BASE + 1000, BASE + 2400, BASE + 2840])
      for (const netuid of [1, 2, 3])
        for (const limit of [1, 10, 50]) {
          const cutoff = at(first) - 30_000;
          const { spans, rows, spanReads, rowReads } = await bothWays(
            made,
            netuid,
            cutoff,
            limit,
          );
          const label = JSON.stringify({ first, netuid, limit });
          assert.ok(rows, label);
          assert.deepEqual(spans, rows, label);
          if (netuid !== 3 || first < BASE + 2700)
            assert.ok(rows.kinds.length > 0, label);
          assert.ok(
            spanReads.some((text) =>
              text.includes("FROM chain.subnet_event_spans"),
            ),
            label,
          );
          assert.ok(
            rowReads.every(
              (text) => !text.includes("FROM chain.subnet_event_spans"),
            ),
            label,
          );
        }
    // The kinds are named once, whatever their pallet: subnet 1's stakes
    // from both pallets are one kind, with each participant counted once.
    const { spans } = await bothWays(made, 1, at(BASE + 100), 10);
    const stakes = spans!.kinds.filter(
      (row) => row.event_kind === "StakeAdded",
    );
    assert.equal(stakes.length, 1);
    assert.equal(stakes[0]!.hotkey_count, 4);
    assert.equal(stakes[0]!.coldkey_count, 7);
    const served = spans!.kinds.find((row) => row.event_kind === "AxonServed");
    assert.equal(served!.hotkey_count, 5);
    await made.db.close();
  }, 120_000);

  test("a window past the head has no events, as the fold has none", async () => {
    const made = await loaded();
    const { spans, rows } = await bothWays(made, 1, at(HEAD) + 1000, 10);
    assert.deepEqual(spans, { kinds: [], recent: [] });
    assert.deepEqual(rows, spans);
    await made.db.close();
  });

  test("the spans answer only a window they hold: not below the floor, and not while the fill has its blocks to fold", async () => {
    const made = await loaded();
    const cutoff = at(BASE + 1500) - 30_000;
    const answer = () =>
      loadChainCoreSubnetEventSummary(made.env, 1, cutoff, 10);
    assert.ok(await answer());
    // The fill still folding blocks below the window's first: answered. Its
    // range is stretched past the window, where the fixture's migration (run
    // at block 999) left it short.
    await made.db.exec(
      `UPDATE chain.subnet_event_fill SET last_block = ${BASE + 1500}, pending_through = ${BASE + 1499}`,
    );
    assert.ok(await answer());
    await made.db.exec(
      `UPDATE chain.subnet_event_fill SET pending_through = ${BASE + 1500}`,
    );
    assert.equal(await answer(), undefined);
    await made.db.exec(
      "UPDATE chain.subnet_event_fill SET pending_through = first_block - 1",
    );
    await made.db.exec(
      `UPDATE chain.coverage SET complete_from = ${BASE + 2000} WHERE family = 'account_events'`,
    );
    assert.equal(await answer(), undefined);
    // No core, or no cutoff: nothing to answer from.
    assert.equal(
      await loadChainCoreSubnetEventSummary({}, 1, cutoff, 10),
      undefined,
    );
    assert.equal(
      await loadChainCoreSubnetEventSummary(made.env, 1, 0, 10),
      undefined,
    );
    await made.db.close();
  });
});

describe("the summary's read on a store's answers", () => {
  const WINDOW = {
    floor: "100",
    head: "4500",
    floor_ms: "1000",
    pending: null,
  };
  const KIND = {
    event_kind: "StakeAdded",
    event_count: "3",
    first_block: "2100",
    last_block: "4400",
    first_observed_at: "7000",
    last_observed_at: "9000",
    amount_tao: 1.5,
    alpha_amount: null,
    hotkey_count: "2",
    coldkey_count: "1",
  };
  /** A store answering the window, its blocks, the kinds, the newest spans
   * and the recent rows, each statement recorded. */
  const fake = (
    window: Row | undefined,
    kinds: Row[] = [],
    newest: Row[] = [],
    blocks: Row = { low: 2000, high: 4500 },
  ) => {
    const sent: { text: string; values: unknown[] }[] = [];
    return {
      sent,
      env: {
        NATIVE_CHAIN_READ_STORE: {
          store: {
            query: async (text: string, values: unknown[] = []) => {
              sent.push({ text, values });
              if (text.includes("chain.coverage"))
                return window ? [window] : [];
              if (text.includes("AS high")) return [blocks];
              if (text.includes("WITH k AS")) return kinds;
              if (text.includes("GROUP BY span")) return newest;
              if (text.includes("CROSS JOIN LATERAL")) return [];
              throw new Error(`unexpected statement ${text}`);
            },
          },
        },
      },
    };
  };
  const read = (env: unknown, limit = 10) =>
    loadChainCoreSubnetEventSummary(env, 1, 5000, limit);

  test("a window it cannot read declines", async () => {
    for (const window of [
      undefined,
      { ...WINDOW, floor: null },
      { ...WINDOW, head: "50" },
      { ...WINDOW, floor_ms: null },
      { ...WINDOW, floor_ms: "6000" },
      { ...WINDOW, pending: "not a block" },
    ])
      assert.equal(
        await read(fake(window).env),
        undefined,
        JSON.stringify(window),
      );
  });

  test("the recent page reads the head's partial span, the newest spans until they hold the page, and the first partial span only if they do not", async () => {
    // Blocks 2000 to 4500: whole spans 2 to 3, the head's partial span
    // [4000, 4500], no partial first span.
    const full = fake(
      WINDOW,
      [KIND],
      [
        { span: "3", n: "6" },
        { span: "2", n: "6" },
      ],
    );
    const answer = await read(full.env);
    assert.deepEqual(answer, {
      kinds: [
        {
          event_kind: "StakeAdded",
          event_count: 3,
          first_block: 2100,
          last_block: 4400,
          first_observed_at: 7000,
          last_observed_at: 9000,
          amount_tao: 1.5,
          alpha_amount: null,
          hotkey_count: 2,
          coldkey_count: 1,
        },
      ],
      recent: [],
    });
    const recent = full.sent.find(({ text }) =>
      text.includes("CROSS JOIN LATERAL"),
    )!;
    // The head's partial span and both whole spans (6 events < 10).
    assert.deepEqual(
      recent.values.filter((_, at) => at % 5 === 1 || at % 5 === 2).slice(0, 6),
      [4000, 4500, 3000, 3999, 2000, 2999],
    );
    // One span holds a page of 5: the older one is never read.
    const one = fake(
      WINDOW,
      [KIND],
      [
        { span: "3", n: "6" },
        { span: "2", n: "6" },
      ],
    );
    await read(one.env, 5);
    const narrow = one.sent.find(({ text }) =>
      text.includes("CROSS JOIN LATERAL"),
    )!;
    assert.equal(narrow.text.split("UNION ALL").length, 2);
  });

  test("a window of whole spans with no events reads no rows", async () => {
    // Blocks 2000 to 3999 are spans 2 and 3 exactly: no edge at either end,
    // and no span holds an event, so nothing is left to read.
    const empty = fake(WINDOW, [KIND], [], { low: 2000, high: 3999 });
    const answer = await read(empty.env);
    assert.equal(answer?.recent.length, 0);
    assert.equal(answer?.kinds.length, 1);
    assert.ok(
      empty.sent.every(({ text }) => !text.includes("CROSS JOIN LATERAL")),
    );
  });

  test("an unreadable cell fails the read, logged", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const [kinds, newest] of [
      [[{ ...KIND, event_count: null }], []],
      [[{ ...KIND, amount_tao: "not a sum" }], []],
      [[KIND], [{ span: null, n: "1" }]],
    ] as const)
      assert.equal(
        await read(fake(WINDOW, [...kinds], [...newest]).env),
        undefined,
      );
    assert.equal(logged.mock.calls.length, 3);
    assert.match(
      String(logged.mock.calls[0]![0]),
      /"event":"chain-core-subnet-event-summary","ok":false/,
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
    assert.match(String(logged.mock.calls[3]![0]), /"reason":"refused"/);
  });
});
