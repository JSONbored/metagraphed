// PostgreSQL implementation of the market economics store: market.pool_samples
// and market.chain_samples (migrations 0074 and 0078) through the `market`
// source, and state.mech_weight_delegates with its watermark through the
// `state` source. Each source's search_path is its schema, so the statements
// name the tables unqualified. Amounts cross as text: they exceed JavaScript's
// safe integers, and fixed-point values are exact decimals.

import type { MarketEconomicsStore } from "./market-economics-store.ts";
import { POOL_TEXT_COLUMNS } from "../schemas-src/routes/market-economics.ts";
import { encodeAccountId32 } from "./ss58.ts";

type Row = Record<string, unknown>;

interface ReadSource {
  read: {
    query<T = Row>(text: string, values?: unknown[]): Promise<T[]>;
  };
}

/** One sample an hour (300 blocks) for a week. */
export const MARKET_HISTORY_POINTS = 168;
const HOUR_BLOCKS = 300;
/** A mechanism's storage index is netuid + mechanism * 4096. */
const MECHANISM_STRIDE = 4096;

const MS =
  "(extract(epoch FROM observed_at) * 1000)::bigint::text AS observed_at_ms";

/** The newest sample of each hour across the week behind the newest one. */
function hourly(table: string, columns: string, where: string): string {
  const window = HOUR_BLOCKS * MARKET_HISTORY_POINTS;
  return (
    `SELECT ${columns} FROM (SELECT DISTINCT ON (block_number / ${HOUR_BLOCKS}) * ` +
    `FROM ${table} WHERE ${where} AND block_number > ` +
    `(SELECT max(block_number) FROM ${table} WHERE ${where}) - ${window} ` +
    `ORDER BY block_number / ${HOUR_BLOCKS} DESC, block_number DESC) s ` +
    `ORDER BY block_number DESC LIMIT ${MARKET_HISTORY_POINTS}`
  );
}

const POOL_COLUMNS = [
  "block_number::text AS block_number",
  MS,
  ...POOL_TEXT_COLUMNS.map((column) => `${column}::text AS ${column}`),
  "fee_rate",
  "gamma_enabled",
  "gamma_whitelisted",
].join(", ");

const CHAIN_COLUMNS = [
  "block_number::text AS block_number",
  MS,
  "spec_version",
  ...[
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
  ].map((column) => `${column}::text AS ${column}`),
  "basket_trading_enabled",
  "basket_trade_price_reference_mode",
].join(", ");

/** A key the table holds as 32 bytes (its CHECK), read back as hex. */
function ss58(hex: unknown): string | null {
  return encodeAccountId32(
    Uint8Array.from(String(hex).match(/../g)!, (b) => parseInt(b, 16)),
  );
}

export function createPgMarketEconomicsStore(
  market: ReadSource,
  state: ReadSource,
): MarketEconomicsStore {
  return Object.freeze({
    async pool(netuid: number) {
      if (!Number.isInteger(netuid) || netuid < 0 || netuid > 65535)
        throw new TypeError("Invalid market economics subnet identity");
      return market.read.query<Row>(
        hourly("pool_samples", POOL_COLUMNS, `netuid = ${netuid}`),
      );
    },

    async chain() {
      return market.read.query<Row>(
        hourly("chain_samples", CHAIN_COLUMNS, "TRUE"),
      );
    },

    async weightDelegates(netuid: number) {
      if (!Number.isInteger(netuid) || netuid < 0 || netuid >= MECHANISM_STRIDE)
        throw new TypeError("Invalid market economics subnet identity");
      const [mark] = await state.read.query<{ block: string; at: string }>(
        "SELECT block_number::text AS block, " +
          "(extract(epoch FROM observed_at) * 1000)::bigint::text AS at " +
          "FROM observations WHERE family = 'mech_weight_delegates'",
      );
      const rows = await state.read.query<Row>(
        `SELECT mechanism_index / ${MECHANISM_STRIDE} AS mechanism, ` +
          "encode(hotkey, 'hex') AS hotkey, encode(delegate, 'hex') AS delegate, " +
          "valid_from::text AS since_block FROM mech_weight_delegates " +
          `WHERE valid_to IS NULL AND mechanism_index % ${MECHANISM_STRIDE} = ? ` +
          "ORDER BY mechanism_index, mech_weight_delegates.hotkey",
        [netuid],
      );
      return {
        observation: mark
          ? { block: Number(mark.block), observed_at_ms: Number(mark.at) }
          : null,
        rows: rows.map((row) => ({
          ...row,
          hotkey: ss58(row.hotkey),
          delegate: ss58(row.delegate),
        })),
      };
    },
  });
}
