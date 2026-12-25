/** Pool, basket, commitment, gamma and ownership evidence for one subnet. */
import { queryOptions } from "@tanstack/react-query";
import { apiFetch, type ApiResult } from "../client";
import { ss58PathSegment } from "../accounts";
import type {
  SubnetTreasury,
  CommitmentField,
  CommitmentReveal,
  CommitmentState,
  HotkeyCommitmentHistory,
  AlphaPoolDetail,
  AlphaPoolHistory,
  AlphaPoolHolderRow,
  AlphaPoolRow,
  SubnetAlphaPools,
  OwnerLinkedAccountRow,
  SubnetOwnerLinks,
  InsiderSignalRow,
  SubnetInsiderSignals,
  SubnetInsiderScore,
  SubnetInsiderScoreHistory,
  InsiderScoreStanding,
  SubnetCommitmentRow,
  SubnetCommitments,
  SubnetMechanism,
  SubnetMechanisms,
  SubnetService,
  SubnetBaskets,
  SubnetHeldBasket,
  SubnetServices,
  SubnetCollateral,
  SubnetWeightCommits,
  SubnetWeightDelegates,
  SubnetWeightSimilarity,
  WeightDelegate,
  WeightSimilarityPair,
  SubnetGamma,
  SubnetGammaHistory,
  SubnetGammaState,
} from "../types";
import { normalizeGammaState } from "./gamma";
import {
  STALE_MED,
  coerceString,
  metagraphedQueryKey as k,
  booleanValue,
  isRecord,
  firstFiniteNumber,
  nonNegativeInteger,
  positiveInteger,
  unsignedText,
} from "./shared";

/** One commitment state as served, or null when it does not read whole: the
 * API already refuses a row it cannot read, so this only guards the shape. */
function normalizeCommitmentState(raw: unknown): CommitmentState | null {
  if (!isRecord(raw)) return null;
  const validFrom = firstFiniteNumber(raw.valid_from);
  if (validFrom === undefined) return null;
  const commitment = isRecord(raw.commitment) ? raw.commitment : null;
  const fields: CommitmentField[] = [];
  for (const entry of Array.isArray(commitment?.fields) ? commitment.fields : []) {
    const kind = isRecord(entry) ? coerceString(entry.kind) : undefined;
    if (!isRecord(entry) || !kind) continue;
    fields.push({
      kind,
      hex: coerceString(entry.hex) ?? null,
      text: coerceString(entry.text) ?? null,
      reveal_round: firstFiniteNumber(entry.reveal_round) ?? null,
    });
  }
  const reveals: CommitmentReveal[] = [];
  for (const entry of Array.isArray(raw.reveals) ? raw.reveals : []) {
    const block = isRecord(entry) ? firstFiniteNumber(entry.block) : undefined;
    if (!isRecord(entry) || block === undefined) continue;
    reveals.push({ block, text: coerceString(entry.text) ?? null });
  }
  return {
    valid_from: validFrom,
    valid_to: firstFiniteNumber(raw.valid_to) ?? null,
    block: firstFiniteNumber(commitment?.block) ?? null,
    fields,
    reveals,
  };
}

/** One page of a subnet's on-chain commitments (MET-7365), most recently
 * committed first. */
export const subnetCommitmentsQuery = (netuid: number, page: { limit: number; offset: number }) =>
  queryOptions({
    queryKey: k("subnet-commitments", netuid, page.limit, page.offset),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<Record<string, unknown>>(`/api/v1/subnets/${netuid}/commitments`, {
        signal,
        params: { limit: page.limit, offset: page.offset },
      });
      const d = isRecord(res.data) ? res.data : {};
      const rows = (Array.isArray(d.commitments) ? d.commitments : [])
        .map((raw): SubnetCommitmentRow | null => {
          const state = normalizeCommitmentState(raw);
          const hotkey = isRecord(raw) ? coerceString(raw.hotkey) : undefined;
          return state && hotkey ? { ...state, hotkey } : null;
        })
        .filter((row): row is SubnetCommitmentRow => row !== null);
      return {
        data: {
          netuid: firstFiniteNumber(d.netuid) ?? netuid,
          observed_block: firstFiniteNumber(d.observed_block) ?? null,
          total: firstFiniteNumber(d.total) ?? null,
          rows,
        },
        meta: res.meta,
        url: res.url,
      } as ApiResult<SubnetCommitments>;
    },
    staleTime: STALE_MED,
  });

