// The gamma, swap, alpha-asset, service and oracle store contracts answered
// from the typed tables of migration 0074 (ADR 0029 phase 4), in the row
// shapes the routes already read, so every REST, GraphQL and MCP surface over
// them keeps its contract unchanged.
//
// The typed tables are the only source: the chain-gamma lane writes the pool
// samples, gamma's state ranges and the oracle's anchor, the market build
// lane folds the oracle's feeds, and the market-sync walk backfills the pool
// samples. A family not observed yet answers as the routes' empty decline.

import type { GammaDepositsStore } from "./gamma-deposits-store.ts";
import type { SubnetAlphaAssetsStore } from "./subnet-alpha-assets-store.ts";
import type { SubnetGammaStore } from "./subnet-gamma-store.ts";
import type { SubnetServicesStore } from "./subnet-services-store.ts";
import type { SubnetSwapStore } from "./subnet-swap-store.ts";
import type { TaoUsdOracleStore } from "./tao-usd-oracle-store.ts";
import { encodeAccountId32 } from "./ss58.ts";

type Row = Record<string, unknown>;

interface ReadSource {
  read: {
    query<T = Row>(text: string, values?: unknown[]): Promise<T[]>;
  };
}

/** The routes' series caps, so a typed read stays as bounded as the
 * contracts the routes were written for. */
const SERIES_CAP = 1024;
const MS = (column: string) =>
  `(extract(epoch FROM ${column}) * 1000)::bigint::text`;

const GAMMA_COLUMNS =
  "gamma_enabled AS enabled, gamma_price::text AS price, NULL::text AS emission, " +
  "gamma_pending::text AS pending_emission, gamma_unconverted::text AS unconverted_emission, " +
  `gamma_whitelisted AS whitelisted, ${MS("observed_at")} AS captured_at`;

function netuidOrThrow(netuid: number): number {
  if (!Number.isInteger(netuid) || netuid < 0 || netuid > 65535)
    throw new TypeError("Invalid typed economics subnet identity");
  return netuid;
}

/** A stored public key as the API renders an account. */
function address(hex: unknown): string | null {
  if (typeof hex !== "string" || !/^[0-9a-f]{64}$/.test(hex)) return null;
  return encodeAccountId32(
    Uint8Array.from(hex.match(/../g)!, (b) => parseInt(b, 16)),
  );
}

/** When a `state` family was last observed whole, as epoch-ms text. */
async function observedMs(
  market: ReadSource,
  family: string,
): Promise<string | null> {
  const [row] = await market.read.query<{ at: string }>(
    `SELECT ${MS("observed_at")} AS at FROM state.observations WHERE family = ?`,
    [family],
  );
  return row?.at ?? null;
}

