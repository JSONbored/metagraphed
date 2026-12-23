// The stake capital seam (src/stake-capital-store.ts, MET-7467) and the
// validator builders that read it: which bindings count as a store, which
// growth counts as a yield, and how a validator's own pools become its
// capital and provenance on the directory, the detail and the comparison.
import assert from "node:assert/strict";
import { describe, test } from "vitest";
import {
  buildGlobalValidators,
  buildValidatorDetail,
  composeValidatorComparison,
  validatorCapitalProvenance,
} from "../src/metagraph-neurons.ts";
import {
  poolYield,
  oldestPriceStamp,
  selectedStakeCapitalStore,
  STAKE_POOLS_CAPITAL_SOURCE,
  totalTao,
  meanYield,
  YIELD_WINDOW_DAYS,
  type CapitalRow,
} from "../src/stake-capital-store.ts";

const WINDOW_SECONDS = YIELD_WINDOW_DAYS * 86_400;
const pool = (
  hotkey: string,
  netuid: number,
  alpha: number,
  tao: number | null,
  yieldValue: number | null = null,
  priced_at: number | null = null,
): CapitalRow => ({
  hotkey,
  netuid,
  alpha,
  tao,
  priced_at,
  growth: yieldValue === null ? null : yieldValue / 50,
  yield: yieldValue,
});

describe("selectedStakeCapitalStore", () => {
  const store = {
    accountPortfolio: async () => null,
    hotkeyPools: async () => null,
    accountsHoldings: async () => null,
    accountsTotals: async () => null,
  };

  test("no binding is no store", () => {
    assert.equal(selectedStakeCapitalStore(undefined), null);
    assert.equal(selectedStakeCapitalStore("env"), null);
    assert.equal(selectedStakeCapitalStore({}), null);
  });

  test("a binding with every read is the store", () => {
    assert.equal(
      selectedStakeCapitalStore({ STAKE_CAPITAL_STORE: store }),
      store,
    );
  });

  test("a binding missing any read is refused, never half used", () => {
    for (const method of Object.keys(store)) {
      const { [method as keyof typeof store]: _dropped, ...rest } = store;
      assert.throws(
        () => selectedStakeCapitalStore({ STAKE_CAPITAL_STORE: rest }),
        /Invalid native stake capital store/,
        method,
      );
    }
    for (const value of [null, 7, "store"])
      assert.throws(
        () => selectedStakeCapitalStore({ STAKE_CAPITAL_STORE: value }),
        /Invalid native stake capital store/,
      );
  });
});

describe("poolYield", () => {
  const year = (weekly: number) =>
    Math.pow(1 + weekly, 365 / YIELD_WINDOW_DAYS) - 1;

  test("compounds a window's growth to a year", () => {
    const { growth, yield: annual } = poolYield(1.01, WINDOW_SECONDS);
    assert.ok(Math.abs(growth! - 0.01) < 1e-12);
    assert.ok(Math.abs(annual! - year(0.01)) < 1e-12);
    // A pool that lost value is still a measured pool.
    const loss = poolYield(0.99, WINDOW_SECONDS);
    assert.ok(Math.abs(loss.yield! - year(-0.01)) < 1e-12);
    assert.deepEqual(poolYield(1, WINDOW_SECONDS), { growth: 0, yield: 0 });
  });

  test("a year that would be mostly compounding is not given", () => {
    const kept = poolYield(1.024, WINDOW_SECONDS);
    assert.ok(Math.abs(kept.yield! - year(0.024)) < 1e-9);
    // 2.6% a week is 2.8 a year compounded and 1.4 repeated.
    for (const ratio of [1.026, 7.57, 1e300]) {
      const fast = poolYield(ratio, WINDOW_SECONDS);
      assert.equal(fast.growth, ratio - 1);
      assert.equal(fast.yield, null, String(ratio));
    }
  });

  test("an unusable ratio or span measures nothing", () => {
    for (const [ratio, seconds] of [
      [null, WINDOW_SECONDS],
      [1.01, null],
      [0, WINDOW_SECONDS],
      [-1, WINDOW_SECONDS],
      ["x", WINDOW_SECONDS],
      [1.01, "x"],
      [1.01, WINDOW_SECONDS - 1],
    ])
      assert.deepEqual(
        poolYield(ratio, seconds),
        { growth: null, yield: null },
        `${ratio}/${seconds}`,
      );
  });
});

