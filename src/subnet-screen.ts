// Every active non-root Finney subnet as one row of measured market, flow,
// delegation, supply, concentration and exposure figures, with the filters,
// order and pages REST, GraphQL and MCP share (#14423).
//
// A METRIC IS A NUMBER OR THE REASON IT IS NOT ONE. `value` returns either, so
// no figure can be missing without saying why, and none is ever a made-up 0.
// A null matches no filter and sorts last in both directions.
//
// Windowed figures compare the newest sample with the one `days` x 7,200
// blocks before it. A netuid registered inside the window has no start: its
// earlier tenant's samples are never read as its own.
import {
  compound,
  dailyRisk,
  poolPerformance,
  priceChange,
  startEarlyHours,
} from "./alpha-pool-performance.ts";
import {
  aggregateReturns,
  bySubnet,
  poolSamples,
  RETURN_WINDOW_DAYS,
  RETURN_WINDOWS,
  windowStart,
  type DelegationEpoch,
  type DelegationRead,
  type ReturnWindow,
} from "./delegation-returns.ts";
import {
  DEFAULT_SCREEN_SORT,
  DEFAULT_SCREEN_WINDOW,
  SCREEN_EXIT_TAO,
  SCREEN_LIMIT,
  SCREEN_MAX,
  SCREEN_METRIC_KEYS,
  type ScreenMetricKey,
} from "./subnet-screen-limits.ts";
import {
  projectDeregistrationRanking,
  type DeregistrationRankEntry,
} from "./subnet-deregistration-ranking.ts";

type Row = Record<string, unknown>;

const BLOCKS_PER_DAY = 7200;
const RAO = 1e9;

/** One subnet's current registration, from the state schema. */
export interface ScreenSubnet {
  netuid: number;
  registered_at_block: number;
  owner_coldkey: string;
  symbol: string | null;
  /** The first block its record is held from. */
  recorded_from: number;
  /** Blocks at which this registration's owner account changed. */
  owner_changes: number[] | null;
  /** The newest metagraph's block, its UIDs' emission and the owner's part. */
  metagraph_block: number | null;
  uid_emission: string | null;
  owner_emission: string | null;
}

/** Validators' voting weight at one day of the window. */
export interface ScreenConcentration {
  netuid: number;
  days_ago: number;
  validators: number;
  hhi: number | null;
  top_share: number | null;
}

/** One pool sample at one end of the window, amounts as decimal text. */
export interface ScreenSample {
  netuid: number;
  days_ago: number;
  block_number: number;
  observed_at: string;
  price: string | null;
  tao_in: string | null;
  alpha_in: string | null;
  alpha_out: string | null;
  volume: string | null;
  alpha_burned: string | null;
  alpha_recycled: string | null;
  owner_cut_accrued: string | null;
  tao_in_emission: string | null;
  excess_tao: string | null;
  alpha_out_emission: string | null;
  miner_burned: string | null;
  balancer_quote: string | null;
  fee_rate: number | null;
}

export interface ScreenRead {
  observed_block: number;
  observed_at: string;
  subnets: ScreenSubnet[];
  concentration: ScreenConcentration[];
  samples: ScreenSample[];
  /** [days ago, rao per alpha], for every day of the window and each
   * comparison window's start. */
  prices: { netuid: number; marks: [number, string | null][] }[];
  usd: { days_ago: number; usd_per_tao: string | null }[];
  /** The whole hours the flows cover, null when no window is covered. */
  flow: { from: string; until: string; prior: boolean } | null;
  flows: { netuid: number; net: string; prior: string }[];
  delegation: DelegationRead;
}

export interface SubnetScreenStore {
  read(days: number): Promise<ScreenRead | null>;
}

export function selectedSubnetScreenStore(
  env: unknown,
): SubnetScreenStore | null {
  if (!env || typeof env !== "object" || !("SUBNET_SCREEN_STORE" in env))
    return null;
  const store = (env as Row).SUBNET_SCREEN_STORE as SubnetScreenStore | null;
  if (typeof store?.read !== "function")
    throw new TypeError("Invalid native subnet screen store");
  return store;
}

/** The published reads that join the chain's: each caller's own loaders. */
export interface ScreenSources {
  economics: () => Promise<unknown>;
  subnets: () => Promise<unknown>;
  health: () => Promise<unknown>;
}

