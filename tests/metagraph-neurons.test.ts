import assert from "node:assert/strict";
import { describe, test } from "vitest";
import {
  formatNeuron as formatNeuronRaw,
  computeImmunityWindow,
  buildSubnetMetagraph as buildSubnetMetagraphRaw,
  selectNeuronRows as selectNeuronRowsRaw,
  buildSubnetValidators as buildSubnetValidatorsRaw,
  buildGlobalValidators as buildGlobalValidatorsRaw,
  buildNeuronDetail as buildNeuronDetailRaw,
  buildValidatorDetail as buildValidatorDetailRaw,
  composeValidatorComparison as composeValidatorComparisonRaw,
  overlayFeaturedValidators as overlayFeaturedValidatorsRaw,
  loadSubnetValidators as loadSubnetValidatorsRaw,
  loadSubnetMetagraph as loadSubnetMetagraphRaw,
  loadNeuron as loadNeuronRaw,
  loadGlobalValidators as loadGlobalValidatorsRaw,
  loadValidatorDetail as loadValidatorDetailRaw,
} from "../src/metagraph-neurons.ts";
import { handleRequest } from "../workers/api.ts";
import { createLocalArtifactEnv } from "../scripts/lib.ts";
import { GlobalValidatorEntrySchema } from "../schemas-src/routes/global-validators.ts";
import { ValidatorDetailArtifactSchema } from "../schemas-src/routes/validator-detail.ts";
import { NeuronDetailArtifactSchema } from "../schemas-src/routes/subnet-metagraph.ts";
import { successEnvelopeSchema } from "../schemas-src/envelope.ts";
import type { Row } from "./row-type.ts";

// Explicit unit prices isolate grouping and emission accumulation in the older
// fixtures. Capital and APY remain unavailable regardless of this map. Separate
// cases below exercise non-unit, missing and zero prices without treating
// metagraph voting weight as a native-alpha position.
const ACCUMULATION_PRICES: Map<number, number | null> = new Map(
  Array.from({ length: 300 }, (_, netuid) => [netuid, 1]),
);

// Every builder/loader below is imported under a *Raw name and re-wrapped
// here: each real implementation in src/metagraph-neurons.ts declares its own
// strict, unknown-valued local `Row` (Record<string, unknown>) and (for the
// row-array builders) a non-nullable `Row[]`/non-null first-argument type,
// but these tests dot repeatedly into the returned shape (data.validators[0].
// foo, etc.) and several also exercise a builder's documented cold-safe
// handling of a non-array/malformed first argument (a bare null, or an array
// containing null/undefined elements). Wrapping once here -- forwarding to
// the real implementation completely unchanged, only casting the input/
// output TYPES -- keeps every call site below exactly as originally written
// instead of casting at each of the ~100 call sites.
function formatNeuron(
  row: unknown,
  featuredHotkeys?: Set<string>,
  immunityPeriod?: number,
): Row {
  return formatNeuronRaw(
    row as Row | null | undefined,
    featuredHotkeys,
    immunityPeriod,
  ) as unknown as Row;
}
function selectNeuronRows(
  data: Row,
  selection: Parameters<typeof selectNeuronRowsRaw>[1],
): Row {
  return selectNeuronRowsRaw(data, selection);
}

function buildSubnetMetagraph(
  rows: unknown,
  netuid: unknown,
  options?: Parameters<typeof buildSubnetMetagraphRaw>[2],
): Row {
  return buildSubnetMetagraphRaw(rows as Row[], netuid, options) as Row;
}
function buildSubnetValidators(
  rows: unknown,
  netuid: unknown,
  options?: Parameters<typeof buildSubnetValidatorsRaw>[2],
): Row {
  return buildSubnetValidatorsRaw(rows as Row[], netuid, options) as Row;
}
function buildGlobalValidators(
  rows: unknown,
  options?: Partial<Parameters<typeof buildGlobalValidatorsRaw>[1]>,
): Row {
  return buildGlobalValidatorsRaw(rows as Row[], {
    priceByNetuid: ACCUMULATION_PRICES,
    ...options,
  }) as Row;
}
function buildNeuronDetail(
  row: unknown,
  netuid: unknown,
  options?: Parameters<typeof buildNeuronDetailRaw>[2],
): Row {
  return buildNeuronDetailRaw(
    row as Row | null | undefined,
    netuid,
    options,
  ) as Row;
}
function buildValidatorDetail(
  rows: unknown,
  hotkey: unknown,
  options?: Partial<Parameters<typeof buildValidatorDetailRaw>[2]>,
): Row {
  return buildValidatorDetailRaw(rows as Row[], hotkey, {
    priceByNetuid: ACCUMULATION_PRICES,
    ...options,
  }) as Row;
}
function composeValidatorComparison(
  details: unknown,
  options?: Parameters<typeof composeValidatorComparisonRaw>[1],
): Row {
  return composeValidatorComparisonRaw(details, options) as Row;
}
function overlayFeaturedValidators(data: unknown): Row {
  return overlayFeaturedValidatorsRaw(data as Row | null | undefined) as Row;
}
async function loadSubnetValidators(
  runner: Parameters<typeof loadSubnetValidatorsRaw>[0],
  netuid: unknown,
): Promise<Row> {
  return (await loadSubnetValidatorsRaw(runner, netuid)) as Row;
}
async function loadSubnetMetagraph(
  runner: Parameters<typeof loadSubnetMetagraphRaw>[0],
  netuid: unknown,
  options?: Parameters<typeof loadSubnetMetagraphRaw>[2],
): Promise<Row> {
  return (await loadSubnetMetagraphRaw(runner, netuid, options)) as Row;
}
async function loadNeuron(
  runner: Parameters<typeof loadNeuronRaw>[0],
  netuid: unknown,
  uid: unknown,
): Promise<Row> {
  return (await loadNeuronRaw(runner, netuid, uid)) as Row;
}
async function loadGlobalValidators(
  runner: Parameters<typeof loadGlobalValidatorsRaw>[0],
  options?: Parameters<typeof loadGlobalValidatorsRaw>[1],
): Promise<Row> {
  return (await loadGlobalValidatorsRaw(runner, options)) as Row;
}
async function loadValidatorDetail(
  runner: Parameters<typeof loadValidatorDetailRaw>[0],
  hotkey: unknown,
): Promise<Row> {
  return (await loadValidatorDetailRaw(runner, hotkey)) as Row;
}

// A `neurons` row (booleans as 0/1 INTEGER, stake/emission already TAO floats).
const ROW = {
  uid: 0,
  hotkey: "5Hk1",
  coldkey: "5Co1",
  active: 1,
  validator_permit: 1,
  rank: 1,
  trust: 0.5,
  validator_trust: 0.99,
  consensus: 0.4,
  incentive: 0.1,
  dividends: 0.2,
  emission_tao: 22.1,
  stake_tao: 1000.5,
  registered_at_block: 6702485,
  is_immunity_period: 0,
  axon: "1.2.3.4:8091",
  block_number: 8454388,
  captured_at: 1750000000000,
};
const MINER = { ...ROW, uid: 5, validator_permit: 0, hotkey: "5Hk5" };
const NEURON_CSV_HEADER =
  "uid,hotkey,coldkey,active,validator_permit,rank,trust,validator_trust,consensus,incentive,dividends,emission_tao,stake_tao,registered_at_block,is_immunity_period,axon";
const MOVERS_CSV_HEADER =
  "netuid,stake_start_tao,stake_end_tao,stake_delta_tao,stake_pct_change,emission_start_tao,emission_end_tao,emission_delta_tao,emission_pct_change,validators_start,validators_end,validators_delta,neurons_start,neurons_end,neurons_delta";
const GLOBAL_VALIDATOR_CSV_HEADER =
  "hotkey,coldkey,coldkey_count,subnet_count,uid_count,total_stake_tao,root_stake_tao,alpha_stake_tao,total_emission_tao,nominator_count,apy_estimate,apy_estimate_eligible_subnet_count,pool_growth_7d,yield_coverage,yield_unavailable_reason,realized_return_1d,realized_return_1w,realized_return_1m,stake_dominance,avg_validator_trust,max_validator_trust,latest_captured_at,latest_block_number,subnets";

describe("axon_routable (#11373)", () => {
  // `axon IS NOT NULL` is not "reachable". Measured 2026-08-16: 5.3% of
  // announced axons point at ranges nobody can route to, and 246 of those
  // miners earn incentive. SN33 announces `192.0.2.1` on 247 of 251 UIDs and
  // those miners take 99.82% of its incentive.

  test("a routable endpoint is reported routable", () => {
    const n = formatNeuron({ ...ROW, axon: "152.53.149.254:8091" });
    assert.equal(n?.axon, "152.53.149.254:8091");
    assert.equal(n?.axon_routable, true);
  });

  test("the SN33 placeholder is announced but NOT routable", () => {
    // The distinction the field exists for: it announced something, and that
    // something is unreachable. Collapsing this into a null axon would lose it.
    const n = formatNeuron({ ...ROW, axon: "192.0.2.1:8091" });
    assert.equal(n?.axon, "192.0.2.1:8091");
    assert.equal(n?.axon_routable, false);
  });

  test("private, loopback and unspecified ranges are not routable", () => {
    for (const axon of [
      "10.0.0.5:8091",
      "192.168.1.1:8091",
      "172.16.0.1:8091",
      "127.0.0.1:8091",
      "0.0.0.0:0",
      "198.51.100.7:8091",
      "203.0.113.9:8091",
    ]) {
      assert.equal(
        formatNeuron({ ...ROW, axon })?.axon_routable,
        false,
        `${axon} must not be routable`,
      );
    }
  });

  test("no axon means NULL routability, never false", () => {
    // False would claim the neuron announced something unreachable. It
    // announced nothing, which is a different fact and the normal state for a
    // validator.
    const n = formatNeuron({ ...ROW, axon: null });
    assert.equal(n?.axon, null);
    assert.equal(n?.axon_routable, null);
  });

  test("the 172.16-31 boundary is exact in both directions", () => {
    assert.equal(
      formatNeuron({ ...ROW, axon: "172.31.255.254:8091" })?.axon_routable,
      false,
    );
    assert.equal(
      formatNeuron({ ...ROW, axon: "172.32.0.1:8091" })?.axon_routable,
      true,
    );
    assert.equal(
      formatNeuron({ ...ROW, axon: "172.15.0.1:8091" })?.axon_routable,
      true,
    );
  });
});

