import assert from "node:assert/strict";
import { test } from "vitest";
import {
  readRetainedBlockCensus,
  readRetainedBlockObservedAt,
  readRetainedBlockRows,
} from "../src/retained-blocks-read.ts";
import type { RetainedBlocksStore } from "../src/retained-blocks-store.ts";

const census = { lo: 0, hi: 9, n: 10 };
const rows = [{ block_number: 9 }];
function store(fail = false) {
  const calls: unknown[][] = [];
  const answer =
    <T>(value: T) =>
    async (...args: unknown[]) => {
      calls.push(args);
      if (fail) throw new Error("offline");
      return value;
    };
  const selected: RetainedBlocksStore = {
    sync: answer(new Response(null)),
    rows: answer(rows),
    observedAt: answer("1970-01-01T00:00:01.000Z"),
    census: answer(census),
  };
  return { calls, selected };
}

test("an unselected network is not the retained store's to answer", async () => {
  const { calls, selected } = store();
  const env = {
    RETAINED_BLOCKS_NETWORKS: "testnet",
    RETAINED_BLOCKS_STORE: selected,
  };
  assert.equal(await readRetainedBlockCensus(env, "mainnet", 1), undefined);
  assert.equal(
    await readRetainedBlockObservedAt(env, 9, "mainnet", 1),
    undefined,
  );
  assert.equal(await readRetainedBlockRows(env, [], 1, "mainnet"), undefined);
  assert.equal(await readRetainedBlockCensus(undefined), undefined);
  assert.deepEqual(calls, []);
});

test("a selected network with no native store declines, with no other store to read", async () => {
  const env = { RETAINED_BLOCKS_NETWORKS: "mainnet" };
  assert.equal(await readRetainedBlockCensus(env, "mainnet", 1), null);
  assert.equal(await readRetainedBlockObservedAt(env, 9, "mainnet", 1), null);
  assert.equal(await readRetainedBlockRows(env, [], 1, "mainnet", 1), null);
});

test("the selected native store answers every read with the caller's arguments", async () => {
  const { calls, selected } = store();
  const env = {
    RETAINED_BLOCKS_NETWORKS: "mainnet,testnet",
    RETAINED_BLOCKS_STORE: selected,
  };
  assert.deepEqual(await readRetainedBlockCensus(env, "testnet", 5), census);
  assert.equal(
    await readRetainedBlockObservedAt(env, 9, "mainnet", 5),
    "1970-01-01T00:00:01.000Z",
  );
  assert.deepEqual(
    await readRetainedBlockRows(env, ["block_number >= 1"], 2, "mainnet", 5, {
      heightOrder: true,
    }),
    rows,
  );
  assert.deepEqual(calls, [
    ["testnet", 5],
    [9, "mainnet", 5],
    [["block_number >= 1"], 2, "mainnet", 5, { heightOrder: true }],
  ]);
});

test("a failing native store reads as unavailable, never as emptiness", async () => {
  const { selected } = store(true);
  const env = {
    RETAINED_BLOCKS_NETWORKS: "mainnet",
    RETAINED_BLOCKS_STORE: selected,
  };
  assert.equal(await readRetainedBlockCensus(env, "mainnet", 1), null);
  assert.equal(await readRetainedBlockObservedAt(env, 9, "mainnet", 1), null);
  assert.equal(await readRetainedBlockRows(env, [], 1, "mainnet", 1), null);
});
