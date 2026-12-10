import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { beforeAll, test } from "vitest";
import { createPgChainCore } from "../src/chain-core-pg.ts";
import {
  loadBlockColdTier,
  loadBlockFeedColdTier,
} from "../src/blocks-cold-tier.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";
import { encodeBlockFeedCursor } from "../src/block-feed-cursor.ts";
import { encodeAccountId32 } from "../src/ss58.ts";
import { nativeDetailReaders } from "./helpers/native-detail-readers.ts";
import { migrationBatches } from "./helpers/migration-sql.ts";

// The block routes' store leg over the chain core (ADR 0029 phase 1b): the
// same feed and detail shapes, from the typed tables through their views.
const sql = (name: string) =>
  readFileSync(
    new URL(`../migrations/postgres/${name}`, import.meta.url),
    "utf8",
  );
const BASE = 9_600_000;
const MS = 1_795_783_140_000;
const ALICE = encodeAccountId32(new Uint8Array(32).fill(1))!;
const AUTHOR = encodeAccountId32(new Uint8Array(32).fill(9))!;
const hash = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
let db: PGlite;
let env: Record<string, unknown>;

beforeAll(async () => {
  db = new PGlite();
  for (const file of [
    "0057_chain_core.sql",
    "0058_chain_core_reads.sql",
    "0059_chain_core_block_time.sql",
    "0067_chain_core_block_headers.sql",
    "0127_chain_core_block_author_feeds.sql",
  ])
    for (const batch of migrationBatches(sql(file))) await db.exec(batch);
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
  for (let i = 0; i < 5; i += 1) {
    const n = BASE + i;
    await core.write("finney", {
      blockRows: [
        {
          block_number: n,
          block_hash: hash(n),
          spec_version: i < 3 ? 489 : 490,
          observed_at: MS + i * 12_000,
          account_event_count: 1,
          native_transfer_tao: "0",
          stake_flow_tao: "2.5",
          issuance_tao: "1",
          subnet_ids: "[7]",
          economics_complete: true,
          synced_at: MS + i * 12_000 + 1,
          // The header's fields from the third block on (migration 0067);
          // the first two were stored before the producer sent them.
          ...(i >= 2 ? { parent_hash: hash(n - 1), author: AUTHOR } : {}),
        },
      ],
      extrinsicRows: [
        {
          block_number: n,
          extrinsic_index: 0,
          extrinsic_hash: hash(n + 1),
          signer: ALICE,
          call_module: "SubtensorModule",
          call_function: "add_stake",
          success: true,
          fee_tao: "0.001",
          tip_tao: "0",
          call_args: "[]",
          observed_at: MS,
        },
      ],
      chainEventRows: Array.from({ length: i + 1 }, (_, e) => ({
        block_number: n,
        event_index: e,
        pallet: "System",
        method: "Remarked",
        args: "[]",
        phase: "Finalization",
        extrinsic_index: null,
        observed_at: MS,
      })),
      accountEventRows: [],
    });
  }
  env = {
    NATIVE_CHAIN_READ_STORE: {
      tables: [
        "account_event_rows",
        "block_rows",
        "chain_event_rows",
        "extrinsic_rows",
      ],
      store: {
        query: async (text: string, values: unknown[] = []) =>
          (await db.query(toPositionalPlaceholders(text), values)).rows,
      },
    },
  };
});

const numbers = (feed: { blocks: unknown[] } | null) =>
  (feed?.blocks ?? []).map(
    (block) => (block as { block_number: number }).block_number,
  );

test("the feed pages the chain core newest first, with a cursor to continue", async () => {
  const first = await loadBlockFeedColdTier(env, { limit: 2, offset: 0 });
  assert.deepEqual(numbers(first), [BASE + 4, BASE + 3]);
  const block = first!.blocks[0] as unknown as Record<string, unknown>;
  assert.equal(block.stake_flow_tao, 2.5);
  assert.equal(block.economic_activity_tao, 2.5);
  const next = await loadBlockFeedColdTier(env, {
    limit: 2,
    offset: 0,
    cursor:
      (first as { next_cursor?: string; nextCursor?: string }).next_cursor ??
      (first as { nextCursor?: string }).nextCursor ??
      null,
  });
  assert.deepEqual(numbers(next), [BASE + 2, BASE + 1]);
});

