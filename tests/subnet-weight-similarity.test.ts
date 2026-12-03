// The subnet weight-similarity serving family (#9391): the pure builder and
// its bounds, the native store seam, the state-schema store, and the REST
// handler and route. The GraphQL and MCP mirrors share the builder and are
// held by the registry and parity gates.
import assert from "node:assert/strict";
import { describe, test } from "vitest";
import {
  buildSubnetWeightSimilarity,
  loadSubnetWeightVectors,
  NEAR_IDENTICAL_COSINE,
  WEIGHT_SIMILARITY_TOP_PAIRS,
} from "../src/subnet-weight-similarity.ts";
import {
  selectedSubnetWeightVectorsStore,
  WEIGHT_VECTOR_ROW_CAP,
  type WeightVectorRow,
} from "../src/subnet-weight-similarity-store.ts";
import { createStateWeightVectorsStore } from "../src/db/state-weight-vectors.ts";
import { encodeAccountId32 } from "../src/ss58.ts";
import { handleSubnetWeightSimilarity } from "../workers/request-handlers/entities.ts";
import { handleRequest } from "../workers/api.ts";
import { handleGraphQLRequest } from "../src/graphql.ts";
import { handleMcpRequest } from "../src/mcp-server.ts";
import { createLocalArtifactEnv } from "../scripts/lib.ts";
import type { Row } from "./row-type.ts";

const OBSERVED_MS = 1_764_633_600_000;
const OBSERVED_ISO = new Date(OBSERVED_MS).toISOString();

function vector(
  uid: number,
  pairs: Array<[number, number]>,
  hotkey: string | null = null,
): WeightVectorRow {
  return {
    uid,
    hotkey,
    targets: pairs.map(([target]) => target),
    weights: pairs.map(([, weight]) => weight),
  };
}

const read = (rows: WeightVectorRow[]) => ({ observed_ms: OBSERVED_MS, rows });

