// The measured position holds a constant number of shares. A stake flow
// mints or burns shares, so a change in the pool's total is not a return.
// Take is already reflected in the observed share price.
export interface PoolSample {
  days_ago: number;
  block_number: number;
  epoch_block: number;
  captured_at: string;
  alpha: string | null;
  shares: string | null;
  generation: string | null;
  spot_block: number | null;
  spot_at: string | null;
  rao_per_alpha: string | null;
  eth_block: number | null;
  usd_at: string | null;
  usd_per_tao: string | null;
}

export interface PerformanceRead {
  registered_at_block: number | null;
  samples: PoolSample[];
}

// Keep the decimal input exact through the subtraction. Converting two
// nearby large integers to floats first can erase a real change.
function decimal(value: string) {
  const [whole, fraction = ""] = value.split(".");
  return {
    units: BigInt(whole + fraction),
    scale: 10n ** BigInt(fraction.length),
  };
}

function growth(start: PoolSample, end: PoolSample) {
  const a = decimal(start.shares!);
  const b = decimal(end.shares!);
  const final = BigInt(end.alpha!) * a.units * b.scale;
  const initial = BigInt(start.alpha!) * b.units * a.scale;
  return Number(final - initial) / Number(initial);
}

export function priceChange(first: string | null, last: string | null) {
  if (Number(first) <= 0 || last === null) return null;
  return (Number(last) - Number(first)) / Number(first);
}

export function compound(left: number | null, right: number | null) {
  if (left === null || right === null) return null;
  return left + right + left * right;
}

// Ordered oldest to newest. Require every daily target and at least two
// returns. No interpolation or annualization. Downside uses a zero hurdle.
export function dailyRisk(returns: readonly number[]) {
  let peak = 1;
  let value = 1;
  let drawdown = 0;
  for (const change of returns) {
    value *= 1 + change;
    peak = Math.max(peak, value);
    drawdown = Math.min(drawdown, value / peak - 1);
  }
  const mean = (values: readonly number[]) =>
    values.reduce((total, x) => total + x, 0) / values.length;
  const average = mean(returns);
  return {
    max_drawdown: drawdown,
    volatility: Math.sqrt(mean(returns.map((x) => (x - average) ** 2))),
    downside_deviation: Math.sqrt(
      mean(returns.map((x) => Math.min(0, x) ** 2)),
    ),
  };
}

/** How many hours before the asked start a window's first observation lies. */
export const startEarlyHours = (
  start: Pick<PoolSample, "captured_at">,
  end: Pick<PoolSample, "captured_at">,
  days: number,
) =>
  Math.round(
    ((Date.parse(end.captured_at) - Date.parse(start.captured_at)) / 3_600_000 -
      days * 24) *
      100,
  ) / 100;

export function poolPerformance(
  read: PerformanceRead,
  periods: readonly number[] = [1, 7, 30, 90],
) {
  const { registered_at_block, samples } = read;
  // An earlier registration's epoch can answer a window's target, which is how
  // the window knows its start is unconfirmed. It is not this pool's sample.
  const own = (sample: PoolSample) =>
    sample.block_number >= (registered_at_block ?? 0);
  const windows = periods.map((days) => {
    const series = samples.filter((s) => s.days_ago <= days).reverse();
    const start = series[0]!;
    const end = series.at(-1)!;
    const reasons: string[] = [];
    if (start.days_ago !== days) reasons.push("missing_start");
    if (registered_at_block === null || start.epoch_block < registered_at_block)
      reasons.push("registration_unconfirmed");
    const comparable = reasons.length === 0;
    if (series.some((s) => Number(s.alpha) <= 0 || Number(s.shares) <= 0))
      reasons.push("empty_or_absent_pool");
    if (start.generation === null || end.generation === null)
      reasons.push("generation_unknown");
    else if (
      series.some(
        (s) => s.generation !== null && s.generation !== end.generation,
      )
    )
      reasons.push("generation_changed");
    const alpha = reasons.length === 0 ? growth(start, end) : null;
    const spot = comparable
      ? priceChange(start.rao_per_alpha, end.rao_per_alpha)
      : null;
    const usd = priceChange(start.usd_per_tao, end.usd_per_tao);
    if (spot === null) reasons.push("spot_unavailable");
    if (usd === null) reasons.push("usd_unavailable");
    const tao = compound(alpha, spot);
    const total = compound(tao, usd);
    const complete =
      days > 1 &&
      tao !== null &&
      series.length === days + 1 &&
      series.every((s) => Number(s.rao_per_alpha) > 0);
    if (!complete) reasons.push("insufficient_daily_marks");
    return {
      days,
      samples_observed: series.filter(own).length,
      start_block: start.days_ago === days ? start.block_number : null,
      start_early_hours:
        start.days_ago === days ? startEarlyHours(start, end, days) : null,
      end_block: end.block_number,
      alpha_return: alpha,
      alpha_price_return: spot,
      tao_return: tao,
      tao_usd_return: start.days_ago === days ? usd : null,
      usd_return: total,
      excess_usd_return: total === null ? null : total - usd!,
      daily_tao_risk: complete
        ? dailyRisk(
            series.slice(1).map((next, i) => {
              const last = series[i]!;
              return compound(
                growth(last, next),
                priceChange(last.rao_per_alpha, next.rao_per_alpha),
              )!;
            }),
          )
        : null,
      reasons,
    };
  });
  return { registered_at_block, samples: samples.filter(own), windows };
}
