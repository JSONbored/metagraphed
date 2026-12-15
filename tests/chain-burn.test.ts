// The cross-subnet registration-cost ranking (src/chain-burn.ts, #9399).
//
// The decoding is the risky part, and it fails SILENTLY when it fails: a wrong storage
// key returns null for every netuid, which reads as "burn is unset chain-wide" rather
// than as a bug. So the key derivation is asserted against values verified against the
// live chain, not just against the code's own assumptions.
import assert from "node:assert/strict";
import { describe, test } from "vitest";
import {
  buildChainBurn,
  loadChainBurn,
  netuidFromBurnKey,
  CHAIN_BURN_KV_TTL,
  CHAIN_BURN_NEGATIVE_KV_TTL,
} from "../src/chain-burn.ts";
import { ChainBurnArtifactSchema } from "../schemas-src/routes/subnet-registration-cost.ts";
import { handleGraphQLRequest } from "../src/graphql.ts";
import { MCP_TOOLS } from "../src/mcp-server.ts";
import { handleRequest } from "../workers/api.ts";
import { handleChainBurn } from "../workers/request-handlers/entities.ts";
import { createLocalArtifactEnv } from "../scripts/lib.ts";
import { parseJsonBody } from "./row-type.ts";
import {
  ErrorEnvelopeSchema,
  successEnvelopeSchema,
} from "../schemas-src/envelope.ts";

const responseSchema = successEnvelopeSchema(ChainBurnArtifactSchema);

// twox128("SubtensorModule") ++ twox128("Burn"), verified against the live chain.
const PREFIX =
  "0x658faa385070e074c85bf6b568cf055501be1755d08418802946bca51b686325";

/** A netuid's Burn storage key, built the way the chain lays them out. */
function key(netuid: number): string {
  const lo = (netuid % 256).toString(16).padStart(2, "0");
  const hi = Math.floor(netuid / 256)
    .toString(16)
    .padStart(2, "0");
  return PREFIX + lo + hi;
}

/** A u64 rao value as the little-endian hex the RPC returns. */
function rao(value: bigint): string {
  const bytes: string[] = [];
  let v = value;
  for (let i = 0; i < 8; i += 1) {
    bytes.push(
      Number(v & 0xffn)
        .toString(16)
        .padStart(2, "0"),
    );
    v >>= 8n;
  }
  return "0x" + bytes.join("");
}

const AT = "2026-08-04T13:00:00.000Z";

describe("netuidFromBurnKey", () => {
  test("round-trips the netuids the chain actually uses", () => {
    // Identity hasher: the key IS the netuid, little-endian u16. 76 and 92 are the
    // two cheapest real subnets; 128 crosses the byte boundary.
    for (const netuid of [0, 1, 64, 76, 92, 128, 129, 255, 256, 65535]) {
      assert.equal(netuidFromBurnKey(key(netuid)), netuid, `netuid ${netuid}`);
    }
  });

  test("refuses a key that is not ours rather than decoding noise", () => {
    for (const bad of [
      null,
      42,
      "0xdeadbeef",
      PREFIX, // no netuid suffix
      PREFIX + "0", // half a byte
      PREFIX + "0000ff", // too long
      PREFIX + "zzzz", // not hex
    ]) {
      assert.equal(netuidFromBurnKey(bad), null, String(bad).slice(0, 24));
    }
  });
});

