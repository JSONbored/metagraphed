// Do the three surfaces answer the same question with the same NUMBER? (#10217)
//
// Schema parity is proven three ways -- REST<->MCP inputs (#10064), SDL<->routes
// (#10065), each response against its own schema (conformance:mcp,
// conformance:graphql). Not one of them compares the VALUES. Every gate asks
// "is this the right shape?"; none asks "is this the right number?"
//
// An empty array is schema-valid on all three surfaces, which is why #10200
// (`surfaces: []` on two of three) and #10246 (`chain_transfers` 0 against its
// REST twin's 2,859,197 in the same second) both survived every static check
// and were found by hand.
//
// WHAT IS COMPARED. For each triple that already DECLARES it mirrors the
// others -- `MCP_TOOL_ROUTES` on one side, the SDL's `Mirrors GET` annotation
// on the other -- the top-level scalars each surface publishes, plus whether an
// array is empty on one surface and not another. Nested comparison is
// deliberately out: the three surfaces legitimately shape their nesting
// differently (GraphQL renames a page's rows to `items`), and a deep diff would
// report that as a defect on every route. The finalized extrinsic witness below
// also compares its ordered event payload, whose shape is shared.
//
// OUT OF BAND, like its three siblings, and for the same reason: it needs
// production data, and a check that cannot run on a pull request should not
// pretend to.
import { isDeepStrictEqual } from "node:util";
import { buildSchema } from "graphql";
import { mcpProbeRequest, prepareMcpProbe } from "./mcp-probe-request.ts";
import { mcpRpc } from "./mcp-catalog.ts";
import { verifyActivity } from "./lib/finney-activity.ts";
import { finneyRegistrations } from "./lib/finney-registrations.ts";
import {
  catalogIndex,
  catalogRead,
  compareDirectory,
  compareRegistrations,
  compareSurfaceHistory,
  compareTimeline,
  compareTurnoverPages,
  readWithRetry,
  subnetPageQuery,
  surfaceHistoryQuery,
  turnoverPageQuery,
} from "./lib/finney-catalog.ts";
import { SURFACE_HISTORY_LIMIT_MAX } from "../src/route-limits.ts";
import {
  projectionIssue,
  sharedEconomicsBlock,
  SUBNET_PROJECTIONS,
} from "./lib/subnet-projections.ts";
import { SDL } from "../generated/graphql/schema.ts";
import { MCP_TOOL_ROUTES } from "../src/mcp-route-map.ts";
import {
  isQueryComplexityError,
  planAll,
  type FieldPlan,
} from "./check-graphql-conformance.ts";
import {
  concreteRoute,
  REGISTRY_FEED,
  toolArguments,
} from "./conformance-subjects.ts";

type Row = Record<string, unknown>;

/** Read a nested key off an untyped body without widening the whole file. */
const at = (row: unknown, ...keys: string[]): unknown => {
  let current = row;
  for (const key of keys) {
    if (!current || typeof current !== "object") return undefined;
    current = (current as Row)[key];
  }
  return current;
};

// `/api/v1/graphql`, not `/graphql`. The bare path 404s with
// `no route matched this path` and a 404 body has no `data`, so the first run
// of this sweep reported all 191 triples as "graphql did not answer" -- a
// harness bug that reads exactly like a dead surface.
const GRAPHQL_ENDPOINT =
  process.env.GRAPHQL_ENDPOINT ?? "https://api.metagraph.sh/api/v1/graphql";
const MCP_ENDPOINT = process.env.MCP_ENDPOINT ?? "https://api.metagraph.sh/mcp";
const REST_ORIGIN = process.env.REST_ORIGIN ?? "https://api.metagraph.sh";
const CALL_SPACING_MS = Number(process.env.CROSS_SURFACE_SPACING_MS ?? 1600);
const REQUEST_TIMEOUT_MS = 30000;

const EXTRINSIC_EVENT_TOOL = "get_extrinsic_chain_events";
// Some mirrors nest the identifier or name it differently. Match the
// requested subject even when every reader returns the same wrong answer.
type Subjects = [rest: Row, mcp: Row, graphql: Row];
type SubjectCheck = (args: Row, rows: Subjects) => boolean;
const SUBJECT_CHECKS: Record<string, SubjectCheck> = {
  get_subnet_ohlc: ({ netuid, interval }, rows) =>
    rows.every((row) => row.netuid === netuid && row.interval === interval),
  get_domain_summary: ({ domain }, rows) =>
    rows.every((row) => row.domain === domain),
  get_evm_address_mapping: ({ h160 }, rows) =>
    rows.every((row) => row.h160 === h160),
  get_adapter: ({ slug }, rows) => rows.every((row) => row.slug === slug),
  get_crowdloan: ({ crowdloan_id }, rows) =>
    rows.every((row) => row.crowdloan_id === crowdloan_id),
  // The feed carries no scalar of its own, so its order is the comparison.
  get_feed: (_args, rows) => {
    const [ids, ...others] = rows.map(({ items }) =>
      Array.isArray(items) ? items.map((item: Row) => item.id) : null,
    );
    return Boolean(ids) && others.every((o) => isDeepStrictEqual(o, ids));
  },
  get_provider_detail: ({ slug }, [rest, mcp, graphql]) =>
    at(rest, "provider", "id") === slug &&
    at(mcp, "provider", "id") === slug &&
    graphql.id === slug,
  list_provider_endpoints: ({ slug }, [rest, mcp, graphql]) =>
    at(rest, "provider", "id") === slug &&
    mcp.slug === slug &&
    graphql.slug === slug,
  get_extrinsic: ({ ref }, rows) =>
    rows.every((row) => at(row, "extrinsic", "extrinsic_hash") === ref),
};

export function matchesSubject(tool: string, args: Row, rows: Subjects) {
  return SUBJECT_CHECKS[tool]?.(args, rows) ?? true;
}

/**
 * Reads with no GraphQL mirror on purpose, each with the reason (#14194).
 *
 * An entry that gains a mirror fails this script, and so does any other read
 * without one: the first is a stale exemption, the second a reader gap.
 */