describe("buildSubnetWeightSimilarity", () => {
  test("no read is the decline: null counts, never zero", () => {
    const card = buildSubnetWeightSimilarity(null, 7);
    assert.equal(card.validator_count, null);
    assert.equal(card.pair_count, null);
    assert.equal(card.excluded_count, null);
    assert.equal(card.summary, null);
    assert.equal(card.captured_at, null);
    assert.deepEqual(card.pairs, []);
    assert.deepEqual(card.validators, []);
    assert.equal(card.netuid, 7);
    assert.equal(card.mechanism, 0);
  });

  test("an observed subnet with no weights is a measured zero", () => {
    const card = buildSubnetWeightSimilarity(read([]), 7);
    assert.equal(card.validator_count, 0);
    assert.equal(card.pair_count, 0);
    assert.equal(card.summary, null);
    assert.equal(card.captured_at, OBSERVED_ISO);
  });

  test("the cosine of each pair, highest first, with the summary", () => {
    // 1 and 2 point the same way at different scales: cosine 1. 3 is
    // orthogonal to both: cosine 0.
    const card = buildSubnetWeightSimilarity(
      read([
        vector(1, [
          [10, 3],
          [11, 4],
        ]),
        vector(2, [
          [10, 30],
          [11, 40],
        ]),
        vector(3, [[12, 5]]),
      ]),
      7,
    );
    assert.equal(card.validator_count, 3);
    assert.equal(card.pair_count, 3);
    assert.deepEqual(card.pairs, [
      { uid_a: 1, hotkey_a: null, uid_b: 2, hotkey_b: null, cosine: 1 },
      { uid_a: 1, hotkey_a: null, uid_b: 3, hotkey_b: null, cosine: 0 },
      { uid_a: 2, hotkey_a: null, uid_b: 3, hotkey_b: null, cosine: 0 },
    ]);
    assert.deepEqual(card.summary, {
      mean_cosine: 0.333333,
      median_cosine: 0,
      near_identical_pairs: 1,
      near_identical_share: 0.333333,
    });
    const validators = card.validators as Row[];
    assert.deepEqual(
      validators.map((v) => [v.uid, v.nearest_uid, v.nearest_cosine]),
      [
        [1, 2, 1],
        [2, 1, 1],
        [3, 1, 0],
      ],
    );
    assert.equal(validators[0].target_count, 2);
  });

  test("a partial overlap is the real cosine, rounded to six places", () => {
    // a = (1, 1, 0), b = (0, 1, 1): dot 1, norms sqrt(2) each -> 0.5.
    const card = buildSubnetWeightSimilarity(
      read([
        vector(1, [
          [10, 1],
          [11, 1],
        ]),
        vector(2, [
          [11, 1],
          [12, 1],
        ]),
      ]),
      7,
    );
    assert.equal((card.pairs as Row[])[0].cosine, 0.5);
  });

  test("self-weight is dropped; a vector with nothing else is excluded", () => {
    const card = buildSubnetWeightSimilarity(
      read([
        // Without the self-weight on 1, these two are identical.
        vector(1, [
          [1, 60000],
          [10, 5],
        ]),
        vector(2, [
          [2, 1],
          [10, 9],
        ]),
        // Only a self-weight and a zero: no direction to compare.
        vector(3, [
          [3, 65535],
          [10, 0],
        ]),
      ]),
      7,
    );
    assert.equal(card.validator_count, 2);
    assert.equal(card.excluded_count, 1);
    assert.equal((card.pairs as Row[])[0].cosine, 1);
  });

  test("non-integer targets and non-positive or non-finite weights are dropped; duplicates sum", () => {
    const card = buildSubnetWeightSimilarity(
      read([
        {
          uid: 1,
          hotkey: null,
          targets: [10, 10, 1.5, 11, 12],
          weights: [1, 2, 9, Number.NaN, -4],
        },
        vector(2, [[10, 3]]),
      ]),
      7,
    );
    // uid 1 reduces to (10: 3), identical to uid 2.
    assert.equal((card.validators as Row[])[0].target_count, 1);
    assert.equal((card.pairs as Row[])[0].cosine, 1);
  });

  test("hotkeys ride through to the pairs and the nearest neighbour", () => {
    const card = buildSubnetWeightSimilarity(
      read([vector(1, [[10, 1]], "5A"), vector(2, [[10, 1]], "5B")]),
      7,
    );
    assert.deepEqual((card.pairs as Row[])[0], {
      uid_a: 1,
      hotkey_a: "5A",
      uid_b: 2,
      hotkey_b: "5B",
      cosine: 1,
    });
    assert.equal((card.validators as Row[])[0].nearest_hotkey, "5B");
  });

  test("one validator has no pair and no nearest neighbour", () => {
    const card = buildSubnetWeightSimilarity(read([vector(1, [[10, 1]])]), 7);
    assert.equal(card.validator_count, 1);
    assert.equal(card.pair_count, 0);
    assert.equal(card.summary, null);
    assert.deepEqual(card.validators, [
      {
        uid: 1,
        hotkey: null,
        target_count: 1,
        nearest_uid: null,
        nearest_hotkey: null,
        nearest_cosine: null,
      },
    ]);
  });

  test("bounded: at most the row cap is compared, and the pairs list is capped", () => {
    const rows = Array.from({ length: WEIGHT_VECTOR_ROW_CAP + 1 }, (_, uid) =>
      vector(uid, [
        [1000, 1],
        [1001 + (uid % 3), 1],
      ]),
    );
    const card = buildSubnetWeightSimilarity(read(rows), 7);
    assert.equal(card.truncated, true);
    assert.equal(card.validator_count, WEIGHT_VECTOR_ROW_CAP);
    assert.equal(
      card.pair_count,
      (WEIGHT_VECTOR_ROW_CAP * (WEIGHT_VECTOR_ROW_CAP - 1)) / 2,
    );
    const pairs = card.pairs as Row[];
    assert.equal(pairs.length, WEIGHT_SIMILARITY_TOP_PAIRS);
    // Ties on the cosine keep UID order.
    assert.deepEqual([pairs[0].uid_a, pairs[0].uid_b], [0, 3]);
    assert.ok(
      (card.validators as Row[]).every(
        (v) => (v.uid as number) < WEIGHT_VECTOR_ROW_CAP,
      ),
    );
    const summary = card.summary as Row;
    assert.equal(summary.near_identical_pairs, 10_795);
    assert.equal(card.near_identical_threshold, NEAR_IDENTICAL_COSINE);
  });

  test("an untruncated read says so", () => {
    const card = buildSubnetWeightSimilarity(
      read([vector(1, [[10, 1]]), vector(2, [[10, 1]])]),
      7,
    );
    assert.equal(card.truncated, false);
  });
});

