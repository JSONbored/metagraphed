import { truncateSs58 } from "@/lib/metagraphed/resolve-address";
import type { OperatorValidator } from "./types";

/**
 * The only per-hotkey fields the grouped directory reads after aggregation.
 *
 * Keeping the full OperatorValidator here put one copy of every aggregate,
 * identity and empty subnets array back into SSR dehydration even though an
 * expanded operator renders only its key and take.
 */
export interface OperatorKey {
  hotkey: string;
  totalStakeTao: number | null;
  take: number | null;
}

export interface OperatorRow {
  /** Stable row ID scoped to the query's network, independent of display name. */
  key: string;
  name: string;
  /** Whether the name is self-declared or a truncated key standing in for one. */
  named: boolean;
  keys: OperatorKey[];
  keyCount: number;
  primaryHotkey: string;
  coldkey: string | null;
  totalStakeTao: number | null;
  totalEmissionTao: number;
  nominators: number | null;
  /** Total memberships across the operator's hotkeys, not distinct subnets. */
  memberships: number;
  uidCount: number;
  /** Null when no key declares one; a single value when they agree. */
  takeMin: number | null;
  takeMax: number | null;
  /** Pool-backed APY for a single-key operator; null until the yield window exists. */
  apyEstimate: number | null;
  dominance: number | null;
}

/**
 * Field-name-free representation stored in React Query's dehydrated cache.
 *
 * Seroval writes every object key into the HTML. Repeating fifteen descriptive
 * keys for hundreds of operators and three more for every child hotkey costs
 * more than the values themselves, so the SSR boundary uses a documented
 * tuple and the component expands it back into the readable model.
 */
export type SerializedOperatorKey = [
  hotkey: string,
  totalStakeTao: number | null,
  take: number | null,
];
export type SerializedOperatorRow = [
  identityName: string | null,
  multiKeyChildren: SerializedOperatorKey[],
  primaryHotkey: string,
  coldkey: string | null,
  totalStakeTao: number | null,
  totalEmissionTao: number,
  nominators: number | null,
  memberships: number,
  uidCount: number,
  singleKeyTake: number | null,
  apyEstimate: number | null,
  // Omitted = primary hotkey; 1 = the owner already stored at index 3.
  operatorId?: string | 1,
];

const declaredName = (validator: OperatorValidator): string | null => {
  const identity = validator.coldkey_identity;
  const name = identity?.has_identity ? identity.name : null;
  const trimmed = typeof name === "string" ? name.trim() : "";
  return trimmed.length > 0 ? trimmed : null;
};

export const shortKey = (key: string): string => truncateSs58(key);

/**
 * Validator keys grouped by observed ownership, ordered by hotkey.
 *
 * Only one matching observed owner establishes shared membership. Missing or
 * conflicting evidence stays hotkey-scoped; declared names never group keys.
 */
export function operatorRows(validators: readonly OperatorValidator[]): OperatorRow[] {
  const groups = new Map<string, OperatorValidator[]>();
  for (const validator of validators) {
    const key =
      validator.coldkey_count === 1 && validator.coldkey?.trim()
        ? `coldkey:${validator.coldkey}`
        : `hotkey:${validator.hotkey}`;
    const group = groups.get(key);
    if (group) group.push(validator);
    else groups.set(key, [validator]);
  }

  const rows: OperatorRow[] = [];
  for (const [key, keys] of groups) {
    const sorted = [...keys].sort((a, b) => a.hotkey.localeCompare(b.hotkey));
    const primary = sorted[0]!;
    const name = sorted.map(declaredName).find((name) => name !== null) ?? null;
    const named = name !== null;
    const takes = sorted
      .map((validator) => validator.take)
      .filter((take): take is number => typeof take === "number" && Number.isFinite(take));
    rows.push({
      key,
      name: name ?? shortKey(primary.hotkey),
      named,
      keys: sorted.map((validator) => ({
        hotkey: validator.hotkey,
        totalStakeTao: validator.total_stake_tao,
        take: validator.take,
      })),
      keyCount: sorted.length,
      primaryHotkey: primary.hotkey,
      coldkey: primary.coldkey,
      totalStakeTao: knownSum(sorted.map((validator) => validator.total_stake_tao)),
      totalEmissionTao: sorted.reduce((acc, validator) => acc + validator.total_emission_tao, 0),
      nominators: operatorNominatorCount(primary.nominator_count, sorted.length),
      memberships: sorted.reduce((acc, validator) => acc + (validator.subnet_count ?? 0), 0),
      uidCount: sorted.reduce((acc, validator) => acc + validator.uid_count, 0),
      takeMin: takes.length > 0 ? Math.min(...takes) : null,
      takeMax: takes.length > 0 ? Math.max(...takes) : null,
      apyEstimate: sorted.length === 1 ? primary.apy_estimate : null,
      dominance: knownSum(sorted.map((validator) => validator.stake_dominance)),
    });
  }
  return rows.sort((a, b) => a.primaryHotkey.localeCompare(b.primaryHotkey));
}

