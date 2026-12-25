/** One account: balances, positions, keys, locks and activity. */
import { queryOptions, infiniteQueryOptions } from "@tanstack/react-query";
import { apiFetch, type ApiResult, type QueryParams } from "../client";
import { chainHistoryFetch } from "../chain-history-network";
import { isValidSs58, ss58PathSegment } from "../accounts";
import { isPoolCapital, poolValue } from "../validator-principal";
import type {
  AccountBalance,
  AccountBalances,
  AccountIdentity,
  AccountEvent,
  AccountEventsPage,
  AccountCounterparties,
  AccountFirstFunder,
  AccountFunding,
  AccountDelegationGraph,
  AccountDelegationSubnet,
  PendingChildObservation,
  PendingChildUpdate,
  AccountCounterparty,
  AccountStakeFlow,
  AccountStakeFlowSubnet,
  AccountPortfolio,
  AccountStakeBreakdown,
  AccountPosition,
  AccountPositions,
  AccountRegistration,
  AccountSummary,
  PortfolioConcentration,
  PortfolioPosition,
  Extrinsic,
  AccountAutostake,
  AccountBasketClaims,
  ApiSchema,
  AccountBaskets,
  AccountBasketPosition,
  AccountBalanceDay,
  AccountBalanceHistory,
  BalancePeriod,
  AccountGamma,
  AccountGammaDeposit,
  AccountGammaSpend,
} from "../types";
import { MAX_ACCOUNT_EVENTS, normalizeAccountEvents } from "./account-events";
import { normalizeExtrinsic } from "./extrinsics";
import { gammaSpend } from "./gamma";
import {
  STALE_SHORT,
  STALE_MED,
  coerceString,
  metagraphedQueryKey as k,
  booleanValue,
  isRecord,
  stringArray,
  firstString,
  firstFiniteNumber,
  nonNegativeInteger,
  capitalProvenance,
  unsignedText,
  type InfinitePage,
  getNextPageParam,
  validateFeedNextCursor,
} from "./shared";

const MAX_ACCOUNT_REGISTRATIONS = 100;
const MAX_ACCOUNT_POSITIONS = 256;

// Account explorer — cross-subnet activity for one hotkey/coldkey ss58. The
// /api/v1/accounts/{ss58} summary bundles the aggregate, registrations, and a
// recent-events sample (schema-stable zero for a cold/unknown account, never an
// error), so one query drives the whole detail page.
function normalizeAccountRegistration(raw: unknown): AccountRegistration | null {
  if (!isRecord(raw)) return null;
  const registration: AccountRegistration = {
    ...(raw as object),
    netuid: firstFiniteNumber(raw.netuid) ?? null,
    uid: firstFiniteNumber(raw.uid) ?? null,
    stake_tao: firstFiniteNumber(raw.stake_tao) ?? null,
    validator_permit: booleanValue(raw.validator_permit),
    active: booleanValue(raw.active),
  };
  return registration.netuid != null || registration.uid != null ? registration : null;
}

// One recorded neuron membership. The legacy stake field can be voting weight;
// neither a native-alpha principal nor a return denominator is established.
// Use an allowlist so legacy capital aliases cannot survive normalization.
export function normalizePortfolioPosition(raw: unknown): PortfolioPosition | null {
  if (!isRecord(raw)) return null;
  const netuid = firstFiniteNumber(raw.netuid);
  if (netuid == null) return null;
  const role = firstString(raw.role);
  return {
    netuid,
    uid: firstFiniteNumber(raw.uid) ?? null,
    role: role === "validator" || role === "miner" ? role : null,
    active: booleanValue(raw.active),
    stake_alpha: null,
    emission_alpha: firstFiniteNumber(raw.emission_alpha) ?? null,
    rank: firstFiniteNumber(raw.rank) ?? null,
    trust: firstFiniteNumber(raw.trust) ?? null,
    incentive: firstFiniteNumber(raw.incentive) ?? null,
    dividends: firstFiniteNumber(raw.dividends) ?? null,
    yield: null,
  };
}

// Capital concentration remains unavailable even in a finite legacy payload.
export function normalizePortfolioConcentration(_raw: unknown): PortfolioConcentration | null {
  return null;
}

export function normalizeAccountSummary(raw: unknown, ss58: string): AccountSummary {
  const d = isRecord(raw) ? raw : {};
  const eventKinds = Array.isArray(d.event_kinds)
    ? d.event_kinds
        .filter(isRecord)
        .map((kind) => ({
          kind: firstString(kind.kind) ?? "",
          count: firstFiniteNumber(kind.count) ?? 0,
        }))
        .filter((kind) => kind.kind)
    : [];
  return {
    ...(d as object),
    ss58: firstString(d.ss58) ?? ss58,
    event_count: firstFiniteNumber(d.event_count) ?? 0,
    subnet_count: firstFiniteNumber(d.subnet_count) ?? 0,
    first_block: firstFiniteNumber(d.first_block) ?? null,
    last_block: firstFiniteNumber(d.last_block) ?? null,
    first_seen_at: firstString(d.first_seen_at) ?? null,
    last_seen_at: firstString(d.last_seen_at) ?? null,
    event_kinds: eventKinds,
    registrations: Array.isArray(d.registrations)
      ? d.registrations.slice(0, MAX_ACCOUNT_REGISTRATIONS).flatMap((registration) => {
          const normalized = normalizeAccountRegistration(registration);
          return normalized ? [normalized] : [];
        })
      : [],
    recent_events: normalizeAccountEvents(d.recent_events),
  } as AccountSummary;
}

