import { nativeDetailReaders } from "./helpers/native-detail-readers.ts";
// The properties that make the two-source block tier trustworthy:
//   1. THE SEAM IS EXACT — every block comes from exactly one source, so a
//      stitched page can neither duplicate nor drop a block at the boundary.
//   2. NO SILENT WIDENING — a filter over a column blocks_head lacks must not
//      be answered with store rows that ignore it.
//   3. ONE FORMATTING PASS — rows from both sources go through the shared
//      formatter together, never formatted twice.
import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test, vi } from "vitest";
import { pgMockEnv } from "./helpers/pg-mock.ts";

// The store is Postgres now (#10179), reached through `new Client(...)` inside
// src/read-store.ts -- which a loader test cannot inject into, because the
// loader takes only `(env, ...)`. Mocking the module is the seam; see
// tests/helpers/pg-mock.ts for why it is a module mock and not an export, and
// why the controller has to be built inside vi.hoisted.
const { pg } = await vi.hoisted(async () => ({
  pg: (await import("./helpers/pg-mock.ts")).createPgMock(),
}));
vi.mock("pg", () => pg.module);

import {
  blocksSeamFloor,
  storeCanServe,
  DEFAULT_BLOCKS_SEAM,
  loadBlockColdTier,
  loadBlockFeedColdTier,
  resolveBlocksSeam,
} from "../src/blocks-cold-tier.ts";
import { NATIVE_FIXTURE_ENV } from "./helpers/native-fixture-token.ts";
import { RetainedHistoryUnavailableError } from "../src/retained-history-store.ts";
import { CHAIN_CORE_DETAIL } from "../src/chain-core-read.ts";
import {
  publishedBlocksSeam,
  resolveReadBlocksSeam,
  RETAINED_SEAM_TTL_MS,
} from "../src/blocks-seam.ts";
import {
  DECODE_WATERMARK_KEY,
  resetDecodeWatermarkCache,
} from "../src/decode-watermark.ts";

const SEAM = DEFAULT_BLOCKS_SEAM; // 8_759_336

// The watermark memo is module state that outlives a test. Without this, the
// first test to publish one silently moves the seam for every test after it.
beforeEach(() => resetDecodeWatermarkCache());

/** The hot-tier store, answering with `rows` and recording what it was asked.
 *
 * `sql` and `params` are LIVE views over the mock's log rather than copies, so
 * the existing assertions -- several of which read them after the loader has
 * run -- keep working unchanged. */
function runner(
  rows: Record<string, unknown>[],
  opts: { throws?: boolean } = {},
) {
  const sql: string[] = [];
  const params: unknown[][] = [];
  pg.control.queries.length = 0;
  pg.control.rows = rows;
  pg.control.failNext = opts.throws ? new Error("store cold") : null;
  // Subscribed rather than read back, because every caller destructures this
  // and holds `sql`/`params` across the loader call.
  pg.control.onQuery = (q) => {
    sql.push(q.text.replace(/\s+/g, " ").trim());
    params.push(q.values);
  };
  return { sql, params, db: pgMockEnv() };
}

function headRow(n: number) {
  return {
    block_number: n,
    block_hash: `0xhead${n}`,
    parent_hash: `0xhead${n - 1}`,
    extrinsic_count: 2,
    observed_at: 1_700_000_000_000 + n,
  };
}

function lakeRow(n: number) {
  return {
    block_number: n,
    block_hash: `0xlake${n}`,
    parent_hash: `0xlake${n - 1}`,
    author: "5EYCAe5jLQhn6ofDSvqF6iY53erXNkwhyE1aCEgvi1NNs91F",
    extrinsic_count: 3,
    event_count: 7,
    spec_version: 240,
    observed_at: 1_700_000_000_000 + n,
  };
}

let native: ReturnType<typeof nativeDetailReaders> | undefined;
afterEach(() => {
  native?.restore();
  native = undefined;
});
/** Capture the real native boundary arguments while the seam logic executes. */
function lakeFetch(rows: Record<string, unknown>[]) {
  native?.restore();
  native = nativeDetailReaders({ blocks: rows });
  return native;
}

const TOKEN = {
  NATIVE_PROJECTIONS: "enabled",
  [NATIVE_FIXTURE_ENV]: "cfut_test",
};

/** A bucket stub serving one watermark body (or nothing). */
function archive(body: unknown, reads?: string[]) {
  return {
    METAGRAPH_ARCHIVE: {
      async get(key: string) {
        if (key === DECODE_WATERMARK_KEY) reads?.push(key);
        if (key !== DECODE_WATERMARK_KEY || body === undefined) return null;
        return {
          async text() {
            return JSON.stringify(body);
          },
        };
      },
    },
  };
}

function retained(through: number | null, now = Date.now()) {
  return {
    RETAINED_BLOCKS_NETWORKS: "mainnet,testnet",
    D1_RETAINED_BLOCKS: {
      prepare: () => ({ bind: () => ({}) }),
      batch: async () => [
        {
          success: true,
          results: [
            {
              network: 0,
              generation: "a".repeat(64),
              table_uuid: "019fc234-642e-7f82-b656-ddb8529315ab",
              snapshot: "123",
              sequence: 1,
              generated_at: now,
              source_rows: through === null ? 0 : through + 1,
              source_files: through === null ? 0 : 1,
              coverage: null,
            },
          ],
        },
        {
          success: true,
          results: [
            {
              files: through === null ? 0 : 1,
              rows: through === null ? 0 : through + 1,
              pending: 0,
            },
          ],
        },
        {
          success: true,
          results: [
            { first_block: through === null ? null : 0, last_block: through },
          ],
        },
      ],
    },
  };
}