/** One hotkey's commitment history on one subnet (MET-7365), newest first. */
export const subnetHotkeyCommitmentQuery = (netuid: number, hotkey: string) =>
  queryOptions({
    queryKey: k("subnet-hotkey-commitment", netuid, hotkey),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<Record<string, unknown>>(
        `/api/v1/subnets/${netuid}/commitments/${ss58PathSegment(hotkey)}`,
        { signal },
      );
      const d = isRecord(res.data) ? res.data : {};
      const history = (Array.isArray(d.history) ? d.history : [])
        .map(normalizeCommitmentState)
        .filter((row): row is CommitmentState => row !== null);
      return {
        data: {
          netuid: firstFiniteNumber(d.netuid) ?? netuid,
          hotkey: coerceString(d.hotkey) ?? hotkey,
          observed_block: firstFiniteNumber(d.observed_block) ?? null,
          history,
        },
        meta: res.meta,
        url: res.url,
      } as ApiResult<HotkeyCommitmentHistory>;
    },
    staleTime: STALE_MED,
  });

/** A subnet's hotkey alpha pools at its newest epoch, the most alpha first. */
export const subnetAlphaPoolsQuery = (netuid: number) =>
  queryOptions({
    queryKey: k("subnet-alpha-pools", netuid),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<Record<string, unknown>>(`/api/v1/subnets/${netuid}/alpha-pools`, {
        signal,
      });
      const d = isRecord(res.data) ? res.data : {};
      const rows = (Array.isArray(d.pools) ? d.pools : [])
        .map((raw): AlphaPoolRow | null => {
          if (!isRecord(raw)) return null;
          const hotkey = coerceString(raw.hotkey);
          const alpha = coerceString(raw.alpha);
          const shares = coerceString(raw.shares);
          if (!hotkey || alpha === undefined || shares === undefined) return null;
          return {
            hotkey,
            alpha,
            shares,
            alpha_per_share: firstFiniteNumber(raw.alpha_per_share) ?? null,
            share_of_subnet: firstFiniteNumber(raw.share_of_subnet) ?? null,
            holder_count: firstFiniteNumber(raw.holder_count) ?? null,
          };
        })
        .filter((row): row is AlphaPoolRow => row !== null);
      return {
        data: {
          netuid: firstFiniteNumber(d.netuid) ?? netuid,
          epoch_block: firstFiniteNumber(d.epoch_block) ?? null,
          pool_count: firstFiniteNumber(d.pool_count) ?? null,
          subnet_alpha: coerceString(d.subnet_alpha) ?? null,
          registration_ended_at_block: firstFiniteNumber(d.registration_ended_at_block) ?? null,
          rows,
        },
        meta: res.meta,
        url: res.url,
      } as ApiResult<SubnetAlphaPools>;
    },
    staleTime: STALE_MED,
  });

