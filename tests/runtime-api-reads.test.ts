import assert from "node:assert/strict";
import { describe, test } from "vitest";
import {
  decodeBasketPositions,
  decodeBasketSummary,
  decodeBetaPositions,
  decodeBetaPricing,
  decodeClaimPreviews,
  decodeSimSwap,
  decodeTradingStatus,
  loadAccountBaskets,
  loadStakeFee,
  loadSwapQuote,
  loadValidatorBasketLive,
  parseU64Amount,
  runtimeApiAccount,
  RuntimeApiArgumentError,
  stakeFeeArgs,
  stakeFeeRequest,
  swapQuoteRequest,
} from "../src/runtime-api-reads.ts";
import { accountIdFromSs58 } from "../src/finney-ss58.ts";
import { listToolDefinitions } from "../src/mcp-server.ts";
import { buildToolArguments } from "../scripts/mcp-tool-arguments.ts";

// Answers finney gave at block 9,631,906 (runtime spec 497), recorded.
// sim_swap_tao_for_alpha(1, 1 TAO) and sim_swap_alpha_for_tao(1, 1 alpha):
const SIM_TAO_FOR_ALPHA =
  "0x051b933b0000000095cd0afb2b000000fbae070000000000000000000000000000000000000000002250370600000000";
const SIM_ALPHA_FOR_TAO =
  "0x9cb1500000000000051b933b000000000000000000000000fbae0700000000006a0a0000000000000000000000000000";
// current_alpha_price(1):
const PRICE_1 = "0x06bc500000000000";
// get_basket_trading_status of a hotkey with no fund:
const TRADING_IDLE = "0x0100201c00000000000000000000000000000000000000000000";

const HOTKEY = "5F4tQyWrhfGVcNhoqeiNsR6KjD4wMZ2kfhLj4oHYuyHbZAc3";
const COLDKEY = "5HBtpwxuGNL1gwzwomwR7sjwUt8WXYSuWcLYN6f9KpTZkP4k";
const HASH = `0x${"ab".repeat(32)}`;

const hex = (bytes: Uint8Array) =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
const account = (ss58: string) => hex(accountIdFromSs58(ss58)!);
const le = (value: bigint, width: number) => {
  let out = "";
  for (let i = 0; i < width; i += 1)
    out += Number((value >> BigInt(8 * i)) & 0xffn)
      .toString(16)
      .padStart(2, "0");
  return out;
};
/** One U64F64 of `whole` + `half ? 0.5 : 0`. */
const u64f64 = (whole: bigint, half = false) =>
  le((whole << 64n) | (half ? 1n << 63n : 0n), 16);

interface Rpc {
  method: string;
  params: unknown[];
}

/** A chain that answers the head, the header and each state_call from
 * `answers` by method name; records every request it is sent. */
function chain(answers: Record<string, string | { error: string }>) {
  const requests: (Rpc | Rpc[])[] = [];
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as
      Rpc | (Rpc & { id: number })[];
    requests.push(body);
    if (Array.isArray(body)) {
      return Response.json(
        body.map((call) => {
          // A storage read answers its key's value, or null (absent: the
          // type's default) when the fixture names none.
          if (call.method === "state_getStorage")
            return {
              jsonrpc: "2.0",
              id: call.id,
              result: answers[call.params[0] as string] ?? null,
            };
          const answer = answers[call.params[0] as string];
          return typeof answer === "string"
            ? { jsonrpc: "2.0", id: call.id, result: answer }
            : {
                jsonrpc: "2.0",
                id: call.id,
                error: { code: -32000, message: answer?.error ?? "unknown" },
              };
        }),
      );
    }
    if (body.method === "chain_getFinalizedHead")
      return Response.json({ jsonrpc: "2.0", id: 1, result: HASH });
    if (body.method === "chain_getHeader")
      return Response.json({
        jsonrpc: "2.0",
        id: 1,
        result: { number: "0x92f8a2" },
      });
    return Response.json({ jsonrpc: "2.0", id: 1, error: { message: "no" } });
  }) as unknown as typeof fetch;
  return { fetchImpl, requests };
}

