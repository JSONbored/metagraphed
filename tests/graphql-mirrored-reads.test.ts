// The GraphQL mirrors #14194 added answer what their REST routes answer.
//
// Both sides are asked over the same environment and compared, so a resolver
// that read another store, dropped a decline or invented a default shows up as
// a difference rather than as a well-formed empty card.
import assert from "node:assert/strict";
import { afterEach, describe, test } from "vitest";
import { FIELD_COMPLEXITY, handleGraphQLRequest } from "../src/graphql.ts";
import { graphqlFieldCostUnits } from "../src/graphql-field-cost.ts";
import { handleMcpRequest, MCP_TOOLS } from "../src/mcp-server.ts";
import { SUBNET_INSIDER_DAILY_TABLES } from "../src/read-store-tables.ts";
import { routeCost } from "../src/route-cost-weights.ts";
import { feedSources, handleRequest } from "../workers/api.ts";
import {
  EMBED_DIMENSIONS,
  withAiCapabilities,
} from "./helpers/ai-capabilities.ts";
import { mockEnv, type Row } from "./row-type.ts";

const HOTKEY = "5F4tQyWrhfGVcNhoqeiNsR6KjD4wMZ2kfhLj4oHYuyHbZAc3";
const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

async function gql(
  query: string,
  env: Env = mockEnv(),
  sources?: Parameters<typeof handleGraphQLRequest>[3],
): Promise<Row> {
  const res = await handleGraphQLRequest(
    new Request("https://api.metagraph.sh/api/v1/graphql", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "cf-connecting-ip": "203.0.113.9",
      },
      body: JSON.stringify({ query }),
    }),
    env,
    undefined,
    sources,
  );
  return (await res.json()) as Row;
}

async function rest(path: string, env: Env = mockEnv()): Promise<Row> {
  const res = await handleRequest(
    new Request(`https://api.metagraph.sh${path}`),
    env,
    {},
  );
  assert.equal(res.status, 200, path);
  return ((await res.json()) as Row).data as Row;
}

const errorCode = (body: Row) => body.errors?.[0]?.extensions?.code;

/** Artifact reads from exactly this map; anything else is missing. */
function artifactEnv(
  artifacts: Record<string, unknown>,
  bindings: Record<string, unknown> = {},
): Env {
  return mockEnv({
    ASSETS: {
      async fetch(request: Request) {
        const { pathname } = new URL(request.url);
        return pathname in artifacts
          ? Response.json(artifacts[pathname])
          : new Response("{}", { status: 404 });
      },
    },
    METAGRAPH_ARCHIVE: {
      async get(key: string) {
        const path = `/metagraph/${String(key).replace(/^latest\//, "")}`;
        return path in artifacts ? { json: async () => artifacts[path] } : null;
      },
    },
    ...bindings,
  });
}