test("the feed answers native filters and leaves an unbounded author filter to retained history", async () => {
  assert.deepEqual(
    numbers(
      await loadBlockFeedColdTier(env, {
        limit: 10,
        offset: 0,
        specVersion: 490,
      }),
    ),
    [BASE + 4, BASE + 3],
  );
  assert.deepEqual(
    numbers(
      await loadBlockFeedColdTier(env, { limit: 10, offset: 0, minEvents: 4 }),
    ),
    [BASE + 4, BASE + 3],
  );
  assert.deepEqual(
    numbers(
      await loadBlockFeedColdTier(env, {
        limit: 10,
        offset: 0,
        blockStart: BASE + 1,
        blockEnd: BASE + 2,
      }),
    ),
    [BASE + 2, BASE + 1],
  );
  assert.equal(
    await loadBlockFeedColdTier(env, { limit: 10, offset: 0, author: ALICE }),
    null,
  );
});

test("a bounded author feed pages through complete headers and preserves its other filters", async () => {
  const query = {
    limit: 1,
    offset: 0,
    author: AUTHOR,
    blockStart: BASE + 2,
    blockEnd: BASE + 4,
    specVersion: 490,
  };
  const first = await loadBlockFeedColdTier(env, query);
  assert.deepEqual(numbers(first), [BASE + 4]);
  assert.ok(first?.next_cursor);
  const next = await loadBlockFeedColdTier(env, {
    ...query,
    cursor: first.next_cursor,
    offset: 2,
  });
  assert.deepEqual(numbers(next), [BASE + 3]);
  assert.deepEqual(
    numbers(await loadBlockFeedColdTier(env, { ...query, offset: 1 })),
    [BASE + 3],
  );
  const observed = encodeBlockFeedCursor(
    { observed_at: MS + 4 * 12_000, block_number: BASE + 4 },
    { mode: "observed", height: 0, observed: 0, source: null, ordinal: null },
  );
  assert.deepEqual(
    numbers(await loadBlockFeedColdTier(env, { ...query, cursor: observed })),
    [BASE + 3],
  );
});

test("a bounded author feed distinguishes a known empty page from incomplete coverage", async () => {
  const query = {
    limit: 1,
    offset: 0,
    author: AUTHOR,
    blockStart: BASE + 3,
    blockEnd: BASE + 3,
  };
  const match = await loadBlockFeedColdTier(env, query);
  assert.deepEqual(numbers(match), [BASE + 3]);
  const empty = await loadBlockFeedColdTier(env, { ...query, author: ALICE });
  assert.ok(empty);
  assert.deepEqual(numbers(empty), []);
  assert.equal(empty.next_cursor, null);
  for (const incomplete of [
    { ...query, blockStart: BASE + 1 }, // a held header with no recorded author
    { ...query, blockEnd: BASE + 5 }, // a missing header
    { ...query, blockEnd: BASE + 3 + 1_024 }, // exceeds the scan budget
    { ...query, blockStart: BASE + 1, blockEnd: null }, // a pending author inside a one-sided range
  ]) {
    assert.equal(await loadBlockFeedColdTier(env, incomplete), null);
  }
  assert.equal(await loadBlockFeedColdTier({}, query), null);
  const noReceipt: Record<string, unknown> = {
    NATIVE_CHAIN_READ_STORE: { store: { query: async () => [] } },
  };
  assert.equal(await loadBlockFeedColdTier(noReceipt, query), null);
  await assert.rejects(
    loadBlockFeedColdTier(
      { ...env, NATIVE_PROJECTIONS: "enabled" },
      { ...query, blockStart: BASE + 1 },
    ),
    { code: "history_unavailable" },
  );
});

test("the indexed author feed pages a one-sided range by height", async () => {
  const query = { author: AUTHOR, blockStart: BASE + 2, limit: 1, offset: 0 };
  const first = await loadBlockFeedColdTier(env, query);
  assert.deepEqual(numbers(first), [BASE + 4]);
  assert.ok(first?.next_cursor);
  const next = await loadBlockFeedColdTier(env, {
    ...query,
    cursor: first.next_cursor,
  });
  assert.deepEqual(numbers(next), [BASE + 3]);
  const unbounded = await loadBlockFeedColdTier(env, {
    author: AUTHOR,
    limit: 2,
    offset: 0,
  });
  // Coverage starts at BASE, so the heights below it are not proven.
  assert.equal(unbounded, null);
  const noMatch = await loadBlockFeedColdTier(env, { ...query, author: ALICE });
  assert.ok(noMatch);
  assert.deepEqual(numbers(noMatch), []);
});