const REASONS = {
  young: "registered_after_window_start",
  start: "no_start_observation",
  sample: "not_sampled",
  marks: "missing_daily_marks",
  returns: "needs_two_daily_returns",
  usd: "usd_unavailable",
  flow: "flow_not_covered",
  delegation: "validators_not_measured",
  emission: "no_uid_emission",
  source: "source_unavailable",
  immune: "immune",
  prunable: "not_immune",
  repository: "no_repository_activity_recorded",
  endpoints: "no_probed_endpoints",
} as const;
type Reason = (typeof REASONS)[keyof typeof REASONS];

interface Delegated {
  window: ReturnWindow;
  start: DelegationEpoch | null;
  end: DelegationEpoch;
  returns: ReturnType<typeof aggregateReturns>;
}

interface Context {
  subnet: ScreenSubnet;
  days: number;
  now: number;
  age: number;
  exit: number;
  end: ScreenSample | undefined;
  start: ScreenSample | undefined;
  marks: Map<number, string | null>;
  usd: Map<number, string | null>;
  flow: ScreenRead["flow"];
  flows: ScreenRead["flows"][number] | undefined;
  weight: ScreenConcentration | undefined;
  weightStart: ScreenConcentration | undefined;
  delegated: Delegated | undefined;
  emission: number;
  order: DeregistrationRankEntry | undefined;
  registry: Row | undefined;
  health: Row | undefined;
  probed: boolean;
}

const number = (value: string | null | undefined) =>
  value == null ? null : Number(value);
const or = (value: number | null | undefined, reason: Reason) =>
  value ?? reason;
const noStart = (c: Context) =>
  c.age < c.days * BLOCKS_PER_DAY ? REASONS.young : REASONS.start;

/** The change in one sampled total across the window. */
function delta(
  c: Context,
  column: "volume" | "alpha_burned" | "alpha_recycled" | "owner_cut_accrued",
) {
  if (!c.start) return noStart(c);
  const first = number(c.start[column]);
  const last = number(c.end?.[column]);
  return first === null || last === null
    ? REASONS.sample
    : (last - first) / RAO;
}

const taoEmission = (sample: ScreenSample | undefined) =>
  sample?.tao_in_emission == null || sample.excess_tao == null
    ? null
    : Number(sample.tao_in_emission) + Number(sample.excess_tao);
const supply = (sample: ScreenSample | undefined) =>
  sample?.alpha_in == null || sample.alpha_out == null
    ? null
    : Number(sample.alpha_in) + Number(sample.alpha_out);

function priceReturn(c: Context, days = c.days) {
  if (c.age < days * BLOCKS_PER_DAY) return REASONS.young;
  if (!c.marks.has(days)) return REASONS.start;
  return or(
    priceChange(c.marks.get(days)!, c.marks.get(0) ?? null),
    REASONS.sample,
  );
}
const usdReturn = (c: Context) =>
  priceChange(c.usd.get(c.days) ?? null, c.usd.get(0) ?? null);

function risk(c: Context, key: keyof ReturnType<typeof dailyRisk>) {
  if (c.days < 2) return REASONS.returns;
  if (c.age < c.days * BLOCKS_PER_DAY) return REASONS.young;
  const changes: number[] = [];
  for (let day = c.days; day > 0; day--) {
    const change = priceChange(
      c.marks.get(day) ?? null,
      c.marks.get(day - 1) ?? null,
    );
    if (change === null) return REASONS.marks;
    changes.push(change);
  }
  return dailyRisk(changes)[key];
}

/**
 * What selling alpha worth `exit` TAO at spot would lose, from the sampled
 * reserves and the pool's two weights: the swap's own weighted product, whose
 * even weights are the constant product. `fee` counts the swap fee too.
 */
function exitLoss(c: Context, fee: boolean) {
  const tao = number(c.end?.tao_in);
  const alpha = number(c.end?.alpha_in);
  const quote = number(c.end?.balancer_quote);
  const rate = c.end?.fee_rate;
  if (!tao || !alpha || !quote || rate == null) return REASONS.sample;
  const power = (1 - quote / 1e18) / (quote / 1e18);
  const spot = (power * tao) / alpha;
  const amount = (c.exit * RAO) / spot;
  const sold = amount * (1 - rate / 65535);
  const out = tao * -Math.expm1(-power * Math.log1p(sold / alpha));
  return 1 - out / ((fee ? amount : sold) * spot);
}