describe("each mirror declines with its route's own card", () => {
  const cases: [field: string, args: string, path: string, select: string][] = [
    [
      "subnet_baskets",
      "(netuid: 7)",
      "/api/v1/subnets/7/baskets",
      "schema_version netuid held_count target_count holdings_block",
    ],
    [
      "basket_returns",
      "",
      "/api/v1/chain/baskets/returns",
      "schema_version rank_by fund_count ranked_count",
    ],
    [
      "basket_returns",
      "(block_start: 9700000, block_end: 9740000)",
      "/api/v1/chain/baskets/returns?block_start=9700000&block_end=9740000",
      "schema_version rank_by fund_count ranked_count",
    ],
    [
      "basket_coverage",
      "",
      "/api/v1/chain/baskets/coverage",
      "schema_version fund_count gap_threshold_blocks",
    ],
    [
      "validator_basket_history",
      `(hotkey: "${HOTKEY}")`,
      `/api/v1/validators/${HOTKEY}/basket/history`,
      "schema_version hotkey point_count",
    ],
    [
      "subnet_insider_score",
      "(netuid: 7)",
      "/api/v1/subnets/7/insider-score",
      "schema_version netuid method score band withheld_reason cannot_see",
    ],
    [
      "subnet_insider_score_history",
      "(netuid: 7)",
      "/api/v1/subnets/7/insider-score/history",
      "schema_version netuid method window point_count captured_from",
    ],
    [
      "chain_insider_scores",
      "",
      "/api/v1/chain/insider-scores",
      "schema_version method subnet_count scored_count day",
    ],
    [
      "subnet_insider_signals",
      "(netuid: 7)",
      "/api/v1/subnets/7/insider-signals",
      "schema_version netuid signal_count owner_coldkey cannot_see",
    ],
    [
      "chain_concentration_subnets",
      '(lens: "stake", limit: 3)',
      "/api/v1/chain/concentration/subnets?lens=stake&limit=3",
      "schema_version lens sort order limit subnet_count returned",
    ],
    [
      "networks",
      "",
      "/api/v1/networks",
      "schema_version default_network path_form network_count",
    ],
  ];
  test.each(cases)("%s%s", async (field, args, path, select) => {
    const body = await gql(`{ ${field}${args} { ${select} } }`);
    assert.equal(body.errors, undefined);
    const data = await rest(path);
    assert.deepEqual(
      body.data[field],
      Object.fromEntries(select.split(" ").map((key) => [key, data[key]])),
    );
  });

  test("wallets keep the owner keys and the search verdict", async () => {
    const env = artifactEnv({
      "/metagraph/economics.json": {
        subnets: [{ netuid: 7, owner_coldkey: HOTKEY, owner_hotkey: HOTKEY }],
      },
    });
    const body = await gql(
      "{ subnet_wallets(netuid: 7) { netuid window_days wallet_count wallets { ss58 role chain_derived } attribution_search { verdict } } }",
      env,
    );
    const data = await rest("/api/v1/subnets/7/wallets", env);
    assert.equal(body.errors, undefined);
    assert.equal(body.data.subnet_wallets.wallet_count, data.wallet_count);
    assert.deepEqual(body.data.subnet_wallets.wallets, [
      { ss58: HOTKEY, role: "owner", chain_derived: true },
    ]);
    assert.equal(body.data.subnet_wallets.attribution_search, null);
  });
});

describe("arguments", () => {
  test("each refusal a route makes is bad input here", async () => {
    for (const query of [
      "{ subnet_baskets(netuid: -1) { netuid } }",
      '{ basket_returns(window: "7d", block_start: 9700000) { rank_by } }',
      "{ basket_returns(block_start: 9740000, block_end: 9700000) { rank_by } }",
      '{ validator_basket_history(hotkey: "nope") { hotkey } }',
      `{ validator_basket_history(hotkey: "${HOTKEY}", block_end: 5) { hotkey } }`,
      '{ chain_concentration_subnets(lens: "nope") { lens } }',
      "{ crowdloan(crowdloan_id: -1) { exists } }",
      '{ feed(kind: "nope") }',
      '{ feed(kind: "subnet") }',
    ]) {
      assert.equal(errorCode(await gql(query)), "BAD_USER_INPUT", query);
    }
  });

  test("the expensive fields carry their own weight", () => {
    assert.equal(FIELD_COMPLEXITY.crowdloans, FIELD_COMPLEXITY.swap_quote);
    assert.equal(FIELD_COMPLEXITY.semantic_search, FIELD_COMPLEXITY.swap_quote);
    assert.equal(
      graphqlFieldCostUnits("semantic_search"),
      routeCost("/api/v1/search/semantic").weight,
    );
  });
});

test("a recorded insider day is scored, not declined", async () => {
  const row = {
    snapshot_date: new Date().toISOString().slice(0, 10),
    netuid: 7,
    observed_block: "9700000",
    captured_at: String(Date.now()),
    subnet_age_days: 400,
    signals: {},
  };
  const env = mockEnv({
    NATIVE_READ_STORE: {
      tables: [...SUBNET_INSIDER_DAILY_TABLES],
      store: { query: async () => [row], first: async () => row },
    },
  });
  const body = await gql(
    '{ subnet_insider_score_history(netuid: 7, window: "30d") { window point_count degraded { reason } } }',
    env,
  );
  assert.equal(body.errors, undefined);
  assert.deepEqual(body.data.subnet_insider_score_history, {
    window: "30d",
    point_count: 1,
    degraded: null,
  });
});

