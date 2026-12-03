import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, beforeEach, describe, test, vi } from "vitest";
import {
  captureChainGamma,
  chainGammaStatements,
  decodeAccount,
  decodeBool,
  decodeGammaDeposit,
  decodeMechanismCount,
  decodeMechanismSplit,
  decodeServiceUrl,
  decodeTaoUsdPrice,
  decodeU128,
  decodeU64,
  loadChainGammaSnapshot,
  mechanismShares,
  netuidAccountFromKey,
  type ChainGammaSnapshot,
  gammaStateObservation,
} from "../src/chain-gamma-capture.ts";
import type { MarketSample } from "../src/pg-market.ts";
import type { GammaStateObservation } from "../src/pg-gamma-state.ts";
import {
  bytesToHex,
  storageMapPrefix,
  twox64ConcatU16StorageKey,
} from "../src/twox-storage-key.ts";
import { encodeAccountId32 } from "../src/ss58.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";

// Values read from finney's finalized storage on 2026-11-28 (spec 497), so the
// decoders are held to the runtime's real encodings rather than to fixtures
// written from the same assumptions as the code.
const REAL = {
  price: "0xdde4d3523e8361010000000000000000",
  pending: "0x6bf41b7803000000",
  deposit:
    "0xf8eb9b3b604f25a6faec7dc9676885c9337f33e67fc650ab4766debf702dda30" +
    "824a5b2500000000" +
    "01" +
    "00f2052a01000000" +
    "00c39dd000000000" +
    "a335920000000000",
  serviceUrl:
    "0x9468747470733a2f2f626c6f636b6d616368696e652e696f2f73657276696365732e6a736f6e",
  taoUsd: "0x21b8de6f2b00000021b8de6f2b0000000083920000000000",
  oracle: "0xaecbdd31b6677a5e42e832f6edaf3a693a3dbf193f1781832f665396c63fc536",
  // SN68 at block 9,606,933: two mechanisms, split 46,812 / 18,723 of 65,535.
  mechanismCount: "0x02",
  mechanismSplit: "0x08dcb62349",
};
const mechanismKey = (item: string, netuid: number) =>
  twox64ConcatU16StorageKey("SubtensorModule", item, netuid);
const account = (hex: string) =>
  encodeAccountId32(Uint8Array.from(Buffer.from(hex, "hex")))!;
const prefix = (item: string) =>
  bytesToHex(storageMapPrefix("SubtensorModule", item));

describe("v497 storage values decode exactly", () => {
  test("prices, balances, flags and accounts", () => {
    assert.equal(decodeU128(REAL.price), "99504970479690973");
    assert.equal(decodeU64(REAL.pending), "14899999851");
    assert.equal(decodeBool("0x01"), true);
    assert.equal(decodeBool("0x00"), false);
    assert.equal(decodeAccount(REAL.oracle), account(REAL.oracle.slice(2)));
  });

  test("a deposit: its coldkey, balance and daily cap", () => {
    assert.deepEqual(decodeGammaDeposit(REAL.deposit), {
      coldkey: account(REAL.deposit.slice(2, 66)),
      balance: "626739842",
      dailyCap: "5000000000",
    });
    // No cap is None, and the value ends there.
    const uncapped = REAL.deposit.slice(0, 2 + 80) + "00";
    assert.equal(decodeGammaDeposit(uncapped).dailyCap, null);
  });

  test("a service's URL and the oracle's price", () => {
    assert.equal(
      decodeServiceUrl(REAL.serviceUrl),
      "https://blockmachine.io/services.json",
    );
    assert.deepEqual(decodeTaoUsdPrice(REAL.taoUsd), {
      accepted: "186560460833",
      feed: "186560460833",
      fedAt: 9_601_792,
    });
  });

  test("a mechanism count and its split", () => {
    assert.equal(decodeMechanismCount(REAL.mechanismCount), 2);
    assert.deepEqual(
      decodeMechanismSplit(REAL.mechanismSplit),
      [46_812, 18_723],
    );
    assert.throws(() => decodeMechanismCount("0x0201"), /trailing bytes/);
    assert.throws(() => decodeMechanismSplit("0x08dcb6"), /truncated/);
  });

  test("a mechanism's share is the runtime's split_emissions", () => {
    const [first, second] = mechanismShares(2, [46_812, 18_723]);
    assert.ok(Math.abs(first - 46_812 / 65_535) < 1e-15);
    assert.ok(Math.abs(first + second - 1) < 1e-12);
    // No split stored, or one that does not name every mechanism, is even.
    assert.deepEqual(mechanismShares(2, null), [0.5, 0.5]);
    assert.deepEqual(mechanismShares(2, [65_535]), [0.5, 0.5]);
    assert.deepEqual(mechanismShares(1, null), [1]);
    assert.deepEqual(mechanismShares(2, [0, 65_535]), [0, 1]);
  });

  test("a moved or malformed shape is refused, never misread", () => {
    assert.throws(() => decodeU64("0x6bf41b78"), /truncated/);
    assert.throws(() => decodeU64(REAL.pending + "00"), /trailing bytes/);
    assert.throws(() => decodeBool("0x02"), /bool is out of range/);
    assert.throws(
      () => decodeGammaDeposit(REAL.deposit.slice(0, 82) + "02"),
      /option tag is out of range/,
    );
    assert.throws(() => decodeServiceUrl("0x08fffe"), TypeError);
    assert.throws(() => decodeServiceUrl("0x080a0b"), /not printable/);
    assert.throws(() => decodeU64("not hex"), /not hex/);
  });
});