describe("metagraph-neurons builders", () => {
  test("formatNeuron coerces 0/1 INTEGER flags to real booleans", () => {
    const n = formatNeuron(ROW);
    assert.equal(n.active, true);
    assert.equal(n.validator_permit, true);
    assert.equal(n.is_immunity_period, false);
    assert.equal(n.stake_tao, 1000.5);
    assert.equal(n.hotkey, "5Hk1");
    assert.equal(n.axon, "1.2.3.4:8091");
  });

  test("formatNeuron is null-safe", () => {
    assert.equal(formatNeuron(null), null);
    assert.equal(formatNeuron(undefined), null);
  });

  test("formatNeuron defaults every missing field to null/false", () => {
    // Exercises the ?? null + Boolean(falsy) branches (sparse chain row).
    const n = formatNeuron({ uid: 3 });
    assert.equal(n.uid, 3);
    assert.equal(n.hotkey, null);
    assert.equal(n.coldkey, null);
    assert.equal(n.rank, null);
    assert.equal(n.trust, null);
    assert.equal(n.validator_trust, null);
    assert.equal(n.consensus, null);
    assert.equal(n.incentive, null);
    assert.equal(n.dividends, null);
    assert.equal(n.emission_tao, null);
    assert.equal(n.stake_tao, null);
    assert.equal(n.registered_at_block, null);
    assert.equal(n.axon, null);
    assert.equal(n.active, false);
    assert.equal(n.validator_permit, false);
    assert.equal(n.is_immunity_period, false);
  });

  test("formatNeuron coerces string-typed D1 0/1 flags to real booleans", () => {
    // D1 can return an INTEGER flag column as a numeric string ("0"/"1"); the
    // bare Boolean() this replaced would have leaked Boolean("0") === true
    // and Boolean("") === false, so a string "0" flag would silently surface
    // as `active: true`. Same class as the formatRegistration fix in #2487.
    const n = formatNeuron({
      active: "0",
      validator_permit: "1",
      is_immunity_period: "0",
    });
    assert.equal(n.active, false);
    assert.equal(n.validator_permit, true);
    assert.equal(n.is_immunity_period, false);
  });

  test("formatNeuron coerces string-typed uid/registered_at_block, stake/emission, and ratio cells", () => {
    // D1 can return INTEGER / REAL columns as numeric strings ("3" not 3,
    // "1000.5" not 1000.5); the bare `?? null` pass-through this replaced would
    // have leaked strings into the API payload. Same shape as the coercion in
    // blocks.ts (#2435), extrinsics.ts (#2439), and account-events.ts
    // (#2481, #2489). stake/emission additionally round to rao precision so
    // accumulated IEEE-754 float noise never reaches the payload. Ratio fields
    // use nullableNumber + round, matching buildGlobalValidators (#2611).
    const n = formatNeuron({
      uid: "3",
      registered_at_block: "6702485",
      stake_tao: "1000.5",
      emission_tao: "22.123456789",
      rank: "12",
      trust: "0.25",
      validator_trust: "0.4",
      consensus: "0.88",
      incentive: "0.01",
      dividends: "0.02",
    });
    assert.equal(n.uid, 3);
    assert.equal(typeof n.uid, "number");
    assert.equal(n.registered_at_block, 6702485);
    assert.equal(typeof n.registered_at_block, "number");
    assert.equal(n.stake_tao, 1000.5);
    assert.equal(typeof n.stake_tao, "number");
    assert.equal(n.emission_tao, 22.123456789);
    assert.equal(typeof n.emission_tao, "number");
    assert.equal(n.rank, 12);
    assert.equal(typeof n.rank, "number");
    assert.equal(n.trust, 0.25);
    assert.equal(typeof n.trust, "number");
    assert.equal(n.validator_trust, 0.4);
    assert.equal(n.consensus, 0.88);
    assert.equal(n.incentive, 0.01);
    assert.equal(n.dividends, 0.02);
  });

  test("formatNeuron nulls invalid or absent ratio cells", () => {
    const n = formatNeuron({
      rank: null,
      trust: "not-a-number",
      validator_trust: undefined,
    });
    assert.equal(n.rank, null);
    assert.equal(n.trust, null);
    assert.equal(n.validator_trust, null);
  });

  test("formatNeuron coerces string-typed REAL score cells (rank/trust/consensus/…)", () => {
    // rank/trust/validator_trust/consensus/incentive/dividends are nullable REAL
    // columns that D1 can surface as numeric strings ("0.5" not 0.5). #2493 left
    // them on a bare `?? null` pass-through while coercing the other numeric
    // fields, so a string cell leaked straight into the number-typed API payload.
    const n = formatNeuron({
      rank: "0.75",
      trust: "0.5",
      validator_trust: "0.99",
      consensus: "0.4",
      incentive: "0.1",
      dividends: "0.2",
    });
    assert.equal(n.rank, 0.75);
    assert.equal(typeof n.rank, "number");
    assert.equal(n.trust, 0.5);
    assert.equal(n.validator_trust, 0.99);
    assert.equal(n.consensus, 0.4);
    assert.equal(n.incentive, 0.1);
    assert.equal(n.dividends, 0.2);
    assert.equal(typeof n.dividends, "number");
  });

  test("formatNeuron keeps null contract for explicit null score cells", () => {
    // nullableNumber(null) === 0 (Number(null) is 0, which is finite), so the
    // score fields need the same `== null` guard as uid/stake/emission — an
    // explicit null REAL cell must serialize as null, not 0.
    const n = formatNeuron({
      rank: null,
      trust: null,
      validator_trust: null,
      consensus: null,
      incentive: null,
      dividends: null,
    });
    assert.equal(n.rank, null);
    assert.equal(n.trust, null);
    assert.equal(n.validator_trust, null);
    assert.equal(n.consensus, null);
    assert.equal(n.incentive, null);
    assert.equal(n.dividends, null);
  });

  test("formatNeuron rejects blank score cells that coerce to 0 (not rank/trust 0)", () => {
    // Mirrors the blank-cell guard in account-events.ts (#3031): Number("") is 0.
    for (const blank of ["", "   "]) {
      const n = formatNeuron({
        rank: blank,
        trust: blank,
        validator_trust: blank,
        consensus: blank,
        incentive: blank,
        dividends: blank,
      });
      assert.equal(n.rank, null, `rank for ${JSON.stringify(blank)}`);
      assert.equal(n.trust, null, `trust for ${JSON.stringify(blank)}`);
      assert.equal(
        n.validator_trust,
        null,
        `validator_trust for ${JSON.stringify(blank)}`,
      );
      assert.equal(n.consensus, null, `consensus for ${JSON.stringify(blank)}`);
      assert.equal(n.incentive, null, `incentive for ${JSON.stringify(blank)}`);
      assert.equal(n.dividends, null, `dividends for ${JSON.stringify(blank)}`);
    }
    // A literal zero score is still valid — only blank strings are rejected.
    const zero = formatNeuron({ rank: 0, trust: "0" });
    assert.equal(zero.rank, 0);
    assert.equal(zero.trust, 0);
  });

  test("formatNeuron rounds stake_tao / emission_tao to rao precision (no IEEE-754 leak)", () => {
    // Regression for a review follow-up blocker on #2503: stake_tao /
    // emission_tao must be rounded to 1e-9 (rao) precision so a noisy REAL
    // cell (e.g. 22.1234567894) does not leak accumulated IEEE-754 noise
    // into the API payload. Mirrors toTaoOrNull in account-events.ts and
    // roundTao in chain-analytics.ts.
    const n = formatNeuron({
      stake_tao: "22.1234567894",
      emission_tao: "1000.50000000004",
    });
    // 22.1234567894 → 22.123456789 (9 dp); 1000.50000000004 → 1000.5
    assert.equal(n.stake_tao, 22.123456789);
    assert.equal(n.emission_tao, 1000.5);
    // And no extra precision sneaks past rao.
    assert.equal(String(n.stake_tao).split(".")[1]?.length ?? 0, 9);
    assert.equal(String(n.emission_tao).split(".")[1]?.length <= 9, true);
  });

  test("formatNeuron keeps null contract for explicit null cells (regression)", () => {
    // Regression for a review blocker on #2503: the upstream
    // nonNegativeInt / nullableNumber helpers added in #2493 do not have
    // explicit `value == null` guards, so Number(null) === 0 leaks as 0
    // instead of falling through to null. A real store row with explicit null
    // cells must serialize as null (matches the missing-key behavior proven
    // by the existing `defaults every missing field to null/false` test).
    const n = formatNeuron({
      uid: null,
      registered_at_block: null,
      stake_tao: null,
      emission_tao: null,
    });
    assert.equal(n.uid, null);
    assert.equal(n.registered_at_block, null);
    assert.equal(n.stake_tao, null);
    assert.equal(n.emission_tao, null);
  });

  test("formatNeuron rejects blank integer cells that coerce to 0 (not uid/block 0)", () => {
    // Mirrors the blank-cell guard in chain-analytics.ts (#3019): Number("") is 0.
    for (const blank of ["", "   "]) {
      const n = formatNeuron({
        uid: blank,
        registered_at_block: blank,
      });
      assert.equal(n.uid, null, `uid for ${JSON.stringify(blank)}`);
      assert.equal(
        n.registered_at_block,
        null,
        `registered_at_block for ${JSON.stringify(blank)}`,
      );
    }
  });

  test("buildSubnetMetagraph nulls blank snapshot block_number cells (not block 0)", () => {
    for (const blank of ["", "   "]) {
      const data = buildSubnetMetagraph(
        [{ ...ROW, block_number: blank, uid: 1 }],
        7,
      );
      assert.equal(
        data.block_number,
        null,
        `block_number for ${JSON.stringify(blank)}`,
      );
    }
  });

  test("buildSubnetMetagraph stamps count + ISO captured_at", () => {
    const data = buildSubnetMetagraph([ROW, MINER], 7);
    assert.equal(data.netuid, 7);
    assert.equal(data.neuron_count, 2);
    assert.equal(data.block_number, 8454388);
    assert.equal(typeof data.captured_at, "string"); // epoch ms → ISO
    assert.equal(data.neurons.length, 2);
    // empty snapshot → schema-stable empty payload (cold-store safe).
    const empty = buildSubnetMetagraph([], 7);
    assert.equal(empty.neuron_count, 0);
    assert.equal(empty.captured_at, null);
    assert.deepEqual(empty.neurons, []);
  });

  test("buildSubnetValidators counts validators", () => {
    const data = buildSubnetValidators([ROW], 7);
    assert.equal(data.validator_count, 1);
    assert.equal(data.validators[0].validator_permit, true);
  });

  test("formatNeuron omits `featured` when no featuredHotkeys set is passed", () => {
    // buildSubnetMetagraph/buildNeuronDetail/buildValidatorDetail never pass a
    // set, so metagraph/neuron-detail/validator-detail responses keep their
    // existing Neuron shape unchanged (#5166).
    const n = formatNeuron(ROW);
    assert.equal("featured" in n, false);
  });

  test("formatNeuron sets `featured` true/false by hotkey when a set is passed", () => {
    const featured = new Set(["5Hk1"]);
    assert.equal(formatNeuron(ROW, featured).featured, true);
    assert.equal(formatNeuron(MINER, featured).featured, false);
    // An empty (but real) set still yields a real boolean, not an omission.
    assert.equal(formatNeuron(ROW, new Set()).featured, false);
  });

  // --- computeImmunityWindow / formatNeuron's immunityPeriod param (#6640) --

  const IMMUNE_ROW = {
    ...ROW,
    is_immunity_period: 1,
    registered_at_block: 8450000,
    block_number: 8454388,
    captured_at: 1750000000000,
  };

  test("computeImmunityWindow returns {} when the neuron isn't in its immunity window", () => {
    assert.deepEqual(computeImmunityWindow(ROW, formatNeuron(ROW), 7200), {});
  });

  test("computeImmunityWindow returns {} when registered_at_block is unknown", () => {
    const row = { ...IMMUNE_ROW, registered_at_block: null };
    assert.deepEqual(computeImmunityWindow(row, formatNeuron(row), 7200), {});
  });

  test("computeImmunityWindow computes the expiry block and a wall-clock ETA anchored on the snapshot", () => {
    const immunityPeriod = 7200;
    const blocksRemaining =
      IMMUNE_ROW.registered_at_block + immunityPeriod - IMMUNE_ROW.block_number;
    const result = computeImmunityWindow(
      IMMUNE_ROW,
      formatNeuron(IMMUNE_ROW),
      immunityPeriod,
    );
    assert.equal(
      result.immunity_expires_at_block,
      IMMUNE_ROW.registered_at_block + immunityPeriod,
    );
    assert.equal(
      result.immunity_expires_at,
      new Date(
        IMMUNE_ROW.captured_at + blocksRemaining * 12 * 1000,
      ).toISOString(),
    );
  });

  test("computeImmunityWindow still returns the expiry block, but a null ETA, once the window has already elapsed", () => {
    // registered_at_block + immunityPeriod is BEFORE the snapshot's own block --
    // is_immunity_period says yes (chain-authoritative, trusted as-is) but the
    // block math says the window ended before this snapshot was captured.
    const result = computeImmunityWindow(
      IMMUNE_ROW,
      formatNeuron(IMMUNE_ROW),
      1,
    );
    assert.equal(result.immunity_expires_at_block, 8450001);
    assert.equal(result.immunity_expires_at, null);
  });

  test("computeImmunityWindow omits the wall-clock ETA when the snapshot has no usable block_number/captured_at", () => {
    for (const row of [
      { ...IMMUNE_ROW, block_number: null },
      { ...IMMUNE_ROW, captured_at: null },
      { ...IMMUNE_ROW, block_number: "" },
    ]) {
      const result = computeImmunityWindow(row, formatNeuron(row), 7200);
      assert.equal(result.immunity_expires_at_block, 8457200);
      assert.equal(result.immunity_expires_at, null, JSON.stringify(row));
    }
  });

  test("formatNeuron omits immunity_expires_at* when no immunityPeriod is passed", () => {
    // Mirrors the `featured` omission test above -- buildSubnetValidators/
    // buildGlobalValidators/buildValidatorDetail never pass immunityPeriod, so
    // their Neuron-shaped rows keep their existing shape unchanged, and their
    // additionalProperties:false schemas stay valid untouched.
    const n = formatNeuron(IMMUNE_ROW);
    assert.equal("immunity_expires_at_block" in n, false);
    assert.equal("immunity_expires_at" in n, false);
  });

  test("formatNeuron omits immunity_expires_at* when immunityPeriod is invalid", () => {
    for (const bad of [-1, 1.5, Number.NaN, "7200", null, undefined]) {
      const n = formatNeuron(IMMUNE_ROW, undefined, bad as number);
      assert.equal(
        "immunity_expires_at_block" in n,
        false,
        JSON.stringify(bad),
      );
    }
  });

  test("formatNeuron includes immunity_expires_at* when immunityPeriod is a valid non-negative integer", () => {
    const n = formatNeuron(IMMUNE_ROW, undefined, 7200);
    assert.equal(n.immunity_expires_at_block, 8457200);
    assert.equal(typeof n.immunity_expires_at, "string");
  });

  test("formatNeuron omits immunity_expires_at* for a neuron outside its immunity window even with a valid immunityPeriod", () => {
    const n = formatNeuron(ROW, undefined, 7200);
    assert.equal("immunity_expires_at_block" in n, false);
  });

  test("buildSubnetMetagraph threads immunityPeriod through to every row", () => {
    const data = buildSubnetMetagraph([IMMUNE_ROW], 7, {
      immunityPeriod: 7200,
    });
    assert.equal(data.neurons[0].immunity_expires_at_block, 8457200);
  });

  test("buildSubnetMetagraph omits immunity_expires_at* when immunityPeriod isn't passed (back-compat)", () => {
    const data = buildSubnetMetagraph([IMMUNE_ROW], 7);
    assert.equal("immunity_expires_at_block" in data.neurons[0], false);
  });

  test("buildNeuronDetail threads immunityPeriod through", () => {
    const data = buildNeuronDetail(IMMUNE_ROW, 7, { immunityPeriod: 7200 });
    assert.equal(data.neuron.immunity_expires_at_block, 8457200);
  });

  test("buildSubnetValidators always includes `featured`, matched by hotkey", () => {
    const withNoFeatured = buildSubnetValidators([ROW], 7);
    assert.equal(withNoFeatured.validators[0].featured, false);

    const withFeatured = buildSubnetValidators([ROW], 7, {
      featuredHotkeys: new Set(["5Hk1"]),
    });
    assert.equal(withFeatured.validators[0].featured, true);

    const notFeatured = buildSubnetValidators([ROW], 7, {
      featuredHotkeys: new Set(["someone-else"]),
    });
    assert.equal(notFeatured.validators[0].featured, false);
  });

  test("coerces a string-typed D1 block_number to an integer in the snapshot stamp + neuron detail", () => {
    // block_number is a nullable D1 INTEGER that can come back as a numeric
    // string; the snapshot stamp (metagraph/validators) and neuron-detail top
    // level must emit an integer or null, never leak the string into the
    // ["integer","null"] contract field. Mirrors the buildGlobalValidators fix
    // (#2611) for the remaining emission sites.
    const meta = buildSubnetMetagraph([{ ...ROW, block_number: "8454388" }], 7);
    assert.equal(meta.block_number, 8454388);
    assert.equal(typeof meta.block_number, "number");
    const vals = buildSubnetValidators(
      [{ ...ROW, block_number: "8454388" }],
      7,
    );
    assert.equal(vals.block_number, 8454388);
    const detail = buildNeuronDetail({ ...ROW, block_number: "8454388" }, 7);
    assert.equal(detail.block_number, 8454388);
    assert.equal(typeof detail.block_number, "number");
    // a null block_number stays null (not a fabricated 0).
    assert.equal(
      buildNeuronDetail({ ...ROW, block_number: null }, 7).block_number,
      null,
    );
  });

  test("coerces a string-typed D1 captured_at to an ISO timestamp in the snapshot stamp + neuron detail", () => {
    // captured_at is a D1 INTEGER (epoch ms) that can come back as a numeric
    // string; the old Number.isFinite(string) guard dropped a real timestamp to
    // null. Coerce it like block_number beside it. Mirrors #2714/#2725.
    const iso = new Date(1750000000000).toISOString();
    const meta = buildSubnetMetagraph(
      [{ ...ROW, captured_at: "1750000000000" }],
      7,
    );
    assert.equal(meta.captured_at, iso);
    const vals = buildSubnetValidators(
      [{ ...ROW, captured_at: "1750000000000" }],
      7,
    );
    assert.equal(vals.captured_at, iso);
    const detail = buildNeuronDetail(
      { ...ROW, captured_at: "1750000000000" },
      7,
    );
    assert.equal(detail.captured_at, iso);
    // null / blank / invalid / out-of-range stay null (never epoch 1970, never
    // a RangeError). 8.64e15 ms is the max valid Date, so 8640000000000001 is
    // finite but new Date(n) is an Invalid Date.
    for (const captured_at of [null, "", "not-a-date", 8640000000000001]) {
      assert.equal(
        buildNeuronDetail({ ...ROW, captured_at }, 7).captured_at,
        null,
        `captured_at=${JSON.stringify(captured_at)}`,
      );
    }
  });

  test("buildGlobalValidators groups validator identities across subnets", () => {
    const data = buildGlobalValidators(
      [
        {
          ...ROW,
          netuid: 1,
          uid: 2,
          hotkey: "hk-a",
          coldkey: "ck-a",
          stake_tao: "100.1234567891",
          emission_tao: 5,
          validator_trust: "0.4",
          block_number: "10",
          captured_at: 1750000000000,
        },
        {
          ...ROW,
          netuid: 2,
          uid: 1,
          hotkey: "hk-a",
          coldkey: "ck-a2",
          stake_tao: 50,
          emission_tao: 9,
          validator_trust: 0.8,
          block_number: 11,
          captured_at: 1750000001000,
        },
        {
          ...ROW,
          netuid: 5,
          uid: 3,
          hotkey: "hk-a",
          coldkey: "ck-a",
          stake_tao: 1,
          emission_tao: 2,
          validator_trust: 0.6,
          block_number: 12,
          captured_at: 1750000001000,
        },
        {
          ...ROW,
          netuid: 3,
          uid: 0,
          hotkey: "hk-b",
          coldkey: "ck-b",
          stake_tao: 500,
          emission_tao: 1,
          validator_trust: null,
          block_number: 9,
          captured_at: 1740000000000,
        },
        { ...ROW, netuid: 4, uid: 0, hotkey: null },
      ],
      { sort: "subnet_count", limit: 1 },
    );

    assert.equal(data.sort, "subnet_count");
    assert.equal(data.limit, 1);
    assert.equal(data.validator_count, 2);
    assert.equal(data.validators.length, 1);
    assert.equal(data.captured_at, new Date(1750000001000).toISOString());
    assert.equal(data.block_number, 12);
    const top = data.validators[0];
    assert.equal(top.hotkey, "hk-a");
    assert.equal(top.coldkey, "ck-a");
    assert.equal(top.coldkey_count, 2);
    assert.equal(top.subnet_count, 3);
    assert.equal(top.uid_count, 3);
    assert.equal(top.total_stake_tao, null);
    assert.equal(top.root_stake_tao, null); // no netuid-0 row for hk-a
    assert.equal(top.alpha_stake_tao, null);
    assert.equal(top.total_emission_tao, 16);
    assert.equal(top.stake_dominance, null);
    assert.equal(top.avg_validator_trust, 0.6);
    assert.equal(top.max_validator_trust, 0.8);
    assert.equal(top.latest_captured_at, new Date(1750000001000).toISOString());
    assert.equal(top.latest_block_number, 12);
    assert.deepEqual(
      top.subnets.map((s: Row) => [s.netuid, s.uid]),
      [
        [1, 2],
        [2, 1],
        [5, 3],
      ],
    );
  });

  test("buildGlobalValidators does not infer capital legs from root and non-root weights", () => {
    const data = buildGlobalValidators([
      {
        ...ROW,
        netuid: 0,
        uid: 1,
        hotkey: "hk-root",
        coldkey: "ck-root",
        stake_tao: 200.5,
        emission_tao: 1,
      },
      {
        ...ROW,
        netuid: 7,
        uid: 2,
        hotkey: "hk-root",
        coldkey: "ck-root",
        stake_tao: 50.25,
        emission_tao: 3,
      },
      {
        ...ROW,
        netuid: 9,
        uid: 4,
        hotkey: "hk-root",
        coldkey: "ck-root",
        stake_tao: 49.25,
        emission_tao: 2,
      },
    ]);
    const entry = data.validators.find((v: Row) => v.hotkey === "hk-root");
    assert.equal(entry.total_stake_tao, null);
    assert.equal(entry.root_stake_tao, null);
    assert.equal(entry.alpha_stake_tao, null);
  });

  test("buildGlobalValidators joins nominator_count by hotkey, nulls a hotkey with no row (#2549)", () => {
    const data = buildGlobalValidators(
      [
        { ...ROW, netuid: 1, uid: 0, hotkey: "hk-known" },
        { ...ROW, netuid: 1, uid: 1, hotkey: "hk-unknown" },
      ],
      { nominatorCounts: new Map([["hk-known", 42]]) },
    );
    const known = data.validators.find((v: Row) => v.hotkey === "hk-known");
    const unknown = data.validators.find((v: Row) => v.hotkey === "hk-unknown");
    assert.equal(known.nominator_count, 42);
    assert.equal(unknown.nominator_count, null);
  });

  test("buildGlobalValidators defaults nominator_count to null on every entry when no map is passed", () => {
    const data = buildGlobalValidators([
      { ...ROW, netuid: 1, uid: 0, hotkey: "hk-a" },
    ]);
    assert.equal(data.validators[0].nominator_count, null);
  });

  test.each([
    { label: "root-only", netuid: 0, stake_tao: 1000 },
    { label: "non-root voting weight", netuid: 3, stake_tao: 1000 },
    { label: "zero voting weight", netuid: 3, stake_tao: 0 },
    { label: "missing voting weight", netuid: 3, stake_tao: null },
  ])(
    "$label never establishes investment capital or APY",
    ({ netuid, stake_tao }) => {
      const rows = [{ ...ROW, netuid, uid: 0, hotkey: "hk-a", stake_tao }];
      const options = { tempoByNetuid: new Map([[netuid, 360]]) };
      const list = buildGlobalValidators(rows, options);
      const detail = buildValidatorDetail(rows, "hk-a", options);
      for (const entry of [list.validators[0], detail]) {
        assert.equal(entry.total_stake_tao, null);
        assert.equal(entry.root_stake_tao, null);
        assert.equal(entry.alpha_stake_tao, null);
        assert.equal(entry.apy_estimate, null);
        assert.equal(entry.apy_estimate_eligible_subnet_count, 0);
      }
      assert.equal(list.validators[0].stake_dominance, null);
      assert.equal(detail.stake_dominance, null);
      assert.equal(list.validators[0].subnet_count, 1);
      assert.equal(detail.subnets.length, 1);
    },
  );

  test.each([
    { raw: undefined, expected: null },
    { raw: null, expected: null },
    { raw: "", expected: null },
    { raw: "not-a-number", expected: null },
    { raw: -1, expected: null },
    { raw: Number.POSITIVE_INFINITY, expected: null },
    { raw: 0, expected: 0 },
    { raw: "120.5", expected: 120.5 },
  ])(
    "raw voting weight $raw stays measured or explicitly unknown",
    ({ raw, expected }) => {
      const rows = [
        { ...ROW, netuid: 3, uid: 0, hotkey: "hk-a", stake_tao: raw },
      ];
      const list = buildGlobalValidators(rows).validators[0];
      const detail = buildValidatorDetail(rows, "hk-a");
      for (const entry of [list, detail]) {
        assert.equal(entry.subnets[0].stake_alpha, expected);
        assert.equal(entry.total_stake_tao, null);
        assert.equal(entry.apy_estimate, null);
      }
    },
  );

  test("repeated root influence never becomes independent capital across subnets", () => {
    const rows = [0, 3, 8].map((netuid) => ({
      ...ROW,
      netuid,
      uid: 0,
      hotkey: "hk-a",
      stake_tao: netuid === 0 ? 1000 : 180,
      emission_tao: 1,
    }));
    const options = {
      priceByNetuid: new Map([
        [3, 0.5],
        [8, 2],
      ]),
      tempoByNetuid: new Map([
        [0, 100],
        [3, 360],
        [8, 360],
      ]),
    };
    for (const entry of [
      buildGlobalValidators(rows, options).validators[0],
      buildValidatorDetail(rows, "hk-a", options),
    ]) {
      assert.equal(entry.subnet_count, 3);
      assert.equal(entry.total_stake_tao, null);
      assert.equal(entry.root_stake_tao, null);
      assert.equal(entry.alpha_stake_tao, null);
      assert.equal(entry.apy_estimate, null);
      assert.equal(entry.apy_estimate_eligible_subnet_count, 0);
      assert.equal(entry.total_emission_tao, 3.5);
    }
  });

  test("capital schemas preserve nullable compatibility keys with explicit provenance", () => {
    for (const schema of [
      GlobalValidatorEntrySchema,
      ValidatorDetailArtifactSchema,
    ]) {
      for (const field of [
        "total_stake_tao",
        "root_stake_tao",
        "alpha_stake_tao",
        "apy_estimate",
      ] as const) {
        // Seam capital (MET-7467): a measurement again, null with its reason.
        assert.equal(schema.shape[field].parse(null), null);
        assert.equal(schema.shape[field].meta()?.deprecated, undefined);
        assert.ok((schema.shape[field].description ?? "").length > 0);
        assert.doesNotMatch(
          schema.shape[field].description ?? "",
          /always null/,
        );
      }
    }
  });

  // Even apparently complete balance history cannot tell a deposit apart
  // from investment performance. Keep the legacy inputs in these cases to
  // guard against re-enabling the former ratio when old callers pass them.
  test.each([
    { label: "deposit without rewards", current: 1200, baseline: 1000 },
    { label: "unstake without rewards", current: 800, baseline: 1000 },
    { label: "unchanged balance", current: 1000, baseline: 1000 },
    { label: "new position", current: 1000, baseline: 0 },
    { label: "missing history", current: 1000, baseline: null },
  ])(
    "$label does not publish a realized return (#12015)",
    ({ current, baseline }) => {
      const rows = [
        {
          ...ROW,
          netuid: 3,
          uid: 0,
          hotkey: "hk-a",
          stake_tao: current,
          emission_tao: 0,
        },
      ];
      const history = {
        d1: baseline,
        d7: baseline,
        d30: baseline,
        d1_as_of: "2026-08-05",
        d7_as_of: "2026-07-31",
        d30_as_of: "2026-07-06",
      };
      const list = buildGlobalValidators(rows, {
        realizedStakeByHotkey: new Map([["hk-a", history]]),
      });
      const detail = buildValidatorDetail(rows, "hk-a", {
        realizedStake: history,
      });
      for (const entry of [list.validators[0], detail]) {
        assert.equal(entry.total_stake_tao, null);
        for (const window of ["1d", "1w", "1m"]) {
          assert.equal(entry[`realized_return_${window}`], null);
          assert.equal(entry[`realized_return_${window}_as_of`], null);
        }
      }
    },
  );

  test("validator returns remain unavailable without any baseline inputs (#12015)", () => {
    const rows = [
      { ...ROW, netuid: 3, uid: 0, hotkey: "hk-a", stake_tao: 1000 },
    ];
    const list = buildGlobalValidators(rows);
    const detail = buildValidatorDetail(rows, "hk-a");
    for (const entry of [list.validators[0], detail]) {
      for (const window of ["1d", "1w", "1m"]) {
        assert.equal(entry[`realized_return_${window}`], null);
        assert.equal(entry[`realized_return_${window}_as_of`], null);
      }
    }
  });

  test("validator schemas keep nullable legacy return keys and document deprecation (#12015)", () => {
    for (const schema of [
      GlobalValidatorEntrySchema,
      ValidatorDetailArtifactSchema,
    ]) {
      for (const window of ["1d", "1w", "1m"] as const) {
        const metric = schema.shape[`realized_return_${window}`];
        const date = schema.shape[`realized_return_${window}_as_of`];
        assert.equal(metric.parse(null), null);
        assert.equal(date.parse(null), null);
        assert.equal(metric.meta()?.deprecated, true);
        assert.equal(date.meta()?.deprecated, true);
        assert.match(metric.description ?? "", /always null/);
        assert.match(date.description ?? "", /always null/);
      }
    }
  });

  test("buildGlobalValidators takes the first non-null take per hotkey and ignores later rows (#2548)", () => {
    const data = buildGlobalValidators([
      { ...ROW, netuid: 1, uid: 0, hotkey: "hk-a", take: 0.18 },
      // A later row for the same hotkey with a different (or missing) take
      // must not override the first value seen -- take is a single
      // per-hotkey chain fact, not something to re-derive per subnet row.
      { ...ROW, netuid: 2, uid: 0, hotkey: "hk-a", take: 0.25 },
      { ...ROW, netuid: 3, uid: 0, hotkey: "hk-b" },
    ]);
    const byHotkey = Object.fromEntries(
      data.validators.map((v: Row) => [v.hotkey, v.take]),
    );
    assert.equal(byHotkey["hk-a"], 0.18);
    assert.equal(byHotkey["hk-b"], null);
  });

  test("buildGlobalValidators sets `featured` per hotkey entry, defaulting false", () => {
    const data = buildGlobalValidators(
      [
        { ...ROW, netuid: 1, uid: 0, hotkey: "hk-a" },
        { ...ROW, netuid: 2, uid: 0, hotkey: "hk-a" },
        { ...ROW, netuid: 3, uid: 0, hotkey: "hk-b" },
      ],
      { featuredHotkeys: new Set(["hk-a"]) },
    );
    const byHotkey = Object.fromEntries(
      data.validators.map((v: Row) => [v.hotkey, v.featured]),
    );
    assert.equal(byHotkey["hk-a"], true);
    assert.equal(byHotkey["hk-b"], false);

    // No featuredHotkeys option at all -> every entry still carries a real
    // boolean (false), never an omitted/undefined field.
    const noOption = buildGlobalValidators([
      { ...ROW, netuid: 1, hotkey: "hk-c" },
    ]);
    assert.equal(noOption.validators[0].featured, false);
  });

  test("buildGlobalValidators is cold-safe and normalizes direct-call options", () => {
    const empty = buildGlobalValidators(null, {
      sort: "bogus",
      limit: "bogus",
    });
    assert.equal(empty.sort, "subnet_count");
    assert.equal(empty.limit, 20);
    assert.equal(empty.validator_count, 0);
    assert.deepEqual(empty.validators, []);

    // An explicit limit of 0 yields an EMPTY leaderboard (not a bumped-up single
    // row), matching the chain-turnover / chain-stake-flow / chain-weights (#2984)
    // floor-at-0 convention. validator_count still reports the full set.
    const clamped = buildGlobalValidators(
      [{ ...ROW, netuid: 7, uid: 0, hotkey: "hk-a" }],
      { limit: 0 },
    );
    assert.equal(clamped.limit, 0);
    assert.equal(clamped.validator_count, 1);
    assert.equal(clamped.validators.length, 0);
  });

  test("buildGlobalValidators can expose every row to an internal projection", () => {
    const data = buildGlobalValidators(
      [
        { ...ROW, netuid: 7, uid: 0, hotkey: "hk-a", stake_tao: 20 },
        { ...ROW, netuid: 7, uid: 1, hotkey: "hk-b", stake_tao: 10 },
      ],
      { limit: 1, includeAll: true, sort: "total_stake" },
    );
    assert.equal(data.validator_count, 2);
    assert.equal(data.limit, 2);
    assert.deepEqual(
      data.validators.map((validator: Row) => validator.hotkey),
      ["hk-a", "hk-b"],
    );
  });

  test("buildGlobalValidators handles sparse identity rows and trust sorting", () => {
    const data = buildGlobalValidators(
      [
        {
          ...ROW,
          netuid: 1,
          uid: 0,
          hotkey: "hk-low",
          coldkey: "",
          validator_trust: "not-a-number",
          stake_tao: -5,
          emission_tao: -1,
          block_number: 1,
          captured_at: "not-a-date",
        },
        {
          ...ROW,
          netuid: 2,
          uid: 0,
          hotkey: "hk-high",
          coldkey: "ck-high",
          validator_trust: 0.95,
          stake_tao: 10,
          emission_tao: 1,
          block_number: 2,
          captured_at: 1750000002000,
        },
      ],
      { sort: "avg_validator_trust", limit: 10 },
    );

    assert.equal(data.sort, "avg_validator_trust");
    assert.equal(data.captured_at, new Date(1750000002000).toISOString());
    assert.equal(data.block_number, 2);
    assert.equal(data.validators[0].hotkey, "hk-high");
    assert.equal(data.validators[0].avg_validator_trust, 0.95);
    assert.equal(data.validators[1].hotkey, "hk-low");
    assert.equal(data.validators[1].coldkey, null);
    assert.equal(data.validators[1].coldkey_count, 0);
    assert.equal(data.validators[1].avg_validator_trust, null);
    assert.equal(data.validators[1].max_validator_trust, null);
    assert.deepEqual(data.validators[1].subnets[0], {
      netuid: 1,
      uid: 0,
      // Invalid raw voting weight remains unknown, never a measured zero.
      stake_alpha: null,
      voting_weight: null,
      emission_alpha: 0,
      validator_trust: null,
    });
  });

  test("buildGlobalValidators uses deterministic footprint tie-breakers", () => {
    const data = buildGlobalValidators(
      [
        {
          ...ROW,
          netuid: 9,
          uid: 9,
          hotkey: "hk-z",
          coldkey: "ck-b",
          stake_tao: 5,
          emission_tao: 1,
        },
        {
          ...ROW,
          netuid: 8,
          uid: 4,
          hotkey: "hk-z",
          coldkey: "ck-a",
          stake_tao: 5,
          emission_tao: 1,
        },
        {
          ...ROW,
          netuid: 8,
          uid: 5,
          hotkey: "hk-z",
          coldkey: "ck-a",
          stake_tao: 5,
          emission_tao: 1,
        },
        {
          ...ROW,
          netuid: 3,
          uid: 7,
          hotkey: "hk-z",
          coldkey: "ck-c",
          stake_tao: 5,
          emission_tao: 2,
        },
        {
          ...ROW,
          netuid: 2,
          uid: 0,
          hotkey: "hk-a",
          coldkey: "ck-a",
          stake_tao: 1,
          emission_tao: 1,
        },
      ],
      { sort: "subnet_count", limit: 10 },
    );

    assert.deepEqual(
      data.validators.map((validator: Row) => validator.hotkey),
      ["hk-z", "hk-a"],
    );
    assert.equal(data.validators[0].coldkey, "ck-a");
    assert.deepEqual(
      data.validators[0].subnets.map((subnet: Row) => [
        subnet.netuid,
        subnet.uid,
      ]),
      [
        [3, 7],
        [8, 4],
        [8, 5],
        [9, 9],
      ],
    );

    const alphabetical = buildGlobalValidators(
      [
        { ...ROW, netuid: 1, uid: 0, hotkey: "hk-b" },
        { ...ROW, netuid: 2, uid: 0, hotkey: "hk-a" },
      ],
      { sort: "uid_count", limit: 10 },
    );
    assert.deepEqual(
      alphabetical.validators.map((validator: Row) => validator.hotkey),
      ["hk-a", "hk-b"],
    );
  });

  test("buildValidatorDetail aggregates one hotkey's validator rows across every subnet", () => {
    const data = buildValidatorDetail(
      [
        {
          netuid: 1,
          uid: 2,
          hotkey: "hk-a",
          coldkey: "ck-a",
          stake_tao: 100.1234567891,
          emission_tao: 5,
          validator_trust: 0.4,
          captured_at: 1750000000000,
          block_number: 10,
        },
        {
          netuid: 2,
          uid: 1,
          hotkey: "hk-a",
          coldkey: "ck-a",
          stake_tao: 50,
          emission_tao: 9,
          validator_trust: 0.8,
          captured_at: 1750000001000, // later than the first row: updates latest
          block_number: 11,
        },
        {
          netuid: 1,
          uid: 5, // same netuid as the first row, higher uid: exercises the sort's uid tie-break
          hotkey: "hk-a",
          coldkey: "", // empty string: must NOT count as a coldkey
          stake_tao: 1,
          emission_tao: 2,
          validator_trust: null, // must not affect avg/max trust
          captured_at: 1750000001000, // ties the current latest...
          block_number: 15, // ...but wins the tie on a higher block_number
        },
        {
          netuid: 3,
          uid: 0,
          hotkey: "hk-a",
          coldkey: undefined, // missing coldkey: must not count either
          stake_tao: 500,
          emission_tao: 1,
          validator_trust: 0.6,
          captured_at: 1750000001000, // ties again...
          block_number: 10, // ...but LOSES the tie (lower block_number): no update
        },
        {
          netuid: 6,
          uid: 0,
          hotkey: "hk-a",
          coldkey: "ck-new",
          stake_tao: 2,
          emission_tao: 2,
          validator_trust: null,
          captured_at: null, // must still count toward totals/subnets, just not "latest"
          block_number: 999,
        },
        {
          // No netuid at all: must be skipped entirely, proven by the totals below
          // being unaffected by this row's otherwise-huge stake/emission.
          uid: 0,
          hotkey: "hk-a",
          coldkey: "ck-ignored",
          stake_tao: 99999,
          emission_tao: 99999,
        },
      ],
      "hk-a",
    );

    assert.equal(data.hotkey, "hk-a");
    assert.equal(data.coldkey, "ck-a"); // 2 rows vs. ck-new's 1
    assert.equal(data.coldkey_count, 2);
    assert.equal(data.subnet_count, 5);
    assert.equal(data.total_stake_tao, null);
    assert.equal(data.root_stake_tao, null); // no netuid-0 row for hk-a
    assert.equal(data.alpha_stake_tao, null);
    assert.equal(data.total_emission_tao, 19);
    assert.equal(data.avg_validator_trust, 0.6); // (0.4 + 0.8 + 0.6) / 3
    assert.equal(data.max_validator_trust, 0.8);
    assert.equal(data.captured_at, new Date(1750000001000).toISOString());
    assert.equal(data.block_number, 15);
    assert.deepEqual(
      data.subnets.map((s: Row) => [s.netuid, s.uid]),
      [
        [1, 2],
        [1, 5],
        [2, 1],
        [3, 0],
        [6, 0],
      ],
    );
  });

  test("buildValidatorDetail does not infer capital legs from membership weights", () => {
    const data = buildValidatorDetail(
      [
        {
          netuid: 0,
          uid: 1,
          hotkey: "hk-a",
          coldkey: "ck-a",
          stake_tao: 200.5,
          emission_tao: 1,
        },
        {
          netuid: 7,
          uid: 2,
          hotkey: "hk-a",
          coldkey: "ck-a",
          stake_tao: 50.25,
          emission_tao: 3,
        },
        {
          netuid: 9,
          uid: 4,
          hotkey: "hk-a",
          coldkey: "ck-a",
          stake_tao: 49.25,
          emission_tao: 2,
        },
      ],
      "hk-a",
    );
    assert.equal(data.total_stake_tao, null);
    assert.equal(data.root_stake_tao, null);
    assert.equal(data.alpha_stake_tao, null);
  });

  test("buildValidatorDetail passes through the given nominatorCount option (#2549)", () => {
    const withCount = buildValidatorDetail(
      [{ ...ROW, netuid: 1, uid: 0, hotkey: "hk-a" }],
      "hk-a",
      { nominatorCount: 17 },
    );
    assert.equal(withCount.nominator_count, 17);

    const withoutCount = buildValidatorDetail(
      [{ ...ROW, netuid: 1, uid: 0, hotkey: "hk-a" }],
      "hk-a",
    );
    assert.equal(withoutCount.nominator_count, null);
  });

  test("memberships beyond the compact cap never become an APY denominator", () => {
    const rows = Array.from({ length: 15 }, (_, netuid) => ({
      ...ROW,
      netuid,
      uid: netuid,
      hotkey: "hk-a",
      stake_tao: 100 + netuid,
    }));
    const options = {
      tempoByNetuid: new Map(rows.map((row) => [row.netuid, 360])),
    };
    const list = buildGlobalValidators(rows, options).validators[0];
    const detail = buildValidatorDetail(rows, "hk-a", options);
    assert.equal(list.subnets.length, 10);
    assert.equal(detail.subnets.length, 15);
    for (const entry of [list, detail]) {
      assert.equal(entry.subnet_count, 15);
      assert.equal(entry.total_stake_tao, null);
      assert.equal(entry.apy_estimate, null);
      assert.equal(entry.apy_estimate_eligible_subnet_count, 0);
    }
  });

  test("buildValidatorDetail: a null latest block_number is beaten by a real one on a captured_at tie, and a null incoming block_number never wins one", () => {
    const data = buildValidatorDetail(
      [
        {
          netuid: 1,
          uid: 0,
          hotkey: "hk-b",
          captured_at: 1000,
          block_number: null,
        },
        {
          netuid: 2,
          uid: 0,
          hotkey: "hk-b",
          captured_at: 1000,
          block_number: 5,
        },
        {
          netuid: 3,
          uid: 0,
          hotkey: "hk-b",
          captured_at: 1000,
          block_number: null,
        },
      ],
      "hk-b",
    );
    assert.equal(data.captured_at, new Date(1000).toISOString());
    assert.equal(data.block_number, 5);
  });

  test("buildValidatorDetail is cold-safe for non-array/empty input", () => {
    const empty = buildValidatorDetail(null, "hk-cold");
    assert.equal(empty.hotkey, "hk-cold");
    assert.equal(empty.coldkey, null);
    assert.equal(empty.coldkey_identity, null);
    assert.equal(empty.coldkey_count, 0);
    assert.equal(empty.subnet_count, 0);
    assert.equal(empty.total_stake_tao, null);
    assert.equal(empty.root_stake_tao, null);
    assert.equal(empty.alpha_stake_tao, null);
    assert.equal(empty.total_emission_tao, 0);
    assert.equal(empty.nominator_count, null);
    assert.equal(empty.avg_validator_trust, null);
    assert.equal(empty.max_validator_trust, null);
    assert.equal(empty.captured_at, null);
    assert.equal(empty.block_number, null);
    assert.deepEqual(empty.subnets, []);
    assert.equal(empty.take, null);
  });

  test("buildValidatorDetail takes the first non-null take across subnet rows (#2548)", () => {
    const data = buildValidatorDetail(
      [
        { ...ROW, netuid: 1, uid: 0, take: 0.18 },
        // Same hotkey, later row -- must not override the first value seen.
        { ...ROW, netuid: 2, uid: 0, take: 0.3 },
      ],
      "hk-a",
    );
    assert.equal(data.take, 0.18);
  });

  test("buildGlobalValidators reports a null block_number as null, not a fabricated 0", () => {
    // block_number is a nullable INTEGER column and the /validators query does not
    // filter it, so a validator's newest capture can carry block_number: null.
    // Number(null) === 0 must NOT surface as the real chain height 0 (block 0 is
    // the genesis block, a height the neuron was never captured at).
    const data = buildGlobalValidators(
      [
        {
          ...ROW,
          netuid: 1,
          uid: 0,
          hotkey: "hk-null-block",
          block_number: null,
          captured_at: 2000,
        },
        {
          ...ROW,
          netuid: 2,
          uid: 1,
          hotkey: "hk-null-block",
          block_number: 99,
          captured_at: 1000,
        },
      ],
      { sort: "subnet_count", limit: 10 },
    );
    // Newest capture (captured_at 2000) has no block height → both the per-validator
    // and top-level block numbers must be null.
    assert.equal(data.block_number, null);
    assert.equal(data.validators[0].latest_block_number, null);
  });

  test("buildGlobalValidators preserves emissions while capital and dominance stay unavailable", () => {
    const data = buildGlobalValidators(
      [
        {
          ...ROW,
          netuid: 1,
          uid: 0,
          hotkey: "hk-heavy",
          stake_tao: 75,
          emission_tao: 3,
        },
        {
          ...ROW,
          netuid: 2,
          uid: 1,
          hotkey: "hk-heavy",
          stake_tao: 25,
          emission_tao: 1,
        },
        {
          ...ROW,
          netuid: 3,
          uid: 2,
          hotkey: "hk-light",
          stake_tao: 0,
          emission_tao: 0,
        },
        {
          ...ROW,
          netuid: 4,
          uid: 3,
          hotkey: "hk-bad",
          stake_tao: "not-a-number",
          emission_tao: null,
        },
      ],
      { sort: "total_stake", limit: 10 },
    );

    const heavy = data.validators.find((v: Row) => v.hotkey === "hk-heavy");
    const light = data.validators.find((v: Row) => v.hotkey === "hk-light");
    const bad = data.validators.find((v: Row) => v.hotkey === "hk-bad");
    assert.equal(heavy.total_stake_tao, null);
    assert.equal(heavy.total_emission_tao, 4);
    assert.equal(heavy.stake_dominance, null);
    assert.equal(light.total_stake_tao, null);
    assert.equal(light.stake_dominance, null);
    assert.equal(bad.total_stake_tao, null);
    assert.deepEqual(
      data.validators.map((v: Row) => v.hotkey),
      ["hk-bad", "hk-heavy", "hk-light"],
    );
  });

  test("buildGlobalValidators nulls stake dominance when network stake is zero", () => {
    const data = buildGlobalValidators(
      [
        { ...ROW, netuid: 1, uid: 0, hotkey: "hk-a", stake_tao: 0 },
        { ...ROW, netuid: 2, uid: 1, hotkey: "hk-b", stake_tao: 0 },
      ],
      { sort: "subnet_count", limit: 10 },
    );
    assert.equal(
      data.validators.every((v: Row) => v.stake_dominance === null),
      true,
    );
  });

  test("an unavailable total_stake sort uses the deterministic hotkey tie-break", () => {
    const data = buildGlobalValidators(
      [
        { ...ROW, netuid: 1, uid: 0, hotkey: "hk-b", stake_tao: 50 },
        { ...ROW, netuid: 2, uid: 1, hotkey: "hk-a", stake_tao: 50 },
      ],
      { sort: "total_stake", limit: 10 },
    );
    assert.deepEqual(
      data.validators.map((v: Row) => v.hotkey),
      ["hk-a", "hk-b"],
    );
  });

  test("sums a hotkey's priced emission in exact rao space (#2922)", () => {
    // Keep the independent emission sum's rao-precision regression; removing
    // unsupported capital must not change the surviving numerator arithmetic.
    const rows = [];
    let expectedTotalRao = 0n;
    for (let i = 0; i < 5000; i += 1) {
      const stakeTao = 1234.987654321 + i * 0.000000001;
      rows.push({
        ...ROW,
        // Bounded netuids (#9051): ACCUMULATION_PRICES covers 0..299, and this test is
        // about float drift in the rao accumulation -- an out-of-range netuid
        // would silently divert rows to the unpriced residual instead.
        netuid: i % 250,
        uid: 0,
        hotkey: "hk-precision",
        stake_tao: 1000,
        emission_tao: stakeTao,
      });
      expectedTotalRao += BigInt(Math.round(stakeTao * 1e9));
    }
    const data = buildGlobalValidators(rows, {
      sort: "total_stake",
      limit: 10,
    });
    const expectedTotal =
      Number(expectedTotalRao / 1_000_000_000n) +
      Number(expectedTotalRao % 1_000_000_000n) / 1e9;
    const entry = data.validators.find((v: Row) => v.hotkey === "hk-precision");
    assert.equal(
      entry.total_emission_tao,
      Math.round(expectedTotal * 1e9) / 1e9,
    );
  });

  test("builders drop malformed rows and count only real neurons", () => {
    // A null/non-object row can't be a Neuron, so it must not leak into the
    // array — and the count tracks the array (neuron_count === neurons.length),
    // matching the blocks/extrinsics feed builders' .filter(Boolean).
    const data = buildSubnetMetagraph([ROW, null, MINER, undefined], 7);
    assert.equal(data.neurons.length, 2);
    assert.ok(data.neurons.every(Boolean));
    const vals = buildSubnetValidators([ROW, null], 7);
    assert.equal(vals.validators.length, 1);
    assert.equal(vals.validator_count, 1);
  });

  test("buildNeuronDetail returns neuron:null for a cold/absent row", () => {
    assert.equal(buildNeuronDetail(null, 7).neuron, null);
    assert.equal(buildNeuronDetail(ROW, 7).neuron.uid, 0);
  });

  // #5234: server-side coldkey -> account_identity join, exposed as
  // coldkey_identity on both GlobalValidatorEntry and ValidatorDetailArtifact.
  const IDENTITY_ROW = {
    name: "Acme Validators",
    url: "https://acme-validators.io",
    github: "https://github.com/acme-validators",
    image: "https://acme-validators.io/logo.png",
    discord: "acme#1234",
    description: "Professional validator operator",
    additional: "Est. 2023",
    captured_at: 1750000000000,
  };

  test("buildGlobalValidators joins coldkey_identity by coldkey, not hotkey -- shared across two hotkeys (#5234)", () => {
    const identityByColdkey = new Map([["ck-shared", IDENTITY_ROW]]);
    const data = buildGlobalValidators(
      [
        { ...ROW, netuid: 1, uid: 0, hotkey: "hk-a", coldkey: "ck-shared" },
        { ...ROW, netuid: 2, uid: 0, hotkey: "hk-b", coldkey: "ck-shared" },
      ],
      { identityByColdkey },
    );
    const byHotkey = Object.fromEntries(
      data.validators.map((v: Row) => [v.hotkey, v.coldkey_identity]),
    );
    for (const hotkey of ["hk-a", "hk-b"]) {
      assert.equal(byHotkey[hotkey].has_identity, true);
      assert.equal(byHotkey[hotkey].name, "Acme Validators");
      assert.equal(byHotkey[hotkey].url, "https://acme-validators.io/");
      assert.equal(byHotkey[hotkey].discord, "acme#1234");
      assert.equal(
        byHotkey[hotkey].captured_at,
        new Date(1750000000000).toISOString(),
      );
      // schema_version/account are AccountIdentityArtifact-only -- redundant
      // once nested under a row that already states its own coldkey.
      assert.equal(byHotkey[hotkey].schema_version, undefined);
      assert.equal(byHotkey[hotkey].account, undefined);
    }
  });

  test("buildGlobalValidators reports a has_identity:false shape (never omitted) when the coldkey has no identity row (#5234)", () => {
    const data = buildGlobalValidators([
      { ...ROW, netuid: 1, uid: 0, hotkey: "hk-a", coldkey: "ck-no-identity" },
    ]);
    const identity = data.validators[0].coldkey_identity;
    assert.equal(identity.has_identity, false);
    assert.equal(identity.name, null);
    assert.equal(identity.url, null);
    assert.equal(identity.github, null);
    assert.equal(identity.image, null);
    assert.equal(identity.discord, null);
    assert.equal(identity.description, null);
    assert.equal(identity.additional, null);
    assert.equal(identity.captured_at, null);
  });

  test("buildGlobalValidators sets coldkey_identity null only when coldkey itself is null (#5234)", () => {
    const identityByColdkey = new Map([["ck-shared", IDENTITY_ROW]]);
    const data = buildGlobalValidators(
      [{ ...ROW, netuid: 1, uid: 0, hotkey: "hk-a", coldkey: "" }],
      { identityByColdkey },
    );
    assert.equal(data.validators[0].coldkey, null);
    assert.equal(data.validators[0].coldkey_identity, null);
  });

  test("buildValidatorDetail joins coldkey_identity for its primary coldkey (#5234)", () => {
    const identityByColdkey = new Map([["ck-a", IDENTITY_ROW]]);
    const data = buildValidatorDetail(
      [{ ...ROW, netuid: 1, uid: 0, hotkey: "hk-a", coldkey: "ck-a" }],
      "hk-a",
      { identityByColdkey },
    );
    assert.equal(data.coldkey, "ck-a");
    assert.equal(data.coldkey_identity.has_identity, true);
    assert.equal(data.coldkey_identity.name, "Acme Validators");
    assert.equal(
      data.coldkey_identity.description,
      "Professional validator operator",
    );
  });

  test("buildValidatorDetail reports has_identity:false when identityByColdkey has no row for the coldkey (#5234)", () => {
    const data = buildValidatorDetail(
      [{ ...ROW, netuid: 1, uid: 0, hotkey: "hk-a", coldkey: "ck-a" }],
      "hk-a",
      { identityByColdkey: new Map([["ck-other", IDENTITY_ROW]]) },
    );
    assert.equal(data.coldkey, "ck-a");
    assert.equal(data.coldkey_identity.has_identity, false);
    assert.equal(data.coldkey_identity.name, null);
  });
});

