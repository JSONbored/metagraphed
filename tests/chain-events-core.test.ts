import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, beforeAll, describe, test } from "vitest";
import { createPgChainCore } from "../src/chain-core-pg.ts";
import {
  CHAIN_EVENT_COLUMNS,
  chainBlockHeightByHash,
  chainEventsCoverage,
  loadChainEventsHeadHotTier,
} from "../src/chain-core-detail.ts";
import {
  CHAIN_EVENTS_BLOCK_WINDOW,
  loadChainEventsColdTier,
  loadChainEventsStatsColdTier,
} from "../src/chain-events-cold-tier.ts";
import { hotTierBlockChainEvents } from "../src/chain-events-degraded.ts";
import { resetModuleState } from "../src/module-state-registry.ts";
import type { ChainDetailSyncRows } from "../src/chain-detail-sync-payload.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";

// The all-events feed against the chain core's own schema (ADR 0033): the
// migrations' tables and views, the writer's rows, and every page, `before`
// and cursor read through the reader's own SQL. The events coverage is set
// to span genesis to the head over a sparse set of written blocks, so each
// window the fixture leaves empty is a measured empty -- the shape every
// window of a sparse filter (`NetworkAdded`) takes in production.
const sql = (name: string) =>
  readFileSync(
    new URL(`../migrations/postgres/${name}`, import.meta.url),
    "utf8",
  );
const T0 = 1_700_000_000_000;
const hash = (n: number) => `0x${(n + 1).toString(16).padStart(64, "0")}`;
/** The blocks held: each carries a System.ExtrinsicSuccess, and those in
 * ADDED a SubtensorModule.NetworkAdded beside it. */
const HELD = [10, 6_010, 12_000, 12_001];
const HEAD = 12_001;
const ADDED = new Set([10, 12_000]);

function block(n: number): ChainDetailSyncRows {
  const observed = T0 + n * 12_000;
  const event = (index: number, pallet: string, method: string) => ({
    block_number: n,
    event_index: index,
    pallet,
    method,
    args: "[]",
    phase: "Initialization",
    extrinsic_index: null,
    observed_at: observed,
  });
  return {
    blockRows: [
      {
        block_number: n,
        block_hash: hash(n),
        spec_version: 1,
        observed_at: observed,
      },
    ],
    extrinsicRows: [],
    chainEventRows: [
      event(0, "System", "ExtrinsicSuccess"),
      ...(ADDED.has(n) ? [event(1, "SubtensorModule", "NetworkAdded")] : []),
    ],
    accountEventRows: [],
    head: n,
  };
}

let db: PGlite;
let env: Record<string, unknown>;
const storeOver = (
  query: (text: string, values: unknown[]) => Promise<unknown[]>,
): Record<string, unknown> => ({
  NATIVE_CHAIN_READ_STORE: {
    tables: ["block_rows", "chain_event_rows"],
    store: { query },
  },
});

/** The real database, through the reader's own placeholders. */
const live = async (text: string, values: unknown[]) =>
  (await db.query(toPositionalPlaceholders(text), values)).rows;

