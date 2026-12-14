// A ranked result or detail is a projection of its source index. Compare the
// actual records it names, without equating a result count to the index size.
import { isDeepStrictEqual } from "node:util";
import { SUBJECTS } from "../conformance-subjects.ts";

type Row = Record<string, unknown>;

const MARKS = [
  "block",
  "alpha_price_tao",
  "spot_price_tao",
  "moving_price_pinned",
  "emission_share",
  "miner_count",
  "validator_count",
];

interface Projection {
  search?: string;
  query?: string;
  args: (index: Row) => Row | null;
  collection: string;
  fields: string[];
}

function rows(value: unknown): Row[] {
  return Array.isArray(value)
    ? value.filter((row) => row && typeof row === "object")
    : [];
}

const catalog = {
  collection: "subnets",
  fields: ["slug", "name", "callable_count", "service_kinds"],
};

const netuid = Number(SUBJECTS.netuid);
const q = String(SUBJECTS.q);

export function sharedEconomicsBlock([rest, mcp, graphql]: Row[]): boolean {
  const block = rows([mcp.economics])[0]?.block;
  if (!Number.isSafeInteger(block)) return false;
  return [rest, graphql].every((index) => {
    const subnet = rows(index.subnets).find((row) => row.netuid === netuid);
    return subnet?.block === block;
  });
}

export const SUBNET_PROJECTIONS: Record<string, Projection> = {
  search_subnets: {
    search: new URLSearchParams({ type: "subnet", q, limit: "100" }).toString(),
    query: `{ search(type: "subnet", q: ${JSON.stringify(q)}, limit: 100) { documents { netuid slug title } } }`,
    args: () => ({ q, limit: 5 }),
    collection: "documents",
    fields: ["slug", "title"],
  },
  find_subnets_by_capability: {
    ...catalog,
    args: () => ({ capability: "data", limit: 5 }),
  },
  find_subnet_for_task: {
    ...catalog,
    args: () => ({ task: "data", limit: 5 }),
  },
  get_subnet_economics: {
    search: `netuid=${netuid}`,
    query: `{ economics(netuid: ${netuid}) { subnets { netuid ${MARKS.join(" ")} } } }`,
    args: () => ({ netuid }),
    collection: "subnets",
    fields: MARKS,
  },
  get_api_schema: {
    args: (index) => {
      const capture = rows(index.schemas).find(
        (row) => row.status === "captured" && row.surface_id && row.hash,
      );
      return capture ? { surface_id: capture.surface_id } : null;
    },
    collection: "schemas",
    fields: ["netuid", "hash"],
  },
};

function validDrift(row: Row): boolean {
  const previous = row.previous_hash;
  if (typeof row.hash !== "string" || !row.hash) return false;
  if (previous === null) return row.drift_status === "new";
  if (typeof previous !== "string" || !previous) return false;
  return row.drift_status === (previous === row.hash ? "unchanged" : "changed");
}

// Drift describes a transition, not the document. A later capture of the
// same document can be unchanged after the index first observed a change.
// Require the intervening hash link, and never accept a stale detail.
function linkedCapture(entry: Row, detail: Row): boolean {
  const snapshot = rows([entry.snapshot])[0];
  if (!snapshot || !validDrift(entry) || !validDrift(detail)) return false;
  const keys = ["surface_id", "hash", "previous_hash", "drift_status"];
  if (keys.some((key) => snapshot[key] !== entry[key])) return false;
  const indexed = Date.parse(String(snapshot.observed_at));
  const captured = Date.parse(String(detail.observed_at));
  if (captured === indexed) return detail.previous_hash === entry.previous_hash;
  return captured > indexed && detail.previous_hash === entry.hash;
}

export function projectionIssue(
  tool: string,
  args: Row,
  rest: Row,
  mcp: Row,
  graphql: Row,
): string | null {
  const projection = SUBNET_PROJECTIONS[tool];
  if (!projection) return null;
  const { collection, fields } = projection;
  const key = collection === "schemas" ? "surface_id" : "netuid";
  let results: Row[];
  if (tool === "get_api_schema") {
    if (!args.surface_id || mcp.surface_id !== args.surface_id || !mcp.document)
      return "missing or wrong captured schema";
    results = [mcp];
  } else if (tool === "get_subnet_economics") {
    results = rows([mcp.economics]);
    if (mcp.netuid !== args.netuid || results[0]?.netuid !== args.netuid)
      return "missing or wrong subnet economics";
  } else {
    if (!Array.isArray(mcp.results)) return "missing ranked results";
    results = rows(mcp.results);
    if (
      !results.length ||
      results.length !== mcp.count ||
      results.length !== mcp.results.length
    )
      return "missing or inconsistent ranked results";
  }
  const seen = new Set<unknown>();
  for (const result of results) {
    const id = result[key];
    if (id == null || seen.has(id)) return `missing or duplicate ${key}`;
    seen.add(id);
    for (const [source, index] of Object.entries({ rest, graphql })) {
      const matches = rows(index[collection]).filter((row) => row[key] === id);
      if (matches.length !== 1)
        return `${source} has ${matches.length} rows for ${key} ${id}`;
      if (tool === "get_api_schema" && !linkedCapture(matches[0], result))
        return `mcp schema drift does not follow the ${source} capture for ${id}`;
      for (const field of fields) {
        const value = result[field];
        if (value == null || !isDeepStrictEqual(value, matches[0][field]))
          return `mcp and ${source} lack a shared ${field} for ${key} ${id}`;
      }
    }
  }
  return null;
}
