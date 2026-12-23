// The SQL the state-sync writer's families share (src/db/state-sync.ts and
// src/db/state-sync-census.ts): validity-range diffs inside a chunk's key
// range, the parameter dimension, typed arrays from JSON, and the refusals.

import { jsonbParam } from "../jsonb-param.ts";
import {
  STATE_SYNC_CONFLICT,
  STATE_SYNC_INVALID,
  type StateSyncQuery,
} from "../state-sync-store.ts";

export const fail = (kind: string, reason: string): never => {
  throw new Error(`${kind}: ${reason}`);
};

/** SubnetIdentitiesV3's fields, as state.subnet_identities' columns. */
export const SUBNET_IDENTITY_FIELDS = [
  "subnet_name",
  "github_repo",
  "subnet_contact",
  "subnet_url",
  "discord",
  "description",
  "logo_url",
  "additional",
] as const;

export const ZERO_KEY = `0x${"0".repeat(64)}`;
const KEY_FLOOR = ZERO_KEY;
const KEY_CEILING = `0x${"f".repeat(64)}`;

/** A 0x-prefixed key as the bytea it names, in SQL over a recordset row. */
export const key = (column: string) => `decode(substr(r.${column}, 3), 'hex')`;

/** A column and its expression over the recordset row `r`. */
export type RangeColumn = readonly [string, string];
/** A validity-range table and how a posted row reads into it. */
export interface RangeSource {
  table: string;
  /** The recordset's column definitions. */
  record: string;
  keys: readonly RangeColumn[];
  values: readonly RangeColumn[];
  /** Written when a row opens, never compared; `extraValues` bind its
   * placeholders. */
  extra?: readonly RangeColumn[];
}
interface RangeTable extends RangeSource {
  extraValues?: readonly unknown[];
  /** The chunk's key range, as a predicate over the stored row `t`. */
  scope: string;
  scopeValues: readonly unknown[];
}

export interface Counted {
  n: number;
}

/** A `count(*)` statement's answer; a statement that answers no row wrote
 * nothing. */
export const countOf = (rows: readonly Counted[]): number =>
  Number(rows[0]?.n ?? 0);

/** Diff one validity-range table against a chunk's rows inside its range:
 * close what changed or left, then open what has no equal current row. Two
 * statements, so the partial unique index sees each closed row before its
 * successor opens. */
export async function applyRanges(
  tx: StateSyncQuery,
  spec: RangeTable,
  rows: readonly object[],
  block: number,
): Promise<{ opened: number; closed: number }> {
  const json = jsonbParam(rows);
  const keyMatch = spec.keys
    .map(([column, expression]) => `t.${column} = ${expression}`)
    .join(" AND ");
  const stored = spec.values.map(([column]) => `t.${column}`).join(", ");
  const carried = spec.values.map(([, expression]) => expression).join(", ");
  const closed = await tx.query<Counted>(
    `WITH closed AS (UPDATE ${spec.table} t SET valid_to = ? ` +
      `WHERE t.valid_to IS NULL AND t.valid_from < ? AND ${spec.scope} ` +
      `AND NOT EXISTS (SELECT 1 FROM jsonb_to_recordset(?::jsonb) AS r(${spec.record}) ` +
      `WHERE ${keyMatch} AND ROW(${stored}) IS NOT DISTINCT FROM ROW(${carried})) ` +
      "RETURNING 1) SELECT count(*)::integer AS n FROM closed",
    [block, block, ...spec.scopeValues, json],
  );
  const columns = [...spec.keys, ...spec.values, ...(spec.extra ?? [])];
  const opened = await tx.query<Counted>(
    `WITH opened AS (INSERT INTO ${spec.table} ` +
      `(${columns.map(([column]) => column).join(", ")}, valid_from) ` +
      `SELECT ${columns.map(([, expression]) => expression).join(", ")}, ? ` +
      `FROM jsonb_to_recordset(?::jsonb) AS r(${spec.record}) ` +
      `WHERE NOT EXISTS (SELECT 1 FROM ${spec.table} t WHERE t.valid_to IS NULL AND ${keyMatch}) ` +
      "RETURNING 1) SELECT count(*)::integer AS n FROM opened",
    [...(spec.extraValues ?? []), block, json],
  );
  return { opened: countOf(opened), closed: countOf(closed) };
}

export const netuidScope = (range: {
  from: number | null;
  to: number | null;
}) => ({
  scope: "t.netuid BETWEEN ? AND ?",
  scopeValues: [range.from ?? 0, range.to ?? 65_535],
});