function flow(c: Context, periods: 1 | 2) {
  if (!c.flow || (periods === 2 && !c.flow.prior)) return REASONS.flow;
  // A trade before the registration was the netuid's earlier subnet's.
  if (c.age < c.days * BLOCKS_PER_DAY * periods) return REASONS.young;
  // Covered hours without a candle are hours without a trade.
  return {
    net: Number(c.flows?.net ?? 0) / RAO,
    prior: Number(c.flows?.prior ?? 0) / RAO,
  };
}

const delegated = (
  c: Context,
  key: keyof ReturnType<typeof aggregateReturns>,
) =>
  c.delegated && !c.delegated.start
    ? noStart(c)
    : or(c.delegated?.returns[key], REASONS.delegation);

const registry = (c: Context) =>
  c.registry ? REASONS.repository : REASONS.source;
const probes = (c: Context) =>
  c.registry && c.probed ? REASONS.endpoints : REASONS.source;

export interface ScreenMetric {
  key: ScreenMetricKey;
  description: string;
  value: (c: Context) => number | Reason;
}

const metric = (
  key: ScreenMetricKey,
  description: string,
  value: ScreenMetric["value"],
): ScreenMetric => ({ key, description, value });

export const SCREEN_METRICS: readonly ScreenMetric[] = [
  metric(
    "alpha_price_tao",
    "Alpha spot price in TAO at the newest sample.",
    (c) => {
      const price = number(c.end?.price);
      return price === null ? REASONS.sample : price / RAO;
    },
  ),
  metric(
    "price_return_tao",
    "Change in the alpha spot price in TAO over the window, a fraction.",
    (c) => priceReturn(c),
  ),
  metric(
    "price_return_usd",
    "price_return_tao compounded with the change in USD per TAO, a fraction.",
    (c) => {
      const tao = priceReturn(c);
      return typeof tao === "string"
        ? tao
        : or(compound(tao, usdReturn(c)), REASONS.usd);
    },
  ),
  metric(
    "max_drawdown",
    "Largest fall of the daily alpha price in TAO from an earlier peak in the window, a nonpositive fraction. Needs every daily mark.",
    (c) => risk(c, "max_drawdown"),
  ),
  metric(
    "volatility",
    "Population standard deviation of daily alpha price changes in TAO, not annualized, a fraction.",
    (c) => risk(c, "volatility"),
  ),
  metric(
    "downside_deviation",
    "Root mean square of the negative daily alpha price changes in TAO, not annualized, a fraction.",
    (c) => risk(c, "downside_deviation"),
  ),
  metric(
    "delegation_alpha_return",
    "Mean change in alpha per share of the measured validators, weighted by each pool's alpha at the start, after validator take, a fraction.",
    (c) => delegated(c, "alpha_return"),
  ),
  metric(
    "delegation_tao_return",
    "delegation_alpha_return compounded with the alpha price in TAO at the same epochs, a fraction.",
    (c) => delegated(c, "tao_return"),
  ),
  metric(
    "delegation_usd_return",
    "delegation_tao_return compounded with USD per TAO, a fraction.",
    (c) => delegated(c, "usd_return"),
  ),
  metric(
    "delegation_coverage",
    "Alpha now in the measured validators' pools over the alpha of every permitted validator, a fraction.",
    (c) => delegated(c, "alpha_coverage"),
  ),
  metric(
    "net_flow_tao",
    "TAO staked into the subnet less TAO unstaked from it over the window's whole hours. Stake moved between keys within the subnet cancels out.",
    (c) => {
      const flows = flow(c, 1);
      return typeof flows === "string" ? flows : flows.net;
    },
  ),
  metric(
    "flow_acceleration_tao",
    "net_flow_tao less the net flow of the equal period before it, in TAO.",
    (c) => {
      const flows = flow(c, 2);
      return typeof flows === "string" ? flows : flows.net - flows.prior;
    },
  ),
  metric(
    "volume_tao",
    "TAO swapped through the pool over the window, the change in the chain's SubnetVolume. The chain's own buys are in it. Stake moved within the subnet is not.",
    (c) => delta(c, "volume"),
  ),
  metric(
    "turnover",
    "volume_tao over the TAO in the pool now, a ratio.",
    (c) => {
      const volume = delta(c, "volume");
      const pool = number(c.end?.tao_in);
      if (typeof volume === "string") return volume;
      return pool ? (volume * RAO) / pool : REASONS.sample;
    },
  ),
  metric("pool_tao", "TAO in the pool at the newest sample.", (c) => {
    const pool = number(c.end?.tao_in);
    return pool === null ? REASONS.sample : pool / RAO;
  }),
  metric(
    "exit_price_impact",
    "Estimated price impact of selling alpha worth exit_tao at spot, from the sampled reserves and pool weights, before the swap fee, a fraction. The runtime quote at the current block is /subnets/{netuid}/swap-quote.",
    (c) => exitLoss(c, false),
  ),
  metric(
    "exit_cost",
    "exit_price_impact with the swap fee, a fraction of the spot value.",
    (c) => exitLoss(c, true),
  ),
  metric(
    "tao_emission_share",
    "The subnet's TAO emission at the newest sample, pool injection and chain buys together, over every listed subnet's, a fraction.",
    (c) => {
      const own = taoEmission(c.end);
      return own === null || c.emission <= 0
        ? REASONS.sample
        : own / c.emission;
    },
  ),
  metric(
    "tao_emission_per_day",
    "The subnet's TAO emission a block at the newest sample, times 7,200 blocks.",
    (c) => {
      const own = taoEmission(c.end);
      return own === null ? REASONS.sample : (own * BLOCKS_PER_DAY) / RAO;
    },
  ),
  metric(
    "alpha_supply_growth",
    "Growth of the subnet's alpha supply, in and out of the pool, over the window, net of burns and recycling, a fraction. A trade moves alpha between the two and does not change it.",
    (c) => {
      if (!c.start) return noStart(c);
      const first = supply(c.start);
      const last = supply(c.end);
      return !first || last === null ? REASONS.sample : (last - first) / first;
    },
  ),
  metric(
    "alpha_burned",
    "Alpha burned over the window, the change in AlphaBurned.",
    (c) => delta(c, "alpha_burned"),
  ),
  metric(
    "alpha_recycled",
    "Alpha recycled over the window, the change in AlphaRecycled.",
    (c) => delta(c, "alpha_recycled"),
  ),
  metric(
    "miner_burned_fraction",
    "Share of the miners' emission the subnet burned at the newest sample (MinerBurned), a fraction.",
    (c) => or(number(c.end?.miner_burned), REASONS.sample),
  ),
  metric(
    "owner_cut_alpha",
    "Alpha accrued to the subnet owner's cut over the window, the change in SubnetOwnerCutAccrued.",
    (c) => delta(c, "owner_cut_accrued"),
  ),
  metric(
    "owner_emission_share",
    "Emission of UIDs registered to the owner account over every UID's in the newest metagraph, a fraction. It does not say what the owner keeps.",
    (c) => {
      const total = number(c.subnet.uid_emission);
      return total
        ? Number(c.subnet.owner_emission ?? 0) / total
        : REASONS.emission;
    },
  ),
  metric(
    "validators",
    "UIDs with a validator permit in the newest metagraph epoch.",
    (c) => or(c.weight?.validators, REASONS.sample),
  ),
  metric(
    "validator_hhi",
    "Herfindahl index of the permitted validators' voting weight, 1 for a single holder.",
    (c) => or(c.weight?.hhi, REASONS.sample),
  ),
  metric(
    "validator_hhi_change",
    "validator_hhi less its value at the start of the window, each over the validators permitted then.",
    (c) => {
      if (!c.weightStart) return noStart(c);
      const last = c.weight?.hhi;
      const first = c.weightStart.hhi;
      return last == null || first === null ? REASONS.sample : last - first;
    },
  ),
  metric(
    "top_validator_share",
    "Largest permitted validator's share of the permitted voting weight, a fraction.",
    (c) => or(c.weight?.top_share, REASONS.sample),
  ),
  metric(
    "registration_age_days",
    "Blocks since this netuid's current registration over 7,200.",
    (c) => c.age / BLOCKS_PER_DAY,
  ),
  metric(
    "owner_changes",
    "Times the owner account changed within this registration during the window, or since the registration if that is later.",
    (c) => {
      const { registered_at_block, recorded_from, owner_changes } = c.subnet;
      const from = registered_at_block + c.age - c.days * BLOCKS_PER_DAY;
      // A record that begins later than both cannot rule a change out. The
      // first pass to see a new subnet is a little after its registration.
      return recorded_from >
        Math.max(from, registered_at_block + BLOCKS_PER_DAY)
        ? REASONS.start
        : (owner_changes ?? []).filter((block) => block > from).length;
    },
  ),
  metric(
    "deregistration_rank",
    "Position in the chain's own pruning order, 1 being the next subnet to go. An immune subnet has none.",
    (c) => (c.order ? or(c.order.rank, REASONS.immune) : REASONS.source),
  ),
  metric(
    "immunity_days_left",
    "Days of 7,200 blocks until an immune subnet can be deregistered.",
    (c) =>
      !c.order
        ? REASONS.source
        : c.order.immune
          ? c.order.blocks_until_prunable / BLOCKS_PER_DAY
          : REASONS.prunable,
  ),
  metric(
    "days_since_push",
    "Days since the last push to the subnet's source repository on GitHub.",
    (c) => {
      const at = Date.parse(String(c.registry?.github_last_push_at));
      return Number.isFinite(at)
        ? Math.max(0, (c.now - at) / 86_400_000)
        : registry(c);
    },
  ),
  metric(
    "commits_13w",
    "Default-branch commits in the last 13 weeks GitHub reported.",
    (c) => {
      const weeks = c.registry?.github_commits_weekly;
      return Array.isArray(weeks)
        ? weeks.reduce(
            (sum: number, week: { count: number }) => sum + week.count,
            0,
          )
        : registry(c);
    },
  ),
  metric(
    "endpoints_probed",
    "Registered operational endpoints in the last probe.",
    (c) => or(c.health?.surface_count as number | undefined, probes(c)),
  ),
  metric(
    "endpoints_ok_share",
    "Endpoints the last probe found working over those it probed, a fraction.",
    (c) => {
      const probed = c.health?.surface_count as number | undefined;
      return probed ? (c.health!.ok_count as number) / probed : probes(c);
    },
  ),
];

