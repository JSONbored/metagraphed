// The subnet screener: each measured figure and the reason for each missing
// one, the shared filters, order and pages, the reads behind them, and the
// one answer REST, GraphQL and MCP give.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { describe, test } from "vitest";
import { createLocalArtifactEnv } from "../scripts/lib.ts";
import { SubnetScreenerArtifactSchema } from "../schemas-src/routes/subnet-screener.ts";
import { createSubnetScreenStore } from "../src/db/subnet-screen.ts";
import type { DelegationEpoch } from "../src/delegation-returns.ts";
import { handleGraphQLRequest } from "../src/graphql.ts";
import { handleMcpRequest } from "../src/mcp-server.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";
import {
  SCREEN_CURSOR_PATTERN,
  SCREEN_METRIC_KEYS,
  SCREEN_SORTS,
} from "../src/subnet-screen-limits.ts";
import {
  SCREEN_METRICS,
  screenSubnets,
  selectedSubnetScreenStore,
  type ScreenInput,
  type ScreenRead,
  type ScreenSample,
  type ScreenSubnet,
} from "../src/subnet-screen.ts";
import { encodeAccountId32 } from "../src/ss58.ts";
import { handleRequest } from "../workers/api.ts";
import type { Row } from "./row-type.ts";

const TIP = 1_000_000;
const DAY = 7200;
const AT = "2026-12-01T00:00:00.000Z";
const hex = (n: number) => n.toString(16).padStart(2, "0").repeat(32);
const [A, B, C] = [hex(1), hex(2), hex(3)];
const rao = (tao: number) => String(Math.round(tao * 1e9));

function sample(
  netuid: number,
  days_ago: number,
  over: Partial<ScreenSample> = {},
): ScreenSample {
  return {
    netuid,
    days_ago,
    block_number: TIP - days_ago * DAY,
    observed_at: AT,
    price: rao(0.01),
    tao_in: rao(1000),
    alpha_in: rao(100_000),
    alpha_out: rao(900_000),
    volume: rao(5000),
    alpha_burned: rao(100),
    alpha_recycled: rao(10),
    owner_cut_accrued: rao(1000),
    tao_in_emission: rao(0.02),
    excess_tao: rao(0.03),
    alpha_out_emission: rao(1),
    miner_burned: "0.25",
    balancer_quote: "500000000000000000",
    fee_rate: 33,
    ...over,
  };
}

const subnet = (netuid: number, over: Partial<ScreenSubnet> = {}) => ({
  netuid,
  registered_at_block: 100,
  owner_coldkey: "owner",
  symbol: "a",
  recorded_from: 100,
  owner_changes: null,
  metagraph_block: TIP - 5,
  uid_emission: "1000",
  owner_emission: "250",
  ...over,
});

const epoch = (
  netuid: number,
  days_ago: number,
  alpha: string,
): DelegationEpoch => ({
  netuid,
  registered_at_block: 100,
  days_ago,
  block_number: TIP - days_ago * DAY - 10,
  epoch_block: TIP - days_ago * DAY - 20,
  // The first epoch of a window lies two hours before the asked start.
  captured_at: new Date(
    Date.parse(AT) - days_ago * 86_400_000 - (days_ago ? 7_200_000 : 0),
  ).toISOString(),
  permits: days_ago === 0 ? [A] : null,
  pools: [[A, alpha, "10", "0"]],
  spot_block: 1,
  spot_at: AT,
  rao_per_alpha: "100",
  eth_block: 1,
  usd_at: AT,
  usd_per_tao: "10",
});

const daily = (prices: number[]) =>
  prices.map((price, day): [number, string] => [day, rao(price)]);

/**
 * 1 is whole. 2 is young, and holds its netuid's earlier subnet's published
 * rows. 3 was registered long ago but nothing was sampled for it.
 */