/** Cross-subnet activity summary for one account by ss58. */
export const accountQuery = (ss58: string) =>
  queryOptions({
    queryKey: k("account", ss58),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<unknown>(`/api/v1/accounts/${ss58PathSegment(ss58)}`, {
        signal,
      });
      return {
        data: normalizeAccountSummary(res.data, ss58),
        meta: res.meta,
        url: res.url,
      } as ApiResult<AccountSummary>;
    },
    staleTime: STALE_SHORT,
  });

/**
 * TAO balance (free + reserved) for one account, from the producer's newest
 * System.Account pass on mainnet. Separate from accountQuery so a slow or
 * failed read never blocks the rest of the entity page; balance_tao is null
 * when no value can be read.
 */
export const accountBalanceQuery = (ss58: string) =>
  queryOptions({
    queryKey: k("account-balance", ss58),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<unknown>(`/api/v1/accounts/${ss58PathSegment(ss58)}/balance`, {
        signal,
      });
      const d = isRecord(res.data) ? res.data : {};
      return {
        data: {
          ss58: firstString(d.ss58) ?? ss58,
          balance_tao: firstFiniteNumber(d.balance_tao) ?? null,
          free_tao: firstFiniteNumber(d.free_tao) ?? null,
          reserved_tao: firstFiniteNumber(d.reserved_tao) ?? null,
          frozen_tao: firstFiniteNumber(d.frozen_tao) ?? null,
          holds: Array.isArray(d.holds) ? d.holds : null,
          freezes: Array.isArray(d.freezes) ? d.freezes : null,
          queried_at: firstString(d.queried_at) ?? null,
        } as AccountBalance,
        meta: res.meta,
        url: res.url,
      } as ApiResult<AccountBalance>;
    },
    staleTime: STALE_SHORT,
  });

/** The most accounts one bulk balance read takes (the API's own bound). */
export const ACCOUNT_BALANCES_LIMIT = 25;

function accountBalances(raw: unknown): AccountBalances {
  const d = isRecord(raw) ? raw : {};
  const rows: unknown[] = Array.isArray(d.balances) ? d.balances : [];
  return {
    queried_at_block: nonNegativeInteger(d.queried_at_block),
    queried_at: firstString(d.queried_at) ?? null,
    balances: rows.flatMap((row) => {
      const ss58 = isRecord(row) ? firstString(row.ss58) : undefined;
      return ss58 && isRecord(row)
        ? [{ ss58, balance_tao: firstFiniteNumber(row.balance_tao) ?? null }]
        : [];
    }),
  };
}

/**
 * TAO balances of up to ACCOUNT_BALANCES_LIMIT accounts, all read at one
 * block. The API answers them from one statement, so the amounts can be
 * compared or added up, which separate reads a block apart cannot promise.
 */
export const accountBalancesQuery = (accounts: readonly string[]) =>
  queryOptions({
    queryKey: k("account-balances", accounts.join(",")),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<unknown>("/api/v1/accounts/balances", {
        signal,
        params: { accounts: accounts.join(",") },
      });
      return {
        data: accountBalances(res.data),
        meta: res.meta,
        url: res.url,
      } as ApiResult<AccountBalances>;
    },
    staleTime: STALE_SHORT,
  });

/**
 * Personal (coldkey) on-chain identity for one account (#4324/5.1), from
 * account_identity via Postgres, with a frozen fallback. has_identity is false
 * for the common case — most accounts never call set_identity — so every
 * field but `account`/`has_identity` stays null rather than erroring.
 */
export const accountIdentityQuery = (ss58: string) =>
  queryOptions({
    queryKey: k("account-identity", ss58),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<unknown>(`/api/v1/accounts/${ss58PathSegment(ss58)}/identity`, {
        signal,
      });
      const d = isRecord(res.data) ? res.data : {};
      return {
        data: {
          schema_version: firstFiniteNumber(d.schema_version) ?? 1,
          account: firstString(d.account) ?? ss58,
          has_identity: booleanValue(d.has_identity) ?? false,
          name: firstString(d.name) ?? null,
          url: firstString(d.url) ?? null,
          github: firstString(d.github) ?? null,
          image: firstString(d.image) ?? null,
          discord: firstString(d.discord) ?? null,
          description: firstString(d.description) ?? null,
          additional: firstString(d.additional) ?? null,
          storage_version: firstFiniteNumber(d.storage_version) ?? null,
          captured_at: firstString(d.captured_at) ?? null,
        } as AccountIdentity,
        meta: res.meta,
        url: res.url,
      } as ApiResult<AccountIdentity>;
    },
    staleTime: STALE_MED,
  });

export interface AccountEventsParams extends QueryParams {
  /** Filter to one event_kind (e.g. "StakeAdded"). */
  kind?: string;
  limit?: number;
  offset?: number;
}

async function fetchAccountEventsPage(
  ss58: string,
  params: AccountEventsParams,
  signal?: AbortSignal,
): Promise<ApiResult<AccountEventsPage>> {
  const res = await apiFetch<unknown>(`/api/v1/accounts/${ss58PathSegment(ss58)}/events`, {
    params,
    signal,
  });
  const d = isRecord(res.data) ? res.data : {};
  const events = normalizeAccountEvents(d.events, params.limit ?? MAX_ACCOUNT_EVENTS);
  return {
    data: {
      ss58: firstString(d.ss58) ?? ss58,
      event_count: firstFiniteNumber(d.event_count) ?? events.length,
      limit: firstFiniteNumber(d.limit) ?? null,
      offset: firstFiniteNumber(d.offset) ?? null,
      next_cursor: firstString(d.next_cursor) ?? null,
      events,
    },
    meta: res.meta,
    url: res.url,
  };
}