describe("overlayFeaturedValidators (#5166)", () => {
  test("moves featured rows to the front on the default (unsorted) view", () => {
    const data = {
      schema_version: 1,
      sort: "subnet_count",
      limit: 20,
      validator_count: 3,
      validators: [
        { hotkey: "hk-a", featured: false },
        { hotkey: "hk-b", featured: true },
        { hotkey: "hk-c", featured: false },
      ],
    };
    const out = overlayFeaturedValidators(data);
    assert.deepEqual(
      out.validators.map((v: Row) => v.hotkey),
      ["hk-b", "hk-a", "hk-c"],
    );
  });

  test("preserves relative order within the featured and non-featured groups (stable partition, not a re-sort)", () => {
    const data = {
      sort: "subnet_count",
      validators: [
        { hotkey: "hk-a", featured: true },
        { hotkey: "hk-b", featured: false },
        { hotkey: "hk-c", featured: true },
        { hotkey: "hk-d", featured: false },
      ],
    };
    const out = overlayFeaturedValidators(data);
    assert.deepEqual(
      out.validators.map((v: Row) => v.hotkey),
      ["hk-a", "hk-c", "hk-b", "hk-d"],
    );
  });

  test("does NOT reorder when an explicit, non-default sort is requested -- featured stays present", () => {
    const data = {
      sort: "total_stake",
      validators: [
        { hotkey: "hk-a", featured: false },
        { hotkey: "hk-b", featured: true },
      ],
    };
    const out = overlayFeaturedValidators(data);
    // Order is untouched (the caller's explicit ranking is honored)...
    assert.deepEqual(
      out.validators.map((v: Row) => v.hotkey),
      ["hk-a", "hk-b"],
    );
    // ...but the flag itself is still on every row, so the frontend can still
    // render the badge.
    assert.equal(out.validators[0].featured, false);
    assert.equal(out.validators[1].featured, true);
  });

  test("always reorders a SubnetValidatorsArtifact (no `sort` field at all)", () => {
    const data = {
      schema_version: 1,
      netuid: 7,
      validator_count: 2,
      validators: [
        { hotkey: "hk-a", featured: false },
        { hotkey: "hk-b", featured: true },
      ],
    };
    const out = overlayFeaturedValidators(data);
    assert.deepEqual(
      out.validators.map((v: Row) => v.hotkey),
      ["hk-b", "hk-a"],
    );
  });

  test("is a no-op when nothing is featured", () => {
    const data = {
      sort: "subnet_count",
      validators: [
        { hotkey: "hk-a", featured: false },
        { hotkey: "hk-b", featured: false },
      ],
    };
    const out = overlayFeaturedValidators(data);
    assert.deepEqual(
      out.validators.map((v: Row) => v.hotkey),
      ["hk-a", "hk-b"],
    );
  });

  test("is null-safe / shape-safe (cold payloads, missing validators array)", () => {
    assert.equal(overlayFeaturedValidators(null), null);
    assert.equal(overlayFeaturedValidators(undefined), undefined);
    const noValidators = { sort: "subnet_count" };
    assert.equal(overlayFeaturedValidators(noValidators), noValidators);
    const empty = { sort: "subnet_count", validators: [] };
    assert.deepEqual(overlayFeaturedValidators(empty).validators, []);
  });
});