describe("retained publication bounds block routing", () => {
  test("concurrent reads share a bounded memo, expire and respect fresh reads and binding selection", async () => {
    const start = Date.now();
    let now = start;
    const selected = {
      ...archive({ decoded_through: SEAM + 451 }),
      ...retained(SEAM, start),
    };
    const read = vi.spyOn(selected.D1_RETAINED_BLOCKS, "batch");
    const deps = { now: () => now };
    assert.deepEqual(
      await Promise.all([
        resolveBlocksSeam(selected, deps),
        resolveBlocksSeam(selected, deps),
      ]),
      [SEAM, SEAM],
    );
    assert.equal(read.mock.calls.length, 1);
    now += RETAINED_SEAM_TTL_MS;
    await resolveBlocksSeam(selected, deps);
    assert.equal(read.mock.calls.length, 2);
    await resolveBlocksSeam(selected, { ...deps, fresh: true });
    assert.equal(read.mock.calls.length, 3);
    assert.equal(
      await resolveBlocksSeam(
        { ...selected, RETAINED_BLOCKS_NETWORKS: "testnet" },
        deps,
      ),
      SEAM + 451,
    );
    assert.equal(read.mock.calls.length, 3);
    assert.equal(
      await resolveBlocksSeam(
        { ...selected, ...retained(SEAM + 451, start) },
        deps,
      ),
      SEAM + 451,
    );
  });

  test("a failed selected census stays unavailable and retries after its bounded memo", async () => {
    const start = Date.now();
    const selected = {
      ...archive({ decoded_through: SEAM + 451 }),
      ...retained(null, start),
    };
    const read = vi.spyOn(selected.D1_RETAINED_BLOCKS, "batch");
    for (let i = 0; i < 2; i++)
      await assert.rejects(
        resolveBlocksSeam(selected, { now: () => start }),
        RetainedHistoryUnavailableError,
      );
    assert.equal(read.mock.calls.length, 1);
    read.mockImplementation(
      retained(SEAM + 451, start).D1_RETAINED_BLOCKS.batch,
    );
    assert.equal(
      await resolveBlocksSeam(selected, {
        now: () => start + RETAINED_SEAM_TTL_MS,
      }),
      SEAM + 451,
    );
    assert.equal(read.mock.calls.length, 2);
  });

  test("a decoded block pending retained publication still uses the hot copy", async () => {
    const height = SEAM + 451;
    const { db, sql } = runner([headRow(height)]);
    const queries = lakeFetch([]);
    const data = await loadBlockColdTier(
      {
        ...TOKEN,
        ...db,
        ...archive({ decoded_through: height }),
        ...retained(SEAM),
      } as never,
      String(height),
    );
    assert.equal(data!.block!.block_number, height);
    assert.equal(sql.length, 1);
    assert.equal(queries.block.mock.calls.length, 0);
  });

  test("feed routing uses the retained boundary until its next committed publication", async () => {
    const { db, params } = runner([headRow(SEAM + 450)]);
    lakeFetch([]);
    await loadBlockFeedColdTier(
      {
        ...TOKEN,
        ...db,
        ...archive({ decoded_through: SEAM + 451 }),
        ...retained(SEAM),
      } as never,
      { limit: 1, offset: 0 },
    );
    assert.equal(params[0]![1], SEAM);
    assert.equal(
      await resolveBlocksSeam({
        ...archive({ decoded_through: SEAM + 451 }),
        ...retained(SEAM + 451),
      }),
      SEAM + 451,
    );
  });

  test("missing, empty, expired or regressed selected history cannot trust the decoder", async () => {
    for (const owner of [
      { RETAINED_BLOCKS_NETWORKS: "mainnet" },
      retained(null),
      retained(SEAM - 1),
      retained(SEAM, Date.now() - 7_200_001),
    ]) {
      await assert.rejects(
        resolveBlocksSeam({
          ...archive({ decoded_through: SEAM + 451 }),
          ...owner,
        }),
        RetainedHistoryUnavailableError,
      );
    }
  });

  test("a read routes the chain core's whole window past an unanswerable retained copy", async () => {
    // The fleet on 2026-11-28: a selected retained owner with no census, and a
    // chain core holding every detail family whole from 9,590,000.
    const core = (floor: number | null) => ({
      NATIVE_CHAIN_READ_STORE: {
        tables: [],
        store: {
          query: async (text: string, values: unknown[]) => {
            assert.equal(text, CHAIN_CORE_DETAIL.coverage);
            assert.deepEqual(values, ["finney", "finney"]);
            return floor === null
              ? []
              : [{ floor: String(floor), head: "9602400", observed: null }];
          },
        },
      },
    });
    const owner = {
      ...archive({ decoded_through: SEAM + 451 }),
      RETAINED_BLOCKS_NETWORKS: "mainnet",
    };
    assert.equal(
      await resolveReadBlocksSeam({ ...owner, ...core(9_590_000) }),
      9_589_999,
    );
    // Retention keeps the strict seam: below the chain core's floor no
    // retained copy holds the rows a prune would drop.
    await assert.rejects(
      resolveBlocksSeam({ ...owner, ...core(9_590_000) }),
      RetainedHistoryUnavailableError,
    );
    // No chain core, one holding nothing whole, or one that cannot be read:
    // the refusal stands.
    for (const env of [
      owner,
      { ...owner, ...core(null) },
      {
        ...owner,
        NATIVE_CHAIN_READ_STORE: {
          tables: [],
          store: { query: async () => Promise.reject(new Error("pool")) },
        },
      },
    ])
      await assert.rejects(
        resolveReadBlocksSeam(env),
        RetainedHistoryUnavailableError,
      );
  });

  test("a read routes every block the chain core holds whole to it, even where the retained copy answers", async () => {
    // Measured 2026-11-30: block 9,450,123 went to the archive (6.4 s, 59
    // reads) while the chain core held it whole from ~9,380,000.
    const core = (floor: number | null | Error) => ({
      NATIVE_CHAIN_READ_STORE: {
        tables: [],
        store: {
          query: async (text: string) => {
            assert.equal(text, CHAIN_CORE_DETAIL.coverage);
            if (floor instanceof Error) throw floor;
            return floor === null
              ? []
              : [{ floor: String(floor), head: "9602400", observed: null }];
          },
        },
      },
    });
    const answering = {
      ...archive({ decoded_through: SEAM + 4_000 }),
      ...retained(SEAM + 4_000),
    };
    // Below the archive's seam, the core's floor wins; above it, the seam
    // stands: the archive still answers what the core does not hold.
    assert.equal(
      await resolveReadBlocksSeam({ ...answering, ...core(SEAM + 1_000) }),
      SEAM + 999,
    );
    assert.equal(
      await resolveReadBlocksSeam({ ...answering, ...core(SEAM + 9_000) }),
      SEAM + 4_000,
    );
    // A core holding every block from genesis leaves the archive nothing.
    assert.equal(await resolveReadBlocksSeam({ ...answering, ...core(0) }), -1);
    // A core whose head is unknown, or below the archive's seam, holds none
    // of the blocks between: the archive's seam stands.
    for (const head of [null, String(SEAM + 3_999)])
      assert.equal(
        await resolveReadBlocksSeam({
          ...answering,
          NATIVE_CHAIN_READ_STORE: {
            tables: [],
            store: {
              query: async () => [{ floor: String(SEAM + 1_000), head }],
            },
          },
        }),
        SEAM + 4_000,
      );
    // No whole window, or an unreadable one: the archive's seam stands.
    for (const floor of [null, new Error("pool")])
      assert.equal(
        await resolveReadBlocksSeam({ ...answering, ...core(floor) }),
        SEAM + 4_000,
      );
  });

  test("a read bounded inside the configured floor asks only the chain core's floor", async () => {
    const reads: string[] = [];
    const floor = (value: number | null) => ({
      ...archive({ decoded_through: SEAM + 4_000 }, reads),
      NATIVE_CHAIN_READ_STORE: {
        tables: [],
        store: {
          query: async () =>
            value === null
              ? []
              : [{ floor: String(value), head: "9602400", observed: null }],
        },
      },
    });
    assert.equal(
      await resolveReadBlocksSeam(floor(SEAM - 100), {}, "mainnet", SEAM - 5),
      SEAM - 101,
    );
    assert.equal(
      await resolveReadBlocksSeam(floor(null), {}, "mainnet", SEAM),
      SEAM,
    );
    assert.equal(reads.length, 0, "no watermark read inside the floor");
    // Above the configured floor the full seam is resolved.
    assert.equal(
      await resolveReadBlocksSeam(floor(null), {}, "mainnet", SEAM + 1),
      SEAM + 4_000,
    );
    assert.equal(reads.length, 1);
  });

  test("an answering retained copy, and any other failure, pass through untouched", async () => {
    const env = {
      ...archive({ decoded_through: SEAM + 1 }),
      ...retained(SEAM + 451),
    };
    assert.equal(
      await resolveReadBlocksSeam(env),
      await resolveBlocksSeam(env),
    );
    assert.equal(await resolveReadBlocksSeam(env, {}, "testnet"), 0);
    await assert.rejects(
      resolveReadBlocksSeam(env, {
        now: () => {
          throw new Error("clock");
        },
      }),
      /clock/,
    );
  });

  test("the same rule preserves the verified floor and the non-mainnet source boundary", async () => {
    assert.equal(publishedBlocksSeam(SEAM, undefined, SEAM + 451), SEAM);
    assert.equal(publishedBlocksSeam(SEAM, SEAM + 1, SEAM + 451), SEAM + 1);
    assert.throws(
      () => publishedBlocksSeam(SEAM, SEAM + 451, NaN),
      RetainedHistoryUnavailableError,
    );
    assert.equal(await resolveBlocksSeam(retained(SEAM), {}, "testnet"), 0);
    const now = Date.now();
    assert.equal(
      await resolveBlocksSeam(retained(SEAM, now), { now: () => now }),
      SEAM,
    );
  });
});

