import assert from "node:assert/strict";
import { describe, test } from "vitest";
import {
  ErrorEnvelopeSchema,
  successEnvelopeSchema,
} from "../schemas-src/envelope.ts";
import { ChainTokenomicsArtifactSchema } from "../schemas-src/routes/chain-tokenomics.ts";
import {
  BLOCK_SECONDS,
  BLOCKS_PER_DAY,
  buildChainTokenomics,
  halvingThresholdRao,
  MAX_SUPPLY_TAO,
  TOKENOMICS_SCHEDULE_HALVINGS,
} from "../src/chain-tokenomics.ts";
import { MCP_TOOLS } from "../src/mcp-server.ts";
import { handleGraphQLRequest } from "../src/graphql.ts";
import { projectDeregistrationRanking } from "../src/subnet-deregistration-ranking.ts";
import { createLocalArtifactEnv } from "../scripts/lib.ts";
import { handleRequest } from "../workers/api.ts";
import { parseJsonBody, type Row } from "./row-type.ts";

const CAPTURED_AT = "2026-12-07T00:00:00.000Z";

const REMOVAL = {
  mode: "recycle",
  burned_tao: 3_677,
  recycled_tao: 5,
  burned_last_block_rao: "139435238",
  recycled_last_block_rao: "0",
  issuance_accounting_gap_rao: "-9007199254740993",
};

function removalCapture() {
  return capture({
    chain_state: {
      block: 9_760_000,
      total_issuance_tao: 11_800_000,
      tao_removal: REMOVAL,
      staker_yield_half_life_blocks: "50400",
      staker_yield_half_life_defaulted: true,
    },
  });
}

// Past the first halving (10.5M), short of the second (15.75M); root's reserve
// and a string-typed reserve, as the capture carries both forms.
function capture(overrides: Row = {}): Row {
  return {
    captured_at: CAPTURED_AT,
    chain_state: { block: 7_250_000, total_issuance_tao: 11_800_000 },
    subnets: [
      { netuid: 0, tao_in_pool_tao: 5_618_000 },
      { netuid: 1, tao_in_pool_tao: 1_000_000 },
      { netuid: 2, tao_in_pool_tao: "500000.5" },
    ],
    summary: { total_root_value_tao: "6619000" },
    tao_usd: { usd_per_tao: 400 },
    ...overrides,
  };
}

