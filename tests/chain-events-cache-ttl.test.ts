// #11003. The flat 60 s TTL was discarding answers incapable of changing:
// production showed a `cache_status: STALE` on finalized block 8803453, an
// answer we computed, stored, threw away 60 seconds later, and re-derived.
//
// Finality earns the long TTL: the chain core writes finalized blocks only, so
// an answer whose whole window lies at or below its head is fixed. A window
// that reads down from the moving head is not, at any tier.
import assert from "node:assert/strict";
import { beforeEach, describe, test, vi } from "vitest";
import * as core from "../src/chain-core-detail.ts";
import { CHAIN_EVENTS_BLOCK_WINDOW } from "../src/chain-events-cold-tier.ts";
import { coldTierChainEventsPayload } from "../src/chain-events-degraded.ts";
import { chainEventsCacheTtlSeconds } from "../workers/api.ts";

const SHORT = 60;
const LONG = 3600;
const HEAD = 9_692_949;
const QUIET = { block_number: 100, count: 0, events: [] };

const coverage = vi.spyOn(core, "chainEventsCoverage"),
  feed = vi.spyOn(core, "loadChainEventsHeadHotTier"),
  blockRead = vi.spyOn(core, "loadBlockChainEventsHotTier"),
  stats = vi.spyOn(core, "loadChainEventsStatsHotTier");

beforeEach(() => {
  coverage.mockReset().mockResolvedValue({ floor: 0, head: HEAD });
  feed.mockReset().mockResolvedValue([]);
  blockRead.mockReset().mockResolvedValue(QUIET);
  stats.mockReset().mockResolvedValue({ first: 0, last: HEAD, groups: [] });
});

/** The TTL the handler would write for this path's answer. */
async function ttl(path: string) {
  const answer = await coldTierChainEventsPayload(
    {} as never,
    new URL(`https://api.metagraph.sh${path}`),
  );
  assert.ok(answer, path);
  return chainEventsCacheTtlSeconds(answer);
}

describe("chain-events edge TTL follows finality (#11003)", () => {
  test("a final answer earns the long TTL, anything else keeps the short one", () => {
    assert.equal(chainEventsCacheTtlSeconds({ final: true }), LONG);
    assert.equal(chainEventsCacheTtlSeconds({ final: false }), SHORT);
    assert.equal(chainEventsCacheTtlSeconds({}), SHORT);
    assert.equal(chainEventsCacheTtlSeconds(null), SHORT);
  });

  test("a page pinned at or below the head is final", async () => {
    assert.equal(await ttl("/api/v1/chain-events?before=8000000"), LONG);
    assert.equal(
      await ttl("/api/v1/chain-events?cursor=1796524308000.9660010.228"),
      LONG,
    );
    assert.equal(await ttl("/api/v1/chain-events?block=100"), LONG);
    assert.equal(await ttl("/api/v1/export/chain-events?before=8000000"), LONG);
    // The window that reaches genesis, and the empty one below it.
    assert.equal(await ttl("/api/v1/chain-events?before=3000"), LONG);
    assert.equal(await ttl("/api/v1/chain-events?before=0"), LONG);
    assert.equal(
      feed.mock.lastCall?.[1].floor,
      Math.max(0, 2999 - CHAIN_EVENTS_BLOCK_WINDOW),
    );
  });

  test("page 1, a pin above the head and the stats window move with the head", async () => {
    assert.equal(await ttl("/api/v1/chain-events"), SHORT);
    assert.equal(await ttl("/api/v1/export/chain-events"), SHORT);
    assert.equal(await ttl(`/api/v1/chain-events?before=${HEAD + 2}`), SHORT);
    assert.equal(
      await ttl(`/api/v1/chain-events?cursor=1.${HEAD + 1}.0`),
      SHORT,
    );
    assert.equal(await ttl("/api/v1/chain-events/stats"), SHORT);
  });
});