describe("blocksSeamFloor", () => {
  test("defaults to the verified lakehouse maximum", () => {
    assert.equal(blocksSeamFloor(undefined), DEFAULT_BLOCKS_SEAM);
    assert.equal(blocksSeamFloor({}), DEFAULT_BLOCKS_SEAM);
  });

  test("is overridable so a deployment can raise its own floor", () => {
    assert.equal(blocksSeamFloor({ ICEBERG_BLOCKS_MAX: "9000000" }), 9_000_000);
  });

  test("a malformed override falls back rather than serving from block 0", () => {
    // Number("abc") is NaN but Number("") is 0 -- an unguarded parse would put
    // the seam at 0 and route the ENTIRE chain to D1, which holds days of it.
    for (const bad of ["abc", "", "-5", "1.5"]) {
      assert.equal(
        blocksSeamFloor({ ICEBERG_BLOCKS_MAX: bad }),
        DEFAULT_BLOCKS_SEAM,
      );
    }
  });
});

describe("resolveBlocksSeam — the constant is a FLOOR, never a ceiling", () => {
  test("a published watermark ahead of the floor moves the seam", async () => {
    // The whole point: the decode lane extends the lakehouse hourly and the
    // Worker follows without a deploy.
    assert.equal(
      await resolveBlocksSeam(archive({ decoded_through: SEAM + 4_000 })),
      SEAM + 4_000,
    );
  });

  test("no watermark at all leaves the floor exactly where it was", async () => {
    assert.equal(await resolveBlocksSeam({}), DEFAULT_BLOCKS_SEAM);
    assert.equal(await resolveBlocksSeam(archive(undefined)), SEAM);
  });

  test("a watermark BEHIND the floor cannot lower the seam", async () => {
    // A regressed watermark (a rolled-back ledger, a half-written object) must
    // not un-serve verified history the lakehouse still holds.
    assert.equal(
      await resolveBlocksSeam(archive({ decoded_through: 1 })),
      SEAM,
    );
  });

  test("a malformed watermark falls back instead of guessing", async () => {
    for (const body of [{}, { decoded_through: "later" }, "nonsense", null]) {
      resetDecodeWatermarkCache();
      assert.equal(await resolveBlocksSeam(archive(body)), SEAM);
    }
  });

  test("the env floor still wins when it is the higher of the two", async () => {
    assert.equal(
      await resolveBlocksSeam({
        ...archive({ decoded_through: SEAM + 10 }),
        ICEBERG_BLOCKS_MAX: String(SEAM + 5_000),
      }),
      SEAM + 5_000,
    );
  });
});