test("a double-map key names its subnet and account", () => {
  const hotkey = "11".repeat(32);
  const key = prefix("Services") + "1300" + "ab".repeat(16) + hotkey;
  assert.deepEqual(netuidAccountFromKey(key, prefix("Services")), {
    netuid: 19,
    account: account(hotkey),
  });
  assert.equal(netuidAccountFromKey(key + "00", prefix("Services")), null);
  assert.equal(netuidAccountFromKey(key, prefix("GammaDeposits")), null);
});

/** A chain whose storage is a map of key -> value, answering the four
 * methods the snapshot reads. */
function chain(storage: Map<string, string>, opts: { pageCap?: number } = {}) {
  const calls: string[] = [];
  const rpc = async (method: string, params: unknown[]) => {
    calls.push(method);
    if (method === "chain_getFinalizedHead") return "0xf1";
    if (method === "chain_getHeader") return { number: "0x928300" };
    if (method === "state_queryStorageAt") {
      const keys = params[0] as string[];
      return [
        {
          changes: keys
            .filter((k) => storage.has(k))
            .map((k) => [k, storage.get(k)]),
        },
      ];
    }
    if (method === "state_call")
      return storage.get(`state_call:${String(params[0])}`) ?? "0x00";
    if (method === "state_getRuntimeVersion") return { specVersion: 497 };
    if (method === "state_getKeysPaged") {
      const [itemPrefix, count, start] = params as [string, number, string];
      const keys = [...storage.keys()]
        .filter((k) => k.startsWith(itemPrefix) && k > start)
        .sort();
      return keys.slice(0, opts.pageCap ?? count);
    }
    throw new Error(`unexpected ${method}`);
  };
  return { rpc, calls };
}

const HOT = "22".repeat(32);
const HOT2 = "33".repeat(32);
function storageFixture(): Map<string, string> {
  const s = new Map<string, string>();
  s.set(prefix("GammaEnabled"), "0x01");
  // Four subnets, 0 to 3, as SubnetState lists them (Started).
  for (const netuid of ["0000", "0100", "0200", "0300"])
    s.set(prefix("SubnetState") + netuid, "0x01");
  s.set(prefix("TaoUsdPrice"), REAL.taoUsd);
  s.set(prefix("TaoUsdPriceOracle"), REAL.oracle);
  for (const netuid of ["0100", "0300"])
    s.set(prefix("SubnetGammaPrice") + netuid, REAL.price);
  s.set(prefix("SubnetGammaEnabled") + "0300", "0x01");
  s.set(prefix("PendingGammaEmission") + "0300", REAL.pending);
  s.set(prefix("SubnetGammaEmissionWhitelisted") + "0300", "0x01");
  s.set(
    prefix("UnconvertedGammaEmission") + "0300" + "1c00",
    "0x0a00000000000000",
  );
  s.set(
    prefix("UnconvertedGammaEmission") + "0300" + "3500",
    "0x0500000000000000",
  );
  s.set(prefix("Services") + "0300" + "cd".repeat(16) + HOT, REAL.serviceUrl);
  s.set(prefix("GammaDeposits") + "0300" + "ef".repeat(16) + HOT, REAL.deposit);
  s.set(
    prefix("GammaDeposits") + "0300" + "01".repeat(16) + HOT2,
    REAL.deposit,
  );
  // Subnet 3 runs two mechanisms on SN68's real split; subnet 2's epoch runs
  // the null consensus; the rest are the defaults.
  s.set(mechanismKey("MechanismCountCurrent", 3), REAL.mechanismCount);
  s.set(mechanismKey("MechanismEmissionSplit", 3), REAL.mechanismSplit);
  s.set(prefix("SubnetEpochConsensus") + "0200", "0x01");
  // The pool of subnet 3 (SN19's at finney block 9,626,000), and the runtime's
  // spot prices for 0 and 3: a Vec of (u16 netuid, u64 rao per alpha).
  s.set(prefix("SubnetTAO") + "0300", POOL.taoIn);
  s.set(prefix("SubnetAlphaIn") + "0300", POOL.alphaIn);
  s.set(prefix("SubnetMovingPrice") + "0300", POOL.movingPrice);
  s.set(twoxKey("Swap", "FeeRate", 3), "0x2100");
  s.set(twoxKey("AlphaAssets", "TotalAlphaIssuance", 3), POOL.alphaIn);
  // The beta baskets' chain-wide marks: a NAV, the two index levels, and an
  // empty pricing page with no cursor.
  s.set(
    "state_call:BetaBasketRuntimeApi_get_root_basket_total_nav",
    "0x080dc4dd78270000",
  );
  s.set(
    "state_call:BetaBasketRuntimeApi_get_beta_index",
    "0x" + "00".repeat(32),
  );
  s.set("state_call:BetaBasketRuntimeApi_get_all_beta_pricing", "0x0000");
  // What registering a subnet would lock: 157.023008329 TAO.
  s.set(
    "state_call:SubnetRegistrationRuntimeApi_get_network_registration_cost",
    "0x49f64c8f24000000",
  );
  s.set(
    "state_call:SwapRuntimeApi_current_alpha_price_all",
    "0x08" + "0000" + "00ca9a3b00000000" + "0300" + "3174740000000000",
  );
  return s;
}