describe("buildChainBurn", () => {
  // The real shape, from the live read on 2026-08-04.
  const CHANGES = [
    [key(0), rao(500_000n)],
    [key(76), rao(0n)],
    [key(92), rao(100_000n)],
    [key(122), rao(999_999_999n)],
  ];

  test("ranks cheapest-first and reports the spread", () => {
    const card = buildChainBurn(CHANGES, 129, { queriedAt: AT });
    assert.deepEqual(
      (card.subnets as Array<{ netuid: number }>).map((s) => s.netuid),
      [76, 92, 0, 122],
    );
    assert.equal(card.cheapest_burn_tao, 0);
    assert.equal(card.dearest_burn_tao, 0.999999999);
    assert.equal(card.read_count, 4);
  });

  test("a genuine zero burn is INCLUDED, not dropped", () => {
    // netuid 76 really is 0 on chain, and it is the cheapest registration on the
    // network -- exactly what someone sorting this list is looking for. Treating a
    // zero value as "absent" would hide the best answer.
    const card = buildChainBurn(CHANGES, 129, { queriedAt: AT });
    const zero = (card.subnets as Array<Record<string, unknown>>).find(
      (s) => s.netuid === 76,
    );
    assert.deepEqual(zero, { netuid: 76, burn_tao: 0 });
  });

  test("a netuid that does not exist is omitted, not published as free", () => {
    const card = buildChainBurn(
      [...CHANGES, [key(900), null], [key(901), undefined]],
      129,
      { queriedAt: AT },
    );
    assert.equal(card.read_count, 4);
    assert.ok(
      !(card.subnets as Array<{ netuid: number }>).some((s) => s.netuid > 500),
    );
  });

  test("subnet_count and read_count stay separate, so a partial read shows", () => {
    // The chain says 129 exist; we read 4. Collapsing these into one number would
    // present a truncated read as a complete answer.
    const card = buildChainBurn(CHANGES, 129, { queriedAt: AT });
    assert.equal(card.subnet_count, 129);
    assert.equal(card.read_count, 4);
    assert.notEqual(card.subnet_count, card.read_count);
  });

  test("the median is a real element, not an interpolation", () => {
    const card = buildChainBurn(CHANGES, 129, { queriedAt: AT });
    const values = (card.subnets as Array<{ burn_tao: number }>).map(
      (s) => s.burn_tao,
    );
    assert.ok(values.includes(card.median_burn_tao as number));
  });

  test("a failed read is an empty ranking with nulls, never zeroes", () => {
    // 0 is a legitimate burn, so a zeroed summary would be indistinguishable from a
    // network where everything is free.
    for (const empty of [null, undefined, [], "nonsense"]) {
      const card = buildChainBurn(empty, null, { queriedAt: AT });
      assert.deepEqual(card.subnets, []);
      assert.equal(card.read_count, 0);
      assert.equal(card.cheapest_burn_tao, null);
      assert.equal(card.dearest_burn_tao, null);
      assert.equal(card.median_burn_tao, null);
      assert.equal(card.subnet_count, null);
    }
  });

  test("malformed entries are skipped rather than decoded as garbage", () => {
    const card = buildChainBurn(
      [
        [key(1), rao(500_000n)],
        ["not-a-key", rao(1n)],
        [key(2), "0xshort"],
        [key(3)],
        "not-an-entry",
      ],
      129,
      { queriedAt: AT },
    );
    assert.deepEqual(card.subnets, [{ netuid: 1, burn_tao: 0.0005 }]);
  });

  test("rao converts without float drift at the top of the range", () => {
    const card = buildChainBurn([[key(1), rao(999_999_999n)]], 1, {
      queriedAt: AT,
    });
    assert.equal(
      (card.subnets as Array<{ burn_tao: number }>)[0].burn_tao,
      0.999999999,
    );
  });

  test("the card satisfies its published schema", () => {
    const card = {
      ...buildChainBurn(CHANGES, 129, { queriedAt: AT }),
      field_sources: {
        burn_tao: { kind: "measured", storage: "SubtensorModule.Burn" },
      },
    };
    const parsed = ChainBurnArtifactSchema.safeParse(card);
    assert.equal(
      parsed.success,
      true,
      parsed.success ? "" : JSON.stringify(parsed.error.issues),
    );
  });
});

const hash = "0x" + "12".repeat(32);
const membership = PREFIX.slice(0, 34) + "0e30450fc4d507a846032a7fa65d9a43";

