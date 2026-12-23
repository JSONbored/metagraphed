// Changelog-feed loader for MCP parity on GET /api/v1/feeds/* (#5592). Reuses
// the exact item builders + filters the REST feed route uses (src/feeds.ts)
// so `get_feed` never diverges from what an RSS/Atom/JSON Feed reader would
// see -- it just returns the items as plain JSON instead of a feed document,
// since JSON is the natural shape for a tool response (RSS/Atom are XML feed-
// reader formats, not something an agent calls a tool to get).
//
// The incidents source is injected as `deps.loadIncidents(ctx)` rather than
// read here directly -- get_global_incidents already sources the identical
// cross-subnet incident ledger via the MCP module's own deps-injected
// observed_at (mcp-server.ts's mcpObservedAt), and this reuses that exact
// wiring instead of a second path that would bypass the module's
// injected-KV convention (see mcp-server.ts's header comment).

import { FILTER_TEXT_MAX_LENGTH } from "../schemas-src/query-params.ts";
import {
  FEED_MAX_ITEMS,
  filterByTag,
  filterSince,
  filterUntil,
  gapsItems,
  incidentItems,
  parseSinceParam,
  registryFeedItems,
  SITE_URL,
  sortAndCap,
  subnetFeedItems,
  type FeedSources,
} from "./feeds.ts";
import { loadUpgradeFeedItems } from "./upgrade-radar.ts";
import { loadChangelog } from "./changelog-mcp.ts";
import type { StorageReadResult } from "../workers/storage.ts";
import {
  FEED_KINDS,
  GetFeedInputSchema,
  GetFeedOutputSchema,
} from "../schemas-src/mcp-tools/feed.ts";
import { inputJsonSchema, outputJsonSchema } from "./mcp-input-schema.ts";

export { FEED_KINDS };
const ENRICHMENT_QUEUE_ARTIFACT = "/metagraph/review/enrichment-queue.json";

export interface FeedMcpError extends Error {
  toolError: true;
  code: string;
}

export function feedMcpError(code: string, message: string): FeedMcpError {
  const error = new Error(message) as FeedMcpError;
  error.toolError = true;
  error.code = code;
  return error;
}

export function requireKind(
  args: Record<string, unknown> | null | undefined,
): string {
  const value = args?.kind;
  if (
    typeof value !== "string" ||
    !(FEED_KINDS as readonly string[]).includes(value)
  ) {
    throw feedMcpError(
      "invalid_params",
      `Argument \`kind\` is required and must be one of: ${FEED_KINDS.join(", ")}.`,
    );
  }
  return value;
}

// `netuid` is required for kind "subnet" (mirrors /api/v1/feeds/subnets/{netuid})
// and meaningless for the other three kinds, which have no per-subnet REST
// variant -- reject it there rather than silently ignoring a param the caller
// thinks is doing something.
export function resolveNetuid(
  args: Record<string, unknown> | null | undefined,
  kind: string,
): number | null {
  const value = args?.netuid;
  if (kind === "subnet") {
    if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
      throw feedMcpError(
        "invalid_params",
        "Argument `netuid` is required and must be a non-negative integer when kind is `subnet`.",
      );
    }
    return value;
  }
  if (value !== undefined && value !== null) {
    throw feedMcpError(
      "invalid_params",
      "Argument `netuid` is only used when kind is `subnet`.",
    );
  }
  return null;
}

// Same strict ISO-8601 contract as the REST feed's ?since=/?until= (a bare
// calendar date for `until` is inclusive of the whole UTC day).
export function optionalTimestampMs(
  args: Record<string, unknown> | null | undefined,
  key: string,
): number | null {
  const value = args?.[key];
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string") {
    throw feedMcpError(
      "invalid_params",
      `Argument \`${key}\` must be an ISO-8601 date or date-time string.`,
    );
  }
  const ms = parseSinceParam(value, { endOfDay: key === "until" });
  if (Number.isNaN(ms)) {
    throw feedMcpError(
      "invalid_params",
      `Argument \`${key}\` must be an ISO-8601 date or date-time, e.g. 2026-06-01 or 2026-06-01T00:00:00Z.`,
    );
  }
  return ms;
}

export function optionalTag(
  args: Record<string, unknown> | null | undefined,
): string | null {
  const value = args?.tag;
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string") {
    throw feedMcpError("invalid_params", "Argument `tag` must be a string.");
  }
  // The ceiling the tool publishes, enforced (#10218). The feed parameters
  // were the last raw JSON Schema on the surface and carried no bound at all;
  // once the route declared one, a tool that advertised it and accepted a
  // longer value would filter to nothing and return a confidently empty page.
  if (value.length > FILTER_TEXT_MAX_LENGTH) {
    throw feedMcpError(
      "invalid_params",
      `Argument \`tag\` must be ${FILTER_TEXT_MAX_LENGTH} characters or fewer.`,
    );
  }
  return value;
}

export function resolveLimit(
  args: Record<string, unknown> | null | undefined,
): number {
  const value = args?.limit;
  if (value === undefined || value === null) return FEED_MAX_ITEMS;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1) {
    throw feedMcpError(
      "invalid_params",
      `Argument \`limit\` must be an integer between 1 and ${FEED_MAX_ITEMS}.`,
    );
  }
  return Math.min(value, FEED_MAX_ITEMS);
}