/** Twox64Concat(NetUid) keys, lower case as the reads compare them. */
const twoxKey = (pallet: string, item: string, netuid: number) =>
  twox64ConcatU16StorageKey(pallet, item, netuid).toLowerCase();
const POOL = {
  // 5,000.5 TAO and 655,000 alpha, in rao; a moving price of 0.0075 exactly
  // representable as an I96F32 (0.0075 * 2^32 is not, so 0.5 + 2^-32).
  taoIn: "0x" + "00b506458c040000",
  alphaIn: "0x" + "00f05312b8530200",
  movingPrice: "0x" + "0100008000000000" + "0000000000000000",
};

/** Migration 0078's pool items as the runtime defaults them where the
 * block holds no key; an OptionQuery's absence is no value. */
const ECONOMIC_DEFAULTS = {
  volume: "0",
  tao_in_emission: "0",
  alpha_in_emission: "0",
  alpha_out_emission: "0",
  excess_tao: "0",
  root_sell_tao: "0",
  protocol_alpha: "0",
  tao_flow: "0",
  protocol_flow: "0",
  pending_server_emission: "0",
  pending_validator_emission: "0",
  pending_root_alpha_divs: "0",
  pending_owner_cut: "0",
  owner_cut_accrued: "0",
  miner_burned: "0",
  root_prop: "0",
  fast_moving_price: null,
  locked: "0",
  recycled_for_registration: "0",
  balancer_quote: "500000000000000000",
  scrap_alpha: "0",
  ema_tao_flow: null,
  ema_tao_flow_block: null,
  ema_protocol_flow: null,
  ema_protocol_flow_block: null,
};

test("one finalized block's state, read whole and decoded", async () => {
  const { rpc } = chain(storageFixture());
  const snapshot = await loadChainGammaSnapshot("mainnet", rpc);
  assert.equal(snapshot.block, 9_601_792);
  assert.equal(snapshot.enabled, true);
  // Every subnet SubnetState lists is a row. Netuids 0 and 2 hold no gamma
  // keys, so each ValueQuery reads as the runtime's default -- false, zero --
  // never null; 1 has a price; 3 is a whole gamma subnet, its unconverted
  // total summed over its two targets.
  assert.deepEqual(
    snapshot.subnets.map((s) => [
      s.netuid,
      s.enabled,
      s.price,
      s.pending,
      s.unconverted,
      s.whitelisted,
    ]),
    [
      [0, false, "0", "0", "0", false],
      [1, false, "99504970479690973", "0", "0", false],
      [2, false, "0", "0", "0", false],
      [3, true, "99504970479690973", "14899999851", "15", true],
    ],
  );
  assert.deepEqual(snapshot.services, [
    {
      netuid: 3,
      hotkey: account(HOT),
      url: "https://blockmachine.io/services.json",
    },
  ]);
  assert.equal(snapshot.deposits?.length, 2);
  assert.equal(snapshot.oracle?.oracle, account(REAL.oracle.slice(2)));
  // Every listed subnet's pool, its ValueQuery defaults where the block holds
  // no key, and the runtime's price only where the runtime names one.
  assert.deepEqual(snapshot.pools[0], {
    netuid: 0,
    tao_in: "0",
    alpha_in: "0",
    alpha_out: "0",
    price: "1000000000",
    moving_price: "0",
    fee_rate: 33,
    balancer_tao: "0",
    balancer_alpha: "0",
    alpha_issuance: "0",
    alpha_burned: "0",
    alpha_recycled: "0",
    ...ECONOMIC_DEFAULTS,
  });
  assert.equal(snapshot.pools[1].price, null);
  assert.deepEqual(snapshot.pools[3], {
    netuid: 3,
    tao_in: "5000500000000",
    alpha_in: "655000000000000",
    alpha_out: "0",
    price: "7631921",
    moving_price: "0.50000000023283064365386962890625",
    fee_rate: 33,
    balancer_tao: "0",
    balancer_alpha: "0",
    alpha_issuance: "655000000000000",
    alpha_burned: "0",
    alpha_recycled: "0",
    ...ECONOMIC_DEFAULTS,
  });
  // The chain-wide sample and the (empty) baskets and delegates, read at the
  // same block.
  assert.equal(snapshot.chain?.root_basket_nav, "43400070171912");
  assert.equal(snapshot.chain?.spec_version, 497);
  // An empty fund list read whole, with its receipt: nothing listed, one
  // pricing page followed to its end (#12019).
  assert.deepEqual(snapshot.baskets, {
    funds: [],
    holdings: [],
    receipt: {
      funds_expected: 0,
      funds_priced: 0,
      holdings_expected: 0,
      pricing_pages: 1,
    },
  });
  assert.deepEqual(snapshot.delegates, []);
  // Every listed subnet has mechanism 0; subnet 3 has a second, on its split.
  assert.deepEqual(
    snapshot.mechanisms?.map((m) => [m.netuid, m.mechid, m.consensus]),
    [
      [0, 0, "yuma"],
      [1, 0, "yuma"],
      [2, 0, "null"],
      [3, 0, "yuma"],
      [3, 1, "yuma"],
    ],
  );
  assert.deepEqual(
    snapshot.mechanisms?.map((m) => m.share),
    [1, 1, 1, 46_812 / 65_535, 18_723 / 65_535],
  );
  assert.equal(snapshot.undecoded, 0);
});