describe("buildChainTokenomics", () => {
  test("reads the supply, halving and emission from the issuance", () => {
    const data = buildChainTokenomics(capture());
    assert.ok(data);
    assert.equal(ChainTokenomicsArtifactSchema.safeParse(data).success, true);
    assert.equal(data.block, 7_250_000);
    assert.equal(data.captured_at, CAPTURED_AT);
    assert.equal(data.max_supply_tao, 21_000_000);
    assert.equal(data.total_issuance_tao, 11_800_000);
    assert.equal(data.unissued_tao, 9_200_000);
    assert.equal(data.issued_fraction, 11_800_000 / 21_000_000);
    assert.equal(data.halvings, 1);
    assert.equal(data.block_emission_tao, 0.5);
    assert.equal(data.daily_emission_tao, 3_600);
  });

  test("the next halving is the runtime's threshold, its date the earliest", () => {
    const next = buildChainTokenomics(capture())!.next_halving;
    assert.equal(next.halving, 2);
    assert.equal(next.starts_at_issuance_tao, 15_750_000);
    assert.equal(next.remaining_tao, 3_950_000);
    assert.equal(next.blocks_at_current_rate, 7_900_000);
    assert.equal(
      next.earliest_at,
      new Date(
        Date.parse(CAPTURED_AT) + 7_900_000 * BLOCK_SECONDS * 1000,
      ).toISOString(),
    );
  });

  test("a remainder short of a whole block still needs that block", () => {
    const next = buildChainTokenomics(
      capture({
        chain_state: { block: 1, total_issuance_tao: 15_749_999.75 },
        subnets: [],
      }),
    )!.next_halving;
    assert.equal(next.remaining_tao, 0.25);
    assert.equal(next.blocks_at_current_rate, 1);
  });

  test("the schedule halves from 1 TAO a block, marking what is reached", () => {
    const { schedule } = buildChainTokenomics(capture())!;
    assert.equal(schedule.length, TOKENOMICS_SCHEDULE_HALVINGS + 1);
    assert.deepEqual(schedule[0], {
      halving: 0,
      starts_at_issuance_tao: 0,
      block_emission_tao: 1,
      daily_emission_tao: BLOCKS_PER_DAY,
      reached: true,
    });
    assert.equal(schedule[1]!.starts_at_issuance_tao, 10_500_000);
    assert.equal(schedule[1]!.reached, true);
    assert.equal(schedule[2]!.starts_at_issuance_tao, 15_750_000);
    assert.equal(schedule[2]!.reached, false);
    assert.equal(schedule[3]!.starts_at_issuance_tao, 18_375_000);
    assert.equal(schedule[8]!.block_emission_tao, 1 / 256);
  });

  test("every listed threshold is exact in rao", () => {
    for (let n = 0; n <= TOKENOMICS_SCHEDULE_HALVINGS; n += 1) {
      const threshold = halvingThresholdRao(n);
      const remainder = 21_000_000_000_000_000n - threshold;
      assert.equal(remainder << BigInt(n), 21_000_000_000_000_000n);
    }
    assert.equal(MAX_SUPPLY_TAO, 21_000_000);
  });

  test("reserves plus the residual sum to issuance", () => {
    const { holdings, total_issuance_tao } = buildChainTokenomics(capture())!;
    assert.deepEqual(holdings, {
      subnet_reserves_tao: 1_500_000.5,
      root_reserve_tao: 5_618_000,
      outside_reserves_tao: 4_681_999.5,
      subnet_count: 2,
    });
    assert.equal(
      holdings!.subnet_reserves_tao +
        holdings!.root_reserve_tao +
        holdings!.outside_reserves_tao,
      total_issuance_tao,
    );
  });

  test("a change of removal mode leaves previous burns in the issuance residual", () => {
    for (const mode of ["burn", "recycle", null]) {
      const tao_removal = { mode, burned_tao: 3_677, recycled_tao: 5 };
      const result = buildChainTokenomics(
        capture({
          chain_state: {
            block: 9_760_000,
            total_issuance_tao: 11_800_000,
            tao_removal,
          },
        }),
      )!;
      assert.deepEqual(result.tao_removal, tao_removal);
      assert.equal(result.holdings!.outside_reserves_tao, 4_681_999.5);
      assert.equal(result.issued_value_usd, 11_800_000 * 400);
      assert.equal(result.next_halving.remaining_tao, 3_950_000);
    }
  });

  test("removal accounting is carried as the capture wrote it", () => {
    assert.equal(buildChainTokenomics(capture())!.tao_removal, null);
    const read = (tao_removal: unknown) => {
      const data = buildChainTokenomics(
        capture({
          chain_state: {
            block: 7_250_000,
            total_issuance_tao: 11_800_000,
            tao_removal,
          },
        }),
      )!;
      assert.equal(ChainTokenomicsArtifactSchema.safeParse(data).success, true);
      return data.tao_removal;
    };
    assert.deepEqual(
      read({ mode: "burn", burned_tao: 3_677, recycled_tao: "1.5" }),
      { mode: "burn", burned_tao: 3_677, recycled_tao: 1.5 },
    );
    assert.equal(read({ mode: "recycle" })!.mode, "recycle");
    assert.deepEqual(
      read({ mode: "recycle", burned_tao: " ", recycled_tao: "0" }),
      { mode: "recycle", burned_tao: null, recycled_tao: 0 },
    );
    assert.deepEqual(
      read({ mode: "melt", burned_tao: -1, recycled_tao: null }),
      {
        mode: null,
        burned_tao: null,
        recycled_tao: null,
      },
    );
    assert.equal(read("burn"), null);
    assert.deepEqual(read(REMOVAL), REMOVAL);
    const limits = {
      ...REMOVAL,
      burned_last_block_rao: "18446744073709551615",
      issuance_accounting_gap_rao: (-(1n << 127n)).toString(),
    };
    assert.deepEqual(read(limits), limits);
    for (const invalid of [null, 1, "-0", "00", "1.5", "1e9", "9".repeat(40)]) {
      assert.deepEqual(
        read({
          ...REMOVAL,
          burned_last_block_rao: invalid,
          issuance_accounting_gap_rao: invalid,
        }),
        {
          ...REMOVAL,
          burned_last_block_rao: null,
          issuance_accounting_gap_rao: null,
        },
      );
    }
    assert.deepEqual(
      read({
        ...REMOVAL,
        burned_last_block_rao: "-1",
        recycled_last_block_rao: (1n << 64n).toString(),
        issuance_accounting_gap_rao: (1n << 127n).toString(),
      }),
      {
        ...REMOVAL,
        burned_last_block_rao: null,
        recycled_last_block_rao: null,
        issuance_accounting_gap_rao: null,
      },
    );
  });

  test("root stake, price and value come from the capture", () => {
    const data = buildChainTokenomics(capture())!;
    assert.equal(data.root_stake_tao, 6_619_000);
    assert.equal(data.usd_per_tao, 400);
    assert.equal(data.issued_value_usd, 11_800_000 * 400);
  });

  test("a capture with no time, price or summary leaves those null", () => {
    const data = buildChainTokenomics(
      capture({ captured_at: 7, tao_usd: { usd_per_tao: 0 }, summary: null }),
    )!;
    assert.equal(data.captured_at, null);
    assert.equal(data.next_halving.earliest_at, null);
    assert.equal(data.next_halving.blocks_at_current_rate, 7_900_000);
    assert.equal(data.usd_per_tao, null);
    assert.equal(data.issued_value_usd, null);
    assert.equal(data.root_stake_tao, null);
  });

  test("an unparseable time or a negative root stake is not served", () => {
    const data = buildChainTokenomics(
      capture({
        captured_at: "not a time",
        summary: { total_root_value_tao: -1 },
        tao_usd: null,
      }),
    )!;
    assert.equal(data.captured_at, "not a time");
    assert.equal(data.next_halving.earliest_at, null);
    assert.equal(data.root_stake_tao, null);
    assert.equal(data.usd_per_tao, null);
  });

  test("an emission that has halved to zero rao has no block count", () => {
    const data = buildChainTokenomics(
      capture({
        chain_state: { block: 1, total_issuance_tao: 20_999_999.99 },
        subnets: [],
      }),
    );
    assert.ok(data);
    assert.equal(data.block_emission_tao, 0);
    assert.equal(data.next_halving.blocks_at_current_rate, null);
    assert.equal(data.next_halving.earliest_at, null);
    assert.equal(ChainTokenomicsArtifactSchema.safeParse(data).success, true);
  });

  for (const [name, economics] of [
    ["no capture", null],
    ["a non-object capture", [1]],
    ["no chain state", capture({ chain_state: undefined })],
    ["no block", capture({ chain_state: { total_issuance_tao: 1 } })],
    ["no issuance", capture({ chain_state: { block: 1 } })],
    [
      "a negative issuance",
      capture({ chain_state: { block: 1, total_issuance_tao: -1 } }),
    ],
    [
      "an issuance at the ceiling",
      capture({ chain_state: { block: 1, total_issuance_tao: 21_000_000 } }),
    ],
  ] as const) {
    test(`${name} gives no tokenomics`, () => {
      assert.equal(buildChainTokenomics(economics), null);
    });
  }

  for (const [name, subnets] of [
    ["no subnets list", undefined],
    ["an empty subnets list", []],
    ["a non-object entry", [{ netuid: 0, tao_in_pool_tao: 1 }, 5]],
    ["a missing reserve", [{ netuid: 0, tao_in_pool_tao: 1 }, { netuid: 1 }]],
    [
      "a negative reserve",
      [
        { netuid: 0, tao_in_pool_tao: 1 },
        { netuid: 1, tao_in_pool_tao: -1 },
      ],
    ],
    ["no root row", [{ netuid: 1, tao_in_pool_tao: 1 }]],
    [
      "a duplicate root reserve",
      [
        { netuid: 0, tao_in_pool_tao: 1 },
        { netuid: 0, tao_in_pool_tao: 2 },
      ],
    ],
    [
      "reserves above the issuance",
      [
        { netuid: 0, tao_in_pool_tao: 6_000_000 },
        { netuid: 1, tao_in_pool_tao: 6_000_000 },
      ],
    ],
  ] as const) {
    test(`${name} gives no holdings, and the rest still serves`, () => {
      const data = buildChainTokenomics(capture({ subnets }));
      assert.ok(data);
      assert.equal(data.holdings, null);
      assert.equal(data.halvings, 1);
    });
  }

  for (const netuid of [undefined, -1, 0.5, 65_536, 1]) {
    test(`an invalid or duplicate subnet ID (${netuid}) invalidates the reserve split`, () => {
      const subnets = [...capture().subnets, { netuid, tao_in_pool_tao: 1 }];
      const data = buildChainTokenomics(capture({ subnets }))!;
      assert.equal(data.holdings, null);
      assert.equal(data.total_issuance_tao, 11_800_000);
    });
  }
});

