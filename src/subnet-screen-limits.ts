// The screener's names and bounds, apart from src/subnet-screen.ts so the
// published schemas and CSV examples can name them without its reads.
import type { ReturnWindow } from "./delegation-returns.ts";

export const SCREEN_LIMIT = 25;
/** Above the chain's own subnet limit, so one page can hold every subnet. */
export const SCREEN_MAX = 256;
export const SCREEN_FILTER_MAX = 12;
export const SCREEN_EXIT_TAO = 100;
export const SCREEN_EXIT_MAX = 1_000_000;
export const DEFAULT_SCREEN_WINDOW: ReturnWindow = "7d";

/** Every metric in published order. src/subnet-screen.ts defines each. */
export const SCREEN_METRIC_KEYS = [
  "alpha_price_tao",
  "price_return_tao",
  "price_return_usd",
  "max_drawdown",
  "volatility",
  "downside_deviation",
  "delegation_alpha_return",
  "delegation_tao_return",
  "delegation_usd_return",
  "delegation_coverage",
  "net_flow_tao",
  "flow_acceleration_tao",
  "volume_tao",
  "turnover",
  "pool_tao",
  "exit_price_impact",
  "exit_cost",
  "tao_emission_share",
  "tao_emission_per_day",
  "alpha_supply_growth",
  "alpha_burned",
  "alpha_recycled",
  "miner_burned_fraction",
  "owner_cut_alpha",
  "owner_emission_share",
  "validators",
  "validator_hhi",
  "validator_hhi_change",
  "top_validator_share",
  "registration_age_days",
  "owner_changes",
  "deregistration_rank",
  "immunity_days_left",
  "days_since_push",
  "commits_13w",
  "endpoints_probed",
  "endpoints_ok_share",
] as const;
export type ScreenMetricKey = (typeof SCREEN_METRIC_KEYS)[number];
export const SCREEN_SORTS: [string, ...string[]] = [
  "netuid",
  ...SCREEN_METRIC_KEYS,
];
/** A download's columns: the row without its nested comparison, and with the
 * reasons for its blanks. */
export const SCREEN_CSV_COLUMNS = [
  "netuid",
  "name",
  "symbol",
  "registered_at_block",
  "owner_coldkey",
  "sampled_from_block",
  "sampled_from",
  "delegation_from_block",
  "delegation_to_block",
  "delegation_start_early_hours",
  "metagraph_block",
  "last_push_at",
  "endpoints_checked_at",
  ...SCREEN_METRIC_KEYS,
  "missing",
];
export const DEFAULT_SCREEN_SORT = "tao_emission_share";

const NUMBER = "-?\\d{1,15}(?:\\.\\d{1,18})?";
const PREDICATE = `[a-z0-9_]{1,40}:(?:gt|gte|lt|lte):${NUMBER}`;
export const SCREEN_FILTER_PATTERN = new RegExp(
  `^${PREDICATE}(?:,${PREDICATE}){0,${SCREEN_FILTER_MAX - 1}}$`,
);
/** A page's last row: its sort value, or - for none, then its netuid. */
export const SCREEN_CURSOR_PATTERN =
  /^(?:-|-?\d{1,22}(?:\.\d{1,25})?(?:e[+-]\d{1,3})?):\d{1,5}$/;
