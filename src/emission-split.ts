// #10928: who actually receives a subnet's emission -- owner, validators,
// miners -- per day.
//
// The emission pipeline stops at WHICH SUBNET receives what. `miner_burned` is
// a stage-2 down-weight on the whole subnet and `tao_in_emission` vs
// `excess_tao` is a channel split; neither is a recipient split. Nothing in the
// tree bridged "subnet X received Y" to "and here is who got it", which is the
// denominator every fairness, capture and cost question needs.
//
// ## THE OWNER LEG IS NOT IN THE ROWS, AND THAT IS THE WHOLE SUBTLETY
//
// `neuron_daily` carries per-UID emission for the UID set. The subnet owner's
// cut is paid OUTSIDE that set, so summing the rows yields the validator and
// miner legs only. Measured 2026-08-12 across 128 subnets: the per-UID sum is
// exactly `alpha_out_per_block x tempo x (1 - OWNER_CUT)` -- for a subnet with
// `alpha_out_emission: 1` and `tempo: 360` the sum is 295.2016 alpha and the
// implied per-tempo total is 360.0000. The missing 18% IS the owner cut.
//
// A split that summed only the rows would therefore publish shares of 82% of
// the emission while calling them shares of the emission -- losing the owner
// leg silently, which is the one leg the epic exists to expose.
//
// ## WHY THE ABSOLUTE LEG DOES NOT COME FROM TEMPO
//
// The obvious reconstruction -- per-tempo rate x tempos-per-day -- is wrong on
// any subnet whose tempo is not the default. SN1 runs `tempo: 99` against the
// usual 360, so that arithmetic would be off by 3.6x there while looking
// entirely plausible everywhere else. The daily total instead comes from
// `subnet_snapshots.alpha_out_emission x BLOCKS_PER_DAY`, which is the same
// basis `/owner-cut` already uses -- so the two surfaces cannot disagree about
// what a day of emission is.
//
// ## WHAT IS MEASURED AND WHAT IS RECONSTRUCTED
//
// The SHARES between validator and miner are exact and parameter-free: they are
// ratios of observed per-UID sums. The owner share, and every absolute
// alpha/TAO figure, are RECONSTRUCTED -- they apply the effective owner cut and
// the day's `alpha_out_emission`. `field_sources` says so per field rather than
// leaving a reader to assume the whole card is a reading.
//
// Pure shaping only. The rows arrive from workers/data-api.ts (the DATA_API
// tier owns the SQL for every neuron_daily-derived series); this module never
// touches a store, so the same rows always produce the same payload.

import { type BurnOwner, isBurnSink } from "./burn-uids.ts";
import {
  nonNegativeCellOrNull,
  raoBigToTao,
  round9,
  toRaoBig,
} from "./lib/rao.ts";
import { dailyHistoryWindowCoverage } from "./neuron-history.ts";
import { BLOCKS_PER_DAY, OWNER_CUT } from "./revenue-coverage.ts";
import type { SubnetEmissionHistory } from "./subnet-emission-store.ts";
import {
  DEFAULT_SUBNET_EMISSION_SPLIT_HISTORY_WINDOW,
  SUBNET_EMISSION_SPLIT_HISTORY_WINDOW_DAYS,
} from "./route-limits.ts";

type Row = Record<string, unknown>;

// BLOCKS_PER_DAY and OWNER_CUT are IMPORTED, not restated. They are chain
// constants that happen to live in revenue-coverage.ts, and `/owner-cut`,
// `/revenue` and this route must agree on both or their figures silently stop
// reconciling -- OWNER_CUT in particular is 11796/65535 (18%), NOT 1/6, a
// distinction worth ~6 TAO/day on SN64 that a second copy is free to get wrong.
//
// OWNER_CUT is the runtime default the days before v497 were paid under; from
// v497 on each day takes its subnet's own split (below), and every field
// derived from either is published as `reconstructed`.

/** Safety valve on the raw per-UID read. ~256 UIDs x 90d ~= 23k, so this leaves
 * head room, and the builder drops a truncated oldest day so every published
 * point covers a whole day. Mirrors YIELD_HISTORY_ROW_CAP, whose read is the
 * same shape over the same table. */
export const EMISSION_SPLIT_HISTORY_ROW_CAP = 50_000;

// A finite, non-negative numeric cell, or null when absent/blank/non-numeric.
// Blank cells coerce via Number("") -> 0, and a fabricated zero is a
// measurement this module must never invent.

