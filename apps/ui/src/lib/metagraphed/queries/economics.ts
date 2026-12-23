/** Per-subnet economics, emission movers and registry domains. */
import { queryOptions } from "@tanstack/react-query";
import { apiFetch, type ApiResult, type QueryParams } from "../client";
import { isUsableTimestamp } from "../format";
import type {
  Domain,
  DomainConcentration,
  SubnetEconomics,
  SubnetMovers,
  SubnetMover,
} from "../types";
import {
  STALE_MED,
  coerceFiniteNumber,
  metagraphedQueryKey as k,
  optionalNumber,
  booleanValue,
  isRecord,
  optionalString,
  firstString,
  firstFiniteNumber,
} from "./shared";

function normalizeEconomicsSubnets(value: unknown): SubnetEconomics[] {
  if (!Array.isArray(value)) return [];

  return value.flatMap((item) => {
    if (!isRecord(item)) return [];

    const netuid = optionalNumber(item.netuid);
    if (netuid == null) return [];

    return [
      {
        ...item,
        netuid,
        name: optionalString(item.name),
        slug: optionalString(item.slug),
        emission_share: optionalNumber(item.emission_share),
        alpha_price_tao: optionalNumber(item.alpha_price_tao),
        validator_count: optionalNumber(item.validator_count),
        max_validators: optionalNumber(item.max_validators),
        miner_count: optionalNumber(item.miner_count),
        max_uids: optionalNumber(item.max_uids),
        // ALPHA, not TAO. /api/v1/economics serves `total_stake_alpha` and
        // has no `total_stake_tao` at all -- 0 of 129 rows carried one when
        // this was checked against production (2026-08-23), so the old
        // mapping resolved to undefined on every subnet and every reader of
        // it rendered a dash. There is no honest conversion to add here: the
        // TAO value of a subnet's alpha stake needs that subnet's price, and
        // multiplying it in silently would publish a derived number as a
        // measured one.
        total_stake_alpha: optionalNumber(item.total_stake_alpha),
        max_stake_tao: optionalNumber(item.max_stake_tao),
        subnet_volume_tao: optionalNumber(item.subnet_volume_tao),
        registration_cost_tao: optionalNumber(item.registration_cost_tao),
        alpha_market_cap_tao: optionalNumber(item.alpha_market_cap_tao),
        alpha_fdv_tao: optionalNumber(item.alpha_fdv_tao),
        registration_allowed: booleanValue(item.registration_allowed),
        staker_yield_bps: optionalNumber(item.staker_yield_bps),
      } satisfies SubnetEconomics,
    ];
  });
}

// #1112: per-subnet on-chain economics. One artifact carries all subnets, so
// fetch once (shared cache) and the consumer finds its netuid.
/** The three fields a composition or a name lookup needs from an economics row. */
const ECONOMICS_IDENTITY_FIELDS = ["netuid", "name", "emission_share"] as const;

const ECONOMICS_DIRECTORY_FIELDS = [
  "netuid",
  "name",
  "emission_share",
  "total_stake_alpha",
  "alpha_price_tao",
  "alpha_price_change_1h",
  "alpha_price_change_1d",
  "alpha_price_change_7d",
  "alpha_price_change_1m",
  "alpha_market_cap_tao",
  "validator_count",
  "miner_count",
  "subnet_volume_tao",
] as const;

const ECONOMICS_DETAIL_FIELDS = [
  "netuid",
  "name",
  "emission_share",
  "total_stake_alpha",
  "alpha_price_tao",
  "max_uids",
  "miner_count",
  "validator_count",
  "registration_allowed",
  "owner_coldkey",
  "owner_hotkey",
  "first_emission_block",
  "staker_yield_bps",
] as const;

type EconomicsFields = "all" | "detail" | "directory" | "identity";

const ECONOMICS_FIELDS: Record<Exclude<EconomicsFields, "all">, readonly string[]> = {
  detail: ECONOMICS_DETAIL_FIELDS,
  directory: ECONOMICS_DIRECTORY_FIELDS,
  identity: ECONOMICS_IDENTITY_FIELDS,
};

/**
 * @param fields `"all"` for the full row or a named route projection. Named
 * projections are sent to the API, not merely removed after download.
 *
 * The response is 129 rows of ~45 fields, and a page that only composes
 * emission share inlines the whole thing as SSR dehydration -- 176 KB of the
 * home page's 211 KiB for three fields per row (#11618). Same reasoning and
 * same shape as `validatorsQuery`'s `subnets` / `identity` flags; it is part
 * of the query KEY so two callers asking for different shapes cannot share a
 * cache entry and read rows that are missing a field.
 */
/** How many subnets the chain holds against how many it allows. */
export interface SubnetCapacity {
  active: number;
  limit: number;
}