describe("crowdloans", () => {
  const query =
    "{ crowdloans { crowdloan_count } crowdloan(crowdloan_id: 1) { crowdloan_id exists } }";

  test("a refused client never reaches the chain", async () => {
    const keys: string[] = [];
    globalThis.fetch = () => assert.fail("must not reach the RPC");
    const body = await gql(
      query,
      mockEnv({
        RPC_RATE_LIMITER: {
          limit: async ({ key }: { key: string }) => {
            keys.push(key);
            return { success: false };
          },
        },
      }),
    );
    assert.equal(errorCode(body), "CROWDLOAN_RATE_LIMITED");
    // The buckets the REST routes spend.
    assert.deepEqual(keys.sort(), [
      "crowdloan:203.0.113.9",
      "crowdloans:203.0.113.9",
    ]);
  });

  test("an unreadable chain leaves the counts unknown", async () => {
    globalThis.fetch = async () => new Response("no", { status: 502 });
    const env = mockEnv({
      RPC_RATE_LIMITER: { limit: async () => ({ success: true }) },
    });
    for (const target of [env, mockEnv()]) {
      const body = await gql(query, target);
      assert.equal(body.errors, undefined);
      assert.equal(body.data.crowdloans.crowdloan_count, null);
      assert.deepEqual(body.data.crowdloan, { crowdloan_id: 1, exists: null });
    }
  });
});

test("the network matrix is one answer on all three interfaces", async () => {
  const tool = MCP_TOOLS.find((entry) => entry.name === "get_networks")!;
  const mcp = (await tool.handler({}, {} as never)) as Row;
  const expected = await rest("/api/v1/networks");
  assert.deepEqual(mcp, expected);
  const body = await gql(
    "{ networks { networks { id serves_data partial_families { family route_count } } } }",
  );
  assert.deepEqual(
    body.data.networks.networks,
    expected.networks.map((network: Row) => ({
      id: network.id,
      serves_data: network.serves_data,
      partial_families: network.partial_families.map((entry: Row) => ({
        family: entry.family,
        route_count: entry.route_count,
      })),
    })),
  );
});

describe("registry documents", () => {
  const surface = (id: string, auth_required: boolean) => ({
    id,
    netuid: 7,
    kind: "subnet-api",
    provider: "allways",
    authority: "official",
    auth_required,
    public_safe: true,
    url: `https://example.com/${id}`,
  });
  const env = artifactEnv({
    "/metagraph/surfaces/7.json": {
      schema_version: 1,
      generated_at: "2026-12-20T00:00:00.000Z",
      netuid: 7,
      surfaces: [surface("a", false), surface("b", true), surface("c", true)],
    },
    "/metagraph/agent-catalog/7.json": {
      schema_version: 1,
      generated_at: "2026-12-20T00:00:00.000Z",
      netuid: 7,
      name: "allways",
      service_count: 1,
      services: [
        {
          surface_id: "a",
          kind: "subnet-api",
          base_url: "https://example.com",
        },
      ],
    },
  });

  test("surfaces filter, page and count the matches", async () => {
    const body = await gql(
      "{ subnet_surfaces(netuid: 7, auth_required: true, limit: 1) { netuid total returned next_cursor surfaces { id } } }",
      env,
    );
    assert.equal(body.errors, undefined);
    assert.deepEqual(body.data.subnet_surfaces, {
      netuid: 7,
      total: 2,
      returned: 1,
      next_cursor: 1,
      surfaces: [{ id: "b" }],
    });
  });

  test("a subnet without a snapshot is not found, not a fault", async () => {
    const body = await gql("{ subnet_surfaces(netuid: 8) { netuid } }", env);
    assert.equal(errorCode(body), "NOT_FOUND");
  });

  test("the subnet catalog names its services, or is null", async () => {
    const select = "{ name service_count services { surface_id base_url } }";
    const body = await gql(
      `{ held: subnet_agent_catalog(netuid: 7) ${select} none: subnet_agent_catalog(netuid: 8) ${select} }`,
      env,
    );
    assert.equal(body.errors, undefined);
    assert.deepEqual(body.data, {
      held: {
        name: "allways",
        service_count: 1,
        services: [{ surface_id: "a", base_url: "https://example.com" }],
      },
      none: null,
    });
  });
});