const OPERATORS = {
  gt: (a: number, b: number) => a > b,
  gte: (a: number, b: number) => a >= b,
  lt: (a: number, b: number) => a < b,
  lte: (a: number, b: number) => a <= b,
};

interface Predicate {
  metric: string;
  op: keyof typeof OPERATORS;
  value: number;
}

function parseFilter(text: string): Predicate[] {
  return text.split(",").map((part) => {
    const [metric, op, value] = part.split(":") as [
      string,
      Predicate["op"],
      string,
    ];
    return { metric, op, value: Number(value) };
  });
}

/** Each comparison window's delegation returns from the shared epochs. */
function delegation(epochs: DelegationEpoch[]): Delegated[] {
  const end = epochs[0]!;
  const keys = end.permits ?? [];
  const series = poolSamples(epochs, keys);
  return RETURN_WINDOWS.map((window) => {
    const days = RETURN_WINDOW_DAYS[window];
    const start = windowStart(epochs, days);
    const rows = series.map((samples) => ({
      start_alpha:
        samples.find((sample) => sample.days_ago === days)?.alpha ?? null,
      end_alpha: samples[0]!.alpha,
      alpha_return: poolPerformance(
        { registered_at_block: end.registered_at_block, samples },
        [days],
      ).windows[0]!.alpha_return,
    }));
    return {
      window,
      start,
      end,
      returns: aggregateReturns(
        rows,
        start && priceChange(start.rao_per_alpha, end.rao_per_alpha),
        start && priceChange(start.usd_per_tao, end.usd_per_tao),
      ),
    };
  });
}