function rpcStub(
  {
    total,
    changes,
    active = [0, 1],
    inactive = [],
    seen = [],
  }: {
    total?: string | null;
    changes?: unknown;
    active?: number[];
    inactive?: number[];
    seen?: string[];
  },
  calls: Array<{ method: string; params: unknown }> = [],
) {
  const keys = [...active, ...inactive].map(
    (id) => membership + key(id).slice(-4),
  );
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    seen.push(String(url));
    const { method, params, id } = JSON.parse(String(init.body));
    calls.push({ method, params });
    function answer() {
      if (method === "chain_getFinalizedHead") return hash;
      if (method === "chain_getHeader") return { number: "0x100" };
      if (method === "state_getStorage") return total ?? null;
      if (method === "state_getKeysPaged") return keys;
      if (method === "state_queryStorageAt") {
        if (params[0][0].startsWith(membership)) {
          return [
            {
              block: hash,
              changes: keys.map((k, i) => [
                k,
                i < active.length ? "0x01" : "0x00",
              ]),
            },
          ];
        }
        return [{ block: hash, changes }];
      }
      throw new Error(method);
    }
    const result = answer();
    return {
      ok: true,
      status: 200,
      json: async () => ({ jsonrpc: "2.0", id, result }),
    } as unknown as Response;
  }) as unknown as typeof fetch;
  return calls;
}

describe("loadChainBurn", () => {
  test("uses one batched price read pinned to the finalized membership", async () => {
    const active = Array.from({ length: 140 }, (_, i) => i);
    const calls = rpcStub({
      active,
      total: "0x8c00",
      changes: [[key(139), rao(500_000n)]],
    });
    const card = await loadChainBurn({} as never);
    assert.equal(calls[0].method, "chain_getFinalizedHead");
    for (const call of calls.slice(1)) {
      assert.equal((call.params as unknown[]).at(-1), hash);
    }
    const batches = calls.filter((c) => c.method === "state_queryStorageAt");
    assert.equal(batches.length, 2);
    assert.deepEqual(batches[1].params, [active.map(key), hash]);
    assert.equal(card.block_number, 256);
    assert.equal(card.block_hash, hash);
    assert.equal(card.subnet_count, 140);
    assert.equal(card.read_count, 1);
    assert.deepEqual(card.subnets, [{ netuid: 139, burn_tao: 0.0005 }]);
  });

  test("omits a retired slot and includes a high sparse ID", async () => {
    const calls = rpcStub({
      total: "0x0200",
      active: [0, 256],
      inactive: [1],
      changes: [
        [key(0), null],
        [key(256), rao(0n)],
      ],
    });
    const card = await loadChainBurn({} as never);
    assert.deepEqual(calls.at(-1)?.params, [[key(0), key(256)], hash]);
    assert.equal(card.subnet_count, 2);
    assert.deepEqual(card.subnets, [{ netuid: 256, burn_tao: 0 }]);
  });

  test("unexpected or repeated prices cannot enter the ranking", async () => {
    for (const other of [1, 2]) {
      rpcStub({
        total: "0x0200",
        changes: [
          [key(1), rao(1n)],
          [key(other), rao(2n)],
        ],
      });
      const card = await loadChainBurn({} as never);
      assert.equal(card.subnet_count, 2);
      assert.equal(card.read_count, 0);
    }
  });

  test("an RPC failure yields the empty card rather than throwing", async () => {
    globalThis.fetch = (async () => {
      throw new Error("upstream down");
    }) as unknown as typeof fetch;
    const card = await loadChainBurn({} as never);
    assert.equal(card.read_count, 0);
    assert.equal(card.cheapest_burn_tao, null);
    assert.equal(card.block_number, null);
    assert.equal(card.block_hash, null);
    assert.ok(card.field_sources, "provenance is still attached");
  });

  test("a served card is cached, and an empty one only briefly", async () => {
    // An empty read is indistinguishable from a broken upstream, so it must not
    // occupy the cache for the full TTL and mask a recovery.
    for (const [changes, expected] of [
      [[[key(1), rao(1n)]], CHAIN_BURN_KV_TTL],
      [[], CHAIN_BURN_NEGATIVE_KV_TTL],
    ] as const) {
      const puts: Array<{ ttl?: number }> = [];
      rpcStub({ total: "0x0200", changes });
      const env = {
        METAGRAPH_CONTROL: {
          get: async () => null,
          put: async (
            _k: string,
            _v: string,
            opts: { expirationTtl?: number },
          ) => {
            puts.push({ ttl: opts?.expirationTtl });
          },
        },
      };
      await loadChainBurn(env as never);
      assert.equal(puts[0]?.ttl, Math.max(60, expected));
    }
  });

  test("a cached card is served without touching the chain", async () => {
    const calls: Array<{ method: string; params: unknown }> = [];
    rpcStub({ total: "0x0200", changes: [] }, calls);
    const env = {
      METAGRAPH_CONTROL: {
        get: async () => ({ schema_version: 1, read_count: 7, subnets: [] }),
        put: async () => {},
      },
    };
    const card = await loadChainBurn(env as never);
    assert.equal(card.read_count, 7);
    assert.equal(card.block_number, undefined);
    assert.equal(card.block_hash, undefined);
    assert.equal(calls.length, 0, "no RPC when the cache answers");
    assert.ok(
      card.field_sources,
      "provenance is attached outside the cache blob",
    );
  });

  test("a throwing KV read falls through to the chain rather than failing", async () => {
    rpcStub({ total: "0x0200", changes: [[key(1), rao(500_000n)]] });
    const env = {
      METAGRAPH_CONTROL: {
        get: async () => {
          throw new Error("kv down");
        },
        put: async () => {},
      },
    };
    const card = await loadChainBurn(env as never);
    assert.equal(card.read_count, 1);
  });
});