describe("runtime-API decoders read v497's shapes", () => {
  test("a recorded sim swap decodes to its six u64s", () => {
    assert.deepEqual(decodeSimSwap(SIM_TAO_FOR_ALPHA), {
      tao_amount: "999496453",
      alpha_amount: "188895382933",
      tao_fee: "503547",
      alpha_fee: "0",
      tao_slippage: "0",
      alpha_slippage: "104288290",
    });
    assert.equal(decodeSimSwap(SIM_ALPHA_FOR_TAO).alpha_fee, "503547");
  });

  test("a recorded trading status decodes", () => {
    assert.deepEqual(decodeTradingStatus(TRADING_IDLE), {
      enabled: true,
      frozen: false,
      refill_blocks: "7200",
      tao_available: "0",
      budget_tao: "0",
    });
  });

  test("a value with bytes left over, or too few, is refused", () => {
    assert.throws(() => decodeSimSwap(`${SIM_TAO_FOR_ALPHA}00`));
    assert.throws(() => decodeSimSwap(SIM_TAO_FOR_ALPHA.slice(0, -2)));
    assert.throws(() => decodeTradingStatus(`${TRADING_IDLE}00`));
  });

  test("basket and beta positions, claim previews, summary and pricing", () => {
    const hk = account(HOTKEY);
    const one = (n: number) => le(BigInt(n), 8);
    assert.deepEqual(
      decodeBasketPositions(
        `0x04${hk}${one(1)}${one(2)}${one(3)}${one(4)}${one(5)}`,
      ),
      [
        {
          hotkey: HOTKEY,
          beta: "1",
          beta_total: "2",
          nav_tao: "3",
          value_tao: "4",
          spot_value_tao: "5",
        },
      ],
    );
    assert.deepEqual(
      decodeBetaPositions(
        `0x04${hk}${one(7)}${u64f64(3n, true)}${u64f64(1n)}${one(8)}${one(9)}01`,
      ),
      [
        {
          hotkey: HOTKEY,
          beta: "7",
          display_beta: "3.5",
          display_price: "1",
          value_tao: "8",
          spot_value_tao: "9",
          provisional: true,
        },
      ],
    );
    const u32 = (n: number) => le(BigInt(n), 4);
    assert.deepEqual(
      decodeClaimPreviews(
        `0x04${hk}${one(1)}${one(2)}${one(3)}${one(4)}${u32(5)}${u32(6)}${u32(7)}${u32(8)}${u32(9)}`,
      )[0],
      {
        hotkey: HOTKEY,
        owed_shares: "1",
        accrued_tao: "2",
        redeemable_tao: "3",
        forfeited_tao_est: "4",
        rows: 5,
        rows_to_sell: 6,
        dust_rows: 7,
        swept: 8,
        flushed_credits: 9,
      },
    );
    assert.deepEqual(
      decodeBasketSummary(
        `0x${hk}${one(369)}${one(369)}${one(386)}${one(0)}${one(0)}04${le(104n, 2)}${one(80867)}${one(369)}${one(369)}`,
      ),
      {
        nav_tao: "369",
        spot_nav_tao: "369",
        shares: "386",
        deposited_tao: "0",
        redeemed_tao: "0",
        holdings: [
          {
            netuid: 104,
            alpha: "80867",
            spot_tao: "369",
            realizable_tao: "369",
          },
        ],
      },
    );
    assert.equal(decodeBetaPricing("0x00"), null);
    const marks = Array.from({ length: 7 }, (_, i) => u64f64(BigInt(i))).join(
      "",
    );
    assert.deepEqual(
      decodeBetaPricing(
        `0x01${hk}${marks}${one(100)}00${one(369)}${one(386)}${u64f64(2n, true)}`,
      ),
      {
        spot_price: "0",
        display_price: "1",
        stake_price: "2",
        staker_yield: "3",
        staker_twr: "4",
        bag_index: "5",
        stake_index: "6",
        first_block: "100",
        provisional: false,
        spot_nav_tao: "369",
        shares: "386",
        display_shares: "2.5",
      },
    );
  });
});

