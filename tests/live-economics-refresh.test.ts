// The live-economics refresh cron: the writer for KV `economics:current`.
//
// The gravity of this suite is the KV-shadows-R2 trap. resolveLiveEconomics
// prefers this blob over the published R2 artifact and never inspects a
// per-subnet field, so a dropped key does not fall back -- it deletes the
// field from the API. So the shape assertions here are held against two
// independent references, neither of them hand-written: the artifact builder
// the R2 tier is built with (scripts/lib/economics-artifacts.ts) and the
// published contract itself (schemas-src/shared.ts's `.strict()`
// SubnetEconomicsSchema / ChainStateSchema).
//
// The synthetic chain below carries real finney readings for netuid 64,
// captured 2026-08-03 -- which is why the decoded expectations are checkable
// against what /api/v1/economics served that day (owner_coldkey
// 5FRYKhbm..., owner_hotkey 5CS3g6nV..., registration_cost_tao 0.0005).
import assert from "node:assert/strict";
import { describe, test, vi } from "vitest";
import { pgMockEnv } from "./helpers/pg-mock.ts";

// The neuron aggregate and the alpha-price history come from whichever store
// holds the metagraph, and that is Neon outright now (#10179): the refresh
// resolves its own handle through `readStore`, which builds a
// `new Client(...)`, so the binding this harness used to hand over no longer
// exists. Mocking the module is the seam; see tests/helpers/pg-mock.ts for why
// the controller has to be built inside vi.hoisted.
const { pg } = await vi.hoisted(async () => ({
  pg: (await import("./helpers/pg-mock.ts")).createPgMock(),
}));
vi.mock("pg", () => pg.module);

import emissionFixture from "./fixtures/emission-pipeline.json" with { type: "json" };
import {
  ECONOMICS_STORAGE_MAPS,
  ECONOMICS_STORAGE_VALUES,
  LIVE_ECONOMICS_DEFAULT_RPC_URL,
  LIVE_ECONOMICS_SUBNETS_ARTIFACT_PATH,
  buildSubnetEconomics,
  decodeAccountId,
  decodeLeUintNumber,
  decodeMovingPrice,
  decodeOptionalBool,
  decodePoolLiquidityTaxBps,
  decodeRaoTotal,
  decodeTaoRemovalMode,
  decodeSubnetPrices,
  ALPHA_PRICE_RUNTIME_CALL,
  decodeRaoTao,
  indexNeuronAggregates,
  registrationCapacity,
  refreshLiveEconomics,
  subnetHasChainData,
} from "../src/live-economics-refresh.ts";
import { alphaPriceHistoryCutoff } from "../scripts/lib/load-alpha-price-history.ts";
import {
  ALPHA_PRICE_DAYS_SQL,
  ALPHA_PRICE_HOUR_SQL,
} from "../src/alpha-price-change.ts";
import { buildEconomicsArtifact } from "../scripts/lib/economics-artifacts.ts";
import { TEST_READINESS_METHOD_ENV } from "./helpers/miner-readiness-method.ts";
import { CONTRACT_VERSION } from "../src/contracts.ts";
import {
  CREDITED_FLOW_RUNTIME_API,
  FLOW_PARAMS_RUNTIME_API,
} from "../src/credited-flow-runtime-api.ts";
import { EMISSION_GATE_RUNTIME_API } from "../src/emission-gate-runtime-api.ts";
import { KV_ECONOMICS_CURRENT } from "../src/kv-keys.ts";
import {
  ChainStateSchema,
  SubnetEconomicsSchema,
} from "../schemas-src/shared.ts";

type Row = Record<string, unknown>;
type MapName = keyof typeof ECONOMICS_STORAGE_MAPS;

const PREFIX = "658faa385070e074c85bf6b568cf0555";
const ADDED = "0e30450fc4d507a846032a7fa65d9a43";
const PENDING_TAX = "0600f524fd5f543c88470e23c93948a9";
const TOTAL = "5f3bb7bcd0a076a48abf8c256d221721";
const BLOCK_NUMBER = 8_755_519;
const BLOCK_HASH =
  "0x8f20593270a781885ff658dcfd7de24eb0642363128b4d9204cba1bca02af3c7";

function leHex(value: bigint, byteLen: number): string {
  let out = "";
  let rest = value;
  for (let i = 0; i < byteLen; i += 1) {
    out += Number(rest & 0xffn)
      .toString(16)
      .padStart(2, "0");
    rest >>= 8n;
  }
  return `0x${out}`;
}

const u16 = (n: number) => leHex(BigInt(n), 2);

/** SCALE `Vec<SubnetPrice { netuid: u16, price: u64 }>`, as
 * SwapRuntimeApi_current_alpha_price_all answers. Compact length in mode 0
 * (fewer than 64 entries) or mode 1. */
function subnetPrices(entries: [number, bigint][]): string {
  const n = entries.length;
  const prefix =
    n < 64 ? leHex(BigInt(n << 2), 1) : leHex(BigInt((n << 2) | 1), 2);
  return (
    prefix +
    entries
      .map(
        ([netuid, rao]) =>
          leHex(BigInt(netuid), 2).slice(2) + leHex(rao, 8).slice(2),
      )
      .join("")
  );
}

/** SCALE `Vec<EmissionGateInfo>` for runtime 600 tests. */
function gateInfos(
  entries: {
    netuid: number;
    effectivePrice: number;
    flowRank?: number;
    flowGateMultiplier?: number;
  }[],
): string {
  const n = entries.length;
  const prefix =
    n < 64 ? leHex(BigInt(n << 2), 1) : leHex(BigInt((n << 2) | 1), 2);
  const u64f64 = (value: number) =>
    (BigInt(Math.round(value * 1_000_000)) * (1n << 64n)) / 1_000_000n;
  return (
    prefix +
    entries
      .map(
        (entry) =>
          u16(entry.netuid).slice(2) +
          u128(1n << 64n).slice(2) +
          u128(0n).slice(2) +
          u128(0n).slice(2) +
          u128(u64f64(entry.effectivePrice)).slice(2) +
          u128(1n << 64n).slice(2) +
          u16(entry.flowRank ?? 0).slice(2) +
          u128(u64f64(entry.flowGateMultiplier ?? 1)).slice(2) +
          u128(u64f64(entry.effectivePrice)).slice(2),
      )
      .join("")
  );
}

/** The runtime's price for netuid 64 (rao per alpha), deliberately not the
 * moving average's 0.083842646 so a row that took the wrong one fails. */
const NETUID_64_PRICE_RAO = 84_668_599n;
const u64 = (n: bigint) => leHex(n, 8);
const u128 = (n: bigint) => leHex(n, 16);

/** Real finney readings for netuid 64 (2026-08-03). */
const NETUID_64: Partial<Record<MapName, string>> = {
  alpha_in_pool: u64(2_571_457_878_769_909n),
  alpha_out_pool: u64(3_256_908_869_542_092n),
  tao_in_pool: u64(217_944_967_412_489n),
  subnet_volume: u128(4_853_018_550_832_965n),
  max_uids: u16(256),
  max_validators: u16(64),
  owner_coldkey:
    "0x9498c2810274290765e5f04a1fbbae1fec9f152c5b1d5bf702606deddafa3626",
  owner_hotkey:
    "0x1046ddb9e982f422f9f020aa3f624ef74e9f5aa95b0ecbec5737640f36ee7c34",
  registration_cost: u64(500_000n),
  moving_price: u128(360_101_426n),
  registration_allowed: "0x01",
  miner_burned: u128(1n << 31n), // U96F32 -> exactly 0.5
  emission_enabled: "0x01",
  subtoken_enabled: "0x01",
  first_emission_block: u64(5_228_683n),
  tao_in_emission: u64(12_211_623n),
  excess_tao: u64(52_742_366n),
  alpha_in_emission: u64(144_080_821n),
  alpha_out_emission: u64(1_000_000_000n),
};

/**
 * A subnet the chain answers only ONE item for. Exercises every "absent"
 * default in one row: the true-by-default emission flag, the false-by-default
 * registration/subtoken flags, the null pools and owners, the zeroed emission
 * channels, and max_uids falling back to 0.
 */
const NETUID_9: Partial<Record<MapName, string>> = { tao_in_pool: u64(7n) };

interface ChainState {
  members?: Record<number, string>;
  pendingTax?: Record<number, string>;
  total?: string | null;
  maps: Partial<Record<MapName, Record<number, string>>>;
  values: Partial<Record<keyof typeof ECONOMICS_STORAGE_VALUES, string | null>>;
  header?: unknown;
  spec?: number;
  /** current_alpha_price_all's answer; netuid 9 is deliberately unpriced. */
  prices?: unknown;
  /** get_all_emission_gate_info's answer for runtime 600 tests. */
  gateInfo?: string;
  creditedFlow?: string;
  flowParams?: string;
}