function read(over: Partial<ScreenRead> = {}): ScreenRead {
  return {
    observed_block: TIP,
    observed_at: AT,
    subnets: [
      subnet(1, { owner_changes: [200, TIP - DAY] }),
      subnet(2, {
        registered_at_block: TIP - 2 * DAY,
        recorded_from: TIP - 2 * DAY + 50,
        uid_emission: "0",
        owner_emission: null,
      }),
      subnet(3, {
        uid_emission: null,
        recorded_from: TIP - DAY,
        owner_emission: null,
      }),
    ],
    concentration: [
      { netuid: 1, days_ago: 0, validators: 4, hhi: 0.4, top_share: 0.5 },
      { netuid: 1, days_ago: 7, validators: 5, hhi: 0.3, top_share: 0.4 },
      { netuid: 2, days_ago: 0, validators: 1, hhi: null, top_share: null },
    ],
    samples: [
      sample(1, 0, {
        volume: rao(5600),
        alpha_burned: rao(140),
        alpha_recycled: rao(15),
        owner_cut_accrued: rao(1090),
        alpha_in: rao(120_000),
        alpha_out: rao(890_000),
      }),
      sample(1, 7),
      sample(2, 0, { tao_in_emission: null, balancer_quote: null }),
    ],
    prices: [
      {
        netuid: 1,
        marks: daily([0.011, 0.01, 0.008, 0.01, 0.01, 0.01, 0.01, 0.01]),
      },
      { netuid: 2, marks: daily([0.01, 0.02]) },
    ],
    usd: [
      { days_ago: 0, usd_per_tao: "120" },
      { days_ago: 7, usd_per_tao: "100" },
    ],
    flow: { from: AT, until: AT, prior: true },
    flows: [{ netuid: 1, net: rao(30), prior: rao(-20) }],
    delegation: [
      epoch(1, 0, "110"),
      epoch(1, 1, "105"),
      epoch(1, 7, "100"),
      { ...epoch(2, 0, "1"), registered_at_block: TIP - 2 * DAY },
    ],
    ...over,
  };
}

const entry = (netuid: number, over: Row = {}) => ({
  netuid,
  name: `Subnet ${netuid}`,
  registered_at_block: 100,
  github_last_push_at: "2026-11-29T00:00:00.000Z",
  github_commits_weekly: [{ count: 2 }, { count: 3 }],
  ...over,
});
const published = {
  economics: {
    chain_state: { block: TIP, network_immunity_period: 5000 },
    subnets: [0, 1, 2, 3].map((netuid) => ({
      netuid,
      registered_at_block: 100,
      moving_price_pinned: netuid,
      subnet_mechanism: 1,
    })),
  },
  subnets: {
    generated_at: AT,
    subnets: [
      entry(1),
      entry(2),
      entry(3, { github_last_push_at: null, github_commits_weekly: null }),
    ],
  },
  health: {
    last_run_at: AT,
    subnets: [
      { netuid: 1, surface_count: 4, ok_count: 3, last_checked: AT },
      { netuid: 2, surface_count: 9, ok_count: 9, last_checked: AT },
    ],
  },
};

const sources = (over: Partial<typeof published> = {}) => {
  const all: Row = { ...published, ...over };
  return {
    economics: async () => all.economics,
    subnets: async () => all.subnets,
    health: async () => all.health,
  };
};
const env = (value: ScreenRead | null | Error, asked: number[] = []) => ({
  SUBNET_SCREEN_STORE: {
    read: async (days: number) => {
      asked.push(days);
      if (value instanceof Error) throw value;
      return value;
    },
  },
});

async function screen(
  input: ScreenInput = {},
  value: ScreenRead = read(),
  from = sources(),
) {
  const result = await screenSubnets(env(value), from, input);
  return SubnetScreenerArtifactSchema.parse(result.data);
}
const byId = async (...args: Parameters<typeof screen>) => {
  const data = await screen(
    { sort: "netuid", order: "asc", ...args[0] },
    args[1],
    args[2],
  );
  return data.subnets as Row[];
};
const why = (row: Row, metric: string) =>
  (row.missing as Row[]).find(({ metrics }) => metrics.includes(metric))
    ?.reason;
const close = (actual: number, expected: number) =>
  assert.ok(Math.abs(actual - expected) < 1e-9, `${actual} ${expected}`);