const byNetuid = <T extends { netuid: number }>(rows: readonly T[]) =>
  new Map(rows.map((row) => [row.netuid, row]));

const rowsOf = (value: unknown, key: string) => {
  const rows = (value as Row | null | undefined)?.[key];
  return Array.isArray(rows) ? (rows as (Row & { netuid: number })[]) : [];
};

const text = (value: unknown) => (typeof value === "string" ? value : null);

interface ScreenPublished {
  economics: unknown;
  subnets: unknown;
  health: unknown;
}

/** Every active subnet's row, in netuid order. */
function screenRows(
  read: ScreenRead,
  published: ScreenPublished,
  window: ReturnWindow,
  exit: number,
) {
  const days = RETURN_WINDOW_DAYS[window];
  const at = (rows: readonly ScreenSample[], day: number) =>
    byNetuid(rows.filter((row) => row.days_ago === day));
  const ends = at(read.samples, 0);
  const starts = at(read.samples, days);
  const weights = byNetuid(
    read.concentration.filter((row) => row.days_ago === 0),
  );
  const weightStarts = byNetuid(
    read.concentration.filter((row) => row.days_ago === days),
  );
  const marks = byNetuid(read.prices);
  const flows = byNetuid(read.flows);
  const epochs = new Map(
    bySubnet(read.delegation).map((group) => [group[0]!.netuid, group]),
  );
  const usd = new Map(read.usd.map((row) => [row.days_ago, row.usd_per_tao]));
  const ranking = projectDeregistrationRanking(published.economics);
  const order = byNetuid([
    ...(ranking?.ranked ?? []),
    ...(ranking?.immune ?? []),
  ]);
  const registered = byNetuid(rowsOf(published.subnets, "subnets"));
  const probed = byNetuid(rowsOf(published.health, "subnets"));
  let emission = 0;
  for (const sample of ends.values()) emission += taoEmission(sample) ?? 0;

  return read.subnets.map((subnet) => {
    const { netuid, registered_at_block } = subnet;
    // The published reads run on their own clocks. One that still describes
    // this netuid's earlier registration says nothing about this one.
    const own = (block: unknown) => block === registered_at_block;
    const listed = registered.get(netuid);
    const entry = own(listed?.registered_at_block) ? listed : undefined;
    const place = order.get(netuid);
    const history = epochs.get(netuid);
    const returns = history ? delegation(history) : [];
    const context: Context = {
      subnet,
      days,
      now: Date.parse(read.observed_at),
      age: Math.max(0, read.observed_block - registered_at_block),
      exit,
      end: ends.get(netuid),
      start: starts.get(netuid),
      marks: new Map(marks.get(netuid)?.marks),
      usd,
      flow: read.flow,
      flows: flows.get(netuid),
      weight: weights.get(netuid),
      weightStart: weightStarts.get(netuid),
      delegated: returns.find((row) => row.window === window),
      emission,
      order: own(place?.registered_at_block) ? place : undefined,
      registry: entry,
      health: entry && probed.get(netuid),
      probed: published.health != null,
    };
    const metrics: Record<string, number | null> = {};
    const missing = new Map<Reason, string[]>();
    for (const { key, value } of SCREEN_METRICS) {
      const result = value(context);
      if (typeof result === "number") metrics[key] = result;
      else {
        metrics[key] = null;
        const keys = missing.get(result);
        if (keys) keys.push(key);
        else missing.set(result, [key]);
      }
    }
    return {
      netuid,
      name: text(entry?.name),
      symbol: subnet.symbol,
      registered_at_block,
      owner_coldkey: subnet.owner_coldkey,
      sampled_from_block: context.start?.block_number ?? null,
      sampled_from: context.start?.observed_at ?? null,
      delegation_from_block: context.delegated?.start?.block_number ?? null,
      delegation_to_block: context.delegated?.end.block_number ?? null,
      delegation_start_early_hours: context.delegated?.start
        ? startEarlyHours(context.delegated.start, context.delegated.end, days)
        : null,
      metagraph_block: subnet.metagraph_block,
      last_push_at: text(entry?.github_last_push_at),
      endpoints_checked_at: text(context.health?.last_checked),
      ...metrics,
      comparison: RETURN_WINDOWS.map((label) => {
        const price = priceReturn(context, RETURN_WINDOW_DAYS[label]);
        const held = returns.find((row) => row.window === label)?.returns;
        return {
          window: label,
          price_return_tao: typeof price === "number" ? price : null,
          delegation_alpha_return: held?.alpha_return ?? null,
          delegation_tao_return: held?.tao_return ?? null,
        };
      }),
      missing: [...missing].map(([reason, metrics]) => ({ reason, metrics })),
    };
  });
}