beforeAll(async () => {
  db = new PGlite();
  for (const file of [
    "0057_chain_core.sql",
    "0058_chain_core_reads.sql",
    "0059_chain_core_block_time.sql",
    "0064_chain_core_extrinsic_keys.sql",
    "0065_chain_core_extrinsic_keys_fill.sql",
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
  for (const n of HELD) await core.write("finney", block(n));
  // The events family held whole from genesis to the head, as the backfill
  // leaves it once it reaches block 0.
  await db.exec(
    "DELETE FROM chain.coverage WHERE network_id = 'finney' AND family = 'events'; " +
      "INSERT INTO chain.coverage (network_id, family, complete_from, complete_through) " +
      `VALUES ('finney', 'events', 0, ${HEAD})`,
  );
  env = storeOver(live);
});

afterEach(() => resetModuleState());

const ADDED_ONLY = { pallet: "SubtensorModule", method: "NetworkAdded" };
const at = (page: { events: Record<string, unknown>[] } | null) =>
  page?.events.map((e) => [e.block_number, e.event_index]);

describe("the feed walks every window from the head to genesis", () => {
  test("page 1, then a deep page by its cursor, then before, down to genesis", async () => {
    const first = await loadChainEventsColdTier(env, {
      limit: 1,
      ...ADDED_ONLY,
    });
    assert.deepEqual(at(first), [[12_000, 1]]);
    assert.equal(first?.next_before, 12_000);
    assert.equal(
      first?.next_cursor,
      `${first?.events[0]?.observed_at}.12000.1`,
    );

    // The deep page below that cursor: its window holds no other match, which
    // is an ANSWER with a continuation, not the end of the feed.
    const deep = await loadChainEventsColdTier(env, {
      limit: 1,
      ...ADDED_ONLY,
      cursor: first?.next_cursor,
    });
    assert.deepEqual(deep, {
      count: 0,
      next_before: 12_000 - CHAIN_EVENTS_BLOCK_WINDOW,
      next_cursor: null,
      events: [],
    });

    // `before` walks the next window down: block 6,010 holds events, none of
    // them a match, so this window is a measured empty too.
    const middle = await loadChainEventsColdTier(env, {
      limit: 1,
      ...ADDED_ONLY,
      before: deep?.next_before,
    });
    assert.equal(middle?.count, 0);
    assert.equal(
      middle?.next_before,
      12_000 - 2 * CHAIN_EVENTS_BLOCK_WINDOW - 1,
    );

    // The window that reaches block 0 finds the genesis-era match and ends
    // the feed.
    const last = await loadChainEventsColdTier(env, {
      limit: 5,
      ...ADDED_ONLY,
      before: middle?.next_before,
    });
    assert.deepEqual(at(last), [[10, 1]]);
    assert.equal(last?.next_before, null);
    assert.equal(last?.next_cursor, null);
  });

  test("a cursor and a before together: the cursor decides, by event index", async () => {
    const page = await loadChainEventsColdTier(env, {
      limit: 3,
      cursor: `${T0}.${HEAD}.1`,
      before: 11,
    });
    assert.deepEqual(at(page), [
      [12_001, 0],
      [12_000, 1],
      [12_000, 0],
    ]);
    assert.equal(page?.next_before, 12_000);
    const next = await loadChainEventsColdTier(env, {
      limit: 3,
      cursor: page?.next_cursor,
      before: 11,
    });
    // Below (12,000, 0) the window down to 7,000 holds nothing more.
    assert.deepEqual(next, {
      count: 0,
      next_before: 12_000 - CHAIN_EVENTS_BLOCK_WINDOW,
      next_cursor: null,
      events: [],
    });
  });

  test("one block reads whole, filtered and paged by event index", async () => {
    const page = await loadChainEventsColdTier(env, { limit: 1, block: 10 });
    assert.deepEqual(at(page), [[10, 1]]);
    assert.equal(page?.next_before, null);
    const rest = await loadChainEventsColdTier(env, {
      limit: 5,
      block: 10,
      cursor: page?.next_cursor,
    });
    assert.deepEqual(at(rest), [[10, 0]]);
    // A held block with no match is a measured empty.
    const quiet = await loadChainEventsColdTier(env, {
      limit: 5,
      block: 6_010,
      ...ADDED_ONLY,
    });
    assert.equal(quiet?.count, 0);
  });
});

describe("a page filtered by pallet or method", () => {
  /** The page as the view answers it: the kind found by joining its name. */
  const viewPage = async (
    filter: { pallet?: string; method?: string },
    ceiling: number,
    floor: number,
    cursor: number | null,
    limit: number,
  ) => {
    const names = Object.entries(filter);
    const { rows } = await db.query<Record<string, unknown>>(
      toPositionalPlaceholders(
        `SELECT ${CHAIN_EVENT_COLUMNS} FROM chain.chain_event_rows WHERE network_id = 'finney' ` +
          "AND block_number <= ? AND block_number >= ? " +
          (cursor === null
            ? ""
            : "AND (block_number < ? OR event_index < ?) ") +
          names.map(([column]) => `AND ${column} = ? `).join("") +
          "ORDER BY block_number DESC, event_index DESC LIMIT ?",
      ),
      [
        ceiling,
        floor,
        ...(cursor === null ? [] : [ceiling, cursor]),
        ...names.map(([, value]) => value),
        limit,
      ],
    );
    return rows;
  };

  test("is the view's own page, whichever names it is filtered by", async () => {
    let matched = 0;
    for (const filter of [
      ADDED_ONLY,
      { pallet: "System" },
      { method: "NetworkAdded" },
      { pallet: "System", method: "NetworkAdded" },
      { pallet: "Unseen" },
    ])
      for (const [ceiling, floor, cursor, limit] of [
        [HEAD, 0, null, 10],
        [HEAD, 0, null, 1],
        [12_000, 6_000, 1, 10],
        [9_000, 7_000, null, 10],
      ] as const) {
        const page = await loadChainEventsHeadHotTier(env, {
          ...filter,
          ceiling,
          floor,
          cursorEventIndex: cursor,
          limit,
        });
        const rows = await viewPage(filter, ceiling, floor, cursor, limit);
        assert.deepEqual(
          page,
          rows.map((row) => ({ ...row })),
        );
        matched += rows.length;
      }
    assert.ok(matched > 10, `${matched} rows compared`);
  });

  test("over several kinds holds each of them, newest first", async () => {
    // A second kind of one pallet, in a block that already holds the first.
    await db.exec(`
      INSERT INTO chain.event_kinds (pallet, name) VALUES ('SubtensorModule', 'NetworkRemoved');
      INSERT INTO chain.events (network_id, block_number, event_index, kind, phase, args)
      SELECT 'finney', 6010, 1, kind, 2, '[7]' FROM chain.event_kinds WHERE name = 'NetworkRemoved';`);
    try {
      const filter = { pallet: "SubtensorModule" };
      const page = await loadChainEventsHeadHotTier(env, {
        ...filter,
        ceiling: HEAD,
        floor: 0,
        limit: 10,
      });
      assert.deepEqual(
        page?.map((row) => [Number(row.block_number), row.method]),
        [
          [12_000, "NetworkAdded"],
          [6_010, "NetworkRemoved"],
          [10, "NetworkAdded"],
        ],
      );
      const rows = await viewPage(filter, HEAD, 0, null, 10);
      assert.deepEqual(
        page,
        rows.map((row) => ({ ...row })),
      );
    } finally {
      await db.exec(`
        DELETE FROM chain.events WHERE block_number = 6010 AND event_index = 1;
        DELETE FROM chain.event_kinds WHERE name = 'NetworkRemoved';`);
    }
  });

  test("is read by the kind's own index, and an unseen name reads no event", async () => {
    const seen: { text: string; values: unknown[] }[] = [];
    const watched = storeOver(async (text, values) => {
      seen.push({ text, values });
      return live(text, values);
    });
    const page = { ceiling: HEAD, floor: 0, limit: 10 };
    await loadChainEventsHeadHotTier(watched, { ...page, ...ADDED_ONLY });
    const read = seen.at(-1)!;
    assert.match(read.text, /FROM chain\.events/);
    // Beside enough events of another kind for an index to pay.
    await db.exec(`
      BEGIN;
      INSERT INTO chain.events (network_id, block_number, event_index, kind, phase)
      SELECT 'finney', ${HEAD}, 100 + i, kind, 2 FROM chain.event_kinds, generate_series(1, 5000) i
      WHERE name = 'ExtrinsicSuccess';
      ANALYZE chain.events;`);
    try {
      const { rows } = await db.query<{ "QUERY PLAN": string }>(
        `EXPLAIN ${toPositionalPlaceholders(read.text)}`,
        read.values,
      );
      const plan = rows.map((row) => row["QUERY PLAN"]).join("\n");
      assert.match(plan, /Index Cond: \(\(?kind = /);
    } finally {
      await db.exec("ROLLBACK");
    }

    seen.length = 0;
    assert.deepEqual(
      await loadChainEventsHeadHotTier(watched, { ...page, pallet: "Unseen" }),
      [],
    );
    assert.equal(seen.length, 1);
  });
});

describe("an empty answer is never a read that could not look", () => {
  test("no events coverage, a block past the head, or a failed read declines", async () => {
    const uncovered = storeOver(async (text, values) => {
      if (text.includes("family = 'events'")) return [];
      return live(text, values);
    });
    assert.equal(
      await loadChainEventsColdTier(uncovered, { limit: 1, ...ADDED_ONLY }),
      null,
    );
    assert.equal(await loadChainEventsStatsColdTier(uncovered, 10), null);
    assert.equal(
      await loadChainEventsColdTier(env, { limit: 1, block: HEAD + 1 }),
      null,
    );
    const failing = storeOver(async (text, values) => {
      if (text.includes("FROM chain.events")) throw new Error("timeout");
      return live(text, values);
    });
    assert.equal(
      await loadChainEventsColdTier(failing, { limit: 1, ...ADDED_ONLY }),
      null,
    );
    // No chain core bound at all.
    assert.equal(await loadChainEventsColdTier({}, { limit: 1 }), null);
  });
});

describe("stats and the block route read the same records", () => {
  test("the aggregate counts the newest window by pallet and method", async () => {
    assert.deepEqual(await loadChainEventsStatsColdTier(env, 5000), {
      window_blocks: 5000,
      groups: 2,
      total_groups: 2,
      total_events: 3,
      activity: [
        { pallet: "System", method: "ExtrinsicSuccess", count: 2 },
        { pallet: "SubtensorModule", method: "NetworkAdded", count: 1 },
      ],
    });
  });

  test("a block answers by height and by hash, and past the head is no block", async () => {
    const route = (ref: string | number) =>
      hotTierBlockChainEvents(
        env as never,
        new URL(`https://api.metagraph.sh/api/v1/blocks/${ref}/chain-events`),
      );
    const byHeight = await route(10);
    assert.equal(byHeight?.kind, "answer");
    assert.equal(byHeight?.kind === "answer" ? byHeight.data.count : null, 2);
    assert.deepEqual(await route(hash(10)), byHeight);
    assert.equal((await route(HEAD + 1))?.kind, "unknown");
  });
});

describe("the coverage and hash reads say only what the core holds", () => {
  const record = (row: Record<string, unknown> | null) =>
    storeOver(async (text, values) => {
      if (text.includes("family = 'events'")) return row ? [row] : [];
      return live(text, values);
    });

  test("the events record is its own range, or nothing usable", async () => {
    assert.deepEqual(await chainEventsCoverage(env), { floor: 0, head: HEAD });
    for (const row of [
      null,
      { floor: 0, head: null },
      { floor: null, head: HEAD },
      { floor: HEAD + 1, head: HEAD },
    ])
      assert.equal(await chainEventsCoverage(record(row)), null);
    const failing = storeOver(async () => {
      throw new Error("timeout");
    });
    assert.equal(await chainEventsCoverage(failing), null);
    assert.equal(await chainEventsCoverage({}), null);
  });

  test("a hash names its height; anything else is null", async () => {
    assert.equal(await chainBlockHeightByHash(env, hash(6_010)), 6_010);
    const upper = `0x${hash(6_010).slice(2).toUpperCase()}`;
    assert.equal(await chainBlockHeightByHash(env, upper), 6_010);
    assert.equal(await chainBlockHeightByHash(env, hash(5)), null);
    assert.equal(await chainBlockHeightByHash(env, "6010"), null);
    const failing = storeOver(async () => {
      throw new Error("timeout");
    });
    assert.equal(await chainBlockHeightByHash(failing, hash(10)), null);
  });
});