/** Keep the current holders available independently of historical reads. */
export const alphaPoolDetailQuery = (netuid: number, hotkey: string) =>
  queryOptions({
    queryKey: k("alpha-pool-detail", netuid, hotkey),
    queryFn: async ({ signal }) => {
      const key = ss58PathSegment(hotkey);
      const holders = await apiFetch<Record<string, unknown>>(
        `/api/v1/subnets/${netuid}/alpha-pools/${key}`,
        { signal },
      );
      const h = isRecord(holders.data) ? holders.data : {};
      return {
        data: {
          holder_count: firstFiniteNumber(h.holder_count) ?? null,
          holders: (Array.isArray(h.holders) ? h.holders : [])
            .map((raw): AlphaPoolHolderRow | null => {
              if (!isRecord(raw)) return null;
              const account = coerceString(raw.coldkey);
              const alpha = coerceString(raw.alpha);
              return account && alpha !== undefined
                ? { account, alpha, share_of_pool: firstFiniteNumber(raw.share_of_pool) ?? null }
                : null;
            })
            .filter((row): row is AlphaPoolHolderRow => row !== null),
        },
        meta: holders.meta,
        url: holders.url,
      } as ApiResult<AlphaPoolDetail>;
    },
    staleTime: STALE_MED,
  });

/** `registration` is the registered_at_block of an earlier subnet that used the
 * netuid. Null reads the newest. */
export const alphaPoolHistoryQuery = (
  netuid: number,
  hotkey: string,
  before: number | null,
  registration: number | null,
) =>
  queryOptions({
    queryKey: k("alpha-pool-history", netuid, hotkey, before, registration),
    queryFn: async ({ signal }) => {
      const key = ss58PathSegment(hotkey);
      const params = new URLSearchParams({ limit: "20" });
      if (before !== null) params.set("before", String(before));
      if (registration !== null) params.set("registration", String(registration));
      const res = await apiFetch<Record<string, unknown>>(
        `/api/v1/subnets/${netuid}/alpha-pools/${key}/history?${params}`,
        { signal },
      );
      const p = isRecord(res.data) ? res.data : {};
      const registered = firstFiniteNumber(p.registered_at_block) ?? null;
      const registrations = (Array.isArray(p.registrations) ? p.registrations : []).flatMap(
        (raw) => {
          const from = isRecord(raw) ? firstFiniteNumber(raw.registered_at_block) : undefined;
          return from === undefined
            ? []
            : [
                {
                  registered_at_block: from,
                  ended_at_block: firstFiniteNumber(raw.ended_at_block) ?? null,
                },
              ];
        },
      );
      const history = (Array.isArray(p.history) ? p.history : []).flatMap((raw) => {
        if (!isRecord(raw)) return [];
        const block = firstFiniteNumber(raw.block_number);
        const epoch = firstFiniteNumber(raw.epoch_block);
        if (block === undefined || epoch === undefined) return [];
        return [
          {
            block_number: block,
            epoch_block: epoch,
            captured_at: coerceString(raw.captured_at) ?? null,
            alpha: coerceString(raw.alpha) ?? null,
            shares: coerceString(raw.shares) ?? null,
            alpha_per_share: firstFiniteNumber(raw.alpha_per_share) ?? null,
          },
        ];
      });
      const count = firstFiniteNumber(p.epoch_count);
      const next = firstFiniteNumber(p.next_before);
      return {
        data: {
          // Another registration's epochs are never shown as the asked one's.
          epoch_count:
            count === history.length && (registration === null || registration === registered)
              ? count
              : null,
          registered_at_block: registered,
          registrations,
          oldest_block: firstFiniteNumber(p.oldest_block) ?? null,
          newest_block: firstFiniteNumber(p.newest_block) ?? null,
          next_before:
            next !== undefined &&
            next === history.at(-1)?.block_number &&
            (before === null || next < before)
              ? next
              : null,
          history,
        },
        meta: res.meta,
        url: res.url,
      } as ApiResult<AlphaPoolHistory>;
    },
    staleTime: STALE_MED,
  });

/** A subnet owner's keys and the accounts one on-chain step from the owner
 * coldkey, each with the events that link it. */
