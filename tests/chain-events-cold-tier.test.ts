import assert from "node:assert/strict";
import { beforeEach, describe, test, vi } from "vitest";
import * as core from "../src/chain-core-detail.ts";
import * as lease from "../src/lease-presence-native.ts";
import * as leaseCounterModule from "../src/lease-counter.ts";
import {
  loadChainEventsColdTier,
  loadChainEventsStatsColdTier,
  loadSubnetLeaseHistoryColdTier,
  chainEventsQueryError,
  CHAIN_EVENTS_BLOCK_WINDOW,
} from "../src/chain-events-cold-tier.ts";
import {
  coldTierChainEventsPayload,
  hotTierBlockChainEvents,
} from "../src/chain-events-degraded.ts";

// The all-events feed, its stats and one block's events read the chain core
// alone (ADR 0033). These hold the reader's own decisions -- which window a
// page reads, what a short page hands back, and when it declines -- against
// the chain-core boundary; tests/chain-events-core.test.ts runs the same
// reads against a real PostgreSQL schema.
const coverage = vi.spyOn(core, "chainEventsCoverage"),
  feed = vi.spyOn(core, "loadChainEventsHeadHotTier"),
  blockRead = vi.spyOn(core, "loadBlockChainEventsHotTier"),
  byHash = vi.spyOn(core, "chainBlockHeightByHash"),
  stats = vi.spyOn(core, "loadChainEventsStatsHotTier"),
  presence = vi.spyOn(lease, "loadNativeLeasePresence"),
  leaseCounter = vi.spyOn(leaseCounterModule, "readNextSubnetLeaseId");

const HEAD = 9_692_949;
const row = (height: number, index: number, method = "Transfer") => ({
  block_number: String(height),
  event_index: index,
  pallet: "Balances",
  method,
  args: "[]",
  phase: "ApplyExtrinsic",
  extrinsic_index: 2,
  observed_at: "1700000000000",
});
const event = (
  index: number | null,
  extrinsic: number | null,
  pallet = "Balances",
  method = "Transfer",
) => ({
  block_number: 9_668_800,
  event_index: index,
  pallet,
  method,
  args: {},
  phase: extrinsic === null ? "Initialization" : "ApplyExtrinsic",
  extrinsic_index: extrinsic,
  observed_at: 1_796_629_788_001,
  summary: null,
});

beforeEach(() => {
  coverage.mockReset().mockResolvedValue({ floor: 0, head: HEAD });
  feed.mockReset().mockResolvedValue([]);
  blockRead.mockReset().mockResolvedValue(null);
  byHash.mockReset().mockResolvedValue(null);
  stats.mockReset().mockResolvedValue(null);
  presence.mockReset().mockResolvedValue(false);
  leaseCounter.mockReset().mockResolvedValue(null);
});

