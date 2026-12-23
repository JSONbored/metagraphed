/**
 * Readers and guards every query module shares. A normalizer belongs here only
 * when unrelated page families need it; otherwise it lives beside its query.
 */
import { apiFetch, type ApiResult, type QueryParams } from "../client";
import { getNetwork } from "../config";
import { refuseUnservedChainHistory } from "../chain-history-network";
import { isPoolCapital, poolValue } from "../validator-principal";
import type {
  CapitalProvenance,
  HealthState,
  HealthStatus,
  GlobalValidatorSubnet,
  ColdkeyIdentity,
  DeclaredEmissionSplit,
  SubnetTimelineEntry,
} from "../types";
import { parseUnsignedDecimal } from "../units";

export const STALE_SHORT = 30_000;
export const STALE_MED = 60_000;
export const STALE_LONG = 5 * 60_000;

// /history + /neurons/{uid}/history are daily snapshots; an "all"/"1y" window can
// run ~365 points — cap a touch above a year so the sparklines stay bounded.
export const MAX_HISTORY_POINTS = 400;

export function coerceFiniteNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const n = Number(value);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

export function coerceString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

/** Include the selected chain network so SSR mainnet data cannot hydrate into a testnet view. */
export const metagraphedQueryKey = (...parts: unknown[]) => [
  "metagraphed",
  { network: getNetwork().id },
  ...parts,
];

export function optionalNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function booleanValue(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

/**
 * Normalize a list response. The API wraps lists as
 *   { ok, data: { <collection>: T[] }, meta }.
 * We tolerate both the wrapped form and a raw array.
 */
export async function fetchList<T>(
  path: string,
  key: string,
  params?: QueryParams,
  signal?: AbortSignal,
): Promise<ApiResult<T[]>> {
  refuseUnservedChainHistory(path);
  const res = await apiFetch<unknown>(path, { params, signal });
  const raw = res.data as unknown;
  let arr: T[] = [];
  if (Array.isArray(raw)) {
    arr = raw as T[];
  } else if (raw && typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    const candidate = obj[key];
    if (Array.isArray(candidate)) arr = candidate as T[];
    else {
      // Fallback: pick the first array-valued property.
      for (const v of Object.values(obj)) {
        if (Array.isArray(v)) {
          arr = v as T[];
          break;
        }
      }
    }
  }
  return { data: arr, meta: res.meta, url: res.url };
}

/** Canonical non-array object guard for untrusted API/JSON payloads. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function optionalString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/* ===================== Theme C: agent-catalog (capability) ===================== */

export function stringArray(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out = raw.filter((v): v is string => typeof v === "string");
  return out.length ? out : undefined;
}

export function firstString(...values: unknown[]): string | undefined {
  return values.find((value): value is string => typeof value === "string");
}

export function firstFiniteNumber(...values: unknown[]): number | undefined {
  return values.find(
    (value): value is number => typeof value === "number" && Number.isFinite(value),
  );
}

export const signedWord = (v: unknown): v is string =>
  typeof v === "string" && /^(0|-?[1-9][0-9]{0,38})$/.test(v);

// ---- Chain analytics dashboard (#266, epic #1986) -------------------------
// Display-only views over the live /api/v1/chain/* aggregates. Treat rows as
// untrusted display data so malformed canonical responses cannot crash SSR.

export type ChainWindow = "7d" | "30d";

export function normalizeChainRows<T>(
  raw: unknown,
  max: number,
  normalize: (row: unknown) => T | null,
): T[] {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, max).flatMap((row) => {
    const normalized = normalize(row);
    return normalized ? [normalized] : [];
  });
}

export function eventCount(value: unknown): number | undefined {
  const count = coerceFiniteNumber(value);
  return count != null && Number.isSafeInteger(count) && count >= 0 ? count : undefined;
}

export function pickStr(...vals: unknown[]): string | undefined {
  for (const v of vals) {
    if (typeof v === "string" && v.trim()) return v;
  }
  return undefined;
}

export function nonNegativeInteger(value: unknown): number | null {
  const number = coerceFiniteNumber(value);
  return number != null && Number.isInteger(number) && number >= 0 ? number : null;
}

export function positiveInteger(value: unknown): number | null {
  const number = nonNegativeInteger(value);
  return number != null && number > 0 ? number : null;
}

export function normalizeColdkeyIdentity(raw: unknown): ColdkeyIdentity | null {
  if (raw == null) return null;
  if (!isRecord(raw)) return null;
  return {
    has_identity: booleanValue(raw.has_identity) ?? false,
    name: firstString(raw.name) ?? null,
    url: firstString(raw.url) ?? null,
    github: firstString(raw.github) ?? null,
    image: firstString(raw.image) ?? null,
    discord: firstString(raw.discord) ?? null,
    description: firstString(raw.description) ?? null,
    additional: firstString(raw.additional) ?? null,
    captured_at: firstString(raw.captured_at) ?? null,
  };
}