export const subnetOwnerLinksQuery = (netuid: number) =>
  queryOptions({
    queryKey: k("subnet-owner-links", netuid),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<Record<string, unknown>>(`/api/v1/subnets/${netuid}/owner-links`, {
        signal,
      });
      const d = isRecord(res.data) ? res.data : {};
      const accounts = (Array.isArray(d.accounts) ? d.accounts : [])
        .map((raw): OwnerLinkedAccountRow | null => {
          if (!isRecord(raw)) return null;
          const coldkey = coerceString(raw.coldkey);
          if (!coldkey) return null;
          const links = Array.isArray(raw.links) ? raw.links : [];
          const evidence = Array.isArray(raw.evidence) ? raw.evidence : [];
          return {
            coldkey,
            holds_uid: booleanValue(raw.holds_uid) ?? false,
            holds_stake: booleanValue(raw.holds_stake) ?? false,
            // The evidence entries are one per link, in the links' order.
            links: links.flatMap((link, i) => {
              const cite = evidence[i];
              const block = isRecord(link) ? firstFiniteNumber(link.block_number) : undefined;
              const url = isRecord(cite) ? coerceString(cite.source_url) : undefined;
              return isRecord(link) && block !== undefined && url
                ? [
                    {
                      relation: coerceString(link.relation) ?? "",
                      block_number: block,
                      source_url: url,
                    },
                  ]
                : [];
            }),
          };
        })
        .filter((row): row is OwnerLinkedAccountRow => row !== null);
      return {
        data: {
          owner_coldkey: coerceString(d.owner_coldkey) ?? null,
          owner_hotkeys: (Array.isArray(d.owner_hotkeys) ? d.owner_hotkeys : []).flatMap((raw) => {
            const hotkey = isRecord(raw) ? coerceString(raw.hotkey) : undefined;
            return isRecord(raw) && hotkey
              ? [
                  {
                    hotkey,
                    uids: (Array.isArray(raw.uids) ? raw.uids : []).filter(
                      (uid): uid is number => typeof uid === "number",
                    ),
                  },
                ]
              : [];
          }),
          account_count: firstFiniteNumber(d.account_count) ?? null,
          accounts,
          child_key_count: Array.isArray(d.owner_child_keys) ? d.owner_child_keys.length : null,
          transfers_capped: booleanValue(d.transfers_capped) ?? false,
        },
        meta: res.meta,
        url: res.url,
      } as ApiResult<SubnetOwnerLinks>;
    },
    staleTime: STALE_MED,
  });

/** A subnet's insider signals: measured shares of its validation, pay and
 * registrations held by its owner-linked set, in the method's order. */
export const subnetInsiderSignalsQuery = (netuid: number) =>
  queryOptions({
    queryKey: k("subnet-insider-signals", netuid),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<Record<string, unknown>>(
        `/api/v1/subnets/${netuid}/insider-signals`,
        { signal },
      );
      const d = isRecord(res.data) ? res.data : {};
      const signals = (Array.isArray(d.signals) ? d.signals : []).flatMap(
        (raw): InsiderSignalRow[] => {
          if (!isRecord(raw)) return [];
          const id = coerceString(raw.id);
          if (!id) return [];
          return [
            {
              id,
              label: coerceString(raw.label) ?? id,
              value: firstFiniteNumber(raw.value) ?? null,
              unit: coerceString(raw.unit) ?? "share",
              window_days: firstFiniteNumber(raw.window_days) ?? null,
              basis: coerceString(raw.basis) ?? "",
              missing: coerceString(raw.missing) ?? null,
              display_only: booleanValue(raw.display_only) ?? false,
            },
          ];
        },
      );
      return {
        data: {
          signal_count: firstFiniteNumber(d.signal_count) ?? null,
          subnet_age_days: firstFiniteNumber(d.subnet_age_days) ?? null,
          signals,
        },
        meta: res.meta,
        url: res.url,
      } as ApiResult<SubnetInsiderSignals>;
    },
    staleTime: STALE_MED,
  });

/** A subnet's insider score: the insider signals weighted into one
 * number, or withheld with its reason. */