describe("the all-events feed reads the chain core", () => {
  test("page 1 reads one window down from the coverage's head", async () => {
    feed.mockResolvedValue([row(HEAD, 4), row(HEAD - 1, 0)]);
    const page = await loadChainEventsColdTier(
      {},
      { limit: 2, pallet: "Balances", method: "Transfer" },
    );
    assert.equal(page?.count, 2);
    assert.equal(page?.next_before, HEAD - 1);
    assert.equal(page?.next_cursor, `1700000000000.${HEAD - 1}.0`);
    assert.deepEqual(page?.events[0]?.args, []);
    assert.deepEqual(feed.mock.lastCall, [
      {},
      {
        limit: 2,
        ceiling: HEAD,
        floor: HEAD - CHAIN_EVENTS_BLOCK_WINDOW,
        cursorEventIndex: null,
        pallet: "Balances",
        method: "Transfer",
      },
      "mainnet",
    ]);
  });

  test("a deep page by cursor seeks below the cursor's row, inside the coverage", async () => {
    feed.mockResolvedValue([row(1_000_000, 3), row(999_000, 9)]);
    const page = await loadChainEventsColdTier(
      {},
      {
        limit: 2,
        pallet: "SubtensorModule",
        method: "NetworkAdded",
        cursor: "1796524308000.1000000.228",
        // A cursor supersedes `before`, even an unusable one.
        before: "stale",
      },
    );
    assert.equal(page?.next_cursor, "1700000000000.999000.9");
    assert.deepEqual(feed.mock.lastCall?.[1], {
      limit: 2,
      ceiling: 1_000_000,
      floor: 1_000_000 - CHAIN_EVENTS_BLOCK_WINDOW,
      cursorEventIndex: 228,
      pallet: "SubtensorModule",
      method: "NetworkAdded",
    });
  });

  test("before reads strictly below its block, and a cursor beside it wins", async () => {
    await loadChainEventsColdTier({}, { limit: 3, before: 8_000_000 });
    assert.deepEqual(feed.mock.lastCall?.[1], {
      limit: 3,
      ceiling: 7_999_999,
      floor: 7_999_999 - CHAIN_EVENTS_BLOCK_WINDOW,
      cursorEventIndex: null,
      pallet: null,
      method: null,
    });
    await loadChainEventsColdTier(
      {},
      { limit: 3, before: 8_000_000, cursor: "1.5000000.7" },
    );
    assert.equal(feed.mock.lastCall?.[1].ceiling, 5_000_000);
    assert.equal(feed.mock.lastCall?.[1].cursorEventIndex, 7);
  });

  test("a short page is final for its window and continues at the window's floor", async () => {
    // An empty filter result is an ANSWER inside the coverage: no rows, and a
    // continuation to the next window rather than the end of the feed.
    const empty = await loadChainEventsColdTier(
      {},
      {
        limit: 3,
        pallet: "SubtensorModule",
        method: "NetworkAdded",
        cursor: "1796524308000.9660010.228",
      },
    );
    assert.deepEqual(empty, {
      count: 0,
      next_before: 9_660_010 - CHAIN_EVENTS_BLOCK_WINDOW,
      next_cursor: null,
      events: [],
    });
    // Walking that continuation reads the next window down, with no overlap.
    await loadChainEventsColdTier(
      {},
      {
        limit: 3,
        pallet: "SubtensorModule",
        method: "NetworkAdded",
        before: empty?.next_before,
      },
    );
    assert.equal(
      feed.mock.lastCall?.[1].ceiling,
      9_660_010 - CHAIN_EVENTS_BLOCK_WINDOW - 1,
    );
    // A short page with rows keeps them, and still continues.
    feed.mockResolvedValue([row(8_000_000, 1, "NetworkAdded")]);
    const some = await loadChainEventsColdTier(
      {},
      { limit: 3, before: 8_000_001 },
    );
    assert.equal(some?.count, 1);
    assert.equal(some?.next_cursor, null);
    assert.equal(some?.next_before, 8_000_000 - CHAIN_EVENTS_BLOCK_WINDOW);
  });

  test("genesis ends the feed: the window reaching block 0 hands back no continuation", async () => {
    const last = await loadChainEventsColdTier({}, { limit: 2, before: 3000 });
    assert.deepEqual(last, {
      count: 0,
      next_before: null,
      next_cursor: null,
      events: [],
    });
    assert.equal(feed.mock.lastCall?.[1].floor, 0);
    feed.mockClear();
    assert.deepEqual(
      await loadChainEventsColdTier({}, { limit: 2, before: 0 }),
      { count: 0, next_before: null, next_cursor: null, events: [] },
    );
    assert.equal(feed.mock.calls.length, 0);
  });

  test("a ceiling above the head reads from the head, and a cursor there no longer narrows", async () => {
    const above = `1.${HEAD + 50}.3`;
    await loadChainEventsColdTier({}, { limit: 2, cursor: above });
    assert.equal(feed.mock.lastCall?.[1].ceiling, HEAD);
    assert.equal(feed.mock.lastCall?.[1].cursorEventIndex, null);
    await loadChainEventsColdTier({}, { limit: 2, before: HEAD + 50 });
    assert.equal(feed.mock.lastCall?.[1].ceiling, HEAD);
  });

  test("could not look: no coverage, a window below it, or a failed read declines", async () => {
    coverage.mockResolvedValue(null);
    assert.equal(await loadChainEventsColdTier({}, { limit: 2 }), null);
    // Coverage that starts above genesis: a window reaching under its floor is
    // clamped to it, and a ceiling below it cannot be answered at all.
    coverage.mockResolvedValue({ floor: 9_000_000, head: HEAD });
    const clamped = await loadChainEventsColdTier(
      {},
      { limit: 2, before: 9_003_000 },
    );
    assert.equal(feed.mock.lastCall?.[1].floor, 9_000_000);
    assert.equal(clamped?.next_before, 9_000_000);
    feed.mockClear();
    assert.equal(
      await loadChainEventsColdTier({}, { limit: 2, before: 9_000_000 }),
      null,
    );
    assert.equal(feed.mock.calls.length, 0);
    coverage.mockResolvedValue({ floor: 0, head: HEAD });
    feed.mockResolvedValue(null);
    assert.equal(await loadChainEventsColdTier({}, { limit: 2 }), null);
  });

  test("an unusable query declines before any read", async () => {
    for (const query of [
      { limit: 0 },
      { limit: 2, pallet: "bad'" },
      { limit: 2, method: "bad'" },
      { limit: 2, block: -1 },
      { limit: 2, extrinsic: -1 },
      { limit: 2, extrinsic: 0 },
      { limit: 2, extrinsic: "3", pool_tax_netuid: "18" },
      { limit: 2, before: "bad" },
    ])
      assert.equal(await loadChainEventsColdTier({}, query), null);
    assert.equal(coverage.mock.calls.length, 0);
  });

  test("another chain reads its own core records", async () => {
    await loadChainEventsColdTier({}, { limit: 2 }, "testnet");
    assert.deepEqual(coverage.mock.lastCall, [{}, "testnet"]);
    assert.equal(feed.mock.lastCall?.[2], "testnet");
  });
});