// #3340: fund-flow leaderboard — the addresses this account transacts with most
// (by volume), from the already-live /api/v1/accounts/{ss58}/counterparties
// (list mode). Structured-object response, so it mirrors accountSubnetsQuery's
// apiFetch + isRecord + per-row normalize shape (not a bare fetchList).
function normalizeCounterparty(raw: unknown): AccountCounterparty | null {
  if (!isRecord(raw)) return null;
  const address = firstString(raw.address);
  if (!address) return null;
  return {
    address,
    sent_tao: firstFiniteNumber(raw.sent_tao) ?? null,
    received_tao: firstFiniteNumber(raw.received_tao) ?? null,
    net_tao: firstFiniteNumber(raw.net_tao) ?? null,
    transfer_count: firstFiniteNumber(raw.transfer_count) ?? null,
    last_block: firstFiniteNumber(raw.last_block) ?? null,
  };
}

export const accountCounterpartiesQuery = (ss58: string) =>
  queryOptions({
    queryKey: k("account-counterparties", ss58),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<unknown>(
        `/api/v1/accounts/${ss58PathSegment(ss58)}/counterparties`,
        { signal },
      );
      const d = isRecord(res.data) ? res.data : {};
      const counterparties = Array.isArray(d.counterparties)
        ? d.counterparties.flatMap((row) => {
            const c = normalizeCounterparty(row);
            return c ? [c] : [];
          })
        : [];
      return {
        data: {
          ss58: firstString(d.ss58) ?? ss58,
          counterparty_count: firstFiniteNumber(d.counterparty_count) ?? counterparties.length,
          transfers_scanned: firstFiniteNumber(d.transfers_scanned) ?? null,
          scan_capped: booleanValue(d.scan_capped),
          total_sent_tao: firstFiniteNumber(d.total_sent_tao) ?? null,
          total_received_tao: firstFiniteNumber(d.total_received_tao) ?? null,
          counterparties,
        } as AccountCounterparties,
        meta: res.meta,
        url: res.url,
      } as ApiResult<AccountCounterparties>;
    },
    staleTime: STALE_MED,
  });

/** Who first sent an account TAO, and how many accounts it sent TAO to over
 * the last 30 days. */
export const accountFundingQuery = (ss58: string) =>
  queryOptions({
    queryKey: k("account-funding", ss58),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<unknown>(`/api/v1/accounts/${ss58PathSegment(ss58)}/funding`, {
        signal,
      });
      const d = isRecord(res.data) ? res.data : {};
      return {
        data: {
          first_funders: (Array.isArray(d.first_funders) ? d.first_funders : []).flatMap(
            (raw): AccountFirstFunder[] => {
              if (!isRecord(raw)) return [];
              const address = coerceString(raw.address);
              const block = firstFiniteNumber(raw.first_block);
              const url = coerceString(raw.source_url);
              return address && block !== undefined && url
                ? [{ address, first_block: block, source_url: url }]
                : [];
            },
          ),
          recipient_count: firstFiniteNumber(d.recipient_count) ?? null,
          recipients_capped: booleanValue(d.recipients_capped) ?? false,
          hub: booleanValue(d.hub) ?? null,
          coverage_limited: booleanValue(d.coverage_limited) ?? null,
        },
        meta: res.meta,
        url: res.url,
      } as ApiResult<AccountFunding>;
    },
    staleTime: STALE_MED,
  });

// #6723: live child/parent-hotkey delegation graph — the counterpart hotkeys
// this account delegates stake-weight to (children) or receives it from
// (parents), per subnet. Shared normalizer for both /accounts/{ss58}/children
// and /parents, which differ only in the per-entry counterpart field name
// ("child" vs "parent"). Preserves the backend's `subnets: null` tri-state (live
// RPC failed) distinctly from `subnets: []` (genuinely no delegations) so the UI
// can render "temporarily unavailable" separately from a cold wallet.
function normalizeDelegationSubnets(
  raw: unknown,
  counterpartKey: "child" | "parent",
): AccountDelegationSubnet[] | null {
  if (!Array.isArray(raw)) return null;
  return raw.flatMap((subnet) => {
    if (!isRecord(subnet)) return [];
    const netuid = firstFiniteNumber(subnet.netuid);
    if (netuid == null) return [];
    const entries = Array.isArray(subnet.entries)
      ? subnet.entries.flatMap((entry) => {
          if (!isRecord(entry)) return [];
          const counterpart = firstString(entry[counterpartKey]);
          if (!counterpart) return [];
          return [
            {
              counterpart,
              proportion: firstString(entry.proportion) ?? null,
              proportion_fraction: firstFiniteNumber(entry.proportion_fraction) ?? null,
            },
          ];
        })
      : [];
    // Drop a subnet that lost every entry to malformed rows — an empty
    // entries[] would render as a blank group with no edges.
    if (entries.length === 0) return [];
    return [{ netuid, entries }];
  });
}

// The first runtime with the pending child-key map. Which later runtimes it can
// read is the API's decision: it withholds the updates under one it has not
// reviewed, so a second list here would only hide them after each upgrade.
const PENDING_CHILD_FROM_SPEC = 506;