const URL = "https://api.metagraph.sh/api/v1/chain/tokenomics";

// The live KV tier cold, so the route reads the committed artifact: the
// fallback every surface on resolveEmissionPipelineEconomics shares.
function envWithArtifact(economics: Row | null): Row {
  return {
    ...createLocalArtifactEnv(),
    METAGRAPH_CONTROL: { get: async () => null },
    METAGRAPH_ARCHIVE: {
      async get(key: string) {
        if (key !== "latest/economics.json" || !economics) return null;
        return { json: async () => economics };
      },
    },
  } as unknown as Row;
}

describe("one GraphQL economics capture", () => {
  async function query(fields: string, data: Row | null) {
    const response = await handleGraphQLRequest(
      new Request("https://api.metagraph.sh/api/v1/graphql", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ query: `{ ${fields} }` }),
      }),
      envWithArtifact(data) as never,
    );
    return (await response.json()) as {
      data?: Row;
      errors?: { extensions: { code: string } }[];
    };
  }

  test("preserves previous-block rao and the source of the yield half-life", async () => {
    const fields = `tao_removal {
      mode burned_tao recycled_tao burned_last_block_rao
      recycled_last_block_rao issuance_accounting_gap_rao
    }`;
    const result = await query(
      `chain_tokenomics { ${fields} }
       economics { chain_state {
         staker_yield_half_life_blocks staker_yield_half_life_defaulted
         ${fields}
       } }`,
      removalCapture(),
    );
    assert.equal(result.errors, undefined);
    assert.deepEqual(result.data, {
      chain_tokenomics: { tao_removal: REMOVAL },
      economics: {
        chain_state: {
          tao_removal: REMOVAL,
          staker_yield_half_life_blocks: "50400",
          staker_yield_half_life_defaulted: true,
        },
      },
    });
  });

  test("ranks only eligible registrations and preserves issuance units", async () => {
    const data = capture({
      chain_state: {
        block: 7_250_000,
        network_immunity_period: 864_000,
        total_issuance_tao: 11_800_000,
        active_subnets: 2,
        subnet_limit: 160,
        subnets_in_cleanup: 0,
        queued_registrations: 0,
        available_slots: 158,
        pruning_required: false,
      },
      subnets: [
        { netuid: 0, registered_at_block: 0, subnet_mechanism: 0 },
        {
          netuid: 1,
          registered_at_block: 1_000_000,
          moving_price_pinned: 0.02,
          subnet_mechanism: 1,
        },
        { netuid: 2, registered_at_block: 7_249_999, subnet_mechanism: 1 },
      ],
    });
    const entry = `netuid rank comparison_price moving_price registered_at_block
      subnet_mechanism immune immune_until_block blocks_until_prunable`;
    const result = await query(
      `deregistration_ranking {
        schema_version block network_immunity_period ranked_count immune_count
        chain_state {
          block total_issuance_tao network_immunity_period active_subnets
          subnet_limit subnets_in_cleanup queued_registrations
          available_slots pruning_required
        }
        ranked { ${entry} } immune { ${entry} } next_to_deregister field_sources
      }`,
      data,
    );
    assert.equal(result.errors, undefined);
    assert.deepEqual(result.data, {
      deregistration_ranking: projectDeregistrationRanking(data),
    });
    const supply = await query(
      `chain_tokenomics {
        schema_version block captured_at max_supply_tao total_issuance_tao
        unissued_tao issued_fraction halvings block_emission_tao daily_emission_tao
        next_halving { halving starts_at_issuance_tao remaining_tao
          blocks_at_current_rate earliest_at }
        schedule { halving starts_at_issuance_tao block_emission_tao
          daily_emission_tao reached }
        holdings { subnet_reserves_tao root_reserve_tao outside_reserves_tao
          subnet_count }
        root_stake_tao usd_per_tao issued_value_usd
        tao_removal { mode burned_tao recycled_tao }
      }`,
      data,
    );
    assert.equal(supply.errors, undefined);
    assert.deepEqual(supply.data, {
      chain_tokenomics: buildChainTokenomics(data),
    });
  });

  test("missing economics cannot become a ranking or a supply", async () => {
    for (const field of ["deregistration_ranking", "chain_tokenomics"]) {
      const result = await query(`${field} { block }`, null);
      assert.equal(
        result.errors?.[0]?.extensions.code,
        field === "chain_tokenomics"
          ? "TOKENOMICS_UNAVAILABLE"
          : "DEREGISTRATION_RANKING_UNAVAILABLE",
      );
    }
  });
});

