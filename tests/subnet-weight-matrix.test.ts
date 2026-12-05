// The subnet weight-matrix serving family: the pure builder and its bounds,
// the published schema it answers in, the REST handler and route, and the
// GraphQL and MCP mirrors. The store is the similarity card's, held by
// tests/subnet-weight-similarity.test.ts.
import assert from "node:assert/strict";
import { describe, test } from "vitest";
import {
  buildSubnetWeightMatrix,
  WEIGHT_MATRIX_TOP_TARGETS,
} from "../src/subnet-weight-matrix.ts";
import {
  WEIGHT_VECTOR_ROW_CAP,
  type WeightVectorRow,
} from "../src/subnet-weight-similarity-store.ts";
import { SubnetWeightMatrixArtifactSchema } from "../schemas-src/routes/subnet-weight-matrix.ts";
import { handleSubnetWeightMatrix } from "../workers/request-handlers/entities.ts";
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

// Three well-formed setters and two malformed rows:
//   uid 1 weights itself 2, uid 2 3 and uid 3 5 (total 10)
//   uid 2 weights uid 3 1, uid 4 1 and uid 5 2 (total 4, no self-weight)
//   uid 4's weights sum to zero
//   uid 5's targets and weights differ in length; uid 1.5 is no UID
const FIXTURE = [
  vector(
    1,
    [
      [1, 2],
      [2, 3],
      [3, 5],
    ],
    "hk1",
  ),
  vector(2, [
    [3, 1],
    [4, 1],
    [5, 2],
  ]),
  vector(4, [
    [4, 0],
    [1, 0],
  ]),
  { uid: 5, hotkey: "hk5", targets: [1, 2], weights: [1] },
  vector(1.5, [[3, 1]]),
];