function defaultChain(): ChainState {
  const maps: ChainState["maps"] = {};
  for (const name of Object.keys(ECONOMICS_STORAGE_MAPS) as MapName[]) {
    const entries: Record<number, string> = {};
    if (NETUID_64[name] !== undefined) entries[64] = NETUID_64[name]!;
    if (NETUID_9[name] !== undefined) entries[9] = NETUID_9[name]!;
    maps[name] = entries;
  }
  maps.tao_in_pool![0] = u64(1n);
  return {
    maps,
    values: {
      total_issuance: u64(11_189_382_031_409_947n),
      // theta and q as U64F64 words: 0.75 is exactly representable.
      emission_gate_bar: u128((1n << 64n) / 100n),
      emission_bar_quantile: u128((3n * (1n << 64n)) / 4n),
      emission_bar_rank: u16(48),
      emission_gate_exponent: null,
      // The real mainnet value (#10285), so the deregistration inputs travel
      // the same decode path in the test that they do in production.
      network_immunity_period: u64(864_000n),
      subnet_limit: u16(160),
      cleanup_queue: "0x00",
      registration_queue: "0x00",
    },
    prices: subnetPrices([
      [0, 1_000_000_000n],
      [64, NETUID_64_PRICE_RAO],
    ]),
  };
}

interface RpcCall {
  method: string;
  params: unknown[];
}

/** A fake chain RPC over a ChainState, recording every call. */
function chainFetch(chain: ChainState): {
  impl: typeof fetch;
  calls: RpcCall[];
} {
  const calls: RpcCall[] = [];
  const members = chain.members ?? { 0: "0x01", 9: "0x01", 64: "0x01" };
  const membershipKeys = Object.keys(members)
    .map((id) => "0x" + PREFIX + ADDED + u16(Number(id)).slice(2))
    .sort();
  const mapByHash = new Map<string, Record<number, string>>(
    (Object.keys(ECONOMICS_STORAGE_MAPS) as MapName[]).map((name) => [
      ECONOMICS_STORAGE_MAPS[name],
      chain.maps[name] ?? {},
    ]),
  );
  const valueByHash = new Map<string, string | null>(
    Object.entries(ECONOMICS_STORAGE_VALUES).map(([name, hash]) => [
      hash,
      chain.values[name as keyof typeof ECONOMICS_STORAGE_VALUES] ?? null,
    ]),
  );
  mapByHash.set(ADDED, members);
  mapByHash.set(PENDING_TAX, chain.pendingTax ?? {});
  valueByHash.set(
    TOTAL,
    chain.total === undefined
      ? u16(Object.values(members).filter((v) => v === "0x01").length)
      : chain.total,
  );
  const impl = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as RpcCall;
    calls.push({ method: body.method, params: body.params });
    let result: unknown;
    if (body.method === "chain_getHeader") {
      result = chain.header ?? { number: `0x${BLOCK_NUMBER.toString(16)}` };
    } else if (body.method === "state_getRuntimeVersion") {
      result = { specVersion: chain.spec };
    } else if (body.method === "chain_getFinalizedHead") {
      result = BLOCK_HASH;
    } else if (body.method === "state_getKeysPaged") {
      assert.equal(body.params[0], "0x" + PREFIX + ADDED);
      const after = body.params[2] as string | null;
      const start = after ? membershipKeys.indexOf(after) + 1 : 0;
      result = membershipKeys.slice(start, start + Number(body.params[1]));
    } else if (body.method === "state_queryStorageAt") {
      const keys = body.params[0] as string[];
      result = [
        {
          changes: keys.map((key) => {
            if (key.length === 2 + PREFIX.length + 32)
              return [key, valueByHash.get(key.slice(-32)) ?? null];
            const itemHash = key.slice(2 + PREFIX.length, -4);
            const suffix = key.slice(-4);
            const netuid =
              Number.parseInt(suffix.slice(0, 2), 16) +
              Number.parseInt(suffix.slice(2, 4), 16) * 256;
            return [key, mapByHash.get(itemHash)?.[netuid] ?? null];
          }),
        },
      ];
    } else if (body.method === "state_getStorage") {
      result =
        valueByHash.get((body.params[0] as string).slice(2 + PREFIX.length)) ??
        null;
    } else if (body.method === "state_call") {
      const [method] = body.params;
      if (method === ALPHA_PRICE_RUNTIME_CALL) result = chain.prices;
      else if (method === CREDITED_FLOW_RUNTIME_API)
        result = chain.creditedFlow;
      else if (method === FLOW_PARAMS_RUNTIME_API) result = chain.flowParams;
      else result = chain.gateInfo;
    } else {
      throw new Error(`unexpected method ${body.method}`);
    }
    return {
      ok: true,
      json: async () => ({ result }),
    } as unknown as Response;
  }) as unknown as typeof fetch;
  return { impl, calls };
}

// The published index's `block` is the last registry publish's bulk-call
// height, which is a DIFFERENT and older instant than the block this sweep pins
// -- on the live tier the two were 7206 blocks apart. It is deliberately not
// BLOCK_NUMBER here: setting them equal is what let the row inherit the index's
// stale height without any test noticing.
const INDEX_STALE_BLOCK = BLOCK_NUMBER - 7_206;

const SUBNETS_INDEX = {
  network: "finney",
  subnets: [
    { netuid: 0, slug: "root", name: "Root", block: INDEX_STALE_BLOCK },
    {
      netuid: 64,
      slug: "sn-64",
      name: "Chutes",
      block: INDEX_STALE_BLOCK,
      registered_at_block: 0,
    },
    {
      netuid: 9,
      registered_at_block: 0,
      slug: "sn-9",
      name: "Pretraining",
      block: INDEX_STALE_BLOCK,
    },
  ],
};

const NEURON_ROWS = [
  {
    netuid: 64,
    uid_count: 256,
    validator_count: 21,
    total_stake_alpha: 3_895_629.026,
    max_stake_alpha: 2_114_915.958,
  },
];

const HISTORY_ROWS = [
  { netuid: 64, snapshot_date: "2026-08-01", alpha_price_tao: 0.08 },
  { netuid: 64, snapshot_date: "2026-08-03", alpha_price_tao: 0.09 },
];
// The hour window ALPHA_PRICE_HOUR_SQL answers from the pool samples.
const HOUR_ROWS = [{ netuid: 64, latest_price: 0.0909, prior_price: 0.09 }];

interface HarnessOptions {
  index?: unknown;
  indexOk?: boolean;
  neuronRows?: Row[] | null;
  historyRows?: Row[] | null;
  hourRows?: Row[] | null;
  kv?: boolean;
  db?: boolean;
  /** false: the read store alone, with no native neuron aggregate bound. */
  aggregate?: boolean;
  env?: Row;
}

function harness(options: HarnessOptions = {}) {
  const puts: { key: string; value: string }[] = [];
  const queries: string[] = [];
  const bound: unknown[][] = [];
  // The neuron aggregate is the native state's (`NEURON_AGGREGATE_STORE`); the
  // only SQL left is the alpha-price history, matched by its text.
  const aggregateCalls: number[] = [];
  const neuronRows =
    ("neuronRows" in options ? options.neuronRows : NEURON_ROWS) ?? [];
  pg.control.queries.length = 0;
  pg.control.answers = [
    {
      match: "FROM market.pool_days",
      rows:
        ("historyRows" in options ? options.historyRows : HISTORY_ROWS) ?? [],
    },
    {
      match: "FROM market.pool_samples",
      rows: ("hourRows" in options ? options.hourRows : HOUR_ROWS) ?? [],
    },
  ];
  pg.control.onQuery = (q) => {
    queries.push(q.text);
    bound.push(q.values);
  };
  const env: Row = {
    ...(options.kv === false
      ? {}
      : {
          METAGRAPH_CONTROL: {
            put: async (key: string, value: string) => {
              puts.push({ key, value });
            },
          },
        }),
    // No Hyperdrive is how "nowhere to read from" reaches the refresh now.
    ...(options.db === false ? {} : pgMockEnv()),
    ...(options.aggregate === false
      ? {}
      : {
          NEURON_AGGREGATE_STORE: {
            aggregateRows: async () => {
              aggregateCalls.push(1);
              return neuronRows;
            },
          },
        }),
    ...(options.env ?? {}),
  };
  const readArtifact = async (_env: Env, path: string) => {
    assert.equal(path, LIVE_ECONOMICS_SUBNETS_ARTIFACT_PATH);
    return {
      ok: options.indexOk !== false,
      data: "index" in options ? options.index : SUBNETS_INDEX,
    } as never;
  };
  return {
    env: env as unknown as Env,
    readArtifact,
    puts,
    queries,
    bound,
    aggregateCalls,
  };
}

const NOW = () => Date.parse("2026-08-03T07:35:48.000Z");

describe("live-economics storage item digests", () => {
  test("every item the emission harness also reads uses the SAME digest", () => {
    // The two lanes read the same pallet items at the same pinned block. A
    // digest that drifted here would silently read a different storage item
    // and publish it under the same field name.
    const shared = emissionFixture.item_hashes as Record<string, string>;
    for (const [name, hash] of Object.entries({
      ...ECONOMICS_STORAGE_MAPS,
      ...ECONOMICS_STORAGE_VALUES,
    })) {
      if (shared[name] === undefined) continue;
      assert.equal(hash, shared[name], `digest drift for ${name}`);
    }
    // Guard against the check passing vacuously if the fixture is renamed.
    const overlap = Object.keys({
      ...ECONOMICS_STORAGE_MAPS,
      ...ECONOMICS_STORAGE_VALUES,
    }).filter((name) => shared[name] !== undefined);
    assert.equal(overlap.length, 12);
  });

  test("every digest is a distinct 32-hex item hash", () => {
    const all = Object.values({
      ...ECONOMICS_STORAGE_MAPS,
      ...ECONOMICS_STORAGE_VALUES,
    });
    for (const hash of all) assert.match(hash, /^[0-9a-f]{32}$/);
    assert.equal(new Set(all).size, all.length);
  });
});