// A clear is an explicitly encoded empty vector. Never derive it by dropping
// malformed children or by counting the entries in the active graph.
function pendingChildObservation(data: Record<string, unknown>): PendingChildObservation | null {
  const { observation, pending_updates: updates } = data;
  if (!isRecord(observation) || !Array.isArray(updates)) return null;
  const { block_number, block_hash, spec_version, checked_netuids } = observation;
  const height = (n: unknown): n is number =>
    typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
  if (
    !height(block_number) ||
    typeof block_hash !== "string" ||
    !/^0x[0-9a-f]{64}$/i.test(block_hash) ||
    !height(spec_version) ||
    spec_version < PENDING_CHILD_FROM_SPEC ||
    !Array.isArray(checked_netuids) ||
    !checked_netuids.every((n) => height(n) && n > 0 && n <= 65535)
  )
    return null;
  const remaining = new Set(checked_netuids);
  if (remaining.size !== checked_netuids.length) return null;
  const rows: PendingChildUpdate[] = [];
  for (const update of updates) {
    if (!isRecord(update)) return null;
    const { netuid, kind, cool_down_block, entries } = update;
    if (
      !height(netuid) ||
      !remaining.delete(netuid) ||
      !height(cool_down_block) ||
      !Array.isArray(entries) ||
      entries.length > 5 ||
      (kind !== "clear" && kind !== "replace") ||
      (kind === "clear") !== (entries.length === 0)
    )
      return null;
    const children = normalizeDelegationSubnets([update], "child")?.[0]?.entries ?? [];
    if (
      children.length !== entries.length ||
      children.some((child) => !isValidSs58(child.counterpart))
    )
      return null;
    rows.push({ netuid, kind, cool_down_block, entries: children });
  }
  return { block_number, block_hash, spec_version, updates: rows };
}

function delegationGraphQuery(
  ss58: string,
  route: "children" | "parents",
  counterpartKey: "child" | "parent",
) {
  return queryOptions({
    queryKey: k(`account-${route}`, ss58),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<unknown>(`/api/v1/accounts/${ss58PathSegment(ss58)}/${route}`, {
        signal,
      });
      const d = isRecord(res.data) ? res.data : {};
      return {
        data: {
          account: firstString(d.account) ?? ss58,
          subnets: normalizeDelegationSubnets(d.subnets, counterpartKey),
          ...(route === "children" ? { pending: pendingChildObservation(d) } : {}),
          queried_at: firstString(d.queried_at) ?? null,
        } as AccountDelegationGraph,
        meta: res.meta,
        url: res.url,
      } as ApiResult<AccountDelegationGraph>;
    },
    staleTime: STALE_MED,
  });
}

export const accountChildrenQuery = (ss58: string) =>
  delegationGraphQuery(ss58, "children", "child");

export const accountParentsQuery = (ss58: string) =>
  delegationGraphQuery(ss58, "parents", "parent");

// #3341: per-account staking-behavior scorecard — net/gross flow, a direction
// label, concentration, and a per-subnet stake/unstake breakdown over a window,
// from the already-live /api/v1/accounts/{ss58}/stake-flow. Structured-object
// response, so it mirrors accountSubnetsQuery's apiFetch + isRecord + per-row
// normalize shape.
function normalizeStakeFlowSubnet(raw: unknown): AccountStakeFlowSubnet | null {
  if (!isRecord(raw)) return null;
  const netuid = firstFiniteNumber(raw.netuid);
  if (netuid == null) return null;
  return {
    netuid,
    staked_tao: firstFiniteNumber(raw.staked_tao) ?? null,
    unstaked_tao: firstFiniteNumber(raw.unstaked_tao) ?? null,
    net_flow_tao: firstFiniteNumber(raw.net_flow_tao) ?? null,
    gross_flow_tao: firstFiniteNumber(raw.gross_flow_tao) ?? null,
    flow_ratio: firstFiniteNumber(raw.flow_ratio) ?? null,
    direction: firstString(raw.direction) ?? null,
    stake_events: firstFiniteNumber(raw.stake_events) ?? null,
    unstake_events: firstFiniteNumber(raw.unstake_events) ?? null,
  };
}

export const accountStakeFlowQuery = (
  ss58: string,
  params?: { window?: "7d" | "30d" | "90d"; direction?: "in" | "out" },
) =>
  queryOptions({
    queryKey: k("account-stake-flow", ss58, params ?? {}),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<unknown>(`/api/v1/accounts/${ss58PathSegment(ss58)}/stake-flow`, {
        params,
        signal,
      });
      const d = isRecord(res.data) ? res.data : {};
      const subnets = Array.isArray(d.subnets)
        ? d.subnets.flatMap((row) => {
            const s = normalizeStakeFlowSubnet(row);
            return s ? [s] : [];
          })
        : [];
      return {
        data: {
          ss58: firstString(d.ss58) ?? ss58,
          window: firstString(d.window) ?? params?.window ?? "30d",
          total_staked_tao: firstFiniteNumber(d.total_staked_tao) ?? null,
          total_unstaked_tao: firstFiniteNumber(d.total_unstaked_tao) ?? null,
          net_flow_tao: firstFiniteNumber(d.net_flow_tao) ?? null,
          gross_flow_tao: firstFiniteNumber(d.gross_flow_tao) ?? null,
          direction: firstString(d.direction) ?? null,
          concentration: firstFiniteNumber(d.concentration) ?? null,
          dominant_netuid: firstFiniteNumber(d.dominant_netuid) ?? null,
          subnet_count: firstFiniteNumber(d.subnet_count) ?? subnets.length,
          subnets,
        } as AccountStakeFlow,
        meta: res.meta,
        url: res.url,
      } as ApiResult<AccountStakeFlow>;
    },
    staleTime: STALE_MED,
  });