describe("loadChainBurn — the edges of the chain read", () => {
  function stub(handler: (method: string, params: unknown) => unknown) {
    globalThis.fetch = (async (_u: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      const out = handler(body.method, body.params);
      if (out === "NOT_OK") {
        return {
          ok: false,
          status: 502,
          json: async () => ({}),
        } as unknown as Response;
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ jsonrpc: "2.0", id: 1, result: out }),
      } as unknown as Response;
    }) as unknown as typeof fetch;
  }

  test("an unreadable or impossible count never becomes a range", async () => {
    for (const total of [null, "0x", "0xzz", "0xdeadbeef00", "0xffff"]) {
      const calls = rpcStub({ total, changes: [[key(0), rao(1n)]] });
      const card = await loadChainBurn({} as never);
      assert.equal(card.subnet_count, null);
      assert.equal(card.read_count, 0);
      assert.ok(calls.length <= 5);
    }
  });

  test("a non-2xx RPC response is a failed read, not an empty network", async () => {
    stub(() => "NOT_OK");
    const card = await loadChainBurn({} as never);
    assert.equal(card.read_count, 0);
    assert.equal(card.cheapest_burn_tao, null);
  });

  test("a response that is not the expected envelope degrades cleanly", async () => {
    for (const shape of [null, "nonsense", [], [{}], [{ changes: "nope" }]]) {
      rpcStub({ total: "0x0200", changes: shape });
      const card = await loadChainBurn({} as never);
      assert.equal(card.read_count, 0, JSON.stringify(shape));
    }
  });

  test("equal burns tie-break on netuid, so the order is stable", () => {
    // Most subnets sit at the same floor price, so without a deterministic tiebreak
    // the ranking would reshuffle between reads for no reason.
    const card = buildChainBurn(
      [
        [key(9), rao(500_000n)],
        [key(2), rao(500_000n)],
        [key(5), rao(500_000n)],
      ],
      3,
      { queriedAt: AT },
    );
    assert.deepEqual(
      (card.subnets as Array<{ netuid: number }>).map((s) => s.netuid),
      [2, 5, 9],
    );
  });
});