export const subnetInsiderScoreQuery = (netuid: number) =>
  queryOptions({
    queryKey: k("subnet-insider-score", netuid),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<Record<string, unknown>>(
        `/api/v1/subnets/${netuid}/insider-score`,
        { signal },
      );
      const d = isRecord(res.data) ? res.data : {};
      return {
        data: {
          method: coerceString(d.method) ?? "",
          score: firstFiniteNumber(d.score) ?? null,
          band: coerceString(d.band) ?? null,
          withheld_reason: coerceString(d.withheld_reason) ?? null,
          young: booleanValue(d.young) ?? false,
          notices: (Array.isArray(d.notices) ? d.notices : []).filter(
            (notice): notice is string => typeof notice === "string",
          ),
          factors: (Array.isArray(d.factors) ? d.factors : []).flatMap((raw) => {
            const f = isRecord(raw) ? raw : {};
            return [
              {
                id: coerceString(f.id) ?? "",
                group: coerceString(f.group) ?? "",
                label: coerceString(f.label) ?? "",
                value: firstFiniteNumber(f.value) ?? null,
                detail: coerceString(f.detail) ?? null,
              },
            ];
          }),
        },
        meta: res.meta,
        url: res.url,
      } as ApiResult<SubnetInsiderScore>;
    },
    staleTime: STALE_MED,
  });

/** A subnet's insider score by day, each day replayed from its stored
 * signal values under the current method. */
export const subnetInsiderScoreHistoryQuery = (netuid: number) =>
  queryOptions({
    queryKey: k("subnet-insider-score-history", netuid),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<Record<string, unknown>>(
        `/api/v1/subnets/${netuid}/insider-score/history`,
        { signal },
      );
      const d = isRecord(res.data) ? res.data : {};
      const points = (Array.isArray(d.points) ? d.points : []).flatMap((raw) => {
        const p = isRecord(raw) ? raw : {};
        const day = coerceString(p.day);
        return day
          ? [
              {
                day,
                score: firstFiniteNumber(p.score) ?? null,
                band: coerceString(p.band) ?? null,
              },
            ]
          : [];
      });
      return {
        data: {
          points,
          distinct_observations: firstFiniteNumber(d.distinct_observations) ?? null,
        },
        meta: res.meta,
        url: res.url,
      } as ApiResult<SubnetInsiderScoreHistory>;
    },
    staleTime: STALE_MED,
  });

/** This subnet's rank among every subnet's insider score on the newest day
 * the daily lane wrote. */
export const insiderScoreStandingQuery = (netuid: number) =>
  queryOptions({
    queryKey: k("insider-score-standing", netuid),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<Record<string, unknown>>("/api/v1/chain/insider-scores", {
        signal,
      });
      const d = isRecord(res.data) ? res.data : {};
      const entry = (Array.isArray(d.subnets) ? d.subnets : [])
        .map((raw) => (isRecord(raw) ? raw : {}))
        .find((raw) => firstFiniteNumber(raw.netuid) === netuid);
      return {
        data: {
          rank: entry ? (firstFiniteNumber(entry.rank) ?? null) : null,
          scored_count: firstFiniteNumber(d.scored_count) ?? null,
          day: coerceString(d.day) ?? null,
        },
        meta: res.meta,
        url: res.url,
      } as ApiResult<InsiderScoreStanding>;
    },
    staleTime: STALE_MED,
  });

/** A subnet's mechanism registry (MET-7365): each mechanism's share of the
 * subnet's emission, ordered by mechid. */