test("an undecodable mechanism value leaves every subnet's mechanisms unwritten", async () => {
  for (const [item, value] of [
    ["MechanismCountCurrent", "0x0201"],
    ["MechanismCountCurrent", "0x00"],
    ["MechanismEmissionSplit", "0x08dcb6"],
  ] as const) {
    const storage = storageFixture();
    storage.set(mechanismKey(item, 1), value);
    const snapshot = await loadChainGammaSnapshot(
      "mainnet",
      chain(storage).rpc,
    );
    assert.equal(snapshot.mechanisms, null, `${item} ${value}`);
    assert.equal(snapshot.undecoded, 1);
    // The rest of the capture is unaffected.
    assert.equal(snapshot.services?.length, 1);
  }
});

test("a map past the bound is read as incomplete, and an undecodable value is counted", async () => {
  const storage = storageFixture();
  storage.set(prefix("GammaDeposits") + "0300" + "02".repeat(16) + HOT, "0x00");
  const { rpc } = chain(storage, { pageCap: 1000 });
  // A page that always comes back full never ends: the listing is unknown.
  const fullPages = async (method: string, params: unknown[]) =>
    method === "state_getKeysPaged" &&
    (params[0] as string) === prefix("Services")
      ? Array.from(
          { length: 1000 },
          (_, i) => prefix("Services") + String(i).padStart(4, "0"),
        )
      : rpc(method, params);
  const snapshot = await loadChainGammaSnapshot("mainnet", fullPages);
  assert.equal(snapshot.services, null);
  assert.equal(snapshot.deposits?.length, 2);
  assert.equal(snapshot.undecoded, 1);
});

describe("the capture lands in the serving tables", () => {
  let db: PGlite;
  const store = () => ({
    run: async (text: string, values: unknown[] = []) => ({
      changes:
        (await db.query(toPositionalPlaceholders(text), values)).affectedRows ??
        0,
    }),
    transaction: async (
      statements: readonly { text: string; values?: unknown[] }[],
    ) =>
      db.transaction(async (tx) => {
        const out: { changes: number }[] = [];
        for (const s of statements)
          out.push({
            changes:
              (await tx.query(toPositionalPlaceholders(s.text), s.values ?? []))
                .affectedRows ?? 0,
          });
        return out;
      }),
  });

  beforeEach(async () => {
    db = new PGlite();
    await db.exec("CREATE SCHEMA app; SET search_path TO app;");
    for (const file of ["0047_gamma.sql", "0048_tao_usd_oracle.sql"])
      await db.exec(
        readFileSync(
          new URL(`../migrations/postgres/${file}`, import.meta.url),
          "utf8",
        ),
      );
    // 0044's own table, read out of the migration rather than restated: the
    // rest of 0044 alters neuron tables this database does not hold.
    const mechanisms = readFileSync(
      new URL("../migrations/postgres/0044_mechanisms.sql", import.meta.url),
      "utf8",
    ).match(/CREATE TABLE app\.subnet_mechanisms \([\s\S]*?\n\);/);
    assert.ok(mechanisms, "0044 declares app.subnet_mechanisms");
    await db.exec(mechanisms[0]);
  });

  test("a second capture deletes a removed service and closes a vanished deposit", async () => {
    const { rpc } = chain(storageFixture());
    const first = await loadChainGammaSnapshot("mainnet", rpc);
    const T1 = 1_795_900_000_000;
    const one = await captureChainGamma(null, {
      db: store(),
      now: () => T1,
      load: async () => first,
    });
    assert.deepEqual(one, {
      ok: true,
      captured: 14,
      undecoded: 0,
      typed: 0,
    });
    const rows = async (sql: string) => (await db.query(sql)).rows;
    assert.deepEqual(await rows("SELECT enabled FROM chain_gamma"), [
      { enabled: true },
    ]);
    assert.deepEqual(
      await rows(
        "SELECT netuid::int, price, unconverted_emission FROM subnet_gamma ORDER BY netuid",
      ),
      [
        { netuid: 0, price: "0", unconverted_emission: "0" },
        { netuid: 1, price: "99504970479690973", unconverted_emission: "0" },
        { netuid: 2, price: "0", unconverted_emission: "0" },
        { netuid: 3, price: "99504970479690973", unconverted_emission: "15" },
      ],
    );
    assert.deepEqual(
      await rows("SELECT block_number::int, usd_per_tao FROM tao_usd_oracle"),
      [{ block_number: 9_601_792, usd_per_tao: 186.560460833 }],
    );
    assert.deepEqual(
      await rows(
        "SELECT netuid::int, mechid, round(emission_split::numeric, 6)::float AS split, " +
          "consensus_mode FROM subnet_mechanisms ORDER BY netuid, mechid",
      ),
      [
        { netuid: 0, mechid: 0, split: 1, consensus_mode: "yuma" },
        { netuid: 1, mechid: 0, split: 1, consensus_mode: "yuma" },
        { netuid: 2, mechid: 0, split: 1, consensus_mode: "null" },
        { netuid: 3, mechid: 0, split: 0.714305, consensus_mode: "yuma" },
        { netuid: 3, mechid: 1, split: 0.285695, consensus_mode: "yuma" },
      ],
    );

    // The next capture: the service is gone and one deposit closed.
    const second: ChainGammaSnapshot = {
      ...first,
      block: 9_601_900,
      services: [],
      deposits: first.deposits!.slice(0, 1),
      // Subnet 3 went back to one mechanism, and subnet 0 is gone.
      mechanisms: first
        .mechanisms!.filter((m) => m.netuid !== 0 && m.mechid === 0)
        .map((m) => ({ ...m, share: 1 })),
    };
    const two = await captureChainGamma(null, {
      db: store(),
      now: () => T1 + 900_000,
      load: async () => second,
    });
    assert.equal(two.ok, true);
    assert.deepEqual(
      await rows("SELECT count(*)::int n FROM subnet_services"),
      [{ n: 0 }],
    );
    assert.deepEqual(
      await rows(
        "SELECT closed_at::int FROM gamma_deposits ORDER BY closed_at NULLS FIRST",
      ),
      [{ closed_at: null }, { closed_at: 9_601_900 }],
    );
    // The oracle fed no new block: still one row.
    assert.deepEqual(await rows("SELECT count(*)::int n FROM tao_usd_oracle"), [
      { n: 1 },
    ]);
    assert.deepEqual(
      await rows(
        "SELECT netuid::int, mechid, emission_split FROM subnet_mechanisms ORDER BY netuid",
      ),
      [
        { netuid: 1, mechid: 0, emission_split: 1 },
        { netuid: 2, mechid: 0, emission_split: 1 },
        { netuid: 3, mechid: 0, emission_split: 1 },
      ],
    );
  });

  test("an incomplete listing neither deletes nor closes", async () => {
    const statements = chainGammaStatements(
      {
        block: 1,
        enabled: null,
        subnets: [],
        services: null,
        mechanisms: null,
        deposits: null,
        spent: null,
        pools: [],
        oracle: null,
        undecoded: 0,
      },
      1_795_900_000_000,
    );
    assert.deepEqual(statements, []);
  });

  test("retention drops the series past thirty days", async () => {
    const old = 1_795_900_000_000 - 31 * 86_400_000;
    await db.query(
      "INSERT INTO subnet_gamma (netuid, enabled, captured_at) VALUES (1, true, $1)",
      [old],
    );
    const { rpc } = chain(storageFixture());
    await captureChainGamma(null, {
      db: store(),
      now: () => 1_795_900_000_000,
      load: (network) => loadChainGammaSnapshot(network, rpc),
    });
    assert.deepEqual(
      (
        await db.query(
          "SELECT count(*)::int n FROM subnet_gamma WHERE captured_at = $1",
          [old],
        )
      ).rows,
      [{ n: 0 }],
    );
  });
});