export const DELIBERATELY_UNPAIRED: Readonly<Record<string, string>> = {
  ask: "a POST that runs inference; no two answers are the same text",
  get_webhook_subscription:
    "private: only the subscription's owner may read it",
  get_alert_trigger: "private: only the trigger's owner may read it",
  list_review_attribution_candidates:
    "maintainer review state, not a published fact",
  verify_integration: "a live probe of a third-party surface, not a read",
};

const TURNOVER = new Set(["get_chain_turnover", "get_subnet_turnover"]);
const SUBNET_READS = new Set([
  ...TURNOVER,
  ...Object.keys(SUBNET_PROJECTIONS),
  "get_subnet_deregistrations",
  "get_subnet_lease_history",
  "get_subnet_services",
  "get_subnet_validator_economics",
  "get_neuron",
]);
const REQUIRED_COMPARISONS = [
  ...SUBNET_READS,
  ...Object.keys(SUBJECT_CHECKS),
  EXTRINSIC_EVENT_TOOL,
  "list_evm_transactions",
  "get_block_chain_events",
  "get_subnet_stake_quote",
  "get_swap_quote",
  "get_stake_fee",
  "get_tao_usd",
];
const EXTRINSIC_EVENT_BLOCK = 9696050;
const EXTRINSIC_EVENT_INDEX = 3;
const EXTRINSIC_EVENT_INDICES = [171, 170, 169, 168, 167];
const EXTRINSIC_EVENT_FIELDS = [
  "block_number",
  "extrinsic_index",
  "event_index",
  "pallet",
  "method",
  "phase",
  "args",
];

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Keys whose value is computed at READ time, so two calls a second apart
 * disagree by construction.
 *
 * The GraphQL sweep learned this on its first run: `head_age_ms` 39130 against
 * 40076 is one second of elapsed time reported as a contract violation. Three
 * surfaces means three call instants, so the window is wider here, not
 * narrower.
 */
const TIME_DEPENDENT = /_age_ms$|^age_ms$|_at$|^now$|elapsed|uptime_seconds/;

/**
 * Differences that are real and intended, each with the reason.
 *
 * The list must SHRINK: an entry that no longer names a live difference fails
 * this script, so a fix cannot leave a stale exemption behind -- the same idiom
 * the MCP input-parity, tier-cascade and vocabulary gates use.
 *
 * Keyed `<tool>.<field>`, because a difference is per-surface-pair per-field
 * and "this route disagrees somewhere" is not a fact anyone can act on.
 */
/**
 * EMPTY, which is the goal state rather than a missing list.
 *
 * Every entry this sweep opened with has been closed rather than tolerated:
 *
 *   #10306  five entries -- `get_chain_subnet_lifecycle` served 100 against a
 *           published 50, and `get_subnet_identity_history` applied no page
 *           default at all, so it answered `entry_count: 0` for a subnet that
 *           had changed identity. The MCP dispatcher now serves the default
 *           each tool publishes.
 *   #10307  one entry -- `tao_inflow_per_day`, 89.4820752 on REST against
 *           91.04839199999999 on MCP for the same subnet, both stable. The
 *           tool was reading the published artifact where REST reads the live
 *           tier first; both now climb one shared ladder.
 *
 * A stale entry FAILS this script, so the list cannot grow back quietly.
 */
const DECLARED: Record<string, string> = {};

const CAPTURE_FIELDS: Record<string, string[]> = {
  list_global_validators: ["block_number"],
  get_neuron: ["block_number"],
  get_subnet_event_summary: ["observed_at"],
  get_account_gamma: [
    "balances_observed_block",
    "deposits_observed_block",
    "spends_observed_block",
  ],
};

const ROLLING_CAPTURE: Record<string, string | string[]> = {
  get_chain_concentration: "captured_at",
  get_chain_idle_stake: "captured_at",
  get_chain_performance: "captured_at",
  get_chain_subnet_changes: "captured_at",
  get_chain_yield: "captured_at",
  get_emission_changes: ["params_observed_at", "subnets_observed_at"],
  get_subnet_ownership_history: "observed_through",
  get_subnet_stake_transfers: "observed_at",
};

// Cover a full page and its cursor across the Finney 502 activation.
const FINALIZED_BLOCK_RANGE = {
  block_start: 9_695_240,
  block_end: 9_695_300,
  limit: 50,
};

/** The newest-blocks event count: it moves with the head and names no block. */
export const ACTIVITY_READS = { tool: "get_chain_activity", attempts: 6 };
const ACTIVITY_FIELDS = [
  "window_blocks",
  "groups",
  "total_groups",
  "total_events",
];

/**
 * The same three reads over a window one block longer each attempt, so no
 * reader answers from a cached copy of an earlier head.
 */
export function activityQuery(field: string, attempt: number) {
  const blocks = 1000 + attempt;
  return {
    args: { blocks },
    search: `blocks=${blocks}`,
    query: `{ ${field}(blocks: ${blocks}) { ${ACTIVITY_FIELDS.join(" ")} } }`,
  };
}

export function sameActivity(rows: Row[]): boolean {
  return ACTIVITY_FIELDS.every(
    (key) =>
      Number.isInteger(rows[0]?.[key]) &&
      rows.every((row) => row[key] === rows[0]![key]),
  );
}

const FEED_FIXTURES: Record<
  string,
  { field: string; args: Record<string, number | string>; selection: string }
> = {
  // The newest page moves between the three serial reads. Use a cursor
  // returned by the live feed so all three readers start at the same event.
  list_evm_transactions: {
    field: "evm_transactions",
    args: { cursor: "9720945.194", limit: 25 },
    selection:
      "count next_cursor transactions { hash block_number event_index extrinsic_index observed_at from to status exit_reason }",
  },
  list_blocks: {
    field: "blocks",
    args: FINALIZED_BLOCK_RANGE,
    selection: "total next_cursor items { block_number block_hash }",
  },
  list_extrinsics: {
    field: "extrinsics",
    args: FINALIZED_BLOCK_RANGE,
    selection: "total next_cursor",
  },
  list_chain_events: {
    field: "chain_events",
    args: { before: FINALIZED_BLOCK_RANGE.block_end, limit: 50 },
    selection: "count next_cursor next_before",
  },
};