describe("selectedSubnetWeightVectorsStore / loadSubnetWeightVectors", () => {
  test("an absent store is the decline", async () => {
    assert.equal(selectedSubnetWeightVectorsStore({}), null);
    assert.equal(selectedSubnetWeightVectorsStore(null), null);
    assert.equal(await loadSubnetWeightVectors({}, 7), null);
  });

  test("a bound store answers through the loader", async () => {
    const env = {
      SUBNET_WEIGHT_VECTORS_STORE: {
        vectors: async (netuid: number) => read([vector(netuid, [[10, 1]])]),
      },
    };
    assert.deepEqual(
      await loadSubnetWeightVectors(env, 3),
      read([vector(3, [[10, 1]])]),
    );
  });

  test("a failed read is the decline, not a thrown request", async () => {
    const env = {
      SUBNET_WEIGHT_VECTORS_STORE: {
        vectors: async () => {
          throw new Error("down");
        },
      },
    };
    assert.equal(await loadSubnetWeightVectors(env, 3), null);
  });

  test("a misshapen store is a configuration error", () => {
    for (const store of [{}, null, "store"]) {
      assert.throws(
        () =>
          selectedSubnetWeightVectorsStore({
            SUBNET_WEIGHT_VECTORS_STORE: store,
          }),
        /Invalid native subnet weight vectors store/,
      );
    }
    assert.equal(selectedSubnetWeightVectorsStore("env"), null);
  });
});

describe("createStateWeightVectorsStore", () => {
  const HOTKEY_HEX = "01".repeat(32);

  function fakeState(observed: boolean, rows: Row[]) {
    const calls: Array<{ text: string; values?: unknown[] }> = [];
    return {
      calls,
      query: async <T>(text: string, values?: unknown[]) => {
        calls.push({ text, values });
        if (text.includes("FROM observations"))
          return (observed ? [{ ms: String(OBSERVED_MS) }] : []) as T[];
        return rows as T[];
      },
    };
  }

  test("before the weights family is observed it answers null", async () => {
    const state = fakeState(false, []);
    assert.equal(await createStateWeightVectorsStore(state).vectors(7), null);
    assert.equal(state.calls.length, 1);
    assert.deepEqual(state.calls[0].values, ["weights"]);
  });

  test("one bounded read of the current mechanism-0 rows, hotkeys as SS58", async () => {
    const state = fakeState(true, [
      { uid: 4, hotkey: HOTKEY_HEX, targets: [1, 2], weights: [3, 4] },
      { uid: 5, hotkey: null, targets: null, weights: null },
    ]);
    const result = await createStateWeightVectorsStore(state).vectors(7);
    assert.deepEqual(result, {
      observed_ms: OBSERVED_MS,
      rows: [
        {
          uid: 4,
          hotkey: encodeAccountId32(
            Uint8Array.from(Buffer.from(HOTKEY_HEX, "hex")),
          ),
          targets: [1, 2],
          weights: [3, 4],
        },
        { uid: 5, hotkey: null, targets: [], weights: [] },
      ],
    });
    const select = state.calls[1];
    assert.deepEqual(select.values, [7]);
    assert.match(select.text, /w\.netuid_index = \? AND w\.valid_to IS NULL/);
    assert.match(select.text, /r\.valid_to IS NULL/);
    assert.match(
      select.text,
      new RegExp(`LIMIT ${WEIGHT_VECTOR_ROW_CAP + 1}$`),
    );
  });

  test("a netuid outside u16 is refused before any read", async () => {
    const state = fakeState(true, []);
    for (const netuid of [-1, 65536, 1.5, Number.NaN]) {
      await assert.rejects(
        createStateWeightVectorsStore(state).vectors(netuid),
        /Invalid native subnet weight vectors identity/,
      );
    }
    assert.equal(state.calls.length, 0);
  });
});