/**
 * The economics capture's registration capacity: the chain's stored
 * `SubnetLimit` and the count of active subnets, both read at one block. Null
 * unless both are whole numbers and the limit is positive -- an unset limit is
 * not a limit of zero, and "141 / 0" would say the chain is over capacity.
 */
export function subnetCapacity(chainState: unknown): SubnetCapacity | null {
  if (!isRecord(chainState)) return null;
  const { active_subnets: active, subnet_limit: limit } = chainState;
  if (!Number.isSafeInteger(active) || !Number.isSafeInteger(limit)) return null;
  if ((active as number) < 0 || (limit as number) <= 0) return null;
  return { active: active as number, limit: limit as number };
}

/** Network figures ride alongside the projected rows. The market index and
 * the economics capture have independent observation times. */
interface EconomicsEnvelope {
  chain_state?: unknown;
  summary?: unknown;
  tao_usd?: unknown;
  subnets?: unknown;
  captured_at?: unknown;
}

function networkFigures(data: EconomicsEnvelope) {
  const state = isRecord(data?.chain_state) ? data.chain_state : {};
  const summary = isRecord(data?.summary) ? data.summary : {};
  const market = isRecord(data?.tao_usd) ? data.tao_usd : {};
  const issued = coerceFiniteNumber(state.total_issuance_tao);
  const root = coerceFiniteNumber(summary.total_root_value_tao);
  const price = coerceFiniteNumber(market.usd_per_tao);
  const observed = optionalString(market.observed_at);
  return {
    issued: issued !== undefined && issued > 0 ? issued : null,
    rootStake: root !== undefined && root >= 0 ? root : null,
    price: price !== undefined && price > 0 ? price : null,
    priceAt: isUsableTimestamp(observed) ? observed : null,
  };
}

export const economicsQuery = ({ fields = "all" }: { fields?: EconomicsFields } = {}) =>
  queryOptions({
    queryKey: k("economics", fields),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<EconomicsEnvelope>("/api/v1/economics", {
        params: fields === "all" ? undefined : { fields: ECONOMICS_FIELDS[fields].join(",") },
        signal,
      });
      const rows = normalizeEconomicsSubnets(res.data?.subnets);
      const capturedAt = optionalString(res.data?.captured_at);
      return {
        data:
          fields === "all"
            ? rows
            : rows.map((row) =>
                Object.fromEntries(ECONOMICS_FIELDS[fields].map((field) => [field, row[field]])),
              ),
        capacity: subnetCapacity(res.data?.chain_state),
        figures: networkFigures(res.data),
        capturedAt: isUsableTimestamp(capturedAt) ? capturedAt : null,
        meta: res.meta,
        url: res.url,
      } as ApiResult<SubnetEconomics[]> & {
        capacity: SubnetCapacity | null;
        figures: ReturnType<typeof networkFigures>;
        capturedAt: string | null;
      };
    },
    staleTime: STALE_MED,
  });

// #1111: registry leaderboards — live, store-computed boards. Six operational
// (healthiest, fastest-rpc, most-complete, most-enriched, fastest-growing,
// most-reliable) and four economic-opportunity (open-slots,
// cheapest-registration, highest-emission, validator-headroom). One artifact
// carries all boards; the homepage discovery module renders the top rows of a
// subset, and /leaderboards surfaces them all (#6995).
function normalizeSubnetMover(raw: unknown): SubnetMover | null {
  if (!isRecord(raw)) return null;
  const netuid = coerceFiniteNumber(raw.netuid);
  if (netuid == null) return null;
  return {
    netuid,
    stake_start_alpha: coerceFiniteNumber(raw.stake_start_alpha) ?? 0,
    stake_end_alpha: coerceFiniteNumber(raw.stake_end_alpha) ?? 0,
    stake_delta_alpha: coerceFiniteNumber(raw.stake_delta_alpha) ?? 0,
    stake_pct_change: coerceFiniteNumber(raw.stake_pct_change) ?? null,
    stake_share_pct: coerceFiniteNumber(raw.stake_share_pct) ?? null,
    emission_start_alpha: coerceFiniteNumber(raw.emission_start_alpha) ?? 0,
    emission_end_alpha: coerceFiniteNumber(raw.emission_end_alpha) ?? 0,
    emission_delta_alpha: coerceFiniteNumber(raw.emission_delta_alpha) ?? 0,
    // `?? null`, not `?? 0`: a subnet with no emission at the start of the
    // window has no percentage change, and zero would read as "unchanged".
    emission_pct_change: coerceFiniteNumber(raw.emission_pct_change) ?? null,
    emission_share_pct: coerceFiniteNumber(raw.emission_share_pct) ?? null,
    validators_start: coerceFiniteNumber(raw.validators_start) ?? 0,
    validators_end: coerceFiniteNumber(raw.validators_end) ?? 0,
    validators_delta: coerceFiniteNumber(raw.validators_delta) ?? 0,
    neurons_start: coerceFiniteNumber(raw.neurons_start) ?? 0,
    neurons_end: coerceFiniteNumber(raw.neurons_end) ?? 0,
    neurons_delta: coerceFiniteNumber(raw.neurons_delta) ?? 0,
  };
}