export const subnetMechanismsQuery = (netuid: number) =>
  queryOptions({
    queryKey: k("subnet-mechanisms", netuid),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<Record<string, unknown>>(`/api/v1/subnets/${netuid}/mechanisms`, {
        signal,
      });
      const d = isRecord(res.data) ? res.data : {};
      const mechanisms = (Array.isArray(d.mechanisms) ? d.mechanisms : [])
        .map((raw): SubnetMechanism | null => {
          const mechid = isRecord(raw) ? nonNegativeInteger(raw.mechid) : null;
          if (!isRecord(raw) || mechid === null) return null;
          const split = firstFiniteNumber(raw.emission_split);
          return {
            mechid,
            emission_split: split !== undefined && split >= 0 && split <= 1 ? split : null,
            consensus_mode: coerceString(raw.consensus_mode) ?? null,
            captured_at: coerceString(raw.captured_at) ?? null,
          };
        })
        .filter((row): row is SubnetMechanism => row !== null)
        .sort((a, b) => a.mechid - b.mechid);
      return {
        data: {
          netuid: firstFiniteNumber(d.netuid) ?? netuid,
          mechanism_count: nonNegativeInteger(d.mechanism_count),
          captured_at: coerceString(d.captured_at) ?? null,
          mechanisms,
        },
        meta: res.meta,
        url: res.url,
      } as ApiResult<SubnetMechanisms>;
    },
    staleTime: STALE_MED,
  });

/** The service URLs a subnet's hotkeys bind on chain (MET-7365). */
/** The basket funds holding and targeting one subnet (#12021). */
export const subnetBasketsQuery = (netuid: number) =>
  queryOptions({
    queryKey: k("subnet-baskets", netuid),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<Record<string, unknown>>(`/api/v1/subnets/${netuid}/baskets`, {
        signal,
      });
      const d = isRecord(res.data) ? res.data : {};
      const held = (Array.isArray(d.held) ? d.held : [])
        .map((raw): SubnetHeldBasket | null => {
          const hotkey = isRecord(raw) ? coerceString(raw.hotkey) : undefined;
          if (!isRecord(raw) || !hotkey) return null;
          return {
            hotkey,
            quantity_atomic: unsignedText(raw.quantity_atomic),
            spot_value_rao: unsignedText(raw.spot_value_rao),
            realizable_value_rao: unsignedText(raw.realizable_value_rao),
            fund_spot_nav_rao: unsignedText(raw.fund_spot_nav_rao),
          };
        })
        .filter((row): row is SubnetHeldBasket => row !== null);
      const targeted = (Array.isArray(d.targeted) ? d.targeted : [])
        .map((raw) => {
          const hotkey = isRecord(raw) ? coerceString(raw.hotkey) : undefined;
          const weight = isRecord(raw) ? nonNegativeInteger(raw.weight) : null;
          if (!hotkey || weight === null || weight > 65_535) return null;
          return { hotkey, weight };
        })
        .filter((row): row is SubnetBaskets["targeted"][number] => row !== null);
      return {
        data: {
          holdings_block: unsignedText(d.holdings_block),
          held_count: nonNegativeInteger(d.held_count),
          held,
          target_count: nonNegativeInteger(d.target_count),
          targeted,
        },
        meta: res.meta,
        url: res.url,
      } as ApiResult<SubnetBaskets>;
    },
    staleTime: STALE_MED,
  });

export const subnetServicesQuery = (netuid: number) =>
  queryOptions({
    queryKey: k("subnet-services", netuid),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<Record<string, unknown>>(`/api/v1/subnets/${netuid}/services`, {
        signal,
      });
      const d = isRecord(res.data) ? res.data : {};
      const services = (Array.isArray(d.services) ? d.services : [])
        .map((raw): SubnetService | null => {
          const hotkey = isRecord(raw) ? coerceString(raw.hotkey) : undefined;
          if (!isRecord(raw) || !hotkey) return null;
          return {
            hotkey,
            service_url: typeof raw.service_url === "string" ? raw.service_url : "",
            set_at: nonNegativeInteger(raw.set_at),
            captured_at: coerceString(raw.captured_at) ?? null,
          };
        })
        .filter((row): row is SubnetService => row !== null);
      return {
        data: {
          netuid: firstFiniteNumber(d.netuid) ?? netuid,
          service_count: nonNegativeInteger(d.service_count),
          captured_at: coerceString(d.captured_at) ?? null,
          services,
        },
        meta: res.meta,
        url: res.url,
      } as ApiResult<SubnetServices>;
    },
    staleTime: STALE_MED,
  });