describe("the capture never throws, and says why it did nothing", () => {
  const snapshot: ChainGammaSnapshot = {
    block: 1,
    enabled: true,
    subnets: [],
    services: [],
    mechanisms: [],
    deposits: [],
    spent: null,
    pools: [],
    oracle: null,
    undecoded: 2,
  };
  const ok = {
    run: async () => ({ changes: 0 }),
    transaction: async (s: readonly unknown[]) => s.map(() => ({ changes: 1 })),
  };

  test("no store, a failed read, a failed write, and undecoded values", async () => {
    assert.equal(
      (await captureChainGamma(null, {})).reason,
      "no_store_binding",
    );
    assert.match(
      (
        await captureChainGamma(null, {
          db: ok,
          load: async () => {
            throw new Error("archive down");
          },
        })
      ).reason ?? "",
      /chain_read_failed: archive down/,
    );
    assert.match(
      (
        await captureChainGamma(null, {
          db: {
            ...ok,
            transaction: async () => {
              throw new Error("pool exhausted");
            },
          },
          load: async () => snapshot,
        })
      ).reason ?? "",
      /write_failed: pool exhausted/,
    );
    const partial = await captureChainGamma(null, {
      db: { ...ok, run: async () => Promise.reject(new Error("prune")) },
      load: async () => snapshot,
    });
    assert.deepEqual(partial, {
      ok: false,
      captured: 4,
      undecoded: 2,
      typed: 0,
      reason: "undecoded: 2",
    });
  });
});