describe("each figure", () => {
  test("a whole subnet has every figure but the ones that cannot apply", async () => {
    const [row] = await byId();
    const expected: Record<string, number> = {
      alpha_price_tao: 0.01,
      price_return_tao: 0.1,
      price_return_usd: 0.32,
      max_drawdown: -0.2,
      delegation_alpha_return: 0.1,
      delegation_tao_return: 0.1,
      delegation_usd_return: 0.1,
      delegation_coverage: 1,
      net_flow_tao: 30,
      flow_acceleration_tao: 50,
      volume_tao: 600,
      turnover: 0.6,
      pool_tao: 1000,
      tao_emission_share: 1,
      tao_emission_per_day: 360,
      alpha_supply_growth: 0.01,
      alpha_burned: 40,
      alpha_recycled: 5,
      miner_burned_fraction: 0.25,
      owner_cut_alpha: 90,
      owner_emission_share: 0.25,
      validators: 4,
      validator_hhi: 0.4,
      validator_hhi_change: 0.1,
      top_validator_share: 0.5,
      registration_age_days: (TIP - 100) / DAY,
      owner_changes: 1,
      deregistration_rank: 1,
      days_since_push: 2,
      commits_13w: 5,
      endpoints_probed: 4,
      endpoints_ok_share: 0.75,
    };
    for (const [key, value] of Object.entries(expected)) {
      assert.equal(typeof row![key], "number", key);
      close(row![key] as number, value);
    }
    assert.deepEqual(row!.missing, [
      { reason: "not_immune", metrics: ["immunity_days_left"] },
    ]);
    // One day up 10%, one up 25%, one down 20%, the rest flat.
    const changes = [0.1, 0.25, -0.2, 0, 0, 0, 0];
    const mean = changes.reduce((a, b) => a + b) / 7;
    close(
      row!.volatility as number,
      Math.sqrt(changes.reduce((s, x) => s + (x - mean) ** 2, 0) / 7),
    );
    close(row!.downside_deviation as number, Math.sqrt(0.04 / 7));
    assert.equal(row!.name, "Subnet 1");
    assert.equal(row!.sampled_from_block, TIP - 7 * DAY);
    assert.equal(row!.metagraph_block, TIP - 5);
    assert.equal(row!.delegation_from_block, TIP - 7 * DAY - 10);
    assert.equal(row!.delegation_start_early_hours, 2);
    assert.equal(row!.endpoints_checked_at, AT);
    assert.deepEqual(
      (row!.comparison as Row[]).map((one) => [
        one.window,
        one.price_return_tao === null,
        one.delegation_alpha_return === null,
      ]),
      [
        ["1d", false, false],
        ["7d", false, false],
        ["30d", true, true],
        ["90d", true, true],
      ],
    );
  });

  test("the exit estimate is the pool's own swap, with and without its fee", async () => {
    const [row] = await byId({ exit_tao: 100 });
    // Even weights are the constant product: 1000 x a / (120000 + a).
    const spot = 1000 / 120_000;
    const amount = 100 / spot;
    const sold = amount * (1 - 33 / 65535);
    const out = (1000 * sold) / (120_000 + sold);
    close(row!.exit_cost as number, 1 - out / 100);
    close(row!.exit_price_impact as number, 1 - out / (sold * spot));
    const [small] = await byId({ exit_tao: 0.001 });
    assert.ok((small!.exit_price_impact as number) < 2e-6);
    const uneven = read();
    uneven.samples[0]!.balancer_quote = "400000000000000000";
    const [weighted] = await byId({}, uneven);
    const tilt = 1.5 * spot;
    const part = (100 / tilt) * (1 - 33 / 65535);
    const paid = 1000 * (1 - (120_000 / (120_000 + part)) ** 1.5);
    close(weighted!.exit_cost as number, 1 - paid / 100);
  });

  test("a new registration has no start, and never its predecessor's", async () => {
    const [, young] = await byId();
    for (const key of [
      "price_return_tao",
      "price_return_usd",
      "max_drawdown",
      "delegation_tao_return",
      "net_flow_tao",
      "flow_acceleration_tao",
      "volume_tao",
      "turnover",
      "alpha_supply_growth",
      "alpha_burned",
      "validator_hhi_change",
    ]) {
      assert.equal(young![key], null, key);
      assert.equal(why(young!, key), "registered_after_window_start", key);
    }
    // The published rows describe the netuid's earlier registration.
    assert.equal(young!.name, null);
    for (const key of [
      "deregistration_rank",
      "immunity_days_left",
      "days_since_push",
      "commits_13w",
      "endpoints_probed",
      "endpoints_ok_share",
    ])
      assert.equal(why(young!, key), "source_unavailable", key);
    for (const key of [
      "exit_cost",
      "tao_emission_share",
      "tao_emission_per_day",
      "validator_hhi",
    ])
      assert.equal(why(young!, key), "not_sampled", key);
    assert.equal(why(young!, "owner_emission_share"), "no_uid_emission");
    // Its record begins at its registration, so no change is a measured zero.
    assert.equal(young!.owner_changes, 0);
    const [, day] = await byId({ window: "1d" });
    close(day!.price_return_tao as number, -0.5);
    assert.equal(why(day!, "volatility"), "needs_two_daily_returns");
    assert.equal(day!.net_flow_tao, 0);
    assert.equal(why(day!, "delegation_tao_return"), "no_start_observation");
  });

  test("an unsampled subnet stays listed with every reason", async () => {
    const [, , bare] = await byId();
    const reasons = {
      alpha_price_tao: "not_sampled",
      pool_tao: "not_sampled",
      price_return_tao: "no_start_observation",
      max_drawdown: "missing_daily_marks",
      delegation_alpha_return: "validators_not_measured",
      volume_tao: "no_start_observation",
      alpha_supply_growth: "no_start_observation",
      validator_hhi_change: "no_start_observation",
      owner_changes: "no_start_observation",
      owner_emission_share: "no_uid_emission",
      days_since_push: "no_repository_activity_recorded",
      commits_13w: "no_repository_activity_recorded",
      endpoints_probed: "no_probed_endpoints",
      endpoints_ok_share: "no_probed_endpoints",
    };
    for (const [key, reason] of Object.entries(reasons)) {
      assert.equal(bare![key], null, key);
      assert.equal(why(bare!, key), reason, key);
    }
    // Covered hours without a trade are a measured zero.
    assert.equal(bare!.net_flow_tao, 0);
    // Every published metric is defined, in the published order.
    assert.deepEqual(
      SCREEN_METRICS.map(({ key }) => key),
      [...SCREEN_METRIC_KEYS],
    );
    // Every metric is a number or has a reason.
    for (const { key } of SCREEN_METRICS)
      assert.ok(bare![key] !== null || why(bare!, key), key);
  });

  test("partly sampled ends, uncovered flows and missing marks are named", async () => {
    const partial = read({ flow: null, usd: [] });
    Object.assign(partial.samples[0]!, {
      volume: null,
      alpha_out: null,
      tao_in: null,
      excess_tao: null,
      price: null,
    });
    partial.prices[0]!.marks[0]![1] = null;
    partial.concentration[1]!.hhi = null;
    const [row] = await byId({}, partial);
    for (const key of [
      "alpha_price_tao",
      "price_return_tao",
      "price_return_usd",
      "volume_tao",
      "turnover",
      "alpha_supply_growth",
      "validator_hhi_change",
    ])
      assert.equal(why(row!, key), "not_sampled", key);
    assert.equal(why(row!, "net_flow_tao"), "flow_not_covered");
    assert.equal(why(row!, "flow_acceleration_tao"), "flow_not_covered");
    assert.equal(why(row!, "max_drawdown"), "missing_daily_marks");

    const noPool = read({
      usd: [],
      flow: { from: AT, until: AT, prior: false },
    });
    noPool.samples[0]!.tao_in = "0";
    const [empty] = await byId({}, noPool);
    assert.equal(empty!.volume_tao, 600);
    assert.equal(why(empty!, "turnover"), "not_sampled");
    assert.equal(why(empty!, "price_return_usd"), "usd_unavailable");
    assert.equal(empty!.net_flow_tao, 30);
    assert.equal(why(empty!, "flow_acceleration_tao"), "flow_not_covered");
  });

  test("an immune subnet has days left and no rank, and an absent source says so", async () => {
    const economics = {
      ...published.economics,
      chain_state: { block: TIP, network_immunity_period: TIP },
    };
    const [immune] = await byId({}, read(), sources({ economics }));
    assert.equal(why(immune!, "deregistration_rank"), "immune");
    close(immune!.immunity_days_left as number, 100 / DAY);
    const none = { economics: null, subnets: null, health: null } as never;
    const [bare] = await byId({}, read(), sources(none));
    for (const key of [
      "deregistration_rank",
      "commits_13w",
      "endpoints_probed",
    ])
      assert.equal(why(bare!, key), "source_unavailable", key);
    const [unprobed] = await byId(
      {},
      read(),
      sources({ health: null as never }),
    );
    assert.equal(why(unprobed!, "endpoints_ok_share"), "source_unavailable");
  });
});