describe("runtime-API arguments", () => {
  test("get_stake_fee publishes the position it needs, so a call built from its schema is one it takes", () => {
    const tool = listToolDefinitions().find((t) => t.name === "get_stake_fee");
    const schema = tool?.inputSchema as Record<string, unknown>;
    // Every position key is optional in Zod, so without the anyOf the schema
    // asks for amount and origin_coldkey only -- and that call is refused.
    assert.deepEqual(schema.anyOf, [
      { required: ["destination_hotkey", "destination_netuid"] },
      { required: ["origin_hotkey", "origin_netuid"] },
    ]);
    const { args, undocumented } = buildToolArguments(schema);
    assert.deepEqual(undocumented, []);
    // `context` is the intent argument every tool advertises as required
    // (withAdvertisedRequiredIntent); the handler never reads it.
    assert.deepEqual(Object.keys(args).sort(), [
      "amount",
      "context",
      "destination_hotkey",
      "destination_netuid",
      "origin_coldkey",
    ]);
    const request = stakeFeeRequest(args);
    assert.equal(request.origin, null);
    assert.equal(request.destination?.netuid, args.destination_netuid);
    // The same schema read without its choice: the refusal the sweep saw.
    const bare = Object.fromEntries(
      Object.entries(schema).filter(([key]) => key !== "anyOf"),
    );
    assert.throws(
      () => stakeFeeRequest(buildToolArguments(bare).args),
      /needs an origin or a destination/,
    );
  });

  test("get_stake_fee's arguments are SCALE in declaration order", () => {
    const args = stakeFeeArgs({
      amount: 1_000_000_000n,
      origin: { hotkey: HOTKEY, netuid: 1 },
      origin_coldkey: COLDKEY,
      destination: null,
      destination_coldkey: COLDKEY,
    });
    assert.equal(
      args,
      `0x01${account(HOTKEY)}0100${account(COLDKEY)}00${account(COLDKEY)}00ca9a3b00000000`,
    );
  });

  test("a stake move needs a position, whole positions and finney keys", () => {
    const base = { amount: "1", origin_coldkey: COLDKEY };
    assert.throws(() => stakeFeeRequest(base), RuntimeApiArgumentError);
    assert.throws(
      () => stakeFeeRequest({ amount: "1" }),
      /origin_coldkey is required/,
    );
    assert.throws(
      () =>
        stakeFeeRequest({
          ...base,
          destination_hotkey: HOTKEY,
          destination_netuid: "one",
        }),
      /destination_netuid must be a netuid/,
    );
    assert.throws(
      () => stakeFeeRequest({ ...base, origin_hotkey: HOTKEY }),
      /origin_hotkey and origin_netuid go together/,
    );
    assert.throws(
      () =>
        stakeFeeRequest({
          ...base,
          destination_hotkey: "not-an-address",
          destination_netuid: 1,
        }),
      /destination_hotkey must be a valid finney SS58/,
    );
    assert.throws(
      () =>
        stakeFeeRequest({
          ...base,
          amount: "18446744073709551616",
          destination_hotkey: HOTKEY,
          destination_netuid: 1,
        }),
      /amount must be/,
    );
    const request = stakeFeeRequest({
      ...base,
      destination_hotkey: HOTKEY,
      destination_netuid: "3",
    });
    assert.deepEqual(request.destination, { hotkey: HOTKEY, netuid: 3 });
    assert.equal(request.destination_coldkey, COLDKEY);
  });

  test("an amount is a whole u64, given as text or a safe integer", () => {
    assert.equal(parseU64Amount(5), 5n);
    assert.equal(parseU64Amount(1.5), null);
    assert.equal(parseU64Amount(2 ** 60), null);
    assert.equal(parseU64Amount("18446744073709551616"), null);
  });

  test("an account argument is a finney SS58 string", () => {
    assert.equal(runtimeApiAccount(HOTKEY, "hotkey"), HOTKEY);
    assert.throws(
      () => runtimeApiAccount(5, "hotkey"),
      /hotkey must be a valid finney SS58/,
    );
  });

  test("a swap quote needs a direction and a u64 amount", () => {
    assert.throws(
      () => swapQuoteRequest({ direction: "buy", amount: "1" }),
      RuntimeApiArgumentError,
    );
    assert.throws(
      () => swapQuoteRequest({ direction: "tao_for_alpha", amount: "-1" }),
      RuntimeApiArgumentError,
    );
    assert.deepEqual(
      swapQuoteRequest({
        direction: "alpha_for_tao",
        amount: "18446744073709551615",
      }),
      { direction: "alpha_for_tao", amount: 18446744073709551615n },
    );
  });
});