describe("pool tax reports by subnet", () => {
  const report = (index: number, netuid: unknown) => ({
    ...row(HEAD, index, "PoolLiquidityTaxed"),
    pallet: "SubtensorModule",
    phase: "Initialization",
    extrinsic_index: null,
    args: JSON.stringify({ netuid, tao_burned: [1], alpha_burned: [2] }),
  });

  test("the ordinary feed can finish an export split within a pool report block", async () => {
    const reports = Array.from({ length: 139 }, (_, i) =>
      report(139 - i, i + 1),
    );
    const filter =
      "?pallet=SubtensorModule&method=PoolLiquidityTaxed&limit=100";
    feed
      .mockResolvedValueOnce(reports.slice(0, 100))
      .mockResolvedValueOnce(reports.slice(100));
    const first = await coldTierChainEventsPayload(
      {} as never,
      new URL("https://api.metagraph.sh/api/v1/export/chain-events" + filter),
    );
    assert.equal(first?.data?.next_before, HEAD);
    assert.equal(first?.data?.next_cursor, `1700000000000.${HEAD}.40`);
    const rest = await coldTierChainEventsPayload(
      {} as never,
      new URL(
        "https://api.metagraph.sh/api/v1/chain-events" +
          filter +
          "&cursor=" +
          first?.data?.next_cursor,
      ),
    );
    assert.equal(feed.mock.lastCall?.[1].ceiling, HEAD);
    assert.equal(feed.mock.lastCall?.[1].cursorEventIndex, 40);
    assert.equal(rest?.data?.count, 39);
  });

  test("REST scopes the bounded page and preserves the last matching event when trimmed", async () => {
    feed.mockResolvedValue([
      report(9, [1]),
      report(8, [18]),
      report(7, [18, 19]),
      report(6, 18),
    ]);
    const response = await coldTierChainEventsPayload(
      {} as never,
      new URL(
        "https://api.metagraph.sh/api/v1/chain-events?pool_tax_netuid=18&limit=1",
      ),
    );
    assert.deepEqual(feed.mock.lastCall?.[1], {
      pallet: "SubtensorModule",
      method: "PoolLiquidityTaxed",
      ceiling: HEAD,
      floor: HEAD - CHAIN_EVENTS_BLOCK_WINDOW,
      cursorEventIndex: null,
      limit: 200,
    });
    assert.equal(response?.data?.count, 1);
    assert.equal(response?.data?.next_cursor, `1700000000000.${HEAD}.8`);
    assert.equal(response?.data?.next_before, null);
  });

  test("a full batch with no matches advances and a short one continues at the older window", async () => {
    feed.mockResolvedValue(
      Array.from({ length: 200 }, (_, i) => report(200 - i, [3])),
    );
    const query = { pool_tax_netuid: 18, limit: 2 };
    const page = await loadChainEventsColdTier({}, query, "testnet");
    assert.equal(feed.mock.lastCall?.[2], "testnet");
    assert.deepEqual(page?.events, []);
    assert.equal(page?.next_cursor, `1700000000000.${HEAD}.1`);
    feed.mockResolvedValue([report(0, 18)]);
    const next = await loadChainEventsColdTier(
      {},
      { ...query, cursor: page?.next_cursor },
      "testnet",
    );
    assert.equal(feed.mock.lastCall?.[1].cursorEventIndex, 1);
    assert.equal(next?.count, 1);
    assert.equal(next?.next_before, HEAD - CHAIN_EVENTS_BLOCK_WINDOW);
    assert.equal(next?.next_cursor, null);
    feed.mockResolvedValue(null);
    assert.equal(await loadChainEventsColdTier({}, query), null);
  });

  test("exact block accepts an accumulated report without attributing it to a signer", async () => {
    const args = {
      netuid: [18],
      start_block: 9667000,
      end_block: 9668800,
      tao_burned: [10],
      alpha_burned: [45],
    };
    blockRead.mockResolvedValue({
      block_number: 9668800,
      count: 2,
      events: [
        { ...event(2, null, "SubtensorModule", "PoolLiquidityTaxed"), args },
        {
          ...event(3, null, "SubtensorModule", "PoolLiquidityTaxed"),
          args: { netuid: [17] },
        },
      ],
    });
    const page = await loadChainEventsColdTier(
      {},
      {
        pool_tax_netuid: "18",
        block: 9668800,
        limit: 4,
        pallet: "SubtensorModule",
        method: "PoolLiquidityTaxed",
      },
    );
    assert.equal(page?.count, 1);
    assert.deepEqual(page?.events[0]?.args, args);
    assert.equal(page?.events[0]?.extrinsic_index, null);
    assert.equal(page?.next_before, null);
  });

  test("root, malformed subnet ids and conflicting filters never widen the feed", () => {
    for (const pool_tax_netuid of [0, "", false, -1, 65536, "x"]) {
      assert.equal(
        chainEventsQueryError({ limit: 2, pool_tax_netuid }),
        "pool_tax_netuid",
      );
    }
    for (const bad of [{ pallet: "Swap" }, { method: "StakeAdded" }]) {
      assert.equal(
        chainEventsQueryError({ limit: 2, pool_tax_netuid: 1, ...bad }),
        "pool_tax_netuid",
      );
    }
  });
});

