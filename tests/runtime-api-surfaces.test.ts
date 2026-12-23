// The runtime-API reads on REST and GraphQL (src/runtime-api-reads.ts behind
// workers/request-handlers/entities.ts and src/graphql.ts): each surface
// answers the chain's one-block read, refuses an argument the runtime cannot
// be asked about, and marks the decline. The chain is a stub that answers
// the head, its header and one batch of state_calls by method name. The
// argument parser is wrapped so one test can make it fail the way a bug
// would, which no argument can reach.
import assert from "node:assert/strict";
import { afterEach, describe, test, vi } from "vitest";
import { handleRequest } from "../workers/api.ts";
import { handleGraphQLRequest } from "../src/graphql.ts";
import { FIELD_COMPLEXITY } from "../src/graphql-limits.ts";
import { handleMcpRequest } from "../src/mcp-server.ts";
import recorded from "./fixtures/lending-rates.json" with { type: "json" };
import * as reads from "../src/runtime-api-reads.ts";

vi.mock("../src/runtime-api-reads.ts", async (importOriginal) => {
  const real =
    await importOriginal<typeof import("../src/runtime-api-reads.ts")>();
  return { ...real, swapQuoteRequest: vi.fn(real.swapQuoteRequest) };
});
import { DEGRADED_HEADER } from "../workers/edge-cache.ts";

const LENDING = recorded.subnets.at(-1)!;
const HOTKEY = "5F4tQyWrhfGVcNhoqeiNsR6KjD4wMZ2kfhLj4oHYuyHbZAc3";
const COLDKEY = "5HBtpwxuGNL1gwzwomwR7sjwUt8WXYSuWcLYN6f9KpTZkP4k";
const HASH = `0x${"ab".repeat(32)}`;
// Recorded finney answers (runtime spec 497), as in
// tests/runtime-api-reads.test.ts.
const SIM_TAO_FOR_ALPHA =
  "0x051b933b0000000095cd0afb2b000000fbae070000000000000000000000000000000000000000002250370600000000";
const PRICE_1 = "0x06bc500000000000";
const TRADING_IDLE = "0x0100201c00000000000000000000000000000000000000000000";
const ANSWERS: Record<string, string> = {
  SwapRuntimeApi_current_alpha_price: PRICE_1,
  SwapRuntimeApi_sim_swap_tao_for_alpha: SIM_TAO_FOR_ALPHA,
  StakeInfoRuntimeApi_get_stake_fee: "0x1027000000000000",
  BetaBasketRuntimeApi_get_root_basket_owed: "0x0000000000000000",
  BetaBasketRuntimeApi_get_root_basket_portfolio: "0x00",
  BetaBasketRuntimeApi_get_beta_portfolio: "0x00",
  BetaBasketRuntimeApi_get_root_basket_claim_previews: "0x00",
  BetaBasketRuntimeApi_get_validator_basket_summary: `0x${"11".repeat(32)}${"00".repeat(40)}00`,
  BetaBasketRuntimeApi_get_basket_trading_status: TRADING_IDLE,
  BetaBasketRuntimeApi_get_beta_pricing: "0x00",
  // One recorded market with an empty short book, and an account without a
  // position (tests/lending-rates.test.ts decodes the shapes).
  LendingRuntimeApi_market_v2: LENDING.market_v2,
  LendingRuntimeApi_params: LENDING.params,
  LendingRuntimeApi_long_params: LENDING.long_params,
  LendingRuntimeApi_positions_of: "0x00",
  LendingRuntimeApi_longs_of: "0x00",
  LendingRuntimeApi_buy_longs_of: "0x00",
};

interface Rpc {
  id: number;
  method: string;
  params: unknown[];
}

const original = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = original;
});

/** A chain that answers every state_call from `answers`, or fails them all. */
function chain(answers: Record<string, string> | "down") {
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    if (answers === "down") throw new Error("chain unreachable");
    const body = JSON.parse(String(init.body)) as Rpc | Rpc[];
    if (Array.isArray(body))
      return Response.json(
        body.map((call) => ({
          jsonrpc: "2.0",
          id: call.id,
          result: answers[call.params[0] as string],
        })),
      );
    if (body.method === "chain_getFinalizedHead")
      return Response.json({ jsonrpc: "2.0", id: body.id, result: HASH });
    return Response.json({
      jsonrpc: "2.0",
      id: body.id,
      result: { number: "0x92f8a2" },
    });
  }) as unknown as typeof fetch;
}

