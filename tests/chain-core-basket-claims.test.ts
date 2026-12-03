// An account's Root claims from their keys (src/chain-core-basket-claims.ts):
// the day rollup's claim days (migration 0093), the account's spans inside
// them (0068), then only those blocks. Held to the statement the root-claim
// surface sent before, row for row, for every side an account can claim on.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, test, vi } from "vitest";
import { createPgChainCore } from "../src/chain-core-pg.ts";
import type { ChainCoreRows } from "../src/chain-core-pg.ts";
import { loadAccountBasketClaimEventsHotTier } from "../src/chain-core-detail.ts";
import {
  boundedRanges,
  loadAccountKindEventsKeyed,
} from "../src/chain-core-basket-claims.ts";
import { CHAIN_CORE_DETAIL } from "../src/chain-core-read.ts";
import type { ChainViewsStore } from "../src/chain-core-read.ts";
import { ROOT_CLAIM_BASKET_EVENT_KINDS } from "../src/account-root-claim.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";
import { encodeAccountId32 } from "../src/ss58.ts";

const sql = (name: string) =>
  readFileSync(
    new URL(`../migrations/postgres/${name}`, import.meta.url),
    "utf8",
  );
const MIGRATIONS = [
  "0057_chain_core.sql",
  "0058_chain_core_reads.sql",
  "0059_chain_core_block_time.sql",
  "0064_chain_core_extrinsic_keys.sql",
  "0067_chain_core_block_headers.sql",
  "0068_chain_core_account_keys.sql",
  "0093_chain_core_account_rollups.sql",
];

const BASE = 9_700_000;
/** An hour a block: a day is 24 blocks, and the run spans 50 days. */
const T0 = Date.parse("2026-10-01T00:30:00Z");
const HOUR = 3_600_000;
const BLOCKS = 1200;
const key = (fill: number) => encodeAccountId32(new Uint8Array(32).fill(fill))!;
const COLD = key(1);
const HOT = key(2);
const SELF = key(3);
const QUIET = key(4);
const RARE = key(5);
const UNKNOWN = key(9);
const hash = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
const COLUMNS =
  "block_number, event_index, extrinsic_index, event_kind, hotkey, coldkey, " +
  "netuid, uid, amount_tao, alpha_amount, observed_at";

/** Block BASE + i: COLD stakes onto HOT every block (noise on both), claims
 * from HOT every 3rd block and has dust skipped every 7th; SELF claims as its
 * own coldkey and hotkey every 50th; RARE claims once, on the first day;
 * QUIET only stakes. */