describe("every edge the reads can meet", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  test("compact lengths in every mode, and a length past the bound", () => {
    // Mode 1, two bytes: a 100-byte URL.
    const url100 = "https://" + "a".repeat(92);
    assert.equal(
      decodeServiceUrl("0x9101" + Buffer.from(url100).toString("hex")),
      url100,
    );
    // Mode 2, four bytes: a 20,000-byte URL.
    const url20k = "https://" + "b".repeat(19_992);
    assert.equal(
      decodeServiceUrl("0x82380100" + Buffer.from(url20k).toString("hex"))
        .length,
      20_000,
    );
    // Mode 3, the big-integer prefix: 2^32 bytes is refused before any read.
    assert.throws(() => decodeServiceUrl("0x070000000001"), /too long/);
  });

  test("an RPC that answers the wrong shape refuses the snapshot", async () => {
    const { rpc } = chain(storageFixture());
    const edge =
      (method: string, answer: unknown) =>
      async (m: string, params: unknown[]) =>
        m === method ? answer : rpc(m, params);
    await assert.rejects(
      loadChainGammaSnapshot("mainnet", edge("chain_getFinalizedHead", null)),
      /no finalized head/,
    );
    await assert.rejects(
      loadChainGammaSnapshot("mainnet", edge("chain_getHeader", {})),
      /finalized header has no number/,
    );
    await assert.rejects(
      loadChainGammaSnapshot("mainnet", edge("state_queryStorageAt", null)),
      /answered no changes/,
    );
    await assert.rejects(
      loadChainGammaSnapshot("mainnet", edge("state_getKeysPaged", null)),
      /answered no keys/,
    );
  });

  test("listings past the bound leave their maps unknown", async () => {
    const { rpc } = chain(storageFixture());
    const unbounded = (item: string) =>
      Array.from(
        { length: 1000 },
        (_, i) => prefix(item) + String(i).padStart(4, "0"),
      );
    const snapshot = await loadChainGammaSnapshot(
      "mainnet",
      async (m, params) => {
        const itemPrefix = params[0];
        if (
          m === "state_getKeysPaged" &&
          itemPrefix === prefix("GammaDeposits")
        )
          return unbounded("GammaDeposits");
        if (
          m === "state_getKeysPaged" &&
          itemPrefix === prefix("UnconvertedGammaEmission")
        )
          return unbounded("UnconvertedGammaEmission");
        return rpc(m, params);
      },
    );
    assert.equal(snapshot.deposits, null);
    assert.deepEqual(
      snapshot.subnets.map((s) => [s.netuid, s.unconverted]),
      [
        [0, null],
        [1, null],
        [2, null],
        [3, null],
      ],
    );
  });

  test("absent values, a key it cannot parse, a null change and an undecodable total", async () => {
    const storage = storageFixture();
    // Absent ValueQuery keys read as the runtime's default: false.
    storage.delete(prefix("GammaEnabled"));
    storage.delete(prefix("SubnetGammaEnabled") + "0300");
    // A value that does not decode is unknown and counted, never defaulted.
    storage.set(prefix("SubnetGammaEmissionWhitelisted") + "0300", "0x05");
    storage.delete(prefix("TaoUsdPrice"));
    storage.set(prefix("UnconvertedGammaEmission") + "0300" + "1c00", "0x0a");
    const { rpc } = chain(storage);
    const snapshot = await loadChainGammaSnapshot(
      "mainnet",
      async (m, params) => {
        if (m === "state_getKeysPaged" && params[0] === prefix("Services"))
          return [
            ...((await rpc(m, params)) as string[]),
            prefix("Services") + "0300",
          ];
        if (m === "state_queryStorageAt") {
          const answer = (await rpc(m, params)) as { changes: unknown[] }[];
          // A queried key the block does not hold comes back with a null value.
          answer[0].changes.push([prefix("GammaEnabled") + "ff", null]);
          return answer;
        }
        return rpc(m, params);
      },
    );
    assert.equal(snapshot.enabled, false);
    const three = snapshot.subnets.find((row) => row.netuid === 3);
    assert.equal(three?.enabled, false);
    assert.equal(three?.whitelisted, null);
    assert.equal(snapshot.oracle, null);
    assert.equal(snapshot.services?.length, 1);
    // The truncated total, the key too short to name an account, and the
    // whitelist flag that is no bool.
    assert.equal(snapshot.undecoded, 3);
  });

  test("the default reader speaks JSON-RPC to the network's endpoint", async () => {
    const { rpc } = chain(storageFixture());
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      urls.push(String(url));
      const body = JSON.parse(String(init.body)) as {
        id: number;
        method: string;
        params: unknown[];
      };
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: await rpc(body.method, body.params),
        }),
        { headers: { "content-type": "application/json" } },
      );
    });
    const snapshot = await loadChainGammaSnapshot("testnet");
    assert.equal(snapshot.block, 9_601_792);
    assert.ok(urls.every((url) => url.includes("test.finney")));
  });

  test("a zero price is no USD figure, and a non-Error failure keeps its text", async () => {
    const [statement] = chainGammaStatements(
      {
        block: 1,
        enabled: null,
        subnets: [],
        services: null,
        mechanisms: null,
        deposits: null,
        spent: null,
        pools: [],
        oracle: { accepted: "0", feed: "0", fedAt: 5, oracle: null },
        undecoded: 0,
      },
      1_795_900_000_000,
    );
    assert.equal(statement.values[1], null);
    const ok = {
      run: async () => ({ changes: 0 }),
      transaction: async (s: readonly unknown[]) =>
        s.map(() => ({ changes: 1 })),
    };
    assert.equal(
      (
        await captureChainGamma(null, {
          db: ok,
          load: async () => Promise.reject("archive down"),
        })
      ).reason,
      "chain_read_failed: archive down",
    );
    assert.equal(
      (
        await captureChainGamma(null, {
          db: { ...ok, transaction: async () => Promise.reject("pool gone") },
          load: async () => ({
            block: 1,
            enabled: true,
            subnets: [],
            services: null,
            mechanisms: null,
            deposits: null,
            spent: null,
            pools: [],
            oracle: null,
            undecoded: 0,
          }),
        })
      ).reason,
      "write_failed: pool gone",
    );
  });
});

