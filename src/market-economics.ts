// The market economics serving builders: a subnet's pool samples, the chain's
// economics samples and a subnet's weight delegates, shared by the REST
// handlers, the GraphQL resolvers and the MCP tools so the three surfaces
// cannot drift. Callers resolve the store (market-economics-store.ts) and hand
// its rows in. With no store bound, a failed read or nothing sampled yet, the
// answer is the decline: no latest sample and an empty history.

import { POOL_TEXT_COLUMNS } from "../schemas-src/routes/market-economics.ts";
import { TREND_WINDOW_DAYS } from "./route-limits.ts";
import { PRICE_REFERENCE_MODES } from "../schemas-src/market-sync.ts";
import {
  type WeightDelegatesRead,
  selectedMarketEconomicsStore,
} from "./market-economics-store.ts";

type Row = Record<string, unknown>;

const CHAIN_TEXT_COLUMNS = [
  "total_issuance",
  "total_stake",
  "block_emission",
  "tao_weight",
  "moving_alpha",
  "root_basket_nav",
  "bag_index",
  "stake_index",
  "network_registration_cost",
  "network_min_lock_cost",
  "network_last_lock_cost",
  "network_lock_reduction_interval",
  "tao_flow_cutoff",
  "flow_norm_exponent",
  "flow_ema_smoothing_factor",
  "emission_bar_rank",
  "subnet_emission_weights_rate_limit",
  "tao_in_refund_deployment_block",
  "basket_trade_max_slippage_bps",
  "basket_trade_refill_blocks",
  "next_subnet_lease_id",
] as const;

/** An integer or exact decimal as the database printed it, or null. */
function decimal(value: unknown): string | null {
  return typeof value === "string" && /^-?[0-9]+(\.[0-9]+)?$/.test(value)
    ? value
    : null;
}

function integer(value: unknown, max = Number.MAX_SAFE_INTEGER): number | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= max
    ? parsed
    : null;
}

const flag = (value: unknown) => (typeof value === "boolean" ? value : null);

/** The sample's block and capture time, or null for a row that has neither. */
function stamp(row: Row): Row | null {
  const block = integer(row.block_number);
  const ms = integer(row.observed_at_ms);
  if (block === null || ms === null) return null;
  return { block_number: block, observed_at: new Date(ms).toISOString() };
}

function poolSample(row: Row): Row | null {
  const head = stamp(row);
  if (!head) return null;
  const sample: Row = { ...head };
  for (const column of POOL_TEXT_COLUMNS) sample[column] = decimal(row[column]);
  sample.fee_rate = integer(row.fee_rate, 65535);
  sample.gamma_enabled = flag(row.gamma_enabled);
  sample.gamma_whitelisted = flag(row.gamma_whitelisted);
  return sample;
}

function chainSample(row: Row): Row | null {
  const head = stamp(row);
  if (!head) return null;
  const sample: Row = { ...head, spec_version: integer(row.spec_version) };
  for (const column of CHAIN_TEXT_COLUMNS)
    sample[column] = decimal(row[column]);
  sample.basket_trading_enabled = flag(row.basket_trading_enabled);
  const mode = row.basket_trade_price_reference_mode;
  sample.basket_trade_price_reference_mode =
    PRICE_REFERENCE_MODES.find((known) => known === mode) ?? null;
  return sample;
}

const kept = (row: Row | null): row is Row => row !== null;

function sampled(history: Row[], window: string) {
  const hourly = window === "7d";
  const expected = TREND_WINDOW_DAYS[window]! * (hourly ? 24 : 1);
  return {
    schema_version: 1,
    window,
    resolution: hourly ? "300_blocks" : "utc_day",
    captured_from: history.at(-1)?.observed_at ?? null,
    captured_to: history[0]?.observed_at ?? null,
    point_count: history.length,
    window_truncated: history.length ? history.length < expected : null,
    latest: history[0] ?? null,
    history,
  };
}

export function buildSubnetPool(
  rows: readonly Row[] | null,
  netuid: number,
  window = "7d",
) {
  const history = (rows ?? []).map(poolSample).filter(kept);
  return { netuid, ...sampled(history, window) };
}

export function buildChainEconomics(
  rows: readonly Row[] | null,
  window = "7d",
) {
  return sampled((rows ?? []).map(chainSample).filter(kept), window);
}

export function buildSubnetWeightDelegates(
  read: WeightDelegatesRead | null,
  netuid: number,
) {
  const observation = read?.observation ?? null;
  const delegates = observation
    ? read!.rows
        .map((row): Row | null => {
          const mechanism = integer(row.mechanism, 255);
          const since = integer(row.since_block);
          if (
            mechanism === null ||
            since === null ||
            typeof row.hotkey !== "string" ||
            typeof row.delegate !== "string"
          )
            return null;
          return {
            mechanism,
            hotkey: row.hotkey,
            delegate: row.delegate,
            since_block: since,
          };
        })
        .filter(kept)
    : [];
  return {
    schema_version: 1,
    netuid,
    observed_block: observation?.block ?? null,
    captured_at:
      observation && observation.observed_at_ms > 0
        ? new Date(observation.observed_at_ms).toISOString()
        : null,
    delegate_count: observation ? delegates.length : null,
    delegates,
  };
}

/** Runs one store read, or null for no store and a failed read alike: a
 * caller cannot act differently on the two, and an error body would turn a
 * degraded tier into a hard failure. */
async function read<T>(
  env: unknown,
  run: (
    store: NonNullable<ReturnType<typeof selectedMarketEconomicsStore>>,
  ) => Promise<T>,
): Promise<T | null> {
  const store = selectedMarketEconomicsStore(env);
  if (!store) return null;
  try {
    return await run(store);
  } catch (error) {
    console.error("market economics store read failed:", error);
    return null;
  }
}

export const loadSubnetPool = (env: unknown, netuid: number, window = "7d") =>
  read(env, (store) => store.pool(netuid, window));

export const loadChainEconomics = (env: unknown, window = "7d") =>
  read(env, (store) => store.chain(window));

export const loadSubnetWeightDelegates = (env: unknown, netuid: number) =>
  read(env, (store) => store.weightDelegates(netuid));
