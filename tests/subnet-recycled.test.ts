import { parseJsonBody } from "./row-type.ts";
import {
  ErrorEnvelopeSchema,
  successEnvelopeSchema,
} from "../schemas-src/envelope.ts";
import { SubnetRecycledArtifactSchema } from "../schemas-src/routes/subnet-registration-cost.ts";
import assert from "node:assert/strict";
import { beforeEach, describe, test } from "vitest";
import { resetFinalizedPins } from "../src/finalized-storage.ts";
import {
  RECYCLED_KV_TTL,
  RECYCLED_NEGATIVE_KV_TTL,
  RECYCLED_RPC_TIMEOUT_MS,
  loadSubnetRecycled,
  SUBNET_RECYCLED_FIELD_SOURCES,
} from "../src/subnet-recycled.ts";
import { handleRequest } from "../workers/api.ts";
import { mockEnv, type Row } from "./row-type.ts";

function req(path: string) {
  return new Request(`https://api.metagraph.sh${path}`);
}

// Stub globalThis.fetch for one test, restore after — mirrors withFetchStub
// in tests/sudo-key.test.ts / tests/account-balance.test.ts.
function withFetchStub(stub: typeof fetch, fn: () => unknown) {
  const orig = globalThis.fetch;
  globalThis.fetch = stub;
  return Promise.resolve(fn()).finally(() => {
    globalThis.fetch = orig;
  });
}

// Live-confirmed 2026-07-09 against finney (bittensor 10.4.0,
// substrate.create_storage_key("SubtensorModule", "RAORecycledForRegistration",
// [101]) + a raw state_getStorage RPC call, cross-checked against the
// high-level substrate.query(...) value AND the SubtensorModule::
// RAORecycledForRegistrationSet event emitted at the same block/extrinsic —
// see docs/block-explorer-data-model.md's pallet-audit section.
const GOLDEN_NETUID = 101;
const GOLDEN_STORAGE_KEY =
  "0x658faa385070e074c85bf6b568cf05550675ef84d5b014be06eda8faa54a78fb6500";
const GOLDEN_RAW_STORAGE = "0x626ac0f623000000"; // little-endian u64 for 154463660642 rao
const GOLDEN_TAO = 154.463660642;

// #13609: the read is pinned to the finalized head, so a live read is three
// calls -- the finalized hash, its header, then the counter at that hash. A
// stub answers each by method; `storage` is what the counter read returns.
const PIN_HASH = `0x${"cd".repeat(32)}`;
const PIN_NUMBER = 9_645_554;
function pinned(init: RequestInit | undefined, storage: unknown): unknown {
  const { method } = JSON.parse(init!.body as string);
  if (method === "chain_getFinalizedHead") return PIN_HASH;
  if (method === "chain_getHeader")
    return { number: `0x${PIN_NUMBER.toString(16)}` };
  return storage;
}

// Each test's stub answers its own head; a pin held from an earlier test
// would skip the lookup the test is asserting.
beforeEach(() => {
  resetFinalizedPins();
});