describe("filters, order and pages", () => {
  // Six subnets, prices tied in pairs, two of them unmeasured.
  const prices = [0.02, 0.01, null, 0.02, 0.01, null];
  const six = read({
    subnets: prices.map((_, i) => subnet(i + 1)),
    samples: prices.map((price, i) =>
      sample(i + 1, 0, { price: price === null ? null : rao(price) }),
    ),
  });
  const ids = (data: Row) => data.subnets.map((row: Row) => row.netuid);

  test("nulls sort last both ways and ties keep netuid order", async () => {
    const sort = "alpha_price_tao";
    assert.deepEqual(ids(await screen({ sort }, six)), [1, 4, 2, 5, 3, 6]);
    assert.deepEqual(
      ids(await screen({ sort, order: "asc" }, six)),
      [2, 5, 1, 4, 3, 6],
    );
    assert.deepEqual(
      ids(await screen({ sort: "netuid", order: "desc" }, six)),
      [6, 5, 4, 3, 2, 1],
    );
  });

  test("pages of any size walk every subnet once, through ties and nulls", async () => {
    for (const order of ["asc", "desc"])
      for (const limit of [1, 2, 4]) {
        const seen: number[] = [];
        let cursor: string | null = null;
        do {
          const page: Row = await screen(
            { sort: "alpha_price_tao", order, limit, cursor },
            six,
          );
          assert.equal(page.total, 6);
          assert.equal(page.count, page.subnets.length);
          seen.push(...ids(page));
          cursor = page.next_cursor;
          if (cursor) assert.match(cursor, SCREEN_CURSOR_PATTERN);
        } while (cursor);
        assert.deepEqual([...seen].sort(), [1, 2, 3, 4, 5, 6]);
      }
  });

  test("every number a sort value can print is a cursor", () => {
    for (const value of [1.2345678901234567e-6, 1.5e-9, -0.1, 1e21, 0])
      assert.match(`${value}:64`, SCREEN_CURSOR_PATTERN);
    for (const cursor of ["1", "x:1", "1:", "1:123456"])
      assert.doesNotMatch(cursor, SCREEN_CURSOR_PATTERN);
  });

  test("a filter never matches a null and counts what it left out", async () => {
    const data = await screen(
      { filter: "alpha_price_tao:lt:0.015,pool_tao:gte:1000" },
      six,
    );
    assert.deepEqual(ids(data), [2, 5]);
    assert.equal(data.network_count, 6);
    assert.equal(data.deregistration_block, TIP);
    assert.deepEqual(data.filters, [
      {
        metric: "alpha_price_tao",
        op: "lt",
        value: 0.015,
        matched: 2,
        unmeasured: 2,
      },
      { metric: "pool_tao", op: "gte", value: 1000, matched: 6, unmeasured: 0 },
    ]);
    const edges = async (filter: string) => ids(await screen({ filter }, six));
    assert.deepEqual(await edges("alpha_price_tao:gt:0.02"), []);
    assert.deepEqual(await edges("alpha_price_tao:lte:0.01"), [2, 5]);
    assert.deepEqual(ids(await screen({ netuids: "2,3,99" }, six)), [2, 3]);
  });

  test("an unknown metric is refused, and an unavailable read is null", async () => {
    const refused = await screenSubnets({}, sources(), {
      filter: "score:gt:1",
    });
    assert.match(refused.error!.message, /Unknown metric "score"/);
    for (const source of [{}, env(null), env(new Error("down"))]) {
      const result = await screenSubnets(source, sources(), {});
      assert.equal(result.available, false);
      assert.equal(result.data!.network_count, null);
      assert.equal(result.data!.total, null);
      assert.deepEqual(result.data!.subnets, []);
    }
    assert.throws(
      () => selectedSubnetScreenStore({ SUBNET_SCREEN_STORE: {} }),
      TypeError,
    );
    assert.equal(selectedSubnetScreenStore(null), null);
    const rejected = await screenSubnets(
      env(read()),
      { ...sources(), economics: async () => Promise.reject(new Error("x")) },
      {},
    );
    assert.equal(rejected.data!.network_count, 3);
    assert.equal(
      SCREEN_SORTS.some((key) => /score|rating/.test(key)),
      false,
    );
  });
});

