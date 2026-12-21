// Network-wide economics collection loader for REST + MCP parity.
// Pure orchestration over resolveLiveEconomics + applyQueryFilters; MCP/REST
// handlers keep tier precedence and envelope wiring.

import { LEGACY_EMISSION_SHARE_DESCRIPTION } from "../schemas-src/legacy-emission-share.ts";
import { clampToolLimit } from "../workers/request-params.ts";
import { applyMcpQueryFilters, type Row } from "./mcp-list-query.ts";
import type { StorageReadResult } from "../workers/storage.ts";
import { API_QUERY_COLLECTIONS } from "./contracts.ts";
import {
  resolveLiveEconomics,
  withSpotPricedEconomics,
} from "./health-serving.ts";
import {
  GetEconomicsInputSchema,
  GetEconomicsOutputSchema,
} from "../schemas-src/mcp-tools/get-economics.ts";
import { inputJsonSchema, outputJsonSchema } from "./mcp-input-schema.ts";

const ECONOMICS_SORT_FIELDS = API_QUERY_COLLECTIONS.economics.sort_fields;

export interface NetworkEconomicsError extends Error {
  networkEconomics: true;
  code: string;
}

export function networkEconomicsError(
  code: string,
  message: string,
): NetworkEconomicsError {
  const err = new Error(message) as NetworkEconomicsError;
  err.code = code;
  err.networkEconomics = true;
  return err;
}

function optionalString(
  args: Record<string, unknown> | null | undefined,
  key: string,
): string | null {
  const value = args?.[key];
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || value.trim() === "") {
    throw networkEconomicsError(
      "invalid_params",
      `Argument \`${key}\` must be a non-empty string when provided.`,
    );
  }
  return value.trim();
}

function optionalEnum(
  args: Record<string, unknown> | null | undefined,
  key: string,
  // `readonly` since QUERY_ENUMS became `as const` (#10060) -- the vocabularies
  // are frozen tuples now so a consumer can hand one to `z.enum()` rather than
  // writing the values out again.
  allowed: readonly string[],
): string | null {
  const value = args?.[key];
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || !allowed.includes(value)) {
    throw networkEconomicsError(
      "invalid_params",
      `Argument \`${key}\` must be one of: ${allowed.join(", ")}.`,
    );
  }
  return value;
}

export function economicsQueryUrl(
  args: Record<string, unknown> | null | undefined,
): URL {
  const url = new URL("https://mcp.internal/economics");
  if (args?.netuid !== undefined) {
    const netuid = args.netuid;
    if (typeof netuid !== "number" || !Number.isInteger(netuid) || netuid < 0) {
      throw networkEconomicsError(
        "invalid_params",
        "netuid must be a non-negative integer.",
      );
    }
    url.searchParams.set("netuid", String(netuid));
  }
  const q = optionalString(args, "q");
  if (q) url.searchParams.set("q", q);
  const registrationAllowed = optionalEnum(args, "registration_allowed", [
    "true",
    "false",
  ]);
  if (registrationAllowed) {
    url.searchParams.set("registration_allowed", registrationAllowed);
  }
  const sort = optionalEnum(args, "sort", ECONOMICS_SORT_FIELDS);
  if (sort) url.searchParams.set("sort", sort);
  const order = optionalEnum(args, "order", ["asc", "desc"]);
  if (order) url.searchParams.set("order", order);
  const fields = optionalString(args, "fields");
  if (fields) url.searchParams.set("fields", fields);
  if (args?.limit !== undefined) {
    url.searchParams.set(
      "limit",
      String(clampToolLimit(args.limit, 100, 1000)),
    );
  }
  if (args?.cursor !== undefined) {
    const cursor = args.cursor;
    if (typeof cursor !== "number" || !Number.isInteger(cursor) || cursor < 0) {
      throw networkEconomicsError(
        "invalid_params",
        "cursor must be a non-negative integer.",
      );
    }
    url.searchParams.set("cursor", String(cursor));
  }
  return url;
}

interface NetworkEconomicsCtx {
  env: Env;
  readArtifact: (env: Env, path: string) => Promise<StorageReadResult>;
  // Forwarded verbatim to resolveLiveHealth; declared as its producer
  // actually returns rather than as its consumer wished (#11339).
  readHealthKv?: (env: Env, key: string) => Promise<unknown>;
}