describe("GET /api/v1/chain/burn — through the Worker router", () => {
  function chainStub(seen: string[] = []) {
    rpcStub({
      seen,
      total: "0x0200",
      changes: [
        [key(1), rao(500_000n)],
        [key(0), rao(0n)],
      ],
    });
    return seen;
  }

  async function get(path: string) {
    chainStub();
    const res = await handleRequest(
      new Request(`https://api.metagraph.sh${path}`),
      createLocalArtifactEnv() as never,
      { waitUntil() {}, passThroughOnException() {} } as never,
    );
    return { res, body: await parseJsonBody(res, responseSchema) };
  }

  test("serves the ranked card", async () => {
    const { res, body } = await get("/api/v1/chain/burn");
    assert.equal(res.status, 200);
    const data = body.data;
    assert.equal(data.block_number, 256);
    assert.equal(data.block_hash, hash);
    assert.equal(data.subnet_count, 2);
    assert.deepEqual(data.subnets, [
      { netuid: 0, burn_tao: 0 },
      { netuid: 1, burn_tao: 0.0005 },
    ]);
    assert.ok(data.field_sources);
  });

  test("GraphQL and MCP keep the finalized observation on a cached ranking", async () => {
    const { body } = await get("/api/v1/chain/burn");
    const env = {
      ...createLocalArtifactEnv(),
      METAGRAPH_CONTROL: { get: async () => body.data },
    };
    const tool = MCP_TOOLS.find((t) => t.name === "get_chain_burn")!;
    assert.deepEqual(await tool.handler({}, { env } as never), body.data);
    const response = await handleGraphQLRequest(
      new Request("https://api.metagraph.sh/api/v1/graphql", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          query: "{ chain_burn { block_number block_hash queried_at } }",
        }),
      }),
      env as never,
    );
    assert.deepEqual(await response.json(), {
      data: {
        chain_burn: {
          block_number: 256,
          block_hash: hash,
          queried_at: body.data.queried_at,
        },
      },
    });
  });

  test("the /{network}/ prefixed form reaches the same route", async () => {
    // The contract auto-publishes /api/v1/{network}/chain/burn alongside the bare
    // path, and resolveNetworkPrefix strips the segment before dispatch -- so an
    // exact-path match serves both. Asserted rather than assumed, because the
    // alternative is a documented route that 404s.
    const { res, body } = await get("/api/v1/testnet/chain/burn");
    assert.equal(res.status, 200);
    assert.equal(body.data.subnet_count, 2);
  });

  test("the prefixed form reads the network's OWN chain, not mainnet's", async () => {
    // Testnet runs its own registration auction; serving finney's prices under a
    // testnet path would be a confident wrong answer about what registration costs.
    const seen: string[] = [];
    chainStub(seen);
    await handleRequest(
      new Request("https://api.metagraph.sh/api/v1/testnet/chain/burn"),
      createLocalArtifactEnv() as never,
      { waitUntil() {}, passThroughOnException() {} } as never,
    );
    assert.ok(seen.length > 0, "the chain was read");
    assert.ok(
      seen.every((u) => u.includes("test")),
      `testnet path read ${seen[0]}`,
    );
  });
});

describe("the live-read rate limit", () => {
  // A cross-subnet read is 130 derived keys in one call, so it is the cheapest way
  // for a client to hammer an upstream we do not own. Both surfaces refuse rather
  // than forward, and both must SAY so rather than answering an empty ranking --
  // a 200 with read_count 0 would be indistinguishable from a network with no
  // subnets.
  function limiter(allow: boolean) {
    return {
      RPC_RATE_LIMITER: { limit: async () => ({ success: allow }) },
      METAGRAPH_CONTROL: { get: async () => null, put: async () => {} },
    };
  }

  test("REST answers 429 with a retry hint, not an empty card", async () => {
    const res = await handleChainBurn(
      new Request("https://api.metagraph.sh/api/v1/chain/burn"),
      limiter(false) as never,
    );
    assert.equal(res.status, 429);
    assert.ok(
      res.headers.get("retry-after"),
      "a refusal must say when to come back",
    );
    const body = await parseJsonBody(res, ErrorEnvelopeSchema);
    assert.equal(body.error.code, "burn_rate_limited");
  });

  test("REST serves normally when the limiter allows it", async () => {
    rpcStub({ total: "0x0200", changes: [[key(1), rao(500_000n)]] });
    const res = await handleChainBurn(
      new Request("https://api.metagraph.sh/api/v1/chain/burn"),
      limiter(true) as never,
    );
    assert.equal(res.status, 200);
    const body = await parseJsonBody(res, responseSchema);
    assert.equal(body.data.read_count, 1);
  });
});
