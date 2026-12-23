import type { ApiSchema } from "./types";
import {
  formatAmount,
  formatDecimal,
  formatNumber,
  formatPct,
  formatSignedPct,
  formatTao,
  formatTaoPerAlpha,
} from "./format";

export type ScreenedSubnet = ApiSchema<"ScreenedSubnet">;
export type SubnetScreen = ApiSchema<"SubnetScreenerArtifact">;
export type ScreenWindow = SubnetScreen["window"];
export type MetricKey = {
  [K in keyof ScreenedSubnet]-?: ScreenedSubnet[K] extends number | null ? K : never;
}[keyof ScreenedSubnet] &
  string;

type Unit = "change" | "share" | "tao" | "alpha" | "count" | "days" | "ratio" | "price";

export interface ScreenColumn {
  key: MetricKey;
  label: string;
  unit: Unit;
  /** The glossary sentence behind the column's "?". */
  definition: string;
  /** In the table before a reader picks columns. */
  shown?: boolean;
}

const column = (
  key: MetricKey,
  label: string,
  unit: Unit,
  definition: string,
  shown = false,
): ScreenColumn => ({ key, label, unit, definition, shown });

export const SCREEN_COLUMNS: readonly ScreenColumn[] = [
  column("alpha_price_tao", "Price", "price", "Alpha spot price in TAO.", true),
  column(
    "price_return_tao",
    "Price change",
    "change",
    "Change in the alpha price in TAO over the period.",
    true,
  ),
  column("price_return_usd", "Price change, USD", "change", "The price change in US dollars."),
  column(
    "delegation_tao_return",
    "Delegation",
    "change",
    "Return on stake with the subnet's validators in TAO, weighted by pool size, after take.",
    true,
  ),
  column(
    "delegation_alpha_return",
    "Delegation, alpha",
    "change",
    "Growth of alpha per share across the subnet's validators, after take.",
  ),
  column(
    "delegation_usd_return",
    "Delegation, USD",
    "change",
    "The delegation return in US dollars.",
  ),
  column(
    "delegation_coverage",
    "Delegation measured",
    "share",
    "Share of the validators' alpha whose return could be measured.",
  ),
  column(
    "net_flow_tao",
    "Net flow",
    "tao",
    "TAO staked in less TAO unstaked over the period; moves within the subnet cancel out.",
    true,
  ),
  column(
    "flow_acceleration_tao",
    "Flow acceleration",
    "tao",
    "Net flow less the net flow of the equal period before it.",
  ),
  column(
    "volume_tao",
    "Volume",
    "tao",
    "TAO swapped through the pool over the period, the chain's own buys included.",
  ),
  column("turnover", "Turnover", "ratio", "Volume over the TAO in the pool now."),
  column("pool_tao", "Pool", "tao", "TAO in the pool now.", true),
  column(
    "exit_price_impact",
    "Exit impact",
    "share",
    "Estimated price impact of selling the exit size, before the swap fee.",
    true,
  ),
  column("exit_cost", "Exit cost", "share", "The exit impact with the swap fee."),
  column(
    "tao_emission_share",
    "Emission",
    "share",
    "The subnet's share of all TAO emission now.",
    true,
  ),
  column(
    "tao_emission_per_day",
    "Emission a day",
    "tao",
    "TAO emission at the current daily pace.",
  ),
  column(
    "alpha_supply_growth",
    "Dilution",
    "change",
    "Growth of the alpha supply over the period, net of burns.",
  ),
  column("alpha_burned", "Alpha burned", "alpha", "Alpha burned over the period."),
  column("alpha_recycled", "Alpha recycled", "alpha", "Alpha recycled over the period."),
  column(
    "miner_burned_fraction",
    "Miner burn",
    "share",
    "Share of the miners' emission the subnet burns now.",
  ),
  column("owner_cut_alpha", "Owner cut", "alpha", "Alpha accrued to the owner over the period."),
  column(
    "owner_emission_share",
    "Owner emission",
    "share",
    "Share of UID emission that goes to UIDs of the owner account.",
  ),
  column("validators", "Validators", "count", "UIDs with a validator permit."),
  column(
    "validator_hhi",
    "Validator HHI",
    "ratio",
    "Concentration of the validators' voting weight, where 1 is a single holder.",
  ),
  column(
    "validator_hhi_change",
    "HHI change",
    "ratio",
    "Change in the validators' concentration over the period.",
  ),
  column("top_validator_share", "Top validator", "share", "The largest validator's voting weight."),
  column(
    "max_drawdown",
    "Drawdown",
    "change",
    "Largest fall of the daily alpha price from a peak in the period.",
    true,
  ),
  column("volatility", "Volatility", "share", "Standard deviation of daily alpha price changes."),
  column(
    "downside_deviation",
    "Downside",
    "share",
    "Root mean square of the negative daily alpha price changes.",
  ),
  column(
    "registration_age_days",
    "Age, days",
    "days",
    "Days since the current registration of this netuid.",
  ),
  column(
    "owner_changes",
    "Owner changes",
    "count",
    "Times the owner account changed in the period within this registration.",
  ),
  column(
    "deregistration_rank",
    "Deregistration rank",
    "count",
    "Place in the chain's pruning order, where 1 goes next.",
  ),
  column(
    "immunity_days_left",
    "Immunity left, days",
    "days",
    "Days until an immune subnet can be deregistered.",
  ),
  column(
    "days_since_push",
    "Days since push",
    "days",
    "Days since the last push to its GitHub repo.",
  ),
  column("commits_13w", "Commits, 13 weeks", "count", "Default-branch commits in 13 weeks."),
  column("endpoints_probed", "Endpoints", "count", "Endpoints in the last probe."),
  column(
    "endpoints_ok_share",
    "Endpoints up",
    "share",
    "Share of the probed endpoints that worked.",
  ),
];