/** Use the pool-backed breakdown as a whole; a malformed row cannot be omitted from it. */
export function normalizeAccountStakeBreakdown(
  source: unknown,
  raw: unknown,
): AccountStakeBreakdown | null {
  if (!isPoolCapital(source) || !isRecord(raw) || !Array.isArray(raw.subnets)) return null;
  const root = firstFiniteNumber(raw.root_stake_tao);
  if (root === undefined || root < 0) return null;
  const subnets: AccountStakeBreakdown["subnets"] = [];
  const seen = new Set<number>();
  for (const value of raw.subnets) {
    if (!isRecord(value)) return null;
    const netuid = firstFiniteNumber(value.netuid);
    const count = firstFiniteNumber(value.hotkey_count);
    const alpha = firstFiniteNumber(value.stake_alpha);
    if (
      netuid == null ||
      !Number.isSafeInteger(netuid) ||
      netuid <= 0 ||
      seen.has(netuid) ||
      count == null ||
      !Number.isSafeInteger(count) ||
      count <= 0 ||
      alpha === undefined ||
      alpha < 0
    ) {
      return null;
    }
    seen.add(netuid);
    const tao = firstFiniteNumber(value.stake_tao);
    const priced = tao !== undefined && tao >= 0;
    subnets.push({
      netuid,
      hotkey_count: count,
      stake_alpha: alpha,
      stake_tao: priced ? tao : null,
      priced_at: priced ? (firstString(value.priced_at) ?? null) : null,
    });
  }
  const alphaValue = firstFiniteNumber(raw.alpha_stake_tao);
  return {
    root_stake_tao: root,
    alpha_stake_tao:
      alphaValue !== undefined &&
      alphaValue >= 0 &&
      subnets.every(({ stake_tao }) => stake_tao !== null)
        ? alphaValue
        : null,
    subnets: subnets.sort((a, b) => a.netuid - b.netuid),
  };
}

export const accountPortfolioQuery = (ss58: string) =>
  queryOptions({
    queryKey: k("account-portfolio", ss58),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<unknown>(`/api/v1/accounts/${ss58PathSegment(ss58)}/portfolio`, {
        signal,
      });
      const d = isRecord(res.data) ? res.data : {};
      const positions = Array.isArray(d.positions)
        ? d.positions
            .flatMap((position) => {
              const normalized = normalizePortfolioPosition(position);
              return normalized ? [normalized] : [];
            })
            .sort((a, b) => a.netuid - b.netuid || (a.uid ?? -1) - (b.uid ?? -1))
            .slice(0, MAX_ACCOUNT_POSITIONS)
        : [];
      return {
        data: {
          ss58: firstString(d.ss58) ?? ss58,
          captured_at: firstString(d.captured_at) ?? null,
          subnet_count: firstFiniteNumber(d.subnet_count) ?? null,
          position_count: firstFiniteNumber(d.position_count) ?? null,
          validator_count: firstFiniteNumber(d.validator_count) ?? null,
          miner_count: firstFiniteNumber(d.miner_count) ?? null,
          // The address's own stake as a staking account, from a stake-pools
          // response alone; any other source carries no capital to show.
          total_stake_tao: poolValue(d.capital_source, d.total_stake_tao),
          stake_breakdown: normalizeAccountStakeBreakdown(d.capital_source, d.stake_breakdown),
          stake_captured_at: isPoolCapital(d.capital_source)
            ? (firstString(d.stake_captured_at) ?? null)
            : null,
          total_emission_tao: firstFiniteNumber(d.total_emission_tao) ?? null,
          overall_yield: poolValue(d.capital_source, d.overall_yield),
          ...capitalProvenance(d),
          stake_concentration: normalizePortfolioConcentration(d.stake_concentration),
          positions,
        } as AccountPortfolio,
        meta: res.meta,
        url: res.url,
      } as ApiResult<AccountPortfolio>;
    },
    staleTime: STALE_MED,
  });

export function normalizeAccountPosition(raw: unknown): AccountPosition | null {
  if (!isRecord(raw)) return null;
  const hotkey = firstString(raw.hotkey);
  const netuid = firstFiniteNumber(raw.netuid);
  if (!hotkey || netuid == null || !Number.isSafeInteger(netuid) || netuid < 0) return null;
  return {
    hotkey,
    netuid,
    // Legacy values can be fractions of voting weight. The wire response
    // does not identify an authoritative token quantity or ownership basis.
    share_fraction: null,
    stake_tao: null,
  };
}

/**
 * #5233: the coldkey-scoped counterpart to accountPortfolioQuery. NOT a live
 * query -- see AccountPositions' own doc comment (types.ts) for the
 * snapshot + coverage caveats. This response supports recorded relationships
 * and clocks, not token quantities, ownership shares or an unstake Max.
 */
export const accountPositionsQuery = (ss58: string) =>
  queryOptions({
    queryKey: k("account-positions", ss58),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<unknown>(`/api/v1/accounts/${ss58PathSegment(ss58)}/positions`, {
        signal,
      });
      const d = isRecord(res.data) ? res.data : {};
      const positions = Array.isArray(d.positions)
        ? d.positions.slice(0, MAX_ACCOUNT_POSITIONS).flatMap((position) => {
            const normalized = normalizeAccountPosition(position);
            return normalized ? [normalized] : [];
          })
        : [];
      const count = firstFiniteNumber(d.position_count);
      const incomplete =
        !Array.isArray(d.positions) ||
        d.positions.length > MAX_ACCOUNT_POSITIONS ||
        positions.length !== d.positions.length ||
        count == null ||
        count !== positions.length ||
        (d.degraded != null && !isRecord(d.degraded));
      const sourceDegraded = isRecord(d.degraded) ? d.degraded : null;
      return {
        data: {
          ss58: firstString(d.ss58) ?? ss58,
          captured_at: firstString(d.captured_at) ?? null,
          position_count: count != null && Number.isSafeInteger(count) && count >= 0 ? count : null,
          total_stake_alpha: null,
          positions,
          ...(sourceDegraded || incomplete
            ? {
                degraded: {
                  reason: firstString(sourceDegraded?.reason) ?? "positions_response_incomplete",
                  snapshot_captured_at: firstString(sourceDegraded?.snapshot_captured_at) ?? null,
                  latest_stake_event_at: firstString(sourceDegraded?.latest_stake_event_at) ?? null,
                },
              }
            : {}),
        } as AccountPositions,
        meta: res.meta,
        url: res.url,
      } as ApiResult<AccountPositions>;
    },
    staleTime: STALE_MED,
  });