describe("loadSubnetRecycled", () => {
  test("decodes the little-endian u64 storage result to TAO (golden value)", async () => {
    const orig = globalThis.fetch;
    let seenKey: string | undefined;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(init!.body as string);
      seenKey = body.params[0];
      return {
        ok: true,
        json: async () => ({
          jsonrpc: "2.0",
          id: 1,
          result: pinned(init, GOLDEN_RAW_STORAGE),
        }),
      };
    }) as unknown as typeof fetch;
    try {
      const data = await loadSubnetRecycled(mockEnv(), GOLDEN_NETUID);
      assert.equal(seenKey, GOLDEN_STORAGE_KEY);
      assert.equal(data.schema_version, 1);
      assert.equal(data.netuid, GOLDEN_NETUID);
      assert.equal(data.recycled_tao, GOLDEN_TAO);
      assert.ok(data.queried_at);
    } finally {
      globalThis.fetch = orig;
    }
  });

  test("reads the counter at the finalized head and publishes that block (#13609)", async () => {
    const seen: { method: string; params: unknown[] }[] = [];
    await withFetchStub(
      (async (_url: unknown, init?: RequestInit) => {
        seen.push(JSON.parse(init!.body as string));
        return {
          ok: true,
          json: async () => ({ result: pinned(init, GOLDEN_RAW_STORAGE) }),
        };
      }) as unknown as typeof fetch,
      async () => {
        const data = await loadSubnetRecycled(mockEnv(), GOLDEN_NETUID);
        assert.deepEqual(
          seen.map((call) => [call.method, call.params]),
          [
            ["chain_getFinalizedHead", []],
            ["chain_getHeader", [PIN_HASH]],
            ["state_getStorage", [GOLDEN_STORAGE_KEY, PIN_HASH]],
          ],
        );
        assert.equal(data.recycled_tao, GOLDEN_TAO);
        assert.equal(data.block_number, PIN_NUMBER);
        assert.equal(data.block_hash, PIN_HASH);
        SubnetRecycledArtifactSchema.parse(data);
      },
    );
  });

  test("a pin that cannot be established serves null, never an unattributed value", async () => {
    const answers: [string, Record<string, unknown>][] = [
      ["no finalized hash", { chain_getFinalizedHead: null }],
      ["a short hash", { chain_getFinalizedHead: "0xabcd" }],
      ["no header", { chain_getHeader: null }],
      ["a non-hex number", { chain_getHeader: { number: "12" } }],
    ];
    for (const [name, override] of answers) {
      const methods: string[] = [];
      await withFetchStub(
        (async (_url: unknown, init?: RequestInit) => {
          const { method } = JSON.parse(init!.body as string);
          methods.push(method);
          return {
            ok: true,
            json: async () => ({
              result:
                method in override
                  ? override[method]
                  : pinned(init, GOLDEN_RAW_STORAGE),
            }),
          };
        }) as unknown as typeof fetch,
        async () => {
          const data = await loadSubnetRecycled(mockEnv(), GOLDEN_NETUID);
          assert.equal(data.recycled_tao, null, name);
          assert.equal(data.block_number, null, name);
          assert.equal(data.block_hash, null, name);
          assert.ok(!methods.includes("state_getStorage"), name);
        },
      );
    }
  });

  test("a failed counter read at a good pin publishes neither value nor block", async () => {
    for (const [name, storageOk, storage] of [
      ["a non-ok storage call", false, GOLDEN_RAW_STORAGE],
      ["a malformed storage result", true, "0xnotvalid"],
    ] as const) {
      await withFetchStub(
        (async (_url: unknown, init?: RequestInit) => {
          const { method } = JSON.parse(init!.body as string);
          return {
            ok: method === "state_getStorage" ? storageOk : true,
            json: async () => ({ result: pinned(init, storage) }),
          };
        }) as unknown as typeof fetch,
        async () => {
          const data = await loadSubnetRecycled(mockEnv(), GOLDEN_NETUID);
          assert.equal(data.recycled_tao, null, name);
          assert.equal(data.block_number, null, name);
          assert.equal(data.block_hash, null, name);
        },
      );
    }
  });

  test("computes the correct storage key suffix for other netuids", async () => {
    const cases: [number, string][] = [
      [1, "0100"],
      [4, "0400"],
      [0, "0000"],
      [65535, "ffff"],
    ];
    for (const [netuid, suffix] of cases) {
      const orig = globalThis.fetch;
      let seenKey: string | undefined;
      globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
        seenKey = JSON.parse(init!.body as string).params[0];
        return {
          ok: true,
          json: async () => ({ result: pinned(init, "0x0000000000000000") }),
        };
      }) as unknown as typeof fetch;
      try {
        await loadSubnetRecycled(mockEnv(), netuid);
        assert.equal(
          seenKey,
          "0x658faa385070e074c85bf6b568cf05550675ef84d5b014be06eda8faa54a78fb" +
            suffix,
          `netuid=${netuid}`,
        );
      } finally {
        globalThis.fetch = orig;
      }
    }
  });

  test("a zero-registration subnet decodes the chain's own zeroed default to a real 0", async () => {
    const orig = globalThis.fetch;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => ({
      ok: true,
      json: async () => ({
        jsonrpc: "2.0",
        id: 1,
        result: pinned(init, "0x0000000000000000"),
      }),
    })) as unknown as typeof fetch;
    try {
      const data = await loadSubnetRecycled(mockEnv(), 999);
      assert.equal(data.recycled_tao, 0);
    } finally {
      globalThis.fetch = orig;
    }
  });

  test("a genuinely unset storage result (raw null) reads as a real 0, not a failure", async () => {
    const orig = globalThis.fetch;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => ({
      ok: true,
      json: async () => ({ jsonrpc: "2.0", id: 1, result: pinned(init, null) }),
    })) as unknown as typeof fetch;
    try {
      const data = await loadSubnetRecycled(mockEnv(), GOLDEN_NETUID);
      assert.equal(data.recycled_tao, 0);
    } finally {
      globalThis.fetch = orig;
    }
  });

  test("recycled_tao is null when the RPC response is not ok", async () => {
    const orig = globalThis.fetch;
    globalThis.fetch = (async () => ({ ok: false })) as unknown as typeof fetch;
    try {
      const data = await loadSubnetRecycled(mockEnv(), GOLDEN_NETUID);
      assert.equal(data.recycled_tao, null);
    } finally {
      globalThis.fetch = orig;
    }
  });

  test("recycled_tao is null when finney RPC times out", async () => {
    const orig = globalThis.fetch;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      assert.ok(init?.signal, "finney fetch must pass AbortSignal.timeout");
      const err = new Error("The operation timed out.");
      err.name = "TimeoutError";
      throw err;
    }) as unknown as typeof fetch;
    try {
      const data = await loadSubnetRecycled(mockEnv(), GOLDEN_NETUID);
      assert.equal(data.recycled_tao, null);
      assert.ok(data.queried_at);
    } finally {
      globalThis.fetch = orig;
    }
  });

  test("recycled_tao is null on a malformed (non-16-hex) storage result", async () => {
    const orig = globalThis.fetch;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => ({
      ok: true,
      json: async () => ({
        jsonrpc: "2.0",
        id: 1,
        result: pinned(init, "0xnotvalid"),
      }),
    })) as unknown as typeof fetch;
    try {
      const data = await loadSubnetRecycled(mockEnv(), GOLDEN_NETUID);
      assert.equal(data.recycled_tao, null);
    } finally {
      globalThis.fetch = orig;
    }
  });

  test("serves from KV cache when present, without hitting RPC", async () => {
    const cached = {
      schema_version: 1,
      netuid: GOLDEN_NETUID,
      recycled_tao: GOLDEN_TAO,
      queried_at: "2026-01-01T00:00:00.000Z",
    };
    const env = {
      METAGRAPH_CONTROL: {
        async get() {
          return cached;
        },
      },
    } as unknown as Env;
    let fetchCalled = false;
    const orig = globalThis.fetch;
    globalThis.fetch = (async () => {
      fetchCalled = true;
      return { ok: false };
    }) as unknown as typeof fetch;
    try {
      const data = await loadSubnetRecycled(env, GOLDEN_NETUID);
      // The cached body verbatim, PLUS provenance (#9104). field_sources is
      // attached outside the cache, so an entry written before it existed
      // still comes back with one rather than serving a full TTL without.
      assert.deepEqual(data, {
        ...cached,
        field_sources: SUBNET_RECYCLED_FIELD_SOURCES,
      });
      assert.equal(fetchCalled, false);
    } finally {
      globalThis.fetch = orig;
    }
  });

  test("rejects out-of-range netuids before KV or RPC work", async () => {
    let kvReads = 0;
    let fetchCalls = 0;
    const env = {
      METAGRAPH_CONTROL: {
        get: async () => {
          kvReads += 1;
          return null;
        },
      },
    } as unknown as Env;

    await withFetchStub(
      (async () => {
        fetchCalls += 1;
        throw new Error("should not fetch");
      }) as unknown as typeof fetch,
      async () => {
        await assert.rejects(
          () => loadSubnetRecycled(env, 65536),
          /0\.\.65535/,
        );
        assert.equal(kvReads, 0);
        assert.equal(fetchCalls, 0);
      },
    );
  });

  test("KV cache key is scoped per netuid", async () => {
    let sawKey: string | undefined;
    const env = {
      METAGRAPH_CONTROL: {
        async get(key: string) {
          sawKey = key;
          return null;
        },
        async put() {},
      },
    } as unknown as Env;
    const orig = globalThis.fetch;
    globalThis.fetch = (async () => ({ ok: false })) as unknown as typeof fetch;
    try {
      await loadSubnetRecycled(env, 42);
      assert.equal(sawKey, "recycled:42:failure:v1");
    } finally {
      globalThis.fetch = orig;
    }
  });

  test("positive-caches a successful RPC result with the 600s TTL", async () => {
    let putKey: string | undefined;
    let putValue: Row | undefined;
    let putOptions: Row | undefined;
    const env = {
      METAGRAPH_CONTROL: {
        async get() {
          return null;
        },
        async put(key: string, value: string, options: Row) {
          putKey = key;
          putValue = JSON.parse(value);
          putOptions = options;
        },
      },
    } as unknown as Env;
    const orig = globalThis.fetch;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => ({
      ok: true,
      json: async () => ({
        jsonrpc: "2.0",
        id: 1,
        result: pinned(init, GOLDEN_RAW_STORAGE),
      }),
    })) as unknown as typeof fetch;
    try {
      await loadSubnetRecycled(env, GOLDEN_NETUID);
      assert.equal(putKey, `recycled:${GOLDEN_NETUID}`);
      assert.equal(putValue!.recycled_tao, GOLDEN_TAO);
      assert.equal(putOptions!.expirationTtl, RECYCLED_KV_TTL);
      assert.equal(RECYCLED_KV_TTL, 600);
    } finally {
      globalThis.fetch = orig;
    }
  });

  test("negative-caches RPC failures with the short TTL", async () => {
    let putOptions;
    const env = {
      METAGRAPH_CONTROL: {
        async get() {
          return null;
        },
        async put(_key: string, _value: string, options: Row) {
          putOptions = options;
        },
      },
    } as unknown as Env;
    const orig = globalThis.fetch;
    globalThis.fetch = (async () => ({ ok: false })) as unknown as typeof fetch;
    try {
      await loadSubnetRecycled(env, GOLDEN_NETUID);
      assert.equal(
        putOptions!.expirationTtl,
        Math.max(60, RECYCLED_NEGATIVE_KV_TTL),
      );
    } finally {
      globalThis.fetch = orig;
    }
  });

  test("passes AbortSignal.timeout to the finney fetch", async () => {
    let seenSignal: AbortSignal | undefined;
    const orig = globalThis.fetch;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      seenSignal = init?.signal as AbortSignal | undefined;
      return {
        ok: true,
        json: async () => ({
          jsonrpc: "2.0",
          id: 1,
          result: pinned(init, GOLDEN_RAW_STORAGE),
        }),
      };
    }) as unknown as typeof fetch;
    try {
      await loadSubnetRecycled(mockEnv(), GOLDEN_NETUID);
      assert.ok(seenSignal);
      assert.equal(typeof seenSignal!.aborted, "boolean");
      assert.equal(RECYCLED_RPC_TIMEOUT_MS, 5000);
    } finally {
      globalThis.fetch = orig;
    }
  });

  test("is safe without KV or a working fetch binding (no throw)", async () => {
    const orig = globalThis.fetch;
    globalThis.fetch = (async () => {
      throw new Error("network down");
    }) as unknown as typeof fetch;
    try {
      const data = await loadSubnetRecycled(mockEnv(), GOLDEN_NETUID);
      assert.equal(data.recycled_tao, null);
      assert.equal(data.schema_version, 1);
    } finally {
      globalThis.fetch = orig;
    }
  });

  test("a KV write failure is non-fatal", async () => {
    const env = {
      METAGRAPH_CONTROL: {
        async get() {
          return null;
        },
        async put() {
          throw new Error("KV down");
        },
      },
    } as unknown as Env;
    const orig = globalThis.fetch;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => ({
      ok: true,
      json: async () => ({ result: pinned(init, GOLDEN_RAW_STORAGE) }),
    })) as unknown as typeof fetch;
    try {
      const data = await loadSubnetRecycled(env, GOLDEN_NETUID);
      assert.equal(data.recycled_tao, GOLDEN_TAO);
    } finally {
      globalThis.fetch = orig;
    }
  });

  test("a KV read failure falls through to the live RPC", async () => {
    const env = {
      METAGRAPH_CONTROL: {
        async get() {
          throw new Error("KV down");
        },
        async put() {},
      },
    } as unknown as Env;
    const orig = globalThis.fetch;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => ({
      ok: true,
      json: async () => ({ result: pinned(init, GOLDEN_RAW_STORAGE) }),
    })) as unknown as typeof fetch;
    try {
      const data = await loadSubnetRecycled(env, GOLDEN_NETUID);
      assert.equal(data.recycled_tao, GOLDEN_TAO);
    } finally {
      globalThis.fetch = orig;
    }
  });
});

