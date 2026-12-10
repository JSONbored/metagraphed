// What a GraphQL document spends (src/graphql-field-cost.ts), and the handler
// holding a costly one to the data routes' per-client limits.
import assert from "node:assert/strict";
import { parse } from "graphql";
import { describe, test } from "vitest";
import {
  GRAPHQL_FIELD_COST_PATHS,
  graphqlCostUnits,
  graphqlFieldCostUnits,
} from "../src/graphql-field-cost.ts";
import { handleGraphQLRequest, schema } from "../src/graphql.ts";
import {
  DEFAULT_ROUTE_COST_WEIGHT,
  routeCost,
} from "../src/route-cost-weights.ts";

const cost = (query: string) => graphqlCostUnits(parse(query));
const DEEP = routeCost("/api/v1/chain-events").weight;

describe("the priced fields", () => {
  test("every declared field is a root field the schema has", () => {
    const fields = schema.getQueryType()!.getFields();
    for (const name of Object.keys(GRAPHQL_FIELD_COST_PATHS))
      assert.ok(Object.hasOwn(fields, name), `Query.${name} is not a field`);
  });

  test("every declared path is genuinely non-default", () => {
    for (const [name, path] of Object.entries(GRAPHQL_FIELD_COST_PATHS))
      assert.ok(
        routeCost(path).weight > DEFAULT_ROUTE_COST_WEIGHT,
        `${name} -> ${path} prices at the default`,
      );
  });

  test("stake flow is priced as the REST route reading the same window", () => {
    assert.equal(
      graphqlFieldCostUnits("chain_stake_flow"),
      routeCost("/api/v1/chain/stake-flow").weight,
    );
    assert.equal(
      graphqlFieldCostUnits("subnet_stake_flow"),
      routeCost("/api/v1/subnets/7/stake-flow").weight,
    );
    assert.equal(graphqlFieldCostUnits("subnets"), 0);
  });
});

describe("a document's cost", () => {
  test("a document with no priced field costs the default", () => {
    assert.equal(cost("{ __typename }"), DEFAULT_ROUTE_COST_WEIGHT);
    // A nested field sharing a priced root field's name is not that read.
    assert.equal(
      cost("{ subnets { blocks block } }"),
      DEFAULT_ROUTE_COST_WEIGHT,
    );
  });

  test("each selection of a priced root field is charged, aliases included", () => {
    assert.equal(cost("{ chain_stake_flow { window } }"), DEEP);
    assert.equal(
      cost(
        "{ a: chain_stake_flow { window } b: chain_stake_flow { window } " +
          "c: subnet_stake_flow(netuid: 1) { netuid } }",
      ),
      3 * DEEP,
    );
  });

  test("a root selection inside a fragment is still charged", () => {
    assert.equal(
      cost(
        "query { ...Flow } fragment Flow on Query { chain_stake_flow { window } }",
      ),
      DEEP,
    );
    assert.equal(
      cost(
        "query { ... on Query { subnet_stake_flow(netuid: 1) { netuid } } }",
      ),
      DEEP,
    );
    // A fragment naming itself is refused by validation; pricing still ends.
    assert.equal(
      cost(
        "query { ...Loop } fragment Loop on Query { ...Loop blocks { n } }",
      ),
      DEEP,
    );
  });
});

describe("the handler", () => {
  const post = (query: string) =>
    new Request("https://api.metagraph.sh/api/v1/graphql", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "203.0.113.9",
      },
      body: JSON.stringify({ query }),
    });
  const limiterEnv = (success: boolean) => {
    const keys: string[] = [];
    return {
      keys,
      env: {
        DATA_RATE_LIMITER: {
          limit: async ({ key }: { key: string }) => {
            keys.push(key);
            return { success };
          },
        },
      } as unknown as Env,
    };
  };

  test("a costly document over the client's data limit is refused before it runs", async () => {
    const { env, keys } = limiterEnv(false);
    const response = await handleGraphQLRequest(
      post("{ chain_stake_flow { window } }"),
      env,
    );
    assert.equal(response.status, 429);
    assert.equal(
      response.headers.get("x-metagraph-error-code"),
      "graphql_rate_limited",
    );
    const body = (await response.json()) as {
      errors: { extensions: { code: string } }[];
      data?: unknown;
    };
    assert.equal(body.errors[0]!.extensions.code, "graphql_rate_limited");
    assert.equal(body.data, undefined);
    // The client's own data bucket, the one the REST route draws on.
    assert.deepEqual(keys, ["data:203.0.113.9"]);
  });

  test("a document with no priced field never touches the data limiter", async () => {
    const { env, keys } = limiterEnv(false);
    const response = await handleGraphQLRequest(post("{ __typename }"), env);
    assert.equal(response.status, 200);
    assert.deepEqual(keys, []);
  });
});