describe("one block of the feed", () => {
  test("filters pallet, method and extrinsic and seeks by event index", async () => {
    blockRead.mockResolvedValue({
      block_number: 9_668_800,
      count: 7,
      events: [
        event(0, null),
        event(3, 6),
        event(1, 6),
        event(2, 6, "System"),
        event(4, 5),
        event(5, 6, "Balances", "Withdraw"),
        event(null, 6),
      ],
    });
    const page = await loadChainEventsColdTier(
      {},
      {
        limit: 50,
        block: 9_668_800,
        extrinsic: 6,
        pallet: "Balances",
        method: "Transfer",
      },
    );
    assert.deepEqual(
      page?.events.map((e) => e.event_index),
      [3, 1, null],
    );
    assert.equal(page?.next_before, null);
    assert.equal(page?.next_cursor, null);
    assert.deepEqual(blockRead.mock.lastCall, [{}, 9_668_800, "mainnet"]);
    // A full page hands back the event-index cursor, and the cursor seeks below it.
    const first = await loadChainEventsColdTier(
      {},
      { limit: 1, block: 9_668_800, extrinsic: 6 },
    );
    assert.equal(first?.next_cursor, "1796629788001.9668800.5");
    const next = await loadChainEventsColdTier(
      {},
      { limit: 5, block: 9_668_800, extrinsic: 6, cursor: first?.next_cursor },
    );
    assert.deepEqual(
      next?.events.map((e) => e.event_index),
      [3, 2, 1],
    );
    assert.equal(feed.mock.calls.length, 0);
  });

  test("a quiet block inside the coverage is an empty answer, and outside it declines", async () => {
    blockRead.mockResolvedValue({ block_number: 100, count: 0, events: [] });
    assert.deepEqual(
      await loadChainEventsColdTier({}, { limit: 10, block: 100 }),
      { count: 0, next_before: null, next_cursor: null, events: [] },
    );
    blockRead.mockClear();
    assert.equal(
      await loadChainEventsColdTier({}, { limit: 10, block: HEAD + 1 }),
      null,
    );
    coverage.mockResolvedValue({ floor: 200, head: HEAD });
    assert.equal(
      await loadChainEventsColdTier({}, { limit: 10, block: 100 }),
      null,
    );
    assert.equal(blockRead.mock.calls.length, 0);
    coverage.mockResolvedValue({ floor: 0, head: HEAD });
    blockRead.mockResolvedValue(null);
    assert.equal(
      await loadChainEventsColdTier({}, { limit: 10, block: 100 }),
      null,
    );
  });
});