describe("live-economics cron wiring", () => {
  test("the cron constant is in the native schedule", async () => {
    // A constant with no matching schedule entry never fires at all, and an
    // entry with no matching constant falls through to the health prober.
    // Both are silent.
    const { LIVE_ECONOMICS_REFRESH_CRON } =
      await import("../workers/config.ts");
    const { scheduledCrons } = await import("./helpers/native-schedule.ts");
    assert.ok(
      scheduledCrons().includes(LIVE_ECONOMICS_REFRESH_CRON),
      `the native schedule declares no "${LIVE_ECONOMICS_REFRESH_CRON}" cron, so the live economics tier never refreshes`,
    );
  });

  // Replaces an earlier test that required refresh-economics.yml to survive as
  // a dispatch-only manual fallback. That fallback is gone on purpose: the
  // estate is Cloudflare-only, and a data lane whose KV key, D1 tables and R2
  // artifact are all bindings the Worker already holds bought nothing from an
  // Actions hop except a third-party trigger dependency and a repository
  // CLOUDFLARE_API_TOKEN (whose missing D1 read permission silently nulled
  // every alpha_price_change_* field in #9189). Recovery is redeploying or
  // hand-triggering the Worker, not clicking Run on a workflow.
  test("the retired Actions data lanes stay retired", async () => {
    const { existsSync } = await import("node:fs");
    const revived = [
      "refresh-economics.yml",
      "refresh-metagraph.yml",
      "sample-emission-gate.yml",
      "check-emission-drift.yml",
    ].filter((name) => existsSync(`.github/workflows/${name}`));
    assert.deepEqual(
      revived,
      [],
      "these lanes run as Worker crons / the poller Container; re-adding the workflow would put a second writer on the same route",
    );
  });
});

describe("live-economics decoders", () => {
  test("decodeRaoTao distinguishes an unknown pool from a measured zero", () => {
    assert.equal(decodeRaoTao(u64(500_000n)), 0.0005);
    assert.equal(decodeRaoTao(undefined), null);
    assert.equal(decodeRaoTao(undefined, true), 0);
    assert.equal(decodeRaoTao("0x00", true), 0);
  });

  test("decodeLeUintNumber rejects short, unprefixed and non-hex words", () => {
    assert.equal(decodeLeUintNumber(u16(256), 2), 256);
    assert.equal(decodeLeUintNumber("0x00", 2), null);
    assert.equal(decodeLeUintNumber("0001", 2), null);
    assert.equal(decodeLeUintNumber(undefined, 2), null);
    assert.equal(decodeLeUintNumber("0xzzzz", 2), null);
  });

  test("decodeOptionalBool treats ABSENCE as the item's own default", () => {
    // SubnetEmissionEnabled defaults TRUE: ~57 subnets carry no entry at all
    // and reading absence as false would mislabel every one of them.
    assert.equal(decodeOptionalBool(undefined, true), true);
    assert.equal(decodeOptionalBool(undefined, false), false);
    assert.equal(decodeOptionalBool("0x00", true), false);
    assert.equal(decodeOptionalBool("0x01", false), true);
    // An unparseable word is not a claim either way.
    assert.equal(decodeOptionalBool("0x0203", true), true);
  });

  test("decodeAccountId encodes AccountId32 to the served SS58", () => {
    assert.equal(
      decodeAccountId(NETUID_64.owner_coldkey),
      "5FRYKhbmfXPDoHdUUDMx27E3HuMvAzwjzFMMq3rNurUhAyS9",
    );
    assert.equal(decodeAccountId("0xdeadbeef"), null);
    assert.equal(decodeAccountId(undefined), null);
  });

  test("decodeMovingPrice reads one I96F32 word at ONE scale", () => {
    // A real finney word for netuid 64: SubnetMovingPrice is I96F32, so the
    // value is bits / 2^32. #9224: this was u64f64 and 2^32 too small.
    assert.equal(decodeMovingPrice(u128(360_101_426n)), 360_101_426 / 2 ** 32);
    assert.equal(decodeMovingPrice(undefined), null);
  });

  test("decodeSubnetPrices reads current_alpha_price_all's SCALE vector", () => {
    // A real answer's first two entries at block 9,644,4xx (2026-12-03):
    // Root at 1 TAO and netuid 1 at 5,227,075 rao.
    const real = decodeSubnetPrices(
      subnetPrices([
        [0, 1_000_000_000n],
        [1, 5_227_075n],
      ]),
    );
    assert.deepEqual(
      [...real],
      [
        [0, 1],
        [1, 0.005227075],
      ],
    );
    // 64 or more entries take the two-byte length prefix, as mainnet's 133 do.
    const many = Array.from({ length: 133 }, (_, i): [number, bigint] => [
      i,
      BigInt(i) * 1_000n,
    ]);
    const decoded = decodeSubnetPrices(subnetPrices(many));
    assert.equal(decoded.size, 133);
    assert.equal(decoded.get(132), 0.000132);
    // The four-byte prefix (mode 2), one entry.
    assert.deepEqual(
      [...decodeSubnetPrices(`0x06000000${"4000"}${"0100000000000000"}`)],
      [[64, 1e-9]],
    );
    // Every byte it cannot account for refuses the whole answer.
    for (const bad of [
      "0x",
      "0x03", // mode 3: a big-integer length is not a subnet list
      "0x01", // mode 1 with one byte
      "0x02", // mode 2 with one byte
      "0x04" + "4000", // one entry promised, two bytes given
      subnetPrices([[1, 1n]]) + "00", // a trailing byte
    ])
      assert.throws(() => decodeSubnetPrices(bad), /current_alpha_price_all/);
  });

  test("indexNeuronAggregates skips unusable netuids and non-finite sums", () => {
    const indexed = indexNeuronAggregates([
      ...NEURON_ROWS,
      null as unknown as Row,
      { netuid: "nope", uid_count: 1 },
      { netuid: -1, uid_count: 1 },
      {
        netuid: 3,
        uid_count: 4,
        total_stake_alpha: null,
        max_stake_alpha: "x",
      },
      // A netuid with no aggregate columns at all -- SQLite's own answer for
      // a group that matched nothing.
      { netuid: 5 },
    ]);
    assert.equal(indexed.size, 3);
    assert.equal(indexed.get(64)!.validator_count, 21);
    assert.deepEqual(indexed.get(3), {
      uid_count: 4,
      validator_count: 0,
      total_stake_alpha: null,
      max_stake_alpha: null,
    });
    assert.deepEqual(indexed.get(5), {
      uid_count: 0,
      validator_count: 0,
      total_stake_alpha: null,
      max_stake_alpha: null,
    });
    assert.equal(indexNeuronAggregates(null).size, 0);
  });

  test("subnetHasChainData is true on a single answered item", () => {
    const maps = Object.fromEntries(
      (Object.keys(ECONOMICS_STORAGE_MAPS) as MapName[]).map((name) => [
        name,
        new Map<number, string>(),
      ]),
    ) as Record<MapName, Map<number, string>>;
    assert.equal(subnetHasChainData(9, maps), false);
    maps.tao_in_pool.set(9, u64(7n));
    assert.equal(subnetHasChainData(9, maps), true);
  });

  test("buildSubnetEconomics falls back for a subnet with no neurons row", () => {
    const maps = Object.fromEntries(
      (Object.keys(ECONOMICS_STORAGE_MAPS) as MapName[]).map((name) => [
        name,
        new Map<number, string>(
          NETUID_64[name] === undefined ? [] : [[64, NETUID_64[name]!]],
        ),
      ]),
    ) as Record<MapName, Map<number, string>>;
    const row = buildSubnetEconomics(64, maps, undefined, new Map());
    assert.equal(row.validator_count, 0);
    assert.equal(row.miner_count, 0);
    assert.equal(row.total_stake_alpha, null);
    assert.equal(row.max_stake_alpha, null);
    // A neurons row present but carrying null stakes is a different case.
    const withNulls = buildSubnetEconomics(
      64,
      maps,
      {
        uid_count: 5,
        validator_count: 2,
        total_stake_alpha: null,
        max_stake_alpha: null,
      },
      new Map(),
    );
    // No sample yet is no yield: the runtime's seed is never published.
    assert.equal("staker_yield_bps" in row, false);
    const sampled = new Map(maps.staker_yield_ema);
    sampled.set(64, u64(2_741_925_931_663n));
    const measured = buildSubnetEconomics(
      64,
      { ...maps, staker_yield_ema: sampled },
      undefined,
      new Map(),
    );
    assert.equal(measured.staker_yield_bps, 2_741.925931663);
    // No price from the runtime is no price, never the moving average.
    assert.equal(row.alpha_price_tao, null);
    assert.equal(row.moving_price_pinned, 360_101_426 / 2 ** 32);
    assert.equal(withNulls.miner_count, 3);
    assert.equal(withNulls.total_stake_alpha, null);
  });
});

