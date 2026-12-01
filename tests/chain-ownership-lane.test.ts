// The chain-ownership lane reads the SubnetOwnerChanged stream from the first
// block its source holds whole, and says where that is. Read unbounded, the
// chain core refused it until it held every block from genesis, so the lane
// wrote nothing and the staleness watchdog reported it absent on every tick.
import assert from "node:assert/strict";
import { test } from "vitest";
import { PROJECTION_LANES } from "../src/projection-lanes.ts";
import {
  projectionComputeEnv,
  projectionFloor,
} from "../src/projection-compute-context.ts";
import type { HistoricalQueryReader } from "../src/history-readers.ts";

const NOW = Date.UTC(2026, 11, 1, 12, 0, 0);
const FLOOR_MS = Date.UTC(2026, 10, 30, 4, 0, 0);

const lane = PROJECTION_LANES.find((l) => l.name === "chain-ownership")!;

function event() {
  return {
    pallet: "SubtensorModule",
    method: "SubnetOwnerChanged",
    block_number: 9_500_000,
    observed_at: FLOOR_MS + 60_000,
    args: JSON.stringify({ netuid: 7, old_coldkey: [[1]], new_coldkey: [[2]] }),
  };
}

function computeEnv(
  floors: Parameters<typeof projectionComputeEnv>[1]["floors"],
  rows: Record<string, unknown>[] | null = [],
) {
  const queries: string[] = [];
  const query: HistoricalQueryReader = async (_env, sql) => {
    queries.push(sql);
    return rows;
  };
  const env = projectionComputeEnv({} as Env, { query, now: NOW, floors });
  return { env, queries };
}

test("a windowed producer's stream is read from its events floor, and the artifact names it", async () => {
  const { env, queries } = computeEnv(
    {
      mainnet: {
        blocks: FLOOR_MS,
        extrinsics: FLOOR_MS,
        chain_events: FLOOR_MS,
        account_events: FLOOR_MS,
      },
    },
    [event()],
  );
  const body = await lane.compute(env, "mainnet");
  assert.equal(queries.length, 1);
  assert.match(queries[0]!, new RegExp(`observed_at >= ${FLOOR_MS} ORDER BY`));
  assert.equal(body?.row_count, 1);
  assert.equal(body?.events_from, new Date(FLOOR_MS).toISOString());
  assert.equal(body?.generated_at, new Date(NOW).toISOString());
});

test("a stream read from the floor may be empty, and that empty is a measured answer", async () => {
  const { env } = computeEnv({ mainnet: { chain_events: FLOOR_MS } }, []);
  const body = await lane.compute(env, "mainnet");
  assert.equal(body?.row_count, 0);
  assert.deepEqual(body?.rows, []);
  assert.equal(
    lane.emptyIsExpected,
    true,
    "one SubnetOwnerChanged event in all of history, so zero rows since the floor is not a stall",
  );
});

test("a windowed producer with no whole span of events declines before any read", async () => {
  const cases: Parameters<typeof computeEnv>[0][] = [
    { mainnet: { chain_events: null } },
    { mainnet: {} },
    {},
  ];
  for (const floors of cases) {
    const { env, queries } = computeEnv(floors, [event()]);
    assert.equal(await lane.compute(env, "mainnet"), null);
    assert.equal(queries.length, 0);
  }
});

test("a producer with all history reads the whole stream, and its artifact keeps the genesis shape", async () => {
  const { env, queries } = computeEnv(undefined, [event()]);
  const body = await lane.compute(env, "mainnet");
  assert.doesNotMatch(queries[0]!, /observed_at >=/);
  assert.equal(body?.row_count, 1);
  assert.equal("events_from" in (body ?? {}), false);
});

test("a failed read declines, so the previous artifact stays", async () => {
  const { env } = computeEnv({ mainnet: { chain_events: FLOOR_MS } }, null);
  assert.equal(await lane.compute(env, "mainnet"), null);
});

test("the floor accessor separates all history, no window and a usable floor", () => {
  assert.equal(
    projectionFloor({} as Env, "mainnet", "chain_events"),
    undefined,
  );
  const env = (floors: Record<string, number | null>) =>
    projectionComputeEnv({} as Env, {
      query: async () => [],
      now: NOW,
      floors: { mainnet: floors },
    });
  assert.equal(
    projectionFloor(env({ chain_events: FLOOR_MS }), "mainnet", "chain_events"),
    FLOOR_MS,
  );
  for (const value of [null, -1, 1.5]) {
    assert.equal(
      projectionFloor(env({ chain_events: value }), "mainnet", "chain_events"),
      null,
      String(value),
    );
  }
  assert.equal(
    projectionFloor(env({ chain_events: FLOOR_MS }), "testnet", "chain_events"),
    null,
  );
});
