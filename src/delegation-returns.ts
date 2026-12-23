// Delegation returns side by side: every permitted validator of one subnet, or
// every subnet one hotkey holds a pool in. Each row is the same constant-share
// measurement the pool history serves (src/alpha-pool-performance.ts), so a
// deposit, a withdrawal or stake moved between two keys is never a return, and
// the figure for one pool is the same wherever it is read.
import {
  poolPerformance,
  priceChange,
  compound,
  startEarlyHours,
  type PoolSample,
} from "./alpha-pool-performance.ts";
import { selectedAlphaPoolsStore } from "./alpha-pools-store.ts";
import { isFinneySs58Address } from "./finney-ss58.ts";
import { encodeAccountId32 } from "./ss58.ts";

export const RETURN_WINDOW_DAYS = {
  "1d": 1,
  "7d": 7,
  "30d": 30,
  "90d": 90,
} as const;
export type ReturnWindow = keyof typeof RETURN_WINDOW_DAYS;
export const RETURN_WINDOWS = Object.keys(RETURN_WINDOW_DAYS) as [
  ReturnWindow,
  ...ReturnWindow[],
];
export const DEFAULT_RETURN_WINDOW: ReturnWindow = "7d";

export interface DelegationQuery {
  /** One subnet, or null for every current registration. */
  netuid: number | null;
  /** One pool's hotkey (SS58 to a store, hex to its statement), or null for each subnet's permitted keys. */
  hotkey: string | null;
  /** The days before the newest epoch to read, 0 included. */
  days: number[];
}

/** One subnet's epoch at one target day: its marks, and the pools asked for. */
export type DelegationEpoch = Omit<
  PoolSample,
  "alpha" | "shares" | "generation"
> & {
  netuid: number;
  registered_at_block: number;
  /** Keys holding a validator permit now, on the newest epoch only. */
  permits: string[] | null;
  /** [hotkey hex, alpha, shares, generation] */
  pools: [string, string, string, string | null][] | null;
};
/** Ordered by netuid, then newest first. */
export type DelegationRead = DelegationEpoch[];

/** The read's epochs by subnet, in netuid order. */
export function bySubnet(read: DelegationRead): DelegationEpoch[][] {
  const groups = new Map<number, DelegationEpoch[]>();
  for (const epoch of read) {
    const group = groups.get(epoch.netuid);
    if (group) group.push(epoch);
    else groups.set(epoch.netuid, [epoch]);
  }
  return [...groups.values()];
}

/** One epoch's block, time and prices, without its pools. */
function mark(epoch: DelegationEpoch) {
  const {
    netuid: _,
    registered_at_block: _registered,
    permits: _permits,
    pools: _pools,
    ...rest
  } = epoch;
  return rest;
}

/** One subnet's pools as samples, a day without the pool carrying nulls. */
export function poolSamples(epochs: DelegationEpoch[], keys: string[]) {
  const days = epochs.map((epoch) => ({
    mark: mark(epoch),
    pools: new Map((epoch.pools ?? []).map((pool) => [pool[0], pool])),
  }));
  return keys.map((key) =>
    days.map(({ mark, pools }): PoolSample => {
      const [, alpha, shares, generation] = pools.get(key) ?? [];
      return {
        ...mark,
        alpha: alpha ?? null,
        shares: shares ?? null,
        generation: generation ?? null,
      };
    }),
  );
}

export interface Measured {
  /** Pool alpha at the start of the window, atomic units. */
  start_alpha: string | null;
  end_alpha: string | null;
  alpha_return: number | null;
}

/**
 * A subnet's delegation return: the mean of its measured validators' alpha
 * returns, each weighted by the alpha its pool held at the start, which is the
 * return of stake spread the way delegators had spread it then. Validators
 * that could not be measured are left out and `alpha_coverage` says how much
 * of the validators' present alpha the measured ones hold. The keys are those
 * with a permit now, so one that lost its permit in the window is not in it.
 */
export function aggregateReturns(
  rows: readonly Measured[],
  spot: number | null,
  usd: number | null,
) {
  let weight = 0;
  let sum = 0;
  let held = 0;
  let covered = 0;
  const returns: number[] = [];
  for (const row of rows) {
    const end = Number(row.end_alpha);
    held += end;
    if (row.alpha_return === null) continue;
    const start = Number(row.start_alpha);
    weight += start;
    sum += start * row.alpha_return;
    covered += end;
    returns.push(row.alpha_return);
  }
  returns.sort((a, b) => a - b);
  const middle = returns.length / 2;
  const alpha = returns.length ? sum / weight : null;
  const tao = compound(alpha, spot);
  return {
    validators: rows.length,
    validators_measured: returns.length,
    alpha_coverage: held > 0 ? covered / held : null,
    alpha_return: alpha,
    median_alpha_return: returns.length
      ? (returns[Math.ceil(middle) - 1]! + returns[Math.floor(middle)]!) / 2
      : null,
    tao_return: tao,
    usd_return: compound(tao, usd),
  };
}

const ss58 = (hex: string) =>
  encodeAccountId32(Uint8Array.from(Buffer.from(hex, "hex"))) as string;

/** The epoch a window starts at, or null when none was recorded near its
 * target or it belongs to the netuid's earlier registration. */