describe("the chain-activity aggregate", () => {
  test("bounds its window and reads the chain core for it", async () => {
    stats.mockResolvedValue({
      first: HEAD - 999,
      last: HEAD,
      groups: [{ pallet: "System", method: "ExtrinsicSuccess", count: 7 }],
    });
    for (const [requested, width] of [
      [undefined, 1000],
      [0, 1000],
      [1, 1],
      [99999, 5000],
    ] as const) {
      const result = await loadChainEventsStatsColdTier({}, requested);
      assert.deepEqual(result, {
        window_blocks: width,
        groups: 1,
        total_groups: 1,
        total_events: 7,
        activity: [{ pallet: "System", method: "ExtrinsicSuccess", count: 7 }],
      });
      assert.deepEqual(stats.mock.lastCall, [{}, width, "mainnet"]);
    }
    await loadChainEventsStatsColdTier({}, 10, "testnet");
    assert.deepEqual(stats.mock.lastCall, [{}, 10, "testnet"]);
  });

  test("publishes at most the 100 busiest groups", async () => {
    stats.mockResolvedValue({
      first: 0,
      last: 999,
      groups: Array.from({ length: 130 }, (_, i) => ({
        pallet: "P",
        method: `M${i}`,
        count: 200 - i,
      })),
    });
    const result = await loadChainEventsStatsColdTier({}, 1000);
    assert.equal(result?.groups, 100);
    assert.equal(result?.total_groups, 130);
    assert.equal(result?.total_events, 17_615);
    assert.equal(result?.activity.length, 100);
    assert.equal(result?.activity[99]?.method, "M99");
  });

  test("declines an unusable window or one the core cannot answer whole", async () => {
    assert.equal(await loadChainEventsStatsColdTier({}, "bad"), null);
    assert.equal(stats.mock.calls.length, 0);
    assert.equal(await loadChainEventsStatsColdTier({}, 1000), null);
  });
});

describe("the route dispatch labels the chain core", () => {
  const url = (path: string) => new URL(`https://api.metagraph.sh${path}`);

  test("feed, export and stats answer as the chain core, and decline as null", async () => {
    feed.mockResolvedValue([row(HEAD, 1)]);
    for (const path of [
      "/api/v1/chain-events?limit=1",
      "/api/v1/export/chain-events?limit=1",
    ]) {
      const answer = await coldTierChainEventsPayload({} as never, url(path));
      assert.equal(answer?.source, "chain-detail-hot-tier", path);
      assert.equal((answer?.data as { count: number }).count, 1);
    }
    stats.mockResolvedValue({ first: 0, last: 9, groups: [] });
    const answered = await coldTierChainEventsPayload(
      {} as never,
      url("/api/v1/chain-events/stats?blocks=10"),
    );
    assert.deepEqual(answered, {
      data: {
        window_blocks: 10,
        groups: 0,
        total_groups: 0,
        total_events: 0,
        activity: [],
      },
      source: "chain-detail-hot-tier",
      final: false,
    });
    coverage.mockResolvedValue(null);
    stats.mockResolvedValue(null);
    for (const path of [
      "/api/v1/chain-events",
      "/api/v1/export/chain-events",
      "/api/v1/chain-events/stats",
    ])
      assert.equal(
        await coldTierChainEventsPayload({} as never, url(path)),
        null,
        path,
      );
  });

  test("one block answers inside the coverage, by height or by hash", async () => {
    const payload = { block_number: 1000, count: 0, events: [] };
    blockRead.mockResolvedValue(payload);
    assert.equal(
      await hotTierBlockChainEvents({} as never, url("/api/v1/chain-events")),
      null,
    );
    assert.deepEqual(
      await hotTierBlockChainEvents(
        {} as never,
        url("/api/v1/blocks/1000/chain-events"),
      ),
      { kind: "answer", data: payload },
    );
    const hash = `0x${"ab".repeat(32)}`;
    byHash.mockResolvedValue(1000);
    const viaHash = await hotTierBlockChainEvents(
      {} as never,
      url(`/api/v1/blocks/${hash}/chain-events`),
      "testnet",
    );
    assert.equal(viaHash?.kind, "answer");
    assert.deepEqual(byHash.mock.lastCall, [{}, hash, "testnet"]);
    assert.deepEqual(blockRead.mock.lastCall, [{}, 1000, "testnet"]);
  });

  test("one block outside the coverage is a gap, and an unknown ref or failed read a miss", async () => {
    for (const height of [HEAD + 1, 5]) {
      if (height === 5) coverage.mockResolvedValue({ floor: 10, head: HEAD });
      assert.deepEqual(
        await hotTierBlockChainEvents(
          {} as never,
          url(`/api/v1/blocks/${height}/chain-events`),
        ),
        {
          kind: "gap",
          block: height,
          seam: height === 5 ? 9 : -1,
          coverage: {
            floor: height === 5 ? 10 : 0,
            head: HEAD,
            headObservedAt: null,
          },
        },
      );
    }
    assert.equal(blockRead.mock.calls.length, 0);
    // A hash the core does not hold.
    assert.deepEqual(
      await hotTierBlockChainEvents(
        {} as never,
        url(`/api/v1/blocks/0x${"cd".repeat(32)}/chain-events`),
      ),
      { kind: "miss" },
    );
    // No coverage, or a failed read of a covered block.
    coverage.mockResolvedValue(null);
    assert.deepEqual(
      await hotTierBlockChainEvents(
        {} as never,
        url("/api/v1/blocks/1000/chain-events"),
      ),
      { kind: "miss" },
    );
    coverage.mockResolvedValue({ floor: 0, head: HEAD });
    assert.deepEqual(
      await hotTierBlockChainEvents(
        {} as never,
        url("/api/v1/blocks/1000/chain-events"),
      ),
      { kind: "miss" },
    );
  });
});