const rest = async (path: string, env: Record<string, unknown> = {}) => {
  const res = await handleRequest(
    new Request(`https://api.metagraph.sh${path}`),
    env as unknown as Env,
    {},
  );
  return {
    res,
    body: (await res.json()) as {
      data?: Record<string, unknown>;
      error?: { code: string };
    },
  };
};

const gql = async (query: string) => {
  const res = await handleGraphQLRequest(
    new Request("https://api.metagraph.sh/api/v1/graphql", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query }),
    }),
    {} as unknown as Env,
  );
  return (await res.json()) as {
    data?: Record<string, Record<string, unknown> | null>;
    errors?: { extensions?: { code?: string } }[];
  };
};

describe("the runtime-API routes", () => {
  test("each route answers one block's read", async () => {
    chain(ANSWERS);
    const swap = await rest(
      "/api/v1/subnets/1/swap-quote?direction=tao_for_alpha&amount=1000000000",
      {
        RPC_RATE_LIMITER: {
          async limit() {
            return { success: true };
          },
        },
      },
    );
    assert.equal(swap.res.status, 200);
    assert.equal(swap.body.data?.block_number, 9_631_906);
    assert.equal(swap.body.data?.spot_price, "5291014");
    assert.equal(swap.res.headers.get(DEGRADED_HEADER), null);
    const fee = await rest(
      `/api/v1/chain/stake-fee?amount=5&origin_coldkey=${COLDKEY}&destination_hotkey=${HOTKEY}&destination_netuid=1`,
    );
    assert.equal(fee.res.status, 200);
    assert.equal(fee.body.data?.fee, "10000");
    const baskets = await rest(`/api/v1/accounts/${COLDKEY}/baskets`);
    assert.equal(baskets.res.status, 200);
    assert.deepEqual(baskets.body.data?.positions, []);
    const live = await rest(`/api/v1/validators/${HOTKEY}/basket/live`);
    assert.equal(live.res.status, 200);
    assert.equal(live.body.data?.pricing, null);
    const rates = await rest("/api/v1/subnets/1/lending");
    assert.equal(rates.res.status, 200);
    const market = rates.body.data?.market as {
      shorts: Record<string, unknown>;
    };
    assert.equal(market.shorts.rate_bps, 4211);
    assert.equal(market.shorts.open_interest_rao, "0");
    const held = await rest(`/api/v1/accounts/${COLDKEY}/lending`);
    assert.equal(held.res.status, 200);
    assert.deepEqual(held.body.data?.shorts, []);
  });

  test("a read the chain does not answer is the marked decline", async () => {
    chain("down");
    const { res, body } = await rest(
      "/api/v1/subnets/1/swap-quote?direction=alpha_for_tao&amount=1",
    );
    assert.equal(res.status, 200);
    assert.equal(body.data?.block_number, null);
    assert.equal(body.data?.quote, null);
    assert.ok(res.headers.get(DEGRADED_HEADER));
  });

  test("an argument the runtime cannot be asked about is refused", async () => {
    chain(ANSWERS);
    const fee = await rest(
      `/api/v1/chain/stake-fee?amount=5&origin_coldkey=${COLDKEY}`,
    );
    assert.equal(fee.res.status, 400);
    assert.equal(fee.body.error?.code, "invalid_runtime_api_argument");
    const high = await rest(
      "/api/v1/subnets/70000/swap-quote?direction=tao_for_alpha&amount=1",
    );
    assert.equal(high.res.status, 400);
    const none = await rest("/api/v1/subnets/70000/lending");
    assert.equal(none.res.status, 400);
    for (const path of [
      "/api/v1/accounts/not-an-account/baskets",
      "/api/v1/validators/not-an-account/basket/live",
      "/api/v1/accounts/not-an-account/lending",
    ]) {
      const { res, body } = await rest(path);
      assert.equal(res.status, 400, path);
      assert.equal(body.error?.code, "invalid_ss58", path);
    }
  });

  test("the live-read budget is spent per client before the chain is asked", async () => {
    chain("down");
    const keys: string[] = [];
    const env = {
      RPC_RATE_LIMITER: {
        async limit({ key }: { key: string }) {
          keys.push(key);
          return { success: false };
        },
      },
    };
    for (const path of [
      "/api/v1/subnets/1/swap-quote?direction=tao_for_alpha&amount=1",
      `/api/v1/chain/stake-fee?amount=5&origin_coldkey=${COLDKEY}`,
      `/api/v1/accounts/${COLDKEY}/baskets`,
      `/api/v1/validators/${HOTKEY}/basket/live`,
      "/api/v1/subnets/1/lending",
      `/api/v1/accounts/${COLDKEY}/lending`,
    ]) {
      const { res, body } = await rest(path, env);
      assert.equal(res.status, 429, path);
      assert.equal(body.error?.code, "runtime_api_rate_limited", path);
    }
    assert.equal(keys.length, 6);
    for (const key of keys) assert.match(key, /^runtime-api:/);
  });
});