describe("the resolved seam actually routes the request", () => {
  test("a block above the constant but below the watermark reads from the lake", async () => {
    // The production bug, as a test: block SEAM+3264 was served from D1 with
    // null author/spec_version/event_count while the lakehouse held it.
    const above = SEAM + 3_264;
    const { db, sql } = runner([headRow(above)]);
    const queries = lakeFetch([lakeRow(above)]);
    const data = await loadBlockColdTier(
      {
        ...TOKEN,
        ...archive({ decoded_through: above }),
        ...db,
      } as never,
      String(above),
    );
    assert.deepEqual(sql, [], "D1 must not be asked for a decoded block");
    // The range #11462 widened the point lookup to -- the block and both
    // neighbours in one query. Matched on the lower bound so this keeps
    // asserting WHICH height was asked for, which is what this test is about.
    assert.equal(queries.block.mock.calls[0]![2], above);
    assert.equal(data!.block!.author, lakeRow(above).author);
  });

  test("the D1 leg's floor moves with the watermark, not with the constant", async () => {
    const { db, params } = runner([headRow(SEAM + 5_000)]);
    lakeFetch([]);
    await loadBlockFeedColdTier(
      {
        ...TOKEN,
        ...archive({ decoded_through: SEAM + 4_000 }),
        ...db,
      } as never,
      { limit: 1, offset: 0 },
    );
    assert.equal(
      params[0]![1],
      SEAM + 4_000,
      "the head leg is bounded by the resolved seam, not DEFAULT_BLOCKS_SEAM",
    );
  });
});

describe("storeCanServe", () => {
  test("accepts filters blocks_head can express", () => {
    assert.equal(storeCanServe({ limit: 5, offset: 0 }), true);
    assert.equal(
      storeCanServe({ limit: 5, offset: 0, minExtrinsics: 2, blockStart: 10 }),
      true,
    );
  });

  test("rejects filters over columns blocks_head does not have", () => {
    assert.equal(storeCanServe({ limit: 5, offset: 0, author: "x" }), false);
    assert.equal(storeCanServe({ limit: 5, offset: 0, specVersion: 1 }), false);
    assert.equal(storeCanServe({ limit: 5, offset: 0, minEvents: 1 }), false);
  });
});