/**
 * One account's Root basket claims (#12024), from `/root-claim`'s
 * `basket_claims`. Its legacy v440 fields (claim type, per-subnet rates) are
 * not read: Root Reborn retired that storage, and a fallback to it would show
 * accounting no claim uses. Null is the server's decline (no event store
 * bound, or a failed read); an empty list is a measurement since
 * `covered_since`.
 */
export const accountBasketClaimsQuery = (ss58: string) =>
  queryOptions({
    queryKey: k("account-basket-claims", ss58),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<Record<string, unknown>>(
        `/api/v1/accounts/${ss58PathSegment(ss58)}/root-claim`,
        { signal },
      );
      const block = isRecord(res.data) ? res.data.basket_claims : null;
      const data: AccountBasketClaims | null = isRecord(block)
        ? {
            claims: normalizeAccountEvents(block.claims),
            covered_since: firstString(block.covered_since) ?? null,
          }
        : null;
      return { data, meta: res.meta, url: res.url } as ApiResult<AccountBasketClaims | null>;
    },
    staleTime: STALE_MED,
  });

/**
 * One account's autostake (`/accounts/{ss58}/autostake`). A declined read
 * keeps its null counts, so the card can tell "not read yet" from "none set".
 */
export const accountAutostakeQuery = (ss58: string) =>
  queryOptions({
    queryKey: k("account-autostake", ss58),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<Record<string, unknown>>(
        `/api/v1/accounts/${ss58PathSegment(ss58)}/autostake`,
        { signal },
      );
      const d = isRecord(res.data) ? res.data : {};
      const count = (value: unknown) =>
        typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
      const destinations: AccountAutostake["destinations"] = [];
      for (const raw of Array.isArray(d.destinations) ? d.destinations : []) {
        if (!isRecord(raw) || typeof raw.hotkey !== "string") continue;
        const netuid = count(raw.netuid);
        if (netuid !== null) destinations.push({ netuid, hotkey: raw.hotkey });
      }
      const incoming: AccountAutostake["incoming"] = [];
      for (const raw of Array.isArray(d.incoming) ? d.incoming : []) {
        if (!isRecord(raw)) continue;
        const netuid = count(raw.netuid);
        const sources = stringArray(raw.coldkeys) ?? [];
        if (netuid === null) continue;
        incoming.push({
          netuid,
          sources,
          source_count: count(raw.coldkey_count) ?? sources.length,
        });
      }
      const history = isRecord(d.history)
        ? {
            events: normalizeAccountEvents(d.history.events),
            covered_since: firstString(d.history.covered_since) ?? null,
          }
        : null;
      const data: AccountAutostake = {
        observed_block: count(d.observed_block),
        destination_count: count(d.destination_count),
        destinations,
        incoming_count: count(d.incoming_count),
        incoming,
        history,
      };
      return { data, meta: res.meta, url: res.url } as ApiResult<AccountAutostake>;
    },
    staleTime: STALE_MED,
  });

/** One account's gamma deposits and spend totals. */
export const accountGammaQuery = (ss58: string) =>
  queryOptions({
    queryKey: k("account-gamma", ss58),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<Record<string, unknown>>(
        `/api/v1/accounts/${encodeURIComponent(ss58)}/gamma`,
        { signal },
      );
      const d = isRecord(res.data) ? res.data : {};
      const deposits = (Array.isArray(d.deposits) ? d.deposits : [])
        .map((raw): AccountGammaDeposit | null => {
          if (!isRecord(raw)) return null;
          const netuid = nonNegativeInteger(raw.netuid);
          const hotkey = coerceString(raw.hotkey);
          const coldkey = coerceString(raw.coldkey);
          const balance = unsignedText(raw.balance);
          const sinceBlock = nonNegativeInteger(raw.since_block);
          if (netuid === null || netuid > 65_535 || !hotkey || !coldkey || balance === null)
            return null;
          if (sinceBlock === null) return null;
          return {
            netuid,
            hotkey,
            coldkey,
            balance,
            daily_cap: unsignedText(raw.daily_cap),
            since_block: sinceBlock,
            is_owner: raw.is_owner === true,
            is_hotkey: raw.is_hotkey === true,
          };
        })
        .filter((row): row is AccountGammaDeposit => row !== null);
      const spends = (Array.isArray(d.spends) ? d.spends : [])
        .map((raw): AccountGammaSpend | null => {
          const spend = gammaSpend(raw);
          if (!spend || !isRecord(raw)) return null;
          return {
            ...spend,
            is_spender: raw.is_spender === true,
            is_service: raw.is_service === true,
          };
        })
        .filter((row): row is AccountGammaSpend => row !== null);
      return {
        data: {
          deposits_observed_block: nonNegativeInteger(d.deposits_observed_block),
          spends_observed_block: nonNegativeInteger(d.spends_observed_block),
          captured_at: coerceString(d.captured_at) ?? null,
          deposited: unsignedText(d.deposited, 128),
          spent: unsignedText(d.spent, 128),
          received: unsignedText(d.received, 128),
          deposits,
          spends,
        },
        meta: res.meta,
        url: res.url,
      } as ApiResult<AccountGamma>;
    },
    staleTime: STALE_MED,
  });

