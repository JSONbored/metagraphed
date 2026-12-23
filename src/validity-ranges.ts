// The validity-range write of ADR 0029 section 2, for any `state` family whose
// rows are a key and its values: one observation of the whole family at a
// finalized block becomes at most one closed row and one opened row per key
// that changed, so history costs a row per change, not a row per capture.
//
// A capture hands this the family's rows as it read them at block N. In one
// statement each, inside the caller's transaction:
//
//   close  every current row whose key the observation does not hold, or holds
//          with other values, at N (valid_to is exclusive);
//   open   a row from N for every key the observation holds with no current
//          row left, which after the close is every new or changed key.
//
// Values compare with IS NOT DISTINCT FROM, so a NULL that stays NULL is no
// change. Keys and values cross as JSON text and are cast in SQL: a bytea as
// hex without its 0x, a numeric as its decimal text, so no u64 passes through
// a JavaScript number. The column names are this module's callers' constants,
// never input.

import { jsonbParam } from "./jsonb-param.ts";

export type RangeColumnType =
  "integer" | "bigint" | "numeric" | "boolean" | "text" | "bytea";

export interface RangeColumn {
  name: string;
  type: RangeColumnType;
}

export interface RangeFamily {
  /** The `state.observations` family this table's watermark is kept under. */
  family: string;
  /** Unqualified: the `state` source's search_path names the schema. */
  table: string;
  /** Empty for a family that is one value at a time (a chain-wide switch). */
  keys: readonly RangeColumn[];
  values: readonly RangeColumn[];
}

export interface RangeTransaction {
  query<T = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<T[]>;
}

const NAME = /^[a-z][a-z0-9_]{0,62}$/;

function checked(family: RangeFamily): RangeFamily {
  for (const name of [
    family.table,
    ...family.keys.map((c) => c.name),
    ...family.values.map((c) => c.name),
  ])
    if (!NAME.test(name))
      throw new TypeError(`validity range column ${name} is not a name`);
  return family;
}

/** How a column reads out of jsonb_to_recordset, and how it is cast to its
 * table type. */
export function recordType(column: RangeColumn): string {
  return column.type === "integer" || column.type === "boolean"
    ? column.type
    : "text";
}
export function cast(column: RangeColumn, alias: string): string {
  const value = `${alias}.${column.name}`;
  switch (column.type) {
    case "bytea":
      return `decode(${value}, 'hex')`;
    case "numeric":
      return `${value}::numeric`;
    case "bigint":
      return `${value}::bigint`;
    default:
      return value;
  }
}

/** The observation as a derived table `r` with its columns at their table
 * types. */
function incoming(family: RangeFamily): string {
  const columns = [...family.keys, ...family.values];
  return (
    `(SELECT ${columns.map((c) => `${cast(c, "j")} AS ${c.name}`).join(", ")} ` +
    `FROM jsonb_to_recordset(?::jsonb) AS j(${columns
      .map((c) => `${c.name} ${recordType(c)}`)
      .join(", ")}))`
  );
}

function tuple(columns: readonly RangeColumn[], alias: string): string {
  return `(${columns.map((c) => `${alias}.${c.name}`).join(", ")})`;
}

function sameKey(family: RangeFamily, a: string, b: string): string {
  return family.keys.length === 0
    ? "TRUE"
    : `${tuple(family.keys, a)} = ${tuple(family.keys, b)}`;
}

function sameValues(family: RangeFamily, a: string, b: string): string {
  return `${tuple(family.values, a)} IS NOT DISTINCT FROM ${tuple(family.values, b)}`;
}

export interface RangeWriteOutcome {
  closed: number;
  opened: number;
}

/**
 * Write one family's observation at `block` as validity ranges. The caller
 * holds the family's lock and has checked its watermark is below `block`; a
 * family that did not read whole must not be written at all, since its
 * missing keys would close rows the chain still holds.
 */
export async function writeValidityRanges(
  tx: RangeTransaction,
  family: RangeFamily,
  block: number,
  rows: readonly Record<string, unknown>[],
): Promise<RangeWriteOutcome> {
  const f = checked(family);
  const json = jsonbParam(rows);
  const closed = await tx.query<{ n: number }>(
    `WITH r AS ${incoming(f)}, closed AS (UPDATE ${f.table} t SET valid_to = ? ` +
      `WHERE t.valid_to IS NULL AND NOT EXISTS (SELECT 1 FROM r WHERE ` +
      `${sameKey(f, "r", "t")} AND ${sameValues(f, "r", "t")}) RETURNING 1) ` +
      "SELECT count(*)::integer AS n FROM closed",
    [json, block],
  );
  const opened = await tx.query<{ n: number }>(
    `WITH r AS ${incoming(f)}, opened AS (INSERT INTO ${f.table} ` +
      `(${[...f.keys.map((c) => c.name), "valid_from", ...f.values.map((c) => c.name)].join(", ")}) ` +
      `SELECT ${[...f.keys.map((c) => `r.${c.name}`), "?", ...f.values.map((c) => `r.${c.name}`)].join(", ")} ` +
      `FROM r WHERE NOT EXISTS (SELECT 1 FROM ${f.table} t WHERE t.valid_to IS NULL ` +
      `AND ${sameKey(f, "t", "r")}) RETURNING 1) SELECT count(*)::integer AS n FROM opened`,
    [json, block],
  );
  return { closed: closed[0].n, opened: opened[0].n };
}