export function windowStart(epochs: DelegationEpoch[], days: number) {
  const start = epochs.find((epoch) => epoch.days_ago === days);
  return start && start.epoch_block >= start.registered_at_block ? start : null;
}

function subnetReturns(
  epochs: DelegationEpoch[],
  days: number,
  hotkey: string | null,
  daily: boolean,
) {
  const end = epochs[0]!;
  const start = windowStart(epochs, days);
  const permits = new Set(end.permits);
  const keys = hotkey === null ? [...permits] : [hotkey];
  const spot = start && priceChange(start.rao_per_alpha, end.rao_per_alpha);
  const usd = start && priceChange(start.usd_per_tao, end.usd_per_tao);
  const rows = poolSamples(epochs, keys).map((samples, i) => {
    const [period] = poolPerformance(
      { registered_at_block: end.registered_at_block, samples },
      [days],
    ).windows;
    const first = start && samples.find((sample) => sample.days_ago === days)!;
    return {
      netuid: end.netuid,
      hotkey: ss58(keys[i]!),
      validator_permit: end.permits === null ? null : permits.has(keys[i]!),
      start_alpha: first?.alpha ?? null,
      start_shares: first?.shares ?? null,
      end_alpha: samples[0]!.alpha,
      end_shares: samples[0]!.shares,
      alpha_return: period!.alpha_return,
      tao_return: period!.tao_return,
      usd_return: period!.usd_return,
      excess_usd_return: period!.excess_usd_return,
      daily_tao_risk: period!.daily_tao_risk,
      samples_observed: samples.filter(
        (sample) =>
          sample.alpha !== null &&
          sample.block_number >= end.registered_at_block,
      ).length,
      reasons: period!.reasons.map((reason) =>
        reason === "insufficient_daily_marks" && !daily && days > 1
          ? "daily_marks_not_read"
          : reason,
      ),
    };
  });
  return {
    rows,
    subnet: {
      netuid: end.netuid,
      registered_at_block: end.registered_at_block,
      start: start && mark(start),
      start_early_hours: start && startEarlyHours(start, end, days),
      end: mark(end),
      samples_observed: epochs.filter(
        (epoch) => epoch.block_number >= end.registered_at_block,
      ).length,
      alpha_price_return: spot,
      tao_usd_return: usd,
      validators: hotkey === null ? aggregateReturns(rows, spot, usd) : null,
    },
  };
}

type Returned = ReturnType<typeof subnetReturns>["rows"][number];

/** Best TAO return first, the unmeasured last, then the larger pool. */
function byReturn(a: Returned, b: Returned) {
  if (a.tao_return !== b.tao_return) {
    if (a.tao_return === null) return 1;
    if (b.tao_return === null) return -1;
    return b.tao_return - a.tao_return;
  }
  return (
    Number(b.end_alpha) - Number(a.end_alpha) ||
    a.netuid - b.netuid ||
    (a.hotkey < b.hotkey ? -1 : 1)
  );
}

interface Input {
  netuid?: number | null;
  hotkey?: string | null;
  window?: string | null;
}

/** The one read REST, GraphQL and MCP share. */
export async function delegationReturns(env: unknown, input: Input) {
  const netuid = input.netuid ?? null;
  const hotkey = input.hotkey ?? null;
  const window = (input.window ?? DEFAULT_RETURN_WINDOW) as ReturnWindow;
  const days = RETURN_WINDOW_DAYS[window];
  const refuse = (parameter: string, message: string) => ({
    error: { parameter, message },
    data: undefined,
    available: false,
  });
  if (netuid === 0)
    return refuse("netuid", "Root has no alpha pool. Pass a subnet above 0.");
  if (hotkey !== null && !isFinneySs58Address(hotkey))
    return refuse("hotkey", "hotkey must be a valid Finney SS58 address.");
  // Daily marks for one subnet. A read across subnets takes only the window's
  // two ends of each, which keeps the request bounded; its rows say so.
  const daily = netuid !== null;
  const store = selectedAlphaPoolsStore(env);
  const read =
    (await store
      ?.returns?.({
        netuid,
        hotkey,
        days: daily ? Array.from({ length: days + 1 }, (_, i) => i) : [0, days],
      })
      .catch((error: unknown) => {
        console.error("Delegation returns read failed", error);
        return null;
      })) ?? null;
  const measured = bySubnet(read?.epochs ?? []).map((epochs) =>
    subnetReturns(epochs, days, read!.hotkey, daily),
  );
  // With no subject the subnets' aggregates are the comparison.
  const returns =
    netuid === null && hotkey === null
      ? []
      : measured.flatMap(({ rows }) => rows).sort(byReturn);
  const newest = measured
    .map(({ subnet }) => subnet.end)
    .reduce<(typeof measured)[number]["subnet"]["end"] | null>(
      (a, b) => (a && a.block_number >= b.block_number ? a : b),
      null,
    );
  return {
    error: undefined,
    data: {
      schema_version: 1,
      window,
      window_days: days,
      netuid,
      hotkey,
      observed_block: newest?.block_number ?? null,
      captured_at: newest?.captured_at ?? null,
      sampling: daily ? "daily" : "window_ends",
      count: read === null ? null : returns.length,
      subnets: measured.map(({ subnet }) => subnet),
      returns,
    },
    available: read !== null,
  };
}