describe("GET /api/v1/subnets/{netuid}/recycled via the Worker", () => {
  test("returns the decoded recycled TAO total for a successful RPC read", async () => {
    await withFetchStub(
      (async (_url: unknown, init?: RequestInit) => ({
        ok: true,
        json: async () => ({
          jsonrpc: "2.0",
          id: 1,
          result: pinned(init, GOLDEN_RAW_STORAGE),
        }),
      })) as unknown as typeof fetch,
      async () => {
        const res = await handleRequest(
          req(`/api/v1/subnets/${GOLDEN_NETUID}/recycled`),
          {} as unknown as Env,
          {},
        );
        assert.equal(res.status, 200);
        const body = await parseJsonBody(
          res,
          successEnvelopeSchema(SubnetRecycledArtifactSchema),
        );
        assert.equal(body.ok, true);
        assert.equal(body.data.schema_version, 1);
        assert.equal(body.data.netuid, GOLDEN_NETUID);
        assert.equal(body.data.recycled_tao, GOLDEN_TAO);
        assert.ok(body.data.queried_at);
        assert.ok(res.headers.get("etag"));
        assert.ok(res.headers.get("x-metagraph-contract-version"));
      },
    );
  });

  test("returns 200 with recycled_tao:null on RPC failure (never 404/500)", async () => {
    await withFetchStub(
      (async () => ({ ok: false })) as unknown as typeof fetch,
      async () => {
        const res = await handleRequest(
          req(`/api/v1/subnets/${GOLDEN_NETUID}/recycled`),
          {} as unknown as Env,
          {},
        );
        assert.equal(res.status, 200);
        const body = await parseJsonBody(
          res,
          successEnvelopeSchema(SubnetRecycledArtifactSchema),
        );
        assert.equal(body.data.recycled_tao, null);
      },
    );
  });

  test("rejects out-of-range u16 netuids before rate limiting or RPC fetch", async () => {
    let limiterCalls = 0;
    let fetchCalls = 0;
    const env = {
      RPC_RATE_LIMITER: {
        limit: async () => {
          limiterCalls += 1;
          return { success: true };
        },
      },
    } as unknown as Env;

    await withFetchStub(
      (async () => {
        fetchCalls += 1;
        throw new Error("should not fetch");
      }) as unknown as typeof fetch,
      async () => {
        const res = await handleRequest(
          req("/api/v1/subnets/65536/recycled"),
          env as unknown as Env,
          {},
        );
        assert.equal(res.status, 400);
        const body = await parseJsonBody(res, ErrorEnvelopeSchema);
        assert.equal(body.ok, false);
        assert.equal(body.error.code, "invalid_netuid");
        assert.match(body.error.message, /0\.\.65535/);
        assert.equal(limiterCalls, 0);
        assert.equal(fetchCalls, 0);
      },
    );
  });

  test("accepts the maximum u16 netuid", async () => {
    let rpcStorageKey: string | undefined;
    await withFetchStub(
      (async (_url: unknown, init?: RequestInit) => {
        const body = JSON.parse(init!.body as string);
        rpcStorageKey = body.params[0];
        return {
          ok: true,
          json: async () => ({ result: pinned(init, GOLDEN_RAW_STORAGE) }),
        };
      }) as unknown as typeof fetch,
      async () => {
        const res = await handleRequest(
          req("/api/v1/subnets/65535/recycled"),
          {} as unknown as Env,
          {},
        );
        assert.equal(res.status, 200);
        const body = await parseJsonBody(
          res,
          successEnvelopeSchema(SubnetRecycledArtifactSchema),
        );
        assert.equal(body.data.netuid, 65535);
        assert.ok(rpcStorageKey!.endsWith("ffff"));
      },
    );
  });

  test("testnet serves its own chain state, from the testnet RPC", async () => {
    // Previously asserted 404 as a "mainnet-only live RPC route". That was a
    // property of our hardcoded endpoint, not of the chain — testnet exposes
    // the same storage item at the same twox128 address under the same runtime
    // (spec 441). #8700 points the read at the requested network; the endpoint
    // it actually reads is the assertion that matters, since a wrong one would
    // still return 200 with the other chain's numbers.
    const seen: string[] = [];
    await withFetchStub(
      (async (url: unknown, init?: RequestInit) => {
        seen.push(String(url));
        return {
          ok: true,
          json: async () => ({
            jsonrpc: "2.0",
            id: 1,
            result: pinned(init, null),
          }),
        };
      }) as unknown as typeof fetch,
      async () => {
        const res = await handleRequest(
          req(`/api/v1/testnet/subnets/${GOLDEN_NETUID}/recycled`),
          mockEnv() as unknown as Env,
          {},
        );
        assert.equal(res.status, 200);
        assert.ok(seen.length > 0, "no RPC call was made");
        for (const url of seen) {
          assert.ok(
            url.startsWith("https://test.finney.opentensor.ai"),
            `testnet request read from ${url}`,
          );
        }
      },
    );
  });

  test("applies per-client RPC rate limiting", async () => {
    let limiterKey: string | undefined;
    let fetchCalls = 0;
    const env = {
      RPC_RATE_LIMITER: {
        limit: async ({ key }: { key: string }) => {
          limiterKey = key;
          return { success: false };
        },
      },
    } as unknown as Env;
    await withFetchStub(
      (async () => {
        fetchCalls += 1;
        throw new Error("should not fetch");
      }) as unknown as typeof fetch,
      async () => {
        const res = await handleRequest(
          new Request(
            `https://api.metagraph.sh/api/v1/subnets/${GOLDEN_NETUID}/recycled`,
            { headers: { "cf-connecting-ip": "203.0.113.9" } },
          ),
          env as unknown as Env,
          {},
        );
        assert.equal(res.status, 429);
        assert.equal(limiterKey!, `recycled:203.0.113.9`);
        assert.equal(fetchCalls, 0);
        assert.equal(res.headers.get("x-ratelimit-limit"), "100");
        assert.equal(res.headers.get("retry-after"), "60");
      },
    );
  });

  test("proceeds to the live RPC when the rate limiter allows the request", async () => {
    const env = {
      RPC_RATE_LIMITER: {
        limit: async () => ({ success: true }),
      },
    } as unknown as Env;
    await withFetchStub(
      (async (_url: unknown, init?: RequestInit) => ({
        ok: true,
        json: async () => ({ result: pinned(init, GOLDEN_RAW_STORAGE) }),
      })) as unknown as typeof fetch,
      async () => {
        const res = await handleRequest(
          req(`/api/v1/subnets/${GOLDEN_NETUID}/recycled`),
          env as unknown as Env,
          {},
        );
        assert.equal(res.status, 200);
        const body = await parseJsonBody(
          res,
          successEnvelopeSchema(SubnetRecycledArtifactSchema),
        );
        assert.equal(body.data.recycled_tao, GOLDEN_TAO);
      },
    );
  });
});