export function feedQuery(tool: string) {
  const feed = FEED_FIXTURES[tool];
  if (!feed) return null;
  const bounds = Object.entries(feed.args);
  const search = new URLSearchParams(
    bounds.map(([key, value]) => [key, String(value)]),
  );
  const args = bounds
    .map(([key, value]) => `${key}: ${JSON.stringify(value)}`)
    .join(", ");
  const query = `{ ${feed.field}(${args}) { ${feed.selection} } }`;
  return { search, query, args: feed.args };
}

// The shared SN64 fixture has a full UTC day and a continuation into
// the previous six days. Empty, shifted or reordered pages cannot agree.
export function sameCandlePage(rest: Row, other: Row): boolean {
  const rows = rest.candles;
  const start = "2026-12-18T00:00:00.000Z";
  return (
    Array.isArray(rows) &&
    rows.length === 24 &&
    rows.every(
      (row, i) =>
        row?.bucket_start === Date.parse(start) + i * 3600000 &&
        Number.isFinite(row.close) &&
        Number.isFinite(row.close_usd) &&
        Number.isFinite(row.usd_per_tao),
    ) &&
    rest.next_before === start &&
    other.next_before === start &&
    rest.candle_count === 168 &&
    other.candle_count === 168 &&
    isDeepStrictEqual(rows, other.candles)
  );
}

export function sameEvmPage(rest: Row, other: Row): boolean {
  const rows = rest.transactions;
  return (
    Array.isArray(rows) &&
    rows.length === FEED_FIXTURES.list_evm_transactions!.args.limit &&
    rest.count === rows.length &&
    other.count === rows.length &&
    rest.next_cursor === "9720909.311" &&
    rows[0]?.observed_at === 1_797_255_648_000 &&
    other.next_cursor === rest.next_cursor &&
    rows.every((row) => Number.isSafeInteger(row?.observed_at)) &&
    isDeepStrictEqual(rows, other.transactions)
  );
}

// A later capture can attest to the same binding. A null count means that
// the reader has no complete capture, even if both arrays are empty.
export function serviceBindings(row: Row) {
  const rows = row.services;
  if (!Array.isArray(rows) || rows.length !== row.service_count) return null;
  return rows.map(({ hotkey, service_url, set_at }) => ({
    hotkey,
    service_url,
    set_at,
  }));
}

// The generic scalar comparison skips number/null and boolean/null pairs.
// Check the actual date span as well, even when all three answers agree.
export function sameTurnoverWindow(days: number, rows: Row[]): boolean {
  const start = rows[0]?.start_date;
  const end = rows[0]?.end_date;
  if (!isCaptureStamp(start) || !isCaptureStamp(end)) return false;
  const covered = (Date.parse(end) - Date.parse(start)) / 86_400_000;
  const truncated = covered < days;
  return (
    Number.isInteger(covered) &&
    covered >= 0 &&
    rows.every(
      (row) =>
        row.start_date === start &&
        row.end_date === end &&
        row.window === `${days}d` &&
        row.covered_days === covered &&
        row.requested_days === days &&
        row.window_truncated === truncated,
    )
  );
}

interface Divergence {
  tool: string;
  route: string;
  key: string;
  detail: string;
}

export interface CrossSurfaceReport {
  triples: number;
  compared: number;
  /** A surface that declined -- not a value disagreement. */
  declined: string[];
  /** A triple we could not assemble: no MCP tool, or no fixtured query. */
  unpaired: string[];
  /** Reads declared in DELIBERATELY_UNPAIRED, each with its reason. */
  exceptions: string[];
  divergences: Divergence[];
  stale: string[];
}

async function withTimeout<T>(run: (signal: AbortSignal) => Promise<T>) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    return await run(controller.signal);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * A DEGRADED answer is not a disagreement, and the header is the only way to
 * tell.
 *
 * #10270 put `x-metagraph-degraded: tier_unavailable` on exactly this case: the
 * lakehouse declines, the route serves a schema-stable empty card, and the BODY
 * is indistinguishable from a measured zero. This sweep hit it on its first
 * full run -- `get_account_counterparties` answered 0 against GraphQL's 114,
 * and `get_account_transfers` 0 against 100, in the same three minutes.
 *
 * Reporting that as a cross-surface divergence would blame the wrong thing: the
 * surfaces agree about the data, one of them just could not read it this time.
 * So a labelled response counts as "did not answer" and lands in the incomplete
 * bucket, where a declining surface belongs.
 *
 * ALL THREE SURFACES SET IT, and until now only REST was asked. Measured
 * 2026-08-14 against production, forcing the r2-sql timeout on
 * /accounts/{ss58}/transfers: REST, the GraphQL POST and the MCP POST each
 * answered the 15s abort with `x-metagraph-degraded: tier_unavailable`. Reading
 * it on one surface only is what produced this sweep's three-day red streak --
 * `get_account_transfers transfer_count: rest 100, graphql 0` was GraphQL
 * declining, correctly labelled, and scored as a disagreement because nothing
 * looked at the label.
 */
function degradedHeader(res: Response): string | null {
  return res.headers.get("x-metagraph-degraded");
}

async function restBody(path: string): Promise<Row | null> {
  try {
    const answer = await withTimeout(async (signal) => {
      const res = await fetch(`${REST_ORIGIN}${path}`, { signal });
      return { degraded: degradedHeader(res), body: (await res.json()) as Row };
    });
    if (answer.degraded) return null;
    // A JSON Feed is its own document, outside the API envelope.
    if (path === REGISTRY_FEED.json) return answer.body;
    const data = at(answer.body, "data");
    return at(answer.body, "ok") === true && data && typeof data === "object"
      ? (data as Row)
      : null;
  } catch {
    return null;
  }
}

async function graphqlField(plan: FieldPlan): Promise<Row | null> {
  try {
    const read = (query: string) =>
      withTimeout(async (signal) => {
        const res = await fetch(GRAPHQL_ENDPOINT, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ query }),
          signal,
        });
        return {
          degraded: degradedHeader(res),
          body: (await res.json()) as Row,
        };
      });
    let answer = await read(plan.query);
    if (isQueryComplexityError(at(answer.body, "errors", "0", "message"))) {
      await sleep(CALL_SPACING_MS);
      answer = await read(plan.narrowQuery);
    }
    if (answer.degraded || at(answer.body, "errors", "0")) return null;
    const value = at(answer.body, "data", plan.field);
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Row)
      : null;
  } catch {
    return null;
  }
}

