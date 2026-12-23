import assert from "node:assert/strict";
import { describe, test } from "vitest";
import recorded from "./fixtures/lending-rates.json" with { type: "json" };
import {
  loadAccountLendingRates,
  loadSubnetLending,
  MAX_RATED_SUBNETS,
  utilizationRateBps,
} from "../src/lending-rates.ts";
import {
  AccountLendingRatesArtifactSchema,
  SubnetLendingArtifactSchema,
} from "../schemas-src/routes/lending.ts";
import { le } from "../src/runtime-api-reads.ts";
import { encodeAccountId32 } from "../src/ss58.ts";
import { bytesToHex, storageMapPrefix } from "../src/twox-storage-key.ts";

// The answers in tests/fixtures/lending-rates.json were recorded from finalized
// Finney blocks under runtimes 508, 509, 600, 601 and 602: the runtime API's
// own answers beside the storage they rest on. The expected figures were
// computed from those bytes apart from this reader.
interface Subnet {
  block: number;
  spec: number;
  netuid: number;
  market_v2: string;
  params: string;
  long_params: string;
  ShortCapPrincipalTotal: string | null;
  ShortLiftTotal: string | null;
  ShortClosedCountedThisBlock: string | null;
  BlockStartPools: string | null;
}
const SUBNETS: Subnet[] = recorded.subnets;

const HASH = `0x${"ab".repeat(32)}`;
const ACCOUNT = encodeAccountId32(
  Uint8Array.from(Buffer.from(recorded.account.public_key, "hex")),
)!;
const BOOKS = [
  "ShortCapPrincipalTotal",
  "ShortLiftTotal",
  "ShortClosedCountedThisBlock",
  "BlockStartPools",
] as const;
const netuidArg = (netuid: number) => le(BigInt(netuid), 2);
const storageKey = (item: string, netuid: number) =>
  bytesToHex(storageMapPrefix("Lending", item)) + netuidArg(netuid);

type Answers = Record<string, string | null | undefined>;
type Rpc = { id: number; method: string; params: string[] };
/** A chain at `block` answering each call from `answers`, keyed by a storage
 * key or by `method:arguments`; a storage key it lacks is absent. */
function chain(block: number, answers: Answers) {
  const batches: Rpc[][] = [];
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as Rpc | Rpc[];
    if (!Array.isArray(body))
      return Response.json({
        jsonrpc: "2.0",
        id: body.id,
        result:
          body.method === "chain_getFinalizedHead"
            ? HASH
            : { number: `0x${block.toString(16)}` },
      });
    batches.push(body);
    return Response.json(
      body.map(({ id, method, params }) => {
        const result =
          method === "state_getStorage"
            ? (answers[params[0]] ?? null)
            : answers[`${params[0]}:${params[1]}`];
        return result === undefined
          ? { jsonrpc: "2.0", id, error: { code: -32000, message: "no" } }
          : { jsonrpc: "2.0", id, result };
      }),
    );
  }) as unknown as typeof fetch;
  return { fetchImpl, batches };
}

const subnetAnswers = (row: Subnet, changes: Partial<Subnet> = {}) => {
  const at = { ...row, ...changes };
  return {
    [`LendingRuntimeApi_market_v2:0x${netuidArg(row.netuid)}`]: at.market_v2,
    "LendingRuntimeApi_params:0x": at.params,
    "LendingRuntimeApi_long_params:0x": at.long_params,
    ...Object.fromEntries(
      BOOKS.map((item) => [storageKey(item, row.netuid), at[item]]),
    ),
  };
};
const subnetAt = async (row: Subnet, changes: Partial<Subnet> = {}) => {
  const { fetchImpl } = chain(row.block, subnetAnswers(row, changes));
  const answer = await loadSubnetLending(undefined, row.netuid, fetchImpl);
  return SubnetLendingArtifactSchema.parse(answer);
};
const rowAt = (block: number) => SUBNETS.find((row) => row.block === block)!;

describe("the utilization rate", () => {
  const rate = (used: bigint, pool = 1_000_000n, share = 100n) =>
    utilizationRateBps(1_800n, 20_000n, used, pool, share);

  test("rises from the base of an empty book to the cap of a full one", () => {
    assert.equal(rate(0n), 1_800n);
    assert.equal(rate(5_000n), 10_900n);
    // Rounded down: one part of 10,000 adds 1.82 basis points.
    assert.equal(rate(1n), 1_801n);
    assert.equal(rate(10_000n), 20_000n);
    assert.equal(rate(20_000n), 20_000n);
  });

  test("pays the cap when no share can hold the open interest", () => {
    assert.equal(rate(0n, 0n), 1_800n);
    assert.equal(rate(1n, 0n), 20_000n);
    assert.equal(rate(1n, 1_000_000n, 0n), 20_000n);
    assert.equal(utilizationRateBps(30_000n, 20_000n, 0n, 1n, 1n), 20_000n);
  });
});