function balanceDate(value: unknown): string | null {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(value);
  if (!Number.isFinite(date.valueOf())) return null;
  return date.toISOString().slice(0, 10) === value ? value : null;
}

function genesisObservation(raw: unknown): raw is NonNullable<AccountBalanceHistory["genesis"]> {
  if (
    !isRecord(raw) ||
    raw.block_number !== 0 ||
    raw.block_hash !== "0x2f0555cc76fc2840a25a6ea3b9637146806f1f44b090c175ffde2a7e5ab36c03"
  ) {
    return false;
  }
  const b = raw.balance;
  if (b === null) return true;
  if (!isRecord(b)) return false;
  const free = unsignedText(b.free_rao);
  const reserved = unsignedText(b.reserved_rao);
  return (
    free !== null &&
    reserved !== null &&
    unsignedText(b.misc_frozen_rao) !== null &&
    unsignedText(b.fee_frozen_rao) !== null &&
    b.total_rao === String(BigInt(free) + BigInt(reserved))
  );
}

function balanceObservation(raw: unknown): raw is AccountBalanceDay {
  if (!isRecord(raw) || !balanceDate(raw.day) || !balanceDate(raw.source_day)) return false;
  if (typeof raw.carried !== "boolean" || !Number.isSafeInteger(raw.block_number)) return false;
  const legacy = raw.frozen_rao === null;
  if (legacy) {
    if (
      Number(raw.block_number) < 1 ||
      Number(raw.block_number) >= 3_014_340 ||
      raw.frozen_tao !== null ||
      unsignedText(raw.misc_frozen_rao) === null ||
      unsignedText(raw.fee_frozen_rao) === null
    )
      return false;
  } else if (raw.misc_frozen_rao != null || raw.fee_frozen_rao != null) {
    return false;
  }
  for (const name of ["free", "reserved", "frozen", "total"]) {
    if (legacy && name === "frozen") continue;
    const rao = raw[`${name}_rao`];
    const tao = raw[`${name}_tao`];
    if (typeof rao !== "string" || !/^\d{1,40}$/.test(rao)) return false;
    if (typeof tao !== "number" || !Number.isFinite(tao) || tao < 0) return false;
  }
  const total = BigInt(String(raw.free_rao)) + BigInt(String(raw.reserved_rao));
  return Number(raw.block_number) >= 0 && total === BigInt(String(raw.total_rao));
}

/** A bad row leaves an unknown interval. Dropping it would connect two
 * unrelated balances in the step chart. */
export function normalizeBalancePage(
  input: unknown,
  ss58: string,
  window: BalancePeriod,
  before?: string,
): AccountBalanceHistory {
  const d = isRecord(input) ? input : {};
  const since = balanceDate(d.since);
  const through = balanceDate(d.through);
  const next = balanceDate(d.next_before);
  const first = balanceDate(d.account_first_day);
  const last = balanceDate(d.account_last_day);
  const start = balanceDate(d.captured_from);
  const rows = Array.isArray(d.points) ? d.points : [];
  const points = rows.filter(balanceObservation);
  const valid =
    !d.degraded &&
    d.ss58 === ss58 &&
    d.window === window &&
    since &&
    through &&
    since <= through &&
    Date.parse(through) - Date.parse(since) <= Number.parseInt(window, 10) * 86_400_000 &&
    (!before || Date.parse(through) + 86_400_000 === Date.parse(before)) &&
    (d.next_before === null || (next && next <= since && (!before || next < before))) &&
    (first && first < since ? next && next > first : !next) &&
    Array.isArray(d.points) &&
    points.length === rows.length &&
    d.point_count === points.length &&
    points.every(
      (row, index) =>
        row.day >= since &&
        row.day <= through &&
        (index === 0 || row.day > points[index - 1].day) &&
        (row.carried
          ? index === 0 && row.day === since && row.source_day < since
          : row.day === row.source_day),
    );
  return {
    window,
    since,
    through,
    next_before: valid ? next : null,
    account_first_day: first,
    account_last_day: last,
    captured_from: start,
    ...(valid && genesisObservation(d.genesis) ? { genesis: d.genesis } : {}),
    window_truncated: typeof d.window_truncated === "boolean" ? d.window_truncated : null,
    degraded: !valid,
    points: valid ? points : [],
  };
}

export const accountBalanceHistoryQuery = (ss58: string, window: BalancePeriod, before?: string) =>
  queryOptions({
    queryKey: k("account-balance-history", ss58, window, before ?? null),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<Record<string, unknown>>(
        `/api/v1/accounts/${encodeURIComponent(ss58)}/balance/history`,
        { signal, params: { window: window === "90d" ? undefined : window, before } },
      );
      return {
        data: normalizeBalancePage(res.data, ss58, window, before),
        meta: res.meta,
        url: res.url,
      } as ApiResult<AccountBalanceHistory>;
    },
    staleTime: STALE_MED,
  });

/** Signed calls have their own cursor and include calls without an attributed account event. */
export const accountExtrinsicsInfiniteQuery = (ss58: string, limit: number) =>
  infiniteQueryOptions({
    queryKey: k("account-extrinsics-infinite", ss58, limit),
    initialPageParam: "",
    queryFn: async ({ pageParam, signal }): Promise<InfinitePage<Extrinsic>> => {
      const params = pageParam ? { limit, cursor: pageParam } : { limit };
      const res = await chainHistoryFetch<unknown>(
        `/api/v1/accounts/${ss58PathSegment(ss58)}/extrinsics`,
        { params, signal },
      );
      const body = isRecord(res.data) ? res.data : {};
      const rows = Array.isArray(body.extrinsics) ? body.extrinsics : [];
      const data = rows.flatMap((row) => {
        const extrinsic = normalizeExtrinsic(row);
        return extrinsic ? [extrinsic] : [];
      });
      const next = validateFeedNextCursor(firstString(body.next_cursor), pageParam);
      return {
        data,
        meta: { ...res.meta, _next_cursor: next.cursor },
        url: res.url,
        cursorInvalid: next.invalid,
      };
    },
    getNextPageParam,
    staleTime: STALE_SHORT,
  });

