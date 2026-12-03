// The chain core's account reads that ran into the 30 s statement timeout
// (2026-12-03): a subnet's registrations walked the rendered view from the head
// down to the core's floor, its kind a name and its window a block time that
// bounded nothing; a validator's nominators read their ranges with a block
// lookup a row. Each is held here to the statement it now sends -- the base
// table, its kinds by id, its time window as blocks read once -- and to the
// rows the view's own filters select, with each block's time decoded and with
// none.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { beforeAll, describe, test } from "vitest";
import { createPgChainCore } from "../src/chain-core-pg.ts";
import type { ChainCoreRows } from "../src/chain-core-pg.ts";
import { loadChainCoreAccountFeed } from "../src/chain-core-account-feed.ts";
import { chainCoreAccountReads } from "../src/chain-core-account-spans.ts";
import type { AccountFeedSelector } from "../src/history-account-feed.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";
import { encodeAccountId32 } from "../src/ss58.ts";

const sql = (name: string) =>
  readFileSync(
    new URL(`../migrations/postgres/${name}`, import.meta.url),
    "utf8",
  );

const BASE = 9_800_000;
const T0 = Date.parse("2026-11-20T00:00:00Z");
const STEP = 12_000;
const BLOCKS = 12;
const key = (fill: number) => encodeAccountId32(new Uint8Array(32).fill(fill))!;
const VALIDATOR = key(1);
const NOMINATOR = key(2);
const LEAVER = key(3);
const NEURON = key(4);
const STRANGER = key(5);
const hash = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
const at = (i: number) => T0 + i * STEP;

/** Block BASE + i: a nominator stakes onto the validator in every block and
 * another unstakes from it from the third on; a neuron registers on subnet 0
 * in even blocks and on subnet 59 in odd ones. Each block carries its
 * Timestamp.set. */
function block(i: number): ChainCoreRows {
  const n = BASE + i;
  const events: [string, string, Record<string, unknown>][] = [
    [
      "SubtensorModule",
      "StakeAdded",
      { coldkey: NOMINATOR, hotkey: VALIDATOR, netuid: 1, amount_tao: "2" },
    ],
    [
      "SubtensorModule",
      "NeuronRegistered",
      { hotkey: NEURON, netuid: i % 2 === 0 ? 0 : 59, uid: i },
    ],
  ];
  if (i >= 2)
    events.push([
      "SubtensorModule",
      "StakeRemoved",
      { coldkey: LEAVER, hotkey: VALIDATOR, netuid: 1, amount_tao: "1" },
    ]);
  return {
    blockRows: [
      {
        block_number: n,
        block_hash: hash(n),
        spec_version: 497,
        observed_at: at(i) + 900,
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
        call_args: JSON.stringify([{ name: "now", value: at(i) }]),
        observed_at: at(i),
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
      observed_at: at(i),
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
      observed_at: at(i),
      ...fields,
    })),
  };
}

let db: PGlite;
const statements: { text: string; values: unknown[] }[] = [];
const env = {
  NATIVE_PROJECTIONS: "enabled",
  NATIVE_CHAIN_READ_STORE: {
    tables: ["account_event_rows"],
    store: {
      query: async (text: string, values: unknown[] = []) => {
        statements.push({ text, values });
        return (await db.query(toPositionalPlaceholders(text), values)).rows;
      },
    },
  },
};

beforeAll(async () => {
  db = new PGlite();
  for (const file of [
    "0057_chain_core.sql",
    "0058_chain_core_reads.sql",
    "0059_chain_core_block_time.sql",
    "0064_chain_core_extrinsic_keys.sql",
    "0067_chain_core_block_headers.sql",
    "0068_chain_core_account_keys.sql",
  ])
    await db.exec(sql(file));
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
  for (let i = 0; i < BLOCKS; i += 1) await core.write("finney", block(i));
});

type Position = [number, number];

/** The selectors' rows as the feed reads them, aggregate or a page. */
async function read(
  selectors: AccountFeedSelector[],
  aggregate = true,
): Promise<{ rows: Position[]; sent: typeof statements }> {
  statements.length = 0;
  const rows = await loadChainCoreAccountFeed(
    env,
    selectors,
    "mainnet",
    aggregate,
    async (streams) => {
      const out: Position[] = [];
      for (const stream of streams)
        for await (const entry of stream)
          out.push([entry.row.block_number!, entry.row.event_index!]);
      return out;
    },
    aggregate ? undefined : 50,
  );
  assert.ok(rows, JSON.stringify(selectors));
  return { rows, sent: [...statements] };
}