const WITNESSES: [
  block: number,
  spec: number,
  netuid: number,
  shortYield: number,
  shortRate: number,
  used: string,
  limit: string,
  longYield: number,
  longRate: number,
  longCap: number,
][] = [
  [
    9737441,
    508,
    135,
    17882,
    19950,
    "46728009157",
    "47845031521",
    17882,
    17882,
    20000,
  ],
  [
    9750433,
    509,
    5,
    3049,
    4378,
    "256013610770",
    "3264606082195",
    2732,
    2732,
    20000,
  ],
  [
    9751811,
    600,
    95,
    4148,
    8710,
    "349932670180",
    "1215797583687",
    3853,
    3853,
    20000,
  ],
  [
    9773892,
    601,
    1,
    3950,
    4290,
    "41999692370",
    "1978124059173",
    2693,
    2693,
    10000,
  ],
  // A short closed in this block still counts, against the pool's TAO at
  // the start of the block, which was the lower one.
  [
    9782772,
    602,
    5,
    3650,
    4184,
    "213625932067",
    "6529836137404",
    2749,
    1800,
    1800,
  ],
  // The only open interest is the short this block closed.
  [
    9782012,
    602,
    89,
    3125,
    3720,
    "40000022622",
    "1133452614939",
    3126,
    1800,
    1800,
  ],
  // An empty short book pays the base rate.
  [9783100, 602, 1, 4211, 4211, "0", "3974530452361", 2706, 1800, 1800],
];

describe("one subnet's rates", () => {
  test.each(WITNESSES)(
    "reproduces Finney block %i under runtime %i",
    async (
      block,
      spec,
      netuid,
      shortYield,
      shortRate,
      used,
      limit,
      longYield,
      longRate,
      longCap,
    ) => {
      const row = rowAt(block);
      assert.equal(row.spec, spec);
      const answer = await subnetAt(row);
      assert.equal(answer.netuid, netuid);
      assert.equal(answer.block_number, block);
      const { shorts, longs, dissolving } = answer.market!;
      assert.equal(dissolving, false);
      assert.deepEqual(
        { ...shorts, room_rao: "" },
        {
          enabled: true,
          staker_yield_bps: shortYield,
          base_rate_bps: shortYield,
          rate_bps: shortRate,
          rate_cap_bps: 20000,
          open_interest_rao: used,
          open_interest_limit_rao: limit,
          room_rao: "",
        },
      );
      assert.deepEqual(
        { ...longs, room_rao: "", lifted_tao_rao: "" },
        {
          enabled: false,
          buy_longs_enabled: true,
          apr_floor_bps: 1800,
          staker_yield_bps: longYield,
          rate_bps: longRate,
          rate_cap_bps: longCap,
          room_rao: "",
          lifted_tao_rao: "",
        },
      );
    },
  );

  test("carries the pool, the lifted TAO and the room of both sides", async () => {
    const { market } = await subnetAt(rowAt(9783100));
    assert.equal(market?.pool_tao_rao, "19872652261809");
    assert.equal(market?.shorts.room_rao, "1623319915067");
    assert.equal(market?.longs.lifted_tao_rao, "131289482047");
    assert.equal(market?.longs.room_rao, "1687250676485");
  });

  test("serves the runtime's rate alone when the open interest does not explain it", async () => {
    const { market } = await subnetAt(rowAt(9751811), {
      ShortLiftTotal: null,
    });
    assert.equal(market?.shorts.rate_bps, 8710);
    assert.equal(market?.shorts.open_interest_rao, null);
    assert.equal(market?.shorts.open_interest_limit_rao, null);
  });

  test("uses the live pool when the start of the block was not recorded", async () => {
    const row = rowAt(9783100);
    const stale = `0x${le(1n, 4)}${row.BlockStartPools!.slice(10)}`;
    for (const BlockStartPools of [null, stale]) {
      const { market } = await subnetAt(row, { BlockStartPools });
      assert.equal(market?.shorts.open_interest_limit_rao, "3974530452361");
    }
  });

  test("tells a subnet that does not exist from a read that failed", async () => {
    const row = rowAt(9783100);
    const none = await subnetAt(row, { market_v2: "0x00" });
    assert.equal(none.block_number, row.block);
    assert.equal(none.market, null);
    for (const params of [`${row.params}00`, undefined]) {
      const failed = await subnetAt(row, { params });
      assert.equal(failed.block_number, null);
      assert.equal(failed.market, null);
    }
  });
});

