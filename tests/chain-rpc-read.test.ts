import assert from "node:assert/strict";
import { describe, test, vi } from "vitest";
import {
  ChainBlockUnavailableError,
  chainBlockHash,
  chainBlockUnavailable,
  chainHeaderNumber,
  chainStorageChanges,
  chainStorageKeys,
} from "../src/chain-rpc-read.ts";
import { withEmissionFailover } from "../src/emission-rpc.ts";
import { createSubtensorPinnedStorage } from "../src/subtensor-pinned-storage.ts";

const HASH = "0x" + "ab".repeat(32);

describe("method-level chain reads", () => {
  test("accepts exact hashes and safe hexadecimal heights", () => {
    assert.equal(chainBlockHash(HASH, "chain_getFinalizedHead"), HASH);
    assert.equal(chainHeaderNumber({ number: "0x0" }), 0);
    assert.equal(
      chainHeaderNumber({ number: "0x1fffffffffffff" }),
      Number.MAX_SAFE_INTEGER,
    );
  });

  test.each([null, undefined, 9, [], "0x123", "0x" + "gg".repeat(32)])(
    "rejects an unusable block hash (%s)",
    (value) => {
      assert.throws(
        () => chainBlockHash(value, "chain_getFinalizedHead"),
        /chain_getFinalizedHead: response was not a block hash/,
      );
    },
  );

  test("a null header is an unavailable pinned block, not a TypeError", () => {
    assert.throws(() => chainHeaderNumber(null), ChainBlockUnavailableError);
  });

  test.each([
    undefined,
    [],
    7,
    "header",
    {},
    { number: null },
    { number: 9 },
    { number: "0x" },
    { number: "0x9tail" },
    { number: "9" },
    { number: "-0x1" },
    { number: "0x20000000000000" },
  ])("rejects malformed or imprecise headers (%s)", (value) => {
    assert.throws(() => chainHeaderNumber(value), /chain_getHeader:/);
  });

  test("preserves complete changes, null values, ordering, and valid unset pages", () => {
    const changes: [string, string | null][] = [
      ["key", "0x00"],
      ["key", null],
    ];
    assert.deepEqual(
      chainStorageChanges([{ block: HASH, changes }, { changes: [] }], HASH),
      changes,
    );
    assert.deepEqual(chainStorageChanges([{ changes: [] }], HASH), []);
    assert.deepEqual(chainStorageKeys([]), []);
    assert.deepEqual(chainStorageKeys(["a", "b"]), ["a", "b"]);
  });

  test.each([null, []])(
    "absent changesets cannot become unset storage (%s)",
    (value) => {
      assert.throws(
        () => chainStorageChanges(value, HASH),
        ChainBlockUnavailableError,
      );
    },
  );

  test.each([
    undefined,
    {},
    "pages",
    [null],
    [4],
    [{}],
    [{ changes: null }],
    [{ changes: [], block: "wrong" }],
    [{ changes: [null] }],
    [{ changes: [["key"]] }],
    [{ changes: [[5, null]] }],
    [{ changes: [["key", undefined]] }],
    [{ changes: [["key", 7]] }],
  ])("rejects malformed or differently pinned changes (%s)", (value) => {
    assert.throws(
      () => chainStorageChanges(value, HASH),
      /state_queryStorageAt:/,
    );
  });

  test.each([null, undefined, {}, "keys", [null], [1]])(
    "rejects malformed key pages (%s)",
    (value) => {
      assert.throws(() => chainStorageKeys(value), /state_getKeysPaged:/);
    },
  );

  test("only explicit block unavailability is retryable", () => {
    assert.equal(
      chainBlockUnavailable(new ChainBlockUnavailableError("missing")),
      true,
    );
    for (const method of [
      "chain_getHeader",
      "state_queryStorageAt",
      "state_getStorage",
      "state_getKeysPaged",
    ]) {
      assert.equal(
        chainBlockUnavailable(
          new Error(
            `${method}: UnknownBlock: Header was not found in the database`,
          ),
        ),
        true,
      );
    }
    for (const error of [
      null,
      undefined,
      "UnknownBlock",
      new Error("state_getStorage: HTTP 429"),
      new Error("unrelated: UnknownBlock"),
      new Error("chain_getHeader: malformed"),
      new TypeError("Cannot read properties of null (reading 'number')"),
    ]) {
      assert.equal(chainBlockUnavailable(error), false);
    }
  });

  test("reuses only a successful runtime read for the same reader and hash", async () => {
    const parent = "0x" + "cd".repeat(32);
    const hashes: string[] = [];
    const reader = () =>
      createSubtensorPinnedStorage({
        rpcUrl: "https://rpc.test",
        fetchImpl: (async (_url, init) => {
          const { method, params } = JSON.parse(String(init?.body));
          assert.equal(method, "state_getRuntimeVersion");
          hashes.push(params[0]);
          if (hashes.length === 1) return Response.json({ result: {} });
          return Response.json({
            result: { specVersion: params[0] === parent ? 508 : 509 },
          });
        }) as typeof fetch,
      });
    const storage = reader();
    await assert.rejects(storage.runtimeSpec(HASH), /Missing runtime spec/);
    assert.equal(await storage.runtimeSpec(HASH), 509);
    assert.equal(await storage.runtimeSpec(HASH), 509);
    assert.equal(await storage.runtimeSpec(parent), 508);
    assert.equal(await storage.runtimeSpec(parent), 508);
    assert.equal(await reader().runtimeSpec(parent), 508);
    assert.deepEqual(hashes, [HASH, HASH, parent, parent]);
  });

  test("the shared pinned reader rejects the recorded null-header failure before state reads", async () => {
    const methods: string[] = [];
    const storage = createSubtensorPinnedStorage({
      rpcUrl: "https://rpc.test",
      fetchImpl: (async (_url, init) => {
        const { method } = JSON.parse(String(init?.body));
        methods.push(method);
        return new Response(
          JSON.stringify({
            result: method === "chain_getBlockHash" ? HASH : null,
          }),
        );
      }) as typeof fetch,
    });
    await assert.rejects(() => storage.pinHead(), ChainBlockUnavailableError);
    assert.deepEqual(methods, ["chain_getBlockHash", "chain_getHeader"]);
  });
});

