// What a GraphQL document spends (src/graphql-field-cost.ts), and the handler
// holding a costly one to the data routes' per-client limits.
import assert from "node:assert/strict";
import { parse } from "graphql";
import { describe, test } from "vitest";
import {
  GRAPHQL_COST_VISIT_BUDGET,
  GRAPHQL_FIELD_COST_PATHS,
  GRAPHQL_METERED_FIELDS,
  graphqlCostUnits,
  graphqlFieldCostUnits,
} from "../src/graphql-field-cost.ts";
import { handleGraphQLRequest, schema } from "../src/graphql.ts";
import { GRAPHQL_MAX_QUERY_BYTES } from "../src/graphql-limits.ts";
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

  test("a metered field is a root field that costs one unit a selection", () => {
    const fields = schema.getQueryType()!.getFields();
    for (const name of GRAPHQL_METERED_FIELDS) {
      assert.ok(Object.hasOwn(fields, name), `Query.${name} is not a field`);
      assert.equal(graphqlFieldCostUnits(name), DEFAULT_ROUTE_COST_WEIGHT);
      assert.ok(!Object.hasOwn(GRAPHQL_FIELD_COST_PATHS, name), name);
    }
    assert.equal(
      cost(
        "{ a: basket_coverage { fund_count } b: basket_coverage { fund_count } }",
      ),
      2,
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
  test("a document with no priced field is not charged", () => {
    assert.equal(cost("{ __typename }"), 0);
    // A nested field sharing a priced root field's name is not that read.
    assert.equal(cost("{ subnets { blocks block } }"), 0);
  });

  test("each selection of a priced root field is charged, aliases included", () => {
    assert.equal(
      cost(
        "{ a: subnet_owner_cut(netuid: 7) { netuid } " +
          "b: subnet_owner_cut(netuid: 74) { netuid } }",
      ),
      2 * DEEP,
    );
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
      cost("query { ...Loop } fragment Loop on Query { ...Loop blocks { n } }"),
      DEEP,
    );
  });

  /** Thirty fragments, each spreading the next twice, the last selecting
   * `leaf`: expanded spread by spread, 2^30 selections. */
  const doubling = (leaf: string) =>
    "query { ...F0 } " +
    Array.from(
      { length: 30 },
      (_, i) => `fragment F${i} on Query { ...F${i + 1} ...F${i + 1} }`,
    ).join(" ") +
    ` fragment F30 on Query { ${leaf} }`;

  test("a doubling fragment chain is priced once per fragment, inside the visit budget", () => {
    // Priced at all (not null) means fewer than GRAPHQL_COST_VISIT_BUDGET
    // selections were visited, where expanding every spread visits 2^30.
    assert.equal(cost(doubling("__schema { queryType { name } }")), 0);
    // Each spread still charges the fragment's whole price.
    assert.equal(cost(doubling("chain_stake_flow { window }")), 2 ** 30 * DEEP);
  });

  test("a document past the visit budget is not priced", () => {
    const wide = Array.from(
      { length: GRAPHQL_COST_VISIT_BUDGET + 1 },
      (_, i) => `a${i}: __typename`,
    ).join(" ");
    assert.equal(cost(`{ ${wide} }`), null);
    assert.equal(cost(`{ ...Wide } fragment Wide on Query { ${wide} }`), null);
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
    const debits: number[] = [];
    return {
      keys,
      debits,
      env: {
        DATA_RATE_LIMITER: {
          limit: async ({ key, cost }: { key: string; cost?: number }) => {
            keys.push(key);
            debits.push(cost ?? 1);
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

  test("a metered field spends the data budget its REST route does", async () => {
    const query = "{ subnet_baskets(netuid: 7) { netuid } }";
    const refused = limiterEnv(false);
    const response = await handleGraphQLRequest(post(query), refused.env);
    assert.equal(response.status, 429);
    const admitted = limiterEnv(true);
    const answered = await handleGraphQLRequest(post(query), admitted.env);
    assert.equal(answered.status, 200);
    assert.deepEqual(admitted.keys, ["data:203.0.113.9"]);
    assert.deepEqual(admitted.debits, [1]);
  });

  test("charges each client once per document while pricing every event selection", async () => {
    const query = `{
      page: chain_events { count }
      again: chain_events(block: 9) { count }
      stats: chain_events_stats { groups }
    }`;
    assert.equal(cost(query), 3 * DEEP);
    const { env, keys, debits } = limiterEnv(true);
    for (const ip of ["203.0.113.9", "203.0.113.10"]) {
      const request = post(query);
      request.headers.set("cf-connecting-ip", ip);
      const response = await handleGraphQLRequest(request, env);
      assert.equal(response.status, 200);
      const result = (await response.json()) as { data?: unknown };
      assert.deepEqual(result.data, {
        page: { count: 0 },
        again: { count: 0 },
        stats: { groups: 0 },
      });
    }
    assert.deepEqual(keys, ["data:203.0.113.9", "data:203.0.113.10"]);
    assert.deepEqual(debits, [3 * DEEP, 3 * DEEP]);
  });

  test("rejects combined event reads over the minute budget before resolution", async () => {
    const { env } = limiterEnv(true);
    const debits: number[] = [];
    Object.assign(env, {
      DATA_RATE_LIMITER: {
        limit: async ({ cost = 1 }: { cost?: number }) => {
          debits.push(cost);
          return { success: cost <= DEEP };
        },
      },
    });
    const res = await handleGraphQLRequest(
      post("{ chain_events { count } chain_events_stats { groups } }"),
      env,
    );
    assert.equal(res.status, 429);
    assert.deepEqual(debits, [2 * DEEP]);
    assert.equal(((await res.json()) as { data?: unknown }).data, undefined);
  });

  test("aliased reads across subnets are charged each, before the store is asked", async () => {
    const { env, debits } = limiterEnv(false);
    let reads = 0;
    const read = async () => {
      reads += 1;
      return null;
    };
    Object.assign(env, {
      SUBNET_SCREEN_STORE: { read },
      ALPHA_POOLS_STORE: {
        pools: read,
        holders: read,
        history: read,
        returns: read,
      },
    });
    const hotkey = "5CS3g6nVJM6ouns8n9buN9CzFf2C1YDHVcVGRcxoirKs2xbV";
    const response = await handleGraphQLRequest(
      post(`{
        a: delegation_returns(hotkey: "${hotkey}") { count }
        b: delegation_returns(netuid: 7) { count }
        c: subnet_screener { total }
      }`),
      env,
    );
    assert.equal(response.status, 429);
    assert.deepEqual(debits, [3 * DEEP]);
    assert.equal(reads, 0);
  });

  test("a document with no priced field never touches the data limiter", async () => {
    const { env, keys } = limiterEnv(false);
    const response = await handleGraphQLRequest(post("{ __typename }"), env);
    assert.equal(response.status, 200);
    assert.deepEqual(keys, []);
  });

  test("a document too wide to price is refused, never run for free", async () => {
    const { env, keys } = limiterEnv(true);
    // One fragment spread past the budget: four bytes a spread keeps the
    // document under the query limit, and an introspection fragment costs
    // nothing against the complexity limit, so only the cost walk refuses.
    const query =
      `{ chain_stake_flow { window } ` +
      `${"...S ".repeat(GRAPHQL_COST_VISIT_BUDGET + 1)}} ` +
      `fragment S on Query { __schema { queryType { name } } }`;
    assert.ok(query.length < GRAPHQL_MAX_QUERY_BYTES);
    const response = await handleGraphQLRequest(post(query), env);
    assert.equal(response.status, 400);
    const body = (await response.json()) as {
      errors: { message: string; extensions: { code: string } }[];
      data?: unknown;
    };
    assert.equal(body.errors[0]!.extensions.code, "COMPLEXITY_LIMIT_EXCEEDED");
    // The cost walk's own refusal, not the complexity rule's.
    assert.match(body.errors[0]!.message, /too complex to price/);
    assert.equal(body.data, undefined);
    assert.deepEqual(keys, []);
  });
});