function block(i: number): ChainCoreRows {
  const n = BASE + i;
  const at = T0 + i * HOUR;
  const events: [string, Record<string, unknown>][] = [
    [
      "StakeAdded",
      { coldkey: COLD, hotkey: HOT, netuid: i % 3, amount_tao: "1" },
    ],
    ["StakeAdded", { coldkey: QUIET, hotkey: HOT, netuid: 1, amount_tao: "2" }],
  ];
  if (i % 3 === 0)
    events.push([
      "BasketClaimed",
      { coldkey: COLD, hotkey: HOT, netuid: i % 4, amount_tao: "0.5" },
    ]);
  if (i % 7 === 0)
    events.push(["BasketClaimDustSkipped", { coldkey: COLD, netuid: 2 }]);
  if (i % 50 === 0)
    events.push([
      "BasketClaimed",
      { coldkey: SELF, hotkey: SELF, netuid: 0, amount_tao: "3" },
    ]);
  if (i === 5)
    events.push(["BasketClaimed", { coldkey: RARE, hotkey: HOT, netuid: 1 }]);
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
    chainEventRows: events.map(([method], e) => ({
      block_number: n,
      event_index: e,
      pallet: "SubtensorModule",
      method,
      args: "[]",
      phase: "ApplyExtrinsic",
      extrinsic_index: 0,
      observed_at: at,
    })),
    accountEventRows: events.map(([method, fields], e) => ({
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

let db: PGlite;
const sent: string[] = [];
const store: ChainViewsStore = {
  query: async <Row>(text: string, values: unknown[] = []) => {
    sent.push(text);
    return (await db.query<Row>(toPositionalPlaceholders(text), values)).rows;
  },
};
const env = { NATIVE_CHAIN_READ_STORE: { store } };

/** The statement the root-claim surface sent before. */
async function before(ss58: string, limit: number) {
  const list = ROOT_CLAIM_BASKET_EVENT_KINDS.map((k) => `'${k}'`).join(",");
  return (
    await db.query(
      toPositionalPlaceholders(
        CHAIN_CORE_DETAIL.accountKindEvents(COLUMNS, list),
      ),
      ["finney", ss58, ss58, limit],
    )
  ).rows;
}

const claims = (ss58: string, limit: number) =>
  loadAccountBasketClaimEventsHotTier(
    env,
    ss58,
    ROOT_CLAIM_BASKET_EVENT_KINDS,
    limit,
  );

const CASES: [string, string, number][] = [
  ["a coldkey's claims and dust on two kinds", COLD, 100],
  ["a coldkey's newest claim alone", COLD, 1],
  ["a coldkey's whole history, past its count", COLD, 2000],
  ["the hotkey the claims name", HOT, 100],
  ["an account that is its own hotkey", SELF, 100],
  ["one claim on the first day", RARE, 100],
  ["an account with no claims", QUIET, 100],
  ["an address the core has never seen", UNKNOWN, 100],
];

beforeAll(async () => {
  db = new PGlite();
  for (const file of MIGRATIONS) await db.exec(sql(file));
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
  for (let at = 0; at < BLOCKS; at += 100)
    await core.write("finney", range(at, at + 99));
});

afterAll(async () => {
  await db.close();
});

describe("an account's claims from their keys", () => {
  test.each(CASES)(
    "%s: the same rows as the window's statement, without it",
    async (_name, ss58, limit) => {
      sent.length = 0;
      const rows = await claims(ss58, limit);
      assert.deepEqual(rows, await before(ss58, limit));
      assert.ok(
        sent.every((text) => !text.includes("FROM chain.account_event_rows")),
        "the window's statement was sent",
      );
    },
  );

  test("the claims are many and span every side, so the equality says something", async () => {
    assert.equal((await before(COLD, 2000)).length, 400 + 172);
    assert.equal((await before(HOT, 100)).length, 100);
    assert.equal((await before(SELF, 100)).length, 24);
    assert.equal((await before(RARE, 100)).length, 1);
  });

  test("a page reads only its claim days' spans, never the window", async () => {
    sent.length = 0;
    await claims(COLD, 5);
    const rows = sent.find((text) =>
      text.includes("FROM chain.account_events e"),
    )!;
    // The newest claims sit in the last day: its spans, a range each.
    assert.ok(rows.split("UNION ALL").length <= 2, rows);
  });

  test("before the account keys are whole, each claim day is read by its blocks", async () => {
    await db.exec(
      `INSERT INTO chain.account_event_fill VALUES ('finney', ${BASE}, ${BASE + 10_000}, ${BASE + 10_000})`,
    );
    try {
      for (const [, ss58, limit] of CASES) {
        sent.length = 0;
        assert.deepEqual(await claims(ss58, limit), await before(ss58, limit));
        assert.ok(
          sent.every((text) => !text.includes("account_event_spans s")),
        );
      }
    } finally {
      await db.exec("DELETE FROM chain.account_event_fill");
    }
  });

  test("while the rollup is still filling, the window's statement answers", async () => {
    await db.exec(
      `INSERT INTO chain.account_event_rollup_fill VALUES ('finney', ${BASE}, ${BASE + 10_000}, ${BASE + 10_000})`,
    );
    try {
      sent.length = 0;
      assert.deepEqual(await claims(COLD, 100), await before(COLD, 100));
      assert.ok(
        sent.some((text) => text.includes("FROM chain.account_event_rows")),
      );
    } finally {
      await db.exec("DELETE FROM chain.account_event_rollup_fill");
    }
  });

  test("a kind the core has never decoded, or an account with no keys there, holds no claims", async () => {
    assert.deepEqual(
      await loadAccountKindEventsKeyed(
        store,
        "finney",
        COLD,
        ["NoSuchKind"],
        100,
        COLUMNS,
      ),
      [],
    );
    // The account keys are what a page's blocks are read through: an account
    // they hold nothing for is read nowhere.
    await db.exec("BEGIN");
    try {
      await db.query(
        "DELETE FROM chain.account_event_spans WHERE account = (SELECT account FROM chain.accounts WHERE ss58 = $1)",
        [RARE],
      );
      assert.deepEqual(await claims(RARE, 100), []);
    } finally {
      await db.exec("ROLLBACK");
    }
    assert.equal((await claims(RARE, 100))!.length, 1);
  });

  test("a failed keyed read is logged and declines to the window's statement, never throws", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const failing: ChainViewsStore = {
        query: async () => {
          throw new Error("canceling statement due to statement timeout");
        },
      };
      assert.equal(
        await loadAccountKindEventsKeyed(
          failing,
          "finney",
          COLD,
          ROOT_CLAIM_BASKET_EVENT_KINDS,
          100,
          COLUMNS,
        ),
        undefined,
      );
      // The window's statement fails on the same store: no claims, not a
      // throw.
      assert.equal(
        await loadAccountBasketClaimEventsHotTier(
          { NATIVE_CHAIN_READ_STORE: { store: failing } },
          COLD,
          ROOT_CLAIM_BASKET_EVENT_KINDS,
          100,
        ),
        null,
      );
      // A core without the rollup (migration 0093 not applied) reads as it
      // did before it.
      const before0093: ChainViewsStore = {
        query: async <Row>(text: string, values: unknown[] = []) => {
          if (text.includes("chain.account_event_rollup"))
            throw new Error(
              'relation "chain.account_event_rollups" does not exist',
            );
          return store.query<Row>(text, values);
        },
      };
      assert.deepEqual(
        await loadAccountBasketClaimEventsHotTier(
          { NATIVE_CHAIN_READ_STORE: { store: before0093 } },
          COLD,
          ROOT_CLAIM_BASKET_EVENT_KINDS,
          100,
        ),
        await before(COLD, 100),
      );
      assert.deepEqual(JSON.parse(String(error.mock.calls[0]![0])), {
        event: "chain-core-basket-claims",
        ok: false,
        reason: "canceling statement due to statement timeout",
      });
    } finally {
      error.mockRestore();
    }
  });
});

describe("the keyed read on a store's answers", () => {
  test("the plan's days are read newest first in whatever order they arrive, a day both sides hold together", async () => {
    const day = (side: number, day: string, lo: number, n: number) => ({
      rolled: true,
      keyed: false,
      account: "7",
      kinds: "40,41",
      side,
      day,
      lo,
      hi: lo + 49,
      n,
    });
    const read: unknown[][] = [];
    const planned: ChainViewsStore = {
      query: async (text: string, values: unknown[] = []) => {
        if (text.includes("AS rolled"))
          // Both sides' claims on the newest day first, then the oldest day,
          // then the day between them.
          return [
            day(1, "2026-11-03", 3000, 1),
            day(2, "2026-11-03", 3050, 1),
            day(1, "2026-11-01", 1000, 3),
            day(1, "2026-11-02", 2000, 2),
          ] as never;
        read.push(values);
        return [] as never;
      },
    };
    assert.deepEqual(
      await loadAccountKindEventsKeyed(
        planned,
        "finney",
        COLD,
        ROOT_CLAIM_BASKET_EVENT_KINDS,
        3,
        COLUMNS,
      ),
      [],
    );
    // The newest day's two claims and the next day's two reach the page of
    // three: those days' blocks are read, on both sides, and the oldest
    // day's never is. Read in arrival order, the oldest day's three would
    // have reached it first, and every day would be read.
    assert.equal(read.length, 1);
    const [values] = read as [unknown[]];
    for (const lo of [2000, 3000, 3050])
      assert.ok(values.includes(lo), `${lo} unread`);
    assert.ok(!values.includes(1000), "the oldest day was read");
  });

  test("a failed read that throws no Error is logged by its value and declines", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const refusing: ChainViewsStore = {
        query: async () => {
          throw "connection refused";
        },
      };
      assert.equal(
        await loadAccountKindEventsKeyed(
          refusing,
          "finney",
          COLD,
          ROOT_CLAIM_BASKET_EVENT_KINDS,
          100,
          COLUMNS,
        ),
        undefined,
      );
      assert.deepEqual(JSON.parse(String(error.mock.calls[0]![0])), {
        event: "chain-core-basket-claims",
        ok: false,
        reason: "connection refused",
      });
    } finally {
      error.mockRestore();
    }
  });
});

