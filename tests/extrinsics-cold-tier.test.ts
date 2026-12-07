import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test, vi } from "vitest";
import { loadExtrinsicsHeadHotTier } from "../src/chain-core-detail.ts";
import { encodeCursor } from "../src/cursor.ts";
import { resetModuleState } from "../src/module-state-registry.ts";
import { currentChainCoreWindowAnswerGeneration } from "../src/chain-core-window.ts";
import { RetainedHistoryUnavailableError } from "../src/retained-history-store.ts";
import {
  buildExtrinsicFeed,
  buildAccountExtrinsics,
} from "../src/extrinsics.ts";
const { pg } = await vi.hoisted(async () => ({
  pg: (await import("./helpers/pg-mock.ts")).createPgMock(),
}));
vi.mock("pg", () => pg.module);
const native = vi.hoisted(() => ({ feed: vi.fn() }));
vi.mock("../src/indexed-extrinsic-feeds.ts", () => ({
  loadIndexedExtrinsicFeedPage: native.feed,
}));
import {
  loadAccountExtrinsicsColdTier,
  loadExtrinsicFeedColdTier,
} from "../src/extrinsics-cold-tier.ts";
const TOKEN = {
  NATIVE_PROJECTIONS: "enabled",
  NATIVE_HISTORY_FIXTURE: "obsolete-fixture",
};
const SIGNER = "5EYCAe5jLQhn6ofDSvqF6iY53erXNkwhyE1aCEgvi1NNs91F";
const row = (block: number, index = 0) => ({
  block_number: block,
  extrinsic_index: index,
  extrinsic_hash: "0xabc",
  signer: SIGNER,
  call_module: "SubtensorModule",
  call_function: "set_weights",
  success: true,
  fee_tao: null,
  tip_tao: null,
  call_args: null,
  observed_at: 1700000000000 + block,
});
beforeEach(() => {
  native.feed.mockReset().mockResolvedValue([]);
  pg.control.queries.length = 0;
  pg.control.answers = [];
  pg.control.rows = [];
  pg.control.onQuery = null;
  pg.control.failNext = null;
  vi.stubGlobal(
    "fetch",
    vi.fn(() => {
      throw Error("SQL transport is retired");
    }),
  );
});
afterEach(() => {
  assert.equal(vi.mocked(fetch).mock.calls.length, 0);
  vi.unstubAllGlobals();
  // Each test's store holds its own rows under keys another test reuses, so
  // no test may read a row the hot tier kept from an earlier one.
  resetModuleState();
});
function nativeRows(rows: unknown[]) {
  native.feed.mockResolvedValue(rows);
  return vi.mocked(fetch).mock.calls;
}
test("native rows use the canonical formatter, cursor, offset and signer contract", async () => {
  const rows = [row(10, 2), row(9)];
  nativeRows(rows);
  const cursor = encodeCursor([1700000000009, 9, 0]);
  assert.deepEqual(
    await loadExtrinsicFeedColdTier(TOKEN, { limit: 2, offset: 2 }),
    buildExtrinsicFeed(rows, { limit: 2, offset: 2, nextCursor: cursor }),
  );
  assert.equal(native.feed.mock.calls.at(-1)![3], 2);
  assert.deepEqual(
    await loadAccountExtrinsicsColdTier(TOKEN, SIGNER, { limit: 2 }),
    buildAccountExtrinsics(rows, SIGNER, {
      limit: 2,
      offset: 0,
      nextCursor: cursor,
    }),
  );
  assert.equal(native.feed.mock.calls.at(-1)![1].signer, SIGNER);
  nativeRows([row(1)]);
  assert.equal(
    (await loadExtrinsicFeedColdTier(TOKEN, { limit: 2 }))!.next_cursor,
    null,
  );
  nativeRows([{ ...row(1), block_number: null }]);
  assert.equal(
    (await loadExtrinsicFeedColdTier(TOKEN, { limit: 1 }))!.next_cursor,
    null,
  );
});
test("every public filter reaches the native index without coercing false or widening intersections", async () => {
  const cursor = encodeCursor([20, 10, 1]);
  await loadExtrinsicFeedColdTier(
    TOKEN,
    {
      limit: 2,
      offset: 200,
      cursor,
      signer: SIGNER,
      module: "Balances",
      callFunction: "transfer",
      success: false,
      block: 10,
      blockStart: 9,
      blockEnd: 11,
      from: 2,
      to: 20,
    },
    "testnet",
  );
  const [e, selector, limit, offset, network] = native.feed.mock.calls[0];
  assert.equal(e, TOKEN);
  assert.equal(limit, 2);
  assert.equal(offset, 0);
  assert.equal(network, "testnet");
  assert.deepEqual(selector, {
    signer: SIGNER,
    module: "Balances",
    callFunction: "transfer",
    success: false,
    blockStart: 10,
    blockEnd: 10,
    observedStart: 2,
    observedEnd: 20,
    cursor: [20, 10, 1],
  });
  await loadExtrinsicFeedColdTier(TOKEN, {
    limit: 2,
    offset: 1,
    cursor: "bad",
    blockStart: 3,
    blockEnd: 9,
  });
  assert.equal(native.feed.mock.calls.at(-1)![1].cursor, null);
  assert.equal(native.feed.mock.calls.at(-1)![3], 1);
});
test("invalid filters decline before touching the store, even with a legacy token", async () => {
  for (const query of [
    { limit: 0 },
    { limit: NaN },
    { limit: 1, offset: -1 },
    { limit: 1, offset: 251 },
    { limit: 1, signer: "bad" },
    { limit: 1, module: "' OR 1=1" },
    { limit: 1, callFunction: "x;" },
    { limit: 1, success: "false" },
    { limit: 1, block: NaN },
    { limit: 1, blockStart: -1 },
    { limit: 1, blockEnd: -1 },
    { limit: 1, from: -1 },
    { limit: 1, to: NaN },
  ])
    assert.equal(await loadExtrinsicFeedColdTier(TOKEN, query as never), null);
  assert.equal(
    await loadAccountExtrinsicsColdTier(TOKEN, "invalid", { limit: 1 }),
    null,
  );
  assert.equal(native.feed.mock.calls.length, 0);
});
test("missing qualification and failed indexes decline rather than falling back to SQL or returning absence", async () => {
  for (const value of [undefined, null]) {
    native.feed.mockResolvedValue(value);
    assert.equal(await loadExtrinsicFeedColdTier(TOKEN, { limit: 2 }), null);
    assert.equal(
      await loadAccountExtrinsicsColdTier(TOKEN, SIGNER, { limit: 2 }),
      null,
    );
  }
  nativeRows([]);
  assert.deepEqual(
    await loadExtrinsicFeedColdTier(TOKEN, { limit: 2 }),
    buildExtrinsicFeed([], { limit: 2, offset: 0, nextCursor: null }),
  );
});
describe("loadExtrinsicFeedColdTier -- the hot head", () => {
  const hotRow = (block: number, index = 0, over = {}) => ({
    block_number: block,
    extrinsic_index: index,
    extrinsic_hash: `0x${block.toString(16).padStart(64, "0")}`,
    signer: "5EYCAe5jLQhn6ofDSvqF6iY53erXNkwhyE1aCEgvi1NNs91F",
    call_module: "SubtensorModule",
    call_function: "set_weights",
    success: true,
    fee_tao: 0,
    tip_tao: 0,
    call_args: "{}",
    observed_at: 1_700_000_000_000 + block,
    ...over,
  });

  /** The chain core's read store holding these rows: a page's keys, then
   * exactly those rows (src/chain-core-read.ts). */
  function store(rows: Record<string, unknown>[], floor?: number) {
    const seen: { sql: string; values: unknown[] }[] = [];
    const query = async (sql: string, values: unknown[] = []) => {
      seen.push({ sql, values });
      // The chain core's whole-detail window, when the test gives it one.
      if (sql.includes("FROM chain.coverage"))
        return floor === undefined
          ? []
          : [{ floor, head: 1_000, observed: 1_700_000_001_000 }];
      // A named signer resolves to its account id (the filter's statement,
      // which alone names its calls column).
      if (sql.endsWith(" AS calls")) return [{ signer: "7", calls: null }];
      return sql.includes("x.extrinsic_index = ?")
        ? rows
        : rows.map((row) => ({
            block_number: row.block_number,
            extrinsic_index: row.extrinsic_index,
          }));
    };
    return {
      seen,
      env: { ...TOKEN, NATIVE_CHAIN_READ_STORE: { store: { query } } } as never,
    };
  }

  test("A FULL PAGE COMES FROM THE HOT STORE, with no lakehouse query", async () => {
    const q = nativeRows([]);
    const { seen, env } = store([hotRow(900), hotRow(899)]);
    // `loadExtrinsicFeedColdTier` returns the BUILT feed, not the raw page --
    // `buildExtrinsicFeed` is what shapes it, so assert on what callers see.
    const page = await loadExtrinsicFeedColdTier(env, { limit: 2 });
    assert.ok(page);
    assert.equal(page.extrinsics.length, 2);
    assert.equal(q.length, 0, `expected no R2 SQL:\n${q.join("\n")}`);
    // The window's coverage record is read beside the page; every page read
    // is in the feed's order.
    const pages = seen.filter(
      (read) => !read.sql.includes("FROM chain.coverage"),
    );
    assert.ok(pages.length > 0);
    assert.ok(
      pages.every((read) =>
        /ORDER BY (?:\w+\.)?block_number DESC, (?:\w+\.)?extrinsic_index DESC/.test(
          read.sql,
        ),
      ),
      "the hot leg reads the feed's order, the block's own time",
    );
  });

  test("A SHORT PAGE FALLS THROUGH -- it does not truncate the feed", async () => {
    const q = nativeRows([]);
    const { env } = store([hotRow(900)]);
    await loadExtrinsicFeedColdTier(env, { limit: 5 });
    assert.equal(native.feed.mock.calls.length, 1, "expected the indexed read");
    assert.equal(q.length, 0);
  });

  test("A SHORT PAGE NO FEED ANSWERS is the window's rows, labelled", async () => {
    nativeRows([]);
    const { env } = store([hotRow(900)]);
    const unavailable = new RetainedHistoryUnavailableError();
    for (const decline of [
      () => native.feed.mockResolvedValueOnce(undefined),
      () => native.feed.mockRejectedValueOnce(unavailable),
    ]) {
      decline();
      const before = currentChainCoreWindowAnswerGeneration();
      const page = await loadExtrinsicFeedColdTier(env, { limit: 5 });
      assert.equal(page?.extrinsics.length, 1);
      assert.equal(currentChainCoreWindowAnswerGeneration(), before + 1);
    }
    // A failed index still fails closed, short page or not.
    native.feed.mockResolvedValueOnce(null);
    assert.equal(await loadExtrinsicFeedColdTier(env, { limit: 5 }), null);
  });

  test("A SHORT PAGE KEEPS THE WINDOW'S ROWS and asks the archive only below the floor", async () => {
    // The archive's source ceiling trails the head, so letting its page
    // REPLACE the window's dropped every row between that ceiling and the
    // head: an account's newest extrinsics vanished from its own feed.
    nativeRows([hotRow(700), hotRow(650)]);
    const { env } = store([hotRow(900)], 800);
    const page = await loadAccountExtrinsicsColdTier(env, SIGNER, {
      limit: 3,
    });
    assert.deepEqual(
      page!.extrinsics.map((x) => x.block_number),
      [900, 700, 650],
    );
    assert.ok(page!.next_cursor, "a full merged page paginates");
    const [, selector, limit, offset, network, bounds] =
      native.feed.mock.calls[0]!;
    assert.equal(selector.blockEnd, 799);
    assert.equal(selector.signer, SIGNER);
    assert.equal(limit, 2, "the archive fills only what the window left");
    assert.equal(offset, 0);
    assert.equal(network, undefined);
    assert.deepEqual(bounds, { reach: 799 });
  });

  test("A ROW BELOW THE FLOOR is the archive's, not the window's", async () => {
    // The core may hold rows below its whole range; they are not complete.
    nativeRows([hotRow(790, 1), hotRow(780)]);
    const { env } = store([hotRow(900), hotRow(790)], 800);
    const page = await loadExtrinsicFeedColdTier(env, { limit: 2 });
    assert.deepEqual(
      page!.extrinsics.map((x) => [x.block_number, x.extrinsic_index]),
      [
        [900, 0],
        [790, 1],
      ],
    );
    assert.equal(native.feed.mock.calls[0]![2], 1);
    // A window block_end beneath the floor stays the caller's.
    native.feed.mockClear();
    await loadExtrinsicFeedColdTier(store([], 800).env, {
      limit: 2,
      blockEnd: 500,
    });
    assert.equal(native.feed.mock.calls[0]![1].blockEnd, 500);
  });

  test("A WINDOW FROM THE CHAIN'S FIRST BLOCK answers a short page whole", async () => {
    const { env } = store([hotRow(900)], 0);
    const page = await loadAccountExtrinsicsColdTier(env, SIGNER, {
      limit: 5,
    });
    assert.equal(page!.extrinsics.length, 1);
    assert.equal(native.feed.mock.calls.length, 0, "the archive was asked");
  });

  test("A REQUEST STARTING INSIDE THE WINDOW never opens the archive", async () => {
    const { env } = store([hotRow(900)], 800);
    const page = await loadAccountExtrinsicsColdTier(env, SIGNER, {
      limit: 5,
      blockStart: 850,
    });
    assert.equal(page!.extrinsics.length, 1);
    assert.equal(native.feed.mock.calls.length, 0);
  });

  test("AN ARCHIVE THAT CANNOT ANSWER below the floor leaves the window's rows, labelled", async () => {
    const { env } = store([hotRow(900), hotRow(790)], 800);
    native.feed.mockRejectedValueOnce(new RetainedHistoryUnavailableError());
    const before = currentChainCoreWindowAnswerGeneration();
    const page = await loadExtrinsicFeedColdTier(env, { limit: 5 });
    assert.deepEqual(
      page!.extrinsics.map((x) => x.block_number),
      [900],
    );
    assert.equal(page!.next_cursor, null);
    assert.equal(currentChainCoreWindowAnswerGeneration(), before + 1);
  });

  test("A FAILED CORE READ IS LOGGED, not swallowed", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      nativeRows([hotRow(700)]);
      const env = {
        ...TOKEN,
        NATIVE_CHAIN_READ_STORE: {
          store: {
            query: async () => {
              throw new Error("canceling statement due to statement timeout");
            },
          },
        },
      } as never;
      const page = await loadExtrinsicFeedColdTier(env, { limit: 5 });
      assert.deepEqual(
        page!.extrinsics.map((x) => x.block_number),
        [700],
      );
      const logged = error.mock.calls.map(([line]) => JSON.parse(String(line)));
      assert.equal(logged.length, 2, "the key read and the coverage read");
      for (const line of logged)
        assert.deepEqual(line, {
          event: "chain-core-detail-read",
          ok: false,
          reason: "canceling statement due to statement timeout",
        });
      // A driver that throws something other than an Error says what.
      error.mockClear();
      await loadExtrinsicFeedColdTier(
        {
          ...TOKEN,
          NATIVE_CHAIN_READ_STORE: {
            store: {
              query: async () => {
                throw "connection reset";
              },
            },
          },
        } as never,
        { limit: 5 },
      );
      assert.ok(
        error.mock.calls.some(
          ([line]) => JSON.parse(String(line)).reason === "connection reset",
        ),
      );
    } finally {
      error.mockRestore();
    }
  });

  test("AN OFFSET PAGE IS NOT SERVED from the hot store", async () => {
    // `offset > 0` means a deep walk, and the over-fetch-then-slice trade the
    // lakehouse leg makes exists only because R2 SQL has no OFFSET. Repeating
    // it here would pull the same rows through a second store for no gain.
    const q = nativeRows([]);
    const { seen, env } = store([hotRow(900), hotRow(899), hotRow(898)]);
    await loadExtrinsicFeedColdTier(env, { limit: 2, offset: 1 });
    assert.equal(seen.length, 0, "the hot store was asked for an offset page");
    assert.equal(native.feed.mock.calls.length, 1);
    assert.equal(q.length, 0);
  });

  test("THE CURSOR SEEKS ON the complete strict tuple the token encodes", async () => {
    // Extrinsics share a block, so no prefix of the composite key is a total
    // order -- and the public token leads with `observed_at`. A hot leg seeking
    // on anything else would mis-page against the lakehouse leg's own tokens.
    const { env } = store([hotRow(900), hotRow(899)]);
    nativeRows([]);
    const first = await loadExtrinsicFeedColdTier(env, { limit: 2 });
    assert.ok(first?.next_cursor, "a full page must paginate");

    const second = store([hotRow(898), hotRow(897)]);
    nativeRows([]);
    await loadExtrinsicFeedColdTier(second.env, {
      limit: 2,
      cursor: first.next_cursor,
    });
    // The core seeks on the token's (block, index): its rows tell time by the
    // block, so that order is the feed's.
    assert.ok(
      second.seen[0]!.values.includes(899) &&
        second.seen[0]!.values.includes(0),
      JSON.stringify(second.seen[0]),
    );
  });

  test("EVERY FILTER IS APPLIED IN THE QUERY", async () => {
    const { seen, env } = store([hotRow(900)]);
    nativeRows([]);
    await loadExtrinsicFeedColdTier(env, {
      limit: 1,
      signer: "5EYCAe5jLQhn6ofDSvqF6iY53erXNkwhyE1aCEgvi1NNs91F",
      module: "SubtensorModule",
      callFunction: "set_weights",
      success: true,
    });
    // Each filter reaches the core's key read (tests/chain-core-detail.test.ts
    // proves each one narrows it against the real schema).
    const reads = JSON.stringify(seen);
    for (const value of [
      "5EYCAe5jLQhn6ofDSvqF6iY53erXNkwhyE1aCEgvi1NNs91F",
      "SubtensorModule",
      "set_weights",
    ])
      assert.ok(reads.includes(value), value);
  });

  test("AN UNUSABLE ARGUMENT REFUSES, and issues no query", async () => {
    // `loadExtrinsicsHeadHotTier` is EXPORTED, so "the one caller already
    // validated it" is a property of today's code and not of the function.
    // An INVERTED window is in here too: it matches nothing at any height, so
    // refusing beats asking a question whose answer is already known.
    const { seen, env } = store([]);
    for (const [label, opts] of [
      ["zero limit", { limit: 0, ceilingObservedAt: null }],
      ["NaN limit", { limit: Number.NaN, ceilingObservedAt: null }],
      ["unusable ceiling", { limit: 5, ceilingObservedAt: Number.NaN }],
      [
        "unusable block_start",
        { limit: 5, ceilingObservedAt: null, blockStart: Number.NaN },
      ],
      [
        "unusable block_end",
        { limit: 5, ceilingObservedAt: null, blockEnd: Number.NaN },
      ],
      [
        "inverted window",
        { limit: 5, ceilingObservedAt: null, blockStart: 500, blockEnd: 100 },
      ],
      [
        "invalid block",
        { limit: 5, ceilingObservedAt: null, block: Number.NaN },
      ],
      [
        "invalid time floor",
        { limit: 5, ceilingObservedAt: null, floorObservedAt: -1 },
      ],
      [
        "non-array cursor",
        { limit: 5, ceilingObservedAt: null, cursor: "bad" as never },
      ],
      [
        "short cursor",
        { limit: 5, ceilingObservedAt: null, cursor: [] as never },
      ],
      [
        "invalid cursor cell",
        { limit: 5, ceilingObservedAt: null, cursor: [1, -1, 0] },
      ],
      ["empty signer", { limit: 5, ceilingObservedAt: null, signer: "" }],
      [
        "non-boolean success",
        { limit: 5, ceilingObservedAt: null, success: "yes" as never },
      ],
    ] as [string, Parameters<typeof loadExtrinsicsHeadHotTier>[1]][]) {
      assert.equal(
        await loadExtrinsicsHeadHotTier(env, opts),
        null,
        `${label} must be refused`,
      );
    }
    assert.equal(seen.length, 0, "an unusable argument reached the store");
  });

  test("A VALID BLOCK WINDOW IS APPLIED, not dropped", async () => {
    // The first version of this leg ignored `block_start`/`block_end` entirely,
    // which is a WRONG ANSWER rather than a slow one: a windowed request would
    // have been handed the newest N regardless of the window.
    const { seen, env } = store([hotRow(900)]);
    nativeRows([]);
    await loadExtrinsicFeedColdTier(env, {
      limit: 1,
      blockStart: 100,
      blockEnd: 900,
    });
    assert.ok(
      seen.some(
        (read) => read.values.includes(100) && read.values.includes(900),
      ),
      JSON.stringify(seen),
    );
  });

  test("ANOTHER NETWORK never reads mainnet's hot store", async () => {
    nativeRows([]);
    const { seen, env } = store([hotRow(900), hotRow(899)]);
    await loadExtrinsicFeedColdTier(env, { limit: 2 }, "testnet");
    assert.equal(seen.length, 0, "mainnet's hot store was asked for testnet");
  });
});

test("the hot tier receives the same bounded observation window", async () => {
  await loadExtrinsicFeedColdTier(TOKEN, { limit: 2, from: 100, to: 200 });
  assert.equal(native.feed.mock.calls[0][1].observedStart, 100);
  assert.equal(native.feed.mock.calls[0][1].observedEnd, 200);
});