describe("metagraph-neurons loaders", () => {
  // A runner that filters by validator_permit and APPLIES the SQL's ORDER BY
  // (parsing the real clause), so a missing tie-break would actually reorder the
  // result — not a circular check that passes regardless.
  function orderingRunner(rows: Row[]) {
    return async (sql: string) => {
      let r = rows.filter((x: Row) => x.validator_permit === 1);
      const order = /ORDER BY (.+?)(?:$|\bLIMIT\b)/.exec(sql);
      if (order) {
        const keys = order[1]
          .split(",")
          .map((part) => part.trim().split(/\s+/));
        r = [...r].sort((a, b) => {
          for (const [col, dir] of keys) {
            const delta = (a[col] - b[col]) * (dir === "DESC" ? -1 : 1);
            if (delta !== 0) return delta;
          }
          return 0;
        });
      }
      return r;
    };
  }

  test("loadSubnetValidators ranks by stake, breaking equal-stake ties by uid", async () => {
    const runner = orderingRunner([
      { uid: 9, validator_permit: 1, stake_tao: 100 },
      { uid: 2, validator_permit: 1, stake_tao: 100 }, // tie with uid 9
      { uid: 5, validator_permit: 1, stake_tao: 250 },
      { uid: 4, validator_permit: 0, stake_tao: 999 }, // not a validator
    ]);
    const data = await loadSubnetValidators(runner, 7);
    // 250 first; the two 100-stake validators tie → uid ascending (2 before 9).
    assert.deepEqual(
      data.validators.map((v: Row) => v.uid),
      [5, 2, 9],
    );
    assert.equal(data.validator_count, 3); // the miner is excluded
  });

  // loadSubnetMetagraph and loadNeuron below had no direct test: every
  // assertion about them went through a route or an MCP tool, so the two
  // things they own -- which SQL they emit, and what a miss answers -- were
  // only ever implied. Both are the shared read path for the REST handler AND
  // the MCP tool, so a change here moves two surfaces at once.
  function capturing(rows: Row[]) {
    const seen: { sql: string; params: unknown[] }[] = [];
    return {
      seen,
      runner: async (sql: string, params: unknown[] = []) => {
        seen.push({ sql, params });
        return rows;
      },
    };
  }

  test("loadSubnetMetagraph binds the netuid and leaves miners in by default", async () => {
    const { runner, seen } = capturing([
      { uid: 0, validator_permit: 1, stake_tao: 5 },
      { uid: 1, validator_permit: 0, stake_tao: 2 },
    ]);
    const data = await loadSubnetMetagraph(runner, 7);
    // Bound, never interpolated: a netuid spliced into the text would make
    // this loader the one place a caller-supplied value reaches the SQL.
    assert.deepEqual(seen[0].params, [7]);
    assert.ok(!seen[0].sql.includes("validator_permit = TRUE"));
    assert.equal(data.netuid, 7);
    assert.equal((data.neurons as Row[]).length, 2, "the miner is present");
  });

  test("loadSubnetMetagraph's validatorsOnly narrows the query, not the result", async () => {
    // The filter belongs in SQL so a 128-row subnet does not cross the wire to
    // be discarded in JS. Asserting on the emitted clause is the only way to
    // tell those two implementations apart -- both return the same rows here.
    const { runner, seen } = capturing([{ uid: 0, validator_permit: 1 }]);
    await loadSubnetMetagraph(runner, 7, { validatorsOnly: true });
    assert.match(seen[0].sql, /AND validator_permit = TRUE/);
    assert.match(seen[0].sql, /ORDER BY uid/);
  });

  test("loadNeuron asks for one row by (netuid, uid)", async () => {
    const { runner, seen } = capturing([{ uid: 3, netuid: 7, stake_tao: 1 }]);
    const data = await loadNeuron(runner, 7, 3);
    assert.deepEqual(seen[0].params, [7, 3]);
    assert.match(seen[0].sql, /LIMIT 1/);
    assert.equal(data.netuid, 7);
    assert.ok(data.neuron);
  });

  test("loadNeuron answers a miss with the schema-stable empty shape", async () => {
    // `rows[0] ?? null` rather than a throw or a bare undefined: a uid that is
    // not registered is a normal answer, and the caller still needs the
    // envelope's shape to be the same one a hit produces.
    const { runner } = capturing([]);
    const data = await loadNeuron(runner, 7, 999);
    assert.equal(data.netuid, 7);
    assert.equal(data.schema_version, 1);
    assert.equal(data.captured_at, null);
    assert.equal(data.block_number, null);
  });

  test("loadGlobalValidators reads validator rows and applies requested ranking", async () => {
    let seenSql = "";
    let seenParams = null;
    const data = await loadGlobalValidators(
      async (sql, params) => {
        // #9051: the loader now ALSO issues a subnet_snapshots price read --
        // answer it separately so the neurons assertions below still pin the
        // neurons query, and so both fixture subnets carry a real price.
        if (sql.includes("subnet_snapshots")) {
          return [
            { netuid: 1, alpha_price_tao: 1 },
            { netuid: 2, alpha_price_tao: 1 },
          ];
        }
        // The identity join reads account_identity in the same pass.
        if (sql.includes("account_identity")) {
          return [{ account: "ck-a", name: "Ventura Labs" }];
        }
        seenSql = sql;
        seenParams = params;
        return [
          {
            netuid: 1,
            uid: 0,
            hotkey: "hk-a",
            coldkey: "ck-a",
            stake_tao: 10,
            emission_tao: 7,
            validator_trust: 0.7,
          },
          {
            netuid: 2,
            uid: 0,
            hotkey: "hk-b",
            coldkey: "ck-b",
            stake_tao: 100,
            emission_tao: 1,
            validator_trust: 0.5,
          },
        ];
      },
      { sort: "avg_validator_trust", limit: 1 },
    );
    assert.match(seenSql, /validator_permit = TRUE AND hotkey IS NOT NULL/);
    assert.match(seenSql, /ORDER BY hotkey ASC/);
    assert.deepEqual(seenParams, []);
    assert.equal(data.validators.length, 1);
    assert.equal(data.validators[0].hotkey, "hk-a");
    // The D1 loader joins account_identity itself now (the old #5234 posture
    // left this Map empty and relied on a Postgres route that no longer exists).
    assert.equal(data.validators[0].coldkey_identity.name, "Ventura Labs");
    assert.equal(data.validators[0].coldkey_identity.has_identity, true);
  });

  test("loadGlobalValidators degrades to no-identity when the identity read fails", async () => {
    const data = await loadGlobalValidators(async (sql) => {
      if (sql.includes("subnet_snapshots")) {
        return [{ netuid: 1, alpha_price_tao: 1 }];
      }
      if (sql.includes("account_identity")) {
        throw new Error("account_identity unavailable");
      }
      return [
        {
          netuid: 1,
          uid: 0,
          hotkey: "hk-a",
          coldkey: "ck-a",
          stake_tao: 10,
          emission_tao: 7,
          validator_trust: 0.7,
        },
      ];
    });
    assert.equal(data.validators.length, 1);
    assert.equal(data.validators[0].coldkey_identity.has_identity, false);
    assert.equal(data.validators[0].coldkey_identity.name, null);
  });

  test("loadValidatorDetail queries by hotkey + validator_permit, ordered by netuid/uid", async () => {
    let seenSql = "";
    let seenParams = null;
    const data = await loadValidatorDetail(async (sql, params) => {
      // #9051: see loadGlobalValidators above -- answer the price read
      // separately so the assertions pin the neurons query.
      if (sql.includes("subnet_snapshots")) {
        return [
          { netuid: 1, alpha_price_tao: 1 },
          { netuid: 2, alpha_price_tao: 1 },
        ];
      }
      // Identity join, same as the leaderboard loader.
      if (sql.includes("account_identity")) {
        return [{ account: "ck-a", name: "Yuma" }];
      }
      seenSql = sql;
      seenParams = params;
      return [
        { netuid: 2, uid: 0, hotkey: "hk-a", coldkey: "ck-a", stake_tao: 10 },
        { netuid: 1, uid: 3, hotkey: "hk-a", coldkey: "ck-a", stake_tao: 20 },
      ];
    }, "hk-a");
    assert.match(seenSql, /hotkey = \? AND validator_permit = TRUE/);
    assert.match(seenSql, /ORDER BY netuid ASC, uid ASC/);
    assert.deepEqual(seenParams, ["hk-a"]);
    assert.equal(data.hotkey, "hk-a");
    assert.equal(data.subnet_count, 2);
    assert.equal(data.coldkey_identity.name, "Yuma");
  });
});