describe("buildSubnetWeightMatrix", () => {
  test("no read is the decline: null counts, never zero, and no vector", () => {
    for (const card of [
      buildSubnetWeightMatrix(null, 7),
      buildSubnetWeightMatrix(null, 7, { setter: 1 }),
    ]) {
      assert.deepEqual(card, {
        schema_version: 1,
        netuid: 7,
        mechanism: 0,
        observed_at: null,
        setter_count: null,
        target_count: null,
        truncated: false,
        setters: [],
        received: [],
        vector: null,
      });
    }
  });

  test("an observed subnet with no weights is a measured zero", () => {
    const card = buildSubnetWeightMatrix(read([]), 7);
    assert.equal(card.setter_count, 0);
    assert.equal(card.target_count, 0);
    assert.equal(card.observed_at, OBSERVED_ISO);
    assert.deepEqual(card.setters, []);
    assert.deepEqual(card.received, []);
  });

  test("shares, self_share, max_share and entropy, hand-computed", () => {
    const card = buildSubnetWeightMatrix(read(FIXTURE), 7);
    // The two malformed rows are skipped, not thrown on.
    assert.equal(card.setter_count, 3);
    assert.equal(card.target_count, 4);
    assert.equal(card.truncated, false);
    assert.equal(card.vector, null);
    assert.deepEqual(card.setters, [
      {
        uid: 1,
        hotkey: "hk1",
        target_count: 2,
        // 2 / 10 on its own UID; 0.2 + 0.5 + 0.3 = 1.
        self_share: 0.2,
        max_share: 0.5,
        // -(5/8 ln 5/8 + 3/8 ln 3/8) / ln 2.
        entropy: 0.954434,
        top_targets: [
          { uid: 3, share: 0.5 },
          { uid: 2, share: 0.3 },
        ],
      },
      {
        uid: 2,
        hotkey: null,
        target_count: 3,
        self_share: null,
        max_share: 0.5,
        // -(2 * 1/4 ln 1/4 + 1/2 ln 1/2) / ln 3.
        entropy: 0.946395,
        // Equal shares on 3 and 4 are broken by UID.
        top_targets: [
          { uid: 5, share: 0.5 },
          { uid: 3, share: 0.25 },
          { uid: 4, share: 0.25 },
        ],
      },
      {
        // A zero sum has no proportions: listed, with no shares.
        uid: 4,
        hotkey: null,
        target_count: 0,
        self_share: null,
        max_share: null,
        entropy: null,
        top_targets: [],
      },
    ]);
  });

  test("one non-self target has a share of 1 and no entropy", () => {
    const card = buildSubnetWeightMatrix(read([vector(0, [[9, 65535]])]), 7);
    const [setter] = card.setters;
    assert.equal(setter?.max_share, 1);
    assert.equal(setter?.entropy, null);
    assert.equal(setter?.self_share, null);
    assert.equal(setter?.target_count, 1);
  });

  test("a non-integer target or weight, or no vector at all, makes the row malformed", () => {
    const card = buildSubnetWeightMatrix(
      read([
        vector(0, [[1.5, 1]]),
        vector(1, [[2, 0.5]]),
        vector(2, [[3, -1]]),
        vector(3, [[4, 1]]),
        // A repeated UID keeps the first row.
        vector(3, [[5, 1]]),
        {
          uid: 6,
          hotkey: null,
          targets: null,
          weights: [],
        } as unknown as WeightVectorRow,
      ]),
      7,
    );
    assert.equal(card.setter_count, 1);
    assert.deepEqual(
      card.received.map((r) => r.uid),
      [4],
    );
  });

  test("received: self-weights excluded, largest share_sum first, ties by UID", () => {
    const card = buildSubnetWeightMatrix(read(FIXTURE), 7);
    // uid 1 is weighted only by itself, so it receives nothing.
    assert.deepEqual(card.received, [
      {
        uid: 3,
        setter_count: 2,
        share_sum: 0.75,
        mean_share: 0.25,
        max_share: 0.5,
      },
      {
        uid: 5,
        setter_count: 1,
        share_sum: 0.5,
        mean_share: 0.166667,
        max_share: 0.5,
      },
      {
        uid: 2,
        setter_count: 1,
        share_sum: 0.3,
        mean_share: 0.1,
        max_share: 0.3,
      },
      {
        uid: 4,
        setter_count: 1,
        share_sum: 0.25,
        mean_share: 0.083333,
        max_share: 0.25,
      },
    ]);

    const tied = buildSubnetWeightMatrix(
      read([
        // Most of uid 0's weight is on itself; none of it reaches received.
        vector(0, [
          [0, 98],
          [7, 1],
          [6, 1],
        ]),
        vector(1, [
          [6, 1],
          [7, 1],
          [0, 2],
        ]),
      ]),
      7,
    );
    assert.deepEqual(tied.received, [
      {
        uid: 0,
        setter_count: 1,
        share_sum: 0.5,
        mean_share: 0.25,
        max_share: 0.5,
      },
      {
        uid: 6,
        setter_count: 2,
        share_sum: 0.26,
        mean_share: 0.13,
        max_share: 0.25,
      },
      {
        uid: 7,
        setter_count: 2,
        share_sum: 0.26,
        mean_share: 0.13,
        max_share: 0.25,
      },
    ]);
    assert.equal(tied.target_count, 3);
    assert.equal(tied.setters[0]?.self_share, 0.98);
  });

  test("top_targets holds the 10 largest shares, ties by UID", () => {
    const pairs: Array<[number, number]> = [];
    for (let target = 1; target <= 11; target += 1) pairs.push([target, 5]);
    pairs.push([12, 9]);
    const [setter] = buildSubnetWeightMatrix(
      read([vector(0, pairs)]),
      7,
    ).setters;
    assert.equal(WEIGHT_MATRIX_TOP_TARGETS, 10);
    assert.equal(setter?.target_count, 12);
    assert.equal(setter?.top_targets.length, WEIGHT_MATRIX_TOP_TARGETS);
    assert.deepEqual(
      setter?.top_targets.map((t) => t.uid),
      [12, 1, 2, 3, 4, 5, 6, 7, 8, 9],
    );
    // 9 / 64 and 5 / 64.
    assert.equal(setter?.top_targets[0]?.share, 0.140625);
    assert.equal(setter?.top_targets[1]?.share, 0.078125);
    assert.equal(setter?.max_share, 0.140625);
    assert.equal(setter?.entropy, 0.992708);
  });

  test("a read past WEIGHT_VECTOR_ROW_CAP is truncated to the first CAP rows", () => {
    const rows = (count: number) =>
      Array.from({ length: count }, (_, uid) => vector(uid, [[0, 1]]));
    const capped = buildSubnetWeightMatrix(
      read(rows(WEIGHT_VECTOR_ROW_CAP + 1)),
      7,
      { setter: WEIGHT_VECTOR_ROW_CAP },
    );
    assert.equal(capped.truncated, true);
    assert.equal(capped.setter_count, WEIGHT_VECTOR_ROW_CAP);
    assert.equal(capped.setters.at(-1)?.uid, WEIGHT_VECTOR_ROW_CAP - 1);
    // The row past the cap is not read, so it has no vector either.
    assert.equal(capped.vector, null);
    // uid 0 weights itself; every other setter gives it its whole weight.
    assert.deepEqual(capped.received, [
      {
        uid: 0,
        setter_count: WEIGHT_VECTOR_ROW_CAP - 1,
        share_sum: WEIGHT_VECTOR_ROW_CAP - 1,
        mean_share: 0.996094,
        max_share: 1,
      },
    ]);

    const whole = buildSubnetWeightMatrix(read(rows(WEIGHT_VECTOR_ROW_CAP)), 7);
    assert.equal(whole.truncated, false);
    assert.equal(whole.setter_count, WEIGHT_VECTOR_ROW_CAP);
  });

  test("the setter filter: the whole vector with its self-weight flagged, or null", () => {
    const found = buildSubnetWeightMatrix(read(FIXTURE), 7, { setter: 1 });
    assert.deepEqual(found.vector, {
      setter_uid: 1,
      hotkey: "hk1",
      targets: [
        { uid: 1, weight: 2, share: 0.2, self: true },
        { uid: 2, weight: 3, share: 0.3, self: false },
        { uid: 3, weight: 5, share: 0.5, self: false },
      ],
    });
    // The matrix itself is unchanged by the filter.
    assert.deepEqual(
      found.setters,
      buildSubnetWeightMatrix(read(FIXTURE), 7).setters,
    );
    // A zero-sum setter has a vector with nothing in it.
    assert.deepEqual(
      buildSubnetWeightMatrix(read(FIXTURE), 7, { setter: 4 }).vector,
      { setter_uid: 4, hotkey: null, targets: [] },
    );
    // A UID with no row, or only a malformed one, has none.
    for (const setter of [9, 5, null]) {
      assert.equal(
        buildSubnetWeightMatrix(read(FIXTURE), 7, { setter }).vector,
        null,
      );
    }
  });

  test("the published schema parses every shape the builder answers", () => {
    for (const card of [
      buildSubnetWeightMatrix(null, 7),
      buildSubnetWeightMatrix(read([]), 7),
      buildSubnetWeightMatrix(read(FIXTURE), 7),
      buildSubnetWeightMatrix(read(FIXTURE), 7, { setter: 1 }),
      buildSubnetWeightMatrix(read(FIXTURE), 7, { setter: 4 }),
    ]) {
      assert.deepEqual(SubnetWeightMatrixArtifactSchema.parse(card), card);
    }
  });

  test("the schema refuses a field it does not declare", () => {
    const card = buildSubnetWeightMatrix(read(FIXTURE), 7);
    assert.equal(
      SubnetWeightMatrixArtifactSchema.safeParse({ ...card, extra: 1 }).success,
      false,
    );
  });
});