interface FeedMcpCtx {
  env: Env;
  readArtifact: (env: Env, path: string) => Promise<StorageReadResult>;
}

interface FeedMcpDeps extends FeedSources {
  loadIncidents?: (ctx: FeedMcpCtx) => Promise<unknown>;
  readArtifact?: (env: Env, path: string) => Promise<StorageReadResult>;
}

// A missing/unreadable changelog degrades to an empty registry feed, same as
// the REST route's readData -- get_feed's "what changed" framing is about the
// feed being empty, not the tool erroring out from under an agent.
async function loadChangelogForFeed(ctx: FeedMcpCtx): Promise<unknown> {
  return loadChangelog(ctx).catch(() => null);
}

async function loadGapsQueueForFeed(
  ctx: FeedMcpCtx,
  { readArtifact }: FeedMcpDeps = {},
): Promise<unknown> {
  const read = readArtifact ?? ctx.readArtifact;
  const result = await read(ctx.env, ENRICHMENT_QUEUE_ARTIFACT);
  return result?.ok ? result.data : null;
}

export interface FeedItem {
  id: string;
  url: string;
  title: string;
  summary: string;
  timestamp: string;
  tags: string[];
}

export interface FeedResult {
  kind: string;
  netuid: number | null;
  filters: {
    tag: string | null;
    since: unknown;
    until: unknown;
    limit: number;
  };
  returned: number;
  items: FeedItem[];
}

export async function loadFeedItems(
  ctx: FeedMcpCtx,
  args: Record<string, unknown> | null | undefined,
  deps: FeedMcpDeps = {},
): Promise<FeedResult> {
  const kind = requireKind(args);
  const netuid = resolveNetuid(args, kind);
  const tag = optionalTag(args);
  const sinceMs = optionalTimestampMs(args, "since");
  const untilMs = optionalTimestampMs(args, "until");
  const limit = resolveLimit(args);

  let items: FeedItem[];
  if (kind === "registry") {
    items = await registryFeedItems(
      ctx.env,
      await loadChangelogForFeed(ctx),
      deps,
    );
  } else if (kind === "incidents") {
    items = incidentItems(await deps.loadIncidents?.(ctx));
  } else if (kind === "gaps") {
    items = gapsItems(await loadGapsQueueForFeed(ctx, deps));
  } else if (kind === "upgrades") {
    items = await loadUpgradeFeedItems(ctx.env, { siteUrl: SITE_URL });
  } else {
    const [changelog, incidents] = await Promise.all([
      loadChangelogForFeed(ctx),
      deps.loadIncidents?.(ctx),
    ]);
    // requireKind leaves only "subnet", whose netuid resolveNetuid required.
    items = await subnetFeedItems(ctx.env, netuid!, changelog, incidents, deps);
  }

  items = filterByTag(items, tag);
  items = filterSince(items, sinceMs);
  items = filterUntil(items, untilMs);
  items = sortAndCap(items, limit);

  return {
    kind,
    netuid,
    filters: {
      tag,
      since: args?.since ?? null,
      until: args?.until ?? null,
      limit,
    },
    returned: items.length,
    items,
  };
}

export const GET_FEED_INSTRUCTIONS =
  'Use get_feed for "what changed" / changelog discovery -- registry changes, ' +
  "operational incidents, coverage gaps, runtime upgrade activity, or one " +
  "subnet's combined feed, each as " +
  "chronological items with an id/url/title/summary/timestamp/tags, filterable " +
  "by tag/since/until (mirrors the JSON Feed variant of GET /api/v1/feeds/*), ";

export const GET_FEED_MCP_TOOL = {
  name: "get_feed",
  title: "Get changelog feed items",
  description:
    'Fetch registry "what changed" items as structured JSON: registry changes ' +
    "(subnets/artifacts/coverage added, removed, renamed, or updated), " +
    "operational incidents (surface downtime), coverage gaps (ranked " +
    "enrichment targets), or one subnet's combined registry+incidents feed. " +
    "As on REST, the registry feed also carries runtime upgrades, revenue and " +
    "declared-wallet movement, and a subnet's feed its chain news. " +
    "Each item has an id, url, title, summary, timestamp, and tags. Filter by " +
    "tag, and narrow the window with since/until (ISO-8601); page with limit " +
    '(1-50). Use this for incremental "what\'s new since I last checked" ' +
    "polling instead of re-fetching and diffing the full registry. Mirrors the " +
    "JSON Feed variant of GET /api/v1/feeds/registry, /api/v1/feeds/incidents, " +
    "/api/v1/feeds/gaps, /api/v1/feeds/upgrades, and " +
    "/api/v1/feeds/subnets/{netuid}. The `upgrades` kind carries Bittensor " +
    "runtime upgrade activity -- subtensor releases, observed mainnet/testnet " +
    "spec-version changes, and BIT documents -- and reports observed states " +
    "only: no deploy date is predicted, because none is published.",
  inputSchema: inputJsonSchema(GetFeedInputSchema),
};

export const GET_FEED_OUTPUT_SCHEMA = outputJsonSchema(GetFeedOutputSchema);