/** A subnet's newest captured gamma state; `gamma: null` is the decline. */
export const subnetGammaQuery = (netuid: number) =>
  queryOptions({
    queryKey: k("subnet-gamma", netuid),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<Record<string, unknown>>(`/api/v1/subnets/${netuid}/gamma`, {
        signal,
      });
      const d = isRecord(res.data) ? res.data : {};
      return {
        data: {
          netuid: firstFiniteNumber(d.netuid) ?? netuid,
          gamma: normalizeGammaState(d.gamma),
          captured_at: coerceString(d.captured_at) ?? null,
        },
        meta: res.meta,
        url: res.url,
      } as ApiResult<SubnetGamma>;
    },
    staleTime: STALE_MED,
  });

/** A subnet's gamma capture series, newest first; a null count is the decline. */
export const subnetGammaHistoryQuery = (netuid: number) =>
  queryOptions({
    queryKey: k("subnet-gamma-history", netuid),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<Record<string, unknown>>(
        `/api/v1/subnets/${netuid}/gamma/history`,
        { signal },
      );
      const d = isRecord(res.data) ? res.data : {};
      const points = (Array.isArray(d.points) ? d.points : [])
        .map(normalizeGammaState)
        .filter((point): point is SubnetGammaState => point !== null);
      return {
        data: {
          netuid: firstFiniteNumber(d.netuid) ?? netuid,
          point_count: positiveInteger(d.point_count),
          captured_at: coerceString(d.captured_at) ?? null,
          points,
        },
        meta: res.meta,
        url: res.url,
      } as ApiResult<SubnetGammaHistory>;
    },
    staleTime: STALE_MED,
  });

/** The collateral miners hold (`/subnets/{netuid}/collateral`). A declined read
 * keeps its null count, so the page can tell "not read" from "none held". */
export const subnetCollateralQuery = (netuid: number) =>
  queryOptions({
    queryKey: k("subnet-collateral", netuid),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<Record<string, unknown>>(`/api/v1/subnets/${netuid}/collateral`, {
        signal,
      });
      const d = isRecord(res.data) ? res.data : {};
      return {
        data: {
          schema_version: 1,
          netuid,
          observed_block: nonNegativeInteger(d.observed_block),
          entry_count: nonNegativeInteger(d.entry_count),
          total_locked_alpha: firstFiniteNumber(d.total_locked_alpha) ?? null,
          entries: Array.isArray(d.entries) ? d.entries : [],
        },
        meta: res.meta,
        url: res.url,
      } as ApiResult<SubnetCollateral>;
    },
    staleTime: STALE_MED,
  });

/** The weight commits the chain holds (`/subnets/{netuid}/weight-commits`), a
 * declined read keeping its null count. */
export const subnetWeightCommitsQuery = (netuid: number) =>
  queryOptions({
    queryKey: k("subnet-weight-commits", netuid),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<Record<string, unknown>>(
        `/api/v1/subnets/${netuid}/weight-commits`,
        { signal },
      );
      const d = isRecord(res.data) ? res.data : {};
      return {
        data: {
          schema_version: 1,
          netuid,
          observed_block: nonNegativeInteger(d.observed_block),
          commit_count: nonNegativeInteger(d.commit_count),
          commits: Array.isArray(d.commits) ? d.commits : [],
        },
        meta: res.meta,
        url: res.url,
      } as ApiResult<SubnetWeightCommits>;
    },
    staleTime: STALE_MED,
  });