describe("the typed writes beside the capture (migration 0074)", () => {
  const ok = {
    run: async () => ({ changes: 0 }),
    transaction: async (s: readonly unknown[]) => s.map(() => ({ changes: 1 })),
  };

  test("pool samples carry each subnet's gamma values, and the state store gets the capture", async () => {
    const snapshot = await loadChainGammaSnapshot(
      "mainnet",
      chain(storageFixture()).rpc,
    );
    const samples: unknown[][] = [];
    const anchors: unknown[] = [];
    const observations: GammaStateObservation[] = [];
    const result = await captureChainGamma(null, {
      db: ok,
      now: () => 1_795_900_000_000,
      load: async () => snapshot,
      market: {
        writePoolSamples: async (...args: unknown[]) => {
          samples.push(args);
          return 4;
        },
        anchorTaoUsdFeed: async (state: unknown) => {
          anchors.push(state);
          return { disagreed: false };
        },
      },
      gammaState: {
        write: async (observation: GammaStateObservation) => {
          observations.push(observation);
          return { written: 4, opened: 6, closed: 1 };
        },
      },
    });
    assert.equal(result.ok, true);
    // 4 samples, 1 anchor, 7 changed ranges.
    assert.equal(result.typed, 12);
    const [block, at, rows] = samples[0] as [number, number, MarketSample[]];
    assert.equal(block, snapshot.block);
    assert.equal(at, 1_795_900_000_000);
    const three = rows.find((row) => row.netuid === 3)!;
    assert.equal(three.gamma_enabled, true);
    assert.equal(three.gamma_unconverted, "15");
    assert.equal(three.tao_in, "5000500000000");
    assert.deepEqual(anchors, [
      {
        fedAt: snapshot.oracle!.fedAt,
        feed: snapshot.oracle!.feed,
        accepted: snapshot.oracle!.accepted,
      },
    ]);
    assert.equal(observations[0].block, snapshot.block);
    assert.equal(observations[0].deposits?.length, 2);
    assert.equal(observations[0].network?.enabled, true);
    assert.equal(
      observations[0].network?.oracle,
      account(REAL.oracle.slice(2)),
    );
  });

  test("a typed write that fails or disagrees names itself, and never stops the others", async () => {
    const snapshot = await loadChainGammaSnapshot(
      "mainnet",
      chain(storageFixture()).rpc,
    );
    const wrote: string[] = [];
    const result = await captureChainGamma(null, {
      db: ok,
      load: async () => snapshot,
      market: {
        writePoolSamples: async () => {
          throw new Error("relation market.pool_samples does not exist");
        },
        anchorTaoUsdFeed: async () => ({ disagreed: true }),
      },
      gammaState: {
        write: async () => {
          wrote.push("gamma");
          return { written: 1, opened: 0, closed: 0 };
        },
      },
    });
    assert.equal(result.ok, false);
    assert.deepEqual(wrote, ["gamma"]);
    assert.match(
      result.reason ?? "",
      /pool_samples: relation market\.pool_samples does not exist/,
    );
    assert.match(
      result.reason ?? "",
      /tao_usd_feeds: the folded accepted price at \d+ differs from storage/,
    );
    // The capture's own tables were still written.
    assert.equal(result.captured > 0, true);
  });

  test("no gamma switch read is no network family", () => {
    const observation = gammaStateObservation(
      {
        block: 7,
        enabled: null,
        subnets: [],
        services: null,
        mechanisms: null,
        deposits: null,
        spent: null,
        pools: [],
        oracle: null,
        undecoded: 1,
      },
      5,
    );
    assert.equal(observation.network, null);
    assert.equal(observation.services, null);
  });
});

describe("the spends listing and the typed writes' edges", () => {
  test("a GammaSpent key it cannot parse and a total that does not decode are counted; an unbounded listing is unknown", async () => {
    const storage = storageFixture();
    const spentPrefix = prefix("GammaSpent");
    const service = "55".repeat(32);
    storage.set(
      spentPrefix + "0300" + "ab".repeat(16) + service + "cd".repeat(16) + HOT,
      "0x0a00000000000000",
    );
    // A total that is no u64, and a key too short to name its accounts.
    storage.set(
      spentPrefix + "0300" + "ab".repeat(16) + service + "ef".repeat(16) + HOT2,
      "0x0a",
    );
    storage.set(spentPrefix + "0300", "0x0a00000000000000");
    const snapshot = await loadChainGammaSnapshot(
      "mainnet",
      chain(storage).rpc,
    );
    assert.deepEqual(snapshot.spent, [
      {
        netuid: 3,
        service: account(service),
        hotkey: account(HOT),
        amount: "10",
      },
    ]);
    assert.equal(snapshot.undecoded, 2);
    const unbounded = await loadChainGammaSnapshot(
      "mainnet",
      async (method, params) =>
        method === "state_getKeysPaged" && params[0] === spentPrefix
          ? Array.from(
              { length: 1000 },
              (_, i) => spentPrefix + String(i).padStart(4, "0"),
            )
          : chain(storageFixture()).rpc(method, params),
    );
    assert.equal(unbounded.spent, null);
  });

  test("a non-Error rejection keeps its text, and no oracle means no anchor", async () => {
    const snapshot = await loadChainGammaSnapshot(
      "mainnet",
      chain(storageFixture()).rpc,
    );
    const anchors: unknown[] = [];
    const result = await captureChainGamma(null, {
      db: {
        run: async () => ({ changes: 0 }),
        transaction: async (s: readonly unknown[]) =>
          s.map(() => ({ changes: 1 })),
      },
      load: async () => ({ ...snapshot, oracle: null }),
      market: {
        writePoolSamples: async () => Promise.reject("pool gone"),
        anchorTaoUsdFeed: async (state: unknown) => {
          anchors.push(state);
          return { disagreed: false };
        },
      },
    });
    assert.equal(result.reason, "pool_samples: pool gone");
    assert.deepEqual(anchors, []);
    // With gamma on and no oracle account, the network row carries none.
    assert.deepEqual(
      gammaStateObservation({ ...snapshot, oracle: null }, 1).network,
      { enabled: true, oracle: null },
    );
  });
});