type ScreenRow = ReturnType<typeof screenRows>[number];

const valueOf = (row: Row, key: string) => {
  const value = row[key];
  return typeof value === "number" ? value : null;
};

export interface ScreenInput {
  window?: string | null;
  exit_tao?: number | null;
  netuids?: string | null;
  filter?: string | null;
  sort?: string | null;
  order?: string | null;
  limit?: number | null;
  cursor?: string | null;
}

/** The one screen REST, GraphQL and MCP share. */
export async function screenSubnets(
  env: unknown,
  sources: ScreenSources,
  input: ScreenInput,
) {
  const window = (input.window ?? DEFAULT_SCREEN_WINDOW) as ReturnWindow;
  const exit = input.exit_tao ?? SCREEN_EXIT_TAO;
  const sort = input.sort ?? DEFAULT_SCREEN_SORT;
  const direction = input.order ?? "desc";
  const limit = Math.min(input.limit ?? SCREEN_LIMIT, SCREEN_MAX);
  const filters = input.filter ? parseFilter(input.filter) : [];
  const unknown = filters.find(
    ({ metric }) => !(SCREEN_METRIC_KEYS as readonly string[]).includes(metric),
  );
  if (unknown)
    return {
      error: {
        parameter: "filter",
        message: `Unknown metric "${unknown.metric}". Use one of ${SCREEN_METRIC_KEYS.join(", ")}.`,
      },
      data: undefined,
      available: false,
    };
  const only = input.netuids
    ? new Set(input.netuids.split(",").map(Number))
    : null;

  const quiet = (load: () => Promise<unknown>) => load().catch(() => null);
  const [read, economics, subnets, health] = await Promise.all([
    selectedSubnetScreenStore(env)
      ?.read(RETURN_WINDOW_DAYS[window])
      .catch((error: unknown) => {
        console.error("Subnet screen read failed", error);
        return null;
      }),
    quiet(sources.economics),
    quiet(sources.subnets),
    quiet(sources.health),
  ]);
  const all = read
    ? screenRows(read, { economics, subnets, health }, window, exit)
    : [];
  const listed = only ? all.filter((row) => only.has(row.netuid)) : all;
  const passes = ({ metric, op, value }: Predicate, row: ScreenRow) => {
    const measured = valueOf(row, metric);
    return measured !== null && OPERATORS[op](measured, value);
  };
  const matched = listed.filter((row) =>
    filters.every((filter) => passes(filter, row)),
  );
  const sign = direction === "asc" ? 1 : -1;
  // Netuid breaks every tie the same way in both directions, so a page
  // boundary inside a tie neither repeats a subnet nor drops one.
  const compare = (
    a: { value: number | null; netuid: number },
    b: { value: number | null; netuid: number },
  ) => {
    if (a.value === b.value) return a.netuid - b.netuid;
    if (a.value === null) return 1;
    if (b.value === null) return -1;
    return sign * (a.value - b.value);
  };
  const keyed = matched
    .map((row) => ({ row, value: valueOf(row, sort), netuid: row.netuid }))
    .sort(compare);
  let rest = keyed;
  if (input.cursor) {
    const [value, netuid] = input.cursor.split(":") as [string, string];
    const last = {
      value: value === "-" ? null : Number(value),
      netuid: Number(netuid),
    };
    rest = keyed.filter((row) => compare(row, last) > 0);
  }
  const page = rest.slice(0, limit);
  const last = page.at(-1);
  return {
    error: undefined,
    data: {
      schema_version: 1,
      window,
      window_days: RETURN_WINDOW_DAYS[window],
      exit_tao: exit,
      observed_block: read?.observed_block ?? null,
      captured_at: read?.observed_at ?? null,
      flow_from: read?.flow?.from ?? null,
      flow_until: read?.flow?.until ?? null,
      deregistration_block:
        projectDeregistrationRanking(economics)?.block ?? null,
      registry_generated_at: text((subnets as Row | null)?.generated_at),
      health_observed_at: text((health as Row | null)?.last_run_at),
      sort,
      order: direction,
      limit,
      filters: filters.map((filter) => ({
        ...filter,
        matched: listed.filter((row) => passes(filter, row)).length,
        unmeasured: listed.filter((row) => valueOf(row, filter.metric) === null)
          .length,
      })),
      network_count: read ? all.length : null,
      total: read ? matched.length : null,
      count: read ? page.length : null,
      next_cursor:
        last && rest.length > page.length
          ? `${last.value ?? "-"}:${last.netuid}`
          : null,
      subnets: page.map(({ row }) => row),
    },
    available: read != null,
  };
}