export const COLUMN_BY_KEY: ReadonlyMap<string, ScreenColumn> = new Map(
  SCREEN_COLUMNS.map((entry) => [entry.key, entry]),
);
/** A column's glossary term: its label, scoped so it cannot meet another's. */
export const screenTerm = (entry: ScreenColumn) => `Screener ${entry.label}`;
export const SCREEN_DEFINITIONS: Readonly<Record<string, string>> = Object.fromEntries(
  SCREEN_COLUMNS.map((entry) => [screenTerm(entry), entry.definition]),
);

export function formatMetric(unit: Unit, value: number | null): string {
  if (value === null) return "—";
  switch (unit) {
    case "change":
      return formatSignedPct(value, 1);
    case "share":
      return formatPct(value, 2);
    case "tao":
      return formatTao(value);
    case "alpha":
      return formatAmount(value, "α");
    case "price":
      return formatTaoPerAlpha(value);
    case "count":
      return formatNumber(value);
    case "days":
      return formatDecimal(value, 1);
    case "ratio":
      return formatDecimal(value, 3);
  }
}

/** Percentages are typed as percentages and sent as the fractions they are. */
export const isPercent = (unit: Unit) => unit === "change" || unit === "share";

export interface ScreenFilter {
  metric: string;
  op: "gte" | "lte";
  value: string;
}

const FILTER = /^([a-z0-9_]{1,40}):(gt|gte|lt|lte):(-?\d{1,15}(?:\.\d{1,18})?)$/;
export const SCREEN_FILTER_MAX = 12;

/** The filters of a link, without the ones the API would refuse. */
export function parseScreenFilter(text: string): string[] {
  return text
    .split(",")
    .filter((part) => COLUMN_BY_KEY.has(FILTER.exec(part)?.[1] ?? ""))
    .slice(0, SCREEN_FILTER_MAX);
}

/** The netuids of a typed list or a link, without what is not one. */
export const parseNetuidList = (text: string): string =>
  text
    .split(",")
    .map((part) => part.trim())
    .filter((part) => /^\d{1,5}$/.test(part) && Number(part) <= 65535)
    .slice(0, 256)
    .join(",");

/** One condition as the API reads it, or null for a value that is no number.
 * The point moves in the text, so 0.1% stays 0.001 and not its float. */
export function buildCondition({ metric, op, value }: ScreenFilter): string | null {
  const entry = COLUMN_BY_KEY.get(metric);
  const match = /^(-?)(\d{1,12})(?:\.(\d{1,12}))?$/.exec(value.trim());
  if (!entry || !match) return null;
  const [, sign, whole, fraction = ""] = match;
  const digits = isPercent(entry.unit)
    ? `${whole!.padStart(3, "0").slice(0, -2)}.${whole!.padStart(3, "0").slice(-2)}${fraction}`
    : `${whole}.${fraction}`;
  return `${metric}:${op}:${sign}${digits.replace(/\.?0*$/, "")}`;
}

const SIGNS: Record<string, string> = { gt: ">", gte: "≥", lt: "<", lte: "≤" };

export function describeCondition(condition: string): string {
  const [metric, op, value] = condition.split(":") as [string, string, string];
  const entry = COLUMN_BY_KEY.get(metric)!;
  const shown = isPercent(entry.unit)
    ? `${formatDecimal(Number(value) * 100, 2)}%`
    : formatMetric(entry.unit, Number(value));
  return `${entry.label} ${SIGNS[op]} ${shown}`;
}

const REASONS: Record<string, string> = {
  registered_after_window_start: "Registered during the period.",
  no_start_observation: "No reading near the start of the period.",
  not_sampled: "Not in the newest chain reading.",
  missing_daily_marks: "A daily price is missing.",
  needs_two_daily_returns: "Needs a period of at least two days.",
  usd_unavailable: "A recent TAO/USD reading is missing.",
  flow_not_covered: "The recorded trades do not reach back far enough.",
  validators_not_measured: "No validator's return could be measured.",
  no_uid_emission: "No UID earned emission in the newest epoch.",
  source_unavailable: "The source has no reading for this registration.",
  immune: "Immune subnets have no place in the pruning order.",
  not_immune: "The subnet is past its immunity period.",
  no_repository_activity_recorded: "No activity is recorded for its repository.",
  no_probed_endpoints: "No registered endpoint is probed.",
};

/** Why a row's cells are blank, by reason, in the table's own labels. */
export function missingReasons(row: ScreenedSubnet) {
  return row.missing.map(({ reason, metrics }) => ({
    reason: REASONS[reason] ?? "Not available.",
    labels: metrics.map((metric) => COLUMN_BY_KEY.get(metric)?.label ?? metric),
  }));
}

const STORE = "metagraphed:screens";
const SAVED_MAX = 20;

/** A named screen: the query string that reproduces it. */
export interface SavedScreen {
  name: string;
  search: string;
}

export function readScreens(): SavedScreen[] {
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(STORE) ?? "[]");
    return Array.isArray(parsed)
      ? parsed
          .filter(
            (one): one is SavedScreen =>
              typeof one?.name === "string" && typeof one?.search === "string",
          )
          .slice(0, SAVED_MAX)
      : [];
  } catch {
    return [];
  }
}

/** The list after the change, or null when this browser cannot keep it. */
export function writeScreens(screens: SavedScreen[]): SavedScreen[] | null {
  const kept = screens.slice(0, SAVED_MAX);
  try {
    window.localStorage.setItem(STORE, JSON.stringify(kept));
    return kept;
  } catch {
    return null;
  }
}