describe("loadBlockFeedColdTier", () => {
  test("historical ceilings bypass hot storage and preserve filtered cursor pages", async () => {
    for (const ceiling of [SEAM, SEAM - 1, SEAM + 4_000]) {
      resetDecodeWatermarkCache();
      const { db, sql } = runner([], { throws: true });
      const watermarks: string[] = [];
      const rows = [lakeRow(ceiling), lakeRow(ceiling - 1)];
      const queries = lakeFetch(rows);
      const cursor = `${rows[0]!.observed_at + 1}.${ceiling + 1}`;
      const data = await loadBlockFeedColdTier(
        {
          ...TOKEN,
          ...db,
          ...archive({ decoded_through: SEAM + 4_000 }, watermarks),
        } as never,
        { limit: 2, offset: 25, blockEnd: ceiling, cursor, minExtrinsics: 2 },
      );
      assert.deepEqual(sql, [], "a hot-store outage cannot delay this page");
      assert.equal(watermarks.length, ceiling > SEAM ? 1 : 0);
      assert.deepEqual(
        data!.blocks.map((b) => b.block_number),
        [ceiling, ceiling - 1],
      );
      assert.equal(data!.next_cursor, `${rows[1]!.observed_at}.${ceiling - 1}`);
      const clauses = queries.blockFeed.mock.calls[0]![1].join(" AND ");
      assert.match(clauses, new RegExp(`block_number <= ${ceiling}`));
      assert.match(clauses, /extrinsic_count >= 2/);
      assert.match(clauses, /\(observed_at, block_number\) </);
    }
  });

  test("serves entirely from D1 when the page fits above the seam", async () => {
    const { db, sql, params } = runner([headRow(SEAM + 3), headRow(SEAM + 2)]);
    const queries = lakeFetch([]);
    const data = await loadBlockFeedColdTier({ ...TOKEN, ...db } as never, {
      limit: 2,
      offset: 0,
    });
    assert.equal(data!.blocks.length, 2);
    assert.equal(data!.blocks[0]!.block_number, SEAM + 3);
    // `$n`, not `?`: the loader writes SQLite's `?` and toPositionalPlaceholders
    // rewrites it on the way to Postgres. #9821 is what happens when it does
    // not -- six routes served zero rows because `?` matched nothing.
    assert.match(sql[0]!, /block_number > \$\d/);
    assert.equal(params[0]![1], SEAM, "the seam is the D1 floor");
    assert.equal(queries.length, 0, "no lakehouse query needed");
  });

  test("stitches D1 then the lakehouse, strictly below the last store row", async () => {
    const { db } = runner([headRow(SEAM + 1)]);
    const queries = lakeFetch([lakeRow(SEAM), lakeRow(SEAM - 1)]);
    const data = await loadBlockFeedColdTier({ ...TOKEN, ...db } as never, {
      limit: 3,
      offset: 0,
    });
    assert.deepEqual(
      data!.blocks.map((b) => b.block_number),
      [SEAM + 1, SEAM, SEAM - 1],
      "contiguous across the seam, in order, no duplicate",
    );
    assert.match(
      queries.blockFeed.mock.calls[0]![1].join(" AND "),
      new RegExp(`block_number < ${SEAM + 1}`),
      "continues via the last store row's own cursor token",
    );
  });

  test("with no store rows the lakehouse leg starts at the seam itself", async () => {
    const { db } = runner([]);
    const queries = lakeFetch([lakeRow(SEAM)]);
    await loadBlockFeedColdTier({ ...TOKEN, ...db } as never, {
      limit: 1,
      offset: 0,
    });
    // No store rows -> an exclusive block ceiling at the seam, not a tuple seek.
    assert.match(
      queries.blockFeed.mock.calls[0]![1].join(" AND "),
      new RegExp(`block_number < ${SEAM + 1}`),
    );
  });

  test("a filter D1 cannot express skips the D1 leg entirely", async () => {
    const { db, sql } = runner([headRow(SEAM + 1)]);
    const queries = lakeFetch([lakeRow(10)]);
    const data = await loadBlockFeedColdTier(
      { ...TOKEN, ...db } as never,
      {
        limit: 5,
        offset: 0,
        author: "5EYCAe5jLQhn6ofDSvqF6iY53erXNkwhyE1aCEgvi1NNs91F",
      } as never,
    );
    assert.equal(sql.length, 0, "D1 was never queried");
    assert.equal(data!.blocks.length, 1);
    assert.match(
      queries.blockFeed.mock.calls[0]![1].join(" AND "),
      /author = '5EYC/,
      "the filter reached the lakehouse",
    );
  });

  test("offset is applied once, after both legs are concatenated", async () => {
    const { db } = runner([headRow(SEAM + 2), headRow(SEAM + 1)]);
    const queries = lakeFetch([lakeRow(SEAM), lakeRow(SEAM - 1)]);
    const data = await loadBlockFeedColdTier({ ...TOKEN, ...db } as never, {
      limit: 2,
      offset: 2,
    });
    assert.deepEqual(
      data!.blocks.map((b) => b.block_number),
      [SEAM, SEAM - 1],
      "skipped the two store rows, not two rows of each source",
    );
    assert.equal(queries.length, 1);
  });

  test("store rows are formatted ONCE, by the shared formatter", async () => {
    const { db } = runner([headRow(SEAM + 1)]);
    lakeFetch([]);
    const data = await loadBlockFeedColdTier({ ...TOKEN, ...db } as never, {
      limit: 1,
      offset: 0,
    });
    const b = data!.blocks[0]!;
    assert.equal(b.block_number, SEAM + 1);
    assert.equal(b.block_hash, `0xhead${SEAM + 1}`);
    // Columns blocks_head does not carry are null, not absent or invented.
    assert.equal(
      (b as unknown as Record<string, unknown>).author ?? null,
      null,
    );
  });

  test("a a cold store degrades to the lakehouse rather than failing", async () => {
    const { db } = runner([], { throws: true });
    lakeFetch([lakeRow(SEAM)]);
    const data = await loadBlockFeedColdTier({ ...TOKEN, ...db } as never, {
      limit: 1,
      offset: 0,
    });
    assert.equal(data!.blocks.length, 1);
  });

  test("configured sources failing report unavailable instead of an empty chain", async () => {
    globalThis.fetch = (async () => {
      throw new Error("down");
    }) as unknown as typeof fetch;
    await assert.rejects(
      loadBlockFeedColdTier({ ...TOKEN } as never, { limit: 5, offset: 0 }),
      RetainedHistoryUnavailableError,
    );
  });

  test("an invalid limit declines instead of guessing a page size", async () => {
    lakeFetch([]);
    for (const bad of [
      { limit: 0, offset: 0 },
      { limit: "x", offset: 0 },
    ]) {
      assert.equal(
        await loadBlockFeedColdTier({ ...TOKEN } as never, bad as never),
        null,
      );
    }
  });

  test("a full page carries a next cursor, a short page does not", async () => {
    const { db } = runner([headRow(SEAM + 2), headRow(SEAM + 1)]);
    lakeFetch([]);
    const full = await loadBlockFeedColdTier({ ...TOKEN, ...db } as never, {
      limit: 2,
      offset: 0,
    });
    // Fresh pages issue an explicit height token; old tokens keep their meaning.
    assert.equal(
      full!.next_cursor,
      `bh1.${SEAM + 1}.${1_700_000_000_000 + SEAM + 1}.n.n`,
    );

    const { db: db2 } = runner([headRow(SEAM + 1)]);
    lakeFetch([]);
    const short = await loadBlockFeedColdTier(
      { ...TOKEN, METAGRAPH_HEALTH_DB: db2 } as never,
      {
        limit: 5,
        offset: 0,
      },
    );
    assert.equal(short!.next_cursor ?? null, null);
  });

  test("an unbound D1 still serves the lakehouse range", async () => {
    lakeFetch([lakeRow(SEAM)]);
    const data = await loadBlockFeedColdTier({ ...TOKEN } as never, {
      limit: 1,
      offset: 0,
    });
    assert.equal(data!.blocks.length, 1);
  });

  test("range and count filters reach the store as bound parameters", async () => {
    const { db, sql, params } = runner([headRow(SEAM + 5)]);
    lakeFetch([]);
    await loadBlockFeedColdTier(
      { ...TOKEN, ...db } as never,
      {
        limit: 1,
        offset: 0,
        cursor: `${1_700_000_000_000 + SEAM + 9}.${SEAM + 9}`,
        blockStart: SEAM + 1,
        blockEnd: SEAM + 8,
        from: 1_700_000_000_000,
        minExtrinsics: 2,
      } as never,
    );
    // Qualified to `b`: these columns exist on BOTH sides of the
    // chain_detail_blocks join, so an unqualified predicate is an ambiguous
    // -column error in SQLite rather than a silently wrong answer.
    assert.match(
      sql[0]!,
      /\(b\.observed_at, b\.block_number\) < \(\$\d, \$\d\)/,
    );
    assert.match(sql[0]!, /b\.block_number >= \$\d/);
    assert.match(sql[0]!, /b\.block_number <= \$\d/);
    assert.match(sql[0]!, /b\.observed_at >= \$\d/);
    assert.match(sql[0]!, /b\.extrinsic_count >= \$\d/);
    // Bound, never interpolated — order matters as much as presence.
    const [pendingCutoff, ...queryParams] = params[0]!;
    assert.equal(typeof pendingCutoff, "number");
    assert.deepEqual(queryParams, [
      SEAM,
      1_700_000_000_000 + SEAM + 9,
      SEAM + 9,
      SEAM + 1,
      SEAM + 8,
      1_700_000_000_000,
      2,
      1,
    ]);
  });

  test("an unparseable range filter declines rather than dropping it", async () => {
    for (const bad of [
      { blockStart: "abc" },
      { blockEnd: -2 },
      { minExtrinsics: "x" },
    ]) {
      const { db } = runner([headRow(SEAM + 1)]);
      lakeFetch([lakeRow(1)]);
      const data = await loadBlockFeedColdTier(
        { ...TOKEN, ...db } as never,
        { limit: 2, offset: 0, ...bad } as never,
      );
      assert.equal(data, null, JSON.stringify(bad));
    }
  });

  test("a non-array store result is treated as empty, not as rows", async () => {
    const db = {
      prepare: () => ({
        bind: () => ({ all: async () => ({ results: "not-an-array" }) }),
      }),
    };
    lakeFetch([lakeRow(SEAM)]);
    const data = await loadBlockFeedColdTier({ ...TOKEN, ...db } as never, {
      limit: 1,
      offset: 0,
    });
    assert.equal(data!.blocks.length, 1);
    assert.equal(
      data!.blocks[0]!.block_number,
      SEAM,
      "came from the lakehouse",
    );
  });

  test("an omitted offset defaults to zero; a malformed one declines", async () => {
    const { db } = runner([headRow(SEAM + 1)]);
    lakeFetch([]);
    const ok = await loadBlockFeedColdTier(
      { ...TOKEN, ...db } as never,
      { limit: 2 } as never,
    );
    assert.ok(ok, "offset is optional");
    assert.equal(ok!.offset, 0);

    assert.equal(
      await loadBlockFeedColdTier(
        { ...TOKEN } as never,
        {
          limit: 2,
          offset: "abc",
        } as never,
      ),
      null,
    );
  });

  test("with no store rows the caller's cursor token reaches the lakehouse leg", async () => {
    const { db } = runner([]);
    const queries = lakeFetch([lakeRow(500)]);
    await loadBlockFeedColdTier(
      { ...TOKEN, ...db } as never,
      {
        limit: 1,
        offset: 0,
        cursor: "1700000000501.501",
      } as never,
    );
    assert.match(
      queries.blockFeed.mock.calls[0]![1].join(" AND "),
      /\(observed_at, block_number\) < \(1700000000501, 501\)/,
      "the caller's own token seeks the lake leg",
    );
  });

  test("an incomplete hot page cannot turn a history outage into the end of pagination", async () => {
    const { db } = runner([headRow(SEAM + 1)]);
    globalThis.fetch = (async () => {
      throw new Error("lakehouse down");
    }) as unknown as typeof fetch;
    await assert.rejects(
      loadBlockFeedColdTier({ ...TOKEN, ...db } as never, {
        limit: 5,
        offset: 0,
      }),
      RetainedHistoryUnavailableError,
    );
  });

  test("a full page whose last row has no usable height carries no cursor", async () => {
    const { db } = runner([
      { ...headRow(SEAM + 1), block_number: "not-a-height" },
    ]);
    lakeFetch([]);
    const data = await loadBlockFeedColdTier({ ...TOKEN, ...db } as never, {
      limit: 1,
      offset: 0,
    });
    assert.equal(
      data!.next_cursor ?? null,
      null,
      "an unusable cursor is omitted, never emitted as garbage",
    );
  });

  test("an inverted range answers zero WITHOUT querying either source", async () => {
    const { db, sql } = runner([headRow(SEAM + 1)]);
    const queries = lakeFetch([lakeRow(5)]);
    const data = await loadBlockFeedColdTier(
      { ...TOKEN, ...db } as never,
      { limit: 5, offset: 0, blockStart: 20, blockEnd: 10 } as never,
    );
    assert.equal(data!.block_count, 0);
    assert.deepEqual(data!.blocks, []);
    assert.equal(sql.length, 0, "no D1 query");
    assert.equal(queries.length, 0, "no lakehouse query");
  });

  test("a malformed cursor token means page 1 -- data-api's exact behavior", async () => {
    // decodeCursor(junk) -> null -> no cursor, identical to the Postgres
    // tier. Parity means the SAME page for the SAME request on either tier,
    // malformed tokens included, so this must not decline.
    const { db, params } = runner([headRow(SEAM + 1)]);
    lakeFetch([]);
    const data = await loadBlockFeedColdTier(
      { ...TOKEN, ...db } as never,
      {
        limit: 2,
        offset: 0,
        cursor: "junk",
      } as never,
    );
    assert.ok(data, "page 1, not a decline");
    assert.deepEqual(
      params[0]!.slice(1),
      [SEAM, 2],
      "no seek bound for a bad token",
    );
  });
});

