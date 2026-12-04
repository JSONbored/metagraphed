import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, test, vi } from "vitest";
import {
  PIN_REUSE_MS,
  readAtFinalizedHead,
  resetFinalizedPins,
} from "../src/finalized-storage.ts";

const URL_A = "https://finney.example/rpc";
const HASH_1 = `0x${"ab".repeat(32)}`;
const HASH_2 = `0x${"cd".repeat(32)}`;

/** A stub chain whose finalized head is `head()`, counting each method. */
function stubChain(head: () => { hash: string; number: number } | null) {
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init: RequestInit) => {
      const { method, params } = JSON.parse(String(init.body)) as {
        method: string;
        params: unknown[];
      };
      calls.push(method);
      const now = head();
      let result: unknown;
      if (method === "chain_getFinalizedHead") {
        if (now === null) return new Response("busy", { status: 503 });
        result = now.hash;
      } else if (method === "chain_getHeader") {
        result = { number: `0x${now!.number.toString(16)}` };
      } else if (method === "state_getStorage") {
        result = `0x${String(params[0]).slice(-2)}${String(params[1]).slice(2, 4)}`;
      }
      return Response.json({ jsonrpc: "2.0", id: 1, result });
    }),
  );
  return calls;
}

const count = (calls: string[], method: string) =>
  calls.filter((name) => name === method).length;

describe("readAtFinalizedHead's shared pin", () => {
  beforeEach(() => {
    resetFinalizedPins();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_000_000);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  test("concurrent reads share one head lookup and each reads its own key at that head", async () => {
    const calls = stubChain(() => ({ hash: HASH_1, number: 100 }));
    const reads = await Promise.all(
      ["0x01", "0x02", "0x03", "0x04"].map((key) =>
        readAtFinalizedHead(URL_A, key, 5_000),
      ),
    );
    assert.equal(count(calls, "chain_getFinalizedHead"), 1);
    assert.equal(count(calls, "chain_getHeader"), 1);
    assert.equal(count(calls, "state_getStorage"), 4);
    assert.deepEqual(
      reads.map((read) => read && [read.raw, read.blockNumber, read.blockHash]),
      ["01", "02", "03", "04"].map((key) => [`0x${key}ab`, 100, HASH_1]),
    );
  });

  test("a pin is reused inside the window and looked up again after it", async () => {
    let head = { hash: HASH_1, number: 100 };
    const calls = stubChain(() => head);
    assert.equal(
      (await readAtFinalizedHead(URL_A, "0x01", 5_000))?.blockNumber,
      100,
    );
    head = { hash: HASH_2, number: 101 };
    vi.setSystemTime(1_000_000 + PIN_REUSE_MS - 1);
    const reused = await readAtFinalizedHead(URL_A, "0x01", 5_000);
    // The reused pin names the block its storage was read at, never the newer head.
    assert.deepEqual(
      [reused?.blockNumber, reused?.blockHash, reused?.raw],
      [100, HASH_1, "0x01ab"],
    );
    assert.equal(count(calls, "chain_getFinalizedHead"), 1);
    vi.setSystemTime(1_000_000 + PIN_REUSE_MS);
    const fresh = await readAtFinalizedHead(URL_A, "0x01", 5_000);
    assert.deepEqual(
      [fresh?.blockNumber, fresh?.blockHash, fresh?.raw],
      [101, HASH_2, "0x01cd"],
    );
    assert.equal(count(calls, "chain_getFinalizedHead"), 2);
  });

  test("a failed lookup is not reused: the next read asks again", async () => {
    let head: { hash: string; number: number } | null = null;
    const calls = stubChain(() => head);
    assert.equal(await readAtFinalizedHead(URL_A, "0x01", 5_000), null);
    head = { hash: HASH_1, number: 100 };
    assert.equal(
      (await readAtFinalizedHead(URL_A, "0x01", 5_000))?.blockNumber,
      100,
    );
    assert.equal(count(calls, "chain_getFinalizedHead"), 2);
    assert.equal(count(calls, "state_getStorage"), 1);
  });

  test("a slow lookup that fails late never drops the newer pin that replaced it", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let heads = 0;
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        const { method, params } = JSON.parse(String(init.body)) as {
          method: string;
          params: unknown[];
        };
        calls.push(method);
        if (method === "chain_getFinalizedHead" && ++heads === 1) {
          // The first lookup outlives the reuse window, then fails.
          await held;
          return new Response("busy", { status: 503 });
        }
        const result =
          method === "chain_getFinalizedHead"
            ? HASH_2
            : method === "chain_getHeader"
              ? { number: "0x65" }
              : `0x${String(params[0]).slice(-2)}`;
        return Response.json({ jsonrpc: "2.0", id: 1, result });
      }),
    );
    const slow = readAtFinalizedHead(URL_A, "0x01", 5_000);
    vi.setSystemTime(1_000_000 + PIN_REUSE_MS);
    assert.equal(
      (await readAtFinalizedHead(URL_A, "0x02", 5_000))?.blockNumber,
      101,
    );
    release();
    assert.equal(await slow, null);
    // The newer pin is still held: this read looks nothing up.
    assert.equal(
      (await readAtFinalizedHead(URL_A, "0x03", 5_000))?.blockNumber,
      101,
    );
    assert.equal(count(calls, "chain_getFinalizedHead"), 2);
  });

  test("each endpoint holds its own pin", async () => {
    const calls = stubChain(() => ({ hash: HASH_1, number: 100 }));
    await readAtFinalizedHead(URL_A, "0x01", 5_000);
    await readAtFinalizedHead("https://testnet.example/rpc", "0x01", 5_000);
    assert.equal(count(calls, "chain_getFinalizedHead"), 2);
  });
});
