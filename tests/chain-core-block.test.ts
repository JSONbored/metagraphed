import assert from "node:assert/strict";
import { test } from "vitest";
import { readChainCoreBlock } from "../src/chain-core-block.ts";
import { CHAIN_CORE_BLOCK_NEIGHBOURS } from "../src/chain-core-read.ts";

const HASH = `0x${"ab".repeat(32)}`;

/** A chain core holding `rows` as its header answer, and `held` as the
 * heights its neighbour read finds; `"fail"` fails that read. */
function core(rows: Record<string, unknown>[], held: number[] | "fail" = []) {
  const queries: string[] = [];
  return {
    queries,
    env: {
      NATIVE_CHAIN_READ_STORE: {
        tables: [],
        store: {
          async query(text: string) {
            queries.push(text);
            if (text !== CHAIN_CORE_BLOCK_NEIGHBOURS) return rows;
            if (held === "fail") throw new Error("statement timeout");
            return held.map((block_number) => ({ block_number }));
          },
        },
      },
    },
  };
}

test("off mainnet, or with no core bound, there is no core to read", async () => {
  const bound = core([{ block_number: 5 }]);
  assert.equal(await readChainCoreBlock(bound.env, "testnet", 5), undefined);
  assert.equal(await readChainCoreBlock({}, "mainnet", 5), undefined);
  assert.deepEqual(bound.queries, []);
});

test("a ref that is not a whole lower-case block hash names no block, unread", async () => {
  const bound = core([{ block_number: 5 }]);
  for (const ref of ["0xabc", HASH.toUpperCase().replace("0X", "0x"), "5"])
    assert.equal(await readChainCoreBlock(bound.env, "mainnet", ref), null);
  assert.deepEqual(bound.queries, []);
});

test("a hash resolves its block with the neighbours the core holds", async () => {
  const bound = core([{ block_number: 5, block_hash: HASH }], [4]);
  const found = await readChainCoreBlock(bound.env, "mainnet", HASH);
  assert.equal(found?.row.block_number, 5);
  assert.deepEqual(found?.neighbours, { prev: 4 });
  const last = core([{ block_number: 5 }], [6]);
  assert.deepEqual(
    (await readChainCoreBlock(last.env, "mainnet", 5))?.neighbours,
    { next: 6 },
  );
});

test("a block the core does not hold is null for a height and a hash", async () => {
  const bound = core([]);
  assert.equal(await readChainCoreBlock(bound.env, "mainnet", 5), null);
  assert.equal(await readChainCoreBlock(bound.env, "mainnet", HASH), null);
  assert.ok(!bound.queries.includes(CHAIN_CORE_BLOCK_NEIGHBOURS));
});

test("unknown neighbours never fail the block", async () => {
  // A failed neighbour read, and a row whose height is unusable.
  const failing = core([{ block_number: 5 }], "fail");
  assert.deepEqual(
    (await readChainCoreBlock(failing.env, "mainnet", 5))?.neighbours,
    {},
  );
  const odd = core([{ block_number: "soon" }], [4, 6]);
  const found = await readChainCoreBlock(odd.env, "mainnet", 5);
  assert.deepEqual(found?.neighbours, {});
  assert.ok(!odd.queries.includes(CHAIN_CORE_BLOCK_NEIGHBOURS));
});