describe("finalized registration capacity", () => {
  const cap = u16(160);
  const cleanup = "0x040700";
  const keys = "00".repeat(66);
  const tail = "00".repeat(36);
  const pending = `0x04${keys}00${tail}`;

  test("excludes root and counts occupied cleanup slots", () => {
    assert.deepEqual(registrationCapacity(139, cap, "0x00", "0x00"), {
      active_subnets: 139,
      subnet_limit: 160,
      subnets_in_cleanup: 0,
      queued_registrations: 0,
      available_slots: 21,
      pruning_required: false,
    });
    const full = registrationCapacity(160, cap, null, null);
    assert.equal(full.pruning_required, true);
    assert.equal(full.available_slots, 0);
    const wait = registrationCapacity(159, cap, cleanup, null);
    assert.equal(wait.subnets_in_cleanup, 1);
    assert.equal(wait.available_slots, 0);
    assert.equal(wait.pruning_required, false);
    const taken = registrationCapacity(159, cap, cleanup, pending);
    assert.equal(taken.queued_registrations, 1);
    assert.equal(taken.pruning_required, true);
    // Two entries, the first with an identity and the second without.
    const identity = "010461" + "00".repeat(7);
    const both = "0x08" + keys + identity + tail + keys + "00" + tail;
    assert.equal(
      registrationCapacity(160, cap, null, both).queued_registrations,
      2,
    );
  });

  test("never infers a limit or accepts broken queues", () => {
    for (const raw of [null, "0x01", "0xzzzz"]) {
      const state = registrationCapacity(139, raw, null, null);
      assert.equal(state.subnet_limit, null);
      assert.equal(state.available_slots, null);
      assert.equal(state.pruning_required, null);
    }
    for (const raw of ["0x", "0x01", "0x04", "0x04ff", "0x0000"]) {
      assert.throws(() => registrationCapacity(139, cap, raw, null));
    }
    for (const raw of [
      `0x04${keys}02${tail}`,
      `0x04${keys}0103`,
      pending.slice(0, -2),
      pending + "00",
    ]) {
      assert.throws(() => registrationCapacity(139, cap, null, raw));
    }
  });
});