describe("one account's positions", () => {
  const { account } = recorded;
  const own = (method: string) =>
    `LendingRuntimeApi_${method}:0x${account.public_key}`;
  const market = (netuid: number) =>
    `LendingRuntimeApi_market_v2:0x${netuidArg(netuid)}`;
  const answers: Answers = {
    [own("positions_of")]: account.positions_of,
    [own("longs_of")]: account.longs_of,
    [own("buy_longs_of")]: account.buy_longs_of,
    [market(96)]: account.markets["96"],
    [market(51)]: account.markets["51"],
  };
  const accountAt = async (changes: Answers = {}) => {
    const { fetchImpl, batches } = chain(account.block, {
      ...answers,
      ...changes,
    });
    const answer = await loadAccountLendingRates(undefined, ACCOUNT, fetchImpl);
    return { answer: AccountLendingRatesArtifactSchema.parse(answer), batches };
  };

  test("carries each position's own rate beside its subnet's", async () => {
    const { answer, batches } = await accountAt();
    assert.equal(answer.block_number, 9783100);
    assert.deepEqual(answer.shorts, [
      {
        netuid: 96,
        opened_at_block: 9751174,
        charge_by_block: 9784799,
        funding: "lift",
        owed_alpha_rao: "550000000000",
        proceeds_tao_rao: "799163971",
        collateral_tao_rao: "2492485868",
        lifted_tao_rao: "799990865",
        interest_base_tao_rao: "801335647",
        interest_due_tao_rao: "0",
        debt_value_tao_rao: "813429193",
        rate_bps: 7960,
        subnet_rate_bps: 7960,
        ends_from_block: 12379174,
        ends_by_block: 12385799,
      },
    ]);
    assert.deepEqual(answer.longs, []);
    assert.deepEqual(answer.buy_longs, [
      {
        netuid: 51,
        opened_at_block: 9776911,
        charge_by_block: 9784799,
        hotkey: encodeAccountId32(
          Uint8Array.from(
            Buffer.from(
              "9616f6edddbacde74e626ac1801f9cbb342ef76762c89ec76a2ebf51b755e407",
              "hex",
            ),
          ),
        ),
        collateral_alpha_rao: "58663127546",
        lifted_tao_rao: "1300000000",
        lifted_alpha_rao: "13139026430",
        sale_value_tao_rao: "5913693664",
        rate_bps: 1800,
        subnet_rate_bps: 1800,
        ends_from_block: 12404911,
        ends_by_block: 12411599,
      },
    ]);
    // The subnet rates are asked at the block the positions were read at.
    assert.equal(batches.length, 2);
    for (const batch of batches)
      for (const call of batch) assert.equal(call.params.at(-1), HASH);
  });

  test("keeps the positions when a subnet rate cannot be read", async () => {
    for (const broken of [
      { [market(51)]: "0x00" },
      { [market(51)]: "0x01" },
      { [market(51)]: undefined },
    ]) {
      const { answer } = await accountAt(broken);
      assert.equal(answer.buy_longs?.[0].rate_bps, 1800);
      assert.equal(answer.buy_longs?.[0].subnet_rate_bps, null);
    }
  });

  test("asks the rate of a bounded number of subnets", async () => {
    // The recorded buy long on 60 subnets: a 0xf0 compact length, then rows.
    const row = account.buy_longs_of.slice(4);
    const rows = Array.from({ length: 60 }, (_, i) => i + 100);
    const { answer, batches } = await accountAt({
      [own("positions_of")]: "0x00",
      [own("buy_longs_of")]:
        `0xf0${rows.map((netuid) => netuidArg(netuid) + row.slice(4)).join("")}`,
      ...Object.fromEntries(
        rows.map((netuid) => [market(netuid), account.markets["51"]]),
      ),
    });
    assert.equal(batches[1].length, MAX_RATED_SUBNETS);
    assert.equal(answer.buy_longs?.length, 60);
    assert.equal(answer.buy_longs?.[31].subnet_rate_bps, 1800);
    assert.equal(answer.buy_longs?.[32].subnet_rate_bps, null);
    assert.equal(answer.buy_longs?.[32].rate_bps, 1800);
  });

  test("a minted short opened before the frozen base names both", async () => {
    // The same short with kind Mint and no interest base.
    const kindAt = 2 + 2 * (1 + 2 + 3 * 8 + 4 + 3 * 32 + 16 + 8 + 4);
    const hex = account.positions_of;
    const minted =
      hex.slice(0, kindAt) +
      "01" +
      hex.slice(kindAt + 2, kindAt + 2 + 16) +
      "00" +
      hex.slice(kindAt + 2 + 16 + 2 + 16);
    const { answer } = await accountAt({ [own("positions_of")]: minted });
    assert.equal(answer.shorts?.[0].funding, "mint");
    assert.equal(answer.shorts?.[0].interest_base_tao_rao, null);
    assert.equal(answer.shorts?.[0].rate_bps, 7960);
  });

  test("no open position is a measurement and asks for no subnet", async () => {
    const { answer, batches } = await accountAt({
      [own("positions_of")]: "0x00",
      [own("buy_longs_of")]: "0x00",
    });
    assert.equal(answer.block_number, 9783100);
    assert.deepEqual(answer.shorts, []);
    assert.deepEqual(answer.buy_longs, []);
    assert.equal(batches.length, 1);
  });

  test("a read that fails or does not decode declines whole", async () => {
    const { answer } = await accountAt({
      [own("positions_of")]: `${account.positions_of}00`,
    });
    assert.equal(answer.block_number, null);
    assert.equal(answer.shorts, null);
    assert.equal(answer.longs, null);
    assert.equal(answer.buy_longs, null);
  });
});