/**
 * The first path-parameter value REST is asked about that the GraphQL query
 * does not mention, or null when they agree.
 *
 * Compares VALUES rather than names because that is what actually has to match:
 * the two sweeps fill their arguments from separate tables, and a comparison
 * across surfaces is only meaningful when both were handed the same subject.
 *
 * Only path parameters are checked. A query-string default that differs is a
 * real divergence to report -- two surfaces answering the same subject with
 * different defaults is exactly what this sweep exists to find.
 */
function mismatchedSubject(
  template: string,
  path: string,
  query: string,
): string | null {
  const names = [...template.matchAll(/\{([^}]+)\}/g)].map((m) => m[1]!);
  if (names.length === 0) return null;
  const templateParts = template.split("/");
  const pathParts = path.split("?")[0]!.split("/");
  for (const [index, part] of templateParts.entries()) {
    if (!part.startsWith("{") || !part.endsWith("}")) continue;
    const value = pathParts[index];
    if (!value) continue;
    const decoded = decodeURIComponent(value);
    if (!query.includes(decoded)) {
      return `${part} rest=${decoded}`;
    }
  }
  return null;
}

async function mcpTool(name: string, args: Row): Promise<Row | null> {
  try {
    // Use the same bounded rate-limit backoff as the MCP schema sweep.
    // Preserve the degradation marker on the response that actually answered.
    let degraded = false;
    const body = await mcpRpc(
      MCP_ENDPOINT,
      "cross-surface-values",
      "tools/call",
      { name, arguments: args },
      {
        timeoutMs: REQUEST_TIMEOUT_MS,
        fetchImpl: async (url, init) => {
          const res = await fetch(url, init);
          degraded = Boolean(degradedHeader(res));
          return res;
        },
      },
    );
    if (degraded) return null;
    if (at(body, "error") || at(body, "result", "isError")) return null;
    const structured = at(body, "result", "structuredContent");
    return structured && typeof structured === "object"
      ? (structured as Row)
      : null;
  } catch {
    return null;
  }
}

/**
 * Compare the top level of two answers to one question.
 *
 * SCALARS AND EMPTINESS only. A number that differs is the #10246 shape; an
 * array empty on one surface and populated on another is the #10200 shape.
 * Anything deeper is where the three surfaces legitimately differ in how they
 * nest, and reporting that would bury the two findings that matter.
 */
export function compareTopLevel(
  left: Row,
  right: Row,
  leftName: string,
  rightName: string,
): { key: string; detail: string }[] {
  const out: { key: string; detail: string }[] = [];
  for (const [key, value] of Object.entries(left)) {
    if (TIME_DEPENDENT.test(key)) continue;
    if (!(key in right)) continue;
    const other = right[key];
    if (typeof value === "number" && typeof other === "number") {
      if (value !== other) {
        out.push({
          key,
          detail: `${leftName} ${value}, ${rightName} ${other}`,
        });
      }
      continue;
    }
    if (Array.isArray(value) && Array.isArray(other)) {
      const emptyHere = value.length === 0;
      const emptyThere = other.length === 0;
      if (emptyHere !== emptyThere) {
        out.push({
          key,
          detail: `${leftName} ${value.length} row(s), ${rightName} ${other.length}`,
        });
      }
      continue;
    }
    if (
      (typeof value === "string" || typeof value === "boolean") &&
      typeof other === typeof value &&
      value !== other
    ) {
      out.push({
        key,
        detail: `${leftName} ${JSON.stringify(value)}, ${rightName} ${JSON.stringify(other)}`,
      });
    }
  }
  return out;
}

// The default REST URL answers from a response cache that the other two
// surfaces do not have, so an older capture shows as REST alone differing.
export function restAloneDiffers(rest: Row, mcp: Row, graphql: Row): boolean {
  return (
    compareTopLevel(mcp, graphql, "mcp", "graphql").length === 0 &&
    compareTopLevel(rest, mcp, "rest", "mcp").length > 0
  );
}

function extrinsicEvents(data: Row) {
  if (!Array.isArray(data.events)) return [];
  return data.events.map((event: unknown) =>
    Object.fromEntries(
      EXTRINSIC_EVENT_FIELDS.map((field) => [field, at(event, field)] as const),
    ),
  );
}

function isCaptureStamp(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

// These simulations follow the finalized head. A different height warrants
// another read. Different hashes at the same height are a real divergence.
export function sharedQuoteBlock(rows: Row[]): boolean {
  const block = rows[0]?.block_number;
  return (
    Number.isSafeInteger(block) && rows.every((r) => r.block_number === block)
  );
}

// The oldest minute can age out even when no new price has arrived.
export function sharedTaoWindow(rows: Row[]): boolean {
  const start = rows[0]?.oldest_observed_at;
  const end = at(rows[0], "latest", "observed_at");
  return (
    isCaptureStamp(start) &&
    isCaptureStamp(end) &&
    rows.every(
      (row) =>
        row.oldest_observed_at === start &&
        at(row, "latest", "observed_at") === end,
    )
  );
}

// The neuron detail and validator earning floor read live weights. The economics
// artifact timestamp describes reserves, so it cannot date those weights.
// Read the same subnet's metagraph block on both sides of the comparison.
export async function withinMetagraphBlock<T>(
  netuid: unknown,
  observe: () => Promise<Row | null>,
  read: () => Promise<T>,
): Promise<{ block: number; answers: T } | null> {
  const block = async () => {
    const row = await observe();
    const height = row?.block_number;
    return row?.netuid === netuid &&
      typeof height === "number" &&
      Number.isSafeInteger(height) &&
      height >= 0
      ? height
      : null;
  };
  let before = await block();
  if (before === null) return null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const answers = await read();
    const after = await block();
    if (after === null || after < before) return null;
    if (after === before) return { block: before, answers };
    before = after;
  }
  return null;
}