/**
 * Postgres and the SQLite double answer booleans differently (`true` vs `1`),
 * and a `validator_permit` misread flips a UID between the two legs it is the
 * whole point of this module to separate. Mirrors the `Number(...) === 1`
 * coercion src/subnet-yield.ts uses on the same column, widened to accept the
 * boolean Postgres actually returns.
 */
function isValidator(value: unknown): boolean {
  return value === true || Number(value) === 1;
}

// ## THE SPLIT IS PER SUBNET SINCE v497 (MET-7385)
//
// Runtime 497 (block 9,587,045, about 2026-11-25 23:20Z) replaced the global
// SubnetOwnerCut with each subnet's own SubnetEmissionWeights `[burn, recycle,
// owner, validator, miner]` and SubnetGammaEmission shares, all parts of
// u64::MAX. The UID set is paid the validator and miner slots, not the total
// less the owner's cut: measured 2026-11-28, SN64 (the default split) sums
// 295.2016 per 360 of emission (82%) and SN3 (owner 18%, validators 36%,
// miners 36%, 10% to SN51's gamma) exactly 259.2 (72%). Burn and recycle
// leave circulation and the gamma shares convert into other subnets' gamma,
// so neither reaches a UID either.
//
// So each day is reconstructed over the split in force at its end, from the
// state store's validity ranges (src/subnet-emission-store.ts): a day before
// v497 over the runtime default; a day the store observed over the declared
// split; and a day between the upgrade and the store's first observation
// over the first observed split only where it cannot have differed -- it is
// the default, or the day's measured UID emission per unit of alpha out is
// the first observed day's -- and otherwise not at all.

/** The first UTC day paid under per-subnet splits. */
export const PER_SUBNET_SPLIT_FIRST_DAY = "2026-11-26";
const MS_PER_BLOCK = 12_000;
const DAY_MS = 86_400_000;
/** u64::MAX as a double: shares are read to nine places, far inside the
 * rounding a double makes of it. */
const PARTS_ONE = Number(2n ** 64n - 1n);

/** Where a day's split comes from. */
export type SplitSource =
  "runtime_default" | "declared" | "first_observed" | "unobserved";

/** One day's split as fractions of the subnet's emission, summing to one. */
export interface DaySplit {
  owner: number;
  /** Burn plus recycle: alpha that leaves circulation. */
  removed: number;
  /** Converted into other subnets' gamma. */
  gamma: number;
  /** Validators plus miners: what the UID set is paid. */
  uid: number;
  source: Exclude<SplitSource, "unobserved">;
}

const partsShare = (value: unknown): number | null =>
  typeof value === "string" && /^(0|[1-9][0-9]{0,19})$/.test(value)
    ? Number(value) / PARTS_ONE
    : null;

/** A stored split row as fractions, or null when it does not read whole. */
export function splitOfRow(row: Row): Omit<DaySplit, "source"> | null {
  const [burn, recycle, owner, validator, miner] = [
    "burn_parts",
    "recycle_parts",
    "owner_parts",
    "validator_parts",
    "miner_parts",
  ].map((key) => partsShare(row[key]));
  if (
    burn === null ||
    recycle === null ||
    owner === null ||
    validator === null ||
    miner === null ||
    !Array.isArray(row.gamma_shares)
  )
    return null;
  let gamma = 0;
  for (const entry of row.gamma_shares) {
    const share = partsShare((entry as Row | null)?.parts);
    if (share === null) return null;
    gamma += share;
  }
  return { owner, removed: burn + recycle, gamma, uid: validator + miner };
}

/** The runtime's default split: the owner's cut, the rest to the UID set. */
const defaultSplit = (
  ownerCut: number,
  source: DaySplit["source"],
): DaySplit => ({
  owner: ownerCut,
  removed: 0,
  gamma: 0,
  uid: 1 - ownerCut,
  source,
});

const isDefaultSplit = (split: Omit<DaySplit, "source">) =>
  split.removed === 0 &&
  split.gamma === 0 &&
  Math.abs(split.owner - OWNER_CUT) < 1e-9;

/** Which split a day was paid under, as splitForDay finds it. */
export type DaySplitResolution =
  | { kind: "split"; split: DaySplit; first: boolean }
  | { kind: "gap"; candidate: Omit<DaySplit, "source"> }
  | { kind: "none" };