/** The rows the rendered view's own filters select, newest first. */
async function viewRows(where: string): Promise<Position[]> {
  const { rows } = await db.query<{
    block_number: number;
    event_index: number;
  }>(
    "SELECT block_number::int AS block_number, event_index FROM chain.account_event_rows " +
      `WHERE ${where} ORDER BY block_number DESC, event_index DESC`,
  );
  return rows.map((row) => [row.block_number, row.event_index]);
}

/** The statements that read rows of the account index. */
const rowReads = (sent: typeof statements) =>
  sent.filter(({ text }) => text.includes("FROM chain.account_events e"));

describe("a subnet's registrations", () => {
  test("read the base table by the kind's id and the subnet, over the window's blocks only", async () => {
    const start = at(4);
    const { rows, sent } = await read([
      {
        side: "all",
        account: "*",
        kind: "NeuronRegistered",
        netuid: 0,
        observedStart: start,
      },
    ]);
    assert.deepEqual(
      rows,
      await viewRows(
        `event_kind = 'NeuronRegistered' AND netuid = 0 AND observed_at >= ${start}`,
      ),
    );
    assert.deepEqual(
      rows.map(([block]) => block),
      [BASE + 10, BASE + 8, BASE + 6, BASE + 4],
    );
    // Never the rendered view, whose kind is a name and whose time is a join.
    assert.ok(sent.every(({ text }) => !text.includes("account_event_rows")));
    const [walk, ...more] = rowReads(sent);
    assert.equal(more.length, 0);
    assert.match(walk!.text, /e\.kind = ANY\(\?::smallint\[\]\)/);
    assert.match(walk!.text, /e\.netuid = \?/);
    // No row filters itself by its block's time: the window is its blocks,
    // from the first produced at the start, not from the core's floor.
    assert.doesNotMatch(walk!.text, /observed_at\s*[<>]=?\s*\?/);
    assert.deepEqual(walk!.values.slice(0, 3), [
      "finney",
      BASE + 4,
      BASE + BLOCKS - 1,
    ]);
  });

  test("a window's end is its last block too, and a page reads as the aggregate does", async () => {
    const [start, end] = [at(3), at(8) - 1];
    const { rows, sent } = await read(
      [
        {
          side: "all",
          account: "*",
          kind: "NeuronRegistered",
          netuid: 59,
          observedStart: start,
          observedEnd: end,
        },
      ],
      false,
    );
    assert.deepEqual(
      rows,
      await viewRows(
        `event_kind = 'NeuronRegistered' AND netuid = 59 AND observed_at >= ${start} AND observed_at <= ${end}`,
      ),
    );
    assert.deepEqual(
      rows.map(([block]) => block),
      [BASE + 7, BASE + 5, BASE + 3],
    );
    assert.deepEqual(rowReads(sent)[0]!.values.slice(1, 3), [
      BASE + 3,
      BASE + 7,
    ]);
  });
});

describe("a validator's nominators", () => {
  const nominators = (observedStart: number): AccountFeedSelector[] =>
    ["StakeAdded", "StakeRemoved"].map((kind) => ({
      side: "hotkey",
      account: VALIDATOR,
      kind,
      observedStart,
    }));
  const expected = (start: number) =>
    viewRows(
      `hotkey = '${VALIDATOR}' AND event_kind IN ('StakeAdded', 'StakeRemoved') AND observed_at >= ${start}`,
    );

  test("read both kinds in one walk of the validator's spans, with no block lookup a row", async () => {
    const start = at(5);
    const { rows, sent } = await read(nominators(start));
    assert.deepEqual(rows, await expected(start));
    assert.equal(rows.length, 2 * (BLOCKS - 5));
    const reads = rowReads(sent);
    assert.equal(reads.length, 1, "one read of both kinds");
    for (const { text } of reads) {
      assert.match(text, /FROM chain\.account_event_spans|BETWEEN \? AND \?/);
      assert.doesNotMatch(text, /b\.block_number = e\.block_number/);
    }
  });

  test("walk the window as one range while the keys fill, to the same rows", async () => {
    await db.exec(
      `INSERT INTO chain.account_event_fill VALUES ('finney', ${BASE}, ${BASE}, ${BASE})`,
    );
    try {
      const start = at(7);
      const { rows, sent } = await read(nominators(start));
      assert.deepEqual(rows, await expected(start));
      assert.ok(
        sent.every(({ text }) => !text.includes("account_event_spans")),
      );
      const [walk] = rowReads(sent);
      assert.doesNotMatch(walk!.text, /b\.block_number = e\.block_number/);
      assert.deepEqual(walk!.values.slice(1, 3), [BASE + 7, BASE + 11]);
    } finally {
      await db.exec("DELETE FROM chain.account_event_fill");
    }
  });
});