export function normalizeGlobalValidatorSubnet(raw: unknown): GlobalValidatorSubnet | null {
  if (!isRecord(raw)) return null;
  const netuid = coerceFiniteNumber(raw.netuid);
  const uid = coerceFiniteNumber(raw.uid);
  if (netuid == null || uid == null) return null;
  return {
    netuid,
    uid,
    stake_tao:
      coerceFiniteNumber(Object.hasOwn(raw, "stake_alpha") ? raw.stake_alpha : raw.stake_tao) ??
      null,
    emission_tao:
      coerceFiniteNumber(
        Object.hasOwn(raw, "emission_alpha") ? raw.emission_alpha : raw.emission_tao,
      ) ?? null,
    validator_trust:
      raw.validator_trust == null ? null : (coerceFiniteNumber(raw.validator_trust) ?? null),
  };
}

/** A response's capital source and its stamps, null unless pool-backed. */
export function capitalProvenance(d: Record<string, unknown>): CapitalProvenance {
  const pools = isPoolCapital(d.capital_source);
  return {
    capital_source: pools ? "stake_pools" : null,
    stake_priced_at: pools ? (firstString(d.stake_priced_at) ?? null) : null,
    yield_window_days: poolValue(d.capital_source, d.yield_window_days),
  };
}

/** One declared split as served, or null when it does not read whole: a split
 * missing a slot is not a split, and is never drawn as one. The slots are the
 * API's own fields (src/subnet-emission-split.ts owns their list). */
export function normalizeDeclaredSplit(raw: unknown): DeclaredEmissionSplit | null {
  if (!isRecord(raw)) return null;
  const validFrom = firstFiniteNumber(raw.valid_from);
  const burn = firstFiniteNumber(raw.burn);
  const recycle = firstFiniteNumber(raw.recycle);
  const owner = firstFiniteNumber(raw.owner);
  const validator = firstFiniteNumber(raw.validator);
  const miner = firstFiniteNumber(raw.miner);
  if (
    validFrom === undefined ||
    burn === undefined ||
    recycle === undefined ||
    owner === undefined ||
    validator === undefined ||
    miner === undefined
  )
    return null;
  const gammaShares: DeclaredEmissionSplit["gamma_shares"] = [];
  for (const entry of Array.isArray(raw.gamma_shares) ? raw.gamma_shares : []) {
    const target = isRecord(entry) ? firstFiniteNumber(entry.target_netuid) : undefined;
    const share = isRecord(entry) ? firstFiniteNumber(entry.share) : undefined;
    if (target !== undefined && share !== undefined)
      gammaShares.push({ target_netuid: target, share });
  }
  return {
    burn,
    recycle,
    owner,
    validator,
    miner,
    gamma_shares: gammaShares,
    is_default: raw.is_default === true,
    valid_from: validFrom,
  };
}

export function timelineEntry(raw: unknown): SubnetTimelineEntry | null {
  if (!isRecord(raw)) return null;
  const block = firstFiniteNumber(raw.block_number);
  const kind = coerceString(raw.kind);
  if (block === undefined || !kind) return null;
  const text = (value: unknown) => coerceString(value) ?? null;
  return {
    kind,
    block_number: block,
    observed_at: text(raw.observed_at),
    block_exact: booleanValue(raw.block_exact) ?? false,
    predates_capture: booleanValue(raw.predates_capture) ?? false,
    registered_at_block: firstFiniteNumber(raw.registered_at_block) ?? null,
    first_observed_block: firstFiniteNumber(raw.first_observed_block) ?? null,
    event_method: text(raw.event_method),
    event_index: firstFiniteNumber(raw.event_index) ?? null,
    cause: text(raw.cause),
    owner_coldkey: text(raw.owner_coldkey),
    previous_owner_coldkey: text(raw.previous_owner_coldkey),
    owner_hotkey: text(raw.owner_hotkey),
    previous_owner_hotkey: text(raw.previous_owner_hotkey),
    token_symbol: text(raw.token_symbol),
    previous_token_symbol: text(raw.previous_token_symbol),
    changes: (Array.isArray(raw.changes) ? raw.changes : []).flatMap((change) => {
      const field = isRecord(change) ? coerceString(change.field) : undefined;
      return isRecord(change) && field
        ? [{ field, from: text(change.from), to: text(change.to) }]
        : [];
    }),
  };
}

/**
 * A chain integer as the decimal string the API serves, or null. The string is
 * kept rather than parsed: a u64 does not survive a JSON number, and the
 * reader that formats it splits it with BigInt first (`units.ts`).
 */
