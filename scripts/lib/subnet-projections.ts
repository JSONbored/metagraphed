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
    fields: ["netuid", "hash", "drift_status"],
  },
};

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
      for (const field of fields) {
        const value = result[field];
        if (value == null || !isDeepStrictEqual(value, matches[0][field]))
          return `mcp and ${source} lack a shared ${field} for ${key} ${id}`;
      }
    }
  }
  return null;
}
