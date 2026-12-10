import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test, vi } from "vitest";
import { loadExtrinsicsHeadHotTier } from "../src/chain-core-detail.ts";
import { resetModuleState } from "../src/module-state-registry.ts";
import { currentChainCoreWindowAnswerGeneration } from "../src/chain-core-window.ts";
import { RetainedHistoryUnavailableError } from "../src/retained-history-store.ts";
const { pg } = await vi.hoisted(async () => ({
  pg: (await import("./helpers/pg-mock.ts")).createPgMock(),
}));
vi.mock("pg", () => pg.module);
import {
  loadAccountExtrinsicsColdTier,
  loadExtrinsicFeedColdTier,
} from "../src/extrinsics-cold-tier.ts";

// The extrinsic feeds read the chain core alone (ADR 0033): a page inside its
// window is the whole answer, an offset page is read from it too, and a core
// that cannot answer declines.
const TOKEN = { NATIVE_PROJECTIONS: "enabled" };
const SIGNER = "5EYCAe5jLQhn6ofDSvqF6iY53erXNkwhyE1aCEgvi1NNs91F";
beforeEach(() => {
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

describe("loadExtrinsicFeedColdTier reads the chain core", () => {
  const hotRow = (block: number, index = 0, over = {}) => ({
    block_number: block,
    extrinsic_index: index,
    extrinsic_hash: `0x${block.toString(16).padStart(64, "0")}`,
    signer: SIGNER,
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
   * exactly those rows (src/chain-core-read.ts), over a whole-detail window
   * from `floor` (genesis unless given; null for none). */
  function store(rows: Record<string, unknown>[], floor: number | null = 0) {
    const seen: { sql: string; values: unknown[] }[] = [];
    const query = async (sql: string, values: unknown[] = []) => {
      seen.push({ sql, values });
      if (sql.includes("FROM chain.coverage"))
        return floor === null
          ? []
          : [{ floor, head: 1_000, observed: 1_700_000_001_000 }];
      // A named signer resolves to its account id, and a named call to its
      // call id (the lookup statement, which alone names its calls column).
      if (sql.endsWith(" AS calls")) return [{ signer: "7", calls: "3" }];
      return sql.includes("AS call_args")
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
  const pages = <T extends { sql: string }>(seen: T[]) =>
    seen.filter((read) => !read.sql.includes("FROM chain.coverage"));

  test("a full page comes from the chain core, in the feed's order", async () => {
    const { seen, env } = store([hotRow(900), hotRow(899)]);
    const page = await loadExtrinsicFeedColdTier(env, { limit: 2 });
    assert.equal(page?.extrinsics.length, 2);
    assert.ok(page?.next_cursor, "a full page paginates");
    assert.ok(pages(seen).length > 0);
    assert.ok(
      pages(seen).every((read) =>
        /ORDER BY (?:\w+\.)?block_number DESC, (?:\w+\.)?extrinsic_index DESC/.test(
          read.sql,
        ),
      ),
      "the read is in the feed's order, the block's own time",
    );
  });

  test("a short page inside a window from genesis is the whole answer", async () => {
    const before = currentChainCoreWindowAnswerGeneration();
    const page = await loadAccountExtrinsicsColdTier(
      store([hotRow(900)]).env,
      SIGNER,
      { limit: 5 },
    );
    assert.equal(page?.extrinsics.length, 1);
    assert.equal(page?.next_cursor, null);
    assert.equal(currentChainCoreWindowAnswerGeneration(), before);
  });

  test("a request starting inside a window above genesis is whole too", async () => {
    const before = currentChainCoreWindowAnswerGeneration();
    const page = await loadAccountExtrinsicsColdTier(
      store([hotRow(900)], 800).env,
      SIGNER,
      { limit: 5, blockStart: 850 },
    );
    assert.equal(page?.extrinsics.length, 1);
    assert.equal(currentChainCoreWindowAnswerGeneration(), before);
  });

  test("a short page reaching below a floor above genesis is the window's rows, labelled", async () => {
    // The core may hold rows below its whole range; they are not complete.
    const { env } = store([hotRow(900), hotRow(790)], 800);
    const before = currentChainCoreWindowAnswerGeneration();
    const page = await loadExtrinsicFeedColdTier(env, { limit: 5 });
    assert.deepEqual(
      page!.extrinsics.map((x) => x.block_number),
      [900],
    );
    assert.equal(page!.next_cursor, null);
    assert.equal(currentChainCoreWindowAnswerGeneration(), before + 1);
  });

  test("an offset page reads limit + offset rows and keeps the last limit", async () => {
    const { seen, env } = store([hotRow(900), hotRow(899), hotRow(898)]);
    const page = await loadExtrinsicFeedColdTier(env, { limit: 2, offset: 1 });
    assert.deepEqual(
      page!.extrinsics.map((x) => x.block_number),
      [899, 898],
    );
    assert.equal(page!.offset, 1);
    assert.ok(
      pages(seen).some((read) => read.values.includes(3)),
      JSON.stringify(seen),
    );
  });

  test("no window, or a failed core read, declines as history_unavailable", async () => {
    await assert.rejects(
      loadExtrinsicFeedColdTier(store([hotRow(900)], null).env, { limit: 2 }),
      RetainedHistoryUnavailableError,
    );
    // With no native history owner configured, the decline is null.
    const bare = {
      NATIVE_CHAIN_READ_STORE: {
        store: { query: async () => Promise.reject(new Error("timeout")) },
      },
    } as never;
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      assert.equal(await loadExtrinsicFeedColdTier(bare, { limit: 2 }), null);
      // A failed read is logged, not swallowed.
      assert.ok(
        error.mock.calls.some(
          ([line]) => JSON.parse(String(line)).reason === "timeout",
        ),
      );
    } finally {
      error.mockRestore();
    }
    assert.equal(await loadExtrinsicFeedColdTier({}, { limit: 2 }), null);
  });

  test("the cursor seeks on the complete strict tuple the token encodes", async () => {
    const first = await loadExtrinsicFeedColdTier(
      store([hotRow(900), hotRow(899)]).env,
      { limit: 2 },
    );
    assert.ok(first?.next_cursor, "a full page must paginate");
    const second = store([hotRow(898), hotRow(897)]);
    await loadExtrinsicFeedColdTier(second.env, {
      limit: 2,
      // A cursor page never carries an offset.
      offset: 4,
      cursor: first.next_cursor,
    });
    // The core seeks on the token's (block, index): its rows tell time by the
    // block, so that order is the feed's.
    const read = pages(second.seen)[0]!;
    assert.ok(
      read.values.includes(899) && read.values.includes(0),
      JSON.stringify(read),
    );
  });

  test("every filter, the block window and the time window reach the query", async () => {
    const { seen, env } = store([hotRow(900)]);
    await loadExtrinsicFeedColdTier(env, {
      limit: 1,
      signer: SIGNER,
      module: "SubtensorModule",
      callFunction: "set_weights",
      success: true,
      blockStart: 100,
      blockEnd: 900,
      from: 1_700_000_000_100,
      to: 1_700_000_000_900,
    });
    const reads = JSON.stringify(seen);
    for (const value of [SIGNER, "SubtensorModule", "set_weights"])
      assert.ok(reads.includes(value), value);
    assert.ok(
      seen.some(
        (read) => read.values.includes(100) && read.values.includes(900),
      ),
      reads,
    );
  });

  test("an unusable query, a deep offset or another network declines with no read", async () => {
    const { seen, env } = store([hotRow(900)]);
    for (const query of [
      { limit: 0 },
      { limit: 2, offset: -1 },
      { limit: 2, offset: 251 },
      { limit: 2, signer: "not an address" },
      { limit: 2, module: "bad'" },
      { limit: 2, block: "soon" },
      { limit: 2, success: "yes" },
    ])
      assert.equal(await loadExtrinsicFeedColdTier(env, query), null);
    assert.equal(
      await loadExtrinsicFeedColdTier(env, { limit: 2 }, "testnet"),
      null,
    );
    assert.equal(
      await loadAccountExtrinsicsColdTier(env, "not an address", { limit: 2 }),
      null,
    );
    assert.equal(seen.length, 0);
  });

  test("an unusable argument to the core's own read refuses, and issues no query", async () => {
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
});