describe("boundedRanges", () => {
  test("joins a column's nearest ranges until they fit, and covers every block it was given", () => {
    const ranges = Array.from({ length: 10 }, (_, i) => ({
      column: (i % 2 === 0 ? "coldkey" : "hotkey") as "coldkey" | "hotkey",
      lo: i * 1000 + (i === 4 ? 50 : 0),
      hi: i * 1000 + 10,
    }));
    const bounded = boundedRanges(ranges, 4);
    assert.equal(bounded.length, 4);
    for (const range of ranges)
      assert.ok(
        bounded.some(
          (b) =>
            b.column === range.column && b.lo <= range.lo && b.hi >= range.hi,
        ),
        JSON.stringify(range),
      );
    // Evenly spaced ranges pair up: none grows over its neighbours' blocks.
    assert.deepEqual(
      boundedRanges(
        Array.from({ length: 8 }, (_, i) => ({
          column: "coldkey" as const,
          lo: i * 100,
          hi: i * 100 + 10,
        })),
        4,
      ),
      [600, 400, 200, 0].map((lo) => ({
        column: "coldkey",
        lo,
        hi: lo + 110,
      })),
    );
    // Overlapping and adjacent ranges of one column are one.
    assert.deepEqual(
      boundedRanges(
        [
          { column: "coldkey", lo: 10, hi: 20 },
          { column: "coldkey", lo: 21, hi: 30 },
          { column: "coldkey", lo: 15, hi: 18 },
          { column: "hotkey", lo: 10, hi: 20 },
        ],
        64,
      ),
      [
        { column: "coldkey", lo: 10, hi: 30 },
        { column: "hotkey", lo: 10, hi: 20 },
      ],
    );
  });
});