describe("a window as blocks", () => {
  test("is the rows' own time where no block's time is decoded, read by the blocks' observation", async () => {
    await db.exec(
      "UPDATE chain.blocks SET produced_at = NULL WHERE network_id = 'finney'",
    );
    try {
      // The feed's time is then each block's observation, 900 ms after it.
      for (const [start, end] of [
        [at(3) + 900, Number.MAX_SAFE_INTEGER],
        [at(3) + 901, at(9) + 900],
        [0, at(5) + 899],
        [at(BLOCKS) + 900, Number.MAX_SAFE_INTEGER],
      ] as const) {
        const selectors: AccountFeedSelector[] = [
          {
            side: "hotkey",
            account: NEURON,
            kind: "NeuronRegistered",
            observedStart: start,
            observedEnd: end,
          },
        ];
        const { rows } = await read(selectors, false);
        assert.deepEqual(
          rows,
          await viewRows(
            `hotkey = '${NEURON}' AND event_kind = 'NeuronRegistered' AND observed_at >= ${start} AND observed_at <= ${end}`,
          ),
          JSON.stringify([start, end]),
        );
      }
    } finally {
      await db.exec(
        "UPDATE chain.blocks SET produced_at = observed_at - interval '900 milliseconds' WHERE network_id = 'finney'",
      );
    }
  });

  test("a counterparty, a cursor and an account no one names bound the walk as before", async () => {
    // As the side "all" read's counterparty, the other account is the hotkey.
    const { rows: led } = await read(
      [
        {
          side: "all",
          account: "*",
          counterparty: VALIDATOR,
          kind: "StakeRemoved",
        },
      ],
      false,
    );
    assert.deepEqual(
      led,
      await viewRows(
        `hotkey = '${VALIDATOR}' AND event_kind = 'StakeRemoved' AND block_number >= ${BASE}`,
      ),
    );
    const { rows: after } = await read(
      [
        {
          side: "coldkey",
          account: NOMINATOR,
          cursor: [at(6), BASE + 6, 0],
        },
      ],
      false,
    );
    assert.deepEqual(
      after.map(([block]) => block),
      [5, 4, 3, 2, 1, 0].map((i) => BASE + i),
    );
    statements.length = 0;
    assert.deepEqual(
      await loadChainCoreAccountFeed(
        env,
        [{ side: "coldkey", account: STRANGER, blockStart: BASE }],
        "mainnet",
        false,
        async (streams) => streams.length,
        5,
      ),
      1,
    );
    assert.equal(rowReads(statements).length, 0, "no rows read for no one");
  });

  test("an unreadable bound fails the read rather than answer past the window", async () => {
    for (const answer of [[], [{ low: "x", high: BASE }]]) {
      const bound = {
        NATIVE_CHAIN_READ_STORE: {
          store: {
            query: async (text: string) =>
              text.includes("chain.coverage")
                ? [{ floor: BASE, head: BASE + 9, keyed: true }]
                : text.includes("AS counterparty")
                  ? [{ account: "1", counterparty: null, kinds: "1" }]
                  : text.includes("AS high")
                    ? answer
                    : [],
          },
        },
      };
      await assert.rejects(
        loadChainCoreAccountFeed(
          bound,
          [
            {
              side: "all",
              account: "*",
              kind: "NeuronRegistered",
              blockStart: BASE,
              observedEnd: at(4),
            },
          ],
          "mainnet",
          true,
          async () => "folded",
        ),
        /window bounds unreadable/,
      );
    }
  });
});

describe("chainCoreAccountReads", () => {
  test("selectors that differ only in kind are one read of their kinds", () => {
    const side = { side: "hotkey" as const, account: VALIDATOR };
    assert.deepEqual(
      chainCoreAccountReads([
        { ...side, kind: "StakeAdded" },
        { ...side, kind: "StakeRemoved" },
        { ...side, kind: "StakeAdded" },
      ]),
      [
        {
          selector: { ...side, kind: "StakeAdded" },
          kinds: ["StakeAdded", "StakeRemoved"],
        },
      ],
    );
    // A selector naming no kind reads every kind, whichever comes first.
    for (const pair of [
      [{ ...side, kind: "StakeAdded" }, side],
      [side, { ...side, kind: "StakeAdded" }],
    ])
      assert.deepEqual(
        chainCoreAccountReads(pair).map((read) => read.kinds),
        [null],
      );
    // Another side, account or bound stays its own read.
    assert.equal(
      chainCoreAccountReads([
        { ...side, kind: "StakeAdded" },
        { ...side, side: "coldkey", kind: "StakeAdded" },
        { ...side, account: NOMINATOR, kind: "StakeAdded" },
        { ...side, kind: "StakeAdded", netuid: 1 },
        { ...side, kind: "StakeAdded", netuid: null, cursor: null },
      ]).length,
      4,
    );
  });
});