test("the indexed author feed leaves filters outside its key order to the previous path", async () => {
  // Each of these could walk an author's whole history before filling a page.
  const query = { author: AUTHOR, blockStart: BASE + 2, limit: 1, offset: 0 };
  const observed = encodeBlockFeedCursor(
    { observed_at: MS + 4 * 12_000, block_number: BASE + 4 },
    { mode: "observed", height: 0, observed: 0, source: null, ordinal: null },
  );
  for (const declined of [
    { ...query, minEvents: 4 },
    { ...query, minExtrinsics: 1 },
    { ...query, specVersion: 490 },
    { ...query, from: MS, to: MS + 4 * 12_000 },
    { ...query, cursor: observed },
  ]) {
    assert.equal(await loadBlockFeedColdTier(env, declined), null);
  }
});

test("a held genesis header needs no author to complete a bounded author scan", async () => {
  await db.query(
    `INSERT INTO chain.blocks
       (network_id, block_number, block_hash, spec_version, extrinsic_count,
        event_count, fee_rao, tip_rao, observed_at)
     VALUES ('finney', 0, decode($1, 'hex'), 0, 0, 0, 0, 0, $2)`,
    [hash(0).slice(2), new Date(MS).toISOString()],
  );
  try {
    const empty = await loadBlockFeedColdTier(env, {
      limit: 1,
      offset: 0,
      author: AUTHOR,
      blockStart: 0,
      blockEnd: 0,
    });
    assert.ok(empty);
    assert.deepEqual(numbers(empty), []);
  } finally {
    await db.query(
      "DELETE FROM chain.blocks WHERE network_id = 'finney' AND block_number = 0",
    );
  }
});

test("a block serves its parent hash and author, the fields the archive served", async () => {
  const detail = async (ref: string) =>
    (await loadBlockColdTier(env, ref))?.block as
      { parent_hash?: unknown; author?: unknown } | undefined;
  // Sent with its header: both as the producer read them.
  assert.deepEqual(
    (({ parent_hash, author }) => ({ parent_hash, author }))(
      (await detail(String(BASE + 3)))!,
    ),
    { parent_hash: hash(BASE + 2), author: AUTHOR },
  );
  // Stored before the header fields: the parent is the previous block's hash,
  // and the author is unknown until the producer's header repair posts it.
  assert.deepEqual(
    (({ parent_hash, author }) => ({ parent_hash, author }))(
      (await detail(hash(BASE + 1)))!,
    ),
    { parent_hash: hash(BASE), author: null },
  );
  // The lowest block has no held previous block.
  assert.equal((await detail(String(BASE)))!.parent_hash, null);
  const feed = (await loadBlockFeedColdTier(env, {
    limit: 2,
    offset: 0,
  })) as { blocks?: { parent_hash?: unknown; author?: unknown }[] } | null;
  assert.deepEqual(
    feed?.blocks?.map(({ parent_hash, author }) => ({ parent_hash, author })),
    [
      { parent_hash: hash(BASE + 3), author: AUTHOR },
      { parent_hash: hash(BASE + 2), author: AUTHOR },
    ],
  );
});

test("one block resolves by height and by hash, and an unheld height reads as absent", async () => {
  const byHeight = await loadBlockColdTier(env, String(BASE + 2));
  assert.equal(
    (byHeight?.block as { block_hash?: string } | undefined)?.block_hash,
    hash(BASE + 2),
  );
  const byHash = await loadBlockColdTier(env, hash(BASE + 3));
  assert.equal(
    (byHash?.block as { block_number?: number } | undefined)?.block_number,
    BASE + 3,
  );
  const missing = await loadBlockColdTier(env, String(BASE + 99));
  assert.equal(missing?.block ?? null, null);
});

test("every cursor mode pages the chain core, and a cursor before the chain's start reads nothing", async () => {
  const observed = encodeBlockFeedCursor(
    { observed_at: MS + 3 * 12_000, block_number: BASE + 3 },
    { mode: "observed", height: 0, observed: 0, source: null, ordinal: null },
  );
  assert.deepEqual(
    numbers(
      await loadBlockFeedColdTier(env, {
        limit: 10,
        offset: 0,
        cursor: observed,
      }),
    ),
    [BASE + 2, BASE + 1, BASE],
  );
  const exhausted = encodeBlockFeedCursor(
    { block_number: null, _source_id: 1, _ordinal: 2 },
    null,
  );
  assert.equal(
    await loadBlockFeedColdTier(env, {
      limit: 10,
      offset: 0,
      cursor: exhausted,
    }),
    null,
  );
});