export function unsignedText(value: unknown, bits = 64): string | null {
  return typeof value === "string" && parseUnsignedDecimal(value, bits) !== null ? value : null;
}

/** The chain's gamma deposits, largest balance first. A deposit missing a key
 * part or its balance names nothing the chain defines and is dropped. */
/** Every string-valued field of a sample: the amounts and exact decimals,
 * kept as served; a field that is not a decimal string reads as null. */
export function sampleValues(raw: Record<string, unknown>): Record<string, string | null> {
  const values: Record<string, string | null> = {};
  for (const [field, value] of Object.entries(raw)) {
    if (field === "observed_at") continue;
    if (typeof value === "string")
      values[field] = /^-?[0-9]+(\.[0-9]+)?$/.test(value) ? value : null;
  }
  return values;
}

/** A sample's block and time, or null for a row that has neither. */
export function sampleHead(
  raw: unknown,
): { raw: Record<string, unknown>; block_number: number; observed_at: string } | null {
  if (!isRecord(raw)) return null;
  const block = nonNegativeInteger(raw.block_number);
  const observedAt = coerceString(raw.observed_at);
  if (block === null || !observedAt) return null;
  return { raw, block_number: block, observed_at: observedAt };
}

/** Pages on the infinite query carry the validation flag for the UI. */
export type InfinitePage<T> = ApiResult<T[]> & { cursorInvalid?: boolean };

/** Read the validated next cursor from an infinite-list page. */
export function getNextPageParam(last: { meta?: Record<string, unknown> }): string | undefined {
  const nc = last.meta?._next_cursor as string | null | undefined;
  return nc ?? undefined;
}

export function validateFeedNextCursor(
  nextCursor: string | null | undefined,
  sentCursor: string | undefined,
): { cursor: string | null; invalid?: boolean } {
  if (nextCursor === undefined || nextCursor === null) return { cursor: null };
  const trimmed = nextCursor.trim();
  if (!trimmed) return { cursor: null };
  if (sentCursor && trimmed === sentCursor) {
    if (import.meta.env?.DEV)
      console.warn("[metagraphed] next_cursor echoes sent cursor; stopping pagination");
    return { cursor: null, invalid: true };
  }
  return { cursor: trimmed };
}

export function asString(v: unknown): string | undefined {
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean" || typeof v === "bigint") return String(v);
  return undefined;
}

/**
 * Presentation adapter for the canonical contract health enum
 * ({@link HealthStatus} = `ok | degraded | failed | unknown`) → the UI's 4-state
 * {@link HealthState} (`ok | warn | down | unknown`). This is the single, tested
 * place the two enums are reconciled (degraded→warn, failed→down): #1758.
 *
 * `satisfies` ties the mapping table to the contract enum, so adding a backend
 * HealthStatus member becomes a compile error here (the unit test additionally
 * asserts every member is covered).
 */
const HEALTH_STATUS_TO_STATE = {
  ok: "ok",
  degraded: "warn",
  failed: "down",
  unknown: "unknown",
} satisfies Record<HealthStatus, HealthState>;

export function healthStatusToState(status: HealthStatus): HealthState {
  return HEALTH_STATUS_TO_STATE[status];
}

/**
 * Tolerant variant for raw, untyped API payloads: maps the canonical enum via
 * {@link healthStatusToState}, plus a few non-contract classification/legacy
 * strings the older endpoints still emit. Returns undefined for non-strings so
 * callers can fall through to a default.
 */
export function statusToHealth(v: unknown): HealthState | undefined {
  if (typeof v !== "string") return undefined;
  if (v === "ok" || v === "degraded" || v === "failed" || v === "unknown") {
    return healthStatusToState(v);
  }
  // Non-canonical strings (live-probe classifications + already-mapped UI states)
  // some legacy responses still carry.
  if (v === "live") return "ok";
  if (v === "warn" || v === "redirected" || v === "transient") return "warn";
  if (v === "down" || v === "unsupported") return "down";
  return "unknown";
}

export function finiteNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

// /api/v1/gaps returns per-subnet gap PROFILES
// ({ netuid, name, slug, coverage_level, curation_level, gaps: { missing_kinds,
// gap_notes, supported_kinds } }), not flat gap records. Reshape each subnet that
// has missing surface kinds into a single displayable gap card.
export function stringArrayFromUnknown(value: unknown, limit?: number): string[] {
  if (!Array.isArray(value)) return [];
  const items = limit == null ? value : value.slice(0, limit);
  return items.flatMap((item) => {
    if (typeof item === "string") return item;
    if (typeof item === "number" || typeof item === "boolean") return String(item);
    return [];
  });
}