describe("the runtime-API GraphQL fields", () => {
  test("each field answers one block's read", async () => {
    chain(ANSWERS);
    const { data, errors } = await gql(`{
      swap_quote(netuid: 1, direction: "tao_for_alpha", amount: "1000000000") { block_number spot_price }
      stake_fee(amount: "5", origin_coldkey: "${COLDKEY}", destination_hotkey: "${HOTKEY}", destination_netuid: 1) { block_number fee }
      account_baskets(ss58: "${COLDKEY}") { block_number owed_tao }
      validator_basket_live(hotkey: "${HOTKEY}") { block_number }
    }`);
    assert.equal(errors, undefined);
    assert.equal(data?.swap_quote?.spot_price, "5291014");
    assert.equal(data?.stake_fee?.fee, "10000");
    assert.equal(data?.account_baskets?.owed_tao, "0");
    assert.equal(data?.validator_basket_live?.block_number, 9_631_906);
    // The Lending fields in a document of their own: six live fields exceed
    // the complexity one document may ask for.
    const lending = await gql(`{
      subnet_lending(netuid: 1) { market { shorts { rate_bps } longs { apr_floor_bps rate_bps } } }
      account_lending(ss58: "${COLDKEY}") { block_number buy_longs { rate_bps } }
    }`);
    assert.equal(lending.errors, undefined);
    assert.deepEqual(lending.data?.subnet_lending, {
      market: {
        shorts: { rate_bps: 4211 },
        longs: { apr_floor_bps: 1800, rate_bps: 1800 },
      },
    });
    assert.deepEqual(lending.data?.account_lending, {
      block_number: 9_631_906,
      buy_longs: [],
    });
  });

  test("each field weighs what every live chain field does, so one document cannot fan out", async () => {
    for (const field of [
      "swap_quote",
      "stake_fee",
      "account_baskets",
      "validator_basket_live",
      "subnet_lending",
      "account_lending",
    ] as const)
      assert.equal(
        FIELD_COMPLEXITY[field],
        FIELD_COMPLEXITY.account_balance,
        field,
      );
    let asked = 0;
    globalThis.fetch = (async () => {
      asked += 1;
      throw new Error("the chain was asked");
    }) as unknown as typeof fetch;
    const aliases = Array.from(
      { length: 5 },
      (_, i) =>
        `q${i}: swap_quote(netuid: ${i}, direction: "tao_for_alpha", amount: "1") { block_number }`,
    ).join(" ");
    const { data, errors } = await gql(`{ ${aliases} }`);
    assert.equal(data, undefined);
    assert.ok(errors?.length);
    assert.equal(asked, 0);
  });

  test("an argument the runtime cannot be asked about is BAD_USER_INPUT", async () => {
    chain(ANSWERS);
    const { errors } = await gql(
      `{ stake_fee(amount: "5", origin_coldkey: "${COLDKEY}") { fee } }`,
    );
    assert.equal(errors?.[0]?.extensions?.code, "BAD_USER_INPUT");
  });
});

describe("a failure that is not a refused argument", () => {
  test("is never answered as the caller's mistake", async () => {
    chain(ANSWERS);
    const bug = () => {
      throw new Error("parser bug");
    };
    vi.mocked(reads.swapQuoteRequest).mockImplementationOnce(bug);
    // Thrown on to the worker's own error boundary, not answered as a 400.
    await assert.rejects(
      rest("/api/v1/subnets/1/swap-quote?direction=tao_for_alpha&amount=1"),
      /parser bug/,
    );

    vi.mocked(reads.swapQuoteRequest).mockImplementationOnce(bug);
    const { errors } = await gql(
      `{ swap_quote(netuid: 1, direction: "tao_for_alpha", amount: "1") { block_number } }`,
    );
    assert.ok(errors?.length);
    assert.notEqual(errors?.[0]?.extensions?.code, "BAD_USER_INPUT");

    vi.mocked(reads.swapQuoteRequest).mockImplementationOnce(bug);
    const mcp = await handleMcpRequest(
      new Request("https://api.metagraph.sh/mcp?catalog=full", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "get_swap_quote",
            arguments: { netuid: 1, direction: "tao_for_alpha", amount: "1" },
          },
        }),
      }),
      {} as unknown as Env,
    );
    const text = JSON.stringify(await mcp.json());
    assert.doesNotMatch(text, /invalid_params/);
    assert.match(text, /error/i);
  });
});