/**
 * Cursor-paginated first-party events for ONE account, newest first.
 *
 * The account page reads its whole activity stream through this rather than
 * the bounded `accountEventsQuery`: the three tabs it replaced (Transfers,
 * Activity, Extrinsics) were filtered views of this one feed, and a reader
 * who scrolls past the first page should not hit a wall (#11614).
 */
export const accountEventsInfiniteQuery = (ss58: string, baseParams: AccountEventsParams = {}) =>
  infiniteQueryOptions({
    queryKey: k("account-events-infinite", ss58, baseParams),
    initialPageParam: "",
    queryFn: async ({ pageParam, signal }): Promise<InfinitePage<AccountEvent>> => {
      const params = pageParam ? { ...baseParams, cursor: pageParam } : baseParams;
      const res = await fetchAccountEventsPage(ss58, params, signal);
      const v = validateFeedNextCursor(res.data.next_cursor, pageParam || undefined);
      const meta = { ...(res.meta ?? {}), _next_cursor: v.cursor };
      return { data: res.data.events, meta, url: res.url, cursorInvalid: v.invalid };
    },
    getNextPageParam,
    staleTime: STALE_SHORT,
  });

export type PerformancePeriod = "7d" | "30d" | "90d";

/** How and why an account's value changed. A decline carries its reason, so it
 * is an answer to show and never a failed request. */
export const accountPerformanceQuery = (ss58: string, window: PerformancePeriod) =>
  queryOptions({
    queryKey: k("account-performance", ss58, window),
    queryFn: ({ signal }) =>
      apiFetch<ApiSchema<"AccountPerformanceArtifact">>(
        `/api/v1/accounts/${ss58PathSegment(ss58)}/performance`,
        {
          signal,
          params: { window: window === "30d" ? undefined : window },
          acceptPartial: (card) => card?.status === "unavailable",
        },
      ),
    staleTime: STALE_MED,
  });

export const accountLocksQuery = (ss58: string) =>
  queryOptions({
    queryKey: k("account-locks", ss58),
    queryFn: ({ signal }) =>
      apiFetch<ApiSchema<"AccountLocksArtifact">>(
        `/api/v1/accounts/${ss58PathSegment(ss58)}/locks`,
        {
          signal,
          // A degraded read may contain one or two independently measured sections.
          acceptPartial: (card) =>
            card?.ss58 === ss58 &&
            (card.lock_count === null ||
              card.lending === null ||
              card.lending_positions === null) &&
            (card.lock_count != null || card.lending != null || card.lending_positions != null),
        },
      ),
    staleTime: ({ state }) =>
      state.data?.data?.lending &&
      state.data.data.lending_positions &&
      state.data.data.lock_count != null
        ? STALE_SHORT
        : 0,
  });

/** One account's Root basket positions, live from the runtime, each with what
 * claiming it would redeem now. */
export const accountBasketsQuery = (ss58: string) =>
  queryOptions({
    queryKey: k("account-baskets", ss58),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<Record<string, unknown>>(
        `/api/v1/accounts/${ss58PathSegment(ss58)}/baskets`,
        { signal },
      );
      const d = isRecord(res.data) ? res.data : {};
      const previews = new Map<
        string,
        { redeemable: string | null; accrued: string | null; forfeited: string | null }
      >();
      for (const raw of Array.isArray(d.claim_previews) ? d.claim_previews : []) {
        if (!isRecord(raw)) continue;
        const hotkey = coerceString(raw.hotkey);
        if (!hotkey) continue;
        previews.set(hotkey, {
          redeemable: unsignedText(raw.redeemable_tao),
          accrued: unsignedText(raw.accrued_tao),
          forfeited: unsignedText(raw.forfeited_tao_est),
        });
      }
      const positions = (Array.isArray(d.positions) ? d.positions : [])
        .map((raw): AccountBasketPosition | null => {
          if (!isRecord(raw)) return null;
          const hotkey = coerceString(raw.hotkey);
          const shares = unsignedText(raw.beta);
          const total = unsignedText(raw.beta_total);
          const value = unsignedText(raw.value_tao);
          const spot = unsignedText(raw.spot_value_tao);
          if (!hotkey || shares === null || total === null || value === null || spot === null)
            return null;
          return {
            hotkey,
            shares,
            total_shares: total,
            value_tao: value,
            spot_value_tao: spot,
            redeemable_tao: previews.get(hotkey)?.redeemable ?? null,
            accrued_tao: previews.get(hotkey)?.accrued ?? null,
            forfeited_tao_est: previews.get(hotkey)?.forfeited ?? null,
          };
        })
        .filter((row): row is AccountBasketPosition => row !== null);
      return {
        data: {
          block_number: nonNegativeInteger(d.block_number),
          owed_tao: unsignedText(d.owed_tao),
          positions,
          positions_complete:
            typeof d.beta_positions_complete === "boolean" ? d.beta_positions_complete : null,
        },
        meta: res.meta,
        url: res.url,
      } as ApiResult<AccountBaskets>;
    },
    staleTime: STALE_SHORT,
  });