// D1 mock honoring the handlers' WHERE clauses.
function neuronsD1(rows: Row[]) {
  return {
    prepare(sql: string) {
      return {
        bind(...params: unknown[]) {
          return {
            all() {
              let r = rows;
              if (sql.includes("validator_permit = TRUE")) {
                r = r.filter((x: Row) => x.validator_permit === 1);
              }
              if (sql.includes("AND uid = ?")) {
                r = r.filter((x: Row) => x.uid === params[1]);
              }
              if (sql.includes("hotkey = ?")) {
                r = r.filter((x: Row) => x.hotkey === params[0]);
              }
              return Promise.resolve({ results: r });
            },
          };
        },
      };
    },
  };
}

const getJson = async (path: string, env: Row) => {
  const res = await handleRequest(
    new Request(`https://api.metagraph.sh${path}`),
    env as unknown as Env,
    {},
  );
  const body: unknown = await res.json();
  return { res, body };
};

const getText = async (path: string, env: Row, init = {}) => {
  const res = await handleRequest(
    new Request(`https://api.metagraph.sh${path}`, init),
    env as unknown as Env,
    {},
  );
  return { res, text: await res.text() };
};

function createMoversEnv({ comparable = true } = {}) {
  return {
    ...createLocalArtifactEnv(),
    METAGRAPH_HEALTH_DB: {
      prepare(sql: string) {
        return {
          bind() {
            return {
              all() {
                if (/MIN\(snapshot_date\)/.test(sql)) {
                  return Promise.resolve({
                    results: [
                      comparable
                        ? { start_date: "2026-05-31", end_date: "2026-06-30" }
                        : {
                            start_date: "2026-06-30",
                            end_date: "2026-06-30",
                          },
                    ],
                  });
                }
                if (/GROUP BY netuid, snapshot_date/.test(sql)) {
                  return Promise.resolve({
                    results: [
                      {
                        netuid: 1,
                        snapshot_date: "2026-05-31",
                        neuron_count: 10,
                        validator_count: 3,
                        total_stake_tao: 100,
                        total_emission_tao: 5,
                      },
                      {
                        netuid: 1,
                        snapshot_date: "2026-06-30",
                        neuron_count: 12,
                        validator_count: 4,
                        total_stake_tao: 250,
                        total_emission_tao: 9,
                      },
                      {
                        netuid: 2,
                        snapshot_date: "2026-05-31",
                        neuron_count: 8,
                        validator_count: 2,
                        total_stake_tao: 50,
                        total_emission_tao: 4,
                      },
                      {
                        netuid: 2,
                        snapshot_date: "2026-06-30",
                        neuron_count: 8,
                        validator_count: 2,
                        total_stake_tao: 30,
                        total_emission_tao: 4,
                      },
                    ],
                  });
                }
                return Promise.resolve({ results: [] });
              },
            };
          },
        };
      },
    },
  };
}