describe("the seam's sums", () => {
  test("a total with any unknown value is unknown", () => {
    assert.equal(totalTao([pool("a", 1, 1, 2), pool("a", 2, 1, 3)]), 5);
    assert.equal(totalTao([pool("a", 1, 1, 2), pool("a", 2, 1, null)]), null);
    assert.equal(totalTao([]), 0);
  });

  test("the yield is TAO-weighted and says what it covers", () => {
    const fast = (tao: number) => ({ tao, growth: 0.5, yield: null });
    const mean = meanYield([
      pool("a", 1, 1, 1, 0.1),
      pool("a", 2, 1, 3, 0.2),
      // Unpriced, empty and unmeasured pools are in neither figure.
      pool("a", 3, 1, null, 9),
      pool("a", 4, 1, 0, 9),
      pool("a", 5, 1, 4, null),
      fast(4),
    ]);
    // The pool that grew too fast is out of the yield and in the growth.
    assert.equal(mean.yield, (0.1 * 1 + 0.2 * 3) / 4);
    assert.equal(mean.evidence.yield_coverage, 0.5);
    assert.equal(mean.evidence.yield_unavailable_reason, null);
    assert.equal(
      mean.evidence.pool_growth_7d,
      (1 * (0.1 / 50) + 3 * (0.2 / 50) + 4 * 0.5) / 8,
    );
    // Under half of the value is not the validator's yield.
    const mostly = meanYield([pool("a", 1, 1, 1, 0.1), fast(1.01)]);
    assert.equal(mostly.yield, null);
    assert.equal(
      mostly.evidence.yield_unavailable_reason,
      "growth_too_fast_to_annualize",
    );
    assert.ok(mostly.evidence.yield_coverage! < 0.5);
    assert.deepEqual(meanYield([pool("a", 1, 1, 1, null)]), {
      yield: null,
      evidence: {
        pool_growth_7d: null,
        yield_coverage: null,
        yield_unavailable_reason: "growth_not_measured",
      },
    });
  });

  test("the price stamp is the oldest a value rests on", () => {
    assert.equal(
      oldestPriceStamp([
        pool("a", 1, 1, 1, null, 2_000),
        pool("a", 0, 1, 1, null, null),
        pool("a", 2, 1, 1, null, 1_000),
        pool("a", 3, 1, 1, null, 3_000),
      ]),
      new Date(1_000).toISOString(),
    );
    assert.equal(oldestPriceStamp([pool("a", 0, 1, 1)]), null);
    assert.equal(oldestPriceStamp([pool("a", 1, 1, 1, null, 0)]), null);
  });
});

describe("a validator's capital from its own pools", () => {
  const PRICES = new Map<number, number | null>([
    [1, 1],
    [2, 1],
  ]);
  const membership = (hotkey: string, netuid: number) => ({
    netuid,
    uid: netuid,
    hotkey,
    coldkey: `ck-${hotkey}`,
    active: 1,
    validator_permit: 1,
    emission_tao: 1,
    stake_tao: 999,
    block_number: 10,
    captured_at: 1_750_000_000_000,
  });
  const pools = {
    rows: [
      pool("hk-a", 1, 100, 100, 0.1, 1_749_000_000_000),
      pool("hk-a", 2, 50, 50, 0.2, 1_748_000_000_000),
      pool("hk-b", 1, 25, 25, null, 1_749_000_000_000),
    ],
    capturedAt: 1_750_000_000_000,
    networkTao: 350,
  };

  test("the directory sums each validator's pools on every subnet", () => {
    const data = buildGlobalValidators(
      [
        membership("hk-a", 1),
        membership("hk-a", 2),
        membership("hk-b", 1),
        membership("hk-c", 2),
      ],
      { priceByNetuid: PRICES, pools },
    ) as unknown as { validators: Record<string, unknown>[] };
    const a = data.validators.find((v) => v.hotkey === "hk-a")!;
    assert.equal(a.total_stake_tao, 150);
    assert.ok(Math.abs((a.stake_dominance as number) - 150 / 350) < 1e-9);
    const b = data.validators.find((v) => v.hotkey === "hk-b")!;
    assert.equal(b.total_stake_tao, 25);
    // A validator with no pool holds nothing in it.
    const c = data.validators.find((v) => v.hotkey === "hk-c")!;
    assert.equal(c.total_stake_tao, 0);
  });

  test("the detail carries its own pools' capital and its dominance", () => {
    const detail = buildValidatorDetail(
      [membership("hk-a", 1), membership("hk-a", 2)],
      "hk-a",
      { priceByNetuid: PRICES, pools },
    ) as Record<string, unknown>;
    assert.equal(detail.total_stake_tao, 150);
    // The same share of every pool's TAO the directory gives it.
    assert.ok(Math.abs((detail.stake_dominance as number) - 150 / 350) < 1e-9);
    assert.ok(
      Math.abs((detail.apy_estimate as number) - (0.1 * 100 + 0.2 * 50) / 150) <
        1e-12,
    );
    assert.equal(detail.capital_source, STAKE_POOLS_CAPITAL_SOURCE);
    // The oldest price under this validator's own pools, not every pool's.
    assert.equal(
      detail.stake_priced_at,
      new Date(1_748_000_000_000).toISOString(),
    );

    // The comparison keeps a sourced detail's capital as it is.
    const compared = composeValidatorComparison([detail]) as {
      validators: Record<string, unknown>[];
    };
    assert.equal(compared.validators[0]!.total_stake_tao, 150);
    assert.equal(compared.validators[0]!.apy_estimate_eligible_subnet_count, 2);
  });

  test("without the read the provenance says so", () => {
    assert.deepEqual(validatorCapitalProvenance(null), {
      capital_source: null,
      stake_captured_at: null,
      stake_priced_at: null,
      yield_window_days: YIELD_WINDOW_DAYS,
    });
    assert.equal(
      validatorCapitalProvenance({ ...pools, capturedAt: 0 }).stake_captured_at,
      null,
    );
  });
});