describe("loadBlockColdTier", () => {
  test("a height above the seam resolves from D1", async () => {
    const { db, params } = runner([headRow(SEAM + 5)]);
    const queries = lakeFetch([]);
    const data = await loadBlockColdTier(
      { ...TOKEN, ...db } as never,
      String(SEAM + 5),
    );
    assert.equal(data!.block!.block_number, SEAM + 5);
    assert.equal(params[0]![1], SEAM + 5);
    assert.equal(queries.length, 0, "never touched the lakehouse");
  });

  test("a height at or below the seam goes straight to the lakehouse", async () => {
    const { db, sql } = runner([]);
    const queries = lakeFetch([lakeRow(SEAM)]);
    const data = await loadBlockColdTier(
      { ...TOKEN, ...db } as never,
      String(SEAM),
    );
    assert.equal(data!.block!.block_number, SEAM);
    assert.equal(sql.length, 0, "D1 cannot own this height, so is not asked");
    assert.equal(queries.block.mock.calls[0]![2], SEAM);
  });

  test("a verified-floor height does not read the moving watermark first", async () => {
    const { db, sql } = runner([]);
    const watermarks: string[] = [];
    const queries = lakeFetch([lakeRow(SEAM)]);
    const data = await loadBlockColdTier(
      {
        ...TOKEN,
        ...db,
        // Even a newer watermark cannot change ownership of this verified
        // range, so this would be a redundant R2 request on every cold link.
        ...archive({ decoded_through: SEAM + 4_000 }, watermarks),
      } as never,
      String(SEAM),
    );
    assert.equal(data!.block!.block_number, SEAM);
    assert.equal(watermarks.length, 0, "the stable floor needs no seam read");
    assert.equal(sql.length, 0, "the store still does not own this height");
    assert.equal(
      queries.length,
      5,
      "header, two navigation points, and both economics companions",
    );
  });

  test("a height above the seam that D1 lacks is a real absence, not a scan", async () => {
    const { db } = runner([]);
    const queries = lakeFetch([]);
    const data = await loadBlockColdTier(
      { ...TOKEN, ...db } as never,
      String(SEAM + 99),
    );
    assert.ok(data, "an absence is an answer");
    assert.equal(data!.block ?? null, null);
    assert.equal(
      queries.length,
      0,
      "the lakehouse cannot contain a block above the seam",
    );
  });

  test("a hash is asked of D1 first, then the lakehouse", async () => {
    const { db, sql } = runner([]);
    const queries = lakeFetch([{ ...lakeRow(42), block_hash: "0xabcd" }]);
    const data = await loadBlockColdTier(
      { ...TOKEN, ...db } as never,
      "0xABCD",
    );
    assert.match(sql[0]!, /lower\(b\.block_hash\) = \$\d/);
    assert.equal(queries.hash.mock.calls[0]![2], "0xabcd");
    assert.equal(data!.block!.block_number, 42);
  });

  // The hot tier's coverage register (chain_detail_blocks) carries the two
  // columns blocks_head lacks. Before the join, a block above the seam always
  // published `event_count: null`, which the explorer rendered as "Events 0" --
  // on block 8,771,446 the same page's pallet breakdown said 320.
  test("a block the hot tier covers reports its event_count and spec_version", async () => {
    const { db } = runner([
      { ...headRow(SEAM + 4), spec_version: 442, event_count: 320 },
    ]);
    const queries = lakeFetch([]);
    const data = await loadBlockColdTier(
      { ...TOKEN, ...db } as never,
      String(SEAM + 4),
    );
    assert.equal(data!.block!.event_count, 320);
    assert.equal(data!.block!.spec_version, 442);
    // Answered entirely above the seam -- the lakehouse is never asked.
    assert.equal(queries.length, 0);
  });

  // LEFT join: the hot tier keeps a shorter window than blocks_head, so a block
  // it has pruned past still resolves -- with an honest null, never a zero. A
  // count we do not have is not a count of zero.
  test("a block the hot tier has pruned past keeps a null count, not a zero", async () => {
    const { db } = runner([
      { ...headRow(SEAM + 4), spec_version: null, event_count: null },
    ]);
    lakeFetch([]);
    const data = await loadBlockColdTier(
      { ...TOKEN, ...db } as never,
      String(SEAM + 4),
    );
    assert.equal(data!.block!.block_number, SEAM + 4);
    assert.equal(data!.block!.event_count, null);
    assert.equal(data!.block!.spec_version, null);
  });

  test("a hash D1 knows is served without touching the lakehouse", async () => {
    const { db } = runner([headRow(SEAM + 7)]);
    const queries = lakeFetch([]);
    const data = await loadBlockColdTier(
      { ...TOKEN, ...db } as never,
      "0xabc123",
    );
    assert.equal(data!.block!.block_number, SEAM + 7);
    assert.equal(queries.length, 0);
  });

  test("an off-mainnet hash bypasses the mainnet seam and hot store", async () => {
    const { db, sql } = runner([]);
    const watermarks: string[] = [];
    const queries = lakeFetch([{ ...lakeRow(42), block_hash: "0xabcd" }]);
    const data = await loadBlockColdTier(
      {
        ...TOKEN,
        ...db,
        ...archive({ decoded_through: SEAM + 4_000 }, watermarks),
      } as never,
      "0xABCD",
      "testnet",
    );
    assert.equal(data!.block!.block_number, 42);
    assert.equal(sql.length, 0, "the mainnet-only store is never queried");
    assert.equal(watermarks.length, 0, "hash fallback needs no seam lookup");
    assert.ok(queries.length > 0, "the lakehouse remains testnet's source");
  });

  test("refuses a ref that is neither a height nor a hash", async () => {
    const { db, sql } = runner([]);
    const queries = lakeFetch([]);
    assert.equal(
      await loadBlockColdTier({ ...TOKEN, ...db } as never, "'; DROP TABLE --"),
      null,
    );
    assert.equal(sql.length, 0);
    assert.equal(queries.length, 0);
  });

  test("a throwing D1 falls through to the lakehouse", async () => {
    const { db } = runner([], { throws: true });
    lakeFetch([lakeRow(SEAM)]);
    const data = await loadBlockColdTier(
      { ...TOKEN, ...db } as never,
      String(SEAM),
    );
    assert.equal(data!.block!.block_number, SEAM);
  });

  test("a failed hot-only read declines instead of claiming the block is absent", async () => {
    const { db } = runner([], { throws: true });
    const queries = lakeFetch([]);
    const data = await loadBlockColdTier(
      { ...TOKEN, ...db } as never,
      String(SEAM + 1),
    );
    assert.equal(data?.block, null);
    assert.equal(data?.degraded?.reason, "unavailable");
    assert.equal(queries.length, 0);
  });

  test("a failed hash read can still use retained history", async () => {
    const { db } = runner([], { throws: true });
    const queries = lakeFetch([{ ...lakeRow(SEAM), block_hash: "0xabcd" }]);
    const data = await loadBlockColdTier(
      { ...TOKEN, ...db } as never,
      "0xabcd",
    );
    assert.equal(data?.block?.block_number, SEAM);
    assert.ok(queries.length > 0);
  });
});