describe("metagraph routes (#1304/#1305) via the Worker", () => {
  const env = {
    ...createLocalArtifactEnv(),
    METAGRAPH_HEALTH_DB: neuronsD1([ROW, MINER]),
  };

  test("GET /subnets/{n}/metagraph?format=csv emits a header-only cold export", async () => {
    const coldEnv = {
      ...createLocalArtifactEnv(),
      METAGRAPH_HEALTH_DB: neuronsD1([]),
    };
    const { res, text } = await getText(
      "/api/v1/subnets/7/metagraph?format=csv",
      coldEnv,
    );
    assert.equal(res.status, 200);
    assert.equal(text, NEURON_CSV_HEADER);
  });

  test("GET /subnets/movers?format=csv emits a header-only cold export", async () => {
    const { text } = await getText(
      "/api/v1/subnets/movers?format=csv",
      createMoversEnv({ comparable: false }),
    );
    assert.equal(text, MOVERS_CSV_HEADER);
  });

  test("GET /subnets/movers rejects invalid response formats", async () => {
    const { res } = await getJson("/api/v1/subnets/movers?format=xml", env);
    assert.equal(res.status, 400);
  });

  test("GET /subnets/{n}/validators rejects invalid response formats", async () => {
    const { res } = await getJson(
      "/api/v1/subnets/7/validators?format=xml",
      env,
    );
    assert.equal(res.status, 400);
  });

  test("GET /validators?format=csv emits a header-only cold export", async () => {
    const coldEnv = {
      ...createLocalArtifactEnv(),
      METAGRAPH_HEALTH_DB: neuronsD1([]),
    };
    const { text } = await getText("/api/v1/validators?format=csv", coldEnv);
    assert.equal(text, GLOBAL_VALIDATOR_CSV_HEADER);
  });

  test("GET /validators rejects invalid query params", async () => {
    const { res } = await getJson("/api/v1/validators?sort=bogus", env);
    assert.equal(res.status, 400);

    const unsupported = await getJson("/api/v1/validators?foo=bar", env);
    assert.equal(unsupported.res.status, 400);

    const badLimit = await getJson("/api/v1/validators?limit=0", env);
    assert.equal(badLimit.res.status, 400);

    const badFormat = await getJson("/api/v1/validators?format=xml", env);
    assert.equal(badFormat.res.status, 400);

    const emptyFormat = await getJson("/api/v1/validators?format=", env);
    assert.equal(emptyFormat.res.status, 400);
  });

  const HOTKEY = "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5";

  test("GET /validators/{hotkey} for an absent hotkey returns a zeroed aggregate, never 404", async () => {
    const { res, body: rawBody } = await getJson(
      `/api/v1/validators/${HOTKEY}`,
      env,
    );
    assert.equal(res.status, 200);
    const body = successEnvelopeSchema(ValidatorDetailArtifactSchema).parse(
      rawBody,
    );
    assert.equal(body.data.hotkey, HOTKEY);
    assert.equal(body.data.subnet_count, 0);
    assert.deepEqual(body.data.subnets, []);
  });

  test("GET /subnets/{n}/neurons/{uid} for an absent uid → 200 neuron:null", async () => {
    const { res, body: rawBody } = await getJson(
      "/api/v1/subnets/7/neurons/999",
      env,
    );
    assert.equal(res.status, 200);
    const body = successEnvelopeSchema(NeuronDetailArtifactSchema).parse(
      rawBody,
    );
    assert.equal(body.data.neuron, null);
  });

  test("an unsupported query param → 400", async () => {
    const { res } = await getJson("/api/v1/subnets/7/metagraph?bogus=1", env);
    assert.equal(res.status, 400);

    const badFormat = await getJson(
      "/api/v1/subnets/7/metagraph?format=xml",
      env,
    );
    assert.equal(badFormat.res.status, 400);
  });
});