/** The sum of every key's reading, or null when any key's is unknown. */
export function knownSum(values: readonly (number | null)[]): number | null {
  if (values.length === 0) return null;
  let total = 0;
  for (const value of values) {
    if (value === null || !Number.isFinite(value)) return null;
    total += value;
  }
  return total;
}

/** Per-hotkey counts cannot establish unique accounts across an operator's keys. */
export function operatorNominatorCount(count: number | null, keyCount: number): number | null {
  return keyCount === 1 && count !== null && Number.isSafeInteger(count) && count >= 0
    ? count
    : null;
}

function compactDecimal(value: number, decimals: number): number {
  const scale = 10 ** decimals;
  return Math.round(value * scale) / scale;
}

function compactNullableDecimal(value: number | null, decimals: number): number | null {
  return value === null ? null : compactDecimal(value, decimals);
}

export function serializeOperatorRows(rows: readonly OperatorRow[]): SerializedOperatorRow[] {
  return rows.map((row) => {
    const serialized: SerializedOperatorRow = [
      row.named ? row.name : null,
      row.keyCount > 1
        ? row.keys.map((key) => [
            key.hotkey,
            compactNullableDecimal(key.totalStakeTao, 2),
            compactNullableDecimal(key.take, 6),
          ])
        : [],
      row.primaryHotkey,
      row.coldkey,
      compactNullableDecimal(row.totalStakeTao, 2),
      compactDecimal(row.totalEmissionTao, 5),
      row.nominators,
      row.memberships,
      row.uidCount,
      row.keyCount === 1 ? compactNullableDecimal(row.takeMin, 6) : null,
      row.keyCount === 1 ? compactNullableDecimal(row.apyEstimate, 6) : null,
    ];
    // Most IDs are losslessly reconstructible from addresses already present.
    // Repeating full addresses here exceeds the directory's HTML budget.
    if (row.key !== `hotkey:${row.primaryHotkey}`) {
      serialized.push(row.coldkey !== null && row.key === `coldkey:${row.coldkey}` ? 1 : row.key);
    }
    return serialized;
  });
}

export function deserializeOperatorRows(rows: readonly SerializedOperatorRow[]): OperatorRow[] {
  const operators = rows.map((row) => {
    const identityName = row[0];
    const primaryHotkey = row[2];
    const keys =
      row[1].length > 0
        ? row[1].map((key) => ({
            hotkey: key[0],
            totalStakeTao: key[1],
            take: key[2],
          }))
        : [{ hotkey: primaryHotkey, totalStakeTao: row[4], take: row[9] }];
    const takes = keys
      .map((key) => key.take)
      .filter((take): take is number => typeof take === "number");
    return {
      // Older dehydrated tuples contain a label but no ownership evidence.
      key:
        typeof row[11] === "string"
          ? row[11]
          : row[11] === 1 && row[3]
            ? `coldkey:${row[3]}`
            : `hotkey:${primaryHotkey}`,
      name: identityName ?? shortKey(primaryHotkey),
      named: identityName !== null,
      keys,
      keyCount: keys.length,
      primaryHotkey,
      coldkey: row[3],
      totalStakeTao: row[4],
      totalEmissionTao: row[5],
      nominators: operatorNominatorCount(row[6], keys.length),
      memberships: row[7],
      uidCount: row[8],
      takeMin: takes.length > 0 ? Math.min(...takes) : null,
      takeMax: takes.length > 0 ? Math.max(...takes) : null,
      apyEstimate: keys.length === 1 ? row[10] : null,
      // Not carried across the SSR boundary: no directory view reads it.
      dominance: null,
    };
  });
  return operators;
}