// #3344: cross-subnet biggest-movers board from /api/v1/subnets/movers. Every
// numeric cell coerces defensively; a cold store or junk payload degrades to a
// schema-stable card (movers [], network null), never NaN.
export function normalizeSubnetMovers(raw: unknown): SubnetMovers {
  const d = isRecord(raw) ? raw : {};
  const movers = Array.isArray(d.movers)
    ? d.movers.flatMap((row) => {
        const normalized = normalizeSubnetMover(row);
        return normalized ? [normalized] : [];
      })
    : [];
  const net = isRecord(d.network) ? d.network : null;
  return {
    schema_version: firstFiniteNumber(d.schema_version) ?? 1,
    window: firstString(d.window) ?? "30d",
    start_date: firstString(d.start_date) ?? null,
    end_date: firstString(d.end_date) ?? null,
    covered_days: coerceFiniteNumber(d.covered_days) ?? null,
    requested_days: coerceFiniteNumber(d.requested_days) ?? null,
    window_truncated: d.window_truncated === true,
    sort: firstString(d.sort) ?? "stake",
    subnet_count: firstFiniteNumber(d.subnet_count) ?? movers.length,
    network: net
      ? {
          gainers: firstFiniteNumber(net.gainers) ?? 0,
          losers: firstFiniteNumber(net.losers) ?? 0,
          unchanged: firstFiniteNumber(net.unchanged) ?? 0,
        }
      : null,
    movers,
  };
}

export interface SubnetMoversParams extends QueryParams {
  window?: string;
  sort?: string;
  limit?: number;
}

export const subnetMoversQuery = (params: SubnetMoversParams = {}) =>
  queryOptions({
    queryKey: k(
      "subnet-movers",
      params.window ?? "30d",
      params.sort ?? "stake",
      params.limit ?? 20,
    ),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<Partial<SubnetMovers>>("/api/v1/subnets/movers", {
        params,
        signal,
      });
      return { data: normalizeSubnetMovers(res.data), meta: res.meta, url: res.url };
    },
    staleTime: STALE_MED,
  });

// #6996: per-domain rollup over the 14-tag capability taxonomy from
// /api/v1/domains — member subnets, total stake/emission, and within-domain
// emission concentration. Every numeric cell coerces defensively so a cold
// store never produces NaN in the UI.
function normalizeDomainConcentration(raw: unknown): DomainConcentration | undefined {
  if (!isRecord(raw)) return undefined;
  const num = (v: unknown) => coerceFiniteNumber(v) ?? undefined;
  return {
    holders: num(raw.holders),
    gini: num(raw.gini),
    hhi: num(raw.hhi),
    hhi_normalized: num(raw.hhi_normalized),
    nakamoto_coefficient: num(raw.nakamoto_coefficient),
    top_1pct_share: num(raw.top_1pct_share),
    top_5pct_share: num(raw.top_5pct_share),
    top_10pct_share: num(raw.top_10pct_share),
    top_20pct_share: num(raw.top_20pct_share),
    entropy: num(raw.entropy),
    entropy_normalized: num(raw.entropy_normalized),
  };
}

export function normalizeDomains(raw: unknown): Domain[] {
  const list = Array.isArray(raw)
    ? raw
    : isRecord(raw) && Array.isArray(raw.domains)
      ? raw.domains
      : [];
  return list.flatMap((row) => {
    if (!isRecord(row) || typeof row.domain !== "string") return [];
    const netuids = Array.isArray(row.netuids)
      ? row.netuids.filter((n): n is number => typeof n === "number" && Number.isFinite(n))
      : [];
    return [
      {
        domain: row.domain,
        subnet_count: coerceFiniteNumber(row.subnet_count) ?? netuids.length,
        netuids,
        total_stake_tao: coerceFiniteNumber(row.total_stake_tao) ?? undefined,
        total_emission_share: coerceFiniteNumber(row.total_emission_share) ?? undefined,
        emission_concentration: normalizeDomainConcentration(row.emission_concentration),
      },
    ];
  });
}

export const domainsQuery = () =>
  queryOptions({
    queryKey: k("domains"),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<{ domains?: unknown }>("/api/v1/domains", { signal });
      return { data: normalizeDomains(res.data?.domains), meta: res.meta, url: res.url };
    },
    staleTime: STALE_MED,
  });