describe("migration 0078's writes beside the capture", () => {
  const ok = {
    run: async () => ({ changes: 0 }),
    transaction: async (s: readonly unknown[]) => s.map(() => ({ changes: 1 })),
  };
  const writers = (sampled: number, calls: string[]) => ({
    writePoolSamples: async () => 0,
    anchorTaoUsdFeed: async () => ({ disagreed: false }),
    writeChainSample: async () => {
      calls.push("chain");
      return true;
    },
    // The store replaces the holdings inside the sample's own transaction,
    // so the capture hands both over in one call (#12019).
    writeBasketSamples: async (...args: unknown[]) => {
      calls.push(
        args[4]
          ? "baskets+holdings+receipt"
          : args[3]
            ? "baskets+holdings"
            : "baskets",
      );
      return sampled;
    },
    replaceBasketHoldings: async () => {
      calls.push("holdings");
      return 7;
    },
  });

  test("the chain sample is written, and the holdings only with a basket sample", async () => {
    const snapshot = await loadChainGammaSnapshot(
      "mainnet",
      chain(storageFixture()).rpc,
    );
    for (const [sampled, expected] of [
      [0, ["chain", "baskets+holdings+receipt"]],
      [2, ["chain", "baskets+holdings+receipt"]],
    ] as const) {
      const calls: string[] = [];
      const result = await captureChainGamma(null, {
        db: ok,
        load: async () => snapshot,
        market: writers(sampled, calls),
      });
      assert.deepEqual(calls, expected);
      assert.equal(result.ok, true);
    }
    // A capture whose chain sample did not read writes none, and a sample
    // already held counts nothing.
    const calls: string[] = [];
    const held = await captureChainGamma(null, {
      db: ok,
      load: async () => ({ ...snapshot, chain: null, baskets: null }),
      market: writers(0, calls),
    });
    assert.deepEqual(calls, []);
    assert.equal(held.ok, true);
    const again = await captureChainGamma(null, {
      db: ok,
      load: async () => ({ ...snapshot, baskets: null }),
      market: { ...writers(0, calls), writeChainSample: async () => false },
    });
    assert.equal(again.ok, true);
  });

  test("a basket read that times out or sees the runtime change writes no basket sample, and the chain sample still moves (#12019)", async () => {
    const storage = storageFixture();
    const { rpc } = chain(storage);
    // A runtime answering an empty fund list and one empty pricing page.
    const answering =
      (fault: "none" | "timeout" | "upgrade") =>
      async (method: string, params: unknown[]) => {
        if (
          method === "state_call" &&
          params[0] === "BetaBasketRuntimeApi_get_all_validator_baskets"
        )
          return "0x00";
        if (
          method === "state_call" &&
          params[0] === "BetaBasketRuntimeApi_get_all_beta_pricing"
        ) {
          // The timeout is injected as the rejection the RPC client raises,
          // with no timer behind it.
          if (fault === "timeout")
            return Promise.reject(
              new Error("chain RPC state_call timed out after 8000ms"),
            );
          return "0x0000";
        }
        if (method === "state_getRuntimeVersion" && fault === "upgrade")
          return { specVersion: (spec += 1) };
        return rpc(method, params);
      };
    let spec = 496;
    const whole = await loadChainGammaSnapshot("mainnet", answering("none"));
    assert.deepEqual(whole.baskets?.receipt, {
      funds_expected: 0,
      funds_priced: 0,
      holdings_expected: 0,
      pricing_pages: 1,
    });
    for (const fault of ["timeout", "upgrade"] as const) {
      const snapshot = await loadChainGammaSnapshot(
        "mainnet",
        answering(fault),
      );
      assert.equal(snapshot.baskets, null, fault);
      assert.ok(snapshot.undecoded >= 1, fault);
      // The capture writes its chain sample and no basket sample: the
      // previous whole capture keeps serving and the newer chain sample is
      // what marks it stale (tests/market-store.test.ts).
      const calls: string[] = [];
      const result = await captureChainGamma(null, {
        db: ok,
        load: async () => snapshot,
        market: writers(2, calls),
      });
      assert.ok(snapshot.chain, fault);
      assert.deepEqual(calls, ["chain"], fault);
      // The miss is reported, never swallowed: the pass is not ok, and says
      // why, while the gamma state and the chain sample still landed.
      assert.equal(result.ok, false, fault);
      assert.match(String(result.reason), /undecoded: [1-9]/, fault);
      assert.ok(result.captured > 0, fault);
    }
  });

  test("a basket, chain or delegate read that throws is left null and counted", async () => {
    const storage = storageFixture();
    const { rpc } = chain(storage);
    const snapshot = await loadChainGammaSnapshot(
      "mainnet",
      async (method, params) => {
        if (method === "state_getRuntimeVersion") throw new Error("gone");
        if (
          method === "state_call" &&
          params[0] === "BetaBasketRuntimeApi_get_all_validator_baskets"
        )
          throw new Error("too large");
        if (
          method === "state_getKeysPaged" &&
          String(params[0]) ===
            bytesToHex(
              storageMapPrefix("SubtensorModule", "MechWeightDelegate"),
            )
        )
          throw new Error("work limit");
        return rpc(method, params);
      },
    );
    assert.equal(snapshot.chain, null);
    assert.equal(snapshot.baskets, null);
    assert.equal(snapshot.delegates, null);
    assert.equal(snapshot.undecoded, 3);
    // The gamma state keeps its capture.
    assert.equal(snapshot.services?.length, 1);
    const observation = gammaStateObservation(snapshot, 1);
    assert.equal(observation.basketHoldings, null);
    assert.equal(observation.weightDelegates, null);
  });
});