test("REST, GraphQL and MCP give the same screen, and CSV keeps the reasons", async () => {
  const ctx = { waitUntil() {}, passThroughOnException() {} } as never;
  const bound = { ...createLocalArtifactEnv(), ...env(read()) } as never;
  const path = "/api/v1/chain/subnet-screener";
  const rest = (query: string, source: unknown = bound, method = "GET") =>
    handleRequest(
      new Request(`https://api.metagraph.sh${path}${query}`, { method }),
      source as never,
      ctx,
    );
  const query = "?window=7d&filter=pool_tao:gte:1000&sort=netuid&order=asc";
  const served = await rest(query);
  assert.equal(served.status, 200);
  const data = ((await served.json()) as Row).data as Row;
  assert.deepEqual(
    data.subnets.map((row: Row) => row.netuid),
    [1, 2],
  );
  assert.equal((await rest(query, bound, "HEAD")).status, 200);
  for (const bad of [
    "?filter=score:gt:1",
    "?filter=pool_tao>1",
    "?limit=257",
    "?exit_tao=0",
    "?cursor=x",
  ])
    assert.equal((await rest(bad)).status, 400, bad);

  const csv = await rest(`${query}&format=csv`);
  assert.match(csv.headers.get("content-type")!, /text\/csv/);
  const [header, first] = (await csv.text()).split("\r\n");
  assert.match(header!, /^netuid,name,.*,missing$/);
  assert.match(first!, /not_immune|source_unavailable/);
  const declined = await rest(`${query}&format=csv`, createLocalArtifactEnv());
  assert.equal(((await declined.json()) as Row).data.total, null);

  const graphql = async (args: string) => {
    const res = await handleGraphQLRequest(
      new Request("https://api.metagraph.sh/api/v1/graphql", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          query: `{ subnet_screener(${args}) { total subnets { netuid turnover missing { reason metrics } } } }`,
        }),
      }),
      bound,
    );
    return (await res.json()) as Row;
  };
  const same = await graphql(
    'window: "7d", filter: "pool_tao:gte:1000", sort: "netuid", order: "asc"',
  );
  assert.deepEqual(same.data.subnet_screener, {
    total: data.total,
    subnets: data.subnets.map(({ netuid, turnover, missing }: Row) => ({
      netuid,
      turnover,
      missing,
    })),
  });
  assert.equal(
    (await graphql('filter: "score:gt:1"')).errors[0].extensions.code,
    "BAD_USER_INPUT",
  );

  const mcp = async (args: Row) => {
    const res = await handleMcpRequest(
      new Request("https://api.metagraph.sh/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "screen_subnets", arguments: args },
        }),
      }),
      bound,
      ctx,
    );
    return ((await res.json()) as Row).result as Row;
  };
  const args = { filter: "pool_tao:gte:1000", sort: "netuid", order: "asc" };
  assert.deepEqual((await mcp(args)).structuredContent.subnets, data.subnets);
  assert.equal((await mcp({ filter: "score:gt:1" })).isError, true);
});