export async function run(
  subnetReadsOnly = false,
): Promise<CrossSurfaceReport> {
  const schema = buildSchema(SDL);
  const { plans } = planAll(schema);
  /** route template -> the GraphQL field that mirrors it. */
  const graphqlByRoute = new Map<string, FieldPlan>();
  for (const plan of plans) {
    if (plan.mirrors && !graphqlByRoute.has(plan.mirrors)) {
      graphqlByRoute.set(plan.mirrors, plan);
    }
  }

  const report: CrossSurfaceReport = {
    triples: 0,
    compared: 0,
    declined: [],
    unpaired: [],
    exceptions: [],
    divergences: [],
    stale: [],
  };
  const matched = new Set<string>();

  // Keep the 30d default comparison and also exercise a shorter window.
  const comparisons = Object.entries(MCP_TOOL_ROUTES).flatMap(
    ([tool, binding]) => {
      if (subnetReadsOnly && !SUBNET_READS.has(tool)) return [];
      const windows = TURNOVER.has(tool) ? [30, 7] : [null];
      return windows.map((days) => ({ tool, binding, days }));
    },
  );
  for (const { tool, binding, days } of comparisons) {
    const template = binding.route;
    if (!template) continue;
    let plan = graphqlByRoute.get(template);
    const isExtrinsicEventFeed = tool === EXTRINSIC_EVENT_TOOL;
    let path = isExtrinsicEventFeed
      ? `${template}?block=${EXTRINSIC_EVENT_BLOCK}&extrinsic=${EXTRINSIC_EVENT_INDEX}`
      : concreteRoute(template);
    const exception = DELIBERATELY_UNPAIRED[tool];
    if (exception && !plan) {
      report.exceptions.push(`${tool} (${template}) -- ${exception}`);
      continue;
    }
    if (exception) {
      report.stale.push(`${tool} has a GraphQL mirror now`);
    }
    if (!plan || !path) {
      report.unpaired.push(
        `${tool} (${template}) -- ${!plan ? "no GraphQL field mirrors it" : "a path parameter has no fixture"}`,
      );
      continue;
    }
    // The three surfaces must be asked the SAME question before their answers
    // mean anything together. They are subjected independently -- REST from
    // conformance-subjects.ts's SUBJECTS, GraphQL from
    // check-graphql-conformance.ts's own ARGUMENT_FIXTURES -- and the two tables
    // have drifted: `h160` is 0x1212..12 in one and 0xaaaa..aa in the other. The
    // sweep duly reported that /evm/address/{h160} "diverges", when it had asked
    // the two surfaces about two different addresses.
    //
    // The plan bakes its arguments into `query`, so the check is whether every
    // subject value in the concrete REST path appears there. Cheap, and general
    // over any future drift rather than over the one key that drifted.
    const subject = mismatchedSubject(template, path, plan.query);
    if (subject) {
      report.unpaired.push(
        `${tool} (${template}) -- surfaces asked different subjects (${subject})`,
      );
      continue;
    }
    report.triples += 1;
    const mcpArgs = toolArguments(template);
    const projection = SUBNET_PROJECTIONS[tool];
    if (projection?.search) path += `?${projection.search}`;
    if (projection?.query) {
      const { query } = projection;
      plan = { ...plan, query, narrowQuery: query };
    }
    if (tool === "get_subnet_ohlc") {
      const { netuid, limit, interval, days, before } = mcpArgs;
      const query = `{ subnet_ohlc(netuid: ${netuid}, limit: ${limit}, interval: ${JSON.stringify(interval)}, days: ${days}, before: ${JSON.stringify(before)}) { netuid interval next_before candle_count candles { bucket_start bucket_start_iso open high low close volume_alpha volume_tao event_count open_usd high_usd low_usd close_usd volume_usd usd_per_tao } } }`;
      plan = { ...plan, query, narrowQuery: query };
    }
    if (tool === "get_subnet_services") {
      const query = `{ subnet_services(netuid: ${mcpArgs.netuid}) { netuid service_count services { hotkey service_url set_at } } }`;
      plan = { ...plan, query, narrowQuery: query };
    }
    if (tool === "get_chain_turnover" && days === 30) {
      const query = turnoverPageQuery();
      plan = { ...plan, query, narrowQuery: query };
    }
    if (days === 7) {
      const args = mcpArgs.netuid == null ? "" : `netuid: ${mcpArgs.netuid}, `;
      const query = `{ ${plan.field}(${args}window: "7d") { window start_date end_date covered_days requested_days window_truncated comparable } }`;
      plan = { ...plan, query, narrowQuery: query };
      path += "?window=7d";
      mcpArgs.window = "7d";
    }
    const feed = feedQuery(tool);
    if (feed) {
      path = `${path}?${feed.search}`;
      Object.assign(mcpArgs, feed.args);
      plan = { ...plan, query: feed.query, narrowQuery: feed.query };
    }
    // PROGRESS ON STDERR, one line per triple. Three calls plus three sleeps
    // over ~150 triples is ten-plus minutes of nothing, and a run that hangs on
    // a slow surface looks exactly like a run that is still working. stderr so
    // the report on stdout stays the artefact.
    process.stderr.write(`[${report.triples}] ${tool} ${path}\n`);

    const read = (surface: string, request: () => Promise<Row | null>) =>
      readWithRetry(`${tool} ${surface}`, request, sleep);
    const requestPlan = isExtrinsicEventFeed
      ? {
          ...plan,
          query: `{ chain_events(block: ${EXTRINSIC_EVENT_BLOCK}, extrinsic: ${EXTRINSIC_EVENT_INDEX}) { count events { ${EXTRINSIC_EVENT_FIELDS.join(" ")} } } }`,
        }
      : plan;
    const readAnswers = async () => {
      const rest = await read("REST", () => restBody(path));
      await sleep(CALL_SPACING_MS);
      if (projection) {
        const args = rest && projection.args(rest);
        if (!args) return null;
        Object.assign(mcpArgs, args);
      }
      if (isExtrinsicEventFeed) {
        mcpArgs.ref = `${EXTRINSIC_EVENT_BLOCK}-${EXTRINSIC_EVENT_INDEX}`;
      }
      const mcp = await read("MCP", () => mcpTool(tool, mcpArgs));
      await sleep(CALL_SPACING_MS);
      const graphql = await read("GraphQL", () => graphqlField(requestPlan));
      await sleep(CALL_SPACING_MS);
      return { rest, mcp, graphql };
    };

    let answers;
    if (tool === "get_subnet_validator_economics" || tool === "get_neuron") {
      const { netuid } = mcpArgs;
      const query = `{ neuron(netuid: ${netuid}, uid: 0) { netuid block_number } }`;
      const observe = async () => {
        const row = await read("metagraph block", () =>
          graphqlField({
            field: "neuron",
            query,
            narrowQuery: query,
            mirrors: null,
          }),
        );
        await sleep(CALL_SPACING_MS);
        return row;
      };
      const held = await withinMetagraphBlock(netuid, observe, readAnswers);
      if (!held) {
        report.declined.push(`${tool}: no stable metagraph block`);
        continue;
      }
      console.log(`Compared SN${netuid} ${tool} at ${held.block}.`);
      answers = held.answers;
    } else {
      answers = await readAnswers();
    }
    if (!answers) {
      report.declined.push(`${tool}: no REST subject to compare`);
      continue;
    }
    let { rest, mcp, graphql } = answers;

    // A snapshot can change between the three serial requests. Repeat this
    // comparison once after a witnessed change and use a shared capture only.
    const rollingCapture = [ROLLING_CAPTURE[tool] ?? []].flat();
    // Every stamp a read carries, as one value: all of them must be shared.
    const captureOf = (row: Row) =>
      rollingCapture.every((field) => isCaptureStamp(row[field]))
        ? rollingCapture.map((field) => row[field]).join(" ")
        : null;
    if (rollingCapture.length && rest && mcp && graphql) {
      const stamps = [rest, mcp, graphql].map(captureOf);
      if (!stamps.includes(null) && new Set(stamps).size > 1) {
        process.stderr.write(
          `  Rechecking ${tool} across captures ${stamps.join(", ")}\n`,
        );
        const freshRest = await restBody(
          `${path}${path.includes("?") ? "&" : "?"}format=json`,
        );
        await sleep(CALL_SPACING_MS);
        const freshMcp = await mcpTool(tool, mcpArgs);
        await sleep(CALL_SPACING_MS);
        const freshGraphql = await graphqlField(plan);
        await sleep(CALL_SPACING_MS);
        const stamp = freshRest ? captureOf(freshRest) : null;
        if (
          freshRest &&
          freshMcp &&
          freshGraphql &&
          stamp !== null &&
          captureOf(freshMcp) === stamp &&
          captureOf(freshGraphql) === stamp
        ) {
          rest = freshRest;
          mcp = freshMcp;
          graphql = freshGraphql;
        }
      }
    }

    // Ask again until all three read one head. Readers that truly differ never
    // agree, and the comparison below reports them.
    if (tool === ACTIVITY_READS.tool) {
      for (let attempt = 1; attempt <= ACTIVITY_READS.attempts; attempt += 1) {
        if (!rest || !mcp || !graphql || sameActivity([rest, mcp, graphql]))
          break;
        const { args, search, query } = activityQuery(plan.field, attempt);
        rest = await restBody(`${path}?${search}`);
        mcp = await mcpTool(tool, { ...mcpArgs, ...args });
        graphql = await graphqlField({ ...plan, query, narrowQuery: query });
        await sleep(CALL_SPACING_MS);
      }
    }

    const simulation = tool === "get_swap_quote" || tool === "get_stake_fee";
    const economics = tool === "get_subnet_economics";
    if (
      (simulation || economics || tool === "get_tao_usd") &&
      rest &&
      mcp &&
      graphql
    ) {
      const aligned = economics
        ? sharedEconomicsBlock
        : simulation
          ? sharedQuoteBlock
          : sharedTaoWindow;
      if (!aligned([rest, mcp, graphql])) {
        const separator = path.includes("?") ? "&" : "?";
        rest = await restBody(`${path}${separator}format=json`);
        await sleep(CALL_SPACING_MS);
        mcp = await mcpTool(tool, mcpArgs);
        await sleep(CALL_SPACING_MS);
        graphql = await graphqlField(plan);
        await sleep(CALL_SPACING_MS);
      }
      if (rest && mcp && graphql && !aligned([rest, mcp, graphql])) {
        const scope = tool === "get_tao_usd" ? "observation window" : "block";
        report.declined.push(`${tool}: no common ${scope}`);
        continue;
      }
    }

    // The default REST URL can serve an older capture from its response
    // cache. Reread the explicit JSON representation when the other two
    // surfaces agree on every capture and REST is behind on at least one.
    const captureFields = CAPTURE_FIELDS[tool];
    const cached = rest;
    if (
      captureFields &&
      cached &&
      mcp &&
      graphql &&
      captureFields.some((key) => cached[key] !== mcp[key]) &&
      captureFields.every((key) => {
        const previous = cached[key];
        const newest = mcp[key];
        return (
          newest === graphql[key] &&
          (previous === newest ||
            (typeof previous === "number" &&
              typeof newest === "number" &&
              previous < newest) ||
            (typeof previous === "string" &&
              typeof newest === "string" &&
              Date.parse(previous) < Date.parse(newest)))
        );
      })
    ) {
      const current = await restBody(`${path}?format=json`);
      await sleep(CALL_SPACING_MS);
      if (current && captureFields.every((key) => current[key] === mcp[key])) {
        rest = current;
      }
    }

    // The same holds for every other read. Reread REST's explicit JSON
    // representation when it alone differs, and keep that answer only if it
    // agrees with both. A reader that truly differs is still reported below.
    if (rest && mcp && graphql && restAloneDiffers(rest, mcp, graphql)) {
      process.stderr.write(`  Rechecking ${tool}: REST alone differed\n`);
      const current = await restBody(
        `${path}${path.includes("?") ? "&" : "?"}format=json`,
      );
      await sleep(CALL_SPACING_MS);
      if (
        current &&
        compareTopLevel(current, mcp, "rest", "mcp").length === 0 &&
        compareTopLevel(current, graphql, "rest", "graphql").length === 0
      ) {
        rest = current;
      }
    }

    const missing = [
      rest ? null : "rest",
      mcp ? null : "mcp",
      graphql ? null : "graphql",
    ].filter(Boolean);
    if (missing.length > 0) {
      // A surface that declined is not a value disagreement, and its own
      // conformance sweep is what reports it. Saying so here keeps "we could
      // not compare" out of the same bucket as "they disagree".
      report.declined.push(`${tool}: ${missing.join(", ")} did not answer`);
      continue;
    }
    report.compared += 1;
    if (!matchesSubject(tool, mcpArgs, [rest!, mcp!, graphql!])) {
      report.divergences.push({
        tool,
        route: template,
        key: "subject",
        detail: "a reader did not return the requested record",
      });
    }

    if (days !== null) {
      if (sameTurnoverWindow(days, [rest!, mcp!, graphql!])) {
        console.log(
          `${tool} matched ${rest!.covered_days}/${days} days, truncated=${rest!.window_truncated}, ${rest!.start_date} to ${rest!.end_date}`,
        );
      } else {
        report.divergences.push({
          tool,
          route: template,
          key: "coverage",
          detail: `missing or inconsistent bounds, span or truncation for ${days}d`,
        });
      }
    }
    if (tool === "get_chain_turnover" && days === 30) {
      try {
        const total = await compareTurnoverPages(
          [rest!, mcp!, graphql!],
          async (offset, limit) => {
            const page = `${template}?limit=${limit}&offset=${offset}`;
            const query = turnoverPageQuery(offset);
            const field = { ...requestPlan, query, narrowQuery: query };
            const args = { ...mcpArgs, limit, offset };
            const restPage = await catalogRead(
              page,
              () => restBody(page),
              sleep,
            );
            await sleep(CALL_SPACING_MS);
            const mcpPage = await catalogRead(
              tool,
              () => mcpTool(tool, args),
              sleep,
            );
            await sleep(CALL_SPACING_MS);
            const graphqlPage = await catalogRead(
              page,
              () => graphqlField(field),
              sleep,
            );
            await sleep(CALL_SPACING_MS);
            return [restPage, mcpPage, graphqlPage];
          },
        );
        console.log(
          `Matched all ${total} ranked subnets across REST, MCP and GraphQL, including the default and empty final pages.`,
        );
      } catch (error) {
        report.divergences.push({
          tool,
          route: template,
          key: "ranking",
          detail: String(error),
        });
      }
    }
    const issue = projectionIssue(tool, mcpArgs, rest!, mcp!, graphql!);
    if (issue) {
      report.divergences.push({
        tool,
        route: template,
        key: "projection",
        detail: issue,
      });
    }
    const pairs: [Row, Row, string, string][] = [
      [rest!, mcp!, "rest", "mcp"],
      [rest!, graphql!, "rest", "graphql"],
    ];
    if (isExtrinsicEventFeed) {
      const expectedEvents = extrinsicEvents(rest!);
      const indices = expectedEvents.map((event) => event.event_index);
      if (!isDeepStrictEqual(indices, EXTRINSIC_EVENT_INDICES)) {
        report.divergences.push({
          tool,
          route: template,
          key: "events",
          detail: `rest returned indices ${JSON.stringify(indices)}, expected ${JSON.stringify(EXTRINSIC_EVENT_INDICES)}`,
        });
      }
      for (const [left, right, , rightName] of pairs) {
        const count = rightName === "mcp" ? right.event_count : right.count;
        if (
          count !== left.count ||
          !isDeepStrictEqual(expectedEvents, extrinsicEvents(right))
        ) {
          report.divergences.push({
            tool,
            route: template,
            key: "events",
            detail: `rest and ${rightName} disagree on the count or ordered event payload`,
          });
        }
      }
    }
    for (const [left, right, leftName, rightName] of pairs) {
      if (tool === "get_subnet_ohlc" && !sameCandlePage(left, right)) {
        report.divergences.push({
          tool,
          route: template,
          key: "candles",
          detail: `incomplete or unequal finalized candle page on ${leftName} and ${rightName}`,
        });
      }
      if (tool === "list_evm_transactions" && !sameEvmPage(left, right)) {
        report.divergences.push({
          tool,
          route: template,
          key: "transactions",
          detail: `incomplete or unequal finalized page on ${leftName} and ${rightName}`,
        });
      }
      if (tool === "get_subnet_services") {
        const bindings = serviceBindings(left);
        if (!bindings || !isDeepStrictEqual(bindings, serviceBindings(right))) {
          report.divergences.push({
            tool,
            route: template,
            key: "services",
            detail: `missing or unequal bindings on ${leftName} and ${rightName}`,
          });
        }
      }
      if (simulation) {
        const key = tool === "get_swap_quote" ? "quote" : "fee";
        if (left[key] == null || !isDeepStrictEqual(left[key], right[key])) {
          report.divergences.push({
            tool,
            route: template,
            key,
            detail: `missing or unequal ${key} on ${leftName} and ${rightName}`,
          });
        }
      }
      for (const { key, detail } of compareTopLevel(
        left,
        right,
        leftName,
        rightName,
      )) {
        const declaredKey = `${tool}.${key}`;
        if (DECLARED[declaredKey]) {
          matched.add(declaredKey);
          continue;
        }
        report.divergences.push({ tool, route: template, key, detail });
      }
    }
  }

  report.stale.push(
    ...Object.keys(DECLARED).filter((key) => !matched.has(key)),
  );
  return report;
}