describe("refreshLiveEconomics", () => {
  test("discovers sparse registrations and never gives a reused ID its old profile", async () => {
    const chain = defaultChain();
    chain.members = { 0: "0x01", 9: "0x00", 64: "0x01", 301: "0x01" };
    chain.maps.network_registered_at = {
      64: u64(8_750_000n),
      301: u64(8_755_518n),
    };
    const { env, readArtifact, puts } = harness();
    const { impl } = chainFetch(chain);
    await refreshLiveEconomics(env, {
      readArtifact,
      fetchImpl: impl,
      now: NOW,
    });
    const blob = JSON.parse(puts[0]!.value);
    assert.equal(blob.chain_state.active_subnets, 2);
    const rows = new Map<number, Row>(
      blob.subnets.map((row: Row) => [row.netuid, row]),
    );
    assert.deepEqual(
      [...rows.keys()].sort((a, b) => a - b),
      [0, 64, 301],
    );
    assert.equal(rows.get(0)!.name, "Root");
    assert.equal(rows.get(301)!.slug, "sn-301");
    assert.equal(rows.get(301)!.registered_at_block, 8_755_518);
    assert.equal(rows.get(64)!.name, "Subnet 64");
    assert.equal(rows.get(64)!.alpha_price_change_1d, null);
    assert.equal(rows.get(64)!.alpha_price_change_1h, null);
  });

  test("publishes reviewed lending state without inventing root holdings", async () => {
    for (const spec of [506, 507, 508, undefined]) {
      const chain = defaultChain();
      const height = spec === 506 ? 9_729_425 : 9_730_747;
      chain.header = { number: "0x" + height.toString(16) };
      chain.spec = spec;
      const { env, readArtifact, puts } = harness();
      const { impl } = chainFetch(chain);
      const result = await refreshLiveEconomics(env, {
        readArtifact,
        fetchImpl: impl,
        now: NOW,
      });
      if (spec === undefined) {
        assert.equal(result.ok, false);
        assert.equal(puts.length, 0);
        continue;
      }
      const blob = JSON.parse(puts[0]!.value);
      const state = ChainStateSchema.parse(blob.chain_state);
      const find = (id: number) =>
        blob.subnets.find((s: Row) => s.netuid === id);
      const root = SubnetEconomicsSchema.parse(find(0));
      const row = SubnetEconomicsSchema.parse(find(64));
      assert.equal(root.basket_live_alpha_rao, undefined);
      if (spec === 506 || spec === 507) {
        assert.equal(state.lending?.total_positions, 0);
        assert.equal(state.lending?.shorting_enabled, false);
        assert.equal(row.basket_live_alpha_rao, "0");
      } else {
        assert.equal(state.lending, undefined);
        assert.equal(row.basket_live_alpha_rao, undefined);
      }
    }
  });

  test("publishes 256 non-root subnets across two membership pages", async () => {
    const chain = defaultChain();
    chain.members = {};
    for (let id = 0; id <= 256; id++) {
      chain.members[id] = "0x01";
      chain.maps.tao_in_pool![id] = u64(1n);
    }
    chain.values.subnet_limit = u16(256);
    const { env, readArtifact, puts } = harness();
    const { impl, calls } = chainFetch(chain);
    await refreshLiveEconomics(env, {
      readArtifact,
      fetchImpl: impl,
      now: NOW,
    });
    const blob = JSON.parse(puts[0]!.value);
    assert.equal(blob.subnets.length, 257);
    assert.equal(blob.chain_state.active_subnets, 256);
    assert.equal(blob.chain_state.pruning_required, true);
    const pages = calls.filter((c) => c.method === "state_getKeysPaged");
    assert.equal(pages.length, 2);
    assert.equal(pages[1]!.params.at(-1), BLOCK_HASH);
  });

  test("incomplete or inconsistent membership preserves the live capture", async () => {
    for (const overrides of [
      { total: null },
      { total: "0x01" },
      { total: u16(4) },
      { members: { 64: "0x01" } },
      { members: { 0: "0x01", 64: "0x02" } },
      // The usual content floor would still accept three rows out of four.
      { members: { 0: "0x01", 9: "0x01", 64: "0x01", 139: "0x01" } },
    ] as Partial<ChainState>[]) {
      const { env, readArtifact, puts } = harness();
      const { impl } = chainFetch({ ...defaultChain(), ...overrides });
      const result = await refreshLiveEconomics(env, {
        readArtifact,
        fetchImpl: impl,
        now: NOW,
      });
      assert.equal(result.ok, false);
      assert.equal(puts.length, 0);
    }
  });

  test("serves miner readiness under the deployment's method, and null without one", async () => {
    const published = async (
      setting: Partial<typeof TEST_READINESS_METHOD_ENV>,
    ) => {
      const { env, readArtifact, puts } = harness();
      const { impl } = chainFetch(defaultChain());
      await refreshLiveEconomics(
        { ...env, ...setting },
        { readArtifact, fetchImpl: impl, now: NOW },
      );
      const blob = JSON.parse(puts[0].value) as Row;
      return (blob.subnets as Row[]).map((row) => row.miner_readiness);
    };
    const scored = await published(TEST_READINESS_METHOD_ENV);
    assert.equal(scored.length, 3);
    assert.ok(scored.every((value) => Number.isInteger(value)));
    assert.deepEqual(await published({}), [null, null, null]);
  });

  test("publishes a blob whose shape matches the R2 builder and the contract", async () => {
    const { env, readArtifact, puts, queries, bound } = harness();
    const { impl, calls } = chainFetch(defaultChain());
    const result = await refreshLiveEconomics(env, {
      readArtifact,
      fetchImpl: impl,
      now: NOW,
      timeoutMs: 5_000,
    });

    assert.deepEqual(result, {
      ok: true,
      written: true,
      block: BLOCK_NUMBER,
      subnet_count: 3,
      with_economics_count: 3,
      captured_at: "2026-08-03T07:35:48.000Z",
    });
    assert.equal(puts.length, 1);
    assert.equal(puts[0].key, KV_ECONOMICS_CURRENT);
    const blob = JSON.parse(puts[0].value) as Row;

    // --- byte-shape parity, against the builder's OWN output ---------------
    // The KV tier shadows the R2 artifact, so the two must agree on the key
    // set or a field disappears from the API rather than falling back. The
    // reference is the builder itself, fed the same inputs -- never a
    // hand-written fixture, which would only ever re-assert this file.
    const reference = buildEconomicsArtifact({
      subnets: SUBNETS_INDEX.subnets,
      economicsByNetuid: new Map(
        (blob.subnets as Row[]).map((row) => [row.netuid as number, row]),
      ),
      generatedAt: "2026-08-03T07:35:48.000Z",
      network: "finney",
      capturedAt: "2026-08-03T07:35:48.000Z",
      chainState: blob.chain_state as Row,
    });
    reference.contract_version = CONTRACT_VERSION;
    assert.deepEqual(
      Object.keys(blob).sort(),
      Object.keys(reference).sort(),
      "top-level key set drifted from the R2 builder",
    );
    for (const row of blob.subnets as Row[]) {
      const referenceRow = (reference.subnets as Row[]).find(
        (candidate) => candidate.netuid === row.netuid,
      )!;
      assert.deepEqual(
        Object.keys(row).sort(),
        Object.keys(referenceRow).sort(),
        `row key set drifted for netuid ${row.netuid}`,
      );
      // ...and against the published contract, which is `.strict()`: an EXTRA
      // key fails here even though it would pass the comparison above.
      SubnetEconomicsSchema.parse(row);
    }
    ChainStateSchema.parse(blob.chain_state);

    // --- the values themselves --------------------------------------------
    assert.equal(blob.contract_version, CONTRACT_VERSION);
    assert.equal(blob.network, "finney");
    assert.equal(blob.captured_at, "2026-08-03T07:35:48.000Z");
    const chutes = (blob.subnets as Row[]).find((row) => row.netuid === 64)!;
    assert.equal(chutes.slug, "sn-64");
    // The PINNED height, not the index's older one: every value on this row was
    // read at blockHash, so stamping the index's publish-time height would
    // claim an instant none of them came from.
    assert.equal(chutes.block, BLOCK_NUMBER);
    assert.notEqual(chutes.block, INDEX_STALE_BLOCK);
    assert.equal(chutes.alpha_in_pool, 2571457.878769909);
    assert.equal(chutes.tao_in_pool_tao, 217944.967412489);
    assert.equal(chutes.subnet_volume_tao, 4853018.550832965);
    assert.equal(chutes.max_uids, 256);
    assert.equal(chutes.max_validators, 64);
    assert.equal(chutes.registration_cost_tao, 0.0005);
    // The runtime's price, not SubnetMovingPrice (0.0838...), which rides
    // beside it as moving_price_pinned.
    assert.equal(chutes.alpha_price_tao, 0.084668599);
    assert.equal(chutes.moving_price_pinned, 360_101_426 / 2 ** 32);
    assert.equal(chutes.miner_burned_fraction, 0.5);
    assert.equal(chutes.first_emission_block, 5228683);
    assert.equal(chutes.alpha_out_emission, 1);
    assert.equal(chutes.registration_allowed, true);
    assert.equal(chutes.registration_allowed_pinned, true);
    assert.equal(
      chutes.owner_coldkey,
      "5FRYKhbmfXPDoHdUUDMx27E3HuMvAzwjzFMMq3rNurUhAyS9",
    );
    assert.equal(
      chutes.owner_hotkey,
      "5CS3g6nVJM6ouns8n9buN9CzFf2C1YDHVcVGRcxoirKs2xbV",
    );
    // Per-UID aggregates come from D1, not from a second chain walk.
    assert.equal(chutes.validator_count, 21);
    assert.equal(chutes.miner_count, 235);
    assert.equal(chutes.total_stake_alpha, 3895629.026);
    assert.equal(chutes.max_stake_alpha, 2114915.958);
    // #7227 change fields come from market.pool_days through the read store
    // (#9189 nulled all four when the read 403'd).
    assert.equal(chutes.alpha_price_change_1d, 12.5);
    // The hour comes from the pool samples' moving price: 0.09 -> 0.0909.
    assert.equal(chutes.alpha_price_change_1h, 1);

    // The sparse subnet takes every absent-value default.
    const sparse = (blob.subnets as Row[]).find((row) => row.netuid === 9)!;
    assert.equal(sparse.tao_in_pool_tao, 7e-9);
    assert.equal(sparse.alpha_in_pool, null);
    assert.equal(sparse.owner_coldkey, null);
    assert.equal(sparse.max_uids, 0);
    assert.equal(sparse.alpha_price_tao, null);
    assert.equal(sparse.emission_enabled, true); // absent means ENABLED
    assert.equal(sparse.registration_allowed, false); // absent means NOT allowed
    assert.equal(sparse.subtoken_enabled, false);
    assert.equal(sparse.excess_tao, 0); // a measured zero, never null
    assert.equal(sparse.first_emission_block, null);
    assert.equal(sparse.miner_burned_fraction, null);
    assert.equal(sparse.alpha_price_change_1d, null);
    assert.equal(sparse.alpha_price_change_1h, null);

    assert.deepEqual(blob.chain_state, {
      block: BLOCK_NUMBER,
      block_hash: BLOCK_HASH,
      total_issuance_tao: 11189382.031409947,
      emission_gate_bar: 0.01,
      emission_bar_quantile: 0.75,
      emission_bar_rank: 48,
      emission_gate_exponent: null,
      emission_gate_exponent_value: null,
      network_immunity_period: 864_000,
      active_subnets: 2,
      subnet_limit: 160,
      subnets_in_cleanup: 0,
      queued_registrations: 0,
      available_slots: 158,
      pruning_required: false,
    });

    // EVERY state read is pinned to the one block hash: the values move every
    // block and theta recomputes on a 360-block boundary, so an unpinned sweep
    // would publish a mix of states that never coexisted.
    const reads = calls.filter((call) => call.method.startsWith("state_"));
    // The total, one membership page and its flags, 22 maps, one batch of
    // nine network parameters and one runtime call.
    assert.equal(reads.length, 27);
    const singles = reads.filter((c) => c.method === "state_getStorage");
    assert.equal(singles.length, 1);
    assert.equal(calls[0]!.method, "chain_getFinalizedHead");
    for (const call of reads) assert.equal(call.params.at(-1), BLOCK_HASH);
    assert.deepEqual(
      calls.filter((call) => call.method === "state_call"),
      [
        {
          method: "state_call",
          params: [ALPHA_PRICE_RUNTIME_CALL, "0x", BLOCK_HASH],
        },
      ],
    );
    // The statement as it reaches the store, pinned as TEXT: the text is the
    // part that has to be right, and the store does not say when it is not.
    // It once read `date('now','-40 days')`, SQLite's spelling, which threw
    // inside refreshLiveEconomics's own try on Postgres and took the whole
    // tick, so no SQL date function may come back. The cutoff is bound, from
    // the shared builder on the tick's own clock, so the refresh rolls no
    // window of its own and the window shares the clock of the rows it bounds.
    assert.equal(queries.length, 2);
    // market.pool_days, never the app.subnet_snapshots view: the view holds a
    // day only where the registry measured the subnet (0087), which on the
    // fleet began 2026-11-27, so 7d and 1m found no prior point and every
    // subnet served them null. #9449: captured_at is selected because the
    // windows are measured in elapsed time, not by subtracting dates.
    assert.equal(queries[0]!.replace(/\$1\b/, "?"), ALPHA_PRICE_DAYS_SQL);
    assert.doesNotMatch(queries[0]!, /subnet_snapshots/);
    assert.doesNotMatch(
      queries[0]!,
      /\bdate\s*\(/i,
      "a SQL date function is the defect this query had; it must stay absent",
    );
    // The cutoff is bound, a YYYY-MM-DD computed on the tick's own clock, so
    // the window and the rows it bounds agree.
    assert.deepEqual(bound[0], [alphaPriceHistoryCutoff(undefined, NOW)]);
    // The hour window's statement binds nothing: it is bounded by the newest
    // sampled block, so it shares the samples' own clock.
    assert.equal(queries[1], ALPHA_PRICE_HOUR_SQL);
    assert.deepEqual(bound[1], []);
  });

  test("a set emission-gate exponent decodes to the small integer h", async () => {
    // UNSET means the runtime default h = 3, which is why it stays null; a SET
    // value must arrive as 3, not as its raw 128-bit word.
    const chain = defaultChain();
    chain.values.emission_gate_exponent = u128(3n * (1n << 64n));
    const { env, readArtifact, puts } = harness();
    const { impl } = chainFetch(chain);
    await refreshLiveEconomics(env, {
      readArtifact,
      fetchImpl: impl,
      now: NOW,
    });
    const blob = JSON.parse(puts[0].value) as Row;
    assert.equal((blob.chain_state as Row).emission_gate_exponent, 3);
    assert.equal((blob.chain_state as Row).emission_gate_exponent_value, 3);
    ChainStateSchema.parse(blob.chain_state);
  });

  test("only whole in-range exponents populate the legacy integer", async () => {
    const unit = 1n << 64n;
    for (const [bits, value, legacy] of [
      [0n, 0, 0],
      [(5n * unit) / 2n, 2.5, null],
      [3n * unit + 1n, 3, null],
      [2_147_483_647n * unit, 2_147_483_647, 2_147_483_647],
      [2_147_483_648n * unit, 2_147_483_648, null],
    ] as const) {
      const chain = defaultChain();
      chain.values.emission_gate_exponent = u128(bits);
      const { env, readArtifact, puts } = harness();
      const { impl } = chainFetch(chain);
      await refreshLiveEconomics(env, {
        readArtifact,
        fetchImpl: impl,
        now: NOW,
      });
      const state = ChainStateSchema.parse(
        JSON.parse(puts[0]!.value).chain_state,
      );
      assert.equal(state.emission_gate_exponent, legacy);
      assert.equal(state.emission_gate_exponent_value, value);
    }
  });

  test("an invalid exponent does not overwrite the last good capture", async () => {
    const chain = defaultChain();
    chain.values.emission_gate_exponent = "0x03";
    const { env, readArtifact, puts } = harness();
    const { impl } = chainFetch(chain);
    const result = await refreshLiveEconomics(env, {
      readArtifact,
      fetchImpl: impl,
      now: NOW,
    });
    assert.equal(result.ok, false);
    assert.equal(puts.length, 0);
  });

  test("unwritten gate parameters read as null, never as invented zeroes", async () => {
    // A chain where governance never wrote the bar or the quantile: theta null
    // disables the gate outright, which is a real state -- not a zero.
    const chain = defaultChain();
    chain.values.emission_gate_bar = null;
    chain.values.emission_bar_quantile = null;
    const { env, readArtifact, puts } = harness();
    const { impl } = chainFetch(chain);
    await refreshLiveEconomics(env, {
      readArtifact,
      fetchImpl: impl,
      now: NOW,
    });
    const chainState = (JSON.parse(puts[0].value) as Row).chain_state as Row;
    assert.equal(chainState.emission_gate_bar, null);
    assert.equal(chainState.emission_bar_quantile, null);
    assert.equal(chainState.total_issuance_tao, 11189382.031409947);
    ChainStateSchema.parse(chainState);
  });

  test("an unreadable TotalIssuance drops chain_state rather than faking it", async () => {
    // A block number with no issuance is provenance that proves nothing: every
    // share is checked against the issuance-derived block emission. The key is
    // ABSENT, not null, which is the degraded shape the schema documents.
    const chain = defaultChain();
    chain.values.total_issuance = null;
    const { env, readArtifact, puts } = harness();
    const { impl } = chainFetch(chain);
    const result = await refreshLiveEconomics(env, {
      readArtifact,
      fetchImpl: impl,
      now: NOW,
    });
    assert.equal(result.ok, true);
    const blob = JSON.parse(puts[0].value) as Row;
    assert.equal("chain_state" in blob, false);
  });

  test("a node answering nothing SKIPS the write -- the content floor", async () => {
    // Zero rows must never overwrite a good live value: the serve path keeps
    // the last KV blob (or falls back to R2) instead.
    const chain = defaultChain();
    for (const name of Object.keys(chain.maps) as MapName[]) {
      chain.maps[name] = {};
    }
    const { env, readArtifact, puts } = harness();
    const { impl } = chainFetch(chain);
    const result = await refreshLiveEconomics(env, {
      readArtifact,
      fetchImpl: impl,
      now: NOW,
    });
    assert.deepEqual(result, {
      ok: false,
      written: false,
      reason: "content_floor:no-economics-rows",
      block: BLOCK_NUMBER,
      subnet_count: 3,
      with_economics_count: 0,
    });
    assert.equal(puts.length, 0);
  });

  test("a half-answered sweep SKIPS the write -- below the floor ratio", async () => {
    const chain = defaultChain();
    for (const name of Object.keys(chain.maps) as MapName[]) {
      delete chain.maps[name]![0];
      delete chain.maps[name]![64];
      delete chain.maps[name]![9];
    }
    chain.maps.tao_in_pool![64] = u64(1n);
    const index = {
      network: "finney",
      subnets: [
        ...SUBNETS_INDEX.subnets,
        { netuid: 1, slug: "sn-1", name: "Apex", block: BLOCK_NUMBER },
      ],
    };
    const { env, readArtifact, puts } = harness({ index });
    const { impl } = chainFetch(chain);
    const result = await refreshLiveEconomics(env, {
      readArtifact,
      fetchImpl: impl,
      now: NOW,
    });
    assert.equal(result.reason, "content_floor:below-floor (1 of ~3)");
    assert.equal(puts.length, 0);
  });

  test("a chain failure leaves the last good KV value untouched", async () => {
    const { env, readArtifact, puts } = harness();
    const impl = (async () =>
      ({
        ok: false,
        status: 503,
      }) as unknown as Response) as unknown as typeof fetch;
    const result = await refreshLiveEconomics(env, {
      readArtifact,
      fetchImpl: impl,
      now: NOW,
    });
    assert.deepEqual(result, {
      ok: false,
      written: false,
      reason: "unreachable",
    });
    assert.equal(puts.length, 0);
  });

  test("a price call that answers nothing usable SKIPS the write", async () => {
    // A blob without the runtime's price would publish every subnet unpriced
    // (or, worse, priced by something else); the last good blob keeps serving.
    for (const prices of [null, "0x04"]) {
      const { env, readArtifact, puts } = harness();
      const { impl } = chainFetch({ ...defaultChain(), prices });
      const result = await refreshLiveEconomics(env, {
        readArtifact,
        fetchImpl: impl,
        now: NOW,
      });
      assert.deepEqual(result, {
        ok: false,
        written: false,
        reason: "unreachable",
      });
      assert.equal(puts.length, 0);
    }
  });

  test("a non-Error rejection is contained too", async () => {
    const { env, puts } = harness();
    const result = await refreshLiveEconomics(env, {
      readArtifact: () => Promise.reject("artifact store exploded"),
      now: NOW,
    });
    assert.deepEqual(result, {
      ok: false,
      written: false,
      reason: "unreachable",
    });
    assert.equal(puts.length, 0);
  });

  // Replaces a PAIR of tests -- "an empty D1 answer" and "a null-results D1
  // answer" -- which are now the same test. D1's envelope could be `null` or
  // `{results: null}`, and the refresh guards both with `rows?.results`; the
  // read store cannot produce either, because the read store always answers
  // `{results: <array>}`. So the only reachable "nothing came back" is an
  // empty array, and asserting the unreachable shapes would prove nothing.
  test("an empty store answer degrades to zeroed aggregates, never a throw", async () => {
    const { env, readArtifact, puts } = harness({
      neuronRows: [],
      historyRows: [],
    });
    const { impl } = chainFetch(defaultChain());
    const result = await refreshLiveEconomics(env, {
      readArtifact,
      fetchImpl: impl,
      now: NOW,
    });
    assert.equal(result.ok, true);
    const blob = JSON.parse(puts[0].value) as Row;
    const chutes = (blob.subnets as Row[]).find((row) => row.netuid === 64)!;
    // Zeroed COUNTS but NULL sums: "no neurons row" is not "zero stake", and
    // collapsing the two would publish a measured zero for something never
    // measured.
    assert.equal(chutes.validator_count, 0);
    assert.equal(chutes.total_stake_alpha, null);
    assert.equal(chutes.alpha_price_change_1d, null);
  });

  test("a non-string network and non-integer netuids are dropped, not published", async () => {
    const { env, readArtifact, puts } = harness({
      index: {
        network: 42,
        subnets: [
          ...SUBNETS_INDEX.subnets,
          null,
          { netuid: "sixty-four", slug: "bogus", name: "Bogus" },
        ],
      },
    });
    const { impl } = chainFetch(defaultChain());
    const result = await refreshLiveEconomics(env, {
      readArtifact,
      fetchImpl: impl,
      now: NOW,
    });
    assert.equal(result.subnet_count, 3);
    const blob = JSON.parse(puts[0].value) as Row;
    assert.equal(blob.network, null);
  });

  test("declines without a reader, a KV binding or any store", async () => {
    const { env } = harness();
    assert.deepEqual(await refreshLiveEconomics(env), {
      ok: false,
      reason: "reader_unavailable",
    });
    const noKv = harness({ kv: false });
    assert.deepEqual(
      await refreshLiveEconomics(noKv.env, { readArtifact: noKv.readArtifact }),
      { ok: false, reason: "kv_binding_missing" },
    );
    // "store_unavailable" rather than "d1_binding_missing" (#10158): the read
    // follows whichever store owns neurons and subnet_snapshots, so an absent
    // D1 is only one of the two ways to have nowhere to read from.
    const noDb = harness({ db: false });
    assert.deepEqual(
      await refreshLiveEconomics(noDb.env, { readArtifact: noDb.readArtifact }),
      { ok: false, reason: "store_unavailable" },
    );
  });

  test("a read store without the native neuron aggregate is no store, and never reads `neurons`", async () => {
    // The relational `neurons` table is no longer written: falling back to it
    // published a frozen aggregate under a fresh timestamp.
    const { env, readArtifact, puts, queries, aggregateCalls } = harness({
      aggregate: false,
    });
    assert.deepEqual(await refreshLiveEconomics(env, { readArtifact }), {
      ok: false,
      reason: "store_unavailable",
    });
    assert.equal(puts.length, 0);
    assert.equal(aggregateCalls.length, 0);
    assert.deepEqual(
      queries.filter((text) => /\bneurons\b/.test(text)),
      [],
    );
  });

  test("declines on an unavailable or empty registry index", async () => {
    const unavailable = harness({ indexOk: false });
    assert.deepEqual(
      await refreshLiveEconomics(unavailable.env, {
        readArtifact: unavailable.readArtifact,
      }),
      { ok: false, reason: "subnets_artifact_unavailable" },
    );
    // A read that succeeded but carries no rows is a BROKEN input, not an
    // empty network -- publishing from it would wipe the live tier.
    const empty = harness({ index: null });
    assert.deepEqual(
      await refreshLiveEconomics(empty.env, {
        readArtifact: empty.readArtifact,
      }),
      { ok: false, reason: "no_subnets_in_index" },
    );
  });

  test("the RPC endpoint falls back var -> head-poller var -> public archive", async () => {
    const seen: string[] = [];
    const spy = (async (url: string) => {
      seen.push(String(url));
      throw new Error("stop");
    }) as unknown as typeof fetch;
    for (const [env, expected] of [
      [{ LIVE_ECONOMICS_RPC_URL: "https://own.test" }, "https://own.test"],
      [{ CHAIN_HEAD_RPC_URL: "https://head.test" }, "https://head.test"],
      [{}, LIVE_ECONOMICS_DEFAULT_RPC_URL],
    ] as [Row, string][]) {
      const { readArtifact, env: harnessEnv } = harness({ env });
      await refreshLiveEconomics(harnessEnv, {
        readArtifact,
        fetchImpl: spy,
        now: NOW,
      });
      assert.equal(seen.at(-1), expected);
    }
  });

  test("defaults its clock to the real one when no seam is injected", async () => {
    const before = Date.now();
    const { env, readArtifact, puts } = harness();
    const { impl } = chainFetch(defaultChain());
    const result = await refreshLiveEconomics(env, {
      readArtifact,
      fetchImpl: impl,
    });
    assert.equal(result.ok, true);
    const stamped = Date.parse(
      (JSON.parse(puts[0].value) as Row).captured_at as string,
    );
    assert.ok(stamped >= before && stamped <= Date.now());
  });
});

test("native live economics reads the aggregate capability before relational ownership", async () => {
  const aggregateRows = vi.fn(async () => NEURON_ROWS);
  const queries: string[] = [];
  const query = async <Row>(text: string) => {
    queries.push(text);
    if (text.includes("FROM market.pool_samples")) return HOUR_ROWS as Row[];
    assert(text.includes("FROM market.pool_days"));
    return HISTORY_ROWS as Row[];
  };
  const { env, readArtifact, puts } = harness({
    env: {
      NEURON_AGGREGATE_STORE: { aggregateRows },
      NATIVE_READ_STORE: {
        tables: ["subnet_snapshots"],
        store: { query, first: async () => null },
      },
    },
  });
  const { impl } = chainFetch(defaultChain());
  const result = await refreshLiveEconomics(env, {
    readArtifact,
    fetchImpl: impl,
    now: NOW,
    timeoutMs: 5000,
  });
  assert.equal(result.ok, true);
  assert.equal(puts.length, 1);
  assert.equal(aggregateRows.mock.calls.length, 1);
  assert.equal(queries.length, 2);
});
describe("pending pool tax at the pinned post-state", () => {
  const tuple = (start: bigint, tao: bigint, alpha: bigint) =>
    u64(start) + u64(tao).slice(2) + u64(alpha).slice(2);
  const read = async (spec: number, height: number, raw: string) => {
    const chain = defaultChain();
    chain.header = { number: "0x" + height.toString(16) };
    chain.spec = spec;
    chain.gateInfo = gateInfos([]);
    chain.pendingTax = { 0: raw, 64: raw };
    const { env, readArtifact, puts } = harness();
    const { impl, calls } = chainFetch(chain);
    const result = await refreshLiveEconomics(env, {
      readArtifact,
      fetchImpl: impl,
      now: NOW,
    });
    assert.equal(result.ok, true);
    const blob = JSON.parse(puts[0]!.value);
    const row = (netuid: number) =>
      SubnetEconomicsSchema.parse(
        blob.subnets.find((r: Row) => r.netuid === netuid),
      );
    const prefix = "0x" + PREFIX + PENDING_TAX;
    const batches = calls.filter(
      (c) =>
        c.method === "state_queryStorageAt" &&
        (c.params[0] as string[]).some((key) => key.startsWith(prefix)),
    );
    assert.deepEqual(
      batches.map((c) => c.params),
      spec < 509
        ? []
        : [[[0, 9, 64].map((n) => prefix + u16(n).slice(2)), BLOCK_HASH]],
    );
    assert.equal(row(0).pending_pool_tax, undefined);
    assert.equal(row(9).pending_pool_tax, spec < 509 ? undefined : null);
    return row(64).pending_pool_tax;
  };

  test("one pinned batch from 509, preserving both u64 quantities without a gate row", async () => {
    const exact = tuple(9_750_433n, 9_007_199_254_740_993n, (1n << 64n) - 1n);
    assert.equal(await read(508, 9_750_432, exact), undefined);
    assert.deepEqual(await read(509, 9_750_433, exact), {
      start_block: "9750433",
      tao_removed_rao: "9007199254740993",
      alpha_recycled_rao: "18446744073709551615",
    });
    assert.deepEqual(await read(600, 9_760_000, tuple(9_759_930n, 0n, 1n)), {
      start_block: "9759930",
      tao_removed_rao: "0",
      alpha_recycled_rao: "1",
    });
  });

  test("malformed and future intervals cannot become measured totals", async () => {
    const valid = tuple(9_759_930n, 3n, 2n);
    for (const raw of [
      valid.slice(0, -2),
      valid + "00",
      tuple(0n, 1n, 2n),
      tuple(9_760_001n, 1n, 2n),
    ]) {
      assert.equal(await read(600, 9_760_000, raw), null);
    }
  });
});

describe("runtime 509+ maturity and gate switches", () => {
  test.each([
    { height: 9_750_432, spec: 508, inspect: false },
    { height: 9_750_433, spec: 509, inspect: true },
  ])(
    "live economics at $height uses post-state runtime $spec",
    async ({ height, spec, inspect }) => {
      const chain = defaultChain();
      chain.header = { number: "0x" + height.toString(16) };
      chain.spec = spec;
      chain.values.price_gate_enabled = "0x00";
      chain.values.flow_gate_enabled = "0x01";
      chain.values.flow_price_maturity_lambda = u128(1n << 64n);
      chain.gateInfo = gateInfos([
        { netuid: 64, effectivePrice: 0.5, flowGateMultiplier: 0.25 },
      ]);
      // Netuid 9 has no gate row, but the flow API includes unranked subnets.
      chain.creditedFlow =
        "0x04" +
        u16(9).slice(2) +
        u128(-2n).slice(2) +
        u128(1n << 63n).slice(2) +
        u128(-5n << 31n).slice(2) +
        u16(0).slice(2);
      chain.flowParams =
        "0x01" +
        u64(9_750_433n).slice(2) +
        "0001" +
        u128(1n << 64n).slice(2) +
        "00".repeat(106);
      const { env, readArtifact, puts } = harness();
      const { impl, calls } = chainFetch(chain);
      const result = await refreshLiveEconomics(env, {
        readArtifact,
        fetchImpl: impl,
        now: NOW,
      });
      assert.equal(result.ok, true);
      assert.deepEqual(
        calls.filter((call) => call.method === "state_getRuntimeVersion"),
        [{ method: "state_getRuntimeVersion", params: [BLOCK_HASH] }],
      );
      assert.deepEqual(
        calls
          .filter(
            (call) =>
              call.method === "state_call" &&
              call.params[0] === EMISSION_GATE_RUNTIME_API,
          )
          .map((call) => call.params),
        inspect ? [[EMISSION_GATE_RUNTIME_API, "0x", BLOCK_HASH]] : [],
      );
      const blob = JSON.parse(puts[0]!.value);
      const state = blob.chain_state;
      const row = blob.subnets.find((r: Row) => r.netuid === 64);
      for (const method of [CREDITED_FLOW_RUNTIME_API, FLOW_PARAMS_RUNTIME_API])
        assert.deepEqual(
          calls
            .filter((call) => call.params[0] === method)
            .map((call) => call.params),
          inspect ? [[method, "0x", BLOCK_HASH]] : [],
        );
      assert.equal(
        state.flow_params?.start_block,
        inspect ? "9750433" : undefined,
      );
      assert.equal(row.credited_flow, undefined);
      const unranked = blob.subnets.find((r: Row) => r.netuid === 9);
      assert.deepEqual(
        unranked.credited_flow,
        inspect
          ? {
              net_rao: "-2",
              unmatured_rao: "0.5",
              credited_rao: "-2.5",
              flow_rank: 0,
            }
          : undefined,
      );
      ChainStateSchema.parse(state);
      SubnetEconomicsSchema.parse(unranked);
      assert.equal(state.spec_version, spec);
      assert.equal(row.emission_gate?.flow_rank, inspect ? 0 : undefined);
      assert.equal(
        blob.subnets.find((r: Row) => r.netuid === 9).emission_gate,
        undefined,
      );
      assert.deepEqual(
        [
          state.emission_price_gate_enabled,
          state.emission_flow_gate_enabled,
          state.emission_price_maturity_lambda,
          row.emission_effective_price,
          row.emission_flow_gate_multiplier,
        ],
        inspect
          ? [false, true, 1, 0.5, 0.25]
          : [undefined, undefined, undefined, undefined, undefined],
      );
    },
  );

  test("runtime 600 defaults absent gate flags and leaves lambda null", async () => {
    const chain = defaultChain();
    chain.header = { number: "0x" + (9_760_000).toString(16) };
    chain.spec = 600;
    chain.gateInfo = gateInfos([{ netuid: 64, effectivePrice: 0.5 }]);
    const { env, readArtifact, puts } = harness();
    const { impl } = chainFetch(chain);
    const result = await refreshLiveEconomics(env, {
      readArtifact,
      fetchImpl: impl,
      now: NOW,
    });
    assert.equal(result.ok, true);
    const blob = JSON.parse(puts[0]!.value);
    assert.equal(blob.chain_state.emission_price_gate_enabled, true);
    assert.equal(blob.chain_state.emission_flow_gate_enabled, false);
    assert.equal(blob.chain_state.emission_price_maturity_lambda, null);
    // ValueQuery defaults do not prove a measurement of the previous block.
    assert.equal(blob.chain_state.staker_yield_half_life_blocks, "50400");
    assert.equal(blob.chain_state.staker_yield_half_life_defaulted, true);
    assert.deepEqual(blob.chain_state.tao_removal, {
      mode: "burn",
      burned_tao: 0,
      recycled_tao: 0,
      burned_last_block_rao: null,
      recycled_last_block_rao: null,
      issuance_accounting_gap_rao: null,
    });
    assert.equal(blob.chain_state.pool_liquidity_tax_bps, 0);
  });

  test("an absent removal item is its runtime default, in either absent form", () => {
    for (const absent of [undefined, null]) {
      assert.equal(decodeTaoRemovalMode(absent), "burn");
      assert.equal(decodeRaoTotal(absent), 0);
      assert.equal(decodePoolLiquidityTaxBps(absent), 0);
    }
    assert.equal(decodeTaoRemovalMode("0x00"), "burn");
    assert.equal(decodeTaoRemovalMode("0x01"), "recycle");
    assert.equal(decodeTaoRemovalMode("0x02"), null);
    assert.equal(decodeRaoTotal(u64(2_500_000_000n)), 2.5);
    assert.equal(decodeRaoTotal("0x01"), null);
    assert.equal(decodePoolLiquidityTaxBps("0x8813"), 5_000);
    assert.equal(decodePoolLiquidityTaxBps("0x8913"), null);
    assert.equal(decodePoolLiquidityTaxBps("0xffff"), null);
    assert.equal(decodePoolLiquidityTaxBps("0x0807ff"), null);
    const rate = ChainStateSchema.shape.pool_liquidity_tax_bps;
    assert.equal(rate.safeParse(5_000).success, true);
    assert.equal(rate.safeParse(5_001).success, false);
  });

  test("captures the removal mode, its totals and the pool liquidity tax", async () => {
    const read = async (values: ChainState["values"], spec = 600) => {
      const chain = defaultChain();
      chain.header = { number: "0x" + (9_760_000).toString(16) };
      chain.spec = spec;
      chain.gateInfo = gateInfos([{ netuid: 64, effectivePrice: 0.5 }]);
      Object.assign(chain.values, values);
      const { env, readArtifact, puts } = harness();
      const { impl, calls } = chainFetch(chain);
      const result = await refreshLiveEconomics(env, {
        readArtifact,
        fetchImpl: impl,
        now: NOW,
      });
      assert.equal(result.ok, true);
      const keys = calls
        .filter(
          (c) =>
            c.method === "state_queryStorageAt" && c.params[1] === BLOCK_HASH,
        )
        .flatMap((c) => c.params[0] as string[]);
      for (const digest of [
        "2691b8e1bf51be46f2d523e670d5ec1c",
        "e150f83c641b0a98017a2dd1122d5ab9",
        "c4e932510daf776c59b31dac102cd9b7",
        "89db9ac8a3964344aae4ef9860d9772e",
      ]) {
        assert.equal(keys.includes("0x" + PREFIX + digest), spec >= 508);
      }
      const state = JSON.parse(puts[0]!.value).chain_state;
      assert.equal(ChainStateSchema.safeParse(state).success, true);
      return state;
    };
    const live = await read({
      tao_removal_mode: "0x00",
      total_tao_burned: u64(3_677_000_000_000n),
      total_tao_recycled: u64(1_500_000_000n),
      pool_liquidity_tax_bps: "0x0807",
      // Finney 9,768,079, previous-block counters and migration gap.
      tao_burned_last_block: "0xe69c4f0800000000",
      tao_recycled_last_block: "0x0000000000000000",
      issuance_accounting_gap: "0x00000000000000000000000000000000",
      staker_yield_half_life_blocks: null,
    });
    assert.deepEqual(live.tao_removal, {
      mode: "burn",
      burned_tao: 3_677,
      recycled_tao: 1.5,
      burned_last_block_rao: "139435238",
      recycled_last_block_rao: "0",
      issuance_accounting_gap_rao: "0",
    });
    assert.equal(live.staker_yield_half_life_blocks, "50400");
    assert.equal(live.staker_yield_half_life_defaulted, true);
    assert.equal(live.pool_liquidity_tax_bps, 1_800);
    const explicit = await read(
      {
        tao_burned_last_block: u64(0n),
        tao_recycled_last_block: u64((1n << 64n) - 1n),
        issuance_accounting_gap: u128((1n << 128n) - 9007199254740993n),
        staker_yield_half_life_blocks: u64(50_400n),
      },
      508,
    );
    assert.equal(explicit.tao_removal.burned_last_block_rao, "0");
    assert.equal(
      explicit.tao_removal.recycled_last_block_rao,
      "18446744073709551615",
    );
    assert.equal(
      explicit.tao_removal.issuance_accounting_gap_rao,
      "-9007199254740993",
    );
    assert.equal(explicit.staker_yield_half_life_blocks, "50400");
    assert.equal(explicit.staker_yield_half_life_defaulted, false);
    const zero = await read({ staker_yield_half_life_blocks: u64(0n) }, 509);
    assert.equal(zero.staker_yield_half_life_blocks, null);
    assert.equal(zero.staker_yield_half_life_defaulted, null);
    assert.equal(
      (await read({ tao_removal_mode: "0x01" })).tao_removal.mode,
      "recycle",
    );
    // A value of another shape is unknown, never a default.
    const odd = await read({
      tao_removal_mode: "0x02",
      total_tao_burned: "0x01",
      total_tao_recycled: "0x",
      pool_liquidity_tax_bps: "0x08",
      tao_burned_last_block: "0x01",
      tao_recycled_last_block: "0x",
      issuance_accounting_gap: u64(0n),
      staker_yield_half_life_blocks: "0x01",
    });
    assert.deepEqual(odd.tao_removal, {
      mode: null,
      burned_tao: null,
      recycled_tao: null,
      burned_last_block_rao: null,
      recycled_last_block_rao: null,
      issuance_accounting_gap_rao: null,
    });
    assert.equal(odd.staker_yield_half_life_blocks, null);
    assert.equal(odd.staker_yield_half_life_defaulted, null);
    assert.equal(odd.pool_liquidity_tax_bps, null);
    // Runtime 507 had neither item, so the capture claims nothing.
    const before = await read({ total_tao_burned: u64(1n) }, 507);
    assert.equal("tao_removal" in before, false);
    assert.equal("staker_yield_half_life_blocks" in before, false);
    assert.equal("staker_yield_half_life_defaulted" in before, false);
    assert.equal("pool_liquidity_tax_bps" in before, false);
  });

  test("captures effective prices and gate flags without inventing fields when off", async () => {
    for (const flowGate of [false, true]) {
      const chain = defaultChain();
      chain.header = { number: "0x" + (9_760_000).toString(16) };
      chain.spec = 600;
      chain.values.price_gate_enabled = "0x01";
      chain.values.flow_gate_enabled = flowGate ? "0x01" : "0x00";
      chain.values.flow_price_maturity_lambda = u128(1n << 64n);
      chain.gateInfo = gateInfos([
        {
          netuid: 64,
          effectivePrice: 0.5,
          flowRank: 7,
          flowGateMultiplier: flowGate ? 0.25 : 1,
        },
      ]);
      // Each optional call can fail independently of the gate inspection.
      chain.creditedFlow = flowGate
        ? "0x044000" + "00".repeat(48) + "0700"
        : "0x04";
      chain.flowParams = flowGate ? undefined : "0x000100" + "00".repeat(122);
      const { env, readArtifact, puts } = harness();
      const { impl, calls } = chainFetch(chain);
      const result = await refreshLiveEconomics(env, {
        readArtifact,
        fetchImpl: impl,
        now: NOW,
      });
      assert.equal(result.ok, true);
      const blob = JSON.parse(puts[0]!.value);
      assert.equal(
        blob.subnets.find((r: Row) => r.netuid === 64).emission_effective_price,
        0.5,
      );
      const row = blob.subnets.find((r: Row) => r.netuid === 64);
      assert.equal(row.credited_flow?.flow_rank, flowGate ? 7 : undefined);
      assert.equal(
        blob.chain_state.flow_params?.start_block,
        flowGate ? undefined : null,
      );
      assert.equal(blob.chain_state.spec_version, 600);
      assert.deepEqual(row.emission_gate, {
        raw_price_tao: "1",
        unmatured_rao: "0",
        initial_funding_rao: "0",
        effective_price_tao: "0.5",
        price_gate_multiplier: "1",
        flow_rank: 7,
        flow_gate_multiplier: flowGate ? "0.25" : "1",
        final_weight: "0.5",
      });
      if (flowGate) {
        assert.equal(row.emission_flow_gate_multiplier, 0.25);
      } else {
        assert.equal("emission_flow_gate_multiplier" in row, false);
      }
      assert.equal(blob.chain_state.emission_price_gate_enabled, true);
      assert.equal(blob.chain_state.emission_flow_gate_enabled, flowGate);
      assert.equal(blob.chain_state.emission_price_maturity_lambda, 1);
      assert.ok(
        calls.some(
          (call) =>
            call.method === "state_call" &&
            call.params[0] === EMISSION_GATE_RUNTIME_API,
        ),
      );
      assert.doesNotThrow(() => ChainStateSchema.parse(blob.chain_state));
      assert.doesNotThrow(() => SubnetEconomicsSchema.parse(row));
    }
  });
});