const boundEnv = () => ({
  ...createLocalArtifactEnv(),
  SUBNET_WEIGHT_VECTORS_STORE: { vectors: async () => read(FIXTURE) },
});

describe("handleSubnetWeightMatrix", () => {
  test("no bound store is the schema-stable decline", async () => {
    const url = "https://api.metagraph.sh/api/v1/subnets/64/weight-matrix";
    const res = await handleSubnetWeightMatrix(
      new Request(url),
      {} as unknown as Env,
      64,
      new URL(url),
    );
    assert.equal(res.status, 200);
    const body = (await res.json()) as Row;
    const data = body.data as Row;
    assert.equal(data.setter_count, null);
    assert.equal(data.netuid, 64);
    assert.equal(
      (body.meta as Row).artifact_path,
      "/metagraph/subnets/64/weight-matrix.json",
    );
  });

  test("a bound store serves the matrix and the asked-for vector", async () => {
    const url =
      "https://api.metagraph.sh/api/v1/subnets/64/weight-matrix?setter=1";
    const res = await handleSubnetWeightMatrix(
      new Request(url),
      boundEnv() as unknown as Env,
      64,
      new URL(url),
    );
    const data = ((await res.json()) as Row).data as Row;
    assert.equal(data.setter_count, 3);
    assert.equal(data.observed_at, OBSERVED_ISO);
    assert.equal((data.vector as Row).setter_uid, 1);
  });
});