/** One subnet's mechanism weight delegates. */
export const subnetWeightDelegatesQuery = (netuid: number) =>
  queryOptions({
    queryKey: k("subnet-weight-delegates", netuid),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<Record<string, unknown>>(
        `/api/v1/subnets/${netuid}/weight-delegates`,
        { signal },
      );
      const d = isRecord(res.data) ? res.data : {};
      const delegates = (Array.isArray(d.delegates) ? d.delegates : [])
        .map((raw): WeightDelegate | null => {
          if (!isRecord(raw)) return null;
          const mechanism = nonNegativeInteger(raw.mechanism);
          const hotkey = coerceString(raw.hotkey);
          const delegate = coerceString(raw.delegate);
          const since = nonNegativeInteger(raw.since_block);
          if (mechanism === null || !hotkey || !delegate || since === null) return null;
          return { mechanism, hotkey, delegate, since_block: since };
        })
        .filter((row): row is WeightDelegate => row !== null);
      return {
        data: {
          observed_block: nonNegativeInteger(d.observed_block),
          delegate_count: nonNegativeInteger(d.delegate_count),
          delegates,
        },
        meta: res.meta,
        url: res.url,
      } as ApiResult<SubnetWeightDelegates>;
    },
    staleTime: STALE_MED,
  });

/** One subnet's validator weight-vector similarity (#9391). */
export const subnetWeightSimilarityQuery = (netuid: number) =>
  queryOptions({
    queryKey: k("subnet-weight-similarity", netuid),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<Record<string, unknown>>(
        `/api/v1/subnets/${netuid}/weights/similarity`,
        { signal },
      );
      const d = isRecord(res.data) ? res.data : {};
      const summary = isRecord(d.summary) ? d.summary : null;
      const ratio = (value: unknown) =>
        typeof value === "number" && Number.isFinite(value) ? value : null;
      const pairs = (Array.isArray(d.pairs) ? d.pairs : [])
        .map((raw): WeightSimilarityPair | null => {
          if (!isRecord(raw)) return null;
          const uidA = nonNegativeInteger(raw.uid_a);
          const uidB = nonNegativeInteger(raw.uid_b);
          const cosine = ratio(raw.cosine);
          if (uidA === null || uidB === null || cosine === null) return null;
          return {
            uid_a: uidA,
            hotkey_a: coerceString(raw.hotkey_a) ?? null,
            uid_b: uidB,
            hotkey_b: coerceString(raw.hotkey_b) ?? null,
            cosine,
          };
        })
        .filter((row): row is WeightSimilarityPair => row !== null);
      return {
        data: {
          validator_count: nonNegativeInteger(d.validator_count),
          pair_count: nonNegativeInteger(d.pair_count),
          near_identical_threshold: ratio(d.near_identical_threshold) ?? 0.99,
          mean_cosine: ratio(summary?.mean_cosine),
          median_cosine: ratio(summary?.median_cosine),
          near_identical_pairs: nonNegativeInteger(summary?.near_identical_pairs),
          near_identical_share: ratio(summary?.near_identical_share),
          captured_at: coerceString(d.captured_at) ?? null,
          pairs,
        },
        meta: res.meta,
        url: res.url,
      } as ApiResult<SubnetWeightSimilarity>;
    },
    staleTime: STALE_MED,
  });

/** What a subnet's own source declares it allocates to a treasury (#10933). */
export const subnetTreasuryQuery = (netuid: number) =>
  queryOptions({
    queryKey: k("subnet-treasury", netuid),
    queryFn: async ({ signal }) => {
      const res = await apiFetch<Partial<SubnetTreasury>>(`/api/v1/subnets/${netuid}/treasury`, {
        signal,
      });
      return {
        data: {
          netuid,
          repos_read: res.data?.repos_read ?? 0,
          reviewed_count: res.data?.reviewed_count ?? 0,
          pending_review_count: res.data?.pending_review_count ?? 0,
          declared_share: res.data?.declared_share ?? null,
          observed_share: res.data?.observed_share ?? null,
          // NOT `?? false`. Null is "not compared" and false is "they
          // disagree" — coalescing would accuse a team over an unread repo.
          declared_matches_observed: res.data?.declared_matches_observed ?? null,
          readings: Array.isArray(res.data?.readings) ? res.data.readings : [],
        } as SubnetTreasury,
        meta: res.meta,
        url: res.url,
      } as ApiResult<SubnetTreasury>;
    },
    staleTime: STALE_MED,
  });