describe("handleSubnetWeightSimilarity", () => {
  test("no bound store is the schema-stable decline", async () => {
    const res = await handleSubnetWeightSimilarity(
      new Request(
        "https://api.metagraph.sh/api/v1/subnets/64/weights/similarity",
      ),
      {} as unknown as Env,
      64,
    );
    assert.equal(res.status, 200);
    const body = (await res.json()) as Row;
    const data = body.data as Row;
    assert.equal(data.validator_count, null);
    assert.equal(data.netuid, 64);
    assert.equal(
      (body.meta as Row).artifact_path,
      "/metagraph/subnets/64/weights/similarity.json",
    );
  });

  test("a bound store serves the reading", async () => {
    const env = {
      SUBNET_WEIGHT_VECTORS_STORE: {
        vectors: async () => read([vector(1, [[10, 1]]), vector(2, [[10, 2]])]),
      },
    };
    const res = await handleSubnetWeightSimilarity(
      new Request(
        "https://api.metagraph.sh/api/v1/subnets/64/weights/similarity",
      ),
      env as unknown as Env,
      64,
    );
    const data = ((await res.json()) as Row).data as Row;
    assert.equal(data.validator_count, 2);
    assert.equal(data.captured_at, OBSERVED_ISO);
    assert.equal((data.pairs as Row[])[0].cosine, 1);
  });
});

describe("the /subnets/{netuid}/weights/similarity route through the router", () => {
  const ctx = {
    waitUntil() {},
    passThroughOnException() {},
  } as unknown as ExecutionContext;

  test("dispatches to the handler (decline body on an unbound store)", async () => {
    const res = await handleRequest(
      new Request(
        "https://api.metagraph.sh/api/v1/subnets/64/weights/similarity",
      ),
      {} as unknown as Env,
      ctx,
    );
    assert.equal(res.status, 200);
    const body = (await res.json()) as Row;
    assert.equal((body.data as Row).validator_count, null);
  });

  test("testnet has no variant (state.weights has no network column)", async () => {
    const res = await handleRequest(
      new Request(
        "https://api.metagraph.sh/api/v1/testnet/subnets/64/weights/similarity",
      ),
      {} as unknown as Env,
      ctx,
    );
    assert.equal(res.status, 404);
  });

  test("rejects a query parameter: the card takes none", async () => {
    const res = await handleRequest(
      new Request(
        "https://api.metagraph.sh/api/v1/subnets/64/weights/similarity?window=7d",
      ),
      {} as unknown as Env,
      ctx,
    );
    assert.equal(res.status, 400);
  });
});

describe("the GraphQL and MCP mirrors", () => {
  const boundEnv = () => ({
    ...createLocalArtifactEnv(),
    SUBNET_WEIGHT_VECTORS_STORE: {
      vectors: async () => read([vector(1, [[10, 1]]), vector(2, [[10, 2]])]),
    },
  });

  test("subnet_weight_similarity resolves the decline and a reading", async () => {
    const query =
      "{ subnet_weight_similarity(netuid: 7) { netuid validator_count pair_count summary { mean_cosine } pairs { uid_a uid_b cosine } } }";
    const run = async (env: unknown) => {
      const res = await handleGraphQLRequest(
        new Request("https://api.metagraph.sh/api/v1/graphql", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ query }),
        }),
        env as Env,
      );
      return (await res.json()) as Row;
    };
    const declined = await run({});
    assert.equal(declined.errors, undefined);
    assert.deepEqual((declined.data as Row).subnet_weight_similarity, {
      netuid: 7,
      validator_count: null,
      pair_count: null,
      summary: null,
      pairs: [],
    });
    const served = (await run(boundEnv())).data as Row;
    assert.deepEqual(served.subnet_weight_similarity, {
      netuid: 7,
      validator_count: 2,
      pair_count: 1,
      summary: { mean_cosine: 1 },
      pairs: [{ uid_a: 1, uid_b: 2, cosine: 1 }],
    });
  });

  test("get_subnet_weight_similarity answers the same reading", async () => {
    const res = await handleMcpRequest(
      new Request("https://api.metagraph.sh/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "get_subnet_weight_similarity",
            arguments: { netuid: 7 },
          },
        }),
      }),
      boundEnv() as never,
      { waitUntil() {}, passThroughOnException() {} } as never,
    );
    const body = (await res.json()) as Row;
    const data = (body.result as Row).structuredContent as Row;
    assert.equal(data.validator_count, 2);
    assert.equal((data.pairs as Row[])[0].cosine, 1);
  });
});