describe("pinned storage batches", () => {
  const items = { cap: "11".repeat(16), queue: "22".repeat(16) };
  const prefix = "0x658faa385070e074c85bf6b568cf0555";
  const cap = prefix + items.cap;
  const queue = prefix + items.queue;
  function reader(changes: [string, string | null][]) {
    return createSubtensorPinnedStorage({
      rpcUrl: "https://rpc.test",
      fetchImpl: (async (_url, init) => {
        const { method, params } = JSON.parse(String(init?.body));
        assert.equal(method, "state_queryStorageAt");
        assert.equal(params[1], HASH);
        assert.equal(params[0].length, 2);
        return Response.json({ result: [{ block: HASH, changes }] });
      }) as typeof fetch,
    });
  }

  test("one pinned call preserves explicit nulls and keys out of order", async () => {
    const storage = reader([
      [queue, null],
      [cap, "0xa000"],
    ]);
    assert.deepEqual(await storage.readValues(items, HASH), {
      cap: "0xa000",
      queue: null,
    });
  });

  test("a missing, duplicate or substituted key cannot become a default", async () => {
    await assert.rejects(
      reader([[cap, "0xa000"]]).readValues(items, HASH),
      /Incomplete storage response/,
    );
    for (const wrong of [cap, prefix + "33".repeat(16)]) {
      const storage = reader([
        [cap, "0xa000"],
        [wrong, null],
      ]);
      await assert.rejects(storage.readValues(items, HASH), /Unexpected/);
    }
    await assert.rejects(
      reader([[cap + "0000", null]]).readNetuidMap(items.cap, HASH, [0, 256]),
      /Incomplete storage response/,
    );
  });
});