/**
 * The split in force at the end of `date` (YYYY-MM-DD) -- `first` when it is
 * the store's first observed range -- or the gap with that first observed
 * split when the day falls between v497 and the store's first observation,
 * or none. A block's time is reckoned back from the newest observation at 12
 * s a block, which over the store's ranges (all since 2026-11-28) is minutes,
 * against a day.
 */
export function splitForDay(
  date: string,
  history: SubnetEmissionHistory | null | undefined,
  ownerCut: number,
): DaySplitResolution {
  if (date < PER_SUBNET_SPLIT_FIRST_DAY)
    return {
      kind: "split",
      split: defaultSplit(ownerCut, "runtime_default"),
      first: false,
    };
  const observation = history?.observation;
  if (!history || !observation) return { kind: "none" };
  const observedBlock = Number(observation.block_number);
  const observedAt = Number(observation.observed_at_ms);
  if (!Number.isSafeInteger(observedBlock) || !Number.isFinite(observedAt))
    return { kind: "none" };
  const timeOf = (block: unknown) =>
    observedAt - (observedBlock - Number(block)) * MS_PER_BLOCK;
  // The day's end, or the observation for the day still running.
  const end = Math.min(
    Date.parse(`${date}T00:00:00Z`) + DAY_MS - 1,
    observedAt,
  );
  const ranges: {
    from: number;
    to: number;
    split: Omit<DaySplit, "source">;
  }[] = [];
  for (const row of history.splits) {
    const split = splitOfRow(row as Row);
    if (split === null) continue;
    ranges.push({
      from: timeOf(row.valid_from),
      to: row.valid_to === null ? Infinity : timeOf(row.valid_to),
      split,
    });
  }
  // Newest first, so the last is the first observed.
  const first = ranges[ranges.length - 1];
  for (const range of ranges) {
    if (range.from <= end && end < range.to)
      return {
        kind: "split",
        split: { ...range.split, source: "declared" },
        first: range === first,
      };
  }
  if (first && end < first.from) return { kind: "gap", candidate: first.split };
  return { kind: "none" };
}

/** A day's UID emission per unit of alpha out: the UID set's share of the
 * split times the subnet's tempo, so two days of one split and one tempo
 * agree on it and a moved split does not. Null without both. */
function uidPerAlphaOut(dayRows: readonly Row[]): number | null {
  let alphaOut: number | null = null;
  let uid = 0;
  // The rows are a day's group, every one carrying its date: none is null.
  for (const row of dayRows) {
    alphaOut ??= nonNegativeCellOrNull(row.alpha_out_emission);
    uid += nonNegativeCellOrNull(row.emission_tao) ?? 0;
  }
  return alphaOut === null || alphaOut <= 0 || uid <= 0 ? null : uid / alphaOut;
}

/**
 * Each day's split, newest first like `days`, or null where none is known.
 * A day between v497 and the store's first observation takes the first
 * observed split only where it cannot have differed: the default, or a day
 * whose UID emission per unit of alpha out is the first observed range's own
 * (measured on its earliest day in `days`), within rounding. Shared by every
 * per-day surface over neuron_daily, so they cannot disagree about a day.
 */
export function resolveDaySplits(
  days: readonly (readonly [string, readonly Row[]])[],
  splits: SubnetEmissionHistory | null | undefined,
  ownerCut: number,
): (DaySplit | null)[] {
  const resolved = days.map(([date, dayRows]) => ({
    dayRows,
    resolution: splitForDay(date, splits, ownerCut),
  }));
  const reference = resolved
    .filter((day) => day.resolution.kind === "split" && day.resolution.first)
    .map((day) => uidPerAlphaOut(day.dayRows))
    .filter((ratio): ratio is number => ratio !== null)
    .pop();
  return resolved.map(({ dayRows, resolution }) => {
    if (resolution.kind === "split") return resolution.split;
    if (resolution.kind === "none") return null;
    const ratio = uidPerAlphaOut(dayRows);
    return isDefaultSplit(resolution.candidate) ||
      (reference !== undefined &&
        ratio !== null &&
        Math.abs(ratio / reference - 1) < 1e-4)
      ? { ...resolution.candidate, source: "first_observed" }
      : null;
  });
}

/** Parse `?window` for the history route. Returns `{label, days}` or the
 * `analyticsQueryError` shape, matching parseSubnetYieldHistoryWindow so the
 * MCP and GraphQL surfaces validate identically to REST. */