interface NetworkEconomicsDeps {
  contractVersion: (ctx: NetworkEconomicsCtx) => unknown;
  readOptionalArtifact: (
    ctx: NetworkEconomicsCtx,
    path: string,
  ) => Promise<unknown>;
}

export interface NetworkEconomicsResult {
  source: string;
  captured_at: unknown;
  network: unknown;
  summary: unknown;
  chain_state?: unknown;
  subnets: Row[];
  total: unknown;
  returned: unknown;
  limit: unknown;
  cursor: unknown;
  next_cursor: unknown;
  sort: unknown;
  order: unknown;
}

export async function loadNetworkEconomics(
  ctx: NetworkEconomicsCtx,
  args: Record<string, unknown> | null | undefined,
  deps: NetworkEconomicsDeps,
): Promise<NetworkEconomicsResult> {
  // Validate/build the list-query URL before any tier I/O so invalid_params
  // (netuid, cursor, sort, …) never triggers live-KV or R2 reads.
  const queryUrl = economicsQueryUrl(args);
  const live = await resolveLiveEconomics({
    readHealthKv: ctx.readHealthKv,
    env: ctx.env,
    contractVersion: deps.contractVersion(ctx),
  });
  let blob: unknown = live?.data;
  let source: string | null = live?.source ?? null;
  if (!blob) {
    blob = await deps.readOptionalArtifact(ctx, "/metagraph/economics.json");
    source = "r2-fallback";
  }
  if (!blob || typeof blob !== "object") {
    throw networkEconomicsError("not_found", "Economics snapshot unavailable.");
  }
  // Spot on every row (#9408 completion), derived BEFORE the query filters so a
  // `fields` projection treats it like any other column — selectable, and
  // dropped from a narrowed row rather than force-appended to it.
  const transformed = applyMcpQueryFilters(
    withSpotPricedEconomics(blob as Row) as Record<string, unknown>,
    queryUrl,
    "economics",
    [],
  );
  if (transformed.error) {
    throw networkEconomicsError("invalid_params", transformed.error.message);
  }
  const data = transformed.data as Record<string, unknown>;
  const meta = transformed.meta as Record<string, unknown>;
  const page = (meta.pagination as Record<string, unknown>) || {};
  const subnets = Array.isArray(data.subnets) ? (data.subnets as Row[]) : [];
  const subnetLen = subnets.length;
  return {
    source: source || "r2-fallback",
    captured_at: data.captured_at ?? null,
    network: data.network ?? null,
    summary: data.summary ?? null,
    chain_state: data.chain_state,
    subnets,
    total: page.total ?? subnetLen,
    returned: page.returned ?? subnetLen,
    limit: page.limit ?? subnetLen,
    cursor: page.cursor ?? 0,
    next_cursor: page.next_cursor ?? null,
    sort: page.sort ?? null,
    order: page.order ?? null,
  };
}

export const GET_ECONOMICS_INSTRUCTIONS =
  "get_economics the live network-wide economics " +
  "scorecard (filterable/sortable per-subnet rows), ";

export const GET_ECONOMICS_MCP_TOOL = {
  name: "get_economics",
  title: "Get network-wide subnet economics",
  description:
    "Fetch the live network-wide economics scorecard: per-subnet validator " +
    "and miner counts, registration cost and whether registration is open, open " +
    "slots, stake, alpha price, emission share, and summary totals. When " +
    "available, chain_state includes the annual pool liquidity tax rate in " +
    "basis points, lending settings and the staker yield EMA half-life in " +
    "blocks. Check staker_yield_half_life_defaulted for a runtime default. " +
    "tao_removal includes previous-block burn and recycling in rao, plus " +
    "the signed opening issuance gap. From Finney 508 " +
    "the stored short APR has no effect on interest. Served " +
    "live from the economics tier (~3h), falling back to the latest committed " +
    "snapshot. Filter by netuid or registration_allowed, search by name/slug " +
    "(q), sort with sort + order, and page with limit (1-1000) / cursor. " +
    "Mirrors GET /api/v1/economics. " +
    LEGACY_EMISSION_SHARE_DESCRIPTION,
  inputSchema: inputJsonSchema(GetEconomicsInputSchema),
};

export const GET_ECONOMICS_OUTPUT_SCHEMA = outputJsonSchema(
  GetEconomicsOutputSchema,
);