export function createTypedEconomicsStores(market: ReadSource) {
  const latestSample = async (netuid: number, columns: string) =>
    market.read.query(
      `SELECT ${columns} FROM pool_samples WHERE netuid = ? ` +
        "ORDER BY block_number DESC LIMIT 1",
      [netuidOrThrow(netuid)],
    );

  const gamma: SubnetGammaStore = Object.freeze({
    async latest(netuid: number) {
      return latestSample(netuid, GAMMA_COLUMNS);
    },
    async history(netuid: number) {
      return market.read.query(
        `SELECT ${GAMMA_COLUMNS} FROM pool_samples WHERE netuid = ? ` +
          "ORDER BY block_number DESC LIMIT ?",
        [netuidOrThrow(netuid), SERIES_CAP],
      );
    },
    async chain() {
      // The newest capture's subnets: a subnet gone from the chain is gone
      // from the answer.
      return market.read.query(
        `SELECT netuid, ${GAMMA_COLUMNS} FROM pool_samples WHERE block_number = ` +
          "(SELECT max(block_number) FROM pool_samples) ORDER BY netuid LIMIT ?",
        [SERIES_CAP],
      );
    },
    async enabled() {
      return market.read.query(
        `SELECT g.enabled, ${MS("o.observed_at")} AS captured_at ` +
          "FROM state.gamma_network g JOIN state.observations o " +
          "ON o.family = 'gamma_network' WHERE g.valid_to IS NULL",
      );
    },
  });

  const deposits: GammaDepositsStore = Object.freeze({
    async rows() {
      const captured = await observedMs(market, "gamma_deposits");
      if (captured === null) return [];
      // Each key's newest range: a current deposit, or one whose range
      // closed with nothing after it, which is a deposit closed at valid_to.
      const rows = await market.read.query<Row>(
        "SELECT * FROM (SELECT DISTINCT ON (netuid, hotkey) encode(coldkey, 'hex') AS coldkey, " +
          "encode(hotkey, 'hex') AS hotkey, netuid, balance::text AS balance, NULL::text AS spender, " +
          "daily_cap::text AS daily_cap, valid_to::text AS closed_at, balance AS amount " +
          "FROM state.gamma_deposits ORDER BY netuid, hotkey, valid_from DESC) d " +
          "ORDER BY amount DESC, coldkey, hotkey, netuid LIMIT ?",
        [SERIES_CAP],
      );
      return rows.map(({ amount: _amount, ...row }) => ({
        ...row,
        coldkey: address(row.coldkey),
        hotkey: address(row.hotkey),
        captured_at: captured,
      }));
    },
  });

  const services: SubnetServicesStore = Object.freeze({
    async rows(netuid: number) {
      netuidOrThrow(netuid);
      const captured = await observedMs(market, "subnet_services");
      if (captured === null) return [];
      // Ordered by the rendered hotkey, as the routes have always listed them.
      const rows = await market.read.query<Row>(
        "SELECT encode(hotkey, 'hex') AS hotkey, url AS service_url, NULL::text AS set_at " +
          "FROM state.subnet_services WHERE netuid = ? AND valid_to IS NULL",
        [netuid],
      );
      return (
        rows
          .map((row) => ({
            ...row,
            hotkey: address(row.hotkey),
            captured_at: captured,
          }))
          // A subnet's current rows hold each hotkey once.
          .sort((a, b) => (String(a.hotkey) < String(b.hotkey) ? -1 : 1))
      );
    },
    async observedAt() {
      return observedMs(market, "subnet_services");
    },
  });

  const swap: SubnetSwapStore = Object.freeze({
    async latest(netuid: number) {
      return latestSample(
        netuid,
        "balancer_tao::text AS tao_reservoir, balancer_alpha::text AS alpha_reservoir, " +
          "fee_rate, balancer_quote::text AS balancer_quote, " +
          `${MS("observed_at")} AS captured_at`,
      );
    },
  });

  const alphaAssets: SubnetAlphaAssetsStore = Object.freeze({
    async latest(netuid: number) {
      return latestSample(
        netuid,
        "alpha_issuance::text AS total_issuance, alpha_burned::text AS burned, " +
          `alpha_recycled::text AS recycled, ${MS("observed_at")} AS captured_at`,
      );
    },
  });

  const oracle: TaoUsdOracleStore = Object.freeze({
    async rows() {
      const [held] = await market.read.query<{
        oracle: string | null;
        captured_at: string | null;
      }>(
        `SELECT (SELECT encode(oracle, 'hex') FROM state.gamma_network WHERE valid_to IS NULL) ` +
          `AS oracle, (SELECT ${MS("updated_at")} FROM coverage WHERE family = 'tao_usd_feeds') ` +
          "AS captured_at",
      );
      const rows = await market.read.query<Row>(
        "SELECT f.fed_at::text AS block_number, (f.accepted / 1e9)::float8 AS usd_per_tao, " +
          `f.accepted::text AS price_raw, ${MS("b.produced_at")} AS observed_at ` +
          "FROM tao_usd_feeds f LEFT JOIN chain.blocks b ON b.network_id = 'finney' " +
          "AND b.block_number = f.fed_at WHERE f.accepted IS NOT NULL " +
          "ORDER BY f.fed_at DESC LIMIT ?",
        [SERIES_CAP],
      );
      const oracleAddress = address(held?.oracle);
      return rows.map((row) => ({
        ...row,
        oracle: oracleAddress,
        captured_at: held?.captured_at ?? null,
      }));
    },
  });

  return Object.freeze({
    gamma,
    deposits,
    services,
    swap,
    alphaAssets,
    oracle,
  });
}