describe("feed", () => {
  const item = (id: string) => ({
    id,
    url: "https://metagraph.sh",
    title: id,
    summary: id,
    timestamp: "2026-12-20T00:00:00.000Z",
    tags: [id],
  });
  const sources = {
    loadRevenueFeed: async () => [item("revenue")],
    loadWalletFeed: async () => [item("wallet")],
    loadSubnetNews: async () => [item("news")],
  };
  const ids = (body: Row) => body.data.feed.items.map((entry: Row) => entry.id);

  test("the registry feed folds in what the REST feed folds in", async () => {
    const body = await gql("{ feed }", mockEnv(), sources);
    assert.equal(body.errors, undefined);
    assert.equal(body.data.feed.kind, "registry");
    assert.deepEqual(ids(body).sort(), ["revenue", "wallet"]);
  });

  test("a subnet's feed carries its chain news", async () => {
    const body = await gql(
      '{ feed(kind: "subnet", netuid: 7) }',
      mockEnv(),
      sources,
    );
    assert.deepEqual(ids(body), ["news"]);
  });

  test("aliases, a batch and the REST route share one composition", async () => {
    const reads: string[] = [];
    const env = artifactEnv(
      {},
      {
        DATA_API: {
          fetch: async (request: Request) => {
            reads.push(new URL(request.url).pathname);
            return new Response("{}", { status: 404 });
          },
        },
      },
    );
    const feed = 'feed(kind: "subnet", netuid: 7)';
    const body = await gql(
      `{ a: ${feed} b: ${feed} c: ${feed} }`,
      env,
      feedSources(),
    );
    assert.equal(body.errors, undefined);
    const calls = Array.from({ length: 3 }, (_, id) => ({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name: "get_feed", arguments: { kind: "subnet", netuid: 7 } },
    }));
    const batch = await handleMcpRequest(
      new Request("https://api.metagraph.sh/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(calls),
      }),
      env,
    );
    const answers = (await batch.json()) as Row[];
    assert.equal(answers.length, 3);
    for (const answer of answers) assert.equal(answer.result.isError, false);
    await handleRequest(
      new Request("https://api.metagraph.sh/api/v1/feeds/subnets/7.json"),
      env,
      {},
    );
    const news = reads.filter((path) => path.startsWith("/api/v1/subnets/7/"));
    // One read of each chain-news source, for all seven.
    assert.deepEqual([...news].sort(), [
      "/api/v1/subnets/7/hyperparameters/history",
      "/api/v1/subnets/7/lease/history",
      "/api/v1/subnets/7/ownership-history",
    ]);
  });

  test("without a store the default sources add nothing", async () => {
    const own = feedSources();
    for (const query of ["{ feed }", '{ feed(kind: "subnet", netuid: 7) }']) {
      const body = await gql(query, artifactEnv({}), own);
      assert.equal(body.errors, undefined, query);
      assert.deepEqual(body.data.feed.items, []);
    }
  });
});

describe("semantic_search", () => {
  const query = '{ semantic_search(q: "inference") { query count } }';
  const env = (overrides: Row = {}) =>
    withAiCapabilities({
      METAGRAPH_ENABLE_AI: "true",
      MODEL_STUB: {
        run: async () => ({ data: [Array(EMBED_DIMENSIONS).fill(0)] }),
      },
      INDEX_STUB: {
        query: async () => ({ matches: [] }),
        upsert: async () => ({ count: 0 }),
        deleteByIds: async () => ({ count: 0 }),
      },
      ...overrides,
    }) as unknown as Env;

  test("answers, and names each reason it cannot", async () => {
    assert.equal(errorCode(await gql(query)), "AI_UNAVAILABLE");
    const refused = env({
      AI_RATE_LIMITER: { limit: async () => ({ success: false }) },
    });
    assert.equal(errorCode(await gql(query, refused)), "RATE_LIMITED");
    const bad = '{ semantic_search(q: " ") { count } }';
    assert.equal(errorCode(await gql(bad, env())), "BAD_USER_INPUT");
    const body = await gql(query, env());
    assert.equal(body.errors, undefined);
    assert.deepEqual(body.data.semantic_search, {
      query: "inference",
      count: 0,
    });
  });

  test("a failing model stays a fault without a refusal code", async () => {
    const body = await gql(
      query,
      env({
        MODEL_STUB: { run: () => Promise.reject(new Error("model down")) },
      }),
    );
    assert.equal(errorCode(body), undefined);
    assert.match(body.errors[0].message, /model down/);
  });
});