export function formatReport(report: CrossSurfaceReport): string {
  const lines = [
    `cross-surface values: ${report.triples} triple(s), ${report.compared} compared, ` +
      `${report.divergences.length} divergence(s), ${report.declined.length} incomplete, ` +
      `${report.unpaired.length} unpaired, ` +
      `${report.exceptions.length} deliberate exception(s).`,
  ];
  for (const divergence of report.divergences) {
    lines.push(
      `  - ${divergence.tool} (${divergence.route}) ${divergence.key}: ${divergence.detail}`,
    );
  }
  if (report.stale.length > 0) {
    lines.push(
      `  ${report.stale.length} stale DECLARED entr(y/ies) -- the difference is gone, delete them:`,
    );
    for (const key of report.stale) lines.push(`    - ${key}`);
  }
  if (report.unpaired.length > 0) {
    lines.push(`\nUnpaired (${report.unpaired.length}):`);
    for (const line of report.unpaired) lines.push(`  - ${line}`);
  }
  if (report.exceptions.length > 0) {
    lines.push(`\nDeliberately unpaired (${report.exceptions.length}):`);
    for (const line of report.exceptions) lines.push(`  - ${line}`);
  }
  return lines.join("\n");
}

async function checkFinneyCatalog() {
  await verifyActivity(async (field, path, args, selection) => {
    const params = new URLSearchParams();
    const inputs: string[] = [];
    for (const [name, value] of Object.entries(args)) {
      if (!(field === "subnet_pool" && name === "netuid"))
        params.set(name, String(value));
      inputs.push(`${name}: ${JSON.stringify(value)}`);
    }
    const query = `{ ${field}(${inputs.join(", ")}) { ${selection} } }`;
    const plan = { field, query, narrowQuery: query, mirrors: path };
    await sleep(CALL_SPACING_MS);
    const rest = await catalogRead(
      `REST ${field}`,
      () => restBody(`${path}?${params}`),
      sleep,
    );
    await sleep(CALL_SPACING_MS);
    const graphql = await catalogRead(
      `GraphQL ${field}`,
      () => graphqlField(plan),
      sleep,
    );
    await sleep(CALL_SPACING_MS);
    const mcp = await catalogRead(
      `MCP ${field}`,
      () => mcpTool(`get_${field}`, args),
      sleep,
    );
    return [rest, graphql, mcp];
  });
  const directory = await catalogRead(
    "REST directory",
    () => restBody("/api/v1/subnets"),
    sleep,
  );
  const index = catalogIndex(directory);
  const { blockHash, blockNumber, active, registrations } =
    await finneyRegistrations();
  console.log(
    `Finalized Finney ${blockNumber} (${blockHash}) has ${active.length} active networks including root.`,
  );
  compareRegistrations(index, active, registrations);
  const graphqlPages = await compareDirectory(index, "graphql", (cursor) => {
    const query = subnetPageQuery(cursor === null ? null : String(cursor));
    const plan = {
      field: "subnets",
      query,
      narrowQuery: query,
      mirrors: "/api/v1/subnets",
    };
    return catalogRead("GraphQL directory", () => graphqlField(plan), sleep);
  });
  const mcpPages = await compareDirectory(index, "mcp", async (cursor) => {
    await sleep(CALL_SPACING_MS);
    return catalogRead(
      "MCP directory",
      () => mcpTool("list_subnets", { limit: 100, cursor: cursor ?? 0 }),
      sleep,
    );
  });
  console.log(
    `Matched ${index.size} Finney subnets across REST, ${graphqlPages} GraphQL pages and ${mcpPages} MCP pages.`,
  );
  let entries = 0;
  for (const netuid of index.keys()) {
    await sleep(CALL_SPACING_MS);
    const rest = await catalogRead(
      `SN${netuid} REST timeline`,
      () => restBody(`/api/v1/subnets/${netuid}/timeline`),
      sleep,
    );
    await sleep(CALL_SPACING_MS);
    const query = `{ subnet_timeline(netuid: ${netuid}) {
      netuid walked complete_from exact_from entry_count
      entries {
        kind first_observed_block event_method event_index extrinsic_index
        block_number observed_at block_exact predates_capture registered_at_block cause
        owner_coldkey owner_hotkey previous_owner_coldkey previous_owner_hotkey
        token_symbol previous_token_symbol changes { field from to }
      }
    } }`;
    const plan = {
      field: "subnet_timeline",
      query,
      narrowQuery: query,
      mirrors: `/api/v1/subnets/${netuid}/timeline`,
    };
    const graphql = await catalogRead(
      `SN${netuid} GraphQL timeline`,
      () => graphqlField(plan),
      sleep,
    );
    await sleep(CALL_SPACING_MS);
    const mcp = await catalogRead(
      `SN${netuid} MCP timeline`,
      () => mcpTool("get_subnet_timeline", { netuid }),
      sleep,
    );
    const count = compareTimeline(netuid, rest, graphql, mcp);
    entries += count;
    process.stderr.write(`SN${netuid} matched ${count} timeline entries\n`);
  }
  console.log(
    `Matched ${index.size} exact REST, GraphQL and MCP timelines from genesis with ${entries} ordered entries.`,
  );

  // #14025: former registrations and a handover within one registration.
  // An unchanged directory can hide changes to the separate audit table.
  for (const netuid of [7, 35, 39, 90]) {
    const limit = SURFACE_HISTORY_LIMIT_MAX;
    const path = `/api/v1/subnets/${netuid}/surface-history?limit=${limit}`;
    const query = surfaceHistoryQuery(netuid);
    const plan = {
      field: "subnet_surface_history",
      query,
      narrowQuery: query,
      mirrors: "/api/v1/subnets/{netuid}/surface-history",
    };
    await sleep(CALL_SPACING_MS);
    const rest = await catalogRead(
      `SN${netuid} REST surface history`,
      () => restBody(path),
      sleep,
    );
    await sleep(CALL_SPACING_MS);
    const graphql = await catalogRead(
      `SN${netuid} GraphQL surface history`,
      () => graphqlField(plan),
      sleep,
    );
    await sleep(CALL_SPACING_MS);
    const mcp = await catalogRead(
      `SN${netuid} MCP surface history`,
      () => mcpTool("get_subnet_surface_history", { netuid, limit }),
      sleep,
    );
    const count = compareSurfaceHistory(netuid, rest, graphql, mcp);
    console.log(
      `Matched SN${netuid} surface history across REST, GraphQL and MCP with ${count} changes through ${rest.latest_change_at}.`,
    );
  }
}

async function main() {
  await prepareMcpProbe(MCP_ENDPOINT);
  mcpProbeRequest(MCP_ENDPOINT, "cross-surface-values");
  if (process.env.CROSS_SURFACE_SCOPE === "subnet-catalog")
    return checkFinneyCatalog();
  const subnetReadsOnly = process.env.CROSS_SURFACE_SCOPE === "subnet-reads";
  const report = await run(subnetReadsOnly);
  console.log(formatReport(report));
  if (report.declined.length > 0) {
    console.log("\nIncomplete triples (a surface declined):");
    for (const line of report.declined) console.log(`  - ${line}`);
  }
  if (
    (subnetReadsOnly &&
      report.compared !== SUBNET_READS.size + TURNOVER.size) ||
    report.divergences.length > 0 ||
    report.stale.length > 0 ||
    report.unpaired.length > 0 ||
    REQUIRED_COMPARISONS.some(
      (tool) =>
        report.declined.some((line) => line.startsWith(`${tool}:`)) ||
        report.unpaired.some((line) => line.startsWith(`${tool} (`)),
    )
  ) {
    process.exit(1);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