export function parseEmissionSplitHistoryWindow(
  value: unknown,
):
  | { label: string; days: number; error?: undefined }
  | { error: { parameter: string; message: string } } {
  const v =
    typeof value === "string" && value
      ? value
      : DEFAULT_SUBNET_EMISSION_SPLIT_HISTORY_WINDOW;
  if (
    !Object.prototype.hasOwnProperty.call(
      SUBNET_EMISSION_SPLIT_HISTORY_WINDOW_DAYS,
      v,
    )
  ) {
    return {
      error: {
        parameter: "window",
        message: `window must be one of: ${Object.keys(
          SUBNET_EMISSION_SPLIT_HISTORY_WINDOW_DAYS,
        ).join(", ")}`,
      },
    };
  }
  return { label: v, days: SUBNET_EMISSION_SPLIT_HISTORY_WINDOW_DAYS[v] };
}

/**
 * The window label a caller asked for, defaulted.
 *
 * Exported and unit-tested rather than inlined at the call site. The GraphQL
 * resolver's `window` argument is resolved by `parseArgumentsAtDispatch`
 * against the route's published query schema, so in production the fallback
 * arm is unreachable -- measured: never taken across the whole suite. An
 * unreachable branch inside a resolver cannot be proven either way, and
 * a v8-ignore hint does not exempt it from codecov/patch, so the guard lives
 * here where a test can drive both arms directly.
 */
export function emissionSplitWindowLabel(
  window: string | null | undefined,
): string {
  return window ?? DEFAULT_SUBNET_EMISSION_SPLIT_HISTORY_WINDOW;
}

/** Per-field provenance. The shares between validator and miner are ratios of
 * observed sums; everything carrying a day's split or its
 * `alpha_out_emission` is a reconstruction over the split `split_source`
 * names for that day (MET-7385). */
export const SUBNET_EMISSION_SPLIT_FIELD_SOURCES = {
  "points.validator_alpha": {
    kind: "measured",
    storage: "neuron_daily.emission_tao",
  },
  "points.burned_alpha": {
    kind: "measured",
    storage: "SubtensorModule.SubnetOwnerHotkey",
  },
  "points.burned_share_of_uid": { kind: "reconstructed", storage: null },
  "points.tao_usd": { kind: "measured", storage: "tao_usd_index" },
  "points.total_usd_day": { kind: "reconstructed", storage: null },
  "points.owner_usd_day": { kind: "reconstructed", storage: null },
  "points.validator_usd_day": { kind: "reconstructed", storage: null },
  "points.miner_usd_day": { kind: "reconstructed", storage: null },
  "points.burned_usd_day": { kind: "reconstructed", storage: null },
  "miner_earnings.earning_miner_count": {
    kind: "measured",
    storage: "neuron_daily",
  },
  "miner_earnings.p50_usd_day": { kind: "reconstructed", storage: null },
  "miner_earnings.top_usd_day": { kind: "reconstructed", storage: null },
  "points.miner_alpha": {
    kind: "measured",
    storage: "neuron_daily.emission_tao",
  },
  "points.uid_alpha": {
    kind: "measured",
    storage: "neuron_daily.emission_tao",
  },
  "points.validator_share_of_uid": { kind: "measured", storage: null },
  "points.miner_share_of_uid": { kind: "measured", storage: null },
  "points.owner_alpha": { kind: "reconstructed", storage: null },
  "points.removed_alpha": { kind: "reconstructed", storage: null },
  "points.gamma_alpha": { kind: "reconstructed", storage: null },
  "points.removed_share": { kind: "reconstructed", storage: null },
  "points.gamma_share": { kind: "reconstructed", storage: null },
  "points.removed_usd_day": { kind: "reconstructed", storage: null },
  "points.gamma_usd_day": { kind: "reconstructed", storage: null },
  "points.total_alpha": { kind: "reconstructed", storage: null },
  "points.owner_share": { kind: "reconstructed", storage: null },
  "points.validator_share": { kind: "reconstructed", storage: null },
  "points.miner_share": { kind: "reconstructed", storage: null },
  "points.total_tao": { kind: "reconstructed", storage: null },
} as const;