describe("pinned NetworksAdded membership", () => {
  const prefix =
    "0x658faa385070e074c85bf6b568cf05550e30450fc4d507a846032a7fa65d9a43";
  const root = prefix + "0000";
  const other = prefix + "2c01";

  function membership(pages: string[][], changes?: [string, string | null][]) {
    const storage = createSubtensorPinnedStorage({
      rpcUrl: "https://rpc.test",
      fetchImpl: (async (_url, init) => {
        const { method, params } = JSON.parse(String(init?.body));
        assert.equal(params.at(-1), HASH);
        let result;
        if (method === "state_getStorage") result = "0x0100";
        else if (method === "state_getKeysPaged") result = pages.shift();
        else {
          assert.equal(method, "state_queryStorageAt");
          result = [
            {
              block: HASH,
              changes:
                changes ??
                params[0].map((k: string) => [k, k === root ? "0x01" : "0x00"]),
            },
          ];
        }
        return new Response(JSON.stringify({ result }));
      }) as typeof fetch,
    });
    return storage.activeNetuids(HASH);
  }

  test("requires unique keys and a complete set of boolean flags", async () => {
    for (const keys of [
      [root, root],
      [root.slice(0, -1)],
      ["0x" + "00".repeat(34)],
      Array(257).fill(root),
    ]) {
      await assert.rejects(membership([keys]), /NetworksAdded/);
    }
    for (const flags of [
      [[root, null]],
      [[root, "0x0100"]],
      [[other, "0x01"]],
      [
        [root, "0x01"],
        [root, "0x01"],
      ],
      [],
    ] as [string, string | null][][]) {
      await assert.rejects(membership([[root]], flags), /NetworksAdded/);
    }
    await assert.rejects(membership([[]]), /TotalNetworks/);
  });

  test("a full page needs exhaustion, even after enough active keys", async () => {
    const pages = Array.from({ length: 5 }, (_, page) =>
      Array.from(
        { length: 256 },
        (_, i) => prefix + (page * 256 + i).toString(16).padStart(4, "0"),
      ),
    );
    assert.deepEqual(await membership([pages[0]!, []]), [0]);
    await assert.rejects(membership(pages), /exceeded its bound/);
  });
});

describe("bounded complete-sample consistency recovery", () => {
  test("the second unavailable endpoint may recover when the first remains unavailable", async () => {
    const calls: string[] = [];
    const result = await withEmissionFailover(
      { urls: ["a", "b"], waitForRetry: async () => {} },
      async (url) => {
        calls.push(url);
        if (calls.length < 4) throw new ChainBlockUnavailableError("missing");
        return "second complete";
      },
      "sample",
    );
    assert.equal(result, "second complete");
    assert.deepEqual(calls, ["a", "b", "a", "b"]);
  });

  test("tries the whole pool, waits once, and restarts only unavailable endpoints", async () => {
    const calls: string[] = [];
    let waited = 0;
    const result = await withEmissionFailover(
      {
        urls: ["a", "b"],
        waitForRetry: async () => {
          waited++;
        },
      },
      async (url) => {
        calls.push(url);
        if (calls.length === 1) throw new ChainBlockUnavailableError("missing");
        if (url === "b") throw new Error("HTTP 429");
        return "complete";
      },
      "sample",
    );
    assert.equal(result, "complete");
    assert.deepEqual(calls, ["a", "b", "a"]);
    assert.equal(waited, 1);
  });

  test("persistent UnknownBlock is bounded to two attempts per unavailable endpoint", async () => {
    const calls: string[] = [];
    await assert.rejects(
      () =>
        withEmissionFailover(
          { urls: ["a", "b"], waitForRetry: async () => {} },
          async (url) => {
            calls.push(url);
            throw new Error(`state_getStorage: UnknownBlock: ${url}`);
          },
          "sample",
        ),
      /UnknownBlock: b/,
    );
    assert.deepEqual(calls, ["a", "b", "a", "b"]);
  });

  test("a schema error after an unavailable block remains fatal, without another retry", async () => {
    let attempts = 0;
    await assert.rejects(
      () =>
        withEmissionFailover(
          { urls: ["a"], waitForRetry: async () => {} },
          async () => {
            if (++attempts === 1)
              throw new ChainBlockUnavailableError("missing");
            throw new Error("bad schema");
          },
          "sample",
        ),
      /bad schema/,
    );
    assert.equal(attempts, 2);
  });

  test("the production consistency delay is bounded and does not retry immediately", async () => {
    vi.useFakeTimers();
    try {
      let attempts = 0;
      const pending = withEmissionFailover(
        { urls: ["a"] },
        async () => {
          if (++attempts === 1) throw new ChainBlockUnavailableError("missing");
          return "complete";
        },
        "sample",
      );
      await vi.advanceTimersByTimeAsync(499);
      assert.equal(attempts, 1);
      await vi.advanceTimersByTimeAsync(1);
      assert.equal(await pending, "complete");
      assert.equal(attempts, 2);
    } finally {
      vi.useRealTimers();
    }
  });
});
