// Search list loader for MCP parity on GET /api/v1/search.
// Applies the same list-query transforms as the REST route over the baked
// /metagraph/search.json artifact (full documents WITH the per-document token
// blobs) — the same subnet/surface/provider corpus search_subnets reads but
// without its subnet-only filter, and unlike list_search_index it keeps tokens.

import { clampToolLimit } from "../workers/request-params.ts";
import { applyMcpQueryFilters, type Row } from "./mcp-list-query.ts";
import type { StorageReadResult } from "../workers/storage.ts";
import { API_QUERY_COLLECTIONS } from "./contracts.ts";
import {
  ListSearchInputSchema,
  ListSearchOutputSchema,
} from "../schemas-src/mcp-tools/search-documents.ts";
import { inputJsonSchema, outputJsonSchema } from "./mcp-input-schema.ts";

export const SEARCH_ARTIFACT = "/metagraph/search.json";

const DOCUMENT_SORT_FIELDS = API_QUERY_COLLECTIONS.documents.sort_fields;

export interface SearchMcpError extends Error {
  toolError: true;
  code: string;
}

export function searchMcpError(code: string, message: string): SearchMcpError {
  const error = new Error(message) as SearchMcpError;
  error.toolError = true;
  error.code = code;
  return error;
}

function optionalString(
  args: Record<string, unknown> | null | undefined,
  key: string,
): string | null {
  const value = args?.[key];
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || value.trim() === "") {
    throw searchMcpError(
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
    throw searchMcpError(
      "invalid_params",
      `Argument \`${key}\` must be one of: ${allowed.join(", ")}.`,
    );
  }
  return value;
}

export function searchQueryUrl(
  args: Record<string, unknown> | null | undefined,
): URL {
  const url = new URL("https://mcp.internal/search");
  const q = optionalString(args, "q");
  if (q) url.searchParams.set("q", q);
  const sort = optionalEnum(args, "sort", DOCUMENT_SORT_FIELDS);
  if (sort) url.searchParams.set("sort", sort);
  const order = optionalEnum(args, "order", ["asc", "desc"]);
  if (order) url.searchParams.set("order", order);
  const fields = optionalString(args, "fields");
  if (fields) url.searchParams.set("fields", fields);
  if (args?.limit !== undefined) {
    url.searchParams.set("limit", String(clampToolLimit(args.limit, 50, 100)));
  }
  if (args?.cursor !== undefined) {
    const cursor = args.cursor;
    if (typeof cursor !== "number" || !Number.isInteger(cursor) || cursor < 0) {
      throw searchMcpError(
        "invalid_params",
        "cursor must be a non-negative integer.",
      );
    }
    url.searchParams.set("cursor", String(cursor));
  }
  const type = optionalEnum(args, "type", ["subnet", "surface", "provider"]);
  if (type) url.searchParams.set("type", type);
  if (args?.netuid !== undefined) {
    if (
      typeof args.netuid !== "number" ||
      !Number.isInteger(args.netuid) ||
      (args.netuid as number) < 0
    ) {
      throw searchMcpError(
        "invalid_params",
        "netuid must be a non-negative integer.",
      );
    }
    url.searchParams.set("netuid", String(args.netuid));
  }
  return url;
}

export interface SearchListResult {
  generated_at: unknown;
  notes: unknown;
  documents: Row[];
  total: unknown;
  returned: unknown;
  limit: unknown;
  cursor: unknown;
  next_cursor: unknown;
  sort: unknown;
  order: unknown;
}

export async function loadSearchList(
  ctx: {
    env: Env;
    readArtifact: (env: Env, path: string) => Promise<StorageReadResult>;
  },
  args: Record<string, unknown> | null | undefined,
  {
    readArtifact,
  }: {
    readArtifact?: (env: Env, path: string) => Promise<StorageReadResult>;
  } = {},
): Promise<SearchListResult> {
  const queryUrl = searchQueryUrl(args);
  const read = readArtifact ?? ctx.readArtifact;
  const result = await read(ctx.env, SEARCH_ARTIFACT);
  if (!result?.ok) {
    const code =
      (result as { code?: string } | undefined)?.code || "artifact_unavailable";
    if (code === "artifact_not_found") {
      throw searchMcpError("not_found", "Search snapshot unavailable.");
    }
    throw searchMcpError(code, `Could not load ${SEARCH_ARTIFACT} (${code}).`);
  }
  const blob = result.data;
  if (!blob || typeof blob !== "object") {
    throw searchMcpError("not_found", "Search snapshot unavailable.");
  }
  const transformed = applyMcpQueryFilters(
    blob as Record<string, unknown>,
    queryUrl,
    "documents",
    [],
  );
  if (transformed.error) {
    throw searchMcpError("invalid_params", transformed.error.message);
  }
  const data = transformed.data as Record<string, unknown>;
  const meta = transformed.meta as Record<string, unknown>;
  const page = (meta.pagination as Record<string, unknown>) || {};
  const rows = Array.isArray(data.documents) ? (data.documents as Row[]) : [];
  const rowLen = rows.length;
  return {
    generated_at: data.generated_at ?? null,
    notes: data.notes ?? null,
    documents: rows,
    total: page.total ?? rowLen,
    returned: page.returned ?? rowLen,
    limit: page.limit ?? rowLen,
    cursor: page.cursor ?? 0,
    next_cursor: page.next_cursor ?? null,
    sort: page.sort ?? null,
    order: page.order ?? null,
  };
}

export const LIST_SEARCH_INSTRUCTIONS =
  "Use list_search to keyword-search the full registry index across subnets, " +
  "surfaces, AND providers together (mirrors GET /api/v1/search), ";

export const LIST_SEARCH_MCP_TOOL = {
  name: "list_search",
  title: "Search subnets, surfaces and providers by keyword",
  description:
    "Keyword-search the full registry search index: subnet, surface, and " +
    "provider documents with their per-document token blobs, mirroring " +
    "GET /api/v1/search. Filter with q, type, netuid; sort with sort + order; " +
    "project with fields; and page with limit (1-100) / cursor. Unlike " +
    "search_subnets — which reads the same artifact but only ever returns subnet " +
    "hits — this spans all three document types, so it works to find surfaces and " +
    "providers even when the AI layer semantic_search depends on is not configured. " +
    "Unlike list_search_index, which serves the slim variant without token blobs, " +
    "this keeps the full documents. Use semantic_search for meaning-based discovery.",
  inputSchema: inputJsonSchema(ListSearchInputSchema),
};

export const LIST_SEARCH_OUTPUT_SCHEMA = outputJsonSchema(
  ListSearchOutputSchema,
);