describe("lease presence", () => {
  test("only verified global absence proves an empty subnet lease history", async () => {
    assert.deepEqual(await loadSubnetLeaseHistoryColdTier({}, 7, "testnet"), {
      rows: [],
    });
    assert.deepEqual(presence.mock.lastCall, [{}, "testnet"]);
    leaseCounter.mockReset().mockResolvedValue(3);
    for (const value of [true, null, undefined]) {
      presence.mockResolvedValue(value);
      assert.equal(await loadSubnetLeaseHistoryColdTier({}, 7), null);
    }
    assert.equal(await loadSubnetLeaseHistoryColdTier({}, -1), null);
  });
  test("with no census, a lease counter still at 0 proves the history empty", async () => {
    presence.mockResolvedValue(undefined);
    leaseCounter.mockReset().mockResolvedValue(0);
    assert.deepEqual(await loadSubnetLeaseHistoryColdTier({}, 7, "testnet"), {
      rows: [],
    });
    assert.deepEqual(leaseCounter.mock.lastCall, ["testnet"]);
    // A counter that moved, or a read that failed, proves nothing.
    for (const value of [1, null]) {
      leaseCounter.mockResolvedValue(value);
      assert.equal(await loadSubnetLeaseHistoryColdTier({}, 7), null);
    }
    // An invalid census is not overridden by the counter.
    presence.mockResolvedValue(null);
    leaseCounter.mockResolvedValue(0);
    assert.equal(await loadSubnetLeaseHistoryColdTier({}, 7), null);
  });
});
describe("chainEventsQueryError names the unusable parameter", () => {
  test("a usable query is null", () => {
    assert.equal(chainEventsQueryError({ limit: 50 }), null);
    assert.equal(
      chainEventsQueryError({ limit: 50, block: 0, extrinsic: 0 }),
      null,
    );
    assert.equal(
      chainEventsQueryError({
        limit: 50,
        pallet: "SubtensorModule",
        method: "WeightsSet",
        block: 8_759_336,
        extrinsic: 2,
        before: 8_759_000,
      }),
      null,
    );
  });

  test("each parameter is named by its own guard", () => {
    for (const [query, expected] of [
      [{ limit: 0 }, "limit"],
      [{ limit: "many" }, "limit"],
      [{ limit: 50, pallet: "not a pallet name" }, "pallet"],
      [{ limit: 50, method: "Weights'; DROP" }, "method"],
      [{ limit: 50, block: "soon" }, "block"],
      [{ limit: 50, extrinsic: -1 }, "extrinsic"],
      [{ limit: 50, extrinsic: 0, block: null }, "extrinsic"],
      [{ limit: 50, before: "yesterday" }, "before"],
    ] as [Record<string, unknown>, string][]) {
      assert.equal(
        chainEventsQueryError(query as never),
        expected,
        JSON.stringify(query),
      );
    }
  });

  // A cursor supersedes `before`, so an unusable one is inert -- rejecting it
  // would break a caller paging by cursor who still echoes their stale `before`.
  test("an unusable before is inert once a cursor supersedes it", () => {
    assert.equal(
      chainEventsQueryError({
        limit: 50,
        cursor: "1785708540000.8759336.294",
        before: "yesterday",
      } as never),
      null,
    );
  });
});