/**
 * One day's rows projected to a flat, chartable point.
 *
 * Flat rather than nested, because the CSV column list and a chart both consume
 * it flat -- the same reason yieldHistoryPoint is flat.
 *
 * A day whose `alpha_out_emission` is unknown still publishes the MEASURED
 * legs and their exact ratio, with every reconstructed field null. A subnet's
 * validator/miner split is a real answer even when the day's total is not
 * known, and nulling the measured half to match would discard a reading we
 * have.
 */
function emissionSplitPoint(
  date: string,
  dayRows: Row[],
  split: DaySplit | null,
  burnOwner?: BurnOwner | null,
  usdPerTao?: number | null,
): Row {
  let validatorRao = 0n;
  let minerRao = 0n;
  let burnedRao = 0n;
  let validatorCount = 0;
  let minerCount = 0;
  let earningValidatorCount = 0;
  let earningMinerCount = 0;
  let alphaOutPerBlock: number | null = null;
  let alphaPriceTao: number | null = null;

  for (const row of dayRows) {
    // Carried on every row of the day by the join; take the first non-null
    // rather than assuming row order.
    alphaOutPerBlock ??= nonNegativeCellOrNull(row?.alpha_out_emission);
    alphaPriceTao ??= nonNegativeCellOrNull(row?.alpha_price_tao);

    const emission = nonNegativeCellOrNull(row?.emission_tao);
    // A row with no emission cell is still a registered UID -- it counts toward
    // the population, and toward "earning zero", which is the fact #10931
    // reads off this. Skipping it would shrink the denominator and overstate
    // how many UIDs earn.
    const rao = emission === null ? 0n : toRaoBig(emission);
    // #11094, #13609: the burn sink is not a miner. The runtime withholds the
    // incentive of every UID the owner's keys hold, so folding them into the
    // miner leg overstated what miners receive. Their own leg, beside the two
    // real ones -- and they count toward neither population. An owner
    // validator's dividends are paid, so it stays a validator (isBurnSink).
    if (isBurnSink(row, burnOwner)) {
      burnedRao += rao;
      continue;
    }
    if (isValidator(row?.validator_permit)) {
      validatorCount += 1;
      validatorRao += rao;
      if (rao > 0n) earningValidatorCount += 1;
    } else {
      minerCount += 1;
      minerRao += rao;
      if (rao > 0n) earningMinerCount += 1;
    }
  }

  const validatorAlpha = raoBigToTao(validatorRao);
  const minerAlpha = raoBigToTao(minerRao);
  const burnedAlpha = raoBigToTao(burnedRao);
  const uidAlpha = raoBigToTao(validatorRao + minerRao + burnedRao);

  // Exact and parameter-free: the split of what was observed. Null rather than
  // 0/0 when the day emitted nothing -- a subnet the gate is emitting nothing
  // to has no split, and 0 would read as "validators got none of it".
  const validatorShareOfUid =
    uidAlpha > 0 ? round9(validatorAlpha / uidAlpha) : null;
  const minerShareOfUid = uidAlpha > 0 ? round9(minerAlpha / uidAlpha) : null;
  const burnedShareOfUid = uidAlpha > 0 ? round9(burnedAlpha / uidAlpha) : null;

  // The reconstructed half. `alpha_out_emission` is alpha per block and a day
  // is BLOCKS_PER_DAY of them; the day's split then says what of it the owner
  // took, what left circulation, what became other subnets' gamma and what
  // the UID set was paid. One guarded object, so a day with no known split
  // keeps its total and states every leg unknown in one place.
  const total =
    alphaOutPerBlock === null ? null : alphaOutPerBlock * BLOCKS_PER_DAY;
  const legs =
    total === null || split === null
      ? null
      : {
          split,
          owner: total * split.owner,
          removed: total * split.removed,
          gamma: total * split.gamma,
          distributable: total * split.uid,
        };

  // #11095: the per-day USD legs. Every input already rides the point -- the
  // reconstructed day totals, the measured shares, the day's alpha price, and
  // the day's last PRICED tao-usd observation supplied by the handler. Null
  // whenever any leg of the chain is (a day before the tao-usd series began
  // 2026-08-02, an unknown alpha price, an unpriceable day) -- a stated gap,
  // never a zero. The single largest error a real research session made was
  // assuming a split constant to hand-roll exactly this figure.
  const usdDay = (alphaDay: number | null | undefined): number | null =>
    total === null ||
    alphaDay == null ||
    alphaPriceTao === null ||
    usdPerTao == null ||
    !Number.isFinite(usdPerTao)
      ? null
      : round9(alphaDay * alphaPriceTao * usdPerTao);
  const shareAlphaDay = (share: number | null): number | null =>
    legs === null || share === null ? null : legs.distributable * share;

  return {
    snapshot_date: date,
    neuron_count: validatorCount + minerCount,
    validator_count: validatorCount,
    miner_count: minerCount,
    earning_validator_count: earningValidatorCount,
    earning_miner_count: earningMinerCount,
    validator_alpha: round9(validatorAlpha),
    miner_alpha: round9(minerAlpha),
    burned_alpha: round9(burnedAlpha),
    uid_alpha: round9(uidAlpha),
    validator_share_of_uid: validatorShareOfUid,
    miner_share_of_uid: minerShareOfUid,
    burned_share_of_uid: burnedShareOfUid,
    owner_cut: split === null ? null : round9(split.owner),
    split_source: split?.source ?? "unobserved",
    total_alpha: total === null ? null : round9(total),
    owner_alpha: legs === null ? null : round9(legs.owner),
    removed_alpha: legs === null ? null : round9(legs.removed),
    gamma_alpha: legs === null ? null : round9(legs.gamma),
    // Shares OF THE WHOLE DAY: owner, removed, gamma, validator and miner
    // sum to 1.
    owner_share: legs === null ? null : round9(legs.split.owner),
    removed_share: legs === null ? null : round9(legs.split.removed),
    gamma_share: legs === null ? null : round9(legs.split.gamma),
    validator_share:
      legs === null || validatorShareOfUid === null
        ? null
        : round9(legs.split.uid * validatorShareOfUid),
    miner_share:
      legs === null || minerShareOfUid === null
        ? null
        : round9(legs.split.uid * minerShareOfUid),
    tao_usd: usdPerTao == null ? null : round9(usdPerTao),
    total_usd_day: usdDay(total),
    owner_usd_day: usdDay(legs?.owner),
    removed_usd_day: usdDay(legs?.removed),
    gamma_usd_day: usdDay(legs?.gamma),
    validator_usd_day: usdDay(shareAlphaDay(validatorShareOfUid)),
    miner_usd_day: usdDay(shareAlphaDay(minerShareOfUid)),
    burned_usd_day: usdDay(shareAlphaDay(burnedShareOfUid)),
    alpha_price_tao: alphaPriceTao,
    total_tao:
      total === null || alphaPriceTao === null
        ? null
        : round9(total * alphaPriceTao),
  };
}