describe("GET /api/v1/chain/tokenomics", () => {
  test("serves the capture's tokenomics", async () => {
    const res = await handleRequest(
      new Request(URL),
      envWithArtifact(capture()) as never,
      {} as never,
    );
    assert.equal(res.status, 200);
    const body = await parseJsonBody(
      res,
      successEnvelopeSchema(ChainTokenomicsArtifactSchema),
    );
    assert.equal(body.data.block, 7_250_000);
    assert.equal(body.data.halvings, 1);
    assert.equal(body.data.next_halving.starts_at_issuance_tao, 15_750_000);
    assert.equal(body.data.holdings?.subnet_count, 2);
  });

  test("serves previous-block amounts and the signed issuance gap as strings", async () => {
    const res = await handleRequest(
      new Request(URL),
      envWithArtifact(removalCapture()) as never,
      {} as never,
    );
    assert.equal(res.status, 200);
    const body = await parseJsonBody(
      res,
      successEnvelopeSchema(ChainTokenomicsArtifactSchema),
    );
    assert.deepEqual(body.data.tao_removal, REMOVAL);
  });

  test("503s when the capture carries no chain state", async () => {
    const res = await handleRequest(
      new Request(URL),
      envWithArtifact(capture({ chain_state: undefined })) as never,
      {} as never,
    );
    assert.equal(res.status, 503);
    const body = await parseJsonBody(res, ErrorEnvelopeSchema);
    assert.equal(body.error.code, "tokenomics_unavailable");
  });

  test("503s when both economics tiers are cold", async () => {
    const res = await handleRequest(
      new Request(URL),
      envWithArtifact(null) as never,
      {} as never,
    );
    assert.equal(res.status, 503);
  });
});

describe("get_chain_tokenomics", () => {
  function tool() {
    const found = MCP_TOOLS.find((t) => t.name === "get_chain_tokenomics");
    assert.ok(found, "the tool must be registered");
    return found;
  }

  function ctx(economics: Row | null) {
    return {
      env: {},
      readHealthKv: async () => null,
      readArtifact: async () =>
        economics ? { ok: true, data: economics } : { ok: false },
    } as never;
  }

  test("returns what the route serves", async () => {
    const snapshot = removalCapture();
    const data = await tool().handler({}, ctx(snapshot));
    assert.deepEqual(data, buildChainTokenomics(snapshot));
  });

  test("errors when the capture carries no issuance", async () => {
    await assert.rejects(
      async () => await tool().handler({}, ctx(null)),
      /tokenomics_unavailable|no block or total issuance/,
    );
  });
});
