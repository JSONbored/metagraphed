// The shape triage for a tool's answer: the row set a caller would read, and the
// three shapes that have indicated a defect here (no rows, a field null on
// every row, a field frozen at one value). From the opt-in smoke sweep of #9455,
// which retired once scripts/check-mcp-conformance.ts listed and called every
// read tool; the conformance run carries this as its SUSPECT list.
//
// A TRIAGE LIST, NOT A VERDICT. The heuristic is deliberately noisy, because a
// quiet one would miss the bugs it is for. `UNIFORM(netuid)` on a tool filtered
// BY netuid is expected, not a finding; so is `ALL_NULL` on a field that is
// genuinely null for the one example account. Every flag has to be confirmed by
// hand against the tool's contract before it becomes a bug report -- during the
// original sweep, two flags were written up as defects before that step and
// were wrong. So a flag never fails a run.
//
// Only ONE row set per response is examined. A tool returning several
// (get_registry_leaderboards has `boards.healthiest`, `boards.open`, ...) is
// judged on the first alone; the reported path names which one was read.

// Same `Row` precedent as scripts/lib.ts.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>;

// A field only reads as suspiciously UNIFORM once there are enough rows for
// "every row is identical" to mean something. Below this, one shared value is
// unremarkable.
const UNIFORM_MIN_ROWS = 5;
// How deep a row array can sit before it stops being payload and starts being
// metadata. Real row sets are shallow (`subnets`, `data.blocks`,
// `data.boards.healthiest` at the deepest); schema descriptors are not. Children
// past this depth are never enqueued, so nothing below it can be picked at all.
const MAX_ROW_ARRAY_DEPTH = 3;

// Finds the row set a caller would actually read. Two rules, both learned from
// false positives this produced against production:
//
// 1. A NON-EMPTY array of objects wins over an empty one. `[].every(...)` is
//    true, so an empty array of anything -- `warnings: []`, `labels: []` --
//    is structurally indistinguishable from an empty row set, and picking one
//    reports EMPTY on a tool that returned a full payload. An empty array is
//    only accepted when the response has no populated row set anywhere within
//    reach, which is exactly when EMPTY is the honest answer.
// 2. Nothing deeper than MAX_ROW_ARRAY_DEPTH counts. Payload rows sit near the
//    root; deep arrays are metadata. get_adapter's only arrays are schema
//    descriptors at depth 5 (`snapshot.dimensions.crown.shape.array_fields`),
//    and treating those as its row set flagged a healthy tool EMPTY.
//
// Breadth-first, so the shallowest match wins, with ties broken on insertion
// order -- the result is deterministic run to run.
export function findFirstRowArray(
  value: unknown,
  basePath = "",
): { path: string; rows: Row[] } | null {
  const queue: { value: unknown; path: string; depth: number }[] = [
    { value, path: basePath, depth: 0 },
  ];
  let emptyFallback: { path: string; rows: Row[] } | null = null;
  while (queue.length > 0) {
    const node = queue.shift();
    if (!node) break;
    if (Array.isArray(node.value)) {
      if (node.value.length === 0) {
        emptyFallback ??= { path: node.path || "$", rows: [] };
        continue;
      }
      if (node.value.every((item) => isPlainObject(item))) {
        return { path: node.path || "$", rows: node.value as Row[] };
      }
    }
    if (node.depth >= MAX_ROW_ARRAY_DEPTH) continue;
    if (Array.isArray(node.value)) {
      for (const [index, item] of node.value.entries()) {
        queue.push({
          value: item,
          path: `${node.path}[${index}]`,
          depth: node.depth + 1,
        });
      }
    } else if (isPlainObject(node.value)) {
      for (const [key, child] of Object.entries(node.value)) {
        queue.push({
          value: child,
          path: node.path ? `${node.path}.${key}` : key,
          depth: node.depth + 1,
        });
      }
    }
  }
  return emptyFallback;
}

export type RowFlag =
  | { kind: "EMPTY" }
  | { kind: "ALL_NULL"; fields: string[] }
  | { kind: "UNIFORM"; fields: string[] };

// Flags the three shapes that have actually indicated a defect here: no rows at
// all, a declared field that is null on every row, and a field frozen at one
// value across enough rows to be odd. ALL_NULL takes precedence over UNIFORM
// for the same field -- an all-null field is trivially uniform, and reporting
// it twice just makes the triage list noisier.
export function flagRows(rows: Row[]): RowFlag[] {
  if (rows.length === 0) {
    return [{ kind: "EMPTY" }];
  }
  const fields = new Set<string>();
  for (const row of rows) {
    for (const key of Object.keys(row)) fields.add(key);
  }
  const allNull: string[] = [];
  const uniform: string[] = [];
  for (const field of fields) {
    const values = rows.map((row) => row[field]);
    if (values.every((value) => value === null || value === undefined)) {
      allNull.push(field);
      continue;
    }
    if (rows.length < UNIFORM_MIN_ROWS) continue;
    const first = JSON.stringify(values[0]);
    if (values.every((value) => JSON.stringify(value) === first)) {
      uniform.push(field);
    }
  }
  const flags: RowFlag[] = [];
  if (allNull.length > 0) flags.push({ kind: "ALL_NULL", fields: allNull });
  if (uniform.length > 0) flags.push({ kind: "UNIFORM", fields: uniform });
  return flags;
}

export function formatFlags(flags: RowFlag[]): string {
  return flags
    .map((flag) =>
      flag.kind === "EMPTY"
        ? "EMPTY"
        : `${flag.kind}(${flag.fields.join(",")})`,
    )
    .join(" ");
}

function isPlainObject(value: unknown): value is Row {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