test("an unparseable filter, a failing store and a short hash all leave the chain core alone", async () => {
  assert.equal(
    await loadBlockFeedColdTier(env, {
      limit: 10,
      offset: 0,
      minExtrinsics: -1,
    }),
    null,
  );
  const failing = {
    NATIVE_CHAIN_READ_STORE: {
      tables: [],
      store: {
        query: async () => {
          throw new Error("chain core unavailable");
        },
      },
    },
  } as never;
  assert.equal(
    await loadBlockFeedColdTier(failing, { limit: 10, offset: 0 }),
    null,
  );
  const declined = await loadBlockColdTier(failing, String(BASE + 1));
  assert.equal((declined as { block?: unknown } | null)?.block ?? null, null);
  assert.equal(await loadBlockColdTier(env, "0xabc"), null);
});

test("a hash the chain core does not hold, a failing hash lookup and another network leave it to the lakehouse", async () => {
  assert.equal(await loadBlockColdTier(env, hash(BASE + 999)), null);
  const failing = {
    NATIVE_CHAIN_READ_STORE: {
      tables: [],
      store: {
        query: async () => {
          throw new Error("chain core unavailable");
        },
      },
    },
  } as never;
  assert.equal(await loadBlockColdTier(failing, hash(BASE + 1)), null);
  assert.equal(await loadBlockColdTier(env, String(BASE + 1), "testnet"), null);
});

test("a height the chain core holds is its own inside the configured floor too; below its floor, or with no core, the archive's", async () => {
  // The fleet's configured floor (ICEBERG_BLOCKS_MAX) sat above the chain
  // core's own floor, and every height under it went to the archive: block
  // 9,450,123 took 6.4 s and 59 archive reads (measured 2026-11-30).
  const floored: Record<string, unknown> = {
    ...env,
    ICEBERG_BLOCKS_MAX: String(BASE + 3),
  };
  const lake = nativeDetailReaders({ blocks: [] });
  const held = await loadBlockColdTier(floored, String(BASE + 2));
  assert.equal(
    (held?.block as { block_hash?: string } | undefined)?.block_hash,
    hash(BASE + 2),
  );
  // A range inside the core's window is its alone, short page and all.
  assert.deepEqual(
    numbers(
      await loadBlockFeedColdTier(floored, {
        limit: 10,
        offset: 0,
        blockStart: BASE + 1,
        blockEnd: BASE + 3,
      }),
    ),
    [BASE + 3, BASE + 2, BASE + 1],
  );
  assert.equal(
    lake.length,
    0,
    "the archive is not read for what the core holds",
  );
  // Below the core's floor the archive answers, as it does with no core.
  await loadBlockColdTier(floored, String(BASE - 1));
  assert.equal(lake.block.mock.calls.at(-1)?.[2], BASE - 1);
  const unbound: Record<string, unknown> = {
    ICEBERG_BLOCKS_MAX: String(BASE + 3),
  };
  await loadBlockColdTier(unbound, String(BASE + 2));
  assert.equal(lake.block.mock.calls.at(-1)?.[2], BASE + 2);
  // A core whose head is below the archive's seam (its follower stalled)
  // leaves the archive the heights it holds.
  const stalled: Record<string, unknown> = {
    ...floored,
    ICEBERG_BLOCKS_MAX: String(BASE + 100),
  };
  await loadBlockColdTier(stalled, String(BASE + 1));
  assert.equal(lake.block.mock.calls.at(-1)?.[2], BASE + 1);
  // A feed reaching below the floor reads the archive for the rest.
  await loadBlockFeedColdTier(floored, { limit: 10, offset: 0 });
  assert.equal(lake.blockFeed.mock.calls.length, 1);
});

test("a chain core holding every block from genesis leaves the archive nothing to read", async () => {
  const genesis: Record<string, unknown> = {
    NATIVE_CHAIN_READ_STORE: {
      tables: [],
      store: {
        query: async (text: string, values: unknown[] = []) =>
          text.includes("chain.coverage")
            ? [{ floor: "0", head: String(BASE + 4), observed: null }]
            : (await db.query(toPositionalPlaceholders(text), values)).rows,
      },
    },
  };
  const lake = nativeDetailReaders({ blocks: [] });
  assert.deepEqual(
    numbers(await loadBlockFeedColdTier(genesis, { limit: 10, offset: 0 })),
    [BASE + 4, BASE + 3, BASE + 2, BASE + 1, BASE],
  );
  assert.equal(
    (
      (await loadBlockColdTier(genesis, "5"))?.block as
        { block_number?: number } | null | undefined
    )?.block_number ?? null,
    null,
  );
  assert.equal(lake.length, 0);
});