describe("a runtime-API answer is one block, all or nothing", () => {
  test("every call is made at the finalized hash, in one batch", async () => {
    const { fetchImpl, requests } = chain({
      SwapRuntimeApi_current_alpha_price: PRICE_1,
      SwapRuntimeApi_sim_swap_tao_for_alpha: SIM_TAO_FOR_ALPHA,
    });
    const quote = await loadSwapQuote(
      undefined,
      1,
      "tao_for_alpha",
      1_000_000_000n,
      fetchImpl,
    );
    assert.equal(quote.block_number, 9_631_906);
    assert.equal(quote.block_hash, HASH);
    assert.equal(quote.spot_price, "5291014");
    assert.equal(quote.quote?.alpha_amount, "188895382933");
    const batch = requests[2] as Rpc[];
    assert.equal(requests.length, 3);
    assert.deepEqual(
      batch.map((call) => call.params),
      [
        ["SwapRuntimeApi_current_alpha_price", "0x0100", HASH],
        [
          "SwapRuntimeApi_sim_swap_tao_for_alpha",
          "0x010000ca9a3b00000000",
          HASH,
        ],
      ],
    );
  });

  test("one failed call is the decline, never a half answer", async () => {
    const { fetchImpl } = chain({
      SwapRuntimeApi_current_alpha_price: PRICE_1,
      SwapRuntimeApi_sim_swap_alpha_for_tao: { error: "wasm trap" },
    });
    const quote = await loadSwapQuote(
      undefined,
      1,
      "alpha_for_tao",
      1n,
      fetchImpl,
    );
    assert.equal(quote.block_number, null);
    assert.equal(quote.block_hash, null);
    assert.equal(quote.spot_price, null);
    assert.equal(quote.quote, null);
  });

  test("an answer that does not decode is the decline", async () => {
    const { fetchImpl } = chain({
      StakeInfoRuntimeApi_get_stake_fee: "0x0102",
    });
    const fee = await loadStakeFee(
      undefined,
      stakeFeeRequest({
        amount: "5",
        origin_coldkey: COLDKEY,
        destination_hotkey: HOTKEY,
        destination_netuid: 1,
      }),
      fetchImpl,
    );
    assert.equal(fee.block_number, null);
    assert.equal(fee.fee, null);
    assert.equal(fee.origin, null);
  });

  test("an account with nothing is a measured empty, not the decline", async () => {
    const { fetchImpl } = chain({
      BetaBasketRuntimeApi_get_root_basket_owed: "0x0000000000000000",
      BetaBasketRuntimeApi_get_root_basket_portfolio: "0x00",
      BetaBasketRuntimeApi_get_beta_portfolio: "0x00",
      BetaBasketRuntimeApi_get_root_basket_claim_previews: "0x00",
    });
    const baskets = await loadAccountBaskets(undefined, COLDKEY, fetchImpl);
    assert.equal(baskets.block_number, 9_631_906);
    assert.equal(baskets.owed_tao, "0");
    assert.deepEqual(baskets.positions, []);
    assert.deepEqual(baskets.claim_previews, []);
    // No staking relationships: the beta list is the whole portfolio.
    assert.equal(baskets.staking_hotkey_count, 0);
    assert.equal(baskets.beta_positions_complete, true);
  });

  test("past 256 staking relationships the beta list is labelled incomplete", async () => {
    const empty = {
      BetaBasketRuntimeApi_get_root_basket_owed: "0x0000000000000000",
      BetaBasketRuntimeApi_get_root_basket_portfolio: "0x00",
      BetaBasketRuntimeApi_get_beta_portfolio: "0x00",
      BetaBasketRuntimeApi_get_root_basket_claim_previews: "0x00",
    };
    const staking = (n: number) => {
      // Compact length (two-byte mode past 63), then n account ids.
      const compact =
        n < 64
          ? (n << 2).toString(16).padStart(2, "0")
          : [((n << 2) | 1) & 0xff, (n << 2) >> 8]
              .map((b) => b.toString(16).padStart(2, "0"))
              .join("");
      return `0x${compact}${"11".repeat(32 * n)}`;
    };
    const key = (
      await import("../src/runtime-api-reads.ts")
    ).stakingHotkeysKeyFor(COLDKEY);
    for (const [n, complete] of [
      [256, true],
      [257, false],
    ] as const) {
      const { fetchImpl, requests } = chain({ ...empty, [key]: staking(n) });
      const baskets = await loadAccountBaskets(undefined, COLDKEY, fetchImpl);
      assert.equal(baskets.staking_hotkey_count, n);
      assert.equal(baskets.beta_positions_complete, complete);
      // The count is read at the same finalized hash as the portfolio.
      const batch = requests.find(Array.isArray) as Rpc[];
      const read = batch.find((call) => call.method === "state_getStorage");
      assert.deepEqual(read?.params, [key, HASH]);
    }
    // A count that does not decode declines the whole answer.
    const { fetchImpl } = chain({ ...empty, [key]: "0x08ff" });
    const declined = await loadAccountBaskets(undefined, COLDKEY, fetchImpl);
    assert.equal(declined.block_number, null);
    assert.equal(declined.beta_positions_complete, null);
  });

  test("a validator with no pricing answers the runtime's None", async () => {
    const { fetchImpl } = chain({
      BetaBasketRuntimeApi_get_validator_basket_summary: `0x${account(HOTKEY)}${"00".repeat(40)}00`,
      BetaBasketRuntimeApi_get_basket_trading_status: TRADING_IDLE,
      BetaBasketRuntimeApi_get_beta_pricing: "0x00",
    });
    const basket = await loadValidatorBasketLive(undefined, HOTKEY, fetchImpl);
    assert.equal(basket.block_number, 9_631_906);
    assert.equal(basket.pricing, null);
    assert.equal(basket.trading?.refill_blocks, "7200");
    assert.deepEqual(basket.summary?.holdings, []);
  });

  test("a basket read the chain declines is every value null", async () => {
    const { fetchImpl } = chain({});
    const baskets = await loadAccountBaskets(undefined, COLDKEY, fetchImpl);
    assert.equal(baskets.block_number, null);
    assert.equal(baskets.owed_tao, null);
    assert.equal(baskets.positions, null);
    assert.equal(baskets.beta_positions, null);
    assert.equal(baskets.claim_previews, null);
    assert.equal(baskets.staking_hotkey_count, null);
    assert.equal(baskets.beta_positions_complete, null);
    const basket = await loadValidatorBasketLive(undefined, HOTKEY, fetchImpl);
    assert.equal(basket.block_number, null);
    assert.equal(basket.summary, null);
    assert.equal(basket.trading, null);
    assert.equal(basket.pricing, null);
  });

  test("an address that is not finney's never reaches the chain", async () => {
    const { fetchImpl, requests } = chain({});
    await assert.rejects(
      loadAccountBaskets(undefined, "not-an-account", fetchImpl),
      RangeError,
    );
    assert.equal(requests.length, 0);
  });

  test("a cached answer is served without asking the chain", async () => {
    const store = new Map<string, string>();
    const kv = {
      get: async (key: string) => {
        const raw = store.get(key);
        return raw === undefined ? null : JSON.parse(raw);
      },
      put: async (key: string, value: string) => {
        store.set(key, value);
      },
    };
    const { fetchImpl, requests } = chain({
      SwapRuntimeApi_current_alpha_price: PRICE_1,
      SwapRuntimeApi_sim_swap_tao_for_alpha: SIM_TAO_FOR_ALPHA,
    });
    const env = { METAGRAPH_CONTROL: kv };
    const first = await loadSwapQuote(env, 1, "tao_for_alpha", 1n, fetchImpl);
    const second = await loadSwapQuote(env, 1, "tao_for_alpha", 1n, fetchImpl);
    assert.equal(requests.length, 3);
    assert.deepEqual(second, first);
    // A different amount is a different question.
    await loadSwapQuote(env, 1, "tao_for_alpha", 2n, fetchImpl);
    assert.equal(requests.length, 6);
  });

  test("a declined answer is cached too, so a failing chain is not hammered", async () => {
    const puts: { key: string; value: string; options: unknown }[] = [];
    const kv = {
      get: async () => null,
      put: async (key: string, value: string, options: unknown) => {
        puts.push({ key, value, options });
      },
    };
    const { fetchImpl } = chain({});
    const quote = await loadSwapQuote(
      { METAGRAPH_CONTROL: kv },
      1,
      "alpha_for_tao",
      1n,
      fetchImpl,
    );
    assert.equal(quote.block_number, null);
    assert.equal(puts.length, 1);
  });
});