export const keyScope = (
  column: string,
  range: { from: string | null; to: string | null },
) => ({
  scope: `t.${column} BETWEEN decode(?, 'hex') AND decode(?, 'hex')`,
  scopeValues: [
    (range.from ?? KEY_FLOOR).slice(2),
    (range.to ?? KEY_CEILING).slice(2),
  ],
});

export const WHOLE = { scope: "TRUE", scopeValues: [] } as const;

/** A chunk's rows must lie in its range and name each key once: a row
 * outside the range would leave its stored predecessor unclosed, and a
 * repeated key would open two current rows. */
export function distinct(
  family: string,
  keys: readonly string[],
  inRange: (index: number) => boolean,
): void {
  const seen = new Set<string>();
  keys.forEach((value, index) => {
    if (!inRange(index))
      fail(STATE_SYNC_INVALID, `${family} row ${index} is outside its range`);
    if (seen.has(value))
      fail(STATE_SYNC_INVALID, `${family} names ${value} twice`);
    seen.add(value);
  });
}

export const netuidIn =
  (range: { from: number | null; to: number | null }) => (netuid: number) =>
    (range.from === null || netuid >= range.from) &&
    (range.to === null || netuid <= range.to);

export const keyIn =
  (range: { from: string | null; to: string | null }) => (value: string) =>
    (range.from === null || value >= range.from) &&
    (range.to === null || value <= range.to);

export type Applied = { opened: number; closed: number; written: number };
export const NONE: Applied = { opened: 0, closed: 0, written: 0 };
export const add = (left: Applied, right: Partial<Applied>): Applied => ({
  opened: left.opened + (right.opened ?? 0),
  closed: left.closed + (right.closed ?? 0),
  written: left.written + (right.written ?? 0),
});

/** Where a parameter name comes from: the names get_subnet_hyperparams_v3
 * answers with, or SubtensorModule storage item names. The two spell some
 * names alike for different parameters (the API's `min_childkey_take` is a
 * subnet's effective U16 take, the storage item the chain-wide PerU16), so a
 * name is one parameter only within its scope (0089). */
export type ParamScope = "hyperparameter" | "storage";

/** The dimension ids of a chunk's parameter names in one scope, adding the
 * names the scope has not seen. A name the runtime re-typed would make its
 * stored values mean something else: it is refused, so the change is seen
 * rather than absorbed. */
export async function paramIds(
  tx: StateSyncQuery,
  scope: ParamScope,
  rows: readonly { name: string; kind: string }[],
): Promise<Map<string, number>> {
  const kinds = new Map<string, string>();
  for (const row of rows) {
    const kind = kinds.get(row.name);
    if (kind !== undefined && kind !== row.kind)
      fail(STATE_SYNC_INVALID, `parameter ${row.name} carries two kinds`);
    kinds.set(row.name, row.kind);
  }
  const names = JSON.stringify(
    [...kinds].map(([name, kind]) => ({ name, kind })),
  );
  const retyped = await tx.query<{ name: string }>(
    "SELECT h.name FROM hyperparams h JOIN jsonb_to_recordset(?::jsonb) AS p(name text, kind text) " +
      "ON p.name = h.name WHERE h.scope = ? AND p.kind <> h.kind ORDER BY h.name",
    [names, scope],
  );
  if (retyped.length > 0)
    fail(
      STATE_SYNC_CONFLICT,
      `parameter ${retyped.map((row) => row.name).join(", ")} changed kind`,
    );
  await tx.query(
    "INSERT INTO hyperparams (id, scope, name, kind) " +
      "SELECT (SELECT coalesce(max(id), 0) FROM hyperparams) + row_number() OVER (ORDER BY p.name), " +
      "?, p.name, p.kind FROM jsonb_to_recordset(?::jsonb) AS p(name text, kind text) " +
      "WHERE NOT EXISTS (SELECT 1 FROM hyperparams h WHERE h.scope = ? AND h.name = p.name)",
    [scope, names, scope],
  );
  return new Map(
    (
      await tx.query<{ id: number; name: string }>(
        "SELECT id, name FROM hyperparams WHERE scope = ?",
        [scope],
      )
    ).map((row) => [row.name, Number(row.id)]),
  );
}

/** The previous observation bounds a parameter's change; a first
 * observation records a value, not a change. */
export const changedAfter = (previous: number | null) => ({
  extra: [["changed_after", "?::bigint"]] as const,
  extraValues: [previous],
});

/** One `?::jsonb` array of text as a typed, ordered SQL array. */
export const typedArray = (column: string, type: string) =>
  `ARRAY(SELECT e.v::${type} FROM jsonb_array_elements_text(r.${column}) ` +
  `WITH ORDINALITY AS e(v, o) ORDER BY e.o)`;