describe("composeValidatorComparison (#6035)", () => {
  // A minimal buildValidatorDetail-shaped object -- only the fields the
  // comparison projects, plus a subnets[] for the subnet_context path.
  function detail(overrides = {}) {
    return {
      schema_version: 1,
      hotkey: "5Hk-a",
      coldkey: "5Co-a",
      coldkey_identity: { has_identity: false, name: null },
      take: 0.18,
      apy_estimate: 0.2,
      apy_estimate_eligible_subnet_count: 2,
      nominator_count: 42,
      total_stake_tao: 1000,
      total_emission_tao: 5,
      avg_validator_trust: 0.9,
      max_validator_trust: 0.99,
      subnet_count: 2,
      subnets: [
        { netuid: 7, uid: 3, stake_tao: 800, validator_trust: 0.9 },
        { netuid: 12, uid: 4, stake_tao: 200, validator_trust: 0.8 },
      ],
      ...overrides,
    };
  }

  test("projects the decision fields for each validator, preserving order", () => {
    const out = composeValidatorComparison([
      detail({ hotkey: "5Hk-a" }),
      detail({ hotkey: "5Hk-b", take: 0.05, nominator_count: 7 }),
    ]);
    assert.equal(out.schema_version, 1);
    assert.equal(out.netuid, null);
    assert.equal(out.validator_count, 2);
    assert.deepEqual(
      out.validators.map((v: Row) => v.hotkey),
      ["5Hk-a", "5Hk-b"],
    );
    const first = out.validators[0];
    // Exactly the projected fields -- no subnets[] pass-through, and no
    // transaction/signing field ever appears.
    assert.deepEqual(Object.keys(first).sort(), [
      "apy_estimate",
      "apy_estimate_eligible_subnet_count",
      "avg_validator_trust",
      "coldkey",
      "coldkey_identity",
      "hotkey",
      "max_validator_trust",
      "nominator_count",
      "subnet_context",
      "subnet_count",
      "take",
      "total_emission_tao",
      "total_stake_tao",
    ]);
    assert.equal(first.total_stake_tao, null);
    assert.equal(first.apy_estimate, null);
    assert.equal(first.apy_estimate_eligible_subnet_count, 0);
    assert.equal(first.take, 0.18);
    assert.equal(first.nominator_count, 42);
    assert.deepEqual(first.coldkey_identity, {
      has_identity: false,
      name: null,
    });
    // An estimate from the stake pools comes with what it was made from.
    const [sourced] = composeValidatorComparison([
      detail({
        capital_source: "stake_pools",
        pool_growth_7d: 0.004,
        yield_coverage: 0.9,
      }),
    ]).validators;
    assert.equal(sourced.apy_estimate, 0.2);
    assert.equal(sourced.pool_growth_7d, 0.004);
    assert.equal(sourced.yield_coverage, 0.9);
    assert.equal(sourced.yield_unavailable_reason, null);
    // netuid omitted -> no subnet context on any row.
    assert.equal(first.subnet_context, null);
    assert.equal(out.validators[1].subnet_context, null);
  });

  test("with a netuid, each row carries its membership in that subnet or null", () => {
    const out = composeValidatorComparison(
      [
        detail({ hotkey: "5Hk-a" }),
        // A validator that does not validate on netuid 7.
        detail({
          hotkey: "5Hk-b",
          subnets: [{ netuid: 12, uid: 9, stake_tao: 200 }],
        }),
      ],
      { netuid: 7 },
    );
    assert.equal(out.netuid, 7);
    assert.deepEqual(out.validators[0].subnet_context, {
      netuid: 7,
      uid: 3,
      stake_tao: 800,
      validator_trust: 0.9,
    });
    assert.equal(out.validators[1].subnet_context, null);
  });

  test("missing fields and a missing subnets[] degrade to null, never throw", () => {
    const out = composeValidatorComparison(
      [
        // No coldkey_identity, no take, no subnets -- every gap becomes null.
        { hotkey: "5Hk-c" },
        // A null element must not crash the projection.
        null,
      ],
      { netuid: 7 },
    );
    assert.equal(out.validator_count, 2);
    const sparse = out.validators[0];
    assert.equal(sparse.hotkey, "5Hk-c");
    assert.equal(sparse.take, null);
    assert.equal(sparse.coldkey_identity, null);
    assert.equal(sparse.subnet_context, null);
    const nullRow = out.validators[1];
    assert.equal(nullRow.hotkey, null);
    assert.equal(nullRow.subnet_context, null);
  });

  test("a non-array `details` yields an empty, schema-stable comparison", () => {
    const out = composeValidatorComparison(undefined);
    assert.equal(out.schema_version, 1);
    assert.equal(out.netuid, null);
    assert.equal(out.validator_count, 0);
    assert.deepEqual(out.validators, []);
  });
});