describe("the /subnets/{netuid}/weight-matrix route through the router", () => {
  const ctx = {
    waitUntil() {},
    passThroughOnException() {},
  } as unknown as ExecutionContext;
  const get = (path: string) =>
    handleRequest(
      new Request(`https://api.metagraph.sh${path}`),
      {} as unknown as Env,
      ctx,
    );

  test("dispatches to the handler (decline body on an unbound store)", async () => {
    const res = await get("/api/v1/subnets/64/weight-matrix?setter=3");
    assert.equal(res.status, 200);
    const data = ((await res.json()) as Row).data as Row;
    assert.equal(data.setter_count, null);
    assert.equal(data.vector, null);
  });

  test("testnet has no variant (state.weights has no network column)", async () => {
    const res = await get("/api/v1/testnet/subnets/64/weight-matrix");
    assert.equal(res.status, 404);
  });

  test("a setter outside u16, or not an integer, is invalid_query", async () => {
    for (const setter of ["65536", "-1", "abc", "1.5"]) {
      const res = await get(
        `/api/v1/subnets/64/weight-matrix?setter=${setter}`,
      );
      assert.equal(res.status, 400, setter);
      assert.equal(
        res.headers.get("x-metagraph-error-code"),
        "invalid_query",
        setter,
      );
    }
  });

  test("a parameter the route does not declare is refused", async () => {
    const res = await get("/api/v1/subnets/64/weight-matrix?window=7d");
    assert.equal(res.status, 400);
  });
});

describe("the GraphQL and MCP mirrors", () => {
  test("subnet_weight_matrix resolves the decline and a reading", async () => {
    const withSetter =
      "{ subnet_weight_matrix(netuid: 7, setter: 1) { netuid setter_count target_count received { uid share_sum } vector { setter_uid targets { uid weight self } } } }";
    const run = async (env: unknown, query = withSetter) => {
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
    assert.deepEqual((declined.data as Row).subnet_weight_matrix, {
      netuid: 7,
      setter_count: null,
      target_count: null,
      received: [],
      vector: null,
    });
    const served = (await run(boundEnv())).data as Row;
    assert.deepEqual(served.subnet_weight_matrix, {
      netuid: 7,
      setter_count: 3,
      target_count: 4,
      received: [
        { uid: 3, share_sum: 0.75 },
        { uid: 5, share_sum: 0.5 },
        { uid: 2, share_sum: 0.3 },
        { uid: 4, share_sum: 0.25 },
      ],
      vector: {
        setter_uid: 1,
        targets: [
          { uid: 1, weight: 2, self: true },
          { uid: 2, weight: 3, self: false },
          { uid: 3, weight: 5, self: false },
        ],
      },
    });
    // Without a setter the same reading carries no vector.
    const bare = (
      await run(
        boundEnv(),
        "{ subnet_weight_matrix(netuid: 7) { setter_count vector { setter_uid } } }",
      )
    ).data as Row;
    assert.deepEqual(bare.subnet_weight_matrix, {
      setter_count: 3,
      vector: null,
    });
  });

  test("get_subnet_weight_matrix answers the same reading and refuses a bad setter", async () => {
    const call = async (args: Row) => {
      const res = await handleMcpRequest(
        new Request("https://api.metagraph.sh/mcp", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "get_subnet_weight_matrix", arguments: args },
          }),
        }),
        boundEnv() as never,
        { waitUntil() {}, passThroughOnException() {} } as never,
      );
      return ((await res.json()) as Row).result as Row;
    };
    const served = (await call({ netuid: 7, setter: 2 }))
      .structuredContent as Row;
    assert.equal(served.setter_count, 3);
    assert.equal((served.vector as Row).setter_uid, 2);
    const plain = (await call({ netuid: 7 })).structuredContent as Row;
    assert.equal(plain.vector, null);
    for (const setter of [65536, -1, "x"]) {
      const refused = await call({ netuid: 7, setter });
      assert.equal(refused.isError, true);
      assert.equal(
        ((refused.structuredContent as Row).error as Row).code,
        "invalid_params",
      );
    }
  });
});