test("what the chain core cannot answer keeps the archive's own seam", async () => {
  const floored: Record<string, unknown> = {
    ...env,
    ICEBERG_BLOCKS_MAX: String(BASE + 3),
  };
  const lake = nativeDetailReaders({ blocks: [] });
  const ceiling = () =>
    (lake.blockFeed.mock.calls.at(-1)?.[1] as string[] | undefined)?.find(
      (clause) => clause.includes("block_number <"),
    );
  // The core holds no author: an author's blocks stay the archive's through
  // its own seam, not just below the core's floor.
  await loadBlockFeedColdTier(floored, {
    limit: 10,
    offset: 0,
    author: ALICE,
  });
  assert.match(ceiling() ?? "", new RegExp(`block_number < ${BASE + 4}\\b`));
  // Every other feed reads the archive only below the core's floor.
  await loadBlockFeedColdTier(floored, { limit: 10, offset: 0 });
  assert.match(ceiling() ?? "", new RegExp(`block_number < ${BASE}\\b`));
  // The core's window is readable but its rows are not: the archive answers
  // through its own seam, and a range above that seam declines.
  const failing: Record<string, unknown> = {
    ICEBERG_BLOCKS_MAX: String(BASE + 3),
    NATIVE_CHAIN_READ_STORE: {
      tables: [],
      store: {
        query: async (text: string, values: unknown[] = []) => {
          if (!text.includes("chain.coverage"))
            throw new Error("statement timeout");
          return (await db.query(toPositionalPlaceholders(text), values)).rows;
        },
      },
    },
  };
  await loadBlockFeedColdTier(failing, { limit: 10, offset: 0 });
  assert.match(ceiling() ?? "", new RegExp(`block_number < ${BASE + 4}\\b`));
  const feeds = lake.blockFeed.mock.calls.length;
  assert.equal(
    await loadBlockFeedColdTier(failing, {
      limit: 10,
      offset: 0,
      blockStart: BASE + 4,
    }),
    null,
  );
  assert.equal(lake.blockFeed.mock.calls.length, feeds);
  // One block: the archive answers a height its seam covers, and a failed
  // read above it declines rather than reading as absent.
  await loadBlockColdTier(failing, String(BASE + 2));
  assert.equal(lake.block.mock.calls.at(-1)?.[2], BASE + 2);
  const blocks = lake.block.mock.calls.length;
  const declined = await loadBlockColdTier(failing, String(BASE + 4));
  assert.equal(lake.block.mock.calls.length, blocks);
  assert.equal((declined as { block?: unknown } | null)?.block ?? null, null);
});

test("a block the chain core answers names the neighbours it holds", async () => {
  const at = async (n: number) => {
    const found = await loadBlockColdTier(env, String(n));
    return [found?.prev_block_number, found?.next_block_number];
  };
  assert.deepEqual(await at(BASE + 2), [BASE + 1, BASE + 3]);
  assert.deepEqual(await at(BASE), [null, BASE + 1]);
  assert.deepEqual(await at(BASE + 4), [BASE + 3, null]);
  // A neighbour read that fails leaves the navigation unknown, not the block.
  const flaky: Record<string, unknown> = {
    NATIVE_CHAIN_READ_STORE: {
      tables: [],
      store: {
        query: async (text: string, values: unknown[] = []) => {
          if (text.includes("IN (?, ?)")) throw new Error("pool");
          return (await db.query(toPositionalPlaceholders(text), values)).rows;
        },
      },
    },
  };
  // A row the core hands back without its height has no neighbours to name.
  const headless: Record<string, unknown> = {
    NATIVE_CHAIN_READ_STORE: {
      tables: [],
      store: { query: async () => [{ block_number: null }] },
    },
  };
  assert.equal(
    (await loadBlockColdTier(headless, hash(BASE + 1)))?.prev_block_number,
    null,
  );
  const found = await loadBlockColdTier(flaky, String(BASE + 2));
  assert.equal(
    (found?.block as { block_number?: number } | undefined)?.block_number,
    BASE + 2,
  );
  assert.equal(found?.prev_block_number, null);
});