// Emission pricing remains independent of the now unavailable capital fields.
// No price coverage, including a zero price, validates economic principal.
describe("emission pricing and unavailable validator capital", () => {
  const PRICES = new Map<number, number | null>([
    [1, 0.5],
    [2, 0.02],
    [3, null], // a subnet whose snapshot carries no price
  ]);

  test("buildGlobalValidators prices emissions without pricing voting weight", () => {
    const data = buildGlobalValidators(
      [
        // Root membership voting weight remains raw evidence.
        {
          netuid: 0,
          uid: 0,
          hotkey: "hk",
          coldkey: "ck",
          stake_tao: 100,
          emission_tao: 2,
        },
        // SN1 voting weight is not a native-alpha position to price.
        {
          netuid: 1,
          uid: 0,
          hotkey: "hk",
          coldkey: "ck",
          stake_tao: 1000,
          emission_tao: 10,
        },
        // SN2 has its own independent voting-weight scale.
        {
          netuid: 2,
          uid: 0,
          hotkey: "hk",
          coldkey: "ck",
          stake_tao: 5000,
          emission_tao: 50,
        },
        // SN3 lacks a price; only emission keeps the existing exclusion behavior.
        {
          netuid: 3,
          uid: 0,
          hotkey: "hk",
          coldkey: "ck",
          stake_tao: 777,
          emission_tao: 7,
        },
      ],
      { priceByNetuid: PRICES },
    );
    const v = data.validators[0] as Row;
    assert.equal(v.total_stake_tao, null);
    assert.equal(v.root_stake_tao, null);
    assert.equal(v.alpha_stake_tao, null);
    assert.equal(v.total_emission_tao, 2 + 5 + 1); // 2 + 10*0.5 + 50*0.02
    // Missing prices do not remove observed membership evidence.
    assert.equal(v.subnet_count, 4);
  });

  test("prices cannot establish stake dominance from voting weights", () => {
    const data = buildGlobalValidators(
      [
        {
          netuid: 1,
          uid: 0,
          hotkey: "big",
          coldkey: "ck",
          stake_tao: 1000,
          emission_tao: 0,
        },
        {
          netuid: 2,
          uid: 0,
          hotkey: "small",
          coldkey: "ck",
          stake_tao: 5000,
          emission_tao: 0,
        },
      ],
      { priceByNetuid: PRICES },
    );
    // Neither a raw-weight ranking nor a price-weighted ranking can establish
    // either validator's economic holdings or its share of a common total.
    const byHotkey = Object.fromEntries(
      (data.validators as Array<Record<string, unknown>>).map((v) => [
        v.hotkey,
        v,
      ]),
    );
    // Price coverage cannot establish independent economic principal.
    assert.equal((byHotkey.big as Row).stake_dominance, null);
    assert.equal((byHotkey.small as Row).stake_dominance, null);
  });

  test("buildValidatorDetail keeps legacy capital fields unavailable with complete prices", () => {
    const data = buildValidatorDetail(
      [
        {
          netuid: 0,
          uid: 0,
          hotkey: "hk",
          coldkey: "ck",
          stake_tao: 40,
          emission_tao: 0,
        },
        {
          netuid: 1,
          uid: 1,
          hotkey: "hk",
          coldkey: "ck",
          stake_tao: 200,
          emission_tao: 0,
        },
        {
          netuid: 3,
          uid: 2,
          hotkey: "hk",
          coldkey: "ck",
          stake_tao: 9,
          emission_tao: 1,
        },
      ],
      "hk",
      { priceByNetuid: PRICES },
    );
    assert.equal(data.total_stake_tao, null);
    assert.equal(data.root_stake_tao, null);
    assert.equal(data.alpha_stake_tao, null);
  });

  test("an empty price map cannot establish capital from root or non-root weights", () => {
    const data = buildValidatorDetail(
      [
        {
          netuid: 0,
          uid: 0,
          hotkey: "hk",
          coldkey: "ck",
          stake_tao: 5,
          emission_tao: 0,
        },
        {
          netuid: 7,
          uid: 1,
          hotkey: "hk",
          coldkey: "ck",
          stake_tao: 1_000_000,
          emission_tao: 3,
        },
      ],
      "hk",
      { priceByNetuid: new Map() },
    );
    assert.equal(data.total_stake_tao, null);
  });

  test("a zero price does not turn unmeasured principal into zero capital", () => {
    const data = buildValidatorDetail(
      [
        {
          netuid: 9,
          uid: 0,
          hotkey: "hk",
          coldkey: "ck",
          stake_tao: 500,
          emission_tao: 0,
        },
      ],
      "hk",
      { priceByNetuid: new Map([[9, 0]]) },
    );
    assert.equal(data.total_stake_tao, null);
  });
});

// #11371: whether the miners a subnet PAYS are the miners that can be REACHED.
// On roughly half the subnets that pay miners at all, not one earner publishes
// a routable endpoint, and every axon-shaped surface here used to imply
// otherwise.
describe("axonEarningSummary", () => {
  const miner = (
    uid: number,
    incentive: number | null,
    axon: string | null,
  ) => ({ uid, hotkey: `hk${uid}`, incentive, axon });

  test("counts earners, and only the ROUTABLE ones as announcing", () => {
    // 1.2.3.4 is routable; 10.x and 127.x are announced and unreachable, and
    // so is 203.0.113.x -- RFC 5737 documentation space, which is exactly the
    // kind of address that looks announced and reaches nobody. The distinction
    // is the point: "announces something" is a weaker claim than "can be
    // reached", and 5.3% of announced axons network-wide fail it.
    const data = buildSubnetMetagraph(
      [
        miner(0, 0.5, "1.2.3.4:8091"),
        miner(1, 0.3, "10.0.0.1:8091"),
        miner(2, 0.2, "127.0.0.1:8091"),
        miner(3, 0, "8.8.8.8:8091"),
        miner(4, null, "8.8.4.4:8091"),
      ],
      7,
    );
    assert.deepEqual(data.axon_earning, {
      earning_miners: 3,
      announcing_earners: 1,
      incentive_share_to_announcers: 0.5,
      burn_excluded: false,
    });
  });

  test("a subnet paying no miners reports NULL, not a zero share", () => {
    // 0 would read as "pays miners, none reachable" -- the opposite of an
    // empty set, and exactly the confusion this surface exists to remove.
    const data = buildSubnetMetagraph(
      [miner(0, 0, "1.2.3.4:8091"), miner(1, null, null)],
      7,
    );
    assert.equal(data.axon_earning.earning_miners, 0);
    assert.equal(data.axon_earning.incentive_share_to_announcers, null);
  });

  test("EXCLUDES the burn UID when the caller resolved a burn hotkey", () => {
    // Burn earns incentive and is not a miner, so counting it dilutes the very
    // share this reports.
    const rows = [
      miner(0, 0.6, null), // the burn sink
      miner(1, 0.4, "1.2.3.4:8091"),
    ];
    const withBurn = buildSubnetMetagraph(rows, 7, {
      burnOwner: { hotkey: "hk0", coldkey: null },
    });
    assert.deepEqual(withBurn.axon_earning, {
      earning_miners: 1,
      announcing_earners: 1,
      incentive_share_to_announcers: 1,
      burn_excluded: true,
    });
  });

  test("says so when burn could NOT be excluded, rather than quietly folding it in", () => {
    // Same rows, no burn hotkey resolved: the figures now include burn, and
    // `burn_excluded: false` is what tells a reader which answer they have.
    const rows = [miner(0, 0.6, null), miner(1, 0.4, "1.2.3.4:8091")];
    const unknown = buildSubnetMetagraph(rows, 7);
    assert.equal(unknown.axon_earning.burn_excluded, false);
    assert.equal(unknown.axon_earning.earning_miners, 2);
    // The share is dragged down by burn, which is why the flag matters.
    assert.equal(unknown.axon_earning.incentive_share_to_announcers, 0.4);
  });

  test("DESCRIBES THE SUBNET, NOT THE PAGE — narrowing must not rewrite it", () => {
    // The trap: `?limit=1` on a subnet with three earners must not report one
    // earning miner. selectNeuronRows rewrites neuron_count on purpose and
    // must leave this alone.
    const data = buildSubnetMetagraph(
      [
        miner(0, 0.5, "1.2.3.4:8091"),
        miner(1, 0.3, "10.0.0.1:8091"),
        miner(2, 0.2, "8.8.8.8:8091"),
      ],
      7,
    );
    const narrowed = selectNeuronRows(data, { limit: 1 });
    assert.equal(narrowed.neuron_count, 1, "the page did narrow");
    assert.equal(narrowed.total_neuron_count, 3);
    assert.deepEqual(
      narrowed.axon_earning,
      data.axon_earning,
      "the subnet's figures are unchanged by paging",
    );
    assert.equal(narrowed.axon_earning.earning_miners, 3);
  });

  test("NO ROWS, NO CLAIM — the block is absent, not a row of zeroes", () => {
    // `buildSubnetMetagraph([], netuid)` is also graphql's fallback when the
    // cold tier DECLINES, so zeroes here would publish a measurement of a
    // subnet nothing was read for. Absent says "not answered"; zero would say
    // "answered, and the answer is none".
    const data = buildSubnetMetagraph([], 7);
    assert.equal("axon_earning" in data, false);
  });
});