/**
 * Build the per-day recipient split (newest first) from `neuron_daily` rows
 * already ordered `snapshot_date DESC`.
 *
 * `capped` (the read hit the row cap) drops the oldest day, which the cap
 * truncated mid-population -- publishing it would understate that day's neuron
 * count and every share derived from it.
 *
 * Null-safe: a cold or absent store yields `point_count: 0`, never a throw and
 * never a 404. A subnet with no daily rollup is a real state.
 */
/** A sorted array's p-quantile by nearest-rank, or null on empty. */
function quantile(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const index = Math.min(
    sorted.length - 1,
    Math.max(0, Math.ceil(p * sorted.length) - 1),
  );
  return sorted[index];
}

export function buildSubnetEmissionSplitHistory(
  rows: Row[] | null | undefined,
  netuid: unknown,
  {
    window,
    capped,
    ownerCut = OWNER_CUT,
    splits,
    burnOwner,
    usdPerTaoByDay,
  }: {
    window?: string;
    capped?: boolean;
    /** The runtime's owner cut for the days before v497 (MET-7385). */
    ownerCut?: number;
    /** The subnet's split validity ranges and their observation, from the
     * state store; absent, every day since v497 is unobserved. */
    splits?: SubnetEmissionHistory | null;
    burnOwner?: BurnOwner | null;
    /** Day (YYYY-MM-DD) -> that day's last PRICED usd_per_tao observation. */
    usdPerTaoByDay?: ReadonlyMap<string, number>;
  } = {},
): Row {
  const list = Array.isArray(rows) ? rows : [];
  // Rows arrive newest-first with same-date rows contiguous, so Map insertion
  // order is already the newest-first date order.
  const byDate = new Map<string, Row[]>();
  for (const row of list) {
    const date = row?.snapshot_date;
    if (typeof date !== "string" || !date) continue;
    if (!byDate.has(date)) byDate.set(date, []);
    byDate.get(date)?.push(row);
  }
  // Iterate the ENTRIES, not the keys: `byDate.get(date) ?? []` would leave a
  // `??` arm nothing can reach, and an unreachable branch reads as a tested one.
  let days = [...byDate.entries()];
  if (capped) days = days.slice(0, -1);
  const effectiveCut =
    Number.isFinite(ownerCut) && ownerCut >= 0 && ownerCut <= 1
      ? ownerCut
      : OWNER_CUT;
  const daySplits = resolveDaySplits(days, splits, effectiveCut);
  const points = days.map(([date, dayRows], index) =>
    emissionSplitPoint(
      date,
      dayRows,
      daySplits[index],
      burnOwner,
      usdPerTaoByDay?.get(date) ?? null,
    ),
  );
  // ── Per-UID miner earnings distribution (#11096) ─────────────────────────
  // "What does a miner here make" -- the most common revenue question, derived
  // wrong twice in a real research session before validation. Shares come from
  // each MINER UID's window-summed emission samples (validators and the burn
  // sink excluded); the money comes from the NEWEST point's own per-day legs,
  // so the distribution and its pricing basis are one object.
  const uidRao = new Map<number, bigint>();
  const seenUids = new Set<number>();
  // An uncapped read still describes undated UID shares without a monetary
  // basis. A capped read can use only the retained, complete days.
  const earningsGroups = capped ? days.map(([, dayRows]) => dayRows) : [list];
  for (const dayRows of earningsGroups) {
    for (const row of dayRows) {
      if (isValidator(row?.validator_permit)) continue;
      if (isBurnSink(row, burnOwner)) continue;
      const uid = nonNegativeCellOrNull(row?.uid);
      if (uid === null) continue;
      seenUids.add(uid);
      const emission = nonNegativeCellOrNull(row?.emission_tao);
      if (emission !== null && emission > 0) {
        uidRao.set(uid, (uidRao.get(uid) ?? 0n) + toRaoBig(emission));
      }
    }
  }
  const masses = [...uidRao.values()].map(raoBigToTao).sort((a, b) => a - b);
  const massTotal = masses.reduce((sum, v) => sum + v, 0);
  const newest = points[0] as Row | undefined;
  // miner_share is only ever a number when the point's `totals` object was
  // built, and that object always writes total_alpha -- so one check suffices
  // and a second would be an arm nothing can reach.
  const minerAlphaDay =
    newest && typeof newest.miner_share === "number"
      ? (newest.total_alpha as number) * (newest.miner_share as number)
      : null;
  const minerUsdDay =
    newest && typeof newest.miner_usd_day === "number"
      ? (newest.miner_usd_day as number)
      : null;
  const legFor = (
    share: number | null,
    dayTotal: number | null,
  ): number | null =>
    share === null || dayTotal === null ? null : round9(share * dayTotal);
  const shareAt = (p: number): number | null => {
    const value = quantile(masses, p);
    return value === null || massTotal <= 0 ? null : value / massTotal;
  };
  const minerEarnings =
    seenUids.size === 0
      ? null
      : {
          earning_miner_count: masses.length,
          zero_miner_count: seenUids.size - masses.length,
          p50_alpha_day: legFor(shareAt(0.5), minerAlphaDay),
          p75_alpha_day: legFor(shareAt(0.75), minerAlphaDay),
          p90_alpha_day: legFor(shareAt(0.9), minerAlphaDay),
          top_alpha_day: legFor(shareAt(1), minerAlphaDay),
          p50_usd_day: legFor(shareAt(0.5), minerUsdDay),
          p75_usd_day: legFor(shareAt(0.75), minerUsdDay),
          p90_usd_day: legFor(shareAt(0.9), minerUsdDay),
          top_usd_day: legFor(shareAt(1), minerUsdDay),
          basis_date: newest?.snapshot_date ?? null,
        };

  return {
    schema_version: 1,
    netuid,
    window: window ?? null,
    point_count: points.length,
    ...dailyHistoryWindowCoverage(points, window, { capped }),
    points,
    miner_earnings: minerEarnings,
    // Emitted by the BUILDER, not by each handler, so REST, MCP and GraphQL
    // publish byte-identical provenance. A per-surface copy is how one of them
    // ends up quietly claiming a reconstruction is a reading.
    field_sources: SUBNET_EMISSION_SPLIT_FIELD_SOURCES,
  };
}