describe("the reads behind the screen", () => {
  test("each subnet's own samples, trades and marks, held for a minute", async () => {
    const db = new PGlite();
    const running: Promise<unknown>[] = [];
    try {
      for (const migration of [
        "0060_subnet_emission_state.sql",
        "0061_subnet_commitments.sql",
        "0070_state_subnets_and_stake.sql",
        "0073_state_chain_census.sql",
        "0074_market.sql",
        "0078_market_economics.sql",
        "0089_state_param_scopes.sql",
        "0122_metagraph_day_passes.sql",
        "0145_state_history.sql",
        "0146_state_history_metagraph.sql",
      ])
        await db.exec(
          readFileSync(
            new URL(`../migrations/postgres/${migration}`, import.meta.url),
            "utf8",
          ),
        );
      // Netuid 9 was registered again at block 28,000. Its samples and epochs
      // below that are its earlier subnet's.
      await db.exec(`SET search_path TO state, market;
        INSERT INTO observations VALUES ('subnets', 30000, now()),
          ('hotkey_alpha', 30000, now()), ('account_subnets', 30000, now());
        INSERT INTO subnets (netuid, valid_from, valid_to, registered_at_block, owner_hotkey, owner_coldkey)
          SELECT n, f, t, r, decode('${A}', 'hex'), decode(c, 'hex')
          FROM (VALUES (0,1,NULL,1,'${B}'), (7,10,500,10,'${B}'), (7,500,NULL,10,'${C}'),
            (9,10,28000,10,'${B}'), (9,28000,NULL,28000,'${B}')) v(n,f,t,r,c);
        INSERT INTO neuron_registrations
          SELECT 7, u, 10, NULL, decode(k, 'hex'), decode(c, 'hex'), 10
          FROM (VALUES (0,'${A}','${C}'),(1,'${B}','${B}'),(2,'${C}','${B}')) v(u,k,c);
        INSERT INTO metagraph_epochs
          SELECT 7, b, timestamptz '2026-10-05 00:00Z' - d * interval '1 day', b - 2, 3, 0, 0,
            ARRAY[true,true,true], p, z, z, z, z, ARRAY[30,60,10], z, z, s, z
          FROM (SELECT ARRAY[0,0,0] AS z) o, (VALUES
            (30000, 0, ARRAY[true,true,false], ARRAY[300,100,900]),
            (22800, 1, ARRAY[true,true,true], ARRAY[100,100,200])) v(b,d,p,s);
        INSERT INTO metagraph_current SELECT * FROM metagraph_epochs WHERE block_number = 30000;
        INSERT INTO pool_samples (netuid, block_number, observed_at, price, tao_in, volume)
          SELECT n, b, timestamptz '2026-10-05 00:00Z' - (30000 - b) * interval '12 seconds', p, 5, 6
          FROM (VALUES (7,30000,1100),(7,22700,1000),(7,100,9),(9,30000,50),(9,22800,40)) v(n,b,p);
        INSERT INTO tao_usd (eth_block, observed_at, usd_per_tao, price_basis, pool_count, pools)
          VALUES (1, '2026-10-04 23:30Z', 210, 'wrapped_onchain_median', 3, '[]');
        INSERT INTO coverage VALUES ('candles', 1, 30000, '2026-10-01 00:00Z', '2026-10-05 00:00Z', now());
        INSERT INTO candles
          SELECT 7, t::timestamptz, 1, 1, 1, 1, 1, 1, b, 1, s, 1, 1, 1
          FROM (VALUES ('2026-10-04 23:00Z', 50, 20), ('2026-10-04 00:00Z', 7, 0),
            ('2026-10-03 05:00Z', 1, 4), ('2026-10-02 23:00Z', 1000, 0)) v(t,b,s);`);
      let asked = 0;
      let down = false;
      const reader = {
        query: async <T>(text: string, values: unknown[] = []) => {
          asked++;
          if (down) throw new Error("down");
          const answer = db.query(toPositionalPlaceholders(text), values);
          running.push(answer);
          return (await answer).rows as T[];
        },
      };
      let clock = 0;
      const store = createSubnetScreenStore(reader, reader, () => clock);
      const screen = (await store.read(1))!;
      assert.equal(screen.observed_block, 30000);
      assert.equal(screen.observed_at, "2026-10-05T00:00:00.000Z");
      assert.deepEqual(
        screen.subnets.map((row) => [
          row.netuid,
          row.registered_at_block,
          row.recorded_from,
          row.owner_changes,
          row.metagraph_block,
          row.uid_emission,
          row.owner_emission,
        ]),
        [
          [7, 10, 10, [500], 30000, "100", "30"],
          [9, 28000, 28000, null, null, null, null],
        ],
      );
      assert.equal(
        screen.subnets[0]!.owner_coldkey,
        encodeAccountId32(new Uint8Array(32).fill(3)),
      );
      // Each day counts the validators permitted that day.
      const spread = [...screen.concentration].sort(
        (a, b) => a.days_ago - b.days_ago,
      );
      assert.deepEqual(
        spread.map((row) => [row.validators, row.hhi, row.top_share]),
        [
          [2, 0.625, 0.75],
          [3, 0.375, 0.5],
        ],
      );
      assert.deepEqual(
        screen.samples
          .map((row) => [row.netuid, row.days_ago, row.block_number, row.price])
          .sort(),
        [
          [7, 0, 30000, "1100"],
          [7, 1, 22700, "1000"],
          [9, 0, 30000, "50"],
        ],
      );
      const marks = new Map(
        screen.prices.map((row) => [row.netuid, row.marks]),
      );
      assert.deepEqual(marks.get(9), [[0, "50"]]);
      assert.deepEqual(
        new Map(marks.get(7)),
        new Map([
          [0, "1100"],
          [1, "1000"],
        ]),
      );
      assert.deepEqual(
        new Map(screen.usd.map((r) => [r.days_ago, r.usd_per_tao])),
        new Map([
          [0, "210"],
          [1, null],
        ]),
      );
      assert.deepEqual(screen.flow, {
        from: "2026-10-04T00:00:00.000Z",
        until: "2026-10-05T00:00:00.000Z",
        prior: true,
      });
      assert.deepEqual(screen.flows, [{ netuid: 7, net: "37", prior: "-3" }]);

      const before = asked;
      assert.equal(await store.read(1), screen);
      assert.equal(asked, before);
      clock = 60_000;
      assert.notEqual(await store.read(1), screen);
      // Two days of trades are held, not the thirty the longer window needs.
      const month = (await store.read(30))!;
      assert.equal(month.flow, null);
      assert.deepEqual(month.flows, []);

      // A start in history that is not whole yet, or without its permits, is
      // no start. It is never a day with no validators.
      const days = async () => {
        clock += 60_000;
        return (await store.read(1))!.concentration.map((row) => row.days_ago);
      };
      assert.deepEqual((await days()).sort(), [0, 1]);
      await db.exec(`INSERT INTO history_floors (family, floor, floor_time, complete_from)
        VALUES ('metagraph', 30000, '2026-10-05 00:00Z', 30000)`);
      assert.deepEqual(await days(), [0]);
      await db.exec(`DELETE FROM history_floors;
        UPDATE metagraph_epochs SET validator_permit = NULL WHERE block_number = 22800`);
      assert.deepEqual(await days(), [0]);

      await db.exec("DELETE FROM pool_samples");
      clock = 400_000;
      assert.equal(await store.read(1), null);
      down = true;
      const after = asked;
      await assert.rejects(store.read(1), /down/);
      assert.ok(asked > after, "an empty read is asked again");
      down = false;
      assert.equal(await store.read(1), null);
    } finally {
      // A statement that fails leaves the ones beside it queued. Closing under
      // them blocks the thread, and the failure is never reported.
      while (running.length) await Promise.allSettled(running.splice(0));
      await db.close();
    }
  });
});
