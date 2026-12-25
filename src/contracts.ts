import { ACCOUNT_POSITIONS_DESCRIPTION } from "../schemas-src/routes/account-positions.ts";
import { EMISSION_CHANGES_DESCRIPTION } from "../schemas-src/routes/emission-gate-changes.ts";
import {
  CONCENTRATION_LENS_DESCRIPTION,
  CONCENTRATION_WINDOW_DESCRIPTION,
  NETWORK_CONCENTRATION_DESCRIPTION,
  NETWORK_CONCENTRATION_HISTORY_DESCRIPTION,
  NETWORK_IDLE_STAKE_DESCRIPTION,
  SUBNET_CONCENTRATION_DESCRIPTION,
  SUBNET_CONCENTRATION_HISTORY_DESCRIPTION,
  SUBNET_IDLE_STAKE_DESCRIPTION,
} from "../schemas-src/concentration-descriptions.ts";
import { LEGACY_EMISSION_SHARE_DESCRIPTION } from "../schemas-src/legacy-emission-share.ts";
import { buildEconomicsTrends } from "./neuron-history.ts";
import { buildSubnetPriceShareComposition } from "./subnet-price-share-composition.ts";
import { buildTaoUsdSeries } from "./tao-usd-series.ts";
import {
  CONTRACT_VERSION,
  ARTIFACT_BASE_PATH,
  PRIMARY_DOMAIN,
} from "./contract-constants.ts";
export {
  CONTRACT_VERSION,
  CACHE_SECONDS,
  PRIMARY_DOMAIN,
} from "./contract-constants.ts";
import {
  DECLARATIONS_REQUIRING_A_GPU,
  MIN_COMPUTE_SURFACES_REGISTERED,
} from "./compute-declaration-figures.ts";
import { z } from "zod";
import { CHAIN_HISTORY_MAINNET_ONLY_ROUTE_PATHS } from "./chain-history-routes.ts";
import {
  collectionSnapshotParamSchema,
  fieldsSchema,
  filterTokenSchema,
  limitSchema,
  netuidListSchema,
  netuidSchema,
  numericCursorSchema,
  orderingNote,
  orderSchema,
  querySchema,
  RPC_POOL_KIND_VALUES,
  sortSchema,
  windowSchema,
} from "../schemas-src/query-params.ts";
import {
  FEED_QUERY_SCHEMAS,
  NO_QUERY_PARAMETERS,
  ROUTE_QUERY_SCHEMAS,
} from "../schemas-src/route-queries.ts";
import { QUERY_ENUMS } from "../schemas-src/query-enums.ts";
import { SUBNET_DEREGISTRATIONS_DESCRIPTION } from "../schemas-src/routes/subnet-activity.ts";
import { DEFAULT_LIMIT, MAX_LIMIT } from "../workers/request-params.ts";

/** Appended to every route that serves a per-UID emission series. */
export const MECHANISM_EMISSION_STEP =
  "On a subnet with more than one mechanism, a UID's emission steps up at block 9,679,903 (runtime spec 499): from that block the runtime stores each UID's emission summed across the subnet's mechanisms, where before it stored less than the UID was paid. Payouts did not change, only what the chain records, and the earlier values cannot be restated, so a series that spans the block on such a subnet shows the recording change, not a change in earnings.";

// Re-exported so the 31 modules that read the filter vocabularies from here
// keep working; the values themselves live in schemas-src so BOTH surfaces
// can read them (#10131).
export { QUERY_ENUMS };
// Surface-agnostic despite the module name: the sentinel bounds Zod stamps on
// every `z.int()` are not an MCP concern, and both published surfaces drop them.
import { stripSentinelIntegerBounds } from "./mcp-input-schema.ts";
import { artifactStorageTierForPath } from "./artifact-storage.ts";
import { registerModuleStateReset } from "./module-state-registry.ts";
import { ROUTE_CSV_EXAMPLES } from "./csv-route-examples.ts";
import {
  CHAIN_FIREHOSE_PUBLISHED_TABLES,
  CHAIN_FIREHOSE_TOPICS,
} from "./chain-firehose-topics.ts";
import { DOMAIN_TAGS } from "./domain-tags.ts";
import { x402PriceFor, x402RequiresPayment } from "./x402-pricing.ts";
import {
  X402_REQUIRED_HEADER,
  X402_RESPONSE_HEADER,
  X402_SIGNATURE_HEADER,
} from "./x402-headers.ts";
import { sampleFromSchema } from "./openapi-sample.ts";
import {
  ACCOUNTS_LIST_LIMIT_DEFAULT,
  ACCOUNTS_LIST_LIMIT_MAX,
  CHAIN_EVENTS_LIMIT_DEFAULT,
  CHAIN_EVENTS_LIMIT_MAX,
  EXPORT_CHAIN_EVENTS_LIMIT_DEFAULT,
  EXPORT_CHAIN_EVENTS_LIMIT_MAX,
  CHAIN_IDENTITY_HISTORY_LIMIT_DEFAULT,
  CHAIN_IDENTITY_HISTORY_LIMIT_MAX,
  GLOBAL_VALIDATOR_LIMIT_DEFAULT,
  GLOBAL_VALIDATOR_LIMIT_MAX,
  MOVERS_LIMIT_DEFAULT,
  MOVERS_LIMIT_MAX,
  VALIDATOR_ECONOMICS_LIMIT_DEFAULT,
  VALIDATOR_ECONOMICS_LIMIT_MAX,
  SUBNET_EVENT_SUMMARY_RECENT_LIMIT_DEFAULT,
  SUBNET_EVENT_SUMMARY_RECENT_LIMIT_MAX,
  TOP_HOLDERS_LIMIT_DEFAULT,
  TOP_HOLDERS_LIMIT_MAX,
  SUBNET_HOLDERS_LIMIT_DEFAULT,
  SUBNET_HOLDERS_LIMIT_MAX,
  CHAIN_HOLDERS_LIMIT_DEFAULT,
  CHAIN_HOLDERS_LIMIT_MAX,
  SURFACE_HISTORY_LIMIT_DEFAULT,
  SURFACE_HISTORY_LIMIT_MAX,
  CHAIN_CONCENTRATION_HISTORY_WINDOWS,
  CHAIN_CONCENTRATION_SUBNETS_LIMIT_DEFAULT,
  CHAIN_CONCENTRATION_SUBNETS_LIMIT_MAX,
  EMISSION_PIPELINE_LIMIT_MAX,
  FEED_LIMIT_MAX,
  RELATIONS_PAGE_DEFAULT,
  RELATIONS_PAGE_MAX,
  NETUID_LIST_MAX_IDS,
} from "./route-limits.ts";
import { EMISSION_PIPELINE_SORT_FIELDS } from "./emission-pipeline-surface.ts";
import {
  CONCENTRATION_LENSES,
  CONCENTRATION_RANKING_SORTS,
  DEFAULT_CONCENTRATION_LENS,
  DEFAULT_CONCENTRATION_RANKING_SORT,
} from "./concentration.ts";

// Shared by the artifact entry and the route entry so the two cannot drift --
// the same single-source pattern the sibling chain-holders description uses.
const CHAIN_CONCENTRATION_SUBNETS_DESCRIPTION =
  `Rank subnets by one concentration lens (${CONCENTRATION_LENSES.join(", ")}). The default lens is ${DEFAULT_CONCENTRATION_LENS}. ` +
  CONCENTRATION_LENS_DESCRIPTION +
  ` Sort by ${CONCENTRATION_RANKING_SORTS.join(", ")} (default ${DEFAULT_CONCENTRATION_RANKING_SORT}). The default direction depends on the sort key. Use order to override it. Unmeasured distributions sort last in either direction. ` +
  `The limit defaults to ${CHAIN_CONCENTRATION_SUBNETS_LIMIT_DEFAULT} and cannot exceed ${CHAIN_CONCENTRATION_SUBNETS_LIMIT_MAX}. Compare ratios across subnets. Totals use subnet-specific units. Mainnet only.`;

import type { Schema } from "./openapi-sample.ts";

type Row = Record<string, unknown>;

/** A typed empty row, so a `?? ` fallback needs no cast. */
const EMPTY_CONTRACT_ROW: Row = {};

/** The row under an untyped value, or null. */
function rowOf(value: unknown): Row | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Row)
    : null;
}

/**
 * The parameter names `SHARED_QUERY_PARAMETER_DESCRIPTIONS` covers.
 *
 * A SECOND declaration of that map's keys, which normally would not survive
 * review here -- and the reason it does is a hard ordering constraint rather
 * than a preference. `route()` runs at module load, hundreds of lines above
 * where the map is declared, so reading the map from the parameter emitter is
 * a temporal dead zone: it throws `Cannot access ... before initialization`
 * during import. Hoisting the map itself would move ~200 lines of prose past
 * every route in the file.
 *
 * The list is therefore small, adjacent to its purpose, and GATED --
 * `tests/shared-query-parameter-descriptions.test.ts` asserts it equals the
 * map's own keys, so the two cannot drift.
 *
 * What it decides: whether a parameter's prose may fall back to the builder's
 * `.describe()` (#10219). A name in here has a sentence that differs per
 * SURFACE -- `limit` is rejected on REST and clamped on MCP -- and a builder
 * shared by both surfaces must not be able to overwrite it.
 */
export const SHARED_DESCRIPTION_NAMES: ReadonlySet<string> = new Set([
  "fields",
  "limit",
  "netuid",
  "offset",
  "q",
  "window",
]);

interface QueryParameterSpec {
  name: string;
  description?: string;
  schema: unknown;
}

interface QueryCollectionSpec {
  collection?: string | null;
  csvResponse?: boolean;
  filterNames?: string[];
  parameters: QueryParameterSpec[];
}

type QueryParametersInput = QueryParameterSpec[] | QueryCollectionSpec;

interface RetirementInfo {
  code: string;
  http_status: number;
  message: string;
}
export const SCHEMA_VERSION = 1;

/**
 * The human-facing origin — the block explorer, not the API.
 *
 * Lives here beside PRIMARY_DOMAIN because it had three copies before
 * (src/feeds.ts, src/subnet-news.ts, and the MCP server's icon URLs wanted a
 * fourth). Anything a person is meant to open in a browser -- feed item links,
 * the MCP handshake's websiteUrl and icons -- resolves against this.
 */
export const SITE_ORIGIN = "https://metagraph.sh";

/** The public page for one subnet, or the index when the netuid is unknown.
 *
 * Lives here, beside the origin it is built from, rather than in the feed
 * module that wants it: `src/feeds.ts` cannot export it to `src/revenue-feed.ts`
 * without a cycle (feeds imports the item builders, not the other way round),
 * and a second copy of the path is a second thing that can drift from the route. */
export function subnetPageUrl(netuid: number | null | undefined): string {
  return netuid == null
    ? `${SITE_ORIGIN}/subnets`
    : `${SITE_ORIGIN}/subnets/${netuid}`;
}

/**
 * This repository's canonical URL, as published to consumers.
 *
 * One constant because it is published twice -- by the worker-computed MCP
 * server card and by the MCP Registry listing (server.json) -- and two
 * published descriptions of the same server disagreeing is the defect class
 * ADR 0027 exists about. scripts/validate-mcp.ts asserts the listing against
 * this rather than against a second literal.
 */
export const REPOSITORY_URL = "https://github.com/JSONbored/metagraphed";
export const API_BASE_PATH = "/api/v1";
export const TYPE_DEFINITIONS_PATH = "/metagraph/types.d.ts";

// The published query-parameter schemas, derived from the ONE vocabulary in
// schemas-src/query-params.ts (#10073).
//
// These four used to be raw JSON literals declared here, a second vocabulary
// beside the Zod one the MCP surface publishes from. Two declarations of one
// parameter is what put 290 of 658 tool/route argument pairs into disagreement
// — `netuid` bounded on one side and not the other, `fields` carrying two
// different regexes, `q` a ceiling on one surface only.
//
// CONSTRAINTS ONLY. `parameterSchema()` drops the builder's `description` and
// `examples`, so the MCP-audience wording does not leak into openapi.json:
// an agent and an OpenAPI reader need different prose, and the REST side has
// its own in SHARED_QUERY_PARAMETER_DESCRIPTIONS. What is shared is the part
// that must not disagree — the bound.
//
// These objects are load-bearing at RUNTIME, not just documentation:
// validateListQuery (workers/list-query.ts) reads `type`, `enum`, `maxLength`,
// `pattern`, `minimum` and `maximum` straight off them to decide a 400.
function parameterSchema(schema: z.ZodType): Row {
  const emitted = z.toJSONSchema(schema, {
    target: "draft-2020-12",
    io: "input",
  }) as Row;
  // `$schema` is per-document metadata; an OpenAPI parameter is embedded.
  // `description`/`examples` are the builder's MCP prose, deliberately dropped.
  const {
    $schema: _schema,
    description: _description,
    examples: _examples,
    ...rest
  } = emitted;
  // z.int() stamps the safe-integer range as if it were a declared bound; the
  // same normalisation the MCP surface applies, for the same reason — a
  // parameter that genuinely has no ceiling (`cursor`) must not publish a fake
  // one, and stripping the sentinel is what lets a real `.max()` mean something.
  return stripSentinelIntegerBounds(rest);
}

// `netuid` is the ONLY parameter this shape was ever used for (20 sites), and
// it is a u16 on chain — so it publishes the real ceiling now rather than
// leaving 65536..2^53 looking like a subnet id nobody has registered yet.
//
// `integerSchema` and `filterTextSchema` are the two used as COLLECTION FILTER
// values, so they stay Zod (#10080): queryCollection() renders each filter to
// JSON for the readers that need it and keeps the Zod for listQuerySchema() to
// compose with. `searchTextSchema` and `fieldListSchema` are only ever used at
// a direct parameter site, so they are rendered here.
const integerSchema = netuidSchema();
const filterTextSchema = filterTokenSchema();
const searchTextSchema = parameterSchema(querySchema());
// Every route that publishes `fields` resolves it through the SAME
// `parseFieldsParam` (src/field-projection.ts), so they all publish the same
// syntax. Four routes outside the list collections -- chain/emission-pipeline
// and the three neuron reads -- used to publish a bare `{type:"string"}`
// instead, documenting nothing on the one parameter whose format a caller
// cannot guess. Confirmed against production: `?fields=bogus!!` is a 400 on
// emission-pipeline, and `?fields=uid,%20hotkey` is a 200 on the metagraph
// read, which is exactly what this pattern says.
const fieldListSchema = parameterSchema(fieldsSchema());

// Scope the default to global JSON catalogs. Subnet and provider views share
// their collection schemas but can still return their entire scoped result.
export const CATALOG_JSON_LIMITS: ReadonlyMap<string, number> = new Map([
  ["/api/v1/candidates", DEFAULT_LIMIT],
  ["/api/v1/endpoints", DEFAULT_LIMIT],
  ["/api/v1/evidence", DEFAULT_LIMIT],
  ["/api/v1/surfaces", DEFAULT_LIMIT],
]);

/**
 * Query parameters a LIST route adds on top of its collection's own (#6571).
 *
 * Keyed by route path and held as Zod, so the published parameter and
 * `listQuerySchema()`'s property come from ONE object rather than from a
 * literal at the route() call and a copy in the schema. One entry today; this
 * is where the second one goes.
 */
export const LIST_QUERY_ROUTE_EXTRAS: Record<
  string,
  Record<string, z.ZodType>
> = {
  // The incidents feed is scoped by a trailing window on top of the
  // collection's filters.
  //
  // `.optional()` because the route publishes `required: false` and the
  // handler defaults it -- this was the one route whose Zod object claimed a
  // parameter was mandatory, which nothing noticed while the object was only
  // read for its `properties` (#10218 parses with it, where a bare request
  // would have 400'd).
  "/api/v1/incidents": {
    window: windowSchema(["7d", "30d"], "7d").optional(),
  },
};

export const API_QUERY_COLLECTIONS = {
  candidates: queryCollection("candidates", {
    filters: {
      netuid: integerSchema,
      kind: enumSchema(QUERY_ENUMS.surfaceKind),
      provider: filterTextSchema,
      state: enumSchema(QUERY_ENUMS.candidateState),
      // Same exact-match id filter as pools / endpoint-pools; confidence enum
      // matches profiles (#6242).
      id: filterTextSchema,
      confidence: enumSchema(["low", "medium", "high"]),
    },
    sort: ["confidence", "id", "kind", "name", "netuid", "provider", "state"],
  }),
  claims: queryCollection("claims", {
    search: ["subject", "claim", "source_url", "support_summary"],
    sort: ["claim", "source_url", "subject", "verified_at"],
  }),
  curation: queryCollection("curation", {
    filters: {
      netuid: integerSchema,
      coverage_level: enumSchema(QUERY_ENUMS.coverageLevel),
      // #6238: curation_level is already a sort target here and a real filter on
      // the sibling gaps collection; expose it as a filter too so callers can
      // narrow, not just order, by it. Same shared enum gaps uses.
      curation_level: enumSchema(QUERY_ENUMS.curationLevel),
    },
    sort: ["coverage_level", "curation_level", "name", "netuid"],
  }),
  "coverage-depth": queryCollection("rows", {
    filters: {
      netuid: integerSchema,
      tier: enumSchema(QUERY_ENUMS.coverageDepthTier),
      agent_status: enumSchema(QUERY_ENUMS.agentReadinessStatus),
      blocker_level: enumSchema(QUERY_ENUMS.agentBlockerLevel),
    },
    search: ["name", "slug", "top_gap_codes", "recommended_next_action"],
    sort: [
      "agent_status",
      "blocker_level",
      "name",
      "netuid",
      "priority_score",
      "score",
      "tier",
    ],
  }),
  "curated-surfaces": queryCollection("surfaces", {
    filters: {
      netuid: integerSchema,
      kind: enumSchema(QUERY_ENUMS.surfaceKind),
      provider: filterTextSchema,
      // Same exact-match id filter as pools / endpoint-pools (#6242).
      id: filterTextSchema,
      // Server-side because the UI's own "auth required" / "public safe"
      // shortcuts were applying them CLIENT-side over one loaded page. With the
      // default page size of 25 against 3,494 surfaces, ?auth=required rendered
      // at most the auth rows inside the first 25 -- 6 of the 1,184 that match.
      // A filter that silently under-reports by 99% is worse than one that
      // errors, because it looks like it worked.
      auth_required: enumSchema(["true", "false"]),
      public_safe: enumSchema(["true", "false"]),
      rate_limited: enumSchema(["true", "false"]),
    },
    presenceFilters: { rate_limited: "rate_limit_notes" },
    sort: ["id", "kind", "name", "netuid", "provider"],
  }),
  documents: queryCollection("documents", {
    filters: {
      // Document *type* (subnet/surface/provider), distinct from surface
      // *kind* (openapi/website/sdk/...) — do not reuse QUERY_ENUMS.surfaceKind.
      type: enumSchema(["subnet", "surface", "provider"]),
      netuid: integerSchema,
    },
    search: ["title", "subtitle", "slug", "tokens"],
    sort: ["netuid", "slug", "title", "type"],
  }),
  economics: queryCollection("subnets", {
    filters: {
      netuid: integerSchema,
      registration_allowed: enumSchema(["true", "false"]),
    },
    search: ["name", "slug"],
    sort: [
      "alpha_fdv_tao",
      "alpha_market_cap_tao",
      "alpha_price_change_1d",
      "alpha_price_change_1h",
      "alpha_price_change_1m",
      "alpha_price_change_7d",
      "alpha_price_tao",
      "block",
      "emission_share",
      "max_stake_alpha",
      "max_uids",
      "max_validators",
      "miner_count",
      "miner_readiness",
      "name",
      "netuid",
      "open_slots",
      "registration_cost_tao",
      "subnet_volume_tao",
      "total_stake_alpha",
      "validator_count",
    ],
  }),
  endpoints: queryCollection("endpoints", {
    filters: {
      known_status: enumSchema(["true", "false"]).describe(
        "Select endpoints with a known served status (ok, degraded or failed), or without one. This does not assert freshness or configured monitoring.",
      ),
      kind: enumSchema(QUERY_ENUMS.surfaceKind),
      layer: enumSchema(QUERY_ENUMS.endpointLayer),
      netuid: integerSchema,
      pool_eligible: enumSchema(["true", "false"]),
      provider: filterTextSchema,
      publication_state: enumSchema(QUERY_ENUMS.endpointPublicationState),
      status: enumSchema(QUERY_ENUMS.healthStatus),
    },
    search: [
      "id",
      "surface_id",
      "surface_key",
      "url",
      "provider",
      "operator",
      "kind",
      "subnet_name",
      "subnet_slug",
    ],
    sort: [
      "kind",
      "last_checked",
      "latency_ms",
      "layer",
      "netuid",
      "pool_eligible",
      "provider",
      "publication_state",
      "score",
      "status",
    ],
    rangeFilters: ["latency_ms", "score"],
    valueSetFilters: {
      known_status: {
        field: "status",
        values: QUERY_ENUMS.healthStatus.filter(
          (status) => status !== "unknown",
        ),
      },
    },
  }),
  "endpoint-pools": queryCollection("pools", {
    filters: {
      id: filterTextSchema,
      // From the vocabulary rather than a literal, and stated in three
      // collections before this. list_rpc_pools published ENDPOINT_LAYER_VALUES
      // for the same parameter and every value it advertised was rejected here
      // (#10118): two lists that look interchangeable need one name each, and
      // every surface needs to read the same one.
      kind: enumSchema(RPC_POOL_KIND_VALUES),
    },
    sort: ["eligible_count", "endpoint_count", "id", "kind"],
    rangeFilters: ["eligible_count", "endpoint_count"],
  }),
  // #6570: rpc-pools is the Bittensor-RPC-scoped predecessor of the
  // generalized endpoint-pools collection above — same pools[] row shape,
  // same filter/sort/range surface, distinct artifact (rpc/pools.json).
  "rpc-pools": queryCollection("pools", {
    filters: {
      id: filterTextSchema,
      kind: enumSchema(RPC_POOL_KIND_VALUES),
    },
    sort: ["eligible_count", "endpoint_count", "id", "kind"],
    rangeFilters: ["eligible_count", "endpoint_count"],
  }),
  "endpoint-incidents": queryCollection("incidents", {
    filters: {
      netuid: integerSchema,
      kind: enumSchema(QUERY_ENUMS.surfaceKind),
      provider: filterTextSchema,
      status: enumSchema(QUERY_ENUMS.healthStatus),
      severity: enumSchema(QUERY_ENUMS.endpointIncidentSeverity),
      state: enumSchema(QUERY_ENUMS.endpointIncidentState),
    },
    sort: [
      "detected_at",
      "endpoint_id",
      "kind",
      "last_checked",
      "netuid",
      "provider",
      "severity",
      "state",
      "status",
    ],
  }),
  // Global cross-subnet downtime ledger served by GET /api/v1/incidents (#6571):
  // the per-surface `surfaces` rollup formatGlobalIncidents produces, paginated
  // on top of the route's own `window` scope so callers can page/sort/filter a
  // 30-day list the same way the sibling endpoint-incidents route already does.
  incidents: queryCollection("surfaces", {
    filters: {
      netuid: integerSchema,
    },
    sort: ["downtime_ms", "incident_count", "netuid", "surface_id"],
  }),
  gaps: queryCollection("gaps", {
    filters: {
      netuid: integerSchema,
      coverage_level: enumSchema(QUERY_ENUMS.coverageLevel),
      curation_level: enumSchema(QUERY_ENUMS.curationLevel),
    },
    sort: ["coverage_level", "curation_level", "gap_count", "name", "netuid"],
  }),
  profiles: queryCollection("profiles", {
    filters: {
      netuid: integerSchema,
      subnet_type: enumSchema(QUERY_ENUMS.subnetType),
      curation_level: enumSchema(QUERY_ENUMS.curationLevel),
      review_state: filterTextSchema,
      confidence: enumSchema(["low", "medium", "high"]),
      profile_level: enumSchema(QUERY_ENUMS.profileLevel),
    },
    search: ["name", "slug", "project_name", "team", "categories"],
    sort: [
      "candidate_count",
      "completeness_score",
      "curation_level",
      "interface_count",
      "missing_critical_count",
      "name",
      "netuid",
      "operational_interface_count",
      "profile_level",
      "review_state",
    ],
  }),
  "profile-completeness": queryCollection("profiles", {
    filters: {
      netuid: integerSchema,
      profile_level: enumSchema(QUERY_ENUMS.profileLevel),
      confidence: enumSchema(["low", "medium", "high"]),
      identity_level: enumSchema(["none", "directory", "partial", "complete"]),
      identity_promotion_kinds: enumSchema(QUERY_ENUMS.surfaceKind),
      native_name_quality: enumSchema(["chain", "placeholder", "empty"]),
    },
    sort: [
      "candidate_count",
      "completeness_score",
      "identity_level",
      "identity_promotion_kind_count",
      "identity_surface_count",
      "live_identity_candidate_kind_count",
      "missing_critical_count",
      "name",
      "native_identity_signal_count",
      "native_name_quality",
      "netuid",
      "priority_score",
      "profile_level",
      "stale_identity_candidate_kind_count",
    ],
  }),
  "review-gap-priorities": queryCollection("priorities", {
    filters: {
      netuid: integerSchema,
      curation_level: enumSchema(QUERY_ENUMS.curationLevel),
      missing_kinds: enumSchema(QUERY_ENUMS.surfaceKind),
      review_state: filterTextSchema,
    },
    sort: [
      "candidate_count",
      "curation_level",
      "missing_kinds",
      "name",
      "netuid",
      "priority_score",
      "surface_count",
      "verified_candidate_count",
    ],
  }),
  "adapter-candidates": queryCollection("candidates", {
    filters: {
      netuid: integerSchema,
      curation_level: enumSchema(QUERY_ENUMS.curationLevel),
      candidate_api_kinds: enumSchema(QUERY_ENUMS.surfaceKind),
      operational_kinds: enumSchema(QUERY_ENUMS.surfaceKind),
      reason_codes: filterTextSchema,
      recommended_adapter_kind: enumSchema(QUERY_ENUMS.recommendedAdapterKind),
    },
    sort: [
      "candidate_api_count",
      "candidate_api_kinds",
      "curation_level",
      "name",
      "netuid",
      "operational_kinds",
      "operational_surface_count",
      "priority_score",
      "recommended_adapter_kind",
    ],
  }),
  "enrichment-queue": queryCollection("queue", {
    filters: {
      curation_level: enumSchema(QUERY_ENUMS.curationLevel),
      direct_submission_kinds: enumSchema(QUERY_ENUMS.surfaceKind),
      evidence_action: enumSchema([
        "submit-new-evidence",
        "verify-existing-evidence",
        "replace-stale-evidence",
        "review-existing-evidence",
        "maintainer-review-existing-evidence",
        "monitor",
      ]),
      identity_level: enumSchema(["none", "directory", "partial", "complete"]),
      lane: enumSchema([
        "direct-submission",
        "maintainer-review",
        "adapter-candidate",
        "monitoring-followup",
        "baseline-monitoring",
      ]),
      missing_kinds: enumSchema(QUERY_ENUMS.surfaceKind),
      netuid: integerSchema,
      profile_level: enumSchema(QUERY_ENUMS.profileLevel),
      reason_codes: filterTextSchema,
      review_state: filterTextSchema,
      manual_review_required: enumSchema(["true", "false"]),
    },
    search: ["name", "slug", "recommended_action", "reason_codes"],
    sort: [
      "adapter_score",
      "candidate_count",
      "completeness_score",
      "curation_level",
      "endpoint_count",
      "evidence_action",
      "identity_level",
      "identity_surface_count",
      "lane",
      "name",
      "netuid",
      "operational_interface_count",
      "priority_score",
      "profile_level",
      "review_state",
      "stale_candidate_count",
      "surface_count",
      "verified_candidate_count",
    ],
  }),
  "enrichment-evidence": queryCollection("entries", {
    filters: {
      direct_submission_kinds: enumSchema(QUERY_ENUMS.surfaceKind),
      evidence_action: enumSchema([
        "submit-new-evidence",
        "verify-existing-evidence",
        "replace-stale-evidence",
        "review-existing-evidence",
        "maintainer-review-existing-evidence",
        "monitor",
      ]),
      lane: enumSchema([
        "direct-submission",
        "maintainer-review",
        "adapter-candidate",
        "monitoring-followup",
        "baseline-monitoring",
      ]),
      missing_kinds: enumSchema(QUERY_ENUMS.surfaceKind),
      netuid: integerSchema,
    },
    search: ["name", "slug", "evidence_action"],
    sort: ["evidence_action", "lane", "name", "netuid", "priority_score"],
  }),
  "enrichment-targets": queryCollection("targets", {
    filters: {
      auto_review_candidate: enumSchema(["true", "false"]),
      evidence_action: enumSchema([
        "submit-new-evidence",
        "verify-existing-evidence",
        "replace-stale-evidence",
        "review-existing-evidence",
        "maintainer-review-existing-evidence",
        "monitor",
      ]),
      identity_level: enumSchema(["none", "directory", "partial", "complete"]),
      kind: enumSchema(QUERY_ENUMS.surfaceKind),
      lane: enumSchema([
        "direct-submission",
        "maintainer-review",
        "adapter-candidate",
        "monitoring-followup",
        "baseline-monitoring",
      ]),
      manual_review_required: enumSchema(["true", "false"]),
      missing_kinds: enumSchema(QUERY_ENUMS.surfaceKind),
      netuid: integerSchema,
      profile_level: enumSchema(QUERY_ENUMS.profileLevel),
      reason_codes: filterTextSchema,
      submission_route: enumSchema([
        "direct-candidate-pr",
        "adapter-request",
        "maintainer-review",
        "status-report",
      ]),
      target_action: enumSchema([
        "submit-new-candidate",
        "replace-stale-candidate",
        "verify-existing-candidate",
        "review-existing-candidate",
        "adapter-review",
        "maintainer-review",
        "monitoring-followup",
      ]),
      target_type: enumSchema([
        "surface-candidate",
        "adapter-review",
        "maintainer-review",
        "monitoring-followup",
      ]),
    },
    search: [
      "name",
      "slug",
      "contribution_prompt",
      "recommended_action",
      "reason_codes",
    ],
    sort: [
      "auto_review_candidate",
      "evidence_action",
      "identity_level",
      "kind",
      "lane",
      "manual_review_required",
      "name",
      "netuid",
      "priority_score",
      "profile_level",
      "submission_route",
      "target_action",
      "target_type",
    ],
  }),
  "health-subnets": queryCollection("subnets", {
    filters: {
      netuid: integerSchema,
      status: enumSchema(QUERY_ENUMS.healthStatus),
    },
    sort: [
      "avg_latency_ms",
      "degraded_count",
      "failed_count",
      "last_checked",
      "last_ok",
      "name",
      "netuid",
      "ok_count",
      "status",
      "surface_count",
      "unknown_count",
    ],
  }),
  "health-surfaces": queryCollection("surfaces", {
    filters: {
      netuid: integerSchema,
      kind: enumSchema(QUERY_ENUMS.surfaceKind),
      provider: filterTextSchema,
      status: enumSchema(QUERY_ENUMS.healthStatus),
      classification: enumSchema(QUERY_ENUMS.healthClassification),
    },
    sort: [
      "classification",
      "kind",
      "last_checked",
      "last_ok",
      "latency_ms",
      "netuid",
      "provider",
      "status",
      "status_code",
      "surface_id",
      "verified_at",
    ],
  }),
  pools: queryCollection("pools", {
    filters: {
      id: filterTextSchema,
      kind: enumSchema(RPC_POOL_KIND_VALUES),
    },
    sort: ["eligible_count", "endpoint_count", "id", "kind"],
    rangeFilters: ["eligible_count", "endpoint_count"],
  }),
  providers: queryCollection("providers", {
    filters: {
      id: filterTextSchema,
      kind: enumSchema(QUERY_ENUMS.providerKind),
      authority: enumSchema(QUERY_ENUMS.providerAuthority),
    },
    sort: ["authority", "id", "kind", "name"],
  }),
  sources: queryCollection("sources", {
    search: ["id", "kind", "path"],
    sort: ["id", "kind", "path", "record_count"],
  }),
  // #9981: four routes served a whole baked document with no way to ask for
  // less. Measured against production: /contracts is 223 `artifacts`,
  // /fixtures 408 `fixtures`, /agent-catalog 126 `subnets` and one subnet's
  // /trajectory 400 `points` -- collections wearing a document's clothes, not
  // documents whose size is the point. Declaring the collection is the whole
  // change: the router already pages any route that names one, so these get
  // the same limit/offset/sort/fields every other list route has, and the
  // count fields keep spanning the unfiltered set.
  //
  // No filters or sort keys are declared. Paging is what these routes lacked;
  // inventing a filter vocabulary for them without a caller asking would be
  // guessing at a contract, and each is additive later.
  "agent-catalog": queryCollection("subnets", {
    sort: ["netuid", "callable_count", "completeness_score", "example_count"],
  }),
  contracts: queryCollection("artifacts", {
    sort: ["id", "path", "contract_version"],
  }),
  fixtures: queryCollection("fixtures", {
    sort: ["captured_at", "netuid", "surface_id"],
  }),
  "subnet-trajectory": queryCollection("points", {
    sort: ["date", "completeness_score", "surface_count", "endpoint_count"],
  }),
  subnets: queryCollection("subnets", {
    csvFilters: { netuids: "netuid" },
    // ?domain= matches the union of curated categories + derived_categories
    // (issue #345), so a derived domain tag OR a curated category resolves it.
    arrayFilters: { domain: ["categories", "derived_categories"] },
    filters: {
      netuid: integerSchema,
      netuids: netuidListSchema(),
      coverage_level: enumSchema(QUERY_ENUMS.coverageLevel),
      curation_level: enumSchema(QUERY_ENUMS.curationLevel),
      domain: enumSchema(DOMAIN_TAGS),
      status: enumSchema(QUERY_ENUMS.subnetStatus),
      subnet_type: enumSchema(QUERY_ENUMS.subnetType),
    },
    search: ["name", "slug"],
    sort: [
      "block",
      "candidate_count",
      "coverage_level",
      "curation_level",
      "integration_readiness",
      "mechanism_count",
      "name",
      "netuid",
      "participant_count",
      "probed_surface_count",
      "status",
      "subnet_type",
      "surface_count",
      "tempo",
    ],
    // Inclusive numeric range filters: ?min_surface_count=5&max_tempo=360, etc.
    // integration_readiness generalizes the one-off min_readiness the MCP
    // list_subnets tool exposes, so REST can rank/threshold by the same field.
    rangeFilters: [
      "block",
      "candidate_count",
      "integration_readiness",
      "mechanism_count",
      "participant_count",
      "probed_surface_count",
      "surface_count",
      "tempo",
    ],
  }),
};

// Every catalog entry carries a lifecycle status. `live` is the default and the
// overwhelming majority; `retired` means the route still exists but always
// refuses the read, so a consumer must not treat the entry as fetchable (#6358).
// Applied through the artifact() helper so the field cannot be forgotten on a
// new entry, and so the catalog can describe a retirement instead of silently
// dropping the artifact -- which would leave a consumer with a 410 and no
// explanation of where the data went.
export const ARTIFACT_STATUS_LIVE = "live";
export const ARTIFACT_STATUS_RETIRED = "retired";

// The current-state health artifacts (latest/summary/subnets/{netuid}) are
// retired on every network prefix by the live-only policy (#490/#498):
// workers/api.ts answers them with this exact code/status/message before any
// read is attempted, via RETIRED_CURRENT_HEALTH_ARTIFACT_PATTERN. Mirrored here
// verbatim so the catalog cannot drift from the runtime. Note this covers only
// those three -- health-history (/metagraph/health/history/{date}.json) is NOT
// matched by that pattern and is still served, so it stays live.
const RETIRED_CURRENT_HEALTH = {
  status: ARTIFACT_STATUS_RETIRED,
  retirement: {
    code: "retired_artifact",
    http_status: 410,
    message:
      "Current-state health artifacts are retired; use the live API health endpoints instead.",
  },
};

// Delivery: a catalog entry is either BACKED BY A FILE (the build writes it to
// public/metagraph or the R2 staging root, and the Worker serves that object) or
// COMPUTED LIVE per request from the store/KV/RPC with no file anywhere. Every
// such entry already said so in prose ("... no static file"), which meant the
// build could not act on it: scripts/validate-schemas.ts restated the same fact
// as its own hand-maintained id list, and a new computed route that nobody
// remembered to add there failed CI with a bare `ENOENT ...
// public/metagraph/<x>.json` naming neither the cause nor the list to edit.
// Applied through the artifact() helper like `status` above so the fact lives
// once, on the entry, where a new route's author is already typing.
const COMPUTED_LIVE = { computed: true };

export const PUBLIC_ARTIFACTS = [
  artifact(
    "contracts",
    "/metagraph/contracts.json",
    "Public artifact contract metadata for metagraph.sh consumers.",
    "ContractsArtifact",
  ),
  artifact(
    "providers",
    "/metagraph/providers.json",
    "Provider/source registry.",
    "ProvidersArtifact",
  ),
  artifact(
    "provider-detail",
    "/metagraph/providers/{slug}.json",
    "Per-provider detail payload.",
    "ProviderArtifact",
  ),
  artifact(
    "entities",
    "/metagraph/entities.json",
    "Curated address-label registry (#6737/#10483): one entry per ss58 that has cleared docs/nametag-evidence-bar.md, each carrying the source_urls that prove the attribution, plus the money-map roles (treasury, burn, payment-collector, multisig) and the netuid a subnet-scoped label belongs to. There is deliberately no `owner` category — subnet ownership is chain-derived from SubnetOwner and must never be hand-declared, and a `burn` label additionally requires unspendable_proof because a burn is a claim until proven. Built from registry/entities/ minus rejected entries; an empty list is the honest state of a curated layer, not a cold store.",
    "EntitiesArtifact",
  ),
  artifact(
    "provider-endpoints",
    "/metagraph/providers/{slug}/endpoints.json",
    "Endpoint resources for one provider or operator.",
    "ProviderEndpointsArtifact",
  ),
  artifact(
    "api-index",
    "/metagraph/api-index.json",
    "Clean API route index for metagraph.sh consumers.",
    "ApiIndexArtifact",
  ),
  artifact(
    "openapi",
    "/metagraph/openapi.json",
    "OpenAPI 3.1 contract for the metagraph.sh backend API.",
    "OpenApiArtifact",
  ),
  artifact(
    "type-definitions",
    "/metagraph/types.d.ts",
    "Generated TypeScript definitions for metagraph.sh backend consumers.",
    null,
  ),
  artifact(
    "changelog",
    "/metagraph/changelog.json",
    "Reviewable generated artifact and subnet-change summary.",
    "ChangelogArtifact",
  ),
  artifact(
    "subnets",
    "/metagraph/subnets.json",
    "All active Finney subnets with compact registry metadata.",
    "SubnetsArtifact",
  ),
  artifact(
    "metagraph-latest",
    "/metagraph/metagraph/latest.json",
    "Latest normalized all-subnet metagraph index with chain-native state and registry coverage metadata.",
    "SubnetsArtifact",
  ),
  artifact(
    "subnet-detail",
    "/metagraph/subnets/{netuid}.json",
    "Per-subnet detail payload.",
    "SubnetDetailArtifact",
  ),
  artifact(
    "subnet-overview",
    "/metagraph/overview/{netuid}.json",
    "Composed per-subnet overview: profile + health + curation + gaps + counts.",
    "SubnetOverviewArtifact",
  ),
  artifact(
    "profiles",
    "/metagraph/profiles.json",
    "Public-safe subnet identity and completeness profiles.",
    "SubnetProfilesArtifact",
  ),
  artifact(
    "profile-detail",
    "/metagraph/profiles/{netuid}.json",
    "Per-subnet public-safe profile detail.",
    "SubnetProfileArtifact",
  ),
  artifact(
    "surfaces",
    "/metagraph/surfaces.json",
    "Curated public interface surfaces only.",
    "SurfacesArtifact",
  ),
  artifact(
    "surface-aliases",
    "/metagraph/surface-aliases.json",
    "Deprecated surface display-id aliases mapped to stable surface keys for renamed surfaces.",
    "SurfaceAliasesArtifact",
  ),
  artifact(
    "surfaces-subnet",
    "/metagraph/surfaces/{netuid}.json",
    "Curated public interface surfaces for one subnet.",
    "SubnetSurfacesArtifact",
  ),
  artifact(
    "endpoints",
    "/metagraph/endpoints.json",
    "Generalized endpoint/resource registry derived from curated surfaces and probe observations.",
    "EndpointsArtifact",
  ),
  artifact(
    "endpoints-subnet",
    "/metagraph/endpoints/{netuid}.json",
    "Generalized endpoint/resource registry for one subnet.",
    "SubnetEndpointsArtifact",
  ),
  artifact(
    "candidates",
    "/metagraph/candidates.json",
    "Unpromoted candidate surfaces from public discovery.",
    "CandidatesArtifact",
  ),
  artifact(
    "candidates-subnet",
    "/metagraph/candidates/{netuid}.json",
    "Unpromoted candidate surfaces for one subnet.",
    "SubnetCandidatesArtifact",
  ),
  artifact(
    "review-queue",
    "/metagraph/review-queue.json",
    "Candidate surfaces queued for maintainer review.",
    "ReviewQueueArtifact",
  ),
  artifact(
    "search",
    "/metagraph/search.json",
    "Compact search index for subnets, surfaces, and providers.",
    "SearchArtifact",
  ),
  artifact(
    "search-index",
    "/metagraph/search-index.json",
    "Slim search index (the same documents as search.json without the per-document token blobs) for fast browser typeahead and listing.",
    "SearchIndexArtifact",
  ),
  artifact(
    "coverage",
    "/metagraph/coverage.json",
    "Registry coverage counts and source precedence.",
    "CoverageArtifact",
  ),
  artifact(
    "coverage-depth",
    "/metagraph/coverage-depth.json",
    "Machine-usable coverage depth scorecard with per-subnet readiness dimensions and a ranked enrichment queue.",
    "CoverageDepthArtifact",
  ),
  artifact(
    "economics",
    "/metagraph/economics.json",
    "Per-subnet validator and economic metrics from the chain: validator/miner counts, total + max stake, registration cost, alpha price, derived alpha market-cap and FDV proxies, price-weighted emission share, and on-chain registration block height. " +
      LEGACY_EMISSION_SHARE_DESCRIPTION,
    "EconomicsArtifact",
  ),
  // --- The AI-native layer (ADR 0003), registered by #9092 -----------------
  // Live since the layer shipped and absent from this contract until now, so
  // openapi.json, the generated types, and every typed client were blind to
  // the three endpoints an agent would most want.
  artifact(
    "ask",
    "/metagraph/ai/ask.json",
    "A grounded natural-language answer over the registry, served live at POST /api/v1/ask (no static file -- the response answers one caller's question). Retrieval runs over the embedded surface/subnet corpus; the answer carries inline [n] markers resolved by `citations`, each naming the surface, its netuid/slug, its URL, and the retrieval score, so every claim is traceable to a registered surface rather than to the model. `context_count` is how many retrieved documents were in the context window and `model` names the generator, so an answer stays attributable. Returns 503 ai_unavailable on a deployment with no AI binding.",
    "AskArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "search-semantic",
    "/metagraph/ai/search-semantic.json",
    "Embedding-ranked discovery over the registry, served live at /api/v1/search/semantic (no static file). Matches by MEANING rather than by keyword, so it finds surfaces whose text never contains the query terms -- the complement to /api/v1/search, which is lexical. Each result carries its cosine `score`, what it is (`type`), the subnet (`netuid`/`slug`), a title/subtitle, the URL, and the surface's categories and service kinds. `model` names the embedding model so two runs can be told apart. Returns 503 ai_unavailable on a deployment with no AI binding.",
    "SemanticSearchArtifact",
    COMPUTED_LIVE,
  ),
  // --- Three routes served since their features shipped, documented by #9967.
  // Each was NAMED in an MCP tool's own description while absent from this
  // contract, so we were pointing agents at paths the document did not
  // describe -- and check-response-conformance silently SKIPS a route with no
  // spec entry, so none of them could drift, because nothing checked them.
  artifact(
    "webhook-subscription",
    "/metagraph/webhooks/subscriptions/{id}.json",
    "One webhook subscription's own record, served live at GET /api/v1/webhooks/subscriptions/{id} (no static file -- it is one subscriber's record plus the delivery outcomes the queue wrote beside it). Carries the registered `url`, whether it is `active`, the caller-supplied `filters` echoed back, and a `delivery` summary: `status` (ok / retrying / dead_letter), how many events are `pending`, how many reached `dead_letter`, and the `last_failure` with its attempt count and next scheduled attempt. `retrying` is not a lost event -- the queue schedules the retry; `dead_letter` is the state that means an event will never arrive. There is no listing route: an id is returned once, at creation.",
    "WebhookSubscriptionArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "alert-trigger",
    "/metagraph/alerts/triggers/{id}.json",
    "One alert trigger's own record, served live at GET /api/v1/alerts/triggers/{id} (no static file). Carries what the trigger watches -- `table_filter` and the four narrowing fields (`netuid`, `event_kind`, `account`, `min_amount_tao`), all nullable, so a trigger setting none of them matches every event on its table -- plus where it delivers (`channel`, `destination`), whether it is `active`, and its firing record (`last_matched_at`, `match_count`). `last_matched_at` is null until the trigger has fired once, which is distinct from a `match_count` of 0. Reading it back requires the owner token issued at creation.",
    "AlertTriggerArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "surface-verify",
    "/metagraph/surfaces/{surface_id}/verify.json",
    "A catalog-resolved liveness probe of ONE registered surface, served live at /api/v1/surfaces/{surface_id}/verify (no static file -- a stored verdict would be a stale one). Deliberately not arbitrary URL fetching: the caller names a surface the registry already knows and the Worker probes the URL it has on file, echoing the resolved identity (`surface_key`, `netuid`, `kind`, `url`, `provider`, `auth_required`) beside the outcome so a client can see exactly what was called on its behalf. `status`/`classification`/`callable` are the verdict, `latency_ms`/`status_code`/`error` the evidence, and `from_cache` says whether this was a fresh probe. 404 surface_not_found when no catalogued surface matches the id.",
    "SurfaceVerifyArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "emission-pipeline",
    "/metagraph/chain/emission-pipeline.json",
    "The Finney emission pipeline decomposed per subnet (#8744), served live at /api/v1/chain/emission-pipeline (no static file): stage 1's price share, MinerBurned, the gate input (equal to the price share since Finney 506), the post-Hill-gate share, SubnetEmissionEnabled, the reconstructed final share of block emission, the gate's give-or-take (gate_delta), distance to the bar measured against the WEIGHTED share, and the TAO split -- SubnetTaoInEmission (pool liquidity injection) vs SubnetExcessTao (chain buys), their total, and liquidity_fraction. Plus the network aggregate and the issuance-derived block emission. From runtime 509, `credited_flow` reports exact net, unmatured and credited rao with flow rank. `chain_state.flow_params` reports the effective flow settings when available. `emission_gate` carries the pinned runtime inspection when captured, with exact prices, maturity inputs in rao, both multipliers, flow rank and final weight. The runtime's `final_weight` is distinct from the reconstructed `final_share`. Each field carries its kind and source in `field_sources`, all values are pinned to `chain_state.block`, and the aggregate and individual share checks are evaluated on the rows being served -- `verification.verified` false means the response is not defensible and should not be used. The TAO channels are point samples at that block; measured across 14 consecutive blocks they move a few rao and liquidity_fraction varies by ~1e-5, so there is no rollup. Returns 503 rather than a body when the capture carries no pinned block.",
    "EmissionPipelineArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "chain-tokenomics",
    "/metagraph/chain/tokenomics.json",
    "TAO's supply, emission and halving schedule at one block, served live at /api/v1/chain/tokenomics (no static file). total_issuance_tao is SubtensorModule.TotalIssuance against the 21,000,000 TAO the halving curve approaches; halvings, block_emission_tao and daily_emission_tao are derived from issuance by the runtime's own rule (never the stale BlockEmission storage item, which still reads 1 TAO). schedule lists halving 0 through 8 with the issuance each begins at, 21M x (1 - 2^-n), and its emission. next_halving gives the TAO still to issue and earliest_at, the date if every 12-second block issued the current emission: recycled TAO leaves the issuance, so the halving comes no earlier and usually later. tao_removal reports the current mode and cumulative amounts burned and recycled since runtime 508. It also reports exact previous-block burn and recycling amounts and the signed issuance difference frozen at migration, in rao. Earlier burns stay counted in issuance after a switch to recycle mode. holdings reports subnet and root reserves and the remaining issuance. outside_reserves_tao includes counted burns and any opening ledger gap, so it cannot establish account balances. holdings is null when the reserve split is unavailable. Returns 503 when the capture carries no block or total issuance.",
    "ChainTokenomicsArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "deregistration-ranking",
    "/metagraph/chain/deregistration-ranking.json",
    "The order in which the chain would deregister subnets to make room for a new registration (#10285), served live at /api/v1/chain/deregistration-ranking (no static file). THIS IS THE PALLET'S OWN RULE, NOT A PRICE SORT: `Subtensor::get_network_to_prune()` skips root, skips every subnet still inside NetworkRegisteredAt + NetworkImmunityPeriod, compares `get_moving_alpha_price` -- which substitutes a FLAT 1.0 for a Stable (SubnetMechanism 0) subnet rather than reading SubnetMovingPrice -- and breaks a price tie on the EARLIER registration. Ordering by moving_price alone gets position one wrong: measured at block 8,808,300 a price-only sort names netuid 86, which sits at price 0 but is inside its immunity window and cannot be pruned at all, while the chain's answer is netuid 70. `ranked` carries only prunable subnets, rank 1 first; `immune` carries the protected ones ordered by how soon they lose protection -- the order in which they JOIN the ranking -- each with immune_until_block and blocks_until_prunable. `comparison_price` is what the pallet compares and `moving_price` the raw read beside it, so the Stable substitution is visible rather than inferred. Returns 503 rather than a body when the capture carries no pinned block or no immunity period, because an ordering computed without the immunity window is not approximate -- it is a different ordering that looks identical.",
    "SubnetDeregistrationRankingArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "economics-trends",
    "/metagraph/economics/trends.json",
    "Network-wide economics time series (#1307) aggregated per UTC day across all subnets from the daily subnet_snapshots rollup (the same source the per-subnet trajectory reads), served live at /api/v1/economics/trends; pass ?format=csv to download the per-day series as CSV (no static file).",
    "EconomicsTrendsArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "registry-summary",
    "/metagraph/registry-summary.json",
    "Registry-wide summary: completeness rollup, top subnets, level counts, latest changes.",
    "RegistrySummaryArtifact",
  ),
  artifact(
    "lineage",
    "/metagraph/lineage.json",
    "Cross-network subnet lineage: maintainer-approved mainnet ↔ testnet pairs with reviewed match evidence.",
    "LineageArtifact",
  ),
  artifact(
    "fixtures-index",
    "/metagraph/fixtures.json",
    "Index of captured live request/response fixtures (which surfaces carry a sanitized sample).",
    "FixturesIndexArtifact",
  ),
  artifact(
    "agent-resources",
    "/metagraph/agent-resources.json",
    "Machine index of every AI resource: the copyable agent, the MCP server + tools, the skill, llms.txt, OpenAPI, and the agent-facing APIs.",
    "AgentResourcesArtifact",
  ),
  artifact(
    "fixture-detail",
    "/metagraph/fixtures/{surface_id}.json",
    "A captured, sanitized live request/response sample for one surface.",
    "FixtureArtifact",
  ),
  artifact(
    "curation",
    "/metagraph/curation.json",
    "Curation state and gaps for every active subnet.",
    "CurationArtifact",
  ),
  artifact(
    "gaps",
    "/metagraph/gaps.json",
    "Missing public interface facets by subnet.",
    "GapsArtifact",
  ),
  artifact(
    "verification",
    "/metagraph/verification/latest.json",
    "Latest candidate verification snapshot.",
    "VerificationArtifact",
  ),
  artifact(
    "verification-subnet",
    "/metagraph/verification/subnets/{netuid}.json",
    "Latest candidate verification snapshot for one subnet.",
    "SubnetVerificationArtifact",
  ),
  artifact(
    "freshness",
    "/metagraph/freshness.json",
    "Freshness and staleness summary for generated backend data.",
    "FreshnessArtifact",
  ),
  artifact(
    "source-health",
    "/metagraph/source-health.json",
    "Upstream source and provider health summary.",
    "SourceHealthArtifact",
  ),
  artifact(
    "source-snapshots",
    "/metagraph/source-snapshots.json",
    "Compact hashes and counts for canonical source inputs.",
    "SourceSnapshotsArtifact",
  ),
  artifact(
    "evidence-ledger",
    "/metagraph/evidence-ledger.json",
    "Public evidence ledger for subnet and surface claims.",
    "EvidenceLedgerArtifact",
  ),
  artifact(
    "evidence-subnet",
    "/metagraph/evidence/{netuid}.json",
    "Public evidence ledger claims for one subnet.",
    "SubnetEvidenceArtifact",
  ),
  artifact(
    "health-latest",
    "/metagraph/health/latest.json",
    "Latest surface health snapshot. Retired: read the live API health endpoints instead.",
    "HealthLatestArtifact",
    { ...RETIRED_CURRENT_HEALTH, ...COMPUTED_LIVE },
  ),
  artifact(
    "health-summary",
    "/metagraph/health/summary.json",
    "Global and per-subnet health rollup. Retired: read the live API health endpoints instead.",
    "HealthSummaryArtifact",
    { ...RETIRED_CURRENT_HEALTH, ...COMPUTED_LIVE },
  ),
  artifact(
    "health-history",
    "/metagraph/health/history/{date}.json",
    "Compact daily health-history snapshot.",
    "HealthHistoryArtifact",
  ),
  artifact(
    "health-subnet",
    "/metagraph/health/subnets/{netuid}.json",
    "Per-subnet health payload for metagraph.sh consumers. Retired: read the live API health endpoints instead.",
    "HealthSubnetArtifact",
    { ...RETIRED_CURRENT_HEALTH, ...COMPUTED_LIVE },
  ),
  artifact(
    "health-badge",
    "/metagraph/health/badges/{netuid}.json",
    "Badge data contract for status rendering.",
    "HealthBadgeArtifact",
  ),
  artifact(
    "health-trends",
    "/metagraph/health/trends/{netuid}.json",
    "Computed 7d/30d uptime + success-only latency trends (mean, p50/p95/p99 tail, and healthy-sample count) for one subnet's operational surfaces. Served live at /api/v1/subnets/{netuid}/health/trends (no static file).",
    "HealthTrendsArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "health-trends-bulk",
    "/metagraph/health/trends.json",
    "Compact all-subnet 7d/30d daily uptime + success-only latency trend matrix (mean + healthy-sample count). Served live at /api/v1/health/trends (no static file).",
    "BulkHealthTrendsArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "health-percentiles",
    "/metagraph/health/percentiles/{netuid}.json",
    "Latency percentiles (p50/p95/p99 + avg/min/max) per operational surface for one subnet, computed live from the store at /api/v1/subnets/{netuid}/health/percentiles (no static file).",
    "HealthPercentilesArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "health-incidents",
    "/metagraph/health/incidents/{netuid}.json",
    "SLA (uptime ratio) and reconstructed downtime incidents per operational surface for one subnet, computed live from the store at /api/v1/subnets/{netuid}/health/incidents (no static file).",
    "HealthIncidentsArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-trajectory",
    "/metagraph/subnets/{netuid}/trajectory.json",
    "Week-over-week structural trajectory (completeness + surface/endpoint counts) for one subnet from daily snapshots, served live at /api/v1/subnets/{netuid}/trajectory; pass ?format=csv to download the per-day series as CSV (no static file).",
    "SubnetTrajectoryArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-concentration",
    "/metagraph/subnets/{netuid}/concentration.json",
    SUBNET_CONCENTRATION_DESCRIPTION,
    "SubnetConcentrationArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-performance",
    "/metagraph/subnets/{netuid}/performance.json",
    "Reward-distribution & score-spread metrics for one subnet: concentration of the actual rewards (Gini, HHI, Nakamoto coefficient, top-percentile shares, entropy) for incentive across all neurons and dividends across validators, plus the p10–p90 spread of the 0–1 trust, consensus, and validator_trust scores — the reward-flow companion to concentration, served live from the neurons store at /api/v1/subnets/{netuid}/performance (no static file).",
    "SubnetPerformanceArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-idle-stake",
    "/metagraph/subnets/{netuid}/idle-stake.json",
    SUBNET_IDLE_STAKE_DESCRIPTION,
    "SubnetIdleStakeArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-performance-history",
    "/metagraph/subnets/{netuid}/performance/history.json",
    "Per-day reward-flow & trust trend (incentive/dividends Gini, Nakamoto coefficient, top-10% share, plus trust/consensus/validator_trust mean & median) over a 7d/30d/90d window for one subnet, served live from the neuron_daily rollup at /api/v1/subnets/{netuid}/performance/history; pass ?format=csv to download the per-day series as CSV (no static file). The reward-flow twin of /concentration/history.",
    "SubnetPerformanceHistoryArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-concentration-history",
    "/metagraph/subnets/{netuid}/concentration/history.json",
    SUBNET_CONCENTRATION_HISTORY_DESCRIPTION +
      " Pass ?format=csv to download the per-day series as CSV.",
    "SubnetConcentrationHistoryArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-turnover",
    "/metagraph/subnets/{netuid}/turnover.json",
    "Validator-set & registration turnover (churn) for one subnet between a window's start and end snapshots — validators entered/exited + Jaccard retention, UID deregistrations, and a 0-100 stability score — served live from the neuron_daily rollup at /api/v1/subnets/{netuid}/turnover (no static file).",
    "SubnetTurnoverArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-weights",
    "/metagraph/subnets/{netuid}/weights.json",
    "Validator weight-setting activity for one subnet over a 7d or 30d window — the distinct weight-setting validators, WeightsSet event count, and average updates per validator — served live from the account_events WeightsSet stream at /api/v1/subnets/{netuid}/weights (no static file). The per-subnet drill-in of /api/v1/chain/weights.",
    "SubnetWeightsArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-mechanisms",
    "/metagraph/subnets/{netuid}/mechanisms.json",
    "One subnet's mechanism (sub-subnet) registry (#13162) — each mechanism's mechid, emission split and consensus mode with its capture stamp — served live from the mechanisms store at /api/v1/subnets/{netuid}/mechanisms (no static file). Empty with a null mechanism_count until a mechanism capture is observed: every subnet has at least mechanism 0, so a zero count is never published.",
    "SubnetMechanismsArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-alpha-dividends",
    "/metagraph/subnets/{netuid}/alpha-dividends.json",
    "One subnet's pending alpha dividend accrual (#13163) — each hotkey's AlphaDividendsPerSubnet / RootAlphaDividendsPerSubnet amounts (u64 alpha atomic units as decimal strings) with their capture stamp — served live from the dividends store at /api/v1/subnets/{netuid}/alpha-dividends (no static file). Empty with a null hotkey_count until the engine's dividend capture lands: an empty registry is not a measured zero accrual, so a zero count is never published.",
    "SubnetAlphaDividendsArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-weight-similarity",
    "/metagraph/subnets/{netuid}/weights/similarity.json",
    "Validator weight-vector similarity for one subnet (#9391) — the cosine of every pair of validators' current mechanism-0 weight vectors (self-weight excluded), its mean, median and near-identical share, each validator's nearest neighbour and the 100 most similar pairs — computed live from state.weights at /api/v1/subnets/{netuid}/weights/similarity (no static file). validator_count is null until the producer has observed the weights family.",
    "SubnetWeightSimilarityArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-weight-matrix",
    "/metagraph/subnets/{netuid}/weight-matrix.json",
    "One subnet's weight matrix — every validator's current mechanism-0 weights as shares of what it assigns (self-share, largest share, normalized entropy and its 10 largest targets), and what each UID receives across them (setters weighting it, share sum, mean and largest share; self-weights excluded) — computed live from state.weights at /api/v1/subnets/{netuid}/weight-matrix (no static file). ?setter= adds that UID's whole vector. setter_count is null until the producer has observed the weights family.",
    "SubnetWeightMatrixArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-gamma",
    "/metagraph/subnets/{netuid}/gamma.json",
    "One subnet's current Gamma state (#13164) — the SubnetGammaEnabled / SubnetGammaEmissionWhitelisted flags, the raw SubnetGammaPrice as a canonical decimal string, and the emission counters (u64 atomic units as decimal strings) with their capture stamp — served live from the Gamma store at /api/v1/subnets/{netuid}/gamma (no static file). gamma: null until a Gamma capture is observed: an absent capture is not a measured Gamma-off subnet, so a zeroed state is never published.",
    "SubnetGammaArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-gamma-history",
    "/metagraph/subnets/{netuid}/gamma/history.json",
    "One subnet's Gamma capture series (#13164) — the per-capture states behind /subnets/{netuid}/gamma, newest first and store-capped — served live from the Gamma store at /api/v1/subnets/{netuid}/gamma/history (no static file). Empty with a null point_count until a Gamma capture is observed: an empty series is not a measured history, so a zero count is never published.",
    "SubnetGammaHistoryArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-services",
    "/metagraph/subnets/{netuid}/services.json",
    "One subnet's on-chain service-URL registry (#13164) — each hotkey's published service URL (SubtensorModule.Services) with the block it was set at and its capture stamp, ordered by hotkey — served live from the services store at /api/v1/subnets/{netuid}/services (no static file). A subnet the last whole read found no binding for publishes service_count 0 at that read's stamp; with no whole read observed, the card is empty with a null service_count, never 0 from absence.",
    "SubnetServicesArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-swap",
    "/metagraph/subnets/{netuid}/swap.json",
    "One subnet's current balancer-based Swap state (#13165, runtime v490) — the pool's TAO and alpha reservoirs (Swap.BalancerTaoReservoir / Swap.BalancerAlphaReservoir; u64 atomic units as decimal strings) and the raw u16 fee rate (Swap.FeeRate, served verbatim because the engine's decode owns the scaling) with their capture stamp — served live from the swap store at /api/v1/subnets/{netuid}/swap (no static file). swap: null until the engine's balancer capture lands: an absent capture is not a measured empty pool, so a zeroed state is never published.",
    "SubnetSwapArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-alpha-assets",
    "/metagraph/subnets/{netuid}/alpha-assets.json",
    "One subnet's current AlphaAssets accounting (#13165, runtime v490) — total alpha issuance and its burn/recycle sinks (AlphaAssets.TotalAlphaIssuance / AlphaAssets.AlphaBurned / AlphaAssets.AlphaRecycled; u64 alpha atomic units as decimal strings) with their capture stamp — served live from the alpha-assets store at /api/v1/subnets/{netuid}/alpha-assets (no static file). alpha_assets: null until the engine's alpha-assets capture lands: an absent capture is not a measured zero issuance, so a zeroed state is never published.",
    "SubnetAlphaAssetsArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-collateral",
    "/metagraph/subnets/{netuid}/collateral.json",
    "The registration collateral miners hold on one subnet: each lock's hotkey and coldkey, the alpha still locked, the miner's own floor, the emission earned while it has existed and the share of that emission it releases, largest lock first, with the count and total of all of them. Served live from stored chain state at /api/v1/subnets/{netuid}/collateral (no static file). A subnet with none is a measured zero; every measure is null when it was not read.",
    "SubnetCollateralArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-weight-commits",
    "/metagraph/subnets/{netuid}/weight-commits.json",
    "The weight commits the chain still holds for one subnet, on every mechanism: who committed, whether by hash or by timelock, the block and epoch of the commit and the drand round a timelocked one opens at, newest first, with the count of all of them. The weights themselves are hidden until they are revealed. Served live from stored chain state at /api/v1/subnets/{netuid}/weight-commits (no static file). A subnet with none is a measured zero; every measure is null when it was not read.",
    "SubnetWeightCommitsArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-limit-orders",
    "/metagraph/subnets/{netuid}/limit-orders.json",
    "One subnet's LimitOrders order book (#13165, runtime v490) — each captured order's H256 key, owner, OrderType variant, amount (u64 atomic units as a decimal string), raw price (canonical decimal text — the engine's decode owns the scaling) and state with its capture stamp, newest capture first and store-capped — served live from the limit-orders store at /api/v1/subnets/{netuid}/limit-orders (no static file). Empty with a null order_count until the engine's order-book capture lands: an empty book is not a measured order-less subnet, so a zero count is never published.",
    "SubnetLimitOrdersArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-weight-setters",
    "/metagraph/subnets/{netuid}/weights/setters.json",
    "Per-subnet weight-setter leaderboard over a 7d or 30d window — the individual validators behind /weights, each with its WeightsSet count, share of the subnet total, and first/last set time, ranked by activity — served live from the account_events WeightsSet stream at /api/v1/subnets/{netuid}/weights/setters (no static file). The setter-level drill-in of /api/v1/subnets/{netuid}/weights.",
    "SubnetWeightSettersArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-serving",
    "/metagraph/subnets/{netuid}/serving.json",
    "Axon-serving announcement activity for one subnet over a 7d or 30d window — the distinct servers (hotkeys), AxonServed event count, and average announcements per server — served live from the account_events AxonServed stream at /api/v1/subnets/{netuid}/serving (no static file). The per-subnet drill-in of /api/v1/chain/serving.",
    "SubnetServingArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-prometheus",
    "/metagraph/subnets/{netuid}/prometheus.json",
    "Prometheus-endpoint serving activity for one subnet over a 7d or 30d window — the distinct exporters (hotkeys), PrometheusServed event count, and average announcements per exporter — read from the account_events PrometheusServed stream at /api/v1/subnets/{netuid}/prometheus (no static file). A successfully read quiet window returns measured zeros; an unavailable source carries `degraded.reason=unavailable`. The per-subnet drill-in of /api/v1/chain/prometheus and the telemetry-endpoint sibling of /api/v1/subnets/{netuid}/serving.",
    "SubnetPrometheusArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-stake-transfers",
    "/metagraph/subnets/{netuid}/stake-transfers.json",
    "Stake-transfer activity for one subnet over a 7d or 30d window — the distinct senders (accounts), StakeTransferred event count, and average transfers per sender — served live from the account_events StakeTransferred stream at /api/v1/subnets/{netuid}/stake-transfers (no static file). The per-subnet drill-in of /api/v1/chain/stake-transfers and the between-coldkeys sibling of /api/v1/subnets/{netuid}/stake-moves (within-account re-delegation churn); transfer_stake relocates staked alpha from one account to another on the same hotkey (origin leg only), so it moves ownership, not net capital.",
    "SubnetStakeTransfersArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-stake-moves",
    "/metagraph/subnets/{netuid}/stake-moves.json",
    "Stake-movement (re-delegation) activity for one subnet over a 7d or 30d window — the distinct movers (accounts), StakeMoved event count, and average movements per mover — served live from the account_events StakeMoved stream at /api/v1/subnets/{netuid}/stake-moves (no static file). The per-subnet drill-in of /api/v1/chain/stake-moves and the re-delegation-churn sibling of /api/v1/subnets/{netuid}/stake-flow (net capital flow); move_stake relocates stake between hotkeys/subnets without unstaking, so it is churn, not flow.",
    "SubnetStakeMovesArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-registrations",
    "/metagraph/subnets/{netuid}/registrations.json",
    "Neuron-registration activity for one subnet over a 7d or 30d window — the distinct registrants (hotkeys), NeuronRegistered event count, and average registrations per registrant — served live from the account_events NeuronRegistered stream at /api/v1/subnets/{netuid}/registrations (no static file). Raw registration demand, the account_events companion to the neuron_daily validator-set churn in /api/v1/subnets/{netuid}/turnover.",
    "SubnetRegistrationsArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-axon-removals",
    "/metagraph/subnets/{netuid}/axon-removals.json",
    "Axon-removal activity for one subnet over a 7d or 30d window — the distinct removers (hotkeys), AxonInfoRemoved event count, and average removals per remover — read from the account_events AxonInfoRemoved stream at /api/v1/subnets/{netuid}/axon-removals (no static file) — AxonInfoRemoved has never been emitted by the runtime, so an empty card is marked `degraded` rather than published as a measured zero. Raw axon-teardown activity, the removal-side companion to the AxonServed announcements in /api/v1/subnets/{netuid}/serving.",
    "SubnetAxonRemovalsArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-deregistrations",
    "/metagraph/subnets/{netuid}/deregistrations.json",
    `${SUBNET_DEREGISTRATIONS_DESCRIPTION} Served live from GET /api/v1/subnets/{netuid}/deregistrations.`,
    "SubnetDeregistrationsArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-stake-flow",
    "/metagraph/subnets/{netuid}/stake-flow.json",
    "Net stake flow for one subnet over a recent window (7d/30d/90d): total TAO staked (StakeAdded) vs unstaked (StakeRemoved), the net flow, and event counts, with optional ?direction=all|in|out to filter inflow or outflow only, summed live from the account_events stream at /api/v1/subnets/{netuid}/stake-flow (no static file).",
    "SubnetStakeFlowArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-stake-quote",
    "/metagraph/subnets/{netuid}/stake-quote.json",
    "Read-only constant-product stake/unstake slippage quote for one subnet (#5235): the expected alpha/TAO out, spot vs effective price (TAO per alpha), and price-impact percent for a swap of ?amount= in ?direction=stake|unstake, computed live from the subnet's economics-tier AMM pool reserves (tao_in_pool_tao, alpha_in_pool) at /api/v1/subnets/{netuid}/stake-quote (no static file). Pure math — no chain write, no custody — mirroring the chain's own constant-product swap and its InsufficientLiquidity guard (an amount over 1000× the relevant reserve is rejected with 422). `amount` is REQUIRED — the only required query parameter on this API — and a missing, non-numeric or non-positive one is a 400 `invalid_query` naming the parameter, the same code every other query violation answers (#10401; it was `invalid_amount` for the missing case until the contract stopped declaring the parameter optional). The root subnet (netuid 0) has no AMM and returns a 1:1, zero-impact quote.",
    "SubnetStakeQuoteArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-validator-economics",
    "/metagraph/subnets/{netuid}/validator-economics.json",
    "What a validator permit costs on one subnet and whether holding one earns (#9323, #9327), computed live at /api/v1/subnets/{netuid}/validator-economics (no static file). Carries the permit floor (total_stake units needed to hold a validator permit, where total_stake is alpha + tao_weight * root — the quantity the chain threshold actually tests) and the earning floor (where the smallest permit-holder with dividends > 0 sits; median ~7x the permit floor, so a permit is not income), each priced in TAO against the subnet's live AMM pool reserves plus the registration burn. Also: validator set composition as three separate counts (permitted / active / earning — network-wide 1,523 / 1,137 / 1,117 on 2026-08-03), open slots, whether the cap actually binds (1 of 128 subnets), the take distribution across permit-holders including the full sorted vector, the emission-gate state and daily TAO inflow, and the live sudo-settable StakeThreshold/TaoWeight the floors were derived against. Root stake is not split, so root_tao_to_clear_threshold clears the threshold on every registered subnet at once. Every derived field is nullable and degrades with a stated degraded_reason rather than reporting a confident zero.",
    "SubnetValidatorEconomicsArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-validator-economics-history",
    "/metagraph/subnets/{netuid}/validator-economics-history.json",
    "The OBSERVED validator-economics series for one subnet (#9326), computed live at /api/v1/subnets/{netuid}/validator-economics/history (no static file). A daily point carries the permit floor and earning floor in ALPHA — the smallest stake that actually held a permit, and that actually earned dividends, on that day — plus the validator set composition as three separate counts and the emission-gate state with daily TAO inflow, over a 7d/30d/90d window (default 30d). The floors are read off each snapshot rather than re-derived: StakeThreshold is sudo-settable, so re-running today's threshold against a historical day would report what the floor WOULD have been under today's rules and show a flat line across a governance change that actually moved it. TAO cost is deliberately excluded from the series — a historical cost needs the pool reserves as they were, priced at the time, and reconstructing one from today's reserves would be wrong; alpha floors are unambiguous and cost is a present-tense question the per-subnet route answers. `cap_binding` is likewise absent: subnet_snapshots carries no historical max_validators, and applying today's cap to an old snapshot would manufacture a transition that never happened.",
    "SubnetValidatorEconomicsHistoryArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "validator-economics-ranking",
    "/metagraph/validators/economics.json",
    "Every subnet ranked by what it costs to become an EARNING validator there (#9324), computed live at /api/v1/validators/economics (no static file). One row per subnet carrying the same fields as /api/v1/subnets/{netuid}/validator-economics, sortable by earning_floor_cost_tao (default, cheapest first), permit_floor_cost_tao, permit_to_earning_multiple, tao_inflow_per_day or validator_headroom, and filterable on emission_gate_open / cap_binding — omitting a filter means BOTH, which is not the same as false. Every subnet the ranking drops appears in `excluded` with a reason, so an omitted subnet is distinguishable from an absent one. Derived from ONE cross-subnet neuron scan plus one economics-artifact read plus two bulk store reads (latest registration burn per subnet, and min_childkey_take_ratio) rather than 128 per-subnet round trips. The registration burn was formerly omitted here because it existed only as a live per-subnet chain read with no cached tier; subnet_burn_history is that tier, so registration_cost_tao and the permit_entry_cost_tao / earning_entry_cost_tao it feeds now carry their real values in the ranking too, matching the per-subnet route. The burn still does not affect the ORDER — every sort key is a floor-cost or headroom measure — it is reported because the true entry cost is worth having, not because it ranks.",
    "ValidatorEconomicsRankingArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-alpha-volume",
    "/metagraph/subnets/{netuid}/volume.json",
    "Rolling 24h buy/sell alpha volume for one subnet (#4339/8.1): unsigned totals (never netted) in both alpha and TAO for StakeAdded (buy) vs StakeRemoved (sell), plus event counts, summed live from the same account_events stream as /api/v1/subnets/{netuid}/stake-flow (no static file). Also carries a buy/sell sentiment indicator (#4339/8.2) purely derived from the alpha totals: net_volume_alpha, a bounded sentiment_ratio, and a bullish/bearish/neutral label. Fixed 24h window, not OHLC/price data (#2589's trader-feature fence).",
    "SubnetAlphaVolumeArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-ohlc",
    "/metagraph/subnets/{netuid}/ohlc.json",
    "OHLC price/volume candlesticks for one subnet (#5655, Phase 1 of the OHLC epic #5304): open/high/low/close/volume candles bucketed by ?interval=5m|15m|1h|4h|1d|1w (default 1h; a week starts Monday 00:00 UTC), shaped from the raw StakeAdded/StakeRemoved account_events stream the same /volume and /stake-flow read (per-trade price = amount_tao / alpha_amount), no static file. ?days= bounds one window (default 90, max 365). Pass next_before as ?before= with the same interval and days to page backward across older windows and gaps. Empty buckets are gaps, never synthesized flat candles. Root (netuid 0) has no AMM pool (1:1 TAO, no price impact) and returns an empty, root_excluded series rather than a meaningless flat line. Extends metagraphed's original developer-explorer scope fence (#2589's OHLC exclusion) per #4302's maintainer decision.",
    "SubnetOhlcArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-movers",
    "/metagraph/subnets/movers.json",
    "Cross-subnet momentum leaderboard: every subnet ranked by its change in stake, emission, validator, and neuron count between a window's start and end snapshots, with each subnet's share of network stake/emission and a network aggregate summary, computed live from the neuron_daily rollup at /api/v1/subnets/movers (no static file).",
    "SubnetMoversArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "global-validators",
    "/metagraph/validators.json",
    "Network-wide validator/operator leaderboard: validator-permit identities grouped across current subnet memberships, with footprint, trust and emission observations. Each validator's capital comes from its own pools in the stake state (TotalHotkeyAlpha per subnet at the newest daily pool price, root in TAO, stamped by stake_priced_at), with stake dominance and an APY from its pools' 7-day value-per-share growth; capital_source is null and they are null when that state is unavailable. Realized returns remain unavailable. Computed at /api/v1/validators (no static file).",
    "GlobalValidatorsArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "validator-operator-directory",
    "/metagraph/validators/operators.json",
    "Website-sized validator operator directory: current validator hotkeys grouped only by a shared unambiguous observed owner account, with stable network-scoped IDs and explicit ownership evidence. Declared names do not establish ownership; unknown or conflicting owners remain hotkey-scoped. Capital, APY and dominance come from the members' own pools in the stake state; multi-key unique nominator counts are unavailable. Operators and their primary hotkeys use neutral address ordering. Computed at /api/v1/validators/operators from the same neurons snapshot as /api/v1/validators.",
    "ValidatorOperatorDirectoryArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "accounts-list",
    "/metagraph/accounts.json",
    "Currently registered hotkeys with membership counts and emission observations. Capital is each address's own stake as a staking account from the stake state's pools (capital_source stake_pools, root included, TAO at each subnet's newest pool price), with its dominance and each membership's own stake_alpha; null when that read is unavailable. Capital sorts rank a null last; compact membership slices use netuid/uid order. Computed at /api/v1/accounts (no static file).",
    "AccountsListArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "account-holder-directory",
    "/metagraph/accounts/directory.json",
    "Website account directory with bounded stake, emission and subnet-reach rankings from one complete neuron snapshot. Stake is each address's own stake as a staking account from the stake state's pools (capital_source stake_pools); without that read the stake ranking is empty and capital is null. Computed at /api/v1/accounts/directory (no static file).",
    "AccountHolderDirectoryArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "top-holders",
    "/metagraph/top-holders.json",
    "Balance-based top-holder leaderboard: every account (coldkey) with a nonzero free balance and/or delegated stake position, ranked by total TAO (free + delegated) or by cross-subnet stake flow (StakeAdded - StakeRemoved over a 7d/30d/90d window, #6886/#6887), served at /api/v1/accounts/top-holders (no static file). The coldkey/balance-centric counterpart to /api/v1/accounts, which is hotkey/neuron-centric. TWO TIERS (#9469/#9502): the net_flow_7d/30d/90d ranking is LIVE, recomputed daily from chain.account_events by the top-holders-flow projection lane, so captured_at advances on those sorts. The same lane also composes free_tao/delegated_tao/total_tao from the chain-derived state tables -- free_tao from state.balances, delegated_tao by pricing each account's state.stake_shares against its pool's newest state.hotkey_alpha_epochs row and its subnet's newest daily price, total_tao as their sum ranked across every account. Each holdings sort is served live ONLY once the producer has observed every state family it rests on, because ranking over a partially-loaded ledger returns the largest values PRESENT rather than the largest that EXIST -- a well-formed leaderboard quietly missing real top holders. While an input is unproven that sort DECLINES and answers instead from a FIXED materialization taken 2026-08-02 whose captured_at/last_updated do not advance. Which sorts are live is therefore a property of the current artifact, reported per response, not a fixed list. The holdings columns are null on a flow-ranked page, never zero.",
    "TopHoldersArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "validator-detail",
    "/metagraph/validators/{hotkey}.json",
    "Cross-subnet detail for one validator identity: membership, trust, take and emission observations from its validator_permit=1 rows. Capital comes from the validator's own pools in the stake state (TotalHotkeyAlpha per subnet at the newest daily pool price, root in TAO, stamped by stake_priced_at), with an APY from its pools' 7-day value-per-share growth; capital_source is null and they are null when that state is unavailable. Realized returns remain unavailable. Computed at /api/v1/validators/{hotkey} (no static file). The single-entity drill-in of /api/v1/validators.",
    "ValidatorDetailArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "validator-nominators",
    "/metagraph/validators/{hotkey}/nominators.json",
    "Nominator list for one validator: who has staked to it (across every subnet it operates in) over a 7d/30d/90d window, ranked by net/gross stake flow or recency, computed live from the account_events StakeAdded/StakeRemoved stream at /api/v1/validators/{hotkey}/nominators (no static file).",
    "ValidatorNominatorsArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "validator-history",
    "/metagraph/validators/{hotkey}/history.json",
    `Daily validator membership and emission observations, rolled up from neuron_daily at /api/v1/validators/{hotkey}/history (no static file). Capital history and principal-derived reward ratios are unavailable because historical voting weight does not establish investment principal. Per-subnet operational observations remain scoped to one netuid. ${MECHANISM_EMISSION_STEP}`,
    "ValidatorHistoryArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-baskets",
    "/metagraph/subnets/{netuid}/baskets.json",
    "The Root basket funds holding one subnet and the funds targeting it, as two distinct lists (#12021): each holding fund's quantity, spot and realizable value in rao and whole-fund spot NAV, largest spot value first then by account id, from the newest holdings capture whose block is named beside the basket capture's; and each targeting fund's weight. v497's funds hold no target weights, so targeted is a measured empty list. Served live from the market store at /api/v1/subnets/{netuid}/baskets (no static file). A null capture with null counts is the decline; held_count null with a capture means no holdings capture is held yet.",
    "SubnetBasketsArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "chain-basket-returns",
    "/metagraph/chain/baskets/returns.json",
    "Every Root basket fund's root-staker, TWR and display-price return over one shared period (#12020), the root-staker return being the basket shares one staked TAO earned (BasketRate's growth) valued at the end's realizable NAV per share, with its 365-day annualization: the same start and end sample blocks for all, a fixed 1d/7d/30d window before the newest capture or a custom block_start/block_end, judged by the history route's methodology. Funds not sampled at both blocks, or whose ends are different or unstamped lives, are named and never ranked; served returns on non-provisional ends rank first on rank_by, provisional ones after them. Served live from the market store at /api/v1/chain/baskets/returns (no static file). A null capture with a null benchmark is the decline.",
    "BasketReturnsArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "chain-basket-coverage",
    "/metagraph/chain/baskets/coverage.json",
    "The Root basket history's backfill report (#12020): the store's oldest and newest sampled blocks, how many blocks it sampled, the holes between consecutive sampled blocks wider than the return baseline tolerance (newest first, at most 64, with the whole count and the widest), and each fund at the newest capture with its oldest sample. One fund's own lives and holes are on /api/v1/validators/{hotkey}/basket/history. Served live from the market store at /api/v1/chain/baskets/coverage (no static file). A null capture with a null store is the decline.",
    "BasketCoverageArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "chain-baskets",
    "/metagraph/chain/baskets.json",
    "Every validator's Root basket fund at the newest completed capture (#13163) — shares, spot/realizable NAV in rao, deposit/redemption watermarks and Q64.64 pricing marks as canonical decimal strings, largest spot NAV first, with the capture's finalized block, runtime era and acceptance stamp — served live from the Root basket capture store at /api/v1/chain/baskets (no static file). capture: null with fund_count: null is the decline (no store, or no completed capture); fund_count: 0 appears only as a real measurement from a completed capture.",
    "ValidatorBasketsArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-emission-split",
    "/metagraph/subnets/{netuid}/emission-split.json",
    "One subnet's emission split from chain storage (MET-7365, runtime spec 497) — the five fixed slots SubtensorModule.SubnetEmissionWeights holds (burn, recycle, owner, validator, miner) and the gamma shares SubnetGammaEmission holds, as fractions and as the runtime's exact u64 parts — with its lifecycle state (SubnetState, SubnetEpochConsensus, SubnetCreatedViaLease) and the validity-range history of both, newest first. Served live from the state store at /api/v1/subnets/{netuid}/emission-split (no static file). With no capture observed, observed_block is null and there is no split: the runtime's default is never served in its place.",
    "SubnetEmissionSplitArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-emission-recipients",
    "/metagraph/subnets/{netuid}/emission-recipients.json",
    "Where one subnet's emission goes over 1, 7 or 30 days, from its split down to the accounts paid. The slots are the owner's cut, validators, miners, burned, recycled and gamma. Miner pay divides into the treasury a reviewed record of the subnet's published policy names, accounts linked to the owner's by a coldkey swap, accounts the owner's account paid directly, the largest other miners, all other miners, and incentive the runtime withholds from the owner's UIDs. Validator pay divides into the owner's validators with their stakers, and the others. Every UID's pay is counted once over every epoch read and every mechanism, and a part no registered account was paid is not attributed. A direct transfer proves only itself and can be an ordinary payment: never report it as common ownership. Shares are fractions of the whole emission, with alpha a day and the newest prices. Computed live at /api/v1/subnets/{netuid}/emission-recipients (no static file). Before any epoch is observed the parts are empty and observed_block is null.",
    "SubnetEmissionRecipientsArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "chain-emission-splits",
    "/metagraph/chain/emission-splits.json",
    "Every subnet's current emission split and lifecycle state from chain storage (MET-7365, runtime spec 497), with how many carry a split other than the runtime's default and how many route emission to gamma. Served live from the state store at /api/v1/chain/emission-splits (no static file). With no capture observed, the list is empty and every count null.",
    "ChainEmissionSplitsArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-commitments",
    "/metagraph/subnets/{netuid}/commitments.json",
    "A subnet's current on-chain commitments from chain storage (MET-7365, runtime spec 497): what each hotkey published with Commitments.set_commitment — its deposit and Data fields (raw and big-raw bytes with their printable text, content hashes, timelock ciphertexts with their drand round, the bonds-reset flag) — and the timelocked payloads Commitments.RevealedCommitments holds as revealed, paged most recently committed first. Served live from the state store at /api/v1/subnets/{netuid}/commitments (no static file). With no capture observed, observed_block and total are null and there are no rows.",
    "SubnetCommitmentsArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-hotkey-commitment",
    "/metagraph/subnets/{netuid}/commitments/{hotkey}.json",
    "One hotkey's on-chain commitment and reveals on one subnet (MET-7365, runtime spec 497), current and as validity ranges since the capture began, newest first. Served live from the state store at /api/v1/subnets/{netuid}/commitments/{hotkey} (no static file). With no capture observed, observed_block and exists are null and there is no state.",
    "HotkeyCommitmentArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-alpha-pools",
    "/metagraph/subnets/{netuid}/alpha-pools.json",
    "A subnet's hotkey alpha pools at its newest epoch: each hotkey's pool alpha (SubtensorModule.TotalHotkeyAlpha, u64 atomic units as decimal text), its shares (TotalHotkeySharesV2, an exact decimal), alpha per share, its share of the subnet's alpha and how many accounts hold it (current AlphaV2 rows), the most alpha first (at most 1,024, with pool_count counting every pool). Served live from the state schema's stake families (no static file); a share row the chain reads as absent (one stamped with an older AlphaShareEpoch than its pool's AlphaSharePoolEpoch) is not a holder. Until the producer has observed the stake families pool_count is null, never 0.",
    "SubnetAlphaPoolsArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "alpha-pool-holders",
    "/metagraph/subnets/{netuid}/alpha-pools/{hotkey}.json",
    "Each account's share of one hotkey's alpha pool on a subnet: its AlphaV2 shares (an exact decimal), the alpha they are worth at the newest epoch (shares x pool alpha / pool shares, floored to u64 atomic units) and their fraction of the pool, the most shares first (at most 1,000, with holder_count counting every holder), beside the pool's own alpha, shares and alpha per share. Served live from the state schema's stake families (no static file); a share row the chain reads as absent (one stamped with an older AlphaShareEpoch than its pool's AlphaSharePoolEpoch) is not a holder. Until the producer has observed the stake families holder_count is null, never 0.",
    "AlphaPoolHoldersArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "alpha-pool-history",
    "/metagraph/subnets/{netuid}/alpha-pools/{hotkey}/history.json",
    "One hotkey's alpha, shares and alpha per share at every recorded subnet epoch, newest first. Pass next_before as before to continue. Amounts are null at epochs without this pool. An unavailable read has null epoch_count.",
    "AlphaPoolHistoryArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-owner-links",
    "/metagraph/subnets/{netuid}/owner-links.json",
    "A subnet owner's keys and the accounts one on-chain step from the owner account: SubtensorModule.SubnetOwner and SubnetOwnerHotkey, every hotkey registered on the subnet under the owner account, the owner hotkeys' current child keys, and each account that swapped from or to the owner account (ColdkeySwapped, AllBalanceUnstakedAndTransferredToNewColdkey) or received TAO or stake (StakeTransferred) from it and holds a UID or stake on the subnet. Each such account is `affiliated` with one evidence entry per link (`key-rotation` or `funding-path`), cited to the event's explorer page; links never chain, so nothing two steps away is listed. At most 500 accounts, the newest link first, with account_count counting every one. `coverage` states the block ranges the relation and transfer reads are complete over, `transfers_capped` whether the owner account's newest 5,000 transfer spans bounded the read, `stake_transfers_capped` whether its newest 5,000 stake transfers did, and `cannot_see` what the reads do not reach; an account not listed is unresolved, which is not a finding. Served live from the state schema and the chain core (no static file). Until the producer has observed the subnets, metagraph and stake families account_count is null, never 0.",
    "SubnetOwnerLinksArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-timeline",
    "/metagraph/subnets/{netuid}/timeline.json",
    "One netuid's whole record since genesis, oldest first: each registration (NetworkRegisteredAt, with its owner keys and token symbol) and its end, each owner change (`cause` `transfer` within a registration, `registration` for the owner a re-registration installed, which no SubnetOwnerChanged event describes), each token symbol change, and each identity change as a diff of its fields, every entry with its block and time. `block_exact` says whether an entry's block is the change's own (a registration, a change resolved by the history walk, or a unique finalized event match carrying event_method, event_index and first_observed_block) or the state lane pass that first saw it. `complete_from` is the first block the record is whole from: the walk's first block once a walk has landed, else the first block the state lanes hold for the netuid, and an entry before it is `predates_capture`. At most 2,000 entries, with entry_count counting every one. Served live from the state schema (no static file). Until the producer has observed the subnets family entry_count is null, never 0.",
    "SubnetTimelineArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-insider-score",
    "/metagraph/subnets/{netuid}/insider-score.json",
    "A subnet's insider score: the measured insider signals weighted into one number from 0 to 100, with a band: low under 25, moderate to 50, elevated to 75, high from 75. `method` names the weighting, which is a judgement and is not published; every factor's measured value is listed. A signal that is unmeasured is left out, and when too few are measured the score is withheld with its reason. `young` marks a subnet under 60 days old, whose control signals count for less. The score measures what the owner-linked set or one group of accounts holds, not intent. `notices` states, whatever the band, when one miner account or one group sharing a first funder holds 90% or more of the miner incentive. Served live from the insider-signals reads (no static file). Until the signals are observed the score is null with an empty factor list.",
    "SubnetInsiderScoreArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-insider-score-history",
    "/metagraph/subnets/{netuid}/insider-score/history.json",
    "A subnet's insider score by UTC day. A daily lane stores each subnet's measured insider signal values -- the same reads /subnets/{netuid}/insider-signals serves -- never a score; each day is scored on read under the current method, so a revised method reaches the whole series. Each point carries the day's score, its band, its notices and whether the subnet was under 60 days old. observed_block is the newest epoch the day's signals were read at; repeats_previous_observation marks a day carrying the previous day's block, and distinct_observations counts the distinct blocks, the denominator for any claim that the score moved. ?window= is 30d, 90d (default), 180d or 365d; oldest_day and newest_day are the depth found, not the window asked for. An empty series is a measurement, not an error; a read that cannot be made returns degraded. Mainnet only: the daily table carries no network dimension.",
    "SubnetInsiderScoreHistoryArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "chain-insider-scores",
    "/metagraph/chain/insider-scores.json",
    "Every subnet's insider score on the newest UTC day the insider daily lane wrote, the highest score first. Each day's stored signal values are scored on read under the current method. rank counts the scored subnets only: a subnet whose score is withheld (too few signals measured) has rank null and sorts last. subnet_count is how many subnets the day holds and scored_count how many have a score; the lane writes a day only when it read at least 100 subnets. The score measures how much of a subnet's control, pay and exits its owner-linked set holds, never intent. Mainnet only.",
    "ChainInsiderScoresArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-insider-signals",
    "/metagraph/subnets/{netuid}/insider-signals.json",
    "A subnet's insider signals: measured shares of its validation, pay and registrations held by its owner-linked set -- the owner account, the owner hotkeys, and every account the owner-links route lists one on-chain step from the owner account, with their hotkeys. C1 permitted validator stake (each day's last epoch over 30 days, averaged), C2 stake behind the current weights, C3 dividends (30 days), D1 miner incentive with burn UIDs excluded (30 days), D2 coldkeys registering in 90 days that are owner-linked or first funded by an owner-linked coldkey, D3 the self-weighting lift of owner-linked validators toward owner-linked UIDs (capped at 10), D4 the largest group of miners sharing a first funder, by incentive, D5 the miner incentive of UIDs first paid within two epochs of registering (30 days, shown only: normal where a subnet pays for service, and the chain does not say which a subnet is), and D6 the share of miner incentive held by one group of accounts sharing a first funder that registered within a day after the owner made entry cheaper or easier (90 days). E1 the owner-linked net alpha unstaked over 7 days beyond what its UIDs earned, as a share of its holdings, E2 lock events over 30 days (a lock starting to decay, locked alpha shrinking by a tenth), E3 TAO sent outside the set over 30 days (shown only), E5 the owner's admin calls, direct or through its proxy or multisig, within a day of an owner-linked unstake (shown only), G2 the owner's cut plus the set's take of the validator and miner parts, G3 dividends kept by burn UIDs, G4 the owner's registration, burn, immunity, UID-limit or commit-reveal calls within 7 days after an owner-linked registration, and O1 owner-key changes and coldkey-swap events naming the owner account in 90 days. Each signal states its basis, its window, the owner-linked accounts behind it, and, when null, why; an account outside the set is unresolved, so every share is a floor. Served live from the state schema and the chain core (no static file). Until the producer has observed the subnets and metagraph families signal_count is null, never 0.",
    "SubnetInsiderSignalsArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-pool",
    "/metagraph/subnets/{netuid}/pool.json",
    "One subnet's pool, emission, flow and gamma storage as the gamma capture and the producer's archive walk sample it (market.pool_samples): SubnetTAO, SubnetAlphaIn/Out, the spot and moving prices, SubnetVolume, the per-block emissions, flows and their EMAs, the pending epoch emissions and owner cut, MinerBurned, RootProp, SubnetLocked, Swap's fee rate, balancer reservoirs, quote weight and scrap, AlphaAssets' issuance, burn and recycle, and gamma's price, pending and unconverted emission. Every amount is the runtime's integer as a decimal string and every fixed-point value its exact decimal; a value the block did not hold is null. The 7d default returns up to 168 samples, one per 300 blocks. Use window=30d or 90d for the last sample of each observed UTC day, including the latest partial day. Missing intervals are omitted. Served live from the market store at /api/v1/subnets/{netuid}/pool (no static file).",
    "SubnetPoolArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "chain-economics",
    "/metagraph/chain/economics.json",
    "The chain's economics as the gamma capture and the producer's archive walk sample them (market.chain_samples): TotalIssuance, TotalStake, BlockEmission, TaoWeight, SubnetMovingAlpha, BasketTradingEnabled, and the beta baskets' root NAV and index levels from BetaBasketRuntimeApi, each the runtime's integer or exact decimal as a string. The 7d default returns up to 168 samples, one per 300 blocks. Use window=30d or 90d for the last sample of each observed UTC day, including the latest partial day. Missing intervals are omitted. The runtime version describes the post-state. EmissionBarRank selects the price gate bar. A null reading is unavailable. Served live from the market store at /api/v1/chain/economics (no static file).",
    "ChainEconomicsArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-swap-quote",
    "/metagraph/subnets/{netuid}/swap-quote.json",
    "One subnet's simulated swap at the finalized head, from the runtime itself (SwapRuntimeApi.sim_swap_tao_for_alpha or sim_swap_alpha_for_tao, with current_alpha_price): for `amount` rao of TAO staked in, or raw alpha unstaked, the TAO and alpha amounts, the fee on each side and the slippage against spot, each the runtime's u64 as a decimal string. Simulated, never submitted. A failed read is the decline: block_number null and every value null. Served live from the chain at /api/v1/subnets/{netuid}/swap-quote (no static file).",
    "SwapQuoteArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "chain-stake-fee",
    "/metagraph/chain/stake-fee.json",
    "The fee the runtime would charge one stake move at the finalized head, from StakeInfoRuntimeApi.get_stake_fee: an add (no origin position), a remove (no destination position), or a move or transfer between positions and coldkeys, in rao as a decimal string. A failed read is the decline: block_number null and fee null. Served live from the chain at /api/v1/chain/stake-fee (no static file).",
    "StakeFeeArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "account-baskets",
    "/metagraph/accounts/{ss58}/baskets.json",
    "One account's Root basket and beta positions at the finalized head, live from BetaBasketRuntimeApi: get_root_basket_portfolio, get_beta_portfolio, get_root_basket_claim_previews (what claiming each basket would do now) and get_root_basket_owed, each amount the runtime's u64 as a decimal string and each U64F64 its exact decimal. All four calls answer at one block or none is served: a failed read is the decline, block_number null and every value null. Served live from the chain at /api/v1/accounts/{ss58}/baskets (no static file).",
    "AccountBasketsArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "validator-basket-live",
    "/metagraph/validators/{hotkey}/basket-live.json",
    "One validator's Root basket at the finalized head, live from BetaBasketRuntimeApi: get_validator_basket_summary (NAV, shares, deposits, redemptions and every holding), get_basket_trading_status and get_beta_pricing, each amount the runtime's u64 as a decimal string and each U64F64 its exact decimal; pricing null with the block set is the runtime's None. /api/v1/validators/{hotkey}/basket serves the hourly capture instead. A failed read is the decline: block_number null and every value null. Served live from the chain at /api/v1/validators/{hotkey}/basket/live (no static file).",
    "ValidatorBasketLiveArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-lending",
    "/metagraph/subnets/{netuid}/lending.json",
    "One subnet's borrowing rates at the finalized head, live from LendingRuntimeApi (runtime 508+). Shorts: the measured staker yield, the base rate it gives, the open interest against its limit, and the subnet rate utilization raises toward the cap. Longs and buy longs: the configured APR floor, the staker yield and the subnet rate, with the TAO already lifted. Rates are yearly, in basis points, and are the runtime's own integers. A single position can pay more than the subnet rate: /api/v1/accounts/{ss58}/lending gives each position's own rate. market is null when the subnet does not exist. A failed read is the decline: block_number null and every value null.",
    "SubnetLendingArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "account-lending",
    "/metagraph/accounts/{ss58}/lending.json",
    "One account's open shorts, longs and buy longs at the finalized head, live from LendingRuntimeApi (runtime 508+). Each position carries the yearly rate it accrues at now, in basis points, beside the subnet rate it starts from. A position pays more than the subnet rate when its debt is worth more than what backs it, up to the cap. Each also carries its debt or sale value and the window in which the chain ends it. Empty lists with the block set mean no open position. A failed read is the decline: block_number null and every list null.",
    "AccountLendingRatesArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-weight-delegates",
    "/metagraph/subnets/{netuid}/weight-delegates.json",
    "Every validator on one subnet that has delegated its weights, per mechanism (SubtensorModule.MechWeightDelegate, runtime spec 497): the validator, the hotkey that sets its weights on that mechanism, and the capture block the delegation was first observed at, at the block the gamma capture last read the map whole. Until that capture has run, observed_block and delegate_count are null over an empty list; after it, an empty list is a measurement. Served live from the state store at /api/v1/subnets/{netuid}/weight-delegates (no static file).",
    "SubnetWeightDelegatesArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "chain-gamma",
    "/metagraph/chain/gamma.json",
    "The chain-wide Gamma state (#13164) — the global GammaEnabled switch beside every subnet's newest captured Gamma state, ordered by netuid and store-capped — served live from the Gamma store at /api/v1/chain/gamma (no static file). enabled: null with an empty subnet list and a null subnet_count until a Gamma capture is observed: an unfilled store is never served as a measured Gamma-less chain.",
    "ChainGammaArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "gamma-deposits",
    "/metagraph/gamma/deposits.json",
    "The chain's Gamma deposit state (#13164) — each deposit's owning account and hotkey, subnet, balance (u64 atomic units as a decimal string), authorized spender, daily spend cap and closed-at block with its capture stamp, largest balance first and store-capped — served live from the deposits store at /api/v1/gamma/deposits (no static file). Empty with a null deposit_count until a GammaDeposits capture is observed: an empty list is not a measured deposit-free chain, so a zero count is never published.",
    "GammaDepositsArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "admin-actions",
    "/metagraph/admin-actions.json",
    "The chain's admin actions — every AdminUtils call and every Sudo call, the call a Sudo call dispatched unwrapped, each with its signer, the Sudo call it came through, its subnet, whether it took effect and its decoded arguments — newest first and keyset-paged, optionally for one subnet, served live from the state store at /api/v1/admin-actions (no static file). With no store bound, coverage and action_count are null and there are no rows: an empty list is never served as a chain with no admin actions.",
    "AdminActionsArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "gamma-spends",
    "/metagraph/gamma/spends.json",
    "The chain's gamma spend totals (SubtensorModule.GammaSpent): what each hotkey has spent at each service on each subnet, in u64 atomic units (10^9 gamma to the US dollar) as decimal strings, largest first and capped at 1,024 rows, with how many totals the chain holds and their exact sum, at the block the gamma capture last read the map whole. Each spend itself is a GammaSpent event, served by an account's events route. Until the capture has observed the map, the response is the schema-stable decline: observed_block, spend_count and total_amount null over an empty list. After it, an empty list and a 0 count are measurements. Served live from the state store at /api/v1/gamma/spends (no static file).",
    "GammaSpendsArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "validator-basket",
    "/metagraph/validators/{hotkey}/basket.json",
    "One validator's Root basket fund with its holdings and target allocations at the newest completed capture (#13163), served live from the Root basket capture store at /api/v1/validators/{hotkey}/basket (no static file). basket: null with a present capture is a measurement (the completed capture enumerates every fund and this hotkey holds none); a null capture is the decline.",
    "ValidatorBasketArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "validator-basket-history",
    "/metagraph/validators/{hotkey}/basket/history.json",
    "One validator's Root basket history and comparable returns (#12020): its hourly samples (NAV, shares, deposit/redemption watermarks, the display, stake, staker-TWR, raw spot price and pending-entitlement marks as Q64.64 bits, fund life and provisional flags) over thirty days and a tolerance, oldest first, and the 1d/7d/30d windows ending at its newest sample, each with its start and end blocks, both TWR and entitlement marks, the root-staker return (the basket shares one staked TAO earned, valued at the end's realizable NAV per share) with its annualized APY, the TWR ratio and the display-price return, served only where two samples of one fund life bracket the window and otherwise null with the status saying why. Served live from the market store at /api/v1/validators/{hotkey}/basket/history (no static file). A null capture with a null point_count is the decline.",
    "ValidatorBasketHistoryArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-metagraph",
    "/metagraph/subnets/{netuid}/metagraph.json",
    "Per-UID metagraph (stake, trust, consensus, incentive, dividends, emission, validator_permit, rank, axon) for one subnet, served live from the neurons store at /api/v1/subnets/{netuid}/metagraph (no static file).",
    "SubnetMetagraphArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-neuron",
    "/metagraph/subnets/{netuid}/neurons/{uid}.json",
    "A single neuron's metagraph state by UID, served live from the neurons store at /api/v1/subnets/{netuid}/neurons/{uid} (no static file).",
    "NeuronDetailArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-hyperparameters",
    "/metagraph/subnets/{netuid}/hyperparameters.json",
    "One subnet's consensus, economic, and governance hyperparameters (kappa, weight/activity settings, burn cost, liquid alpha, commit-reveal, yuma version, and more) and, in `settings`, what that block leaves out: burn or recycle, the owner's protected UIDs, UID floors, proof-of-work registration, commit limits and miner collateral terms, with the block they were read at and which of them show a runtime default because the chain holds no value. Refreshed daily and served live from the subnet_hyperparams store tier at /api/v1/subnets/{netuid}/hyperparameters (no static file).",
    "SubnetHyperparametersArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-hyperparameters-history",
    "/metagraph/subnets/{netuid}/hyperparameters/history.json",
    "Append-only hyperparameter-change timeline for one subnet (subnet_hyperparams field snapshots on change), served live from the subnet_hyperparams_history store tier at /api/v1/subnets/{netuid}/hyperparameters/history; pass ?format=csv to download the page as CSV (no static file). Forward-only.",
    "SubnetHyperparamsHistoryArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-lifecycle",
    "/metagraph/subnets/{netuid}/lifecycle.json",
    "Append-only registration/deregistration timeline for one subnet (#10263), served live from the subnet_lifecycle Neon table at /api/v1/subnets/{netuid}/lifecycle; pass ?format=csv to download the page as CSV (no static file). Entries carry predates_capture=true where the transition is older than detection, in which case block_number is null rather than 0.",
    "SubnetLifecycleArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "chain-subnet-changes",
    "/metagraph/chain/subnet-changes.json",
    "Finney registrations, removals, transfers, token symbols and identity edits, newest first. Filter by netuid, kind, inclusive blocks or ISO timestamps. Pass next_cursor to continue. Changes without exact evidence use the first observed block. A null count means unavailable.",
    "ChainSubnetChangesArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "chain-subnet-screener",
    "/metagraph/chain/subnet-screener.json",
    "Screen and compare every active non-root Finney subnet over 1, 7, 30 or 90 days in one request. Filter and sort by price and delegation returns, net flows and their acceleration, volume, pool depth, the price impact of an exit of a chosen size, emissions, dilution, burns, owner capture, validator concentration, drawdown, volatility, deregistration exposure, registration age, ownership changes, repository activity and probed endpoint health. Each row states its registration, its sample blocks and the reason for every null. A null matches no filter and sorts last. There is no score.",
    "SubnetScreenerArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "chain-delegation-returns",
    "/metagraph/chain/delegation-returns.json",
    "Constant-share delegation returns over 1, 7, 30 or 90 days, best TAO return first. Pass netuid for every permitted validator of a subnet, hotkey for every subnet where it holds a pool, or both. With neither, subnets alone compares every subnet's aggregate. Each row separates alpha growth per share, after validator take, from the alpha price in TAO and TAO in USD. subnets carries the exact start and end blocks, UTC times and prices, and how the validators aggregate to the subnet. Stake flows are not returns. A figure the observations cannot support is null with its reasons. Realized wallet gains are not measured.",
    "DelegationReturnsArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "watchlist-changes",
    "/metagraph/chain/watchlist-changes.json",
    "What changed on up to 64 subnets over a range of up to 7 days, newest first: registrations, removals, owners, names, repositories, validator take, large stake movements, net stake flow, liquidity and emission. Set the thresholds that make a change worth listing. Each entry gives its block, time, before and after values, subnet registration and whether the block is exact, first observed or measured between two readings. sources says how far each source was read, so an empty list is only no change where every source is measured. Stake moved between keys inside one subnet is not a flow.",
    "WatchlistChangesArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "chain-subnet-lifecycle",
    "/metagraph/chain/subnet-lifecycle.json",
    "Network-wide registration/deregistration feed across every subnet (#10263), newest first, served live from the subnet_lifecycle Neon table at /api/v1/chain/subnet-lifecycle; pass ?format=csv to download the page as CSV (no static file).",
    "ChainSubnetLifecycleArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-validators",
    "/metagraph/subnets/{netuid}/validators.json",
    "Validators (validator_permit) of one subnet ranked by stake, served live from the neurons store at /api/v1/subnets/{netuid}/validators (no static file).",
    "SubnetValidatorsArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-yield",
    "/metagraph/subnets/{netuid}/yield.json",
    "Per-UID emission yield (emission/stake return rate) for one subnet over the current metagraph snapshot, ranked high to low with a distribution summary (subnet aggregate yield, mean, p25/median/p75/p90 percentiles), a validator/miner split, and a per-UID above/below-median label, served live from the neurons store at /api/v1/subnets/{netuid}/yield; pass ?format=csv to download the ranked neuron rows as CSV (no static file).",
    "SubnetYieldArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-yield-history",
    "/metagraph/subnets/{netuid}/yield/history.json",
    `Per-day emission-yield distribution trend (subnet-wide return plus the mean/median/p25/p75/p90 of the per-UID emission-per-stake yields) over a 7d/30d/90d window for one subnet, served live from the neuron_daily rollup at /api/v1/subnets/{netuid}/yield/history; pass ?format=csv to download the per-day series as CSV (no static file). The time-series companion to /yield and the return-rate twin of /concentration/history. ${MECHANISM_EMISSION_STEP}`,
    "SubnetYieldHistoryArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-emission-split-history",
    "/metagraph/subnets/{netuid}/emission-split/history.json",
    `Per-day split of one subnet's emission by recipient class -- owner, validators, miners -- over a 7d/30d/90d window, served live from the neuron_daily rollup at /api/v1/subnets/{netuid}/emission-split/history; pass ?format=csv to download the per-day series as CSV (no static file). Each side's share is the subnet's own split; which UIDs were paid as miners and which as validators is MEASURED from their incentive and dividends, never from the validator permit, and incentive the runtime withholds from the owner's UIDs is its own leg. Every share and absolute figure is RECONSTRUCTED over the day's split. The recipient-class companion to /yield/history. ${MECHANISM_EMISSION_STEP}`,
    "SubnetEmissionSplitHistoryArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-miner-fairness",
    "/metagraph/subnets/{netuid}/miner-fairness.json",
    "Whether a subnet's registered miners actually earn, over a 7d/30d/90d window, served live from the neuron_daily rollup at /api/v1/subnets/{netuid}/miner-fairness. Reports the daily zero-emission rate, how many days each miner UID earned on (persistent-zero and occasionally-zero are different facts a snapshot collapses into one), and emission concentration across controlling entities as the headline lens with the per-UID lens beside it. DESCRIPTIVE ONLY -- no fairness score and no grade.",
    "SubnetMinerFairnessArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-cost-to-participate",
    "/metagraph/subnets/{netuid}/cost-to-participate.json",
    `What one subnet says it takes to participate and what the chain charges to enter, served live at /api/v1/subnets/{netuid}/cost-to-participate from the compute_declarations store plus the burn and validator-economics tiers, no static file. Three kinds of number that are not interchangeable: entry_cost is measured on chain and exact; declared_compute is what the subnet's own min_compute file says, from a template filled in inconsistently across the fleet; earnings is what miners there actually earned. NO COST PER DAY IS PUBLISHED -- of the ${MIN_COMPUTE_SURFACES_REGISTERED} registered declarations ${DECLARATIONS_REQUIRING_A_GPU} ask for a GPU, so crossing the fleet with a rental rate priced hardware most subnets never asked for. The GPU answer is four-valued and declared-inconsistently is a real answer, never coerced to a boolean.`,
    "SubnetCostToParticipateArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-treasury",
    "/metagraph/subnets/{netuid}/treasury.json",
    "What one subnet's own published source declares it allocates to a treasury, against what the chain shows, served live from the treasury_readings store at /api/v1/subnets/{netuid}/treasury. A cut disclosed in a public repo is a BUSINESS MODEL rather than a finding, and for most subnets the answer is that declared matches observed. Three states are kept apart: no reading at all (nobody looked), a reading with found:false (read at a commit and found nothing -- evidence), and a reading with a share. Machine readings publish their read status and withhold their finding until a maintainer reviews them.",
    "SubnetTreasuryArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-owner-capture",
    "/metagraph/subnets/{netuid}/owner-capture.json",
    "How much of one subnet's emission reaches its owner over a 7d/30d/90d window, served live from the neuron_daily rollup at /api/v1/subnets/{netuid}/owner-capture. Publishes the two CHAIN-VISIBLE layers only: the protocol owner cut (L1) and dividends paid to UIDs the `owner_coldkey` holds (L2). Miner incentive on those UIDs is burned or recycled by the runtime and is reported apart. What the owner ultimately keeps is NOT published -- that depends on the stake behind those validators (L3) and on any application-layer treasury cut (L4), and the payload states both as blind spots. Every other stakeholder address reports verdict `unresolved`.",
    "SubnetOwnerCaptureArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-events",
    "/metagraph/subnets/{netuid}/events.json",
    "First-party chain-event stream for one subnet (registrations, stake, weights, axon, delegation, lifecycle, transfers), newest first, served live from the account_events store filtered by netuid at /api/v1/subnets/{netuid}/events; pass ?format=csv to download the page as CSV (no static file).",
    "SubnetEventsArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-event-summary",
    "/metagraph/subnets/{netuid}/event-summary.json",
    "Windowed event summary for one subnet: account_events counts by kind and coarse category, distinct hotkey/coldkey counts, TAO/alpha sums where applicable, first/last evidence bounds, and a small newest-first evidence slice, served live at /api/v1/subnets/{netuid}/event-summary (no static file).",
    "SubnetEventSummaryArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-neuron-history",
    "/metagraph/subnets/{netuid}/neurons/{uid}/history.json",
    `Per-UID daily metagraph history (stake/trust/emission/rank over time) for one UID, served live from the neuron_daily rollup tier at /api/v1/subnets/{netuid}/neurons/{uid}/history (no static file). ${MECHANISM_EMISSION_STEP}`,
    "NeuronHistoryArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-history",
    "/metagraph/subnets/{netuid}/history.json",
    `Per-subnet daily aggregate history (neuron/validator counts + stake/emission totals) for one subnet, served live from the neuron_daily rollup tier at /api/v1/subnets/{netuid}/history (no static file). ${MECHANISM_EMISSION_STEP}`,
    "SubnetHistoryArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-identity-history",
    "/metagraph/subnets/{netuid}/identity-history.json",
    "Append-only on-chain identity timeline for one subnet (SubnetIdentitiesV3 field snapshots on change), served from the frozen lakehouse export of subnet_identity_history at /api/v1/subnets/{netuid}/identity-history (no static file). The table is append-only and stops at the export -- no table backs it and identity changes since are recorded nowhere -- so read observed_at on each entry as how current the answer is.",
    "SubnetIdentityHistoryArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "account-summary",
    "/metagraph/accounts/{ss58}.json",
    "Cross-subnet activity summary for one account (hotkey or coldkey) with chain-event aggregates, current registrations, and signing activity within the covered extrinsic range. Served live at /api/v1/accounts/{ss58} (no static file).",
    "AccountSummaryArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "account-entities",
    "/metagraph/accounts/{ss58}/entities.json",
    "One address's community-contributed entity labels plus every subnet-ownership tie it has via the chain_events SubnetOwnerChanged stream (#6737-#6740) — either side of an automatic conviction-contest transfer, not genesis ownership. Served live from the entities.json artifact + chain_events at /api/v1/accounts/{ss58}/entities (no static file).",
    "AccountEntitiesArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "account-events",
    "/metagraph/accounts/{ss58}/events.json",
    "Paginated first-party chain-event history for one account (hotkey or coldkey), served live from the account_events store at /api/v1/accounts/{ss58}/events; pass ?format=csv to download the page as CSV (no static file).",
    "AccountEventsArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "account-history",
    "/metagraph/accounts/{ss58}/history.json",
    "Durable per-day activity series for one account (hotkey-keyed, newest day first), served live from the account_events_daily rollup at /api/v1/accounts/{ss58}/history (no static file).",
    "AccountHistoryArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "account-extrinsics",
    "/metagraph/accounts/{ss58}/extrinsics.json",
    "Paginated extrinsics this account signed (by signer), newest first, served live from the extrinsics store tier at /api/v1/accounts/{ss58}/extrinsics; pass ?format=csv to download the page as CSV (no static file).",
    "AccountExtrinsicsArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "account-transfers",
    "/metagraph/accounts/{ss58}/transfers.json",
    "The native-TAO Balances.Transfer feed for one account (directional sent/received), served live from the account_events store at /api/v1/accounts/{ss58}/transfers; pass ?format=csv to download the page as CSV (no static file).",
    "AccountTransfersArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "account-funding",
    "/metagraph/accounts/{ss58}/funding.json",
    "One account's funding from the chain core's transfer spans: its first five distinct funders (the oldest inbound transfer spans, each with its first transfer's block, event and explorer page, transfers and rao), and the distinct accounts it sent TAO to over the last 216,000 blocks (about 30 days; at most 100 listed, the newest transfer first, with recipient_count counting every one and recipients_capped when the newest 5,000 outbound spans bounded the read). `hub` is true at 25 or more recipients, the fan-out past which the attribution method does not follow a funding path; it describes fan-out only. `coverage` states the block range the spans hold and `coverage_limited` whether the account may predate it, so an earlier funder may exist. Native Balances transfers only. Served live (no static file). With no chain store bound, or before the chain core holds account-event coverage, recipient_count is null, never 0. Mainnet only.",
    "AccountFundingArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "account-counterparties",
    "/metagraph/accounts/{ss58}/counterparties.json",
    "Per-counterparty fund-flow rollup for one account, with optional ?counterparty=<ss58> relationship evidence — native-TAO transfers from the account_events store at /api/v1/accounts/{ss58}/counterparties; pass ?format=csv to download the list-mode rollup as CSV (no static file).",
    "AccountCounterpartiesArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "account-stake-flow",
    "/metagraph/accounts/{ss58}/stake-flow.json",
    "One account's StakeAdded vs StakeRemoved flow per subnet over a recent window (7d/30d/90d): per-subnet net and gross flow with a direction label, plus account totals, an HHI concentration of where the flow is focused, and the dominant subnet — summed live from the account_events store at /api/v1/accounts/{ss58}/stake-flow (no static file).",
    "AccountStakeFlowArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "account-stake-moves",
    "/metagraph/accounts/{ss58}/stake-moves.json",
    "One account's stake-movement (re-delegation) footprint per subnet over a recent window (7d/30d/90d): each subnet's StakeMoved count with the first/last movement timestamps and the alpha price on the day of the most recent move (from the daily subnet_snapshots rollup), plus account totals, an HHI concentration of where its re-delegation churn is focused, and the dominant subnet — summed live from the account_events store at /api/v1/accounts/{ss58}/stake-moves (no static file). The account-level companion to /api/v1/chain/stake-moves and /api/v1/subnets/{netuid}/stake-moves, distinct from net capital flow in /api/v1/accounts/{ss58}/stake-flow.",
    "AccountStakeMovesArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "account-deregistrations",
    "/metagraph/accounts/{ss58}/deregistrations.json",
    "One account's neuron-deregistration footprint per subnet over a recent window (7d/30d/90d): each subnet's NeuronDeregistered eviction count with the first/last eviction timestamps, plus account totals, an HHI concentration of where its deregistration activity is focused, and the dominant subnet — DERIVED from UID reuse — the slots where this account was the PREVIOUS holder — at /api/v1/accounts/{ss58}/deregistrations (no static file); NeuronDeregistered has never been emitted by the runtime, the payload's `derivation` block states the lower bound, and `degraded` marks an answer nothing derived (the 90d window is not precomputed). The eviction-side complement to /api/v1/accounts/{ss58}/registrations and the account-level companion to /api/v1/chain/deregistrations, distinct from /api/v1/accounts/{ss58}/subnets (current registration state).",
    "AccountDeregistrationsArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "account-prometheus",
    "/metagraph/accounts/{ss58}/prometheus.json",
    "One account's Prometheus-endpoint serving footprint per subnet over a recent window (7d/30d/90d): each subnet's PrometheusServed announcement count with the first/last announcement timestamps, plus account totals, an HHI concentration of where its telemetry activity is focused, and the dominant subnet — read from the account_events PrometheusServed stream at /api/v1/accounts/{ss58}/prometheus (no static file). A successfully read quiet window returns measured zeros; an unavailable source carries `degraded.reason=unavailable`. Operational activity (announcing a Prometheus telemetry endpoint) — the telemetry sibling of /api/v1/accounts/{ss58}/serving and the account-level companion to /api/v1/chain/prometheus, orthogonal to /api/v1/accounts/{ss58}/subnets (registration state).",
    "AccountPrometheusArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "account-axon-removals",
    "/metagraph/accounts/{ss58}/axon-removals.json",
    "One account's axon-removal footprint per subnet over a recent window (7d/30d/90d): each subnet's AxonInfoRemoved count with the first/last removal timestamps, plus account totals, an HHI concentration of where its teardown activity is focused, and the dominant subnet — read from the account_events AxonInfoRemoved stream at /api/v1/accounts/{ss58}/axon-removals (no static file) — AxonInfoRemoved has never been emitted by the runtime, so an empty footprint is marked `degraded` rather than published as a measured zero. The teardown-side complement to /api/v1/accounts/{ss58}/serving (axon announcements) and the account-level companion to /api/v1/chain/axon-removals, orthogonal to /api/v1/accounts/{ss58}/subnets (registration state).",
    "AccountAxonRemovalsArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "account-serving",
    "/metagraph/accounts/{ss58}/serving.json",
    "One account's axon-serving footprint per subnet over a recent window (7d/30d/90d): each subnet's AxonServed announcement count with the first/last announcement timestamps, plus account totals, an HHI concentration of where its serving activity is focused, and the dominant subnet — summed live from the account_events store at /api/v1/accounts/{ss58}/serving (no static file). Operational activity (announcing an axon endpoint) — the account-level companion to /api/v1/chain/serving, orthogonal to /api/v1/accounts/{ss58}/subnets (registration state) and /api/v1/accounts/{ss58}/registrations (registration events).",
    "AccountServingArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "account-weight-setters",
    "/metagraph/accounts/{ss58}/weight-setters.json",
    "One account's (validator's) weight-setting footprint per subnet over a recent window (7d/30d): each subnet's WeightsSet count with the first/last set timestamps, plus account totals, an HHI concentration of where its weight-setting activity is focused, and the dominant subnet — summed live from the account_events store at /api/v1/accounts/{ss58}/weight-setters (no static file). Keyed on the hotkey (the validator submitting weights); the account-level companion to /api/v1/chain/weights/setters and /api/v1/subnets/{netuid}/weights/setters.",
    "AccountWeightSettersArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "account-registrations",
    "/metagraph/accounts/{ss58}/registrations.json",
    "One account's neuron-registration footprint per subnet over a recent window (7d/30d/90d): each subnet's NeuronRegistered count with the first/last registration timestamps, plus account totals, an HHI concentration of where its registration activity is focused, and the dominant subnet — summed live from the account_events store at /api/v1/accounts/{ss58}/registrations (no static file). Windowed registration events (incl. re-registrations after a deregistration) — the account-level companion to /api/v1/chain/registrations, distinct from /api/v1/accounts/{ss58}/subnets (current registration state).",
    "AccountRegistrationsArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "account-subnets",
    "/metagraph/accounts/{ss58}/subnets.json",
    "The subnets where an account's hotkey is currently registered, served live from the neurons store at /api/v1/accounts/{ss58}/subnets (no static file).",
    "AccountSubnetsArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "account-portfolio",
    "/metagraph/accounts/{ss58}/portfolio.json",
    "An address's pool-backed holdings, with Root principal and subnet alpha grouped across hotkeys, and its registered memberships, with emission, scores, role and counts in netuid/uid order. Holdings carry separate stake capture and price times. Computed at /api/v1/accounts/{ss58}/portfolio (no static file).",
    "AccountPortfolioArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "account-positions",
    "/metagraph/accounts/{ss58}/positions.json",
    ACCOUNT_POSITIONS_DESCRIPTION,
    "AccountPositionsArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "account-subnet-position-history",
    "/metagraph/accounts/{ss58}/subnets/{netuid}/history.json",
    `One wallet's position on one subnet over time (the 'Alpha Holdings chart'): one point per snapshot_date with the position's economics (stake, emission, rank, trust, incentive, dividends, coldkey, role) and yield, served live from the account_position_daily rollup tier at /api/v1/accounts/{ss58}/subnets/{netuid}/history (no static file). ${MECHANISM_EMISSION_STEP}`,
    "AccountPositionHistoryArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "account-identity",
    "/metagraph/accounts/{ss58}/identity.json",
    "Personal chain identity for one account (epic #4301/5.4), the latest-only account_identity store row served live at /api/v1/accounts/{ss58}/identity (no static file). has_identity is false for the common case of an account that never called set_identity.",
    "AccountIdentityArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "account-identity-history",
    "/metagraph/accounts/{ss58}/identity-history.json",
    "Append-only diff-tracking timeline for one account's personal chain identity (epic #4301/5.2), served live from the account_identity_history store tier at /api/v1/accounts/{ss58}/identity-history (no static file).",
    "AccountIdentityHistoryArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "account-balance",
    "/metagraph/accounts/{ss58}/balance.json",
    "TAO balance (free+reserved, in TAO) for an account: on mainnet the producer's newest System.Account pass from typed state (state.balances), queried_at that pass's observation time and queried_at_block its block; on testnet a chain read at request time with a 60s KV cache and no block. balance_tao is null when no value can be read. (#1818)",
    "AccountBalanceArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "account-balances",
    "/metagraph/accounts/balances.json",
    "TAO balances for up to 25 accounts in one answer, all read at one block of the producer's System.Account pass in typed state (state.balances): queried_at_block names that block and queried_at its time. Asking the single-account route once per account can read two passes. An account the pass holds no entry for is a measured zero. With no pass every amount is null and no block is claimed. Computed live, no static file.",
    "AccountBalancesArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "account-root-claim",
    "/metagraph/accounts/{ss58}/root-claim.json",
    "Per-account Root-claim currency: the deprecated per-subnet compatibility read at a finalized block (the audited node-subtensor v440 adapter supplies legacy values; v441+ is unsupported, other runtimes or failed reads unavailable; claim_type/hotkeys stay null unless supported; runtime is checked before the 120s KV cache) plus the ≥v441 basket-claim era block (#13163), assembled fresh from the ingested Basket* event stream — claims now flow through BasketClaimed and BasketRedeemed events, and basket state lives on /chain/baskets. Read-only; never submits claim_root.",
    "AccountRootClaimArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "account-balance-history",
    "/metagraph/accounts/{ss58}/balance/history.json",
    "One account's free, reserved and frozen TAO by UTC day, from the balance table the producer's balance pass writes (System.Account). The table holds a row only on a day the balance changed, so the series is sparse: the balance on a day without a point is the newest point before it. The newest row from before the window rides first, placed at the window's first day with carried true, so a chart starts at the right level; every other point is carried false. Amounts are rao / 1e9; total_tao is free_tao plus reserved_tao, the figure /accounts/{ss58}/balance reports live. captured_from is the earliest day the table holds for any account: the series begins there, so a day before it is unmeasured rather than a zero balance. ?window= is 30d, 90d (default), 180d or 365d, ending today UTC; oldest_day and newest_day are the depth found. An account with no rows is an empty series, a measurement; a read that cannot be made returns degraded. Returns 400 on invalid ss58. Mainnet only: the table carries no network dimension.",
    "AccountBalanceHistoryArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "account-performance",
    "/metagraph/accounts/{ss58}/performance.json",
    "How and why one account's value changed over a window, from public chain records. Values the TAO balance and the account's own stake at the pool's spot price at each UTC day close and the newest block, then reconciles beginning to ending value with deposits, withdrawals, stake transfers, rewards, price change and fees. residual_tao is what the records do not explain. Includes a holding-TAO comparison, concentration over time, first-in first-out gains where the cost is known, an estimated value if sold now, and movements and rewards for export. Stake others delegated is reported apart. A figure without enough evidence is null with a reason. Served live (no static file). Mainnet only.",
    "AccountPerformanceArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "account-locks",
    "/metagraph/accounts/{ss58}/locks.json",
    "One account's conviction locks, Lending collateral and open positions. lock_count counts conviction locks only. lending reports short collateral that remains staked on root, per subnet and per hotkey, plus optional flow clocks. lending_positions lists open shorts, longs and buy longs by subnet. Each reading is independently nullable. Empty arrays in a completed observation mean no matching entries.",
    "AccountLocksArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "account-autostake",
    "/metagraph/accounts/{ss58}/autostake.json",
    "One account's autostake: the hotkey its mining incentive is staked to as it is paid on each subnet where it set one as a coldkey (SubtensorModule.AutoStakeDestination), the coldkeys that autostake into it as a hotkey on each subnet (AutoStakeDestinationColdkeys, at most 1,000 a subnet with coldkey_count counting every one), and its newest AutoStakeAdded events (at most 100, newest first, over the event store's coverage). Served live from the state schema's storage values, which the producer reads whole every six hours, and the ingested event stream (no static file). Until the producer has read the autostake maps destination_count and incoming_count are null, never 0; history is null when the event store is unbound.",
    "AccountAutostakeArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "pending-coldkey-swaps",
    "/metagraph/accounts/pending-coldkey-swaps.json",
    "Every in-flight v2 coldkey-swap announcement (#13166) — each announcing account with its reserved destination, commitment hash, announce/execute/dispute blocks, policy snapshot and capture stamp, beside the chain-wide announcement/reannouncement delays — served live from the coldkey-swaps store at /api/v1/accounts/pending-coldkey-swaps (no static file). Since runtime spec 500 the chain refuses new announcements (SubtensorModule.swap_coldkey now swaps at once, signed by the account being swapped), so this set only drains as the announcements made before then are executed, disputed or cleared. Empty with a null swap_count and a null policy until the engine's swap capture lands: an empty list is not a measured swap-free chain, so a zero count is never published.",
    "PendingColdkeySwapsArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "account-coldkey-swap",
    "/metagraph/accounts/{ss58}/coldkey-swap.json",
    "One account's v2 coldkey-swap state and key successor lineage (#13166) — its in-flight announcement, the global coldkey-swap successor/root lineage and the per-subnet hotkey-swap successor/root lineage with capture stamps — served live from the coldkey-swaps store at /api/v1/accounts/{ss58}/coldkey-swap (no static file). Every block declines to null (and hotkey_count stays null over an empty list) until the engine's swap and lineage captures land.",
    "AccountColdkeySwapArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "account-gamma",
    "/metagraph/accounts/{ss58}/gamma.json",
    "One account's gamma: the deposits it owns (as coldkey) or is the hotkey of (SubtensorModule.GammaDeposits), with balance and daily cap, and the spend totals it made as a hotkey or received as a service (GammaSpent), with the exact sums deposited, spent and received, each in u64 atomic units (10^9 gamma to the US dollar) as decimal strings. Each list is empty and its sums null until the gamma capture has observed its map; after that an empty list is a measurement. The GammaMinted, GammaMoved, GammaSpent and GammaDepositClosed events themselves are the account's events route's (?kind=). Served live from the state store at /api/v1/accounts/{ss58}/gamma (no static file).",
    "AccountGammaArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "account-proxies",
    "/metagraph/accounts/{ss58}/proxies.json",
    "One account's Proxy-pallet delegation state (#13166) — each proxy definition's delegate, variant (spelled as the chain's enum spells it) and announcement delay with its capture stamp, plus the account-level reserve — served live from the proxies store at /api/v1/accounts/{ss58}/proxies (no static file). Empty with a null proxy_count until the engine's proxy capture lands: an empty list is not a measured delegation-free account, so a zero count is never published. `announcements` lists the calls delayed proxies have announced and not yet made, where this account is the proxy or the one acted for.",
    "AccountProxiesArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "account-multisigs",
    "/metagraph/accounts/{ss58}/multisigs.json",
    "Every multisig an account belongs to (#13166) — as the multisig account itself or as a signatory — each with its resolved signatory set, approval threshold and capture stamp, served live from the multisigs store at /api/v1/accounts/{ss58}/multisigs (no static file). Empty with a null multisig_count until the engine's multisig capture lands: an empty list is not a measured multisig-free account, so a zero count is never published.",
    "AccountMultisigsArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "account-relations",
    "/metagraph/accounts/{ss58}/relations.json",
    "One account's relations over time — every identity it set, proxy added or removed, multisig operation, key swap, EVM key, liquidity position, limit order, subnet lease, crowdloan, gamma deposit and stake transfer or swap naming it as the account or the counterparty, each the chain event that made it with its decoded arguments — newest first and keyset-paged, served live from the state store at /api/v1/accounts/{ss58}/relations (no static file). coverage names the block range the answer is complete over. With no store bound, coverage and event_count are null and there are no rows: an empty list is never served as an account with no relations.",
    "AccountRelationsArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "account-children",
    "/metagraph/accounts/{ss58}/children.json",
    "Live child-hotkey delegation graph for one account (#6723, part of the child-hotkey delegation epic #6721) — every child hotkey this account currently delegates stake-weight to, per subnet, read at the finalized observation with a 120s cache. subnets is null on RPC failure. pending_updates lists PendingChildKeys including scheduled clears with no child entries. An omitted checked subnet has no pending entry. Null means unavailable evidence. The child_key_detail block beside the graph carries the STORED per-hotkey detail (#13166): the account's ChildkeyTake rows, its nonempty pending relations, its threshold bookkeeping and the ChildKeys capture history, read from the child-keys store — null until the engine's child-key capture lands, and on any testnet-addressed read.",
    "AccountChildrenArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "account-parents",
    "/metagraph/accounts/{ss58}/parents.json",
    "Live parent-hotkey delegation graph for one account (#6723, part of epic #6721) — every hotkey currently delegating stake-weight to this account, per subnet, queried from the chain's own ParentKeys storage map at request time with 120s KV cache. subnets is null on RPC failure, distinct from a confirmed empty graph. The child_key_detail block beside the graph carries the STORED per-hotkey detail (#13166): the account's ChildkeyTake rows and its child-keyed ChildKeys capture history, read from the child-keys store — null until the engine's child-key capture lands, and on any testnet-addressed read.",
    "AccountParentsArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "evm-address-mapping",
    "/metagraph/evm/address/{h160}.json",
    "H160 -> SS58 address mapping for one EVM address (#6725/#6728; #13165). The stored on-chain association (SubtensorModule.AssociatedEvmAddress, read through the association store with its capture history in `associations`) answers when the engine's capture holds the key's owning ss58; otherwise the live AddressMapping EVM precompile's addressMapping(address), queried from the finney RPC at request time with 1h KV cache (deterministic given h160, never changes) — `source` says which path answered. ss58 is null when neither resolves; associations is empty with association_count null until the engine's capture lands (an empty list is not a measured never-associated key).",
    "EvmAddressMappingArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "evm-transactions",
    "/metagraph/evm/transactions.json",
    "The newest EVM transactions, newest first, from the chain core's Ethereum.Executed events: each one's hash, block, sender, recipient (the new contract's address on a create), status and exit reason. ?limit caps the page (<=100, default 25); ?cursor passes back next_cursor for the next, older page, and a short page reached the oldest block the chain core holds. Mainnet only. Served live, no static file.",
    "EvmTransactionsArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "evm-transaction",
    "/metagraph/evm/transactions/{hash}.json",
    "One EVM transaction by its hash: its Ethereum.Executed event (sender, recipient, status, exit reason), the signed transaction from its Ethereum.transact extrinsic (type, nonce, value, gas limit and price or EIP-1559 fee caps, call data), its logs (its extrinsic's EVM.Log events, in order) and its receipt's gas_used and logs_bloom, which are null until the chain-core lane has posted the block's Ethereum.CurrentReceipts, never 0. Found through the chain core's hash index (migration 0118). Mainnet only. Served live, no static file.",
    "EvmTransactionArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "sudo-key",
    "/metagraph/sudo/key.json",
    "The current Sudo::Key holder (#4310/2.4, re-scoped from the original Senate/Council membership framing — subtensor has no such pallet), queried from the finney RPC at request time with 1h KV cache (the key changes extremely rarely). hotkey is null on RPC failure or an unset sudo key. `field_sources` marks hotkey measured and names the storage item behind it (Sudo.Key).",
    "SudoKeyArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "network-parameters",
    "/metagraph/network/parameters.json",
    "Live global Subtensor protocol/governance parameters (#6343) — TaoWeight, StakeThreshold, PendingChildKeyCooldown — queried from the finney RPC at request time with 300s KV cache. Each field is independently null on its own RPC failure. READ `field_sources` BEFORE CITING ANY VALUE HERE: it labels every field measured (with the storage item behind it) or reconstructed (our arithmetic), and three are reconstructed. `block_emission_tao` and `block_emission_halvings` are derived from TotalIssuance, never read from the `BlockEmission` storage item, which is stale at 1.0 TAO (#8747). `emission_gate_exponent_effective` is the runtime default (3) whenever the storage item is unset, which is its current state on finney — that 3 comes from our source tree, not from chain. `limits` holds network-wide waits and bounds from stored state, mainnet only: transaction rate limits, the admin freeze window, the root unstaking wait, coldkey-swap and subnet delays, and take bounds. Its `runtime_defaults` names the ones the chain holds no value for, which show the runtime's declared default.",
    "NetworkParametersArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "randomness",
    "/metagraph/network/randomness.json",
    "Live drand randomness-beacon status (#6730/#6731) — LastStoredRound, OldestStoredRound — queried from the finney RPC at request time with 30s KV cache. A current-state snapshot, not a history feed. Each field is independently null on its own RPC failure. `field_sources` marks the two rounds measured (Drand.LastStoredRound / Drand.OldestStoredRound) and `stored_round_span` reconstructed — it is our subtraction of them, not a retention window the beacon publishes.",
    "RandomnessArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-revenue",
    "/metagraph/subnets/{netuid}/revenue.json",
    "One subnet's external revenue against the TAO the network emits to it (#10446/#10447), composed live at /api/v1/subnets/{netuid}/revenue (no static file). The denominator is tao_total -- SubnetTaoInEmission + SubnetExcessTao, measured -- with the alpha-priced and owner-take alternates (the latter at the subnet's declared owner share) published beside it and never substituted for it. COVERAGE_RATIO AND SUBSIDY_MULTIPLE ARE NULL WHENEVER REVENUE IS NOT OBSERVED, AND THAT IS THE NORMAL CASE: two of 128 subnets publish a readable revenue figure, so a client rendering null as 0% makes a false claim about the other 126. An observed zero is a different fact and reads back as a real 0, with subsidy_multiple null there because dividing by zero is undefined rather than infinite. Only chain-verified and probe-derived contribute to the headline; operator-attested and third-party-reported are carried in `sources` and never summed in. Never 404s for a subnet with no revenue data.",
    "SubnetRevenueArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-wallets",
    "/metagraph/subnets/{netuid}/wallets.json",
    "One subnet's declared wallets with their roles, evidence and per-window activity (#10486/#10488), composed live at /api/v1/subnets/{netuid}/wallets (no static file). `owner` is CHAIN-DERIVED from SubtensorModule.SubnetOwner and carries chain_derived:true with no source_urls, because the chain is the source; every other role is a human attribution and carries the source_urls that prove it IN THE RESPONSE, so a consumer never has to make a second call to check an attribution it is about to repeat. TAO and alpha activity are reported on separate legs and never summed -- alpha is a different token per subnet, so a combined figure would be a unit error dressed as a total. An empty wallet list means nothing has been attributed for this subnet, which is not the same as nothing existing. Never 404s.",
    "SubnetWalletsArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-owner-cut",
    "/metagraph/subnets/{netuid}/owner-cut.json",
    "Estimate the current owner share over a nominal block count using the latest available emission, split and prices. Historical credits and profit remain unknown. Owner activity measures stake movements by the current owner address on this registration within the trailing window. It can include principal. Mirrors GET /api/v1/subnets/{netuid}/owner-cut.",
    "SubnetOwnerCutArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "chain-revenue-coverage",
    "/metagraph/chain/revenue-coverage.json",
    "Every subnet's revenue coverage in ONE response (#10447), composed live at /api/v1/chain/revenue-coverage (no static file) -- the cross-subnet companion to /subnets/{netuid}/revenue. `observed_count` against `subnet_count` is the honest headline: it states how much of the network has a readable revenue figure at all rather than leaving a reader to infer it from nulls. Subnets with no observed revenue are INCLUDED with null ratios rather than dropped, because omitting them would make the covered set look like the whole network.",
    "ChainRevenueCoverageArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-recycled",
    "/metagraph/subnets/{netuid}/recycled.json",
    "Live cumulative TAO recycled for registration on one subnet (#4339/8.4), queried from the chain's own RAORecycledForRegistration storage map at request time with 600s KV cache — not an account_events/log-layer aggregation (empirically confirmed the burn amount isn't captured by any ingested event or extrinsic field). REGISTRATION ECONOMICS, NOT A TEAM BURN (#10482): this is what it costs to register a UID, and nothing here measures a team destroying tokens it said it would destroy. That separate concept is named `token_burn` and is carried by the entity `burn` role (schemas/entity.schema.json), which requires an `unspendable_proof`. The two share a word and nothing else. recycled_tao is null on RPC failure; a subnet with zero registrations reads back a real 0.",
    "SubnetRecycledArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-burn",
    "/metagraph/subnets/{netuid}/burn.json",
    "Live current registration/burn cost for one subnet (#6321) — the dynamic price between the static min_burn_tao/max_burn_tao bounds already in /subnets/{netuid}/hyperparameters, queried from the chain's own Burn storage map at request time with 120s KV cache (moves within minutes during registration bursts). REGISTRATION ECONOMICS, NOT A TEAM BURN (#10482): this is what it costs to register a UID, and nothing here measures a team destroying tokens it said it would destroy. That separate concept is named `token_burn` and is carried by the entity `burn` role (schemas/entity.schema.json), which requires an `unspendable_proof`. The two share a word and nothing else. burn_tao is null on RPC failure; a subnet with a genuinely zero burn cost reads back a real 0.",
    "SubnetBurnArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-burn-history",
    "/metagraph/subnets/{netuid}/burn-history.json",
    "Registration cost in TAO, newest first. Choose series=metagraph for finalized epoch, daily and latest passes or series=timed for independently sampled prices without a block pin. The default prefers metagraph while available. Use window=all and pass next_before as before with the same series to read older pages. A null series signals unavailable storage. Changes compare returned prices only and are suppressed across distinct or unknown metagraph registrations.",
    "SubnetBurnHistoryArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-holders",
    "/metagraph/subnets/{netuid}/holders.json",
    `Who owns one subnet's alpha (#9557) — the top coldkeys by alpha held on that netuid, with each holder's share of the subnet total, how many hotkeys they hold it through, and whole-subnet aggregates (distinct holder count, total measured alpha, top5/top10/top20 concentration). The reverse index of /accounts/{ss58}/positions, which reads the same ledger one coldkey (one account) at a time. Distinct from /subnets/{netuid}/concentration, which computes its scalars off neurons.stake_tao and therefore sees REGISTERED UIDs only: this reads nominator_positions, keyed on (coldkey, hotkey, netuid) whether or not the hotkey holds a UID on the subnet, so alpha staked to UNREGISTERED hotkeys is included — on netuid 74, 92 hotkeys carry positions and 10 are registered there. Valued as share_fraction x hotkey_alpha.total_alpha against ONE proven pool pass, and ranked in ALPHA rather than TAO: within a single subnet alpha is already a common unit, so there is no subnet_snapshots price join and none of its up-to-24h staleness. limit caps the returned rows (default ${SUBNET_HOLDERS_LIMIT_DEFAULT}, max ${SUBNET_HOLDERS_LIMIT_MAX}); the aggregates are computed across the FULL holder set and then sliced, never over the capped rows, because the top of a sum is not contained in the union of the tops of its addends. TWO STATES DECLINE rather than answer, both with holders:[] plus a degraded.reason and NULL counts: pool_totals_unproven while no hotkey_alpha pass is recorded complete (a partially loaded pool ledger silently UNDERPRICES holders rather than visibly dropping them, so the ranking would be plausible and wrong), and root_not_in_alpha_map for netuid 0, which SubtensorModule::Alpha does not cover at all. A zero in any count is therefore a measured zero, never a decline.`,
    "SubnetHoldersArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "tao-usd",
    "/metagraph/network/tao-usd.json",
    "The TAO/USD index (#9609) -- the current USD price of one TAO with the derivation that produced it, plus the recent series, labelled source `pool_composite` -- COMPOSED off-chain per ADR 0025 (src/tao-usd-index.ts): a LIQUIDITY-WEIGHTED median across three wTAO pools, each read as its 30-minute TWAP rather than a spot price -- two wTAO/WETH pools priced through an ETH/USDC anchor TWAP, and the wTAO/USDC 1% pool priced directly -- rejecting any pool more than 2% from the unweighted median and refusing to publish below a quorum of two pools. The direct USDC pool joined by an ADR 0025 amendment: measured 2026-12-03 it held $898k TVL and traded $211k/day, where on 2026-07-31 all three wTAO/USDC pools traded $81k/day combined and the thin ones mispriced. `latest` carries the whole reading together (price, price_basis, eth_usd, block_number, pool_count and the per-pool breakdown) so the number and its audit trail always describe the same block. A NULL usd_per_tao is a STATED OUTCOME, not a gap: the producer writes price_basis `insufficient_pools` when the quorum was not met, and the schema enforces that pairing as a CHECK constraint -- read it as 'not priceable at that block', never as a zero price. ?window=1h|24h|7d|30d (default 24h), newest first, capped at 2000 points; change_usd/change_pct describe the movement across the RETURNED window over PRICED points only, and are null when there is nothing to compare against. point_count and priced_point_count are reported separately: a gap between them is how a window with unpriceable blocks announces itself. The chain's own TaoUsdPrice (runtime v490) rides beside the index as the `oracle` block, labelled source `chain_oracle` with its TaoUsdPriceFed history (#13164); it is NULL until an oracle capture is observed -- an absent capture is never served as a price. The point_limit_reached and oldest_observed_at fields describe the returned slice. The change_from_observed_at and change_through_observed_at fields identify the priced readings used for the change. Mainnet-only: wrapped TAO on Ethereum has no testnet counterpart.",
    "TaoUsdArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-surface-history",
    "/metagraph/subnets/{netuid}/surface-history.json",
    `When one subnet's public surfaces were added, changed or removed, and in which commit (#9612). The registry publishes what a subnet exposes TODAY; this answers when that became true -- the question behind 'did this API move?' and 'when did this subnet stop publishing an OpenAPI spec?'. Each entry names the surface (id, kind, url, name lifted from the recorded overlay), the action (insert, update or delete), the source_commit that produced it, and when it was recorded. A DELETE entry is the only evidence a surface ever existed -- the registry itself carries no trace of a removed surface, which is what makes this trail rather than the surface list the place to ask. IDENTITY IS COALESCED: the upsert path omitted surface_id from its INSERT column list, so 8,831 of the table's 8,892 rows carried a NULL and only the 61 deletes recorded one. Migration 0024 backfilled the column from the overlay's own id -- present on every row -- and the writer now records it, but this route still falls back to the overlay because migrations here are applied by hand and a fresh or restored database will have the nulls back. The overlay itself is READ, not republished: only the fields identifying WHAT changed are lifted out, and a caller wanting the full surface record reads /subnets/{netuid}/surfaces, which is that document's home. surface_count counts distinct surfaces with a recorded mutation, which is NOT the subnet's current surface count -- a deleted surface appears here and not there, and that difference is the point. limit caps the entries (default ${SURFACE_HISTORY_LIMIT_DEFAULT}, max ${SURFACE_HISTORY_LIMIT_MAX}), newest first. A subnet whose surfaces have never changed returns an empty trail, never a 404 -- stability is the common case. Mainnet-only: the registry sync that writes this table is mainnet's.`,
    "SubnetSurfaceHistoryArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "emission-gate-changes",
    "/metagraph/chain/governance/emission-changes.json",
    EMISSION_CHANGES_DESCRIPTION,
    "EmissionGateChangesArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "chain-holders",
    "/metagraph/chain/holders.json",
    `Every subnet ranked by how concentrated its alpha OWNERSHIP is (#9607) — per subnet: the distinct holder count, the measured alpha total, top1/top5/top10/top20 shares, and the largest holder's coldkey (an ss58 address). The cross-subnet companion to /subnets/{netuid}/holders, which answers this one subnet at a time and so costs 129 requests to compare the network. DISTINCT FROM /chain/concentration, which computes Gini/HHI/Nakamoto off neurons.stake_tao and therefore sees REGISTERED UIDs only — on netuid 74 that is 10 of the 92 hotkeys actually carrying positions. This reads the position ledger, so alpha parked on hotkeys holding no UID is measured rather than invisible, and the two routes disagree by design. ALPHA IS NEVER SUMMED ACROSS SUBNETS: each subnet's alpha is a different token, so total_alpha is reported per subnet and the network rollup carries only dimension-free facts — subnets measured, how many have a single account holding a majority, how many have exactly one holder, and the MEDIAN of the top-1 shares. A cross-subnet total requires pricing each subnet's alpha through its own alpha_price_tao first, which is what /accounts/top-holders does. ?sort=top1_share (default), top5_share, top10_share, top20_share, holder_count or total_alpha; a subnet whose share could not be computed sorts LAST rather than reading as the least concentrated. limit caps the returned subnets (default ${CHAIN_HOLDERS_LIMIT_DEFAULT}, max ${CHAIN_HOLDERS_LIMIT_MAX}) and the max sits above the subnet count so ranking the whole network is one request. DECLINES rather than answering while the hotkey_alpha pool ledger has no complete pass — an empty subnets array with degraded.reason pool_totals_unproven and a NULL subnet_count, never a zero one. Mainnet-only: neither source table carries a network dimension.`,
    "ChainHoldersArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "failure-reasons",
    "/metagraph/health/failure-reasons.json",
    "WHY surfaces fail, and whether the mix is changing (#9622). surface_checks.classification is the only record of why a probe failed -- live, redirected, transient, rate-limited, timeout, dead, content-mismatch, unsupported, auth-required, across 1,263,089 checks measured 2026-08-06 -- and nothing served that distribution. /health/history/{date} accepts ?classification= as a FILTER over a dated snapshot ('which surfaces were dead on day D'), which is a different question from 'why are surfaces failing'. THIS READS A ROLLUP, NOT THE RAW TABLE, and that is the point: the raw checks are pruned at 30 days, and the pre-existing daily rollup keeps samples/ok_count/uptime_ratio with NO classification -- it records the RATE of failure and discards the REASON, so every day the answer to 'why did this fail' was expiring. Migration 0025 adds surface_failure_daily, backfills it from everything the raw table still held, and the hourly rollup keeps it current under the same rolled-before-prune contract, so this route is both cheap (7,312 rows for 26 days, against a 7-day raw GROUP BY reading 955,783 rows in 1.14s) and no longer capped at the retention window. SUCCESSFUL PROBES ARE COUNTED TOO, because a rate needs its denominator: 400 timeouts is a different story against 500 checks than against 500,000. share is of every probe in the window and failure_share is of the failing ones only, so neither has to be reconstructed from the other, and failure_share is NULL on a succeeding classification rather than zero. redirected is NOT counted as a failure -- a surface answering from a new location is serving, and the probe's own status says so. THE DEPTH IS PUBLISHED: days_covered is counted from the ROWS rather than from the requested window, so a day the prober did not run is absent rather than reported as a day of perfect health, and oldest_day/newest_day say what was actually covered. ?window= is 7d, 30d (default), 90d or 180d -- windows rather than a free hour count, because the source is a DAILY rollup and an arbitrary hour would imply a resolution it does not have; ?netuid= scopes to one subnet and ?kind= to one surface kind, both applied in SQL. An EMPTY window is a measurement, not a decline: it means the prober recorded nothing in that range. Mainnet-only: the registry whose surfaces are probed is mainnet's.",
    "FailureReasonsArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "indexer-lag",
    "/metagraph/chain/indexer-lag.json",
    `How long after a block is produced it becomes queryable here (#9620). chain_detail_blocks has carried two clocks since migration 0010 -- observed_at, the chain's own timestamp as the firehose poller read it, and synced_at, the wall clock of the sync handler that wrote the row -- and nothing had ever selected the second: the writer binds it on every row and no route, watchdog or artifact read it back. Their difference is the end-to-end age of a block at the moment it became answerable, which is the headline latency question for an API over a chain. TWO DIFFERENT NUMBERS, NAMED SEPARATELY: write_latency_ms is the distribution of synced_at - observed_at -- how long each block took to land, as min/p50/p95/p99/max/mean over the retained window (nearest-rank percentiles). head_age_ms is now - the newest observed_at: how far behind the lane is RIGHT NOW. They diverge exactly when it matters, because a stalled lane keeps a perfect write-latency distribution -- every block it did write, it wrote promptly -- while its head age climbs without bound, so serving either under the other's name would report a dead lane as healthy. THE WINDOW IS PUBLISHED because the table is pruned on a rolling basis (1,862 contiguous blocks, about 6.2 hours, measured 2026-08-05): the block range and the observed_at bounds ride on every response, so this reads as the RECENT distribution it is rather than a lifetime one. A NEGATIVE LATENCY IS SERVED AS MEASURED, never clamped to zero -- the two timestamps come from two clocks, so under block-author clock skew a block can appear to have been written before it was produced, and clamping would suppress that evidence on the one route whose whole subject is the difference between those clocks. DECLINES rather than answering on an empty table: degraded.reason no_retained_blocks with NULL measurements, because a zero-millisecond lag is the most flattering thing this route could say about a dead pipeline. Mainnet-only: the hot tier is written by the mainnet firehose poller and carries no network column, the same reason every off-mainnet block ref resolves against the lakehouse instead.`,
    "IndexerLagArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "search-resolve",
    "/metagraph/search/resolve.json",
    "What did the user paste? Resolves a raw query string to the chain entities it could name, with NO index lookup, no inference and no round trip. A block explorer's most common search is an IDENTIFIER rather than a question, and every one of them is recognisable from its shape: an ss58 account (CHECKSUM-VERIFIED, so a one-character typo resolves to nothing rather than to an empty account page), a 32-byte block or extrinsic hash, a 20-byte EVM address, a netuid, a block height, or netuid:uid for a neuron. AMBIGUITY IS RETURNED, NOT GUESSED, which is why `matches` is a LIST. Two inputs have more than one correct reading on this chain: a 64-hex string is a block hash OR an extrinsic hash (indistinguishable by shape -- only a lookup separates them), and a small integer is a netuid AND a block height (7 is both a real subnet and a real block). Picking one would be wrong about half the time, so every candidate is returned with an `exact` flag and the caller shows the choice. `exact: false` means another kind matches the same shape; it is NOT a claim that the entity exists, because this route never looks anything up. `unambiguous` is the single signal a UI needs to navigate directly rather than render a list. AN EMPTY `matches` IS A MEANINGFUL ANSWER, not an error: the query is not an identifier, and the caller should fall through to corpus search -- /api/v1/search for lexical, /api/v1/search/semantic for meaning. Deliberately deterministic: putting a model in front of a 64-hex string can only make a question with exactly one right answer slower and less certain. Served live on every network, since a checksum and a hash length mean the same thing on each.",
    "SearchResolveArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "chain-concentration-history",
    "/metagraph/chain/concentration/history.json",
    NETWORK_CONCENTRATION_HISTORY_DESCRIPTION,
    "ChainConcentrationHistoryArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-price-share-composition",
    "/metagraph/chain/subnet-price-share-composition.json",
    "Estimated artifact-normalized moving-price share composition over up to 56 closed UTC days, with six fixed netuid series and an exact residual. Numeric shares must share a persisted writer timestamp and satisfy six-decimal normalization checks; this is not completed-pass certification or proof of complete chain coverage. " +
      LEGACY_EMISSION_SHARE_DESCRIPTION,
    "SubnetPriceShareCompositionArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-emission-pipeline-history",
    "/metagraph/subnets/{netuid}/emission-pipeline/history.json",
    "One subnet's stored pipeline inputs and legacy price share OVER TIME (#9625). /chain/emission-pipeline decomposes the v440 pipeline for every subnet as of ONE BLOCK; subnet_snapshots has persisted pipeline inputs alongside its legacy emission_share daily since 2026-08-02 -- emission_share, tao_in_pool_tao, the TAO split (tao_in_emission_tao pool-liquidity injection vs excess_tao chain buys), alpha_in/out_emission, miner_burned_fraction, emission_enabled, first_emission_block, alpha_price_tao, each pinned by pipeline_block/pipeline_block_hash -- and no route read the series, so 'was this subnet's miner burn climbing before its emission dropped?' was unanswerable from data already in the table. THE DEPTH IS FIVE DAYS AND THE ROUTE SAYS SO. subnet_snapshots holds 50,762 rows across 409 days; the PIPELINE columns hold 645 across 5 (measured 2026-08-06, 129 subnets a day, no gaps). oldest_day/newest_day and point_count come from the ROWS, not the window requested, and first_captured_day rides on every response so a caller receiving 5 points for a 90d window reads it as 'the series begins here' rather than '85 days were dropped'. A DAY CAN REPEAT THE PREVIOUS DAY'S OBSERVATION, AND THAT IS PUBLISHED. The daily snapshot writer carries the last pipeline capture forward when a fresh one has not landed for that day -- measured 2026-08-06, that day's row was captured at 05:00 UTC carrying block 8777280, yesterday's, while the chain was at 8782513. So two consecutive points can be THE SAME OBSERVATION, and a consumer reading them as two daily samples would conclude a value was flat when it was simply not re-measured. pipeline_block rides on every point, each point declares repeats_previous_observation, and distinct_observations is reported beside point_count -- the number of times the pipeline was actually READ, which is the honest denominator for any claim about how it moved. ?window= is 7d, 30d (default), 90d or 180d -- windows rather than a free day count, because the source is a daily snapshot. An EMPTY series is a measurement, not an error: a subnet registered after the capture began, or a window narrower than the days that exist, both return one legitimately. Mainnet-only: subnet_snapshots carries no network dimension. " +
      LEGACY_EMISSION_SHARE_DESCRIPTION,
    "PipelineHistoryArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-deregistration-ranking-history",
    "/metagraph/subnets/{netuid}/deregistration-ranking/history.json",
    "One subnet's trajectory toward or away from the deregistration bar (#10296). /chain/deregistration-ranking answers the pallet's pruning order AS OF ONE BLOCK; #10285's own argument is that 'a single day's rank is noise, a trend is a warning' -- a subnet owner reading rank 94 learns almost nothing, and reading '94, was 71 a month ago, and the price gap to rank 1 has halved' learns exactly what to act on. THE RANK IS NOT STORED AND MUST NOT BE. subnet_deregistration_daily persists the four MEASURED inputs (moving_price, registered_at_block, subnet_mechanism, network_immunity_period) plus the block they were pinned at, never the derived rank, so a later correction to the pallet rule reaches the whole series instead of leaving a record of the old rule's answers. The ranking is REPLAYED from those inputs on read. SO A ONE-SUBNET SERIES READS EVERY SUBNET'S ROWS: rank is RELATIVE and does not exist in one netuid's row, so each day is loaded whole, ranked, and only then narrowed -- 129 rows a day, ~23,000 at the widest window. rank is NULL while immune (an immune subnet holds no position in the prunable order and reporting one would invent a standing it does not have) with `immune` beside it to tell that from an unreadable rank; ranked_count rides with every rank because 94 means different things in a field of 100 and a field of 128; comparison_price is what the pallet compares -- a FLAT 1.0 for a Stable (SubnetMechanism 0) subnet -- published beside the raw moving_price so the substitution is visible rather than inferred. A DAY CAN REPEAT THE PREVIOUS DAY'S OBSERVATION, AND THAT IS PUBLISHED: pinned_block rides on every point, each point declares repeats_previous_observation, and distinct_observations is reported beside point_count -- the honest denominator for any claim that a rank MOVED, because a rank that was not re-measured must not read as a rank that held steady. WHAT THE SERIES ALREADY SHOWS, replayed against production 2026-08-15 with six days written: netuid 70 sat at rank 1 on 2026-08-10 and 2026-08-11 with registered_at_block 7,787,562; on 2026-08-12 its registered_at_block is 8,825,571 -- 130 blocks before that day's pin -- its moving price is 4.0e-8 and it is immune for another 863,870 blocks. It was deregistered and re-registered, exactly as the ranking had it two days earlier, and its price has climbed back every day since. Netuid 36 inherited rank 1 and has fallen on every one of the six days. Neither fact is visible in a single day's answer. ?window= is 7d, 30d (default), 90d or 180d -- windows rather than a free day count, because the source is a daily lane. oldest_day/newest_day and point_count come from the ROWS, not the window requested, and first_captured_day (2026-08-10) rides on every response so a caller receiving six points for a 90d window reads it as 'the series begins here' rather than '84 days were dropped'. An EMPTY series is a measurement, not an error: a subnet registered after the lane began returns one legitimately. Mainnet-only: subnet_deregistration_daily carries no network dimension.",
    "DeregistrationHistoryArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "chain-burn",
    "/metagraph/chain/burn.json",
    "Registration prices for active subnets at one finalized block, ranked cheapest first. The burn is the TAO cost to register a UID. A team's token burns and validator permits are separate concepts. Membership comes from NetworksAdded, checked against TotalNetworks. All prices use SubtensorModule.Burn at block_number and block_hash. Read queried_at for the UTC request time. The 120-second cache keeps the original block. Older cache entries may omit both block fields. A failed RPC yields an empty ranking with a null pin. Measured zeroes are included. A read_count below subnet_count signals a partial observation. Use /subnets/{netuid}/burn for one subnet.",
    "ChainBurnArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-ownership-history",
    "/metagraph/subnets/{netuid}/ownership-history.json",
    "One subnet’s ownership changes in time order. Each record identifies its source. `chain-event` means SubnetOwnerChanged, `coldkey-swap` matches both keys of a finalized ColdkeySwapped event, `registration` names a new registration, and `owner-observation` compares state captures. An observation without an exact block is dated by its first capture. observed_through gives the last owner observation.",
    "SubnetOwnershipHistoryArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-conviction",
    "/metagraph/subnets/{netuid}/conviction.json",
    "Live per-subnet conviction leaderboard (#6638, part of the conviction/ownership-contest tracker epic #4302) — who currently holds the most rolled conviction, i.e. how close the subnet is to an automatic ownership flip. Companion to subnet-ownership-history above (that's the event log of past flips; this is the current standings). Rolls the periodically-captured subnet_locks snapshot forward using the CURRENT live-queried unlock_rate/maturity_rate — never a hardcoded figure, both are independently governance-adjustable. Served live, no static file. A subnet with no active challengers/owner lock returns an empty leaderboard, not an error. Each row's is_owner names the lock MAP (OwnerLock or DecayingOwnerLock); is_subnet_owner_hotkey says whether the hotkey is the subnet's SubnetOwnerHotkey, published as owner_hotkey, whichever map holds its lock (null when that read is missing).",
    "SubnetConvictionArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-lease",
    "/metagraph/subnets/{netuid}/lease.json",
    "Live subnet-lease state (#6719, part of the subnet-leasing/crowdloan-tracking epic #6717) — whether a subnet is currently under a lease and, if so, its terms, queried from the chain's own SubnetUidToLeaseId/SubnetLeases/AccumulatedLeaseDividends storage maps at request time with 120s KV cache. leased is null (not false) on RPC failure, distinct from a confirmed no-lease (leased:false).",
    "SubnetLeaseArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "crowdloans",
    "/metagraph/crowdloans.json",
    "Live Crowdloan-pallet state (#8696) — every crowdloan the chain has ever opened, with its terms (creator, deposit, cap, min contribution, end block, funds account, target address) and how much it raised, read from the pallet's own NextCrowdloanId/Crowdloans storage at request time with 120s KV cache. Served live, no static file. A crowdloan whose record was dissolved is omitted rather than returned as a null hole, so crowdloan_count can be lower than next_crowdloan_id. If the chain read does not land, crowdloan_count is null and a `degraded` block says so (#9898) — it is never published as 0, which would read as 'every allocated id was dissolved'.",
    "CrowdloansArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "crowdloan-detail",
    "/metagraph/crowdloans/{crowdloan_id}.json",
    "One crowdloan's live state (#8696), read from the Crowdloan pallet's Crowdloans storage map at request time with 120s KV cache. exists is null (not false) on RPC failure, distinct from a confirmed-absent id (exists:false) — an id can be legitimately absent because dissolve removes the record while NextCrowdloanId keeps counting.",
    "CrowdloanDetailArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-lease-history",
    "/metagraph/subnets/{netuid}/lease/history.json",
    "Every SubnetLeaseCreated/SubnetLeaseTerminated event one subnet has had (#6719, part of epic #6717), decoded from the account_events stream #6718 started capturing. Served live from the chain_events lakehouse table, no static file. A subnet that has never been leased returns an empty lease_events array, not an error.",
    "SubnetLeaseHistoryArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "blocks-feed",
    "/metagraph/blocks.json",
    "The recent-block feed (newest first) for the block explorer (#1345), served live from the first-party blocks store tier at /api/v1/blocks; pass ?format=csv to download the filtered block rows as CSV (no static file).",
    "BlocksFeedArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "blocks-summary",
    "/metagraph/blocks/summary.json",
    "Block-production analytics over recent blocks: inter-block time distribution, extrinsic/event throughput, block-author decentralization (concentration over each author's block count), and the spec-version spread — computed live from the blocks store tier at /api/v1/blocks/summary (no static file).",
    "BlocksSummaryArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "block-detail",
    "/metagraph/blocks/{ref}.json",
    "Per-block detail (by numeric block_number or 0x block_hash) for the block explorer (#1345), served live from the first-party blocks store tier at /api/v1/blocks/{ref} (no static file).",
    "BlockDetailArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "block-extrinsics",
    "/metagraph/blocks/{ref}/extrinsics.json",
    "The extrinsics in one block (by numeric block_number or 0x block_hash), in natural order, served live from the first-party extrinsics store tier at /api/v1/blocks/{ref}/extrinsics (no static file).",
    "BlockExtrinsicsArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "block-events",
    "/metagraph/blocks/{ref}/events.json",
    "The account-attributed events in one block (by numeric block_number or 0x block_hash), in natural order, served live at /api/v1/blocks/{ref}/events (no static file). A deliberate subset of /blocks/{ref}/chain-events, which carries the complete pallet-level stream.",
    "BlockEventsArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "export-chain-events",
    "/metagraph/export/chain-events.json",
    "A bounded export of up to 25,000 chain events, newest first. Filter by pallet, event name and exclusive upper block height. Continue on /api/v1/chain-events with the same event filters and next_cursor when present, otherwise next_before.",
    "ChainEventsFeedArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "chain-events-feed",
    "/metagraph/chain-events.json",
    "All-events feed (newest first) from the chain core's events, genesis to head, served live at /api/v1/chain-events; pass ?format=csv to download the page as CSV (no static file). Each page reads one bounded block window below its ceiling, so a short page still carries a continuation. Distinct from the curated account-attributed event stream.",
    "ChainEventsFeedArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "block-chain-events",
    "/metagraph/blocks/{ref}/chain-events.json",
    "Every raw pallet-level event in one block (event_index ascending), served live at /api/v1/blocks/{ref}/chain-events from the chain core's events, genesis to head (no static file). The complete stream the block header's event_count counts; /blocks/{ref}/events is its curated account-attributed subset.",
    "BlockChainEventsArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "chain-events-stats",
    "/metagraph/chain-events/stats.json",
    "Chain-activity aggregate (pallet.method event distribution over the most recent N blocks the chain core holds) from the chain core's events, served live at /api/v1/chain-events/stats (no static file) and consumed by the get_chain_activity MCP tool.",
    "ChainEventsStatsArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "extrinsics-feed",
    "/metagraph/extrinsics.json",
    "The recent-extrinsic feed (newest first) for the block explorer (#1345), served live from the first-party extrinsics store tier at /api/v1/extrinsics; pass ?format=csv to download the filtered extrinsic rows as CSV (no static file).",
    "ExtrinsicsFeedArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "extrinsic-detail",
    "/metagraph/extrinsics/{hash}.json",
    "Per-extrinsic detail (by 0x extrinsic_hash OR the composite <block_number>-<extrinsic_index> id) for the block explorer (#1345/#1848), served live from the first-party extrinsics store tier at /api/v1/extrinsics/{hash} (no static file).",
    "ExtrinsicDetailArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "sudo-calls",
    "/metagraph/sudo.json",
    "The root-origin call table (#4310/2.2): every call the sudo key dispatched, however it was wrapped, and the Sudo pallet's own calls, each row headed by the root call and its own result. Served live from the first-party extrinsics store tier at /api/v1/sudo; pass ?format=csv to download the filtered rows as CSV (no static file).",
    "ExtrinsicsFeedArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "governance-config-changes",
    "/metagraph/governance/config-changes.json",
    "Subtensor's own root-origin hyperparameter/network-config change feed (#4310/2.3, re-scoped from the original Council/Senate framing — subtensor has no such pallet) — the extrinsics feed hardcoded to call_module='AdminUtils'. Served live from the first-party extrinsics store tier at /api/v1/governance/config-changes; pass ?format=csv to download the filtered rows as CSV (no static file).",
    "ExtrinsicsFeedArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "network-capabilities",
    "/metagraph/networks.json",
    "The per-network capability matrix (#8699): for each addressable network, which route families it serves, which it does not, and which are partial. Derived at request time from the router's own mainnet-only predicate — never hand-maintained, because a wrong capability matrix is worse than none: it makes an agent confidently plan a call that 404s. Served live at /api/v1/networks (no static file), and reachable under every network prefix including /api/v1/local/networks, since this is how a caller learns what does 404.",
    "NetworkCapabilitiesArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "runtime-versions",
    "/metagraph/runtime.json",
    "The spec-version transition timeline (#4316/3.1) — the earliest known block at each distinct runtime spec_version, ascending by block_number — computed live from the first-party blocks store tier at /api/v1/runtime (no static file).",
    "RuntimeVersionsArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "runtime-version",
    "/metagraph/runtime/{spec_version}.json",
    "One runtime spec version: the blocks it ran for, reviewed notes with their upstream sources, and its difference from the version before it, compared from each version's stored metadata. Computed live from the first-party chain store at /api/v1/runtime/{spec_version} (no static file).",
    "RuntimeVersionArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "chain-activity",
    "/metagraph/chain/activity.json",
    "Daily network-activity aggregates (extrinsic/event/block counts, success rate, unique signers) over a 7d or 30d window for the block explorer (#1987), computed live from the first-party chain tiers at /api/v1/chain/activity (no static file).",
    "ChainActivityArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "chain-calls",
    "/metagraph/chain/calls.json",
    "Extrinsic call-mix breakdown (count + share per call_module / call_function) over a 7d or 30d window for the block explorer (#1989), computed live from the first-party extrinsics store tier at /api/v1/chain/calls (no static file).",
    "ChainCallsArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "chain-signers",
    "/metagraph/chain/signers.json",
    "Windowed most-active-account leaderboard (signers ranked by tx_count or total_fee_tao, with fees/tips + newest block) over a 7d or 30d window for the block explorer (#1990), computed live from the first-party extrinsics store tier at /api/v1/chain/signers (no static file).",
    "ChainSignersArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "chain-transfers",
    "/metagraph/chain/transfers.json",
    "Network-wide native-TAO transfer analytics over a 7d or 30d window: total Balances.Transfer volume + count, distinct senders/receivers, the top senders and receivers ranked by volume, and the top senders' share of total volume (a concentration signal), computed live from the account_events Transfer feed at /api/v1/chain/transfers (no static file).",
    "ChainTransfersArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "chain-transfers-daily",
    "/metagraph/chain/transfers/daily.json",
    "Native-TAO transfers across the whole chain per UTC day: each day's Balances.Transfer count, volume in TAO (rao summed exactly, read as TAO once) and distinct senders and receivers, one row per day, oldest first, from the chain core's transfer spans (migration 0105) and the account index's blocks at each midnight. ?days= is 1-90 whole UTC days ending yesterday (default 30); today is never a row. A day the chain core holds whole with no transfer is a measured zero row; a day outside its coverage is left out, never zeroed, and coverage_complete is false. coverage_from_block is the lowest block the read answers from and observed_at the newest block it holds whole. With no chain store, or a read that fails, the response is the schema-stable decline: rows empty, every count null, degraded set. Mainnet only: the chain core holds finney's chain alone. Served live at /api/v1/chain/transfers/daily (no static file).",
    "ChainTransfersDailyArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "chain-transfer-pairs",
    "/metagraph/chain/transfer-pairs.json",
    "Network-wide directed native-TAO transfer-pair analytics over a 7d or 30d window: total pairable Balances.Transfer volume + count, unique sender/receiver pairs, returned pair count, top-pair share, and top sender -> receiver pairs ranked by volume or count, computed live from the account_events Transfer feed at /api/v1/chain/transfer-pairs; pass ?format=csv to download the ranked pairs as CSV (no static file).",
    "ChainTransferPairsArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "chain-stake-flow",
    "/metagraph/chain/stake-flow.json",
    "Network-wide cross-subnet capital flow over a 7d or 30d window: every subnet that moved stake in the window ranked by net StakeAdded minus StakeRemoved TAO (subnets with no stake events in the window are excluded), with per-subnet staked/unstaked/net/gross totals + a direction label, a network rollup, and a distribution of the per-subnet net flow, computed live from the account_events stake stream at /api/v1/chain/stake-flow (no static file).",
    "ChainStakeFlowArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "chain-alpha-volume",
    "/metagraph/chain/alpha-volume.json",
    "Network-wide rolling 24h buy/sell alpha-volume leaderboard: every subnet that had StakeAdded (buy) or StakeRemoved (sell) volume in the last 24h ranked by total_volume_tao (subnets with no volume in the window are excluded), each subnet with the same buy/sell/total volume + sentiment scorecard as /api/v1/subnets/{netuid}/volume, plus a network rollup (with its own net/gross sentiment reading) and a distribution of the per-subnet total volume, computed live from the account_events stake stream at /api/v1/chain/alpha-volume (no static file). Fixed 24h window, not OHLC/price data (#2589's trader-feature fence).",
    "ChainAlphaVolumeArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "chain-weights",
    "/metagraph/chain/weights.json",
    "Network-wide validator weight-setting activity over a 7d or 30d window across the subnets with observed weight-setting activity (subnets with no WeightsSet events are absent): each subnet's distinct weight-setting validators, WeightsSet event count, and average updates per validator ranked into a leaderboard, a network rollup with the true distinct setter count (not a per-subnet sum) and total events, and a distribution summary of the per-subnet update intensity (count, mean, min, p25, median, p75, p90, max), computed live from the account_events WeightsSet stream at /api/v1/chain/weights; pass ?format=csv to download the per-subnet leaderboard as CSV (no static file).",
    "ChainWeightsArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "chain-weight-setters",
    "/metagraph/chain/weights/setters.json",
    "Network-wide weight-setter leaderboard over a 7d or 30d window: the individual validators driving consensus across every subnet, each with its total WeightsSet count (summed across every subnet it operates on), its share of the network total, and its first/last set time, ranked into a leaderboard (limit caps the page, default 20, max 100; distinct_setters always reports the true network-wide total). Computed live from the account_events WeightsSet stream at /api/v1/chain/weights/setters. The network-wide companion to /api/v1/subnets/{netuid}/weights/setters; pass ?format=csv to download the leaderboard as CSV (no static file).",
    "ChainWeightSettersArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "chain-serving",
    "/metagraph/chain/serving.json",
    "Network-wide axon-serving announcement activity over a 7d or 30d window across the subnets with observed serving activity (subnets with no AxonServed events are absent): each subnet's AxonServed event count, distinct servers (hotkeys announcing an axon), and average announcements per server ranked into a leaderboard, a network rollup with the true distinct server count (not a per-subnet sum) and total announcements, and a distribution summary of the per-subnet re-announcement intensity (count, mean, min, p25, median, p75, p90, max), computed live from the account_events AxonServed stream at /api/v1/chain/serving; pass ?format=csv to download the per-subnet leaderboard as CSV (no static file).",
    "ChainServingArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "chain-axon-removals",
    "/metagraph/chain/axon-removals.json",
    "Network-wide axon-removal activity over a 7d or 30d window across the subnets with observed removal activity (subnets with no AxonInfoRemoved events are absent): each subnet's AxonInfoRemoved event count, distinct removers (hotkeys removing an announced axon), and average removals per remover ranked into a leaderboard, a network rollup with the true distinct remover count (not a per-subnet sum) and total removals, and a distribution summary of the per-subnet re-teardown intensity (count, mean, min, p25, median, p75, p90, max), read from the account_events AxonInfoRemoved stream at /api/v1/chain/axon-removals — AxonInfoRemoved has never been emitted by the runtime, so an empty leaderboard is marked `degraded` rather than published as a measured zero. The teardown-side companion to the axon-announcement /api/v1/chain/serving and the network-wide companion to /api/v1/subnets/{netuid}/axon-removals; pass ?format=csv to download the per-subnet leaderboard as CSV (no static file).",
    "ChainAxonRemovalsArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "chain-prometheus",
    "/metagraph/chain/prometheus.json",
    "Network-wide Prometheus-endpoint serving activity over a 7d or 30d window across the subnets with observed telemetry activity (subnets with no PrometheusServed events are absent): each subnet's PrometheusServed event count, distinct exporters (hotkeys announcing a Prometheus endpoint), and average announcements per exporter ranked into a leaderboard, a network rollup with the true distinct exporter count (not a per-subnet sum) and total announcements, and a distribution summary of the per-subnet re-announcement intensity (count, mean, min, p25, median, p75, p90, max), read from the account_events PrometheusServed stream at /api/v1/chain/prometheus. A successfully read quiet window returns measured zeros; an unavailable source carries `degraded.reason=unavailable`. The telemetry-endpoint companion to the axon-endpoint /api/v1/chain/serving — which subnets run observability infrastructure; pass ?format=csv to download the per-subnet leaderboard as CSV (no static file).",
    "ChainPrometheusArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "chain-registrations",
    "/metagraph/chain/registrations.json",
    "Network-wide neuron-registration activity over a 7d or 30d window across the subnets with observed registration activity (subnets with no NeuronRegistered events are absent): each subnet's NeuronRegistered event count, distinct registrants (hotkeys), and average registrations per registrant ranked into a leaderboard, a network rollup with the true distinct registrant count (not a per-subnet sum) and total registrations, and a distribution summary of the per-subnet re-registration intensity (count, mean, min, p25, median, p75, p90, max), computed live from the account_events NeuronRegistered stream at /api/v1/chain/registrations. Raw registration demand — the account_events companion to the neuron_daily validator-set churn in /api/v1/chain/turnover (no static file).",
    "ChainRegistrationsArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "chain-deregistrations",
    "/metagraph/chain/deregistrations.json",
    "Network-wide neuron-deregistration activity over a 7d or 30d window across the subnets with observed deregistration activity (subnets with no NeuronDeregistered events are absent): each subnet's NeuronDeregistered event count, distinct deregistered hotkeys, and average deregistrations per hotkey ranked into a leaderboard, a network rollup with the true distinct hotkey count (not a per-subnet sum) and total deregistrations, and a distribution summary of the per-subnet re-deregistration intensity (count, mean, min, p25, median, p75, p90, max), DERIVED from UID reuse in the NeuronRegistered stream by a scheduled projection at /api/v1/chain/deregistrations — NeuronDeregistered has never been emitted by the runtime, so deregistration is read as a registration landing on a (netuid, uid) slot already held by a different hotkey; the payload's `derivation` block states how many window registrations had no observable previous holder, and `degraded` marks an answer nothing derived. Raw deregistration/eviction activity — the exit-side companion to /api/v1/chain/registrations (no static file).",
    "ChainDeregistrationsArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "chain-stake-transfers",
    "/metagraph/chain/stake-transfers.json",
    "Network-wide stake-transfer activity over a 7d or 30d window across the subnets with observed transfer activity (subnets with no StakeTransferred events are absent): each subnet's StakeTransferred event count, distinct senders (coldkeys transferring stake), and average transfers per sender ranked into a leaderboard, a network rollup with the true distinct sender count (not a per-subnet sum) and total transfers, and a distribution summary of the per-subnet transfer intensity (count, mean, min, p25, median, p75, p90, max), computed live from the account_events StakeTransferred stream at /api/v1/chain/stake-transfers. The between-coldkeys companion to the within-account re-delegation churn of /api/v1/chain/stake-moves — transfer_stake relocates staked alpha from one account to another on the same hotkey (origin leg only), so it moves ownership, not net capital; pass ?format=csv to download the per-subnet leaderboard as CSV (no static file).",
    "ChainStakeTransfersArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "chain-stake-moves",
    "/metagraph/chain/stake-moves.json",
    "Network-wide stake-movement (re-delegation) activity over a 7d or 30d window across the subnets with observed movement activity (subnets with no StakeMoved events are absent): each subnet's StakeMoved event count, distinct movers (accounts relocating stake), and average movements per mover ranked into a leaderboard, a network rollup with the true distinct mover count (not a per-subnet sum) and total movements, and a distribution summary of the per-subnet re-move intensity (count, mean, min, p25, median, p75, p90, max), computed live from the account_events StakeMoved stream at /api/v1/chain/stake-moves. The re-delegation-churn companion to the net-capital-flow /api/v1/chain/stake-flow — move_stake relocates stake between hotkeys/subnets without unstaking, so it is churn, not flow; pass ?format=csv to download the per-subnet leaderboard as CSV (no static file).",
    "ChainStakeMovesArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "chain-fees",
    "/metagraph/chain/fees.json",
    "Fee/tip market analytics (daily totals, averages and exact medians over signed extrinsics only, and a top-fee-payer list) over a 7d or 30d window for the block explorer (#1988), computed live from the first-party extrinsics store tier at /api/v1/chain/fees (no static file).",
    "ChainFeesArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "chain-concentration",
    "/metagraph/chain/concentration.json",
    NETWORK_CONCENTRATION_DESCRIPTION,
    "ChainConcentrationArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "chain-concentration-subnets",
    "/metagraph/chain/concentration/subnets.json",
    CHAIN_CONCENTRATION_SUBNETS_DESCRIPTION,
    "ChainConcentrationSubnetsArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "chain-performance",
    "/metagraph/chain/performance.json",
    "Network-wide reward-distribution & score-spread metrics aggregated across all subnets' neurons: reward concentration (Gini, HHI, Nakamoto coefficient, top-percentile shares, entropy) for incentive across all neurons and dividends across validators, plus the p10–p90 spread of the 0–1 trust, consensus, and validator_trust scores, and the subnet_count the snapshot spans — the network-wide reward-flow companion to chain-concentration, computed live from the neurons store at /api/v1/chain/performance (no static file).",
    "ChainPerformanceArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "chain-idle-stake",
    "/metagraph/chain/idle-stake.json",
    NETWORK_IDLE_STAKE_DESCRIPTION,
    "ChainIdleStakeArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "chain-identity-history",
    "/metagraph/chain/identity-history.json",
    `Network-wide recent subnet-identity-change feed (newest first) aggregated across all subnets: the most-recent SubnetIdentitiesV3 changes, each carrying the netuid it belongs to plus the same tracked identity fields as the per-subnet identity-history route, capped to a ?limit (default ${CHAIN_IDENTITY_HISTORY_LIMIT_DEFAULT}, max ${CHAIN_IDENTITY_HISTORY_LIMIT_MAX}) and reporting the distinct subnet_count the feed spans, computed from the frozen lakehouse export of subnet_identity_history at /api/v1/chain/identity-history (no static file).`,
    "ChainIdentityHistoryArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "self-health",
    "/metagraph/self-health.json",
    "metagraphed's OWN uptime: a verdict scoped strictly to our own components (api / site / publish) plus each one's trailing-90-day daily uptime ratios and latest probe state, served from the self_health_daily lakehouse rollup at /api/v1/self-health (no static file). Days with no probe rows are ABSENT, never zero-filled -- a gap means we weren't measuring, not that we were down. Never mixes in third-party subnet-surface health, which is what /api/v1/health covers. The per-component current_ok/http_status/latency_ms/checked_at/note fields are NULL for now, and null here means UNMEASURED, not down: the per-check ticks were written by the indexer box's self-health poller, the box is decommissioned, and only the daily rollup survived it. Synthesizing a current reading from the last frozen tick would state a probe we did not take.",
    "SelfHealthArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "chain-yield",
    "/metagraph/chain/yield.json",
    "Network-wide emission-yield (return rate) aggregated across all subnets' neurons: the aggregate network return (total emission / total stake), the same split by validator vs miner role, and the count/mean/median/min/max plus p10–p90 spread of the per-neuron emission/stake return, and the subnet_count the snapshot spans — the return-rate companion to chain-performance, computed live from the neurons store at /api/v1/chain/yield (no static file).",
    "ChainYieldArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "chain-turnover",
    "/metagraph/chain/turnover.json",
    "Network-wide validator-set turnover (churn) across all subnets between a window's start and end neuron_daily snapshots: each subnet's validators entered, exited, Jaccard retention, and a 0-100 stability score ranked into a leaderboard, a network rollup over the union of every subnet's validator hotkeys, and a distribution summary of the per-subnet stability scores (count, mean, min, p25, median, p75, p90, max), computed live from the neuron_daily rollup at /api/v1/chain/turnover; pass ?format=csv to download the per-subnet leaderboard as CSV (no static file).",
    "ChainTurnoverArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "subnet-uptime",
    "/metagraph/subnets/{netuid}/uptime.json",
    "Long-term daily uptime history per operational surface for one subnet (90d/1y window), served live from the surface_uptime_daily rollup (no static file).",
    "UptimeArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "global-incidents",
    "/metagraph/incidents.json",
    "Recent cross-subnet downtime incidents reconstructed from probe history over a 7d or 30d window, served live at /api/v1/incidents (no static file).",
    "GlobalIncidentsArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "registry-leaderboards",
    "/metagraph/registry/leaderboards.json",
    "Registry leaderboards — operational (healthiest, fastest-rpc, most-complete, most-enriched, fastest-growing, most-reliable) and economic opportunity (open-slots, cheapest-registration, highest-emission, validator-headroom, biggest-alpha-gain-1d, biggest-alpha-gain-7d) — computed live from the store + registry projections + the economics tier at /api/v1/registry/leaderboards (no static file).",
    "RegistryLeaderboardsArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "compare",
    "/metagraph/compare.json",
    "Cross-subnet comparison — registry structure (completeness + surface counts), the live economics tier, and the live per-subnet health rollup placed side by side for the requested netuids in requested order — computed live from registry projections + the economics tier + the store at /api/v1/compare (no static file).",
    "CompareArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "compare-validators",
    "/metagraph/compare/validators.json",
    "Several validators placed side by side in requested order: take, nominator count, identity, emission, trust and optional single-subnet membership evidence. Total stake and APY come from each validator's own pools in the stake state. Computed live at /api/v1/compare/validators (no static file). Mirrors the compare_validators MCP tool.",
    "CompareValidatorsArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "domains",
    "/metagraph/domains.json",
    "Per-domain rollup overview (#6749): every domain/capability tag in the existing 14-tag taxonomy (src/domain-tags.ts), each with its member subnet count, total stake, total emission share (a sum of legacy artifact-normalized moving-price shares), and within-domain emission concentration — computed live from the subnets index + economics tier at /api/v1/domains (no static file). The aggregation layer over ?domain=, not a new taxonomy. " +
      LEGACY_EMISSION_SHARE_DESCRIPTION,
    "DomainsArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "domain-summary",
    "/metagraph/domains/{tag}/summary.json",
    "One domain/capability tag's own rollup: member subnet count, total stake, total emission share (a sum of legacy artifact-normalized moving-price shares), and within-domain emission concentration — computed live from the subnets index + economics tier at /api/v1/domains/{tag}/summary (no static file). Single-tag drill-down from /api/v1/domains. " +
      LEGACY_EMISSION_SHARE_DESCRIPTION,
    "DomainSummaryArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "rpc-usage",
    "/metagraph/rpc/usage.json",
    "RPC reverse-proxy usage analytics (request volume, latency p50/p95, failover + error rate, cache-hit rate, per-endpoint distribution, and bounded time buckets) over a 7d/30d window, computed live from the rpc_proxy_events telemetry at /api/v1/rpc/usage (no static file).",
    "RpcUsageArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "rpc-endpoints",
    "/metagraph/rpc-endpoints.json",
    "Bittensor base-layer RPC endpoint registry and probe status.",
    "RpcEndpointsArtifact",
  ),
  artifact(
    "rpc-pools",
    "/metagraph/rpc/pools.json",
    "Endpoint pool scoring for future read-only RPC routing.",
    "RpcPoolsArtifact",
  ),
  artifact(
    "endpoint-pools",
    "/metagraph/endpoint-pools.json",
    "Generalized endpoint pool scoring for future read-only routing.",
    "EndpointPoolsArtifact",
  ),
  artifact(
    "endpoint-incidents",
    "/metagraph/endpoint-incidents.json",
    "Probe-derived endpoint incident summary and active endpoint failures.",
    "EndpointIncidentsArtifact",
  ),
  artifact(
    "operational-surfaces",
    "/metagraph/operational-surfaces.json",
    "Operational surfaces (RPC/WSS/subnet-api/SSE/data-artifact) probed live by the cron health prober; input list for the 15-minute scheduled prober.",
    "OperationalSurfacesArtifact",
  ),
  artifact(
    "agent-catalog",
    "/metagraph/agent-catalog.json",
    "Compact index of subnets exposing callable services (subnet-api/openapi/sse/data-artifact) — the machine-readable 'which subnet does X + how to call it' index for AI agents.",
    "AgentCatalogArtifact",
  ),
  artifact(
    "agent-catalog-subnet",
    "/metagraph/agent-catalog/{netuid}.json",
    "Per-subnet agent capability catalog: each callable service with its base URL, auth, machine-readable schema, and live-build health/eligibility.",
    "AgentCatalogSubnetArtifact",
  ),
  artifact(
    "schema-drift",
    "/metagraph/schema-drift.json",
    "OpenAPI schema snapshot/drift status.",
    "SchemaDriftArtifact",
  ),
  artifact(
    "schema-index",
    "/metagraph/schemas/index.json",
    "Index of captured machine-readable schemas.",
    "SchemaIndexArtifact",
  ),
  artifact(
    "schema-snapshot",
    "/metagraph/schemas/{surface_id}.json",
    "Captured machine-readable OpenAPI/Swagger schema snapshot detail.",
    "JsonObject",
  ),
  artifact(
    "adapter",
    "/metagraph/adapters/{slug}.json",
    "Adapter-backed public metrics by subnet slug.",
    "AdapterArtifact",
  ),
  artifact(
    "r2-manifest",
    "/metagraph/r2-manifest.json",
    "R2 upload manifest for generated artifact history.",
    "R2ManifestArtifact",
  ),
  artifact(
    "review-curation",
    "/metagraph/review/curation.json",
    "Maintainer curation and adapter candidate report.",
    "ReviewCurationArtifact",
  ),
  artifact(
    "review-gap-priorities",
    "/metagraph/review/gap-priorities.json",
    "Subnet interface gap priorities.",
    "ReviewGapPrioritiesArtifact",
  ),
  artifact(
    "subnet-gaps",
    "/metagraph/review/gaps/{netuid}.json",
    "Interface gap priorities and enrichment queue for one subnet.",
    "SubnetGapsArtifact",
  ),
  artifact(
    "review-profile-completeness",
    "/metagraph/review/profile-completeness.json",
    "Profile completeness and contributor targeting report.",
    "ReviewProfileCompletenessArtifact",
  ),
  artifact(
    "review-adapter-candidates",
    "/metagraph/review/adapter-candidates.json",
    "Subnets worth deeper adapter work.",
    "ReviewAdapterCandidatesArtifact",
  ),
  artifact(
    "review-enrichment-queue",
    "/metagraph/review/enrichment-queue.json",
    "Prioritized all-subnet enrichment work queue for contributor-safe registry improvements.",
    "ReviewEnrichmentQueueArtifact",
  ),
  artifact(
    "review-enrichment-evidence",
    "/metagraph/review/enrichment-evidence.json",
    "Detailed candidate evidence by missing or contributor-target surface kind for enrichment work.",
    "ReviewEnrichmentEvidenceArtifact",
  ),
  artifact(
    "review-enrichment-targets",
    "/metagraph/review/enrichment-targets.json",
    "Contributor-oriented enrichment target pack grouped by submission kind, review route, and evidence action.",
    "ReviewEnrichmentTargetsArtifact",
  ),
  artifact(
    "review-attribution-candidates",
    "/metagraph/review/attribution-candidates.json",
    "The attribution sweep's REVIEW QUEUE (#11227). src/attribution-sweep.ts looks at what each subnet publishes and records ss58 strings it finds; #10818 fixed that lane so it actually fetches sources, and the table it writes had no reader at all -- a candidate nobody can see is the same as no candidate. EVERY ROW IS A LEAD, NEVER AN ATTRIBUTION. An address appearing in the text of a page a subnet published does not make the address theirs: the common false positive is a hotkey belonging to a validator, appearing inside an API response that validator publishes -- somebody else's key, on their own page. Clearing docs/nametag-evidence-bar.md -- a public source tying THIS address to THIS entity -- is a human judgement, and this surface exists to put candidates in front of one rather than to skip it. source_url rides on every candidate because the review IS opening it. THE LISTING RULE IS RE-DERIVED AT READ TIME, over the table rather than trusted from the writer: a source yielding more than listing_address_cap distinct addresses is a metagraph dump or a holder list, and every address on it belongs to somebody else. The sweep enforces that cap when a row is WRITTEN, but rows outlive rules -- measured 2026-08-15 the table held 4,913 rows from 87 sources, of which 25 pre-cap sources (/allHolders, /api/miners, /snap/metagraph and their kin) accounted for 4,751 -- and the cap is an explicitly revisable judgement, so deriving it here moves the whole history when it moves. Applying it leaves 162 rows across 49 subnets from 62 sources. THE SUPPRESSION IS PUBLISHED, never silent: suppressed_count, suppressed_source_count and listing_address_cap ride on every response, so a filter a caller cannot see is not a filter they cannot check -- and if the suppressed share stops falling, the sweep's fan-out needs narrowing before a human is asked to read the result. COUNTS ARE UNBOUNDED AND THE LIST IS BOUNDED: reviewable_count is measured over the whole table beside a ?limit=-trimmed candidates array, so counting the array can never be mistaken for the population. ?netuid= narrows to one subnet; ?limit= defaults to 200 (max 500) because the whole queue in one fetch is what a reviewer wants. An EMPTY queue is a measurement -- every candidate adjudicated, every source a listing, or a subnet nobody has swept -- and only a failed read carries degraded.reason: unavailable. Mainnet-only: the sweep reads the registry's surfaces, and the registry is mainnet's.",
    "AttributionCandidatesReviewArtifact",
    COMPUTED_LIVE,
  ),
  artifact(
    "review-decisions",
    "/metagraph/review/maintainer-decisions.json",
    "Public-safe maintainer review decision ledger.",
    "ReviewDecisionsArtifact",
  ),
  artifact(
    "build-summary",
    "/metagraph/build-summary.json",
    "Generated build summary.",
    "BuildSummaryArtifact",
  ),
];

// The ids of every live-computed artifact, DERIVED from the entries above rather
// than restated anywhere. Consumers (scripts/validate-schemas.ts) ask this
// instead of keeping their own copy, so an id renamed on its entry can never
// leave a stale orphan behind in a second list.
const COMPUTED_ARTIFACT_IDS: ReadonlySet<string> = new Set(
  PUBLIC_ARTIFACTS.filter((entry) => entry.computed).map((entry) => entry.id),
);

// True when `artifactId` names an artifact whose route is computed live and
// writes no file on disk — so the build must not expect one for it.
export function isComputedArtifact(artifactId: string): boolean {
  return COMPUTED_ARTIFACT_IDS.has(artifactId);
}

export const API_ROUTES = [
  route(
    "api-index",
    "GET",
    "/api/v1",
    "/metagraph/api-index.json",
    "List backend API routes and response envelope metadata.",
    "standard",
    ["contracts"],
  ),
  route(
    "subnets",
    "GET",
    "/api/v1/subnets",
    "/metagraph/subnets.json",
    "List active Finney subnets. The screening fields ride the `fields=` projection: `gpu_required`/`min_vram_gb` are the MINER hardware floor from the subnet's own min_compute.yml (four-valued -- `required`, `not-required`, `declared-inconsistently`, and null for the subnets whose repo publishes no readable file -- a null is NOT a no), and `also_on` names the testnet twin. The whole declaration, both roles and the commit it was read at, is the `compute_requirements` section on /subnets/{netuid}/overview.",
    "standard",
    ["subnets"],
    csvListQuery("subnets"),
  ),
  route(
    "subnet-detail",
    "GET",
    "/api/v1/subnets/{netuid}",
    "/metagraph/subnets/{netuid}.json",
    "Fetch per-subnet detail.",
    "standard",
    ["subnets"],
    [],
    [{ name: "netuid", schema: { type: "integer", minimum: 0 } }],
  ),
  route(
    "profiles",
    "GET",
    "/api/v1/profiles",
    "/metagraph/profiles.json",
    "List public-safe subnet profiles and completeness scores.",
    "standard",
    ["profiles", "subnets"],
    csvListQuery("profiles"),
  ),
  route(
    "subnet-profile",
    "GET",
    "/api/v1/subnets/{netuid}/profile",
    "/metagraph/profiles/{netuid}.json",
    "Fetch public-safe profile detail for one subnet.",
    "standard",
    ["profiles", "subnets"],
    [],
    [{ name: "netuid", schema: { type: "integer", minimum: 0 } }],
  ),
  route(
    "subnet-overview",
    "GET",
    "/api/v1/subnets/{netuid}/overview",
    "/metagraph/overview/{netuid}.json",
    "Fetch a composed overview (profile + health + curation + gaps + counts) for one subnet.",
    "standard",
    ["subnets", "profiles", "health"],
    [],
    [{ name: "netuid", schema: { type: "integer", minimum: 0 } }],
  ),
  route(
    "agent-catalog",
    "GET",
    "/api/v1/agent-catalog",
    "/metagraph/agent-catalog.json",
    "List subnets exposing callable services for AI agents (compact capability index).",
    "standard",
    ["agents", "subnets"],
    listQuery("agent-catalog"),
  ),
  route(
    "agent-catalog-subnet",
    "GET",
    "/api/v1/agent-catalog/{netuid}",
    "/metagraph/agent-catalog/{netuid}.json",
    "Fetch the callable-services catalog for one subnet (each service with its schema + health).",
    "standard",
    ["agents", "subnets"],
    [],
    [{ name: "netuid", schema: { type: "integer", minimum: 0 } }],
  ),
  route(
    "surfaces",
    "GET",
    "/api/v1/surfaces",
    "/metagraph/surfaces.json",
    "List curated public surfaces.",
    "standard",
    ["surfaces"],
    csvListQuery("curated-surfaces"),
  ),
  route(
    "subnet-surfaces",
    "GET",
    "/api/v1/subnets/{netuid}/surfaces",
    "/metagraph/surfaces/{netuid}.json",
    "List curated public surfaces for one subnet.",
    "standard",
    ["surfaces", "subnets"],
    csvListQuery("curated-surfaces", { exclude: ["netuid"] }),
    [{ name: "netuid", schema: { type: "integer", minimum: 0 } }],
  ),
  route(
    "endpoints",
    "GET",
    "/api/v1/endpoints",
    "/metagraph/endpoints.json",
    "List generalized endpoint resources and monitored public surfaces.",
    "short",
    ["endpoints"],
    csvListQuery("endpoints"),
  ),
  route(
    "subnet-endpoints",
    "GET",
    "/api/v1/subnets/{netuid}/endpoints",
    "/metagraph/endpoints/{netuid}.json",
    "List generalized endpoint resources for one subnet.",
    "short",
    ["endpoints", "subnets"],
    csvListQuery("endpoints", { exclude: ["netuid"] }),
    [{ name: "netuid", schema: { type: "integer", minimum: 0 } }],
  ),
  route(
    "candidates",
    "GET",
    "/api/v1/candidates",
    "/metagraph/candidates.json",
    "List unpromoted candidate surfaces.",
    "standard",
    ["candidates"],
    csvListQuery("candidates"),
  ),
  route(
    "subnet-candidates",
    "GET",
    "/api/v1/subnets/{netuid}/candidates",
    "/metagraph/candidates/{netuid}.json",
    "List unpromoted candidate surfaces for one subnet.",
    "standard",
    ["candidates", "subnets"],
    csvListQuery("candidates", { exclude: ["netuid"] }),
    [{ name: "netuid", schema: { type: "integer", minimum: 0 } }],
  ),
  route(
    "providers",
    "GET",
    "/api/v1/providers",
    "/metagraph/providers.json",
    "List providers and sources.",
    "standard",
    ["providers"],
    csvListQuery("providers"),
  ),
  route(
    "provider-detail",
    "GET",
    "/api/v1/providers/{slug}",
    "/metagraph/providers/{slug}.json",
    "Fetch per-provider detail.",
    "standard",
    ["providers"],
    [],
    [{ name: "slug", schema: { type: "string", pattern: "^[a-z0-9-]+$" } }],
  ),
  route(
    "provider-endpoints",
    "GET",
    "/api/v1/providers/{slug}/endpoints",
    "/metagraph/providers/{slug}/endpoints.json",
    "List endpoint resources for one provider or operator.",
    "short",
    ["providers", "endpoints"],
    csvListQuery("endpoints", { exclude: ["provider"] }),
    [{ name: "slug", schema: { type: "string", pattern: "^[a-z0-9-]+$" } }],
  ),
  route(
    "coverage",
    "GET",
    "/api/v1/coverage",
    "/metagraph/coverage.json",
    "Fetch registry coverage summary.",
    "standard",
    ["registry"],
  ),
  route(
    "coverage-depth",
    "GET",
    "/api/v1/coverage-depth",
    "/metagraph/coverage-depth.json",
    "Fetch the machine-usable coverage depth scorecard and ranked enrichment queue.",
    "standard",
    ["registry", "review", "api-dx"],
    csvListQuery("coverage-depth"),
  ),
  route(
    "economics",
    "GET",
    "/api/v1/economics",
    "/metagraph/economics.json",
    "List per-subnet validator and economic metrics (counts, stake, registration cost, alpha price, alpha market-cap proxy, alpha FDV proxy, emission share, and registration block height). Default order is the legacy price share descending. " +
      LEGACY_EMISSION_SHARE_DESCRIPTION +
      " From runtime 509, `credited_flow` gives exact net, unmatured and credited rao per active non-root subnet. `chain_state.flow_params` gives the effective runtime settings when captured." +
      " Filter by netuid/registration_allowed, search by name/slug, and sort with `sort=<field>&order=asc|desc` — the two are separate parameters (e.g. `?sort=alpha_market_cap_tao&order=desc` or `?sort=block&order=asc`), NOT a combined `field:desc` token. Per-subnet recipient-class economics (who the emission actually goes to -- validators, miners, the burn sink, in alpha and derived USD per day) are NOT here: /subnets/{netuid}/emission-split/history measures that split per day; never reconstruct it from an assumed constant. Registry screening signals (repo health via github_commits_weekly/github_last_push_at, testnet lineage via also_on, the declared miner hardware floor via gpu_required/min_vram_gb) are also NOT here: /api/v1/subnets serves them in bulk behind its fields= projection, e.g. ?fields=netuid,github_commits_weekly,also_on,gpu_required.",
    "standard",
    ["subnets"],
    csvListQuery("economics"),
  ),
  // --- The AI-native layer (ADR 0003), registered by #9092 -----------------
  route(
    "ask",
    "POST",
    "/api/v1/ask",
    "/metagraph/ai/ask.json",
    'Ask a natural-language question about the registry and get a grounded answer with citations. POST a JSON body `{ question }`; the answer carries inline [n] markers resolved by `citations`, each naming the surface it came from, so every claim is traceable to a registered surface rather than to the model. Use this when the question is exploratory ("which subnets expose a public inference API?"); use /api/v1/search/semantic when you want the ranked matches themselves rather than prose. Mirrored by the `ask` MCP tool. Served live (no static file); 503 ai_unavailable where no AI binding is configured.',
    "short",
    ["search"],
    [],
    [],
    "AskRequest",
  ),
  // The route halves of the three #9967 artifacts above.
  route(
    "webhook-subscription",
    "GET",
    "/api/v1/webhooks/subscriptions/{id}",
    "/metagraph/webhooks/subscriptions/{id}.json",
    "Read back one webhook subscription and its recent delivery outcomes. `delivery.status` is the one field to branch on: `ok` means nothing is outstanding, `retrying` means the queue has the event and will try again (not a loss), and `dead_letter` means an event will never arrive. `last_failure` carries the reason, the HTTP `status_code`, the attempt count and the next scheduled attempt, which is what a subscriber debugging a missed event actually needs. The id is a UUID v4 returned once at creation -- there is no listing route, and an id that was not kept cannot be recovered. Mirrored by the `get_webhook_subscription` MCP tool. Served live (no static file).",
    "short",
    ["webhooks"],
    [],
    [{ name: "id", schema: { type: "string", format: "uuid" } }],
  ),
  route(
    "alert-trigger",
    "GET",
    "/api/v1/alerts/triggers/{id}",
    "/metagraph/alerts/triggers/{id}.json",
    "Read back one alert trigger: what it watches (`table_filter` plus the four narrowing fields `netuid`, `event_kind`, `account`, `min_amount_tao` -- all nullable, so a trigger that sets none of them matches every event on its table), where it delivers (`channel`, `destination`), whether it is `active`, and its firing record. `last_matched_at` is null until the trigger has fired once, which is NOT the same as `match_count: 0` -- a trigger created and immediately disabled shows the latter too. Requires the owner token issued at creation; it is not recoverable if lost. Mirrored by the `get_alert_trigger` MCP tool. Served live (no static file).",
    "short",
    ["alerts"],
    [],
    [{ name: "id", schema: { type: "string" } }],
  ),
  route(
    "search-semantic",
    "GET",
    "/api/v1/search/semantic",
    "/metagraph/ai/search-semantic.json",
    "Search the registry by MEANING rather than by keyword: ?q= is embedded and ranked by cosine similarity, so it finds surfaces whose text never contains your terms. The complement to /api/v1/search, which is lexical -- reach for that one when you know the exact name. Each result carries its score, type, netuid/slug, title/subtitle, URL, categories, and service kinds; `model` names the embedding model. ?limit caps the list. Mirrored by the `semantic_search` MCP tool. Served live (no static file); 503 ai_unavailable where no AI binding is configured.",
    "short",
    ["search"],
    [],
    [],
  ),
  route(
    "surface-verify",
    "GET",
    "/api/v1/surfaces/{surface_id}/verify",
    "/metagraph/surfaces/{surface_id}/verify.json",
    "Probe ONE registered surface right now and report whether it is actually callable. Catalog-resolved, not arbitrary URL fetching: name a surface the registry knows and the Worker probes the URL it has on file, echoing the resolved identity (surface_key, netuid, kind, url, provider, auth_required) beside the verdict (status, classification, callable) and its evidence (latency_ms, status_code, error). `from_cache` says whether this was a fresh probe. Use it as the last step before integrating, after list_subnet_apis/get_api_schema. Mirrored by the `verify_integration` MCP tool. Served live (no static file); 404 surface_not_found when no catalogued surface matches; 422 surface_not_verifiable when GET /api/v1/surfaces lists the id but it is not a probe-enabled operational surface (a docs, website or repo kind, or a callable kind missing from the operational catalog).",
    "short",
    ["surfaces"],
    [],
    [{ name: "surface_id", schema: { type: "string" } }],
  ),
  route(
    "emission-pipeline",
    "GET",
    "/api/v1/chain/emission-pipeline",
    "/metagraph/chain/emission-pipeline.json",
    "Fetch the Finney emission pipeline decomposed per subnet (#8744): stage 1's price share, MinerBurned, the gate input (equal to the price share since Finney 506), the post-Hill-gate share, SubnetEmissionEnabled, the reconstructed final share of block emission, the gate's give-or-take (`gate_delta`), `distance_to_bar` measured against the gate input, and the TAO split -- `tao_in_emission` (pool liquidity injection) vs `excess_tao` (chain buys), their `tao_total`, and `liquidity_fraction`. Plus the network aggregate and the issuance-derived block emission. From runtime 509, `credited_flow` reports exact net, unmatured and credited rao with flow rank. `chain_state.flow_params` reports the effective flow settings when available. `emission_gate` carries the pinned runtime inspection when captured, with exact prices, maturity inputs in rao, both multipliers, flow rank and final weight. The runtime's `final_weight` is distinct from the reconstructed `final_share`. `field_sources` gives each field its kind (measured|reconstructed) and, for measurements, the storage item or runtime method behind it; every value is pinned to `chain_state.block`; and the aggregate and individual share checks are evaluated on the rows being served, so `verification.verified: false` means the response is not defensible and must not be used. `emission_enabled` is published rather than inferred because a deeply gated ENABLED subnet and a disabled one both read `final_share: 0`. The two TAO channels are point samples at that block -- measured across 14 consecutive blocks they move a few rao and `liquidity_fraction` varies by ~1e-5, so no rollup exists or is needed. ?netuid filters the subnet list and deliberately leaves the aggregate network-wide. Served live (no static file); 503 when the capture carries no pinned block, because an unverifiable decomposition is worse than none.",
    "short",
    ["subnets", "analytics"],
    {
      parameters: [
        { name: "netuid", schema: parameterSchema(netuidSchema()) },
        {
          name: "sort",
          schema: parameterSchema(enumSchema(EMISSION_PIPELINE_SORT_FIELDS)),
        },
        { name: "order", schema: parameterSchema(orderSchema()) },
        {
          name: "limit",
          schema: {
            type: "integer",
            minimum: 1,
            maximum: EMISSION_PIPELINE_LIMIT_MAX,
          },
        },
        { name: "fields", schema: fieldListSchema },
      ],
    },
    [],
  ),
  route(
    "chain-tokenomics",
    "GET",
    "/api/v1/chain/tokenomics",
    "/metagraph/chain/tokenomics.json",
    "Fetch TAO's supply, emission and halving schedule. TAO's supply, emission and halving schedule at one block, served live at /api/v1/chain/tokenomics (no static file). total_issuance_tao is SubtensorModule.TotalIssuance against the 21,000,000 TAO the halving curve approaches; halvings, block_emission_tao and daily_emission_tao are derived from issuance by the runtime's own rule (never the stale BlockEmission storage item, which still reads 1 TAO). schedule lists halving 0 through 8 with the issuance each begins at, 21M x (1 - 2^-n), and its emission. next_halving gives the TAO still to issue and earliest_at, the date if every 12-second block issued the current emission: recycled TAO leaves the issuance, so the halving comes no earlier and usually later. tao_removal reports the current mode and cumulative amounts burned and recycled since runtime 508. It also reports exact previous-block burn and recycling amounts and the signed issuance difference frozen at migration, in rao. Earlier burns stay counted in issuance after a switch to recycle mode. holdings reports subnet and root reserves and the remaining issuance. outside_reserves_tao includes counted burns and any opening ledger gap, so it cannot establish account balances. holdings is null when the reserve split is unavailable. Returns 503 when the capture carries no block or total issuance.",
    "short",
    ["chain", "analytics"],
    [],
    [],
  ),
  route(
    "deregistration-ranking",
    "GET",
    "/api/v1/chain/deregistration-ranking",
    "/metagraph/chain/deregistration-ranking.json",
    "Fetch the order in which the chain would deregister subnets to make room for a new registration (#10285) — 'how close is this subnet to being pruned', answered with the pallet's own rule rather than a proxy for it. `Subtensor::get_network_to_prune()` skips root, skips every subnet still inside `NetworkRegisteredAt + NetworkImmunityPeriod`, compares `get_moving_alpha_price`, and breaks a tie on the EARLIER registration. TWO THINGS MAKE THIS NOT A PRICE SORT. First, immunity: measured at block 8,808,300, sixteen of 128 subnets were inside their window, and a price-only order puts netuid 86 at position one — it reads a moving price of exactly 0 but cannot be deregistered at all, while the chain's answer is netuid 70. Second, `get_moving_alpha_price` substitutes a FLAT 1.0 for a Stable subnet (`SubnetMechanism` 0) instead of reading `SubnetMovingPrice`, which moves it from the top of a price order to near the bottom; every mainnet subnet reads mechanism 1 today, so the clause is invisible until one sudo call makes it decisive. `ranked` holds only prunable subnets, rank 1 first. `immune` holds the protected ones ordered by how soon protection lapses — the order in which they join the ranking — carrying `immune_until_block` and `blocks_until_prunable`; ordering them by price would imply a pruning position they do not have. Each entry publishes `comparison_price` (what the pallet compares) beside `moving_price` (the raw read), so the Stable substitution is visible. Served live (no static file); 503 when the capture carries no pinned block or no immunity period, because an ordering computed without the immunity window is not an approximation — it is a different ordering that looks the same and would be believed.",
    "short",
    ["subnets", "analytics"],
    [],
    [],
  ),
  route(
    "economics-trends",
    "GET",
    "/api/v1/economics/trends",
    "/metagraph/economics/trends.json",
    "Fetch the network-wide economics time series (#1307): per UTC day across all subnets — total stake, stake-weighted + median alpha price, total validator/miner counts, and mean emission share — aggregated live from the daily subnet_snapshots rollup. `mean_emission_share` averages the legacy snapshot values. " +
      LEGACY_EMISSION_SHARE_DESCRIPTION +
      " The rollup is the same source the per-subnet /trajectory reads. ?window=7d|30d|90d|1y|all (default 30d). Pass ?format=csv to download the per-day series as CSV. Served live (no static file); day_count:0 / days:[] when the rollup is cold.",
    "short",
    ["subnets", "analytics"],
    csvRouteQuery([]),
    [],
  ),
  route(
    "registry-summary",
    "GET",
    "/api/v1/registry/summary",
    "/metagraph/registry-summary.json",
    "Fetch the registry-wide summary (completeness, top subnets, level counts, latest changes).",
    "standard",
    ["registry"],
  ),
  route(
    "lineage",
    "GET",
    "/api/v1/lineage",
    "/metagraph/lineage.json",
    "Fetch maintainer-approved cross-network subnet lineage (graduated subnets + the deploying-soon testnet pipeline).",
    "standard",
    ["registry", "multi-network"],
  ),
  route(
    "fixtures",
    "GET",
    "/api/v1/fixtures",
    "/metagraph/fixtures.json",
    "Fetch the index of captured live request/response fixtures (which surfaces carry a sanitized sample). Fetch one with GET /api/v1/fixtures/{surface_id}, get_fixture, or GET /metagraph/fixtures/{surface_id}.json.",
    "standard",
    ["registry", "api-dx"],
    listQuery("fixtures"),
  ),
  route(
    "fixture-detail",
    "GET",
    "/api/v1/fixtures/{surface_id}",
    "/metagraph/fixtures/{surface_id}.json",
    "Fetch one captured, sanitized live request/response fixture by surface id.",
    "standard",
    ["registry", "api-dx"],
    [],
    [
      {
        name: "surface_id",
        schema: {
          type: "string",
          pattern: "^[A-Za-z0-9][A-Za-z0-9:._-]*$",
        },
      },
    ],
  ),
  route(
    "agent-resources",
    "GET",
    "/api/v1/agent-resources",
    "/metagraph/agent-resources.json",
    "Fetch the AI-resources index: the copyable agent (/agent.md), the MCP server + its tools, the skill, llms.txt, OpenAPI, and the agent-facing APIs.",
    "standard",
    ["api-dx"],
  ),
  route(
    "curation",
    "GET",
    "/api/v1/curation",
    "/metagraph/curation.json",
    "Fetch curation states by subnet.",
    "standard",
    ["registry"],
    listQuery("curation"),
  ),
  route(
    "gaps",
    "GET",
    "/api/v1/gaps",
    "/metagraph/gaps.json",
    "Fetch interface gap report.",
    "standard",
    ["registry"],
    listQuery("gaps"),
  ),
  route(
    "review-gaps",
    "GET",
    "/api/v1/review/gaps",
    "/metagraph/review/gap-priorities.json",
    "Fetch contributor-targeted subnet gap priorities.",
    "standard",
    ["registry", "review"],
    csvListQuery("review-gap-priorities"),
  ),
  route(
    "subnet-gaps",
    "GET",
    "/api/v1/subnets/{netuid}/gaps",
    "/metagraph/review/gaps/{netuid}.json",
    "Fetch interface gap priorities and enrichment queue for one subnet.",
    "standard",
    ["registry", "review", "subnets"],
    csvListQuery("review-gap-priorities", { exclude: ["netuid"] }),
    [{ name: "netuid", schema: { type: "integer", minimum: 0 } }],
  ),
  route(
    "review-profile-completeness",
    "GET",
    "/api/v1/review/profile-completeness",
    "/metagraph/review/profile-completeness.json",
    "Fetch profile completeness gaps for contributor targeting.",
    "standard",
    ["registry", "review", "profiles"],
    csvListQuery("profile-completeness"),
  ),
  route(
    "review-adapter-candidates",
    "GET",
    "/api/v1/review/adapter-candidates",
    "/metagraph/review/adapter-candidates.json",
    "Fetch subnets worth deeper adapter work.",
    "standard",
    ["adapters", "review"],
    csvListQuery("adapter-candidates"),
  ),
  route(
    "review-enrichment-queue",
    "GET",
    "/api/v1/review/enrichment-queue",
    "/metagraph/review/enrichment-queue.json",
    "Fetch the prioritized all-subnet enrichment queue.",
    "standard",
    ["registry", "review", "profiles"],
    csvListQuery("enrichment-queue"),
  ),
  route(
    "review-enrichment-evidence",
    "GET",
    "/api/v1/review/enrichment-evidence",
    "/metagraph/review/enrichment-evidence.json",
    "Fetch detailed candidate evidence behind the enrichment queue.",
    "standard",
    ["registry", "review", "profiles"],
    listQuery("enrichment-evidence"),
  ),
  route(
    "review-enrichment-targets",
    "GET",
    "/api/v1/review/enrichment-targets",
    "/metagraph/review/enrichment-targets.json",
    "Fetch contributor-ready enrichment targets grouped by missing surface kind and review route.",
    "standard",
    ["registry", "review", "profiles"],
    listQuery("enrichment-targets"),
  ),
  route(
    "review-attribution-candidates",
    "GET",
    "/api/v1/review/attribution-candidates",
    "/metagraph/review/attribution-candidates.json",
    "Fetch the attribution sweep's review queue. The attribution sweep's REVIEW QUEUE (#11227). src/attribution-sweep.ts looks at what each subnet publishes and records ss58 strings it finds; #10818 fixed that lane so it actually fetches sources, and the table it writes had no reader at all -- a candidate nobody can see is the same as no candidate. EVERY ROW IS A LEAD, NEVER AN ATTRIBUTION. An address appearing in the text of a page a subnet published does not make the address theirs: the common false positive is a hotkey belonging to a validator, appearing inside an API response that validator publishes -- somebody else's key, on their own page. Clearing docs/nametag-evidence-bar.md -- a public source tying THIS address to THIS entity -- is a human judgement, and this surface exists to put candidates in front of one rather than to skip it. source_url rides on every candidate because the review IS opening it. THE LISTING RULE IS RE-DERIVED AT READ TIME, over the table rather than trusted from the writer: a source yielding more than listing_address_cap distinct addresses is a metagraph dump or a holder list, and every address on it belongs to somebody else. The sweep enforces that cap when a row is WRITTEN, but rows outlive rules -- measured 2026-08-15 the table held 4,913 rows from 87 sources, of which 25 pre-cap sources (/allHolders, /api/miners, /snap/metagraph and their kin) accounted for 4,751 -- and the cap is an explicitly revisable judgement, so deriving it here moves the whole history when it moves. Applying it leaves 162 rows across 49 subnets from 62 sources. THE SUPPRESSION IS PUBLISHED, never silent: suppressed_count, suppressed_source_count and listing_address_cap ride on every response, so a filter a caller cannot see is not a filter they cannot check -- and if the suppressed share stops falling, the sweep's fan-out needs narrowing before a human is asked to read the result. COUNTS ARE UNBOUNDED AND THE LIST IS BOUNDED: reviewable_count is measured over the whole table beside a ?limit=-trimmed candidates array, so counting the array can never be mistaken for the population. ?netuid= narrows to one subnet; ?limit= defaults to 200 (max 500) because the whole queue in one fetch is what a reviewer wants. An EMPTY queue is a measurement -- every candidate adjudicated, every source a listing, or a subnet nobody has swept -- and only a failed read carries degraded.reason: unavailable. Mainnet-only: the sweep reads the registry's surfaces, and the registry is mainnet's.",
    "short",
    ["registry", "review"],
    [],
    [],
  ),
  route(
    "health",
    "GET",
    "/api/v1/health",
    "/metagraph/health/summary.json",
    "Fetch global health summary.",
    "short",
    ["health"],
    listQuery("health-subnets"),
  ),
  route(
    "health-history",
    "GET",
    "/api/v1/health/history/{date}",
    "/metagraph/health/history/{date}.json",
    "Fetch compact daily health history.",
    "short",
    ["health"],
    listQuery("health-surfaces"),
    [
      {
        name: "date",
        schema: { type: "string", pattern: "^\\d{4}-\\d{2}-\\d{2}$" },
      },
    ],
  ),
  route(
    "subnet-health",
    "GET",
    "/api/v1/subnets/{netuid}/health",
    "/metagraph/health/subnets/{netuid}.json",
    "Fetch health detail for one subnet.",
    "short",
    ["health", "subnets"],
    listQuery("health-surfaces", { exclude: ["netuid"] }),
    [{ name: "netuid", schema: { type: "integer", minimum: 0 } }],
  ),
  route(
    "health-trends-bulk",
    "GET",
    "/api/v1/health/trends",
    "/metagraph/health/trends.json",
    "Fetch compact 7d/30d daily uptime and latency trends for all subnets (computed live from the store). `?window=7d|30d` returns just that window and narrows the underlying scan to it rather than reading the widest one and discarding the rest; `?limit`/`?offset` page the `subnets` array within each window. All three are optional and omitting them returns every window and every subnet, which is what this route served before it had them. `subnet_count` always spans every subnet the window measured, not the page, so a paging caller keeps the denominator it is ranking against.",
    "short",
    ["health", "analytics"],
    [],
  ),
  route(
    "subnet-health-trends",
    "GET",
    "/api/v1/subnets/{netuid}/health/trends",
    "/metagraph/health/trends/{netuid}.json",
    "Fetch 7d/30d uptime and success-only latency trends (mean + p50/p95/p99 tail + healthy-sample count) per operational surface for one subnet (computed live from the store).",
    "short",
    ["health", "subnets"],
    [],
    [{ name: "netuid", schema: { type: "integer", minimum: 0 } }],
  ),
  route(
    "subnet-health-percentiles",
    "GET",
    "/api/v1/subnets/{netuid}/health/percentiles",
    "/metagraph/health/percentiles/{netuid}.json",
    "Fetch latency percentiles (p50/p95/p99) per operational surface for one subnet over a 7d or 30d window (computed live from the store).",
    "short",
    ["health", "subnets", "analytics"],
    [],
    [{ name: "netuid", schema: { type: "integer", minimum: 0 } }],
  ),
  route(
    "subnet-health-incidents",
    "GET",
    "/api/v1/subnets/{netuid}/health/incidents",
    "/metagraph/health/incidents/{netuid}.json",
    "Fetch SLA (uptime ratio) and reconstructed downtime incidents per operational surface for one subnet over a 7d or 30d window (computed live from the store).",
    "short",
    ["health", "subnets", "analytics"],
    [],
    [{ name: "netuid", schema: { type: "integer", minimum: 0 } }],
  ),
  route(
    "subnet-trajectory",
    "GET",
    "/api/v1/subnets/{netuid}/trajectory",
    "/metagraph/subnets/{netuid}/trajectory.json",
    "Fetch the week-over-week structural trajectory (completeness + surface/endpoint counts) for one subnet from daily snapshots (computed live from the store). Pass ?format=csv to download the per-day series as CSV.",
    "short",
    ["subnets", "analytics"],
    csvListQuery("subnet-trajectory"),
    [{ name: "netuid", schema: { type: "integer", minimum: 0 } }],
  ),
  route(
    "subnet-concentration",
    "GET",
    "/api/v1/subnets/{netuid}/concentration",
    "/metagraph/subnets/{netuid}/concentration.json",
    SUBNET_CONCENTRATION_DESCRIPTION,
    "short",
    ["subnets", "analytics"],
    [],
    [{ name: "netuid", schema: { type: "integer", minimum: 0 } }],
  ),
  route(
    "subnet-performance",
    "GET",
    "/api/v1/subnets/{netuid}/performance",
    "/metagraph/subnets/{netuid}/performance.json",
    "Fetch reward-distribution & score-spread metrics for one subnet: reward concentration (Gini, HHI, Nakamoto coefficient, top-percentile shares, entropy) for incentive across all neurons and dividends across validators, plus the p10–p90 spread of the 0–1 trust, consensus, and validator_trust scores (computed live from the neurons store). The reward-flow companion to /concentration.",
    "short",
    ["subnets", "analytics"],
    [],
    [{ name: "netuid", schema: { type: "integer", minimum: 0 } }],
  ),
  route(
    "subnet-idle-stake",
    "GET",
    "/api/v1/subnets/{netuid}/idle-stake",
    "/metagraph/subnets/{netuid}/idle-stake.json",
    SUBNET_IDLE_STAKE_DESCRIPTION,
    "short",
    ["subnets", "analytics"],
    [],
    [{ name: "netuid", schema: { type: "integer", minimum: 0 } }],
  ),
  route(
    "subnet-performance-history",
    "GET",
    "/api/v1/subnets/{netuid}/performance/history",
    "/metagraph/subnets/{netuid}/performance/history.json",
    "Fetch the per-day reward-flow & trust trend for one subnet over a 7d/30d/90d window: the incentive/dividends reward concentration (Gini, Nakamoto coefficient, top-10% share) plus the mean & median of the 0–1 trust, consensus, and validator_trust scores (computed live from the neuron_daily rollup). The reward-flow twin of /concentration/history. Pass ?format=csv to download the per-day series as CSV.",
    "short",
    ["subnets", "analytics"],
    csvRouteQuery([]),
    [{ name: "netuid", schema: { type: "integer", minimum: 0 } }],
  ),
  route(
    "subnet-concentration-history",
    "GET",
    "/api/v1/subnets/{netuid}/concentration/history",
    "/metagraph/subnets/{netuid}/concentration/history.json",
    SUBNET_CONCENTRATION_HISTORY_DESCRIPTION +
      " Pass ?format=csv to download the per-day series as CSV.",
    "short",
    ["subnets", "analytics"],
    csvRouteQuery([
      {
        name: "window",
        description: CONCENTRATION_WINDOW_DESCRIPTION,
        schema: { type: "string", enum: CHAIN_CONCENTRATION_HISTORY_WINDOWS },
      },
    ]),
    [{ name: "netuid", schema: { type: "integer", minimum: 0 } }],
  ),
  route(
    "subnet-turnover",
    "GET",
    "/api/v1/subnets/{netuid}/turnover",
    "/metagraph/subnets/{netuid}/turnover.json",
    "Fetch validator-set & registration turnover (churn) for one subnet between a window's start and end snapshots — validators entered/exited + retention, UID deregistrations, and a 0-100 stability score. Add ?changes=true to include the entered/exited validator hotkeys and UID reassignment detail (computed live from the neuron_daily rollup).",
    "short",
    ["subnets", "analytics"],
    [],
    [{ name: "netuid", schema: { type: "integer", minimum: 0 } }],
  ),
  route(
    "subnet-mechanisms",
    "GET",
    "/api/v1/subnets/{netuid}/mechanisms",
    "/metagraph/subnets/{netuid}/mechanisms.json",
    "Fetch one subnet's mechanism (sub-subnet) registry (#13162): each mechanism's mechid, its emission split (SubtensorModule.MechanismEmissionSplit, 0..1, or even when none is stored), its consensus mode (the subnet's SubnetEpochConsensus, which every mechanism runs) and the capture stamp, ordered by mechid. Served live from the mechanisms store; until a mechanism capture is observed the registry holds no rows and the response is the schema-stable decline — an empty mechanisms array with mechanism_count null, never 0, because every subnet has at least mechanism 0 and a zero count would be a fabricated measurement. Scope the per-UID surfaces to one mechanism with their own mechid parameter (/metagraph, /neurons/{uid}, /weights).",
    "short",
    ["subnets"],
    [],
    [{ name: "netuid", schema: { type: "integer", minimum: 0 } }],
  ),
  route(
    "subnet-alpha-dividends",
    "GET",
    "/api/v1/subnets/{netuid}/alpha-dividends",
    "/metagraph/subnets/{netuid}/alpha-dividends.json",
    "Fetch one subnet's pending alpha dividend accrual (#13163): each hotkey's pending alpha dividends (SubtensorModule.AlphaDividendsPerSubnet) and root alpha dividends (RootAlphaDividendsPerSubnet), as u64 alpha atomic units in decimal strings with their capture stamp, largest alpha_divs first. Served live from the dividends store; until the engine's dividend capture lands the registry holds no rows and the response is the schema-stable decline — an empty dividends array with hotkey_count null, never 0, because an empty registry is not a measured zero accrual.",
    "short",
    ["subnets"],
    [],
    [{ name: "netuid", schema: { type: "integer", minimum: 0 } }],
  ),
  route(
    "subnet-gamma",
    "GET",
    "/api/v1/subnets/{netuid}/gamma",
    "/metagraph/subnets/{netuid}/gamma.json",
    "Fetch one subnet's current Gamma state (#13164): the SubnetGammaEnabled / SubnetGammaEmissionWhitelisted flags, the raw SubnetGammaPrice as a canonical decimal string (the engine's decode owns the scaling), and the SubnetGammaEmission / PendingGammaEmission / UnconvertedGammaEmission counters as u64 atomic units in decimal strings, with their capture stamp. Served live from the Gamma store; until a Gamma capture is observed the store holds no rows and the response is the schema-stable decline — gamma null, never a zeroed state, because an absent capture is not a measured Gamma-off subnet. The capture series lives on /api/v1/subnets/{netuid}/gamma/history.",
    "short",
    ["subnets"],
    [],
    [{ name: "netuid", schema: { type: "integer", minimum: 0 } }],
  ),
  route(
    "subnet-gamma-history",
    "GET",
    "/api/v1/subnets/{netuid}/gamma/history",
    "/metagraph/subnets/{netuid}/gamma/history.json",
    "Fetch one subnet's Gamma capture series (#13164): the per-capture states behind GET /api/v1/subnets/{netuid}/gamma, newest first and store-capped. Served live from the Gamma store; until a Gamma capture is observed the series holds no rows and the response is the schema-stable decline — an empty points array with point_count null, never 0, because an empty series is not a measured history.",
    "short",
    ["subnets"],
    [],
    [{ name: "netuid", schema: { type: "integer", minimum: 0 } }],
  ),
  route(
    "subnet-services",
    "GET",
    "/api/v1/subnets/{netuid}/services",
    "/metagraph/subnets/{netuid}/services.json",
    "Fetch one subnet's on-chain service-URL registry (#13164): each hotkey's published service URL (SubtensorModule.Services; events ServiceSet / ServiceRemoved) with the block it was set at and its capture stamp, ordered by hotkey. Served live from the services store. A subnet the last whole read found no binding for is a measured service_count 0; with no whole read observed the response is the schema-stable decline — an empty services array with service_count null, never 0 from absence.",
    "short",
    ["subnets"],
    [],
    [{ name: "netuid", schema: { type: "integer", minimum: 0 } }],
  ),
  route(
    "subnet-swap",
    "GET",
    "/api/v1/subnets/{netuid}/swap",
    "/metagraph/subnets/{netuid}/swap.json",
    "Fetch one subnet's current balancer-based Swap state (#13165, runtime v490): the pool's TAO and alpha reservoirs (Swap.BalancerTaoReservoir / Swap.BalancerAlphaReservoir) as u64 atomic units in decimal strings, and the raw u16 fee rate (Swap.FeeRate, served verbatim — the engine's decode owns the scaling), with their capture stamp. Served live from the swap store; until the engine's balancer capture lands the store holds no rows and the response is the schema-stable decline — swap null, never a zeroed state, because an absent capture is not a measured empty pool.",
    "short",
    ["subnets"],
    [],
    [{ name: "netuid", schema: { type: "integer", minimum: 0 } }],
  ),
  route(
    "subnet-alpha-assets",
    "GET",
    "/api/v1/subnets/{netuid}/alpha-assets",
    "/metagraph/subnets/{netuid}/alpha-assets.json",
    "Fetch one subnet's current AlphaAssets accounting (#13165, runtime v490): total alpha issuance and its burn/recycle sinks (AlphaAssets.TotalAlphaIssuance / AlphaAssets.AlphaBurned / AlphaAssets.AlphaRecycled) as u64 alpha atomic units in decimal strings, with their capture stamp. Served live from the alpha-assets store; until the engine's alpha-assets capture lands the store holds no rows and the response is the schema-stable decline — alpha_assets null, never a zeroed state, because an absent capture is not a measured zero issuance.",
    "short",
    ["subnets"],
    [],
    [{ name: "netuid", schema: { type: "integer", minimum: 0 } }],
  ),
  route(
    "subnet-collateral",
    "GET",
    "/api/v1/subnets/{netuid}/collateral",
    "/metagraph/subnets/{netuid}/collateral.json",
    "Fetch the registration collateral miners hold on one subnet: each lock's hotkey and coldkey, the alpha still locked, the miner's own floor, the emission earned while it has existed and the alpha it releases per alpha earned. The 1,024 largest locks, with the count and total of all of them and the block they were read at. A lock outlives deregistration, so a listed hotkey need not hold a UID. A subnet with none is a measured zero; every measure is null when it was not read.",
    "short",
    ["subnets"],
    [],
    [{ name: "netuid", schema: { type: "integer", minimum: 0 } }],
  ),
  route(
    "subnet-weight-commits",
    "GET",
    "/api/v1/subnets/{netuid}/weight-commits",
    "/metagraph/subnets/{netuid}/weight-commits.json",
    "Fetch the weight commits the chain still holds for one subnet, on every mechanism: who committed, whether by hash or by timelock, the block and epoch of the commit and the drand round a timelocked one opens at. The 1,024 newest, with the count of all of them and the block they were read at. The weights themselves are hidden until they are revealed, and a hash commit whose reveal window has passed can remain. A subnet with none is a measured zero; every measure is null when it was not read.",
    "short",
    ["subnets"],
    [],
    [{ name: "netuid", schema: { type: "integer", minimum: 0 } }],
  ),
  route(
    "subnet-limit-orders",
    "GET",
    "/api/v1/subnets/{netuid}/limit-orders",
    "/metagraph/subnets/{netuid}/limit-orders.json",
    "Fetch one subnet's LimitOrders order book (#13165, runtime v490): each captured order's H256 key (LimitOrders.Orders), owner, OrderType variant (spelled as the chain spells it), amount (u64 atomic units as a decimal string), raw price (canonical decimal text — the engine's decode owns the scaling) and state, newest capture first and store-capped. Served live from the limit-orders store; until the engine's order-book capture lands the book holds no rows and the response is the schema-stable decline — an empty orders array with order_count null, never 0, because an empty book is not a measured order-less subnet.",
    "short",
    ["subnets"],
    [],
    [{ name: "netuid", schema: { type: "integer", minimum: 0 } }],
  ),
  route(
    "subnet-weights",
    "GET",
    "/api/v1/subnets/{netuid}/weights",
    "/metagraph/subnets/{netuid}/weights.json",
    "Fetch validator weight-setting activity for one subnet over a 7d or 30d window: the distinct weight-setting validators, the WeightsSet event count, and the average updates per validator, computed live from the account_events WeightsSet stream. The per-subnet drill-in of GET /api/v1/chain/weights (which ranks only the top-N subnets and cannot be queried by netuid). Schema-stable zeroed card when the subnet has no WeightsSet events in the window.",
    "short",
    ["subnets", "analytics"],
    [],
    [{ name: "netuid", schema: { type: "integer", minimum: 0 } }],
  ),
  route(
    "subnet-weight-setters",
    "GET",
    "/api/v1/subnets/{netuid}/weights/setters",
    "/metagraph/subnets/{netuid}/weights/setters.json",
    "Fetch the per-subnet weight-setter leaderboard over a 7d or 30d window: the individual validators behind /weights ranked by activity, each with its WeightsSet count, its share of the subnet's total weight-setting, and when it first and last set weights in the window, computed live from the account_events WeightsSet stream. The setter-level drill-in of GET /api/v1/subnets/{netuid}/weights (which reports only the aggregate and never names the setters). Schema-stable empty leaderboard when the subnet has no WeightsSet events in the window.",
    "short",
    ["subnets", "analytics"],
    [],
    [{ name: "netuid", schema: { type: "integer", minimum: 0 } }],
  ),
  route(
    "subnet-weight-similarity",
    "GET",
    "/api/v1/subnets/{netuid}/weights/similarity",
    "/metagraph/subnets/{netuid}/weights/similarity.json",
    "Fetch how alike one subnet's validators weight the miners (#9391): the cosine similarity of every pair of validators' current mechanism-0 weight vectors (SubtensorModule.Weights, self-weight excluded), with the mean, median and near-identical (cosine >= 0.99) share, each validator's nearest neighbour and the 100 most similar pairs. Computed per request from state.weights, bounded at 256 vectors (32,640 pairs). A cluster of near-identical vectors is what weight copying looks like, and also what one obvious scoring function looks like, so this publishes the measurement and not a verdict. Until the producer has observed the weights family the response is the schema-stable decline: validator_count null, never 0.",
    "short",
    ["subnets", "analytics"],
    [],
    [{ name: "netuid", schema: { type: "integer", minimum: 0 } }],
  ),
  route(
    "subnet-weight-matrix",
    "GET",
    "/api/v1/subnets/{netuid}/weight-matrix",
    "/metagraph/subnets/{netuid}/weight-matrix.json",
    "Fetch one subnet's weight matrix: every validator's current mechanism-0 weights (SubtensorModule.Weights) as shares of its whole weight, self-weight included, with its self-share, largest share, the normalized entropy of its shares on other UIDs and its 10 largest targets; and the matrix folded the other way, what each UID receives across every setter (how many weight it, the share sum, the mean over all setters and the largest share; self-weights excluded), largest share sum first. ?setter=<uid> adds that setter's whole vector, raw u16 weights and shares, its self-weight flagged; a UID with no weight row answers vector null. Computed per request from state.weights, bounded at 256 rows. Until the producer has observed the weights family the response is the schema-stable decline: setter_count null, never 0.",
    "short",
    ["subnets", "analytics"],
    [],
    [{ name: "netuid", schema: { type: "integer", minimum: 0 } }],
  ),
  route(
    "subnet-serving",
    "GET",
    "/api/v1/subnets/{netuid}/serving",
    "/metagraph/subnets/{netuid}/serving.json",
    "Fetch axon-serving announcement activity for one subnet over a 7d or 30d window: the distinct servers (hotkeys), the AxonServed event count, and the average announcements per server, computed live from the account_events AxonServed stream. The per-subnet drill-in of GET /api/v1/chain/serving (which ranks only the top-N subnets and cannot be queried by netuid). Schema-stable zeroed card when the subnet has no AxonServed events in the window.",
    "short",
    ["subnets", "analytics"],
    [],
    [{ name: "netuid", schema: { type: "integer", minimum: 0 } }],
  ),
  route(
    "subnet-prometheus",
    "GET",
    "/api/v1/subnets/{netuid}/prometheus",
    "/metagraph/subnets/{netuid}/prometheus.json",
    "Fetch Prometheus-endpoint serving activity for one subnet over a 7d or 30d window: the distinct exporters (hotkeys), the PrometheusServed event count, and the average announcements per exporter, read from the account_events PrometheusServed stream. A successfully read quiet window returns measured zeros; an unavailable source carries `degraded.reason=unavailable`. The per-subnet drill-in of GET /api/v1/chain/prometheus (which ranks only the top-N subnets and cannot be queried by netuid) and the telemetry-endpoint sibling of GET /api/v1/subnets/{netuid}/serving (axon endpoints).",
    "short",
    ["subnets", "analytics"],
    [],
    [{ name: "netuid", schema: { type: "integer", minimum: 0 } }],
  ),
  route(
    "subnet-stake-transfers",
    "GET",
    "/api/v1/subnets/{netuid}/stake-transfers",
    "/metagraph/subnets/{netuid}/stake-transfers.json",
    "Fetch stake-transfer activity for one subnet over a 7d or 30d window: the distinct senders (accounts), the StakeTransferred event count, and the average transfers per sender, computed live from the account_events StakeTransferred stream. The per-subnet drill-in of GET /api/v1/chain/stake-transfers (which ranks only the top-N subnets and cannot be queried by netuid) and the between-coldkeys sibling of GET /api/v1/subnets/{netuid}/stake-moves (within-account re-delegation churn) — transfer_stake relocates staked alpha from one account to another on the same hotkey (origin leg only), so it moves ownership, not net capital. Schema-stable zeroed card when the subnet has no StakeTransferred events in the window.",
    "short",
    ["subnets", "analytics"],
    [],
    [{ name: "netuid", schema: { type: "integer", minimum: 0 } }],
  ),
  route(
    "subnet-stake-moves",
    "GET",
    "/api/v1/subnets/{netuid}/stake-moves",
    "/metagraph/subnets/{netuid}/stake-moves.json",
    "Fetch stake-movement (re-delegation) activity for one subnet over a 7d or 30d window: the distinct movers (accounts), the StakeMoved event count, and the average movements per mover, computed live from the account_events StakeMoved stream. The per-subnet drill-in of GET /api/v1/chain/stake-moves (which ranks only the top-N subnets and cannot be queried by netuid) and the re-delegation-churn sibling of GET /api/v1/subnets/{netuid}/stake-flow (net capital flow) — move_stake relocates stake between hotkeys/subnets without unstaking, so it is churn, not flow. Schema-stable zeroed card when the subnet has no StakeMoved events in the window.",
    "short",
    ["subnets", "analytics"],
    [],
    [{ name: "netuid", schema: { type: "integer", minimum: 0 } }],
  ),
  route(
    "subnet-registrations",
    "GET",
    "/api/v1/subnets/{netuid}/registrations",
    "/metagraph/subnets/{netuid}/registrations.json",
    "Fetch neuron-registration activity for one subnet over a 7d or 30d window: the distinct registrants (hotkeys), the NeuronRegistered event count, and the average registrations per registrant, computed live from the account_events NeuronRegistered stream. Raw registration demand — the account_events companion to the neuron_daily validator-set churn in GET /api/v1/subnets/{netuid}/turnover (net snapshot change, not raw event volume). Schema-stable zeroed card when the subnet has no NeuronRegistered events in the window.",
    "short",
    ["subnets", "analytics"],
    [],
    [{ name: "netuid", schema: { type: "integer", minimum: 0 } }],
  ),
  route(
    "subnet-axon-removals",
    "GET",
    "/api/v1/subnets/{netuid}/axon-removals",
    "/metagraph/subnets/{netuid}/axon-removals.json",
    "Fetch axon-removal activity for one subnet over a 7d or 30d window: the distinct removers (hotkeys), the AxonInfoRemoved event count, and the average removals per remover, read from the account_events AxonInfoRemoved stream, which the runtime has never populated — an empty card is marked `degraded` rather than published as a measured zero. Raw axon-teardown activity — the removal-side companion to the AxonServed announcements in GET /api/v1/subnets/{netuid}/serving (which counts axon announcements, not teardowns). The zeroed card carries a `degraded` block whenever it is empty.",
    "short",
    ["subnets", "analytics"],
    [],
    [{ name: "netuid", schema: { type: "integer", minimum: 0 } }],
  ),
  route(
    "subnet-deregistrations",
    "GET",
    "/api/v1/subnets/{netuid}/deregistrations",
    "/metagraph/subnets/{netuid}/deregistrations.json",
    SUBNET_DEREGISTRATIONS_DESCRIPTION,
    "short",
    ["subnets", "analytics"],
    [],
    [{ name: "netuid", schema: { type: "integer", minimum: 0 } }],
  ),
  route(
    "subnet-stake-flow",
    "GET",
    "/api/v1/subnets/{netuid}/stake-flow",
    "/metagraph/subnets/{netuid}/stake-flow.json",
    "Fetch net stake flow for one subnet over a recent window: total TAO staked (StakeAdded) vs unstaked (StakeRemoved), the net flow, and the stake/unstake event counts, summed live from the account_events stream. ?direction=all|in|out filters to inflow (StakeAdded) or outflow (StakeRemoved) only; omitted defaults to all. Windows (7d/30d/90d) are bounded by the account_events retention.",
    "short",
    ["subnets", "analytics"],
    [],
    [{ name: "netuid", schema: { type: "integer", minimum: 0 } }],
  ),
  route(
    "subnet-alpha-volume",
    "GET",
    "/api/v1/subnets/{netuid}/volume",
    "/metagraph/subnets/{netuid}/volume.json",
    "Fetch the rolling 24h buy/sell alpha volume for one subnet: unsigned totals (never netted) in both alpha and TAO for StakeAdded (buy) vs StakeRemoved (sell), plus event counts, summed live from the same account_events stream as GET /api/v1/subnets/{netuid}/stake-flow. Also returns a buy/sell sentiment indicator derived from the alpha totals: net_volume_alpha, a bounded sentiment_ratio, and a bullish/bearish/neutral label. Fixed 24h window, no query params — a canonical market-depth figure, not OHLC/price data.",
    "short",
    ["subnets", "analytics"],
    [],
    [{ name: "netuid", schema: { type: "integer", minimum: 0 } }],
  ),
  route(
    "subnet-ohlc",
    "GET",
    "/api/v1/subnets/{netuid}/ohlc",
    "/metagraph/subnets/{netuid}/ohlc.json",
    "Fetch open/high/low/close/volume candles for one subnet's alpha price, bucketed by ?interval= (5m, 15m, 1h, 4h, 1d or 1w, default 1h; a week starts Monday 00:00 UTC) from the same account_events StakeAdded/StakeRemoved stream as GET /api/v1/subnets/{netuid}/volume — each row is one executed trade, price = amount_tao / alpha_amount. Open/high/low/close are the first/max/min/last trade price in the bucket; volume_alpha/volume_tao are summed amounts. ?days= bounds one window (default 90, max 365). Pass next_before as ?before= with the same interval and days to page backward across older windows and gaps. Empty buckets are omitted (a gap, not a synthesized flat candle). The root subnet (netuid 0) has no AMM pool — 1:1 TAO, no price impact — so it returns an empty candle array with root_excluded:true rather than a meaningless flat-line series.",
    "short",
    ["subnets", "analytics"],
    [],
    [{ name: "netuid", schema: { type: "integer", minimum: 0 } }],
  ),
  route(
    "subnet-stake-quote",
    "GET",
    "/api/v1/subnets/{netuid}/stake-quote",
    "/metagraph/subnets/{netuid}/stake-quote.json",
    "Fetch a read-only constant-product stake/unstake slippage quote for one subnet: the expected alpha/TAO out, spot vs effective price (TAO per alpha), and price-impact percent for a swap of ?amount= in ?direction=stake|unstake (default stake), computed live from the subnet's economics-tier AMM pool reserves (tao_in_pool_tao, alpha_in_pool). Pure math — no chain write, no custody — mirroring the chain's own constant-product swap and its InsufficientLiquidity guard: an amount over 1000× the relevant reserve is rejected with 422. The root subnet (netuid 0) has no AMM and returns a 1:1, zero-impact quote.",
    "short",
    ["subnets", "analytics"],
    [],
    [{ name: "netuid", schema: { type: "integer", minimum: 0 } }],
  ),
  route(
    "subnet-validator-economics",
    "GET",
    "/api/v1/subnets/{netuid}/validator-economics",
    "/metagraph/subnets/{netuid}/validator-economics.json",
    "Fetch what it costs to become a validator on one subnet and whether a permit there earns: the permit floor and the earning floor (which differ by a median of ~7x — a permit is not income), the TAO to reach each priced against live AMM pool reserves plus the registration burn, how many validator slots are open, the commission (take) distribution across permit-holders, whether the emission gate is open and the daily TAO inflow, and the live StakeThreshold/TaoWeight the floors were computed against. Permitted, active and earning are returned as three separate counts because they are three different sets. Root stake counts toward the threshold on every registered subnet at once, so root_tao_to_clear_threshold is the cross-subnet alternative to the per-subnet alpha costs. Read-only and derived — no chain write, no custody; every derived field is nullable and degrades with a stated reason rather than a confident zero.",
    "short",
    ["subnets", "analytics", "validators"],
    [],
    [{ name: "netuid", schema: { type: "integer", minimum: 0 } }],
  ),
  route(
    "subnet-validator-economics-history",
    "GET",
    "/api/v1/subnets/{netuid}/validator-economics/history",
    "/metagraph/subnets/{netuid}/validator-economics-history.json",
    "Fetch whether validating on one subnet is getting cheaper or more expensive: a daily series of the observed permit floor and earning floor in alpha, the validator set composition as three separate counts, and the emission-gate state with daily TAO inflow, over a 7d/30d/90d window (default 30d), newest first. A floor that has doubled means the subnet is filling up and entering now buys a contested position; a falling earning floor means it is emptying out — the same snapshot value, opposite decisions. Set-composition drift is what usually explains a floor change, which is why both ship together. TAO cost is deliberately excluded: a historical cost needs the pool reserves as they were, and reconstructing one from today's reserves would be wrong.",
    "short",
    ["subnets", "analytics", "validators"],
    [],
    [{ name: "netuid", schema: { type: "integer", minimum: 0 } }],
  ),
  route(
    "validator-economics-ranking",
    "GET",
    "/api/v1/validators/economics",
    "/metagraph/validators/economics.json",
    `Fetch every subnet ranked by what it costs to become an EARNING validator there. One row per subnet with the same fields as /api/v1/subnets/{netuid}/validator-economics: the permit floor and the earning floor (which differ by a median of ~7x — a permit is not income), their TAO cost against live pool reserves, validator set composition as three separate counts, open slots, the take distribution, and the emission-gate state. Sort by earning_floor_cost_tao (default, cheapest first), permit_floor_cost_tao, permit_to_earning_multiple, tao_inflow_per_day or validator_headroom; filter on emission_gate_open or cap_binding, where omitting a filter means BOTH rather than false. limit caps the page (default ${VALIDATOR_ECONOMICS_LIMIT_DEFAULT}, max ${VALIDATOR_ECONOMICS_LIMIT_MAX}). Every subnet the ranking drops is returned in \`excluded\` with a reason. The registration burn is excluded from the ranking — it is a live per-subnet read and immaterial to the order; the per-subnet route reports the true entry cost.`,
    "short",
    ["validators", "subnets", "analytics"],
    [],
    [],
  ),
  route(
    "subnet-movers",
    "GET",
    "/api/v1/subnets/movers",
    "/metagraph/subnets/movers.json",
    `Fetch the cross-subnet momentum leaderboard: every subnet ranked by its change in stake, emission, validator, and neuron count between the window's start and end neuron_daily snapshots, with start/end values, deltas, percentage changes, and each subnet's share of network stake/emission at the end. A network block totals stake/emission/validators across all subnets with gainer/loser/unchanged counts. Sort by stake (default), emission, validators, or neurons; limit caps the list (default ${MOVERS_LIMIT_DEFAULT}, max ${MOVERS_LIMIT_MAX}). Computed live from the neuron_daily rollup.`,
    "short",
    ["subnets", "analytics"],
    csvRouteQuery([]),
    [],
  ),
  route(
    "global-validators",
    "GET",
    "/api/v1/validators",
    "/metagraph/validators.json",
    `Fetch the network-wide validator/operator leaderboard: validator-permit identities grouped across current subnet memberships, with trust metrics, emission totals, and membership rows. Each validator's capital comes from its own pools in the stake state (TotalHotkeyAlpha per subnet at the newest daily pool price, root in TAO, stamped by stake_priced_at), with stake dominance and an APY from its pools' 7-day value-per-share growth; capital_source is null and they are null when that state is unavailable. Membership stake_alpha retains its legacy name for raw voting-weight evidence and must not be priced or summed across subnets. Sort by subnet_count (default), uid_count, avg_validator_trust, max_validator_trust, or total_emission; total_stake and stake_dominance rank the pools' capital, a null value last. Limit defaults to ${GLOBAL_VALIDATOR_LIMIT_DEFAULT}, max ${GLOBAL_VALIDATOR_LIMIT_MAX}.`,
    "short",
    ["validators", "analytics"],
    csvRouteQuery([]),
    [],
  ),
  route(
    "validator-operator-directory",
    "GET",
    "/api/v1/validators/operators",
    "/metagraph/validators/operators.json",
    "Fetch the compact validator operator directory used by the website: hotkeys sharing one observed owner account form a group, while unknown or conflicting owners remain separate. Stable IDs are scoped to the response network; ownership agreement does not verify a declared brand or organization. Retains the primary key and multi-key expansion in deterministic key order. Capital totals, APY and stake dominance come from the members' own pools in the stake state (null when that state is unavailable). Unique nominator counts are available only for singletons because per-hotkey counts cannot deduplicate accounts across members. Computed from the same neuron snapshot as /api/v1/validators.",
    "short",
    ["validators", "analytics"],
    [],
    [],
  ),
  route(
    "accounts-list",
    "GET",
    "/api/v1/accounts",
    "/metagraph/accounts.json",
    `Fetch currently registered hotkeys with membership counts and emission observations. Capital is each address's own stake as a staking account from the stake state's pools (capital_source stake_pools), with its dominance and each membership's own stake_alpha; null when that read is unavailable. Sort by total_stake (default), stake_dominance, total_emission, subnet_count, uid_count, validator_count or last_active. Membership slices use netuid/uid order. Limit defaults to ${ACCOUNTS_LIST_LIMIT_DEFAULT}, max ${ACCOUNTS_LIST_LIMIT_MAX}.`,
    "short",
    ["accounts", "analytics"],
    csvRouteQuery([]),
    [],
  ),
  route(
    "account-holder-directory",
    "GET",
    "/api/v1/accounts/directory",
    "/metagraph/accounts/directory.json",
    "Fetch the compact account directory: bounded emission and subnet-reach rankings from one complete neuron snapshot. Capital and dominance are null, rankings.stake is empty and priced_registered_stake_tao is null because voting weight does not establish holdings or stake shares. Legacy financial rankings decline until the source recomputes independent evidence.",
    "short",
    ["accounts", "analytics"],
    [],
    [],
  ),
  route(
    "top-holders",
    "GET",
    "/api/v1/accounts/top-holders",
    "/metagraph/top-holders.json",
    `Fetch the balance-based top-holder leaderboard: every account (coldkey) with a nonzero free balance and/or delegated stake position, with free, delegated and total TAO columns, which /api/v1/accounts cannot derive. Sort by total_tao (default), free_tao, delegated_tao, or cross-subnet stake flow over a window (net_flow_7d, net_flow_30d, net_flow_90d, #6886/#6887); limit caps the list (default ${TOP_HOLDERS_LIMIT_DEFAULT}, max ${TOP_HOLDERS_LIMIT_MAX}). free_tao is sourced from a direct System::Account chain-state scan (not event-reconstructed, so it can't drift); delegated_tao is this account's own stake positions across every hotkey/subnet, VALUED IN TAO: every position is non-root and therefore denominated in its subnet's alpha token, so each is multiplied by that netuid's alpha_price_tao from the latest daily subnet_snapshots row before summing (#8803) -- a DAILY cadence, so the price can lag up to ~24h behind the live economics tier, and a netuid with no usable price is excluded from the sum rather than counted as zero. total_tao adds it to free_tao, which is valid because both are TAO; net_flow_* is StakeAdded minus StakeRemoved over the window -- a negative value is a real net outflow, not a missing value -- and null-valued rows sort last on the net_flow_* keys. TWO TIERS, SELECTED BY SORT (#9469/#9502). The net_flow_* sorts are LIVE: the top-holders-flow projection lane recomputes all three windows daily from chain.account_events, so captured_at advances and the ranking is a real one. The same lane composes the three holdings sorts from the chain-derived state tables -- free_tao from state.balances, delegated_tao by valuing each account's state.stake_shares position against its pool's newest state.hotkey_alpha_epochs row and that netuid's newest daily alpha price, and total_tao as free + delegated ranked across every account rather than summed over the other two sorts' capped rows, since the top of a sum is not contained in the union of the tops of its addends. A holdings sort is served live ONLY once the producer has observed every state family it rests on: ranking over a partially-loaded ledger returns the largest values PRESENT rather than the largest that EXIST, which is a well-formed leaderboard quietly missing real top holders, and for the pool ledger a missing total silently UNDERPRICES rather than dropping a row. While an input is unproven that sort DECLINES and answers from a fixed materialization taken 2026-08-02 whose captured_at and last_updated do not advance -- an account that has moved TAO since is misreported and one first funded since is absent, so read that ranking as historical and use GET /api/v1/accounts/{ss58}/balance for the live per-account balance. Which sorts are currently live is a property of the artifact, not a fixed list. On a net_flow_*-sorted page the three holdings columns are null rather than zero, because a zero would assert an empty wallet.`,
    "short",
    ["accounts", "analytics"],
    csvRouteQuery([]),
    [],
  ),
  route(
    "validator-detail",
    "GET",
    "/api/v1/validators/{hotkey}",
    "/metagraph/validators/{hotkey}.json",
    "Fetch cross-subnet membership detail for one validator identity, including emission totals and trust metrics. total_stake_tao, root_stake_tao, alpha_stake_tao and apy_estimate come from the validator's own pools in the stake state (TotalHotkeyAlpha per subnet at the newest daily pool price, root in TAO; APY from the pools' 7-day value-per-share growth). Per-membership stake_alpha keeps its legacy name for raw voting weight; it is not an alpha holding or TAO valuation. A cold/absent hotkey returns an empty subnets array and unknown capital, never a 404 or a fabricated zero holding.",
    "short",
    ["validators", "analytics"],
    [],
    [{ name: "hotkey", schema: { type: "string" } }],
  ),
  route(
    "validator-nominators",
    "GET",
    "/api/v1/validators/{hotkey}/nominators",
    "/metagraph/validators/{hotkey}/nominators.json",
    "Fetch the nominator list for one validator: who has staked to it (across every subnet it operates in) over a 7d/30d/90d window, each with staked/unstaked/net/gross TAO and last activity, ranked by net_staked (default), gross_staked, or last_activity. ?coldkey= narrows to one nominator's own flow (exact match). Summed live from the account_events StakeAdded/StakeRemoved stream. Cold/absent hotkey returns an empty list, never a 404. ?basis= selects WHICH QUESTION is answered (#9617), not how well it is answered. basis=flow (the DEFAULT, and everything above) is TAO MOVED within the window, so it cannot see a nominator who staked before the window and has not touched it since -- a dormant delegator is invisible and a long-standing one reads as smaller than they are. basis=positions instead reads the standing position ledger keyed (coldkey, hotkey, netuid): every coldkey (an ss58 address) currently delegating to this hotkey, and how much ALPHA each holds per subnet, whenever they staked. The two are different units over different time semantics -- TAO moved in a window versus alpha held now -- so they are not comparable and the default does not move. On the positions basis, window and sort are REJECTED rather than ignored, because accepting them would imply the snapshot honoured them; nominator_count is the whole delegator set rather than the returned page; and alpha is reported PER SUBNET with no cross-subnet total, since each subnet's alpha is a different token. Nominators are ranked by how many subnets they hold on, then by their largest single-subnet holding, for the same reason. The positions basis DECLINES with degraded.reason pool_totals_unproven while the hotkey_alpha pool ledger has no complete pass -- a partial ledger underprices a nominator rather than dropping them.",
    "short",
    ["validators", "analytics"],
    csvRouteQuery([]),
    [{ name: "hotkey", schema: { type: "string" } }],
  ),
  route(
    "validator-history",
    "GET",
    "/api/v1/validators/{hotkey}/history",
    "/metagraph/validators/{hotkey}/history.json",
    "Fetch daily membership and emission history for one validator from the neuron_daily rollup. Capital history and rewards-per-1000 principal ratios are unavailable (null): historical neuron voting weight is not investment principal. With a subnet context, raw voting weight and observed trust, consensus, dividends, take, and permit state remain available independently. ?window=7d|30d|90d|1y|all.",
    "short",
    ["validators", "analytics"],
    [],
    [{ name: "hotkey", schema: { type: "string" } }],
  ),
  route(
    "subnet-baskets",
    "GET",
    "/api/v1/subnets/{netuid}/baskets",
    "/metagraph/subnets/{netuid}/baskets.json",
    "Fetch the Root basket funds holding one subnet and the funds targeting it, as two distinct lists (#12021) -- a holding is what a fund owns, a target what it steers toward, and neither is inferred from the other. Holding funds come from the newest holdings capture (its block is holdings_block, named apart from the basket capture's), largest spot value first then by account id, each with its quantity, spot and realizable value in rao and whole-fund spot NAV; targeting funds carry their weight out of 65,535, and v497's funds hold none, so targeted is a measured empty list. Served live from the market store; a null capture with null counts is the decline.",
    "short",
    ["subnets", "analytics"],
    [],
    [{ name: "netuid", schema: { type: "integer", minimum: 0 } }],
  ),
  route(
    "chain-basket-returns",
    "GET",
    "/api/v1/chain/baskets/returns",
    "/metagraph/chain/baskets/returns.json",
    "Fetch every Root basket fund's return over one shared period (#12020), so funds compare over identical start and end sample blocks: ?window=1d|7d|30d (default 30d) before the end, or a custom ?block_start, and an optional ?block_end (the newest capture's block otherwise). The shared blocks are the newest sample blocks at or before each target, within the history route's baseline tolerance; benchmark.status says when none is. Each fund serves the root staker's return (the basket shares one staked TAO earned, BasketRate_end - BasketRate_start, times the end's realizable NAV per share) with its annualized root_staker_apy, the runtime's TWR ratio (staker_return, flat for a fund paid through deferred conversions) and the holder's display-price return as exact decimal strings over that period, or a status saying why not (not_sampled_at_start, not_sampled_at_end, unstamped_fund_life, fund_life_changed) -- never a shorter period. Ranked on ?rank_by=root_staker_return (default)|staker_return|display_price_return: non-provisional served returns first, provisional ones after them, then the rest unranked. Served live from the market store; a null capture is the decline. 400 for window with block_start, or a start not before the end.",
    "short",
    ["chain", "analytics"],
    [],
    [],
  ),
  route(
    "chain-basket-coverage",
    "GET",
    "/api/v1/chain/baskets/coverage",
    "/metagraph/chain/baskets/coverage.json",
    "Fetch the Root basket history's backfill report (#12020): how far the basket store's samples reach (its oldest and newest sampled blocks and how many it sampled), the holes between consecutive sampled blocks wider than the return baseline tolerance (newest first, at most 64, with the whole count and the widest), and every fund at the newest capture with its oldest sample and current life. One fund's own lives and holes are on /api/v1/validators/{hotkey}/basket/history. Served live from the market store; a null capture is the decline.",
    "short",
    ["chain", "analytics"],
    [],
    [],
  ),
  route(
    "chain-baskets",
    "GET",
    "/api/v1/chain/baskets",
    "/metagraph/chain/baskets.json",
    "Fetch every validator's Root basket fund at the newest completed capture (#13163): shares, spot/realizable NAV in rao, deposit/redemption watermarks and Q64.64 pricing marks as canonical decimal strings (never rounded through a float), largest spot NAV first, with the capture's finalized block, runtime era and acceptance stamp. Served live from the Root basket capture store; with no store bound or no completed capture yet the response is the schema-stable decline — capture null, fund_count null, baskets empty. With a capture present, fund_count 0 is a real measurement: a completed capture is a verified complete enumeration of every fund. Per-fund holdings and target allocations live on /api/v1/validators/{hotkey}/basket.",
    "short",
    ["chain", "analytics"],
    [],
    [],
  ),
  route(
    "subnet-emission-split",
    "GET",
    "/api/v1/subnets/{netuid}/emission-split",
    "/metagraph/subnets/{netuid}/emission-split.json",
    "Fetch one subnet's emission split as the chain declares it (MET-7365, runtime spec 497): where its emission goes across the five fixed slots SubtensorModule.SubnetEmissionWeights holds — burn, recycle, owner, validator and miner — and the gamma shares SubnetGammaEmission routes to other subnets' gamma, each as a fraction of the subnet's emission and in the runtime's exact u64 parts; with its lifecycle stage (SubnetState: registered, started, pending_dissolution, dissolving), its epoch consensus (yuma or null) and whether it was created through a lease. `history` and `lifecycle_history` are the validity ranges since the capture began, newest first. The owner's cut is per subnet since v497, from 0% to 33%: never assume 18%. With no capture observed, observed_block is null and there is no split.",
    "short",
    ["subnets", "analytics"],
    [],
    [{ name: "netuid", schema: { type: "integer", minimum: 0 } }],
  ),
  route(
    "subnet-emission-recipients",
    "GET",
    "/api/v1/subnets/{netuid}/emission-recipients",
    "/metagraph/subnets/{netuid}/emission-recipients.json",
    "Where one subnet's emission goes over 1, 7 or 30 days, from its split down to the accounts paid. The slots are the owner's cut, validators, miners, burned, recycled and gamma. Miner pay divides into the treasury a reviewed record of the subnet's published policy names, accounts linked to the owner's by a coldkey swap, accounts the owner's account paid directly, the largest other miners, all other miners, and incentive the runtime withholds from the owner's UIDs. Validator pay divides into the owner's validators with their stakers, and the others. Every UID's pay is counted once over every epoch read and every mechanism, and a part no registered account was paid is not attributed. A direct transfer proves only itself and can be an ordinary payment: never report it as common ownership. Shares are fractions of the whole emission, with alpha a day and the newest prices.",
    "short",
    ["subnets", "analytics"],
    [],
    [{ name: "netuid", schema: { type: "integer", minimum: 0 } }],
  ),
  route(
    "chain-emission-splits",
    "GET",
    "/api/v1/chain/emission-splits",
    "/metagraph/chain/emission-splits.json",
    "Fetch every subnet's current emission split and lifecycle state (MET-7365, runtime spec 497) in one response: each subnet's five fixed slots (burn, recycle, owner, validator, miner) and gamma shares, as fractions and exact u64 parts, beside its lifecycle stage, epoch consensus and lease origin, with how many subnets left the runtime's default split (owner 18%, validators 41%, miners the rest) and how many route emission to gamma. With no capture observed, the list is empty and every count null.",
    "short",
    ["chain", "analytics"],
    [],
    [],
  ),
  route(
    "subnet-commitments",
    "GET",
    "/api/v1/subnets/{netuid}/commitments",
    "/metagraph/subnets/{netuid}/commitments.json",
    "Fetch what a subnet's miners and validators have published on chain (MET-7365, runtime spec 497): each hotkey's current commitment — the deposit and Data fields it set with Commitments.set_commitment, such as model revisions, peer ids, endpoints, content hashes and timelocked payloads, each with its bytes and its text where printable — and the timelock payloads the chain has revealed for it. Most recently committed first; ?limit (<=256) / ?offset. With no capture observed, observed_block and total are null and there are no rows.",
    "short",
    ["subnets", "analytics"],
    [],
    [{ name: "netuid", schema: { type: "integer", minimum: 0 } }],
  ),
  route(
    "subnet-hotkey-commitment",
    "GET",
    "/api/v1/subnets/{netuid}/commitments/{hotkey}",
    "/metagraph/subnets/{netuid}/commitments/{hotkey}.json",
    "Fetch one hotkey's on-chain commitment and reveals on one subnet (MET-7365, runtime spec 497), current and as the validity ranges it has held since the capture began, newest first (at most 100). The hotkey is an SS58 address; a malformed one is a 400. With no capture observed, observed_block and exists are null and there is no state.",
    "short",
    ["subnets", "analytics"],
    [],
    [
      { name: "netuid", schema: { type: "integer", minimum: 0 } },
      { name: "hotkey", schema: { type: "string" } },
    ],
  ),
  route(
    "subnet-alpha-pools",
    "GET",
    "/api/v1/subnets/{netuid}/alpha-pools",
    "/metagraph/subnets/{netuid}/alpha-pools.json",
    "Fetch a subnet's hotkey alpha pools at its newest epoch: each hotkey's pool alpha (SubtensorModule.TotalHotkeyAlpha, u64 atomic units as decimal text), its shares (TotalHotkeySharesV2, an exact decimal), alpha per share, its share of the subnet's alpha and how many accounts hold it (current AlphaV2 rows), the most alpha first (at most 1,024, with pool_count counting every pool). Served live from the state schema's stake families (no static file); a share row the chain reads as absent (one stamped with an older AlphaShareEpoch than its pool's AlphaSharePoolEpoch) is not a holder. Until the producer has observed the stake families pool_count is null, never 0.",
    "short",
    ["subnets", "analytics"],
    [],
    [{ name: "netuid", schema: { type: "integer", minimum: 0 } }],
  ),
  route(
    "alpha-pool-holders",
    "GET",
    "/api/v1/subnets/{netuid}/alpha-pools/{hotkey}",
    "/metagraph/subnets/{netuid}/alpha-pools/{hotkey}.json",
    "Fetch each account's share of one hotkey's alpha pool on a subnet: its AlphaV2 shares (an exact decimal), the alpha they are worth at the newest epoch (shares x pool alpha / pool shares, floored to u64 atomic units) and their fraction of the pool, the most shares first (at most 1,000, with holder_count counting every holder), beside the pool's own alpha, shares and alpha per share. Served live from the state schema's stake families (no static file); a share row the chain reads as absent (one stamped with an older AlphaShareEpoch than its pool's AlphaSharePoolEpoch) is not a holder. The hotkey is an SS58 address; a malformed one is a 400. Until the producer has observed the stake families holder_count is null, never 0.",
    "short",
    ["subnets", "analytics"],
    [],
    [
      { name: "netuid", schema: { type: "integer", minimum: 0 } },
      { name: "hotkey", schema: { type: "string" } },
    ],
  ),
  route(
    "alpha-pool-history",
    "GET",
    "/api/v1/subnets/{netuid}/alpha-pools/{hotkey}/history",
    "/metagraph/subnets/{netuid}/alpha-pools/{hotkey}/history.json",
    "Fetch every recorded epoch of a subnet for an SS58 hotkey, newest first. A reused netuid answers for its newest registration; registrations lists the earlier ones, and registration=<registered_at_block> reads one. Pass next_before as before to continue. Oldest and newest blocks describe stored observations across all pages. Set include_performance=true for constant-share returns through this page's first observation. An absent pool has null amounts. An unavailable read has null epoch_count.",
    "short",
    ["subnets", "analytics"],
    [],
    [
      { name: "netuid", schema: { type: "integer", minimum: 0 } },
      { name: "hotkey", schema: { type: "string" } },
    ],
  ),
  route(
    "subnet-owner-links",
    "GET",
    "/api/v1/subnets/{netuid}/owner-links",
    "/metagraph/subnets/{netuid}/owner-links.json",
    "Fetch a subnet owner's keys and the accounts one on-chain step from the owner account: SubtensorModule.SubnetOwner and SubnetOwnerHotkey, every hotkey registered on the subnet under the owner account, the owner hotkeys' current child keys, and each account that swapped from or to the owner account (ColdkeySwapped, AllBalanceUnstakedAndTransferredToNewColdkey) or received TAO or stake (StakeTransferred) from it and holds a UID or stake on the subnet. Each such account is `affiliated` with one evidence entry per link (`key-rotation` or `funding-path`), cited to the event's explorer page; links never chain, so nothing two steps away is listed. At most 500 accounts, the newest link first, with account_count counting every one. `coverage` states the block ranges the relation and transfer reads are complete over, `transfers_capped` whether the owner account's newest 5,000 transfer spans bounded the read, `stake_transfers_capped` whether its newest 5,000 stake transfers did, and `cannot_see` what the reads do not reach; an account not listed is unresolved, which is not a finding. Served live from the state schema and the chain core (no static file). Until the producer has observed the subnets, metagraph and stake families account_count is null, never 0.",
    "short",
    ["subnets", "analytics"],
    [],
    [{ name: "netuid", schema: { type: "integer", minimum: 0 } }],
  ),
  route(
    "subnet-timeline",
    "GET",
    "/api/v1/subnets/{netuid}/timeline",
    "/metagraph/subnets/{netuid}/timeline.json",
    "Fetch one netuid's whole record since genesis, oldest first: each registration (NetworkRegisteredAt, with its owner keys and token symbol) and its end, each owner change (`cause` `transfer` within a registration, `registration` for the owner a re-registration installed, which no SubnetOwnerChanged event describes), each token symbol change, and each identity change as a diff of its fields, every entry with its block and time. `block_exact` says whether an entry's block is the change's own (a registration, a change resolved by the history walk, or a unique finalized event match carrying event_method, event_index and first_observed_block) or the state lane pass that first saw it. `complete_from` is the first block the record is whole from: the walk's first block once a walk has landed, else the first block the state lanes hold for the netuid, and an entry before it is `predates_capture`. At most 2,000 entries, with entry_count counting every one. Served live from the state schema (no static file). Until the producer has observed the subnets family entry_count is null, never 0.",
    "short",
    ["subnets", "analytics"],
    [],
    [{ name: "netuid", schema: { type: "integer", minimum: 0 } }],
  ),
  route(
    "subnet-insider-score",
    "GET",
    "/api/v1/subnets/{netuid}/insider-score",
    "/metagraph/subnets/{netuid}/insider-score.json",
    "Fetch a subnet's insider score: the measured insider signals weighted into one number from 0 to 100, with a band: low under 25, moderate to 50, elevated to 75, high from 75. `method` names the weighting, which is a judgement and is not published; every factor's measured value is listed. A signal that is unmeasured is left out, and when too few are measured the score is withheld with its reason. `young` marks a subnet under 60 days old, whose control signals count for less. The score measures what the owner-linked set or one group of accounts holds, not intent. `notices` states, whatever the band, when one miner account or one group sharing a first funder holds 90% or more of the miner incentive. Served live from the insider-signals reads (no static file). Until the signals are observed the score is null with an empty factor list.",
    "short",
    ["subnets", "analytics"],
    [],
    [{ name: "netuid", schema: { type: "integer", minimum: 0 } }],
  ),
  route(
    "subnet-insider-score-history",
    "GET",
    "/api/v1/subnets/{netuid}/insider-score/history",
    "/metagraph/subnets/{netuid}/insider-score/history.json",
    "Fetch a subnet's insider score by day. A subnet's insider score by UTC day. A daily lane stores each subnet's measured insider signal values -- the same reads /subnets/{netuid}/insider-signals serves -- never a score; each day is scored on read under the current method, so a revised method reaches the whole series. Each point carries the day's score, its band, its notices and whether the subnet was under 60 days old. observed_block is the newest epoch the day's signals were read at; repeats_previous_observation marks a day carrying the previous day's block, and distinct_observations counts the distinct blocks, the denominator for any claim that the score moved. ?window= is 30d, 90d (default), 180d or 365d; oldest_day and newest_day are the depth found, not the window asked for. An empty series is a measurement, not an error; a read that cannot be made returns degraded. Mainnet only: the daily table carries no network dimension.",
    "short",
    ["subnets", "analytics"],
    [],
    [{ name: "netuid", schema: { type: "integer", minimum: 0 } }],
  ),
  route(
    "chain-insider-scores",
    "GET",
    "/api/v1/chain/insider-scores",
    "/metagraph/chain/insider-scores.json",
    "List every subnet's insider score, the highest first. Every subnet's insider score on the newest UTC day the insider daily lane wrote, the highest score first. Each day's stored signal values are scored on read under the current method. rank counts the scored subnets only: a subnet whose score is withheld (too few signals measured) has rank null and sorts last. subnet_count is how many subnets the day holds and scored_count how many have a score; the lane writes a day only when it read at least 100 subnets. The score measures how much of a subnet's control, pay and exits its owner-linked set holds, never intent. Mainnet only.",
    "short",
    ["chain", "analytics"],
    [],
    [],
  ),
  route(
    "subnet-insider-signals",
    "GET",
    "/api/v1/subnets/{netuid}/insider-signals",
    "/metagraph/subnets/{netuid}/insider-signals.json",
    "Fetch a subnet's insider signals: measured shares of its validation, pay and registrations held by its owner-linked set -- the owner account, the owner hotkeys, and every account the owner-links route lists one on-chain step from the owner account, with their hotkeys. C1 permitted validator stake (each day's last epoch over 30 days, averaged), C2 stake behind the current weights, C3 dividends (30 days), D1 miner incentive with burn UIDs excluded (30 days), D2 coldkeys registering in 90 days that are owner-linked or first funded by an owner-linked coldkey, D3 the self-weighting lift of owner-linked validators toward owner-linked UIDs (capped at 10), D4 the largest group of miners sharing a first funder, by incentive, D5 the miner incentive of UIDs first paid within two epochs of registering (30 days, shown only: normal where a subnet pays for service, and the chain does not say which a subnet is), and D6 the share of miner incentive held by one group of accounts sharing a first funder that registered within a day after the owner made entry cheaper or easier (90 days). E1 the owner-linked net alpha unstaked over 7 days beyond what its UIDs earned, as a share of its holdings, E2 lock events over 30 days (a lock starting to decay, locked alpha shrinking by a tenth), E3 TAO sent outside the set over 30 days (shown only), E5 the owner's admin calls, direct or through its proxy or multisig, within a day of an owner-linked unstake (shown only), G2 the owner's cut plus the set's take of the validator and miner parts, G3 dividends kept by burn UIDs, G4 the owner's registration, burn, immunity, UID-limit or commit-reveal calls within 7 days after an owner-linked registration, and O1 owner-key changes and coldkey-swap events naming the owner account in 90 days. Each signal states its basis, its window, the owner-linked accounts behind it, and, when null, why; an account outside the set is unresolved, so every share is a floor. Served live from the state schema and the chain core (no static file). Until the producer has observed the subnets and metagraph families signal_count is null, never 0.",
    "short",
    ["subnets", "analytics"],
    [],
    [{ name: "netuid", schema: { type: "integer", minimum: 0 } }],
  ),
  route(
    "subnet-pool",
    "GET",
    "/api/v1/subnets/{netuid}/pool",
    "/metagraph/subnets/{netuid}/pool.json",
    "Fetch one subnet's pool, emission, flow and gamma storage as the gamma capture and the producer's archive walk sample it (market.pool_samples): SubnetTAO, SubnetAlphaIn/Out, the spot and moving prices, SubnetVolume, the per-block emissions, flows and their EMAs, the pending epoch emissions and owner cut, MinerBurned, RootProp, SubnetLocked, Swap's fee rate, balancer reservoirs, quote weight and scrap, AlphaAssets' issuance, burn and recycle, and gamma's price, pending and unconverted emission. Every amount is the runtime's integer as a decimal string and every fixed-point value its exact decimal; a value the block did not hold is null. The 7d default returns up to 168 samples, one per 300 blocks. Use window=30d or 90d for the last sample of each observed UTC day, including the latest partial day. Missing intervals are omitted. With no sample held, latest is null and history empty.",
    "short",
    ["subnets", "analytics"],
    [],
    [{ name: "netuid", schema: { type: "integer", minimum: 0 } }],
  ),
  route(
    "chain-economics",
    "GET",
    "/api/v1/chain/economics",
    "/metagraph/chain/economics.json",
    "Fetch the chain's economics as the gamma capture and the producer's archive walk sample them (market.chain_samples): TotalIssuance, TotalStake, BlockEmission, TaoWeight, SubnetMovingAlpha, BasketTradingEnabled, and the beta baskets' root NAV and index levels from BetaBasketRuntimeApi, each the runtime's integer or exact decimal as a string. The 7d default returns up to 168 samples, one per 300 blocks. Use window=30d or 90d for the last sample of each observed UTC day, including the latest partial day. Missing intervals are omitted. With no sample held, latest is null and history empty.",
    "short",
    ["chain", "analytics"],
    [],
    [],
  ),
  route(
    "subnet-swap-quote",
    "GET",
    "/api/v1/subnets/{netuid}/swap-quote",
    "/metagraph/subnets/{netuid}/swap-quote.json",
    "Fetch one subnet's simulated swap at the finalized head, from the runtime itself (SwapRuntimeApi.sim_swap_tao_for_alpha or sim_swap_alpha_for_tao, with current_alpha_price): for `amount` rao of TAO staked in, or raw alpha unstaked, the TAO and alpha amounts, the fee on each side and the slippage against spot, each the runtime's u64 as a decimal string. Simulated, never submitted. A failed read is the decline: block_number null and every value null. ?direction=tao_for_alpha|alpha_for_tao and ?amount= are required; an invalid one is a 400.",
    "short",
    ["subnets", "analytics"],
    [],
    [{ name: "netuid", schema: { type: "integer", minimum: 0 } }],
  ),
  route(
    "chain-stake-fee",
    "GET",
    "/api/v1/chain/stake-fee",
    "/metagraph/chain/stake-fee.json",
    "Fetch the fee the runtime would charge one stake move at the finalized head, from StakeInfoRuntimeApi.get_stake_fee: an add (no origin position), a remove (no destination position), or a move or transfer between positions and coldkeys, in rao as a decimal string. A failed read is the decline: block_number null and fee null. ?amount= and ?origin_coldkey= are required, each position's hotkey and netuid go together, and at least one position is needed; an invalid argument is a 400.",
    "short",
    ["chain", "analytics"],
    [],
    [],
  ),
  route(
    "account-baskets",
    "GET",
    "/api/v1/accounts/{ss58}/baskets",
    "/metagraph/accounts/{ss58}/baskets.json",
    "Fetch one account's Root basket and beta positions at the finalized head, live from BetaBasketRuntimeApi: get_root_basket_portfolio, get_beta_portfolio, get_root_basket_claim_previews (what claiming each basket would do now) and get_root_basket_owed, each amount the runtime's u64 as a decimal string and each U64F64 its exact decimal. All four calls answer at one block or none is served: a failed read is the decline, block_number null and every value null. Returns 400 on an invalid ss58.",
    "short",
    ["accounts"],
    [],
    [{ name: "ss58", schema: { type: "string" } }],
  ),
  route(
    "validator-basket-live",
    "GET",
    "/api/v1/validators/{hotkey}/basket/live",
    "/metagraph/validators/{hotkey}/basket-live.json",
    "Fetch one validator's Root basket at the finalized head, live from BetaBasketRuntimeApi: get_validator_basket_summary (NAV, shares, deposits, redemptions and every holding), get_basket_trading_status and get_beta_pricing, each amount the runtime's u64 as a decimal string and each U64F64 its exact decimal; pricing null with the block set is the runtime's None. /api/v1/validators/{hotkey}/basket serves the hourly capture instead. A failed read is the decline: block_number null and every value null. Returns 400 on an invalid ss58 hotkey.",
    "short",
    ["validators", "analytics"],
    [],
    [{ name: "hotkey", schema: { type: "string" } }],
  ),
  route(
    "subnet-lending",
    "GET",
    "/api/v1/subnets/{netuid}/lending",
    "/metagraph/subnets/{netuid}/lending.json",
    "One subnet's borrowing rates at the finalized head, live from LendingRuntimeApi (runtime 508+). Shorts: the measured staker yield, the base rate it gives, the open interest against its limit, and the subnet rate utilization raises toward the cap. Longs and buy longs: the configured APR floor, the staker yield and the subnet rate, with the TAO already lifted. Rates are yearly, in basis points, and are the runtime's own integers. A single position can pay more than the subnet rate: /api/v1/accounts/{ss58}/lending gives each position's own rate. market is null when the subnet does not exist. A failed read is the decline: block_number null and every value null.",
    "short",
    ["subnets", "analytics"],
    [],
    [{ name: "netuid", schema: { type: "integer", minimum: 0 } }],
  ),
  route(
    "account-lending",
    "GET",
    "/api/v1/accounts/{ss58}/lending",
    "/metagraph/accounts/{ss58}/lending.json",
    "One account's open shorts, longs and buy longs at the finalized head, live from LendingRuntimeApi (runtime 508+). Each position carries the yearly rate it accrues at now, in basis points, beside the subnet rate it starts from. A position pays more than the subnet rate when its debt is worth more than what backs it, up to the cap. Each also carries its debt or sale value and the window in which the chain ends it. Empty lists with the block set mean no open position. A failed read is the decline: block_number null and every list null. Returns 400 on an invalid ss58.",
    "short",
    ["accounts"],
    [],
    [{ name: "ss58", schema: { type: "string" } }],
  ),
  route(
    "subnet-weight-delegates",
    "GET",
    "/api/v1/subnets/{netuid}/weight-delegates",
    "/metagraph/subnets/{netuid}/weight-delegates.json",
    "Fetch every validator on one subnet that has delegated its weights, per mechanism (SubtensorModule.MechWeightDelegate, runtime spec 497): the validator, the hotkey that sets its weights on that mechanism, and the capture block the delegation was first observed at, at the block the gamma capture last read the map whole. Until that capture has run, observed_block and delegate_count are null over an empty list; after it, an empty list is a measurement.",
    "short",
    ["subnets"],
    [],
    [{ name: "netuid", schema: { type: "integer", minimum: 0 } }],
  ),
  route(
    "chain-gamma",
    "GET",
    "/api/v1/chain/gamma",
    "/metagraph/chain/gamma.json",
    "Fetch the chain-wide Gamma state (#13164): whether Gamma is enabled globally (SubtensorModule.GammaEnabled), beside every subnet's newest captured Gamma state — the per-subnet flags, raw price and emission counters of GET /api/v1/subnets/{netuid}/gamma — ordered by netuid and store-capped. Served live from the Gamma store; until a Gamma capture is observed the response is the schema-stable decline — enabled null (never a measured off-switch), an empty subnets array and subnet_count null, never 0.",
    "short",
    ["chain", "analytics"],
    [],
    [],
  ),
  route(
    "gamma-deposits",
    "GET",
    "/api/v1/gamma/deposits",
    "/metagraph/gamma/deposits.json",
    "Fetch the chain's Gamma deposit state (#13164): each deposit's owning account and hotkey, subnet, balance (SubtensorModule.GammaDeposits; u64 atomic units as a decimal string), authorized spender, daily spend cap and closed-at block with its capture stamp, largest balance first and store-capped. Served live from the deposits store; until a GammaDeposits capture is observed the state holds no rows and the response is the schema-stable decline — an empty deposits array with deposit_count null, never 0, because an empty list is not a measured deposit-free chain.",
    "short",
    ["chain", "analytics"],
    [],
    [],
  ),
  route(
    "admin-actions",
    "GET",
    "/api/v1/admin-actions",
    "/metagraph/admin-actions.json",
    `Fetch the chain's admin actions: every AdminUtils call and every Sudo call — the call a Sudo call dispatched, unwrapped — with the key that signed it (the sudo key or a subnet's owner), the Sudo call it came through, its subnet, whether it took effect and its decoded arguments. Newest first; ?netuid narrows to one subnet, and ?limit (default ${RELATIONS_PAGE_DEFAULT}, max ${RELATIONS_PAGE_MAX}) with ?cursor (the previous page's next_cursor) pages. coverage is the block range the answer is complete over: it holds nothing from outside it, and while coverage.derived is false the newest blocks may not be derived yet. With no store bound, coverage and action_count are null and there are no rows.`,
    "short",
    ["chain", "analytics"],
    [],
    [],
  ),
  route(
    "gamma-spends",
    "GET",
    "/api/v1/gamma/spends",
    "/metagraph/gamma/spends.json",
    "Fetch the chain's gamma spend totals (SubtensorModule.GammaSpent): what each hotkey has spent at each service on each subnet, in u64 atomic units (10^9 gamma to the US dollar) as decimal strings, largest first and capped at 1,024 rows, with how many totals the chain holds and their exact sum, at the block the gamma capture last read the map whole. Each spend itself is a GammaSpent event, served by an account's events route. Until the capture has observed the map, the response is the schema-stable decline: observed_block, spend_count and total_amount null over an empty list. After it, an empty list and a 0 count are measurements.",
    "short",
    ["chain", "analytics"],
    [],
    [],
  ),
  route(
    "validator-basket",
    "GET",
    "/api/v1/validators/{hotkey}/basket",
    "/metagraph/validators/{hotkey}/basket.json",
    "Fetch one validator's Root basket fund with its holdings (per-netuid quantities and rao valuations) and target allocations at the newest completed capture (#13163). Served live from the Root basket capture store; basket null with a PRESENT capture is a measurement — the completed capture enumerates every fund and this hotkey holds none — while a null capture is the decline (no store bound, or no completed capture yet). Returns 400 on an invalid ss58 hotkey.",
    "short",
    ["validators", "analytics"],
    [],
    [{ name: "hotkey", schema: { type: "string" } }],
  ),
  route(
    "validator-basket-history",
    "GET",
    "/api/v1/validators/{hotkey}/basket/history",
    "/metagraph/validators/{hotkey}/basket/history.json",
    "Fetch one validator's Root basket history and comparable returns (#12020): its hourly samples over thirty days and a tolerance, oldest first, and the 1d/7d/30d windows ending at its newest sample. Each window names its start and end blocks and both TWR marks, and serves the root staker's return (root_staker_return: BasketRate_end - BasketRate_start, read as pending_entitlement / spot_price at each end, times the end's realizable NAV per share) with root_staker_apy (its 365-day annualization), the runtime's TWR ratio (staker_return, which only inline dividend mints compound, so it stays flat for a fund paid through deferred conversions) and the basket holder's display-price return as exact decimal strings, only where a sample within two hourly spacings of the window's start and the end share one stamped fund life; otherwise its status (insufficient_history, unstamped_fund_life, fund_life_changed, no_samples) says why and the returns are null. Fund lives are never stitched and a short history is never presented as a full window. A custom window (?block_start, optional ?block_end) follows the three under the same rules, read through the newest sample at or before each target. coverage is the fund's whole stored history: how far back it reaches, its lives and its holes. Served live from the market store; a null capture with a null point_count is the decline. Returns 400 on an invalid ss58 hotkey, a block_end without block_start, or a start not before the end.",
    "short",
    ["validators", "analytics"],
    [],
    [{ name: "hotkey", schema: { type: "string" } }],
  ),
  route(
    "subnet-metagraph",
    "GET",
    "/api/v1/subnets/{netuid}/metagraph",
    "/metagraph/subnets/{netuid}/metagraph.json",
    "Fetch the per-UID metagraph (stake, trust, consensus, incentive, dividends, emission, validator_permit, rank, axon) for one subnet, computed live from the neurons store. Add ?validator_permit=true for validators only. Narrow each row to the columns you need with ?fields=uid,hotkey — a comma-separated list of Neuron field names, validated against the published Neuron schema; an unsupported name is a 400. The full response is 256 rows x 17 fields (~95 KB on subnet 1), and ?fields=uid,hotkey is ~18 KB. CSV keeps its own fixed column set.",
    "short",
    ["subnets", "analytics"],
    csvRouteQuery([]),
    [{ name: "netuid", schema: { type: "integer", minimum: 0 } }],
  ),
  route(
    "subnet-neuron",
    "GET",
    "/api/v1/subnets/{netuid}/neurons/{uid}",
    "/metagraph/subnets/{netuid}/neurons/{uid}.json",
    "Fetch a single neuron's metagraph state by UID, computed live from the neurons store. Narrow the row with ?fields=uid,hotkey — a comma-separated list of Neuron field names, validated against the published Neuron schema; an unsupported name is a 400.",
    "short",
    ["subnets", "analytics"],
    [],
    [
      { name: "netuid", schema: { type: "integer", minimum: 0 } },
      { name: "uid", schema: { type: "integer", minimum: 0 } },
    ],
  ),
  route(
    "subnet-hyperparameters",
    "GET",
    "/api/v1/subnets/{netuid}/hyperparameters",
    "/metagraph/subnets/{netuid}/hyperparameters.json",
    "Fetch one subnet's consensus, economic, and governance hyperparameters (kappa, weight/activity settings, burn cost, liquid alpha, commit-reveal, yuma version, and more) and, in `settings`, what that block leaves out: burn or recycle, the owner's protected UIDs, UID floors, proof-of-work registration, commit limits and miner collateral terms, with the block they were read at and which of them show a runtime default because the chain holds no value. Refreshed daily and computed live from the subnet_hyperparams tier.",
    "short",
    ["subnets", "analytics"],
    [],
    [{ name: "netuid", schema: { type: "integer", minimum: 0 } }],
  ),
  route(
    "subnet-hyperparameters-history",
    "GET",
    "/api/v1/subnets/{netuid}/hyperparameters/history",
    "/metagraph/subnets/{netuid}/hyperparameters/history.json",
    "Fetch the append-only hyperparameter-change timeline for one subnet (#4309): each entry is a subnet_hyperparams snapshot recorded when any hyperparameter changed. Forward-only (no pre-feature history). Newest first; ?limit (<=1000) / ?offset, or ?cursor= for stable keyset paging. Pass ?format=csv to download the page as CSV.",
    "short",
    ["subnets", "analytics"],
    csvRouteQuery([]),
    [{ name: "netuid", schema: { type: "integer", minimum: 0 } }],
  ),
  route(
    "subnet-lifecycle",
    "GET",
    "/api/v1/subnets/{netuid}/lifecycle",
    "/metagraph/subnets/{netuid}/lifecycle.json",
    "Fetch when one subnet was registered or deregistered (#10263): an append-only timeline, newest first, from the subnet_lifecycle Neon table. Entries where predates_capture is true are older than detection and carry a null block_number — that is a real answer, not a missing one. ?limit (<=1000) / ?offset. Pass ?format=csv to download the page as CSV.",
    "short",
    ["subnets", "analytics"],
    csvRouteQuery([]),
    [{ name: "netuid", schema: { type: "integer", minimum: 0 } }],
  ),
  route(
    "chain-subnet-changes",
    "GET",
    "/api/v1/chain/subnet-changes",
    "/metagraph/chain/subnet-changes.json",
    "Finney registrations, removals, transfers, token symbols and identity edits, newest first. Filter by netuid, kind, inclusive blocks or ISO timestamps. Pass next_cursor to continue. Changes without exact evidence use the first observed block. A null count means unavailable.",
    "short",
    ["chain", "analytics"],
    [],
    [],
  ),
  route(
    "chain-subnet-screener",
    "GET",
    "/api/v1/chain/subnet-screener",
    "/metagraph/chain/subnet-screener.json",
    "Screen and compare every active non-root Finney subnet over 1, 7, 30 or 90 days in one request. Filter and sort by price and delegation returns, net flows and their acceleration, volume, pool depth, the price impact of an exit of a chosen size, emissions, dilution, burns, owner capture, validator concentration, drawdown, volatility, deregistration exposure, registration age, ownership changes, repository activity and probed endpoint health. Each row states its registration, its sample blocks and the reason for every null. A null matches no filter and sorts last. There is no score.",
    "short",
    ["chain", "analytics"],
    csvRouteQuery([]),
    [],
  ),
  route(
    "chain-delegation-returns",
    "GET",
    "/api/v1/chain/delegation-returns",
    "/metagraph/chain/delegation-returns.json",
    "Constant-share delegation returns over 1, 7, 30 or 90 days, best TAO return first. Pass netuid for every permitted validator of a subnet, hotkey for every subnet where it holds a pool, or both. With neither, subnets alone compares every subnet's aggregate. Each row separates alpha growth per share, after validator take, from the alpha price in TAO and TAO in USD. subnets carries the exact start and end blocks, UTC times and prices, and how the validators aggregate to the subnet. Stake flows are not returns. A figure the observations cannot support is null with its reasons. Realized wallet gains are not measured.",
    "short",
    ["chain", "analytics"],
    [],
    [],
  ),
  route(
    "watchlist-changes",
    "GET",
    "/api/v1/chain/watchlist-changes",
    "/metagraph/chain/watchlist-changes.json",
    "What changed on up to 64 subnets over a range of up to 7 days, newest first: registrations, removals, owners, names, repositories, validator take, large stake movements, net stake flow, liquidity and emission. Set the thresholds that make a change worth listing. Each entry gives its block, time, before and after values, subnet registration and whether the block is exact, first observed or measured between two readings. sources says how far each source was read, so an empty list is only no change where every source is measured. Stake moved between keys inside one subnet is not a flow.",
    "short",
    ["chain", "analytics"],
    [],
    [],
  ),
  route(
    "chain-subnet-lifecycle",
    "GET",
    "/api/v1/chain/subnet-lifecycle",
    "/metagraph/chain/subnet-lifecycle.json",
    "Fetch every subnet's registrations and deregistrations across the network (#10263), newest first, from the subnet_lifecycle Neon table. ?window=7d|30d|90d|1y|all (default all — a subnet changes state a handful of times in its lifetime, so a short window is almost always empty). ?limit (<=1000). Pass ?format=csv to download the page as CSV.",
    "short",
    ["chain", "analytics"],
    csvRouteQuery([]),
    [],
  ),
  route(
    "subnet-validators",
    "GET",
    "/api/v1/subnets/{netuid}/validators",
    "/metagraph/subnets/{netuid}/validators.json",
    "Fetch the validators (validator_permit) of one subnet ranked by stake, computed live from the neurons store. Narrow each row to the columns you need with ?fields=hotkey,stake_tao — a comma-separated list of Neuron field names, validated against the published Neuron schema; an unsupported name is a 400. CSV keeps its own fixed column set.",
    "short",
    ["subnets", "analytics"],
    csvRouteQuery([]),
    [{ name: "netuid", schema: { type: "integer", minimum: 0 } }],
  ),
  route(
    "subnet-yield",
    "GET",
    "/api/v1/subnets/{netuid}/yield",
    "/metagraph/subnets/{netuid}/yield.json",
    "Fetch the per-UID emission yield (emission/stake return rate) for one subnet over the current metagraph snapshot, ranked high to low with a distribution summary (subnet aggregate yield, mean, p25/median/p75/p90 percentiles), a validator/miner split, and a per-UID above/below-median label, computed live from the neurons store. Pass ?format=csv to download the ranked neuron rows as CSV.",
    "short",
    ["subnets", "analytics"],
    csvRouteQuery(),
    [{ name: "netuid", schema: { type: "integer", minimum: 0 } }],
  ),
  route(
    "subnet-yield-history",
    "GET",
    "/api/v1/subnets/{netuid}/yield/history",
    "/metagraph/subnets/{netuid}/yield/history.json",
    "Fetch the per-day emission-yield distribution trend for one subnet over a 7d/30d/90d window: the subnet-wide return plus the mean, median, and p25/p75/p90 of the per-UID emission-per-stake yields, one point per day (computed live from the neuron_daily rollup). The time-series companion to /yield and the return-rate twin of /concentration/history. Pass ?format=csv to download the per-day series as CSV.",
    "short",
    ["subnets", "analytics"],
    csvRouteQuery([]),
    [{ name: "netuid", schema: { type: "integer", minimum: 0 } }],
  ),
  route(
    "subnet-miner-fairness",
    "GET",
    "/api/v1/subnets/{netuid}/miner-fairness",
    "/metagraph/subnets/{netuid}/miner-fairness.json",
    "Measure whether a subnet's registered miners actually earn, over a 7d/30d/90d window rather than from a snapshot. Every dashboard publishes a miner count; the median subnet has 99.2% of its non-validator UIDs on zero emission, so that count read as a count of earners is close to fiction. Reports the daily zero rate, how many days each miner UID earned on -- `earned on 0 of 31` and `earned on 3 of 31` are different answers a snapshot collapses -- and emission concentration across controlling ENTITIES (the addresses holding the UIDs) as the headline lens, because a subnet with three operators behind 256 UIDs is not diverse and the per-UID Gini alone hides that. Descriptive only: there is no fairness score, because a high Gini on a subnet whose task genuinely has one best answer is not misconduct. For the subnet's measured validator/miner/burned split -- never assume a split constant -- see /subnets/{netuid}/emission-split/history, which also carries the derived per-day USD legs.",
    "short",
    ["subnets", "analytics"],
    [],
    [{ name: "netuid", schema: { type: "integer", minimum: 0 } }],
  ),
  route(
    "subnet-cost-to-participate",
    "GET",
    "/api/v1/subnets/{netuid}/cost-to-participate",
    "/metagraph/subnets/{netuid}/cost-to-participate.json",
    `Read what one subnet says it takes to participate there, beside what the chain exactly charges to enter. THREE KINDS OF NUMBER, NOT INTERCHANGEABLE. entry_cost is MEASURED on chain and exact -- the registration burn from the burn tier and the validator permit and earning floors from validator-economics, re-served here rather than recomputed. declared_compute is what the subnet's own min_compute file SAYS, which is a declaration and not a measurement of anything: the file is an upstream template and it is filled in inconsistently across the fleet. earnings is what miners on this subnet actually earned, projected from miner-fairness, so a floor-to-run never appears on the page without the distribution that says whether running is worth it. NO COST PER DAY IS PUBLISHED. Of the ${MIN_COMPUTE_SURFACES_REGISTERED} registered declarations ${DECLARATIONS_REQUIRING_A_GPU} ask for a GPU, so crossing the fleet with a rental rate prices hardware most subnets never asked for. THE GPU ANSWER IS FOUR-VALUED: required, not-required, declared-inconsistently (a declared required:False sitting beside a non-zero minimum VRAM or CUDA-core count -- the shape an unedited template field takes, never coerced to either boolean), and null, which means no declaration has been read and is the state most subnets are in. A declared minimum is the floor to RUN, not the spec to EARN, and what the card does not model is served in the payload rather than left on a docs page.`,
    "short",
    ["subnets", "registry"],
    [],
    [{ name: "netuid", schema: { type: "integer", minimum: 0 } }],
  ),
  route(
    "subnet-treasury",
    "GET",
    "/api/v1/subnets/{netuid}/treasury",
    "/metagraph/subnets/{netuid}/treasury.json",
    "Read what one subnet's own published source declares it allocates to a treasury, against what the chain shows. Some subnets take a share of miner emission in their own validator code, applied before emission is ever assigned -- that is not a chain event and no indexer in this ecosystem can see it. THIS IS A DISCLOSED BUSINESS MODEL, NOT A DISCOVERY: the publishable signal is declared_matches_observed, and agreement is the expected result. THREE STATES MUST NOT BE COLLAPSED INTO TWO: no reading at all means nobody has read this subnet's repositories and the response makes no claim about it; a reading with found:false means a repo was read at a specific commit and nothing was allocated, which is evidence; and a reading with a share is a reviewed finding. Every reading cites the commit SHA that was HEAD when it was read, so a claim can be re-derived by someone who does not trust us. Readings a machine produced but no maintainer has checked publish their read status only, never their finding.",
    "short",
    ["subnets", "registry"],
    [],
    [{ name: "netuid", schema: { type: "integer", minimum: 0 } }],
  ),
  route(
    "subnet-owner-capture",
    "GET",
    "/api/v1/subnets/{netuid}/owner-capture",
    "/metagraph/subnets/{netuid}/owner-capture.json",
    "Measure how much of one subnet's emission reaches its owner, per day over a 7d/30d/90d window. Two chain-visible layers: the protocol owner cut (L1, 18%, the same for every subnet) and emission landing on UIDs held by the declared `owner_coldkey` (L2, which varies enormously -- the network median is far above 18%). Also lists those UIDs, each validator's take, and the measured fraction of stake behind them that is NOT the owner's. THIS IS NOT `what the owner takes`: the identity of those nominators (L3) and any treasury cut inside the subnet's own code (L4) are not observable here, and the response says so in `blind_spots`. Every other stakeholder address is reported `unresolved`, which is the honest default and not a finding against them.",
    "short",
    ["subnets", "analytics"],
    [],
    [{ name: "netuid", schema: { type: "integer", minimum: 0 } }],
  ),
  route(
    "subnet-emission-split-history",
    "GET",
    "/api/v1/subnets/{netuid}/emission-split/history",
    "/metagraph/subnets/{netuid}/emission-split/history.json",
    "Fetch the per-day split of one subnet's emission by recipient class over a 7d/30d/90d window: how much went to the owner, to validators, and to miners, one point per day (computed live from the neuron_daily rollup). Each side's share is the subnet's own split that day. Which UIDs were paid as miners and which as validators is read from their incentive and dividends, never from the validator permit, and incentive the runtime withholds from the owner's UIDs is its own leg. The owner's cut is paid OUTSIDE the UID set, so the per-UID rows alone are not all of the emission. Each point also reports how many validator and miner UIDs actually earned anything. Pass ?format=csv to download the per-day series as CSV.",
    "short",
    ["subnets", "analytics"],
    csvRouteQuery([]),
    [{ name: "netuid", schema: { type: "integer", minimum: 0 } }],
  ),
  route(
    "subnet-events",
    "GET",
    "/api/v1/subnets/{netuid}/events",
    "/metagraph/subnets/{netuid}/events.json",
    "Fetch the first-party chain-event stream for one subnet (registrations, stake, weights, axon, delegation, lifecycle, transfers), newest first, from the account_events store filtered by netuid. Optional ?kind= filter and ?block_start/?block_end (block-height range); ?limit (<=1000) / ?offset. Pass ?format=csv to download the page as CSV.",
    "short",
    ["subnets", "analytics"],
    csvRouteQuery([]),
    [{ name: "netuid", schema: { type: "integer", minimum: 0 } }],
  ),
  route(
    "subnet-event-summary",
    "GET",
    "/api/v1/subnets/{netuid}/event-summary",
    "/metagraph/subnets/{netuid}/event-summary.json",
    `Fetch a windowed event summary for one subnet: account_events counts by kind and coarse category, distinct hotkey/coldkey counts, TAO/alpha sums where applicable, first/last evidence bounds, plus a newest-first evidence slice. ?window=7d|30d|90d (default 30d); ?limit caps recent_events (default ${SUBNET_EVENT_SUMMARY_RECENT_LIMIT_DEFAULT}, max ${SUBNET_EVENT_SUMMARY_RECENT_LIMIT_MAX}). Computed live from the account_events store.`,
    "short",
    ["subnets", "analytics"],
    [],
    [{ name: "netuid", schema: { type: "integer", minimum: 0 } }],
  ),
  route(
    "subnet-neuron-history",
    "GET",
    "/api/v1/subnets/{netuid}/neurons/{uid}/history",
    "/metagraph/subnets/{netuid}/neurons/{uid}/history.json",
    "Fetch a UID's per-day metagraph history (stake, trust, consensus, incentive, dividends, emission, rank over time), computed live from the neuron_daily rollup tier. ?window=7d|30d|90d|1y|all.",
    "short",
    ["subnets", "analytics"],
    [],
    [
      { name: "netuid", schema: { type: "integer", minimum: 0 } },
      { name: "uid", schema: { type: "integer", minimum: 0 } },
    ],
  ),
  route(
    "subnet-history",
    "GET",
    "/api/v1/subnets/{netuid}/history",
    "/metagraph/subnets/{netuid}/history.json",
    "Fetch a subnet's per-day aggregate history (neuron/validator counts + stake/emission totals) for sparklines, computed live from the neuron_daily rollup tier. ?window=7d|30d|90d|1y|all.",
    "short",
    ["subnets", "analytics"],
    [],
    [{ name: "netuid", schema: { type: "integer", minimum: 0 } }],
  ),
  route(
    "subnet-identity-history",
    "GET",
    "/api/v1/subnets/{netuid}/identity-history",
    "/metagraph/subnets/{netuid}/identity-history.json",
    "Fetch the append-only on-chain identity timeline for one subnet (#1647): each entry is a SubnetIdentitiesV3 snapshot recorded when any tracked field changed. Newest first; ?limit (<=1000) / ?offset, or ?cursor= for stable keyset paging. Pass ?format=csv to download the page as CSV. Served from the frozen lakehouse export of subnet_identity_history -- no table backs this route, and the export stops where the capture did, so observed_at on each entry says how current it is.",
    "short",
    ["subnets", "analytics"],
    csvRouteQuery([]),
    [{ name: "netuid", schema: { type: "integer", minimum: 0 } }],
  ),
  route(
    "account-summary",
    "GET",
    "/api/v1/accounts/{ss58}",
    "/metagraph/accounts/{ss58}.json",
    "Fetch an account's chain-event aggregates, current subnet registrations and stake, and a bounded signer count with the newest signed transaction. The activity fields qualify the count by the extrinsic index's covered blocks and indicate when the count reached its cap. If a configured source cannot answer, the route returns 503 (account_summary_unavailable).",
    "short",
    ["accounts", "analytics"],
    [],
    [{ name: "ss58", schema: { type: "string" } }],
  ),
  route(
    "account-entities",
    "GET",
    "/api/v1/accounts/{ss58}/entities",
    "/metagraph/accounts/{ss58}/entities.json",
    "Fetch one address's community-contributed entity labels plus every subnet-ownership tie it has via the chain_events SubnetOwnerChanged stream (#6737-#6740) — either side of an automatic conviction-contest transfer. Only tracks transfers, not genesis ownership.",
    "short",
    ["accounts", "analytics"],
    [],
    [{ name: "ss58", schema: { type: "string" } }],
  ),
  route(
    "account-events",
    "GET",
    "/api/v1/accounts/{ss58}/events",
    "/metagraph/accounts/{ss58}/events.json",
    "Fetch the paginated first-party chain-event history for one account (hotkey or coldkey), newest first. Optional ?kind= filter, ?netuid= to scope to one subnet, and ?block_start/?block_end (block-height range); ?limit (<=1000) / ?offset, or ?cursor= for stable keyset paging (#1851). Pass ?format=csv to download the page as CSV.",
    "short",
    ["accounts", "analytics"],
    csvRouteQuery([]),
    [{ name: "ss58", schema: { type: "string" } }],
  ),
  route(
    "account-history",
    "GET",
    "/api/v1/accounts/{ss58}/history",
    "/metagraph/accounts/{ss58}/history.json",
    "Fetch the durable per-day activity series for one account, newest day first, from the hotkey-keyed account_events_daily rollup (#1854). An ss58 with no hotkey activity returns zero days, since the rollup is hotkey-attributed (unlike /events, which matches the hotkey or coldkey). ?netuid filters to one subnet; ?from / ?to are YYYY-MM-DD bounds; ?limit (<=1000) / ?offset.",
    "short",
    ["accounts", "analytics"],
    csvRouteQuery([]),
    [{ name: "ss58", schema: { type: "string" } }],
  ),
  route(
    "account-extrinsics",
    "GET",
    "/api/v1/accounts/{ss58}/extrinsics",
    "/metagraph/accounts/{ss58}/extrinsics.json",
    "Fetch the extrinsics this account signed (matched by signer), newest first, computed live from the extrinsics tier. Optional ?block_start/?block_end (block-height range); ?limit (<=1000) / ?offset, or ?cursor= for stable keyset paging. Pass ?format=csv to download the page as CSV.",
    "short",
    ["accounts", "analytics"],
    csvRouteQuery([]),
    [{ name: "ss58", schema: { type: "string" } }],
  ),
  route(
    "account-transfers",
    "GET",
    "/api/v1/accounts/{ss58}/transfers",
    "/metagraph/accounts/{ss58}/transfers.json",
    "Fetch the native-TAO Balances.Transfer feed for one account, newest first, computed live from the account_events store. ?direction=all|sent|received; optional ?block_start/?block_end (block-height range); ?limit (<=1000) / ?offset, or ?cursor= for stable keyset paging. Pass ?format=csv to download the page as CSV.",
    "short",
    ["accounts", "analytics"],
    csvRouteQuery([]),
    [{ name: "ss58", schema: { type: "string" } }],
  ),
  route(
    "account-funding",
    "GET",
    "/api/v1/accounts/{ss58}/funding",
    "/metagraph/accounts/{ss58}/funding.json",
    "Fetch one account's funding from the chain core's transfer spans: its first five distinct funders (the oldest inbound transfer spans, each with its first transfer's block, event and explorer page, transfers and rao), and the distinct accounts it sent TAO to over the last 216,000 blocks (about 30 days; at most 100 listed, the newest transfer first, with recipient_count counting every one and recipients_capped when the newest 5,000 outbound spans bounded the read). `hub` is true at 25 or more recipients, the fan-out past which the attribution method does not follow a funding path; it describes fan-out only. `coverage` states the block range the spans hold and `coverage_limited` whether the account may predate it, so an earlier funder may exist. Native Balances transfers only. Served live (no static file). With no chain store bound, or before the chain core holds account-event coverage, recipient_count is null, never 0. Mainnet only.",
    "short",
    ["accounts", "analytics"],
    [],
    [{ name: "ss58", schema: { type: "string" } }],
  ),
  route(
    "account-counterparties",
    "GET",
    "/api/v1/accounts/{ss58}/counterparties",
    "/metagraph/accounts/{ss58}/counterparties.json",
    "Fetch the per-counterparty fund-flow rollup for one account — or, with ?counterparty=<ss58>, pair-level native-TAO transfer evidence for one relationship — computed live from the account_events store. ?counterparty switches the route from ranked list mode into relationship drilldown mode; ?limit is 1-100, default 20 in list mode, and default 50 when ?counterparty is present. Pass ?format=csv to download the list-mode leaderboard as CSV; it's rejected alongside ?counterparty since the drilldown returns a single composite object, not rows.",
    "short",
    ["accounts", "analytics"],
    csvRouteQuery([
      {
        name: "counterparty",
        schema: {
          type: "string",
          pattern: "^[1-9A-HJ-NP-Za-km-z]{47,48}$",
          description:
            "Optional second SS58 address: switch from the ranked counterparties list to one relationship drilldown (fund-flow totals plus recent transfer evidence). Must differ from ss58.",
        },
      },
      {
        name: "limit",
        schema: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          description:
            // The "(default 50)" this used to claim for drilldown mode was
            // stale: the handler reads ONE `pageLimit(url)` and passes it to
            // both branches, so both resolve the single published default. A
            // second default stated only in prose is exactly what #10060 set
            // out to remove -- and it is what made #10306's fix look like a
            // narrowing here when it is not.
            "Max counterparties to return in list mode, or max transfer evidence rows in relationship drilldown mode when ?counterparty is present. One page size for both modes.",
        },
      },
    ]),
    [{ name: "ss58", schema: { type: "string" } }],
  ),
  route(
    "account-stake-flow",
    "GET",
    "/api/v1/accounts/{ss58}/stake-flow",
    "/metagraph/accounts/{ss58}/stake-flow.json",
    "Fetch one account's StakeAdded vs StakeRemoved flow per subnet over a recent window (7d/30d/90d): per-subnet net and gross flow with a direction label (accumulating/exiting/churning/idle), plus account totals, an HHI concentration of where the flow is focused, and the dominant subnet — summed live from the account_events store. ?direction=all|in|out filters to inflow (StakeAdded) or outflow (StakeRemoved) only; omitted defaults to all.",
    "short",
    ["accounts", "analytics"],
    [],
    [{ name: "ss58", schema: { type: "string" } }],
  ),
  route(
    "account-stake-moves",
    "GET",
    "/api/v1/accounts/{ss58}/stake-moves",
    "/metagraph/accounts/{ss58}/stake-moves.json",
    "Fetch one account's stake-movement (re-delegation) footprint per subnet over a recent window (7d/30d/90d): each subnet's StakeMoved count with the first and last movement timestamps and the alpha price on the day of the most recent move (from the daily subnet_snapshots rollup), plus account totals, an HHI concentration of where its re-delegation churn is focused, and the dominant subnet — summed live from the account_events store. The account-level companion to GET /api/v1/chain/stake-moves and GET /api/v1/subnets/{netuid}/stake-moves, distinct from net capital flow in GET /api/v1/accounts/{ss58}/stake-flow.",
    "short",
    ["accounts", "analytics"],
    [],
    [{ name: "ss58", schema: { type: "string" } }],
  ),
  route(
    "account-deregistrations",
    "GET",
    "/api/v1/accounts/{ss58}/deregistrations",
    "/metagraph/accounts/{ss58}/deregistrations.json",
    "Fetch one account's neuron-deregistration footprint per subnet over a recent window (7d/30d/90d): each subnet's NeuronDeregistered eviction count with the first and last eviction timestamps, plus account totals, an HHI concentration of where its deregistration activity is focused, and the dominant subnet — DERIVED from UID reuse (the slots where this account was the PREVIOUS holder); NeuronDeregistered has never been emitted by the runtime, the payload's `derivation` block states the lower bound, and `degraded` marks an answer nothing derived. The eviction-side complement to GET /api/v1/accounts/{ss58}/registrations and the account-level companion to GET /api/v1/chain/deregistrations, distinct from GET /api/v1/accounts/{ss58}/subnets (current registration state).",
    "short",
    ["accounts", "analytics"],
    [],
    [{ name: "ss58", schema: { type: "string" } }],
  ),
  route(
    "account-prometheus",
    "GET",
    "/api/v1/accounts/{ss58}/prometheus",
    "/metagraph/accounts/{ss58}/prometheus.json",
    "Fetch one account's Prometheus-endpoint serving footprint per subnet over a recent window (7d/30d/90d): each subnet's PrometheusServed announcement count with the first and last announcement timestamps, plus account totals, an HHI concentration of where its telemetry activity is focused, and the dominant subnet — read from the account_events PrometheusServed stream. A successfully read quiet window returns measured zeros; an unavailable source carries `degraded.reason=unavailable`. Operational activity (announcing a Prometheus telemetry endpoint); the telemetry sibling of GET /api/v1/accounts/{ss58}/serving and the account-level companion to GET /api/v1/chain/prometheus, orthogonal to GET /api/v1/accounts/{ss58}/subnets (registration state).",
    "short",
    ["accounts", "analytics"],
    [],
    [{ name: "ss58", schema: { type: "string" } }],
  ),
  route(
    "account-axon-removals",
    "GET",
    "/api/v1/accounts/{ss58}/axon-removals",
    "/metagraph/accounts/{ss58}/axon-removals.json",
    "Fetch one account's axon-removal footprint per subnet over a recent window (7d/30d/90d): each subnet's AxonInfoRemoved count with the first and last removal timestamps, plus account totals, an HHI concentration of where its teardown activity is focused, and the dominant subnet — read from the account_events AxonInfoRemoved stream, which the runtime has never populated; an empty footprint is marked `degraded` rather than published as a measured zero. The teardown-side complement to GET /api/v1/accounts/{ss58}/serving (axon announcements) and the account-level companion to GET /api/v1/chain/axon-removals, orthogonal to GET /api/v1/accounts/{ss58}/subnets (registration state).",
    "short",
    ["accounts", "analytics"],
    [],
    [{ name: "ss58", schema: { type: "string" } }],
  ),
  route(
    "account-serving",
    "GET",
    "/api/v1/accounts/{ss58}/serving",
    "/metagraph/accounts/{ss58}/serving.json",
    "Fetch one account's axon-serving footprint per subnet over a recent window (7d/30d/90d): each subnet's AxonServed announcement count with the first and last announcement timestamps, plus account totals, an HHI concentration of where its serving activity is focused, and the dominant subnet — summed live from the account_events store. Operational activity (announcing an axon endpoint); the account-level companion to GET /api/v1/chain/serving, orthogonal to GET /api/v1/accounts/{ss58}/subnets (registration state) and GET /api/v1/accounts/{ss58}/registrations (registration events).",
    "short",
    ["accounts", "analytics"],
    [],
    [{ name: "ss58", schema: { type: "string" } }],
  ),
  route(
    "account-weight-setters",
    "GET",
    "/api/v1/accounts/{ss58}/weight-setters",
    "/metagraph/accounts/{ss58}/weight-setters.json",
    "Fetch one account's (validator's) weight-setting footprint per subnet over a recent window (7d/30d): each subnet's WeightsSet count with the first and last set timestamps, plus account totals, an HHI concentration of where its weight-setting activity is focused, and the dominant subnet — summed live from the account_events store. Keyed on the hotkey (the validator submitting weights); the account-level companion to GET /api/v1/chain/weights/setters and GET /api/v1/subnets/{netuid}/weights/setters.",
    "short",
    ["accounts", "analytics"],
    [],
    [{ name: "ss58", schema: { type: "string" } }],
  ),
  route(
    "account-registrations",
    "GET",
    "/api/v1/accounts/{ss58}/registrations",
    "/metagraph/accounts/{ss58}/registrations.json",
    "Fetch one account's neuron-registration footprint per subnet over a recent window (7d/30d/90d): each subnet's NeuronRegistered count with the first and last registration timestamps, plus account totals, an HHI concentration of where its registration activity is focused, and the dominant subnet — summed live from the account_events store. Windowed registration events including re-registrations after a deregistration; the account-level companion to GET /api/v1/chain/registrations, distinct from GET /api/v1/accounts/{ss58}/subnets (current registration state).",
    "short",
    ["accounts", "analytics"],
    [],
    [{ name: "ss58", schema: { type: "string" } }],
  ),
  route(
    "account-subnets",
    "GET",
    "/api/v1/accounts/{ss58}/subnets",
    "/metagraph/accounts/{ss58}/subnets.json",
    "Fetch the subnets where an account's hotkey is currently registered (its cross-subnet footprint), computed live from the neurons store.",
    "short",
    ["accounts", "subnets"],
    [],
    [{ name: "ss58", schema: { type: "string" } }],
  ),
  route(
    "account-portfolio",
    "GET",
    "/api/v1/accounts/{ss58}/portfolio",
    "/metagraph/accounts/{ss58}/portfolio.json",
    "Fetch an address's pool-backed holdings and its current registered memberships. stake_breakdown groups holdings across hotkeys into Root principal and per-subnet alpha, and uses the same stake capture and prices as total_stake_tao. Memberships retain emission, scores, roles, counts and pool yield in netuid/uid order. If any held subnet lacks a price, the subnet stake subtotal and total_stake_tao are null.",
    "short",
    ["accounts", "analytics"],
    [],
    [{ name: "ss58", schema: { type: "string" } }],
  ),
  route(
    "account-positions",
    "GET",
    "/api/v1/accounts/{ss58}/positions",
    "/metagraph/accounts/{ss58}/positions.json",
    ACCOUNT_POSITIONS_DESCRIPTION,
    "short",
    ["accounts", "analytics"],
    [],
    [{ name: "ss58", schema: { type: "string" } }],
  ),
  route(
    "account-subnet-position-history",
    "GET",
    "/api/v1/accounts/{ss58}/subnets/{netuid}/history",
    "/metagraph/accounts/{ss58}/subnets/{netuid}/history.json",
    "Fetch one wallet's position on one subnet over time (the 'Alpha Holdings chart'): one point per snapshot_date with the position's economics (stake, emission, rank, trust, incentive, dividends, coldkey, role) and yield, computed live from the account_position_daily rollup tier. ?window=7d|30d|90d|1y|all.",
    "short",
    ["accounts", "subnets", "analytics"],
    [],
    [
      { name: "ss58", schema: { type: "string" } },
      { name: "netuid", schema: { type: "integer", minimum: 0 } },
    ],
  ),
  route(
    "account-identity",
    "GET",
    "/api/v1/accounts/{ss58}/identity",
    "/metagraph/accounts/{ss58}/identity.json",
    "Fetch the latest-only personal chain identity for one account (epic #4301/5.4), computed live from the account_identity tier. has_identity is false for the common case of an account that never called set_identity.",
    "short",
    ["accounts"],
    [],
    [{ name: "ss58", schema: { type: "string" } }],
  ),
  route(
    "account-identity-history",
    "GET",
    "/api/v1/accounts/{ss58}/identity-history",
    "/metagraph/accounts/{ss58}/identity-history.json",
    "Fetch the append-only diff-tracking timeline for one account's personal chain identity (epic #4301/5.2): each entry is a snapshot recorded when any tracked field changed. Newest first; ?limit (<=1000) / ?offset, or ?cursor= for stable keyset paging. Pass ?format=csv to download the page as CSV.",
    "short",
    ["accounts", "analytics"],
    csvRouteQuery([]),
    [{ name: "ss58", schema: { type: "string" } }],
  ),
  route(
    "account-balance",
    "GET",
    "/api/v1/accounts/{ss58}/balance",
    "/metagraph/accounts/{ss58}/balance.json",
    "Fetch the TAO balance (free + reserved, in TAO) for one account: on mainnet from the producer's newest System.Account pass in typed state, queried_at that pass's observation time; on testnet from the chain at request time with a 60s KV cache. On mainnet `holds` and `freezes` say which pallet holds or freezes how much of it, and why, as read at `holds_block`. Returns 400 on invalid ss58; balance_tao is null when no value can be read (200, consistent with blocks/extrinsics null-on-miss).",
    "short",
    ["accounts"],
    [],
    [{ name: "ss58", schema: { type: "string" } }],
  ),
  route(
    "account-balances",
    "GET",
    "/api/v1/accounts/balances",
    "/metagraph/accounts/balances.json",
    "Fetch the TAO balances of up to 25 accounts at one block. `accounts` is a required comma-separated list of 1-25 SS58 addresses; a repeat is answered once. Every balance is read at the same block of the producer's System.Account pass, named by queried_at_block. An account with no entry is a measured zero. Returns 400 on a missing, oversized or invalid list; with no pass every amount is null (200).",
    "short",
    ["accounts"],
    [],
    [],
  ),
  route(
    "account-balance-history",
    "GET",
    "/api/v1/accounts/{ss58}/balance/history",
    "/metagraph/accounts/{ss58}/balance/history.json",
    "Fetch one account's balance by day. Pages contain changes in free, reserved and frozen TAO with exact rao strings. Total is free plus reserved. Choose a window of 30d, 90d (default), 180d or 365d. It ends today UTC unless before specifies an exclusive UTC date. Pass next_before to fetch the next older page. A carried point opens the page with a previous balance and retains its source_day and block. The account bounds span all stored pages. captured_from is the first day stored for any account and does not guarantee continuous coverage. Earlier balances are unknown. An empty page has no points and degraded marks an unavailable read. Mainnet only.",
    "short",
    ["accounts"],
    [],
    [{ name: "ss58", schema: { type: "string" } }],
  ),
  route(
    "account-performance",
    "GET",
    "/api/v1/accounts/{ss58}/performance",
    "/metagraph/accounts/{ss58}/performance.json",
    "How and why one account's value changed over a window, from public chain records. Values the TAO balance and the account's own stake at the pool's spot price at each UTC day close and the newest block, then reconciles beginning to ending value with deposits, withdrawals, stake transfers, rewards, price change and fees. residual_tao is what the records do not explain. Includes a holding-TAO comparison, concentration over time, first-in first-out gains where the cost is known, an estimated value if sold now, and movements and rewards for export. Stake others delegated is reported apart. A figure without enough evidence is null with a reason. Served live (no static file). Mainnet only. Choose a window of 7d, 30d (default) or 90d.",
    "short",
    ["accounts", "analytics"],
    [],
    [{ name: "ss58", schema: { type: "string" } }],
  ),
  route(
    "account-root-claim",
    "GET",
    "/api/v1/accounts/{ss58}/root-claim",
    "/metagraph/accounts/{ss58}/root-claim.json",
    "Read one account's Root-claim currency across both eras. The legacy block: deprecated per-subnet state with explicit runtime compatibility — only audited node-subtensor v440 is supported; v441+ reports unsupported, other runtimes or failed reads unavailable, with claim_type/hotkeys null; runtime and legacy storage are pinned to a finalized block, checked before the 120s KV cache. The current era (#13163): basket_claims carries the newest BasketClaimed (staked on root), BasketRedeemed (paid to free balance) and BasketClaimDustSkipped events from the ingested event stream with the store's coverage floor — claims flow through Basket* events since Root Reborn (v441), and basket STATE (shares, NAV, holdings) lives on the REST surfaces /api/v1/chain/baskets and /api/v1/validators/{hotkey}/basket. Returns 400 on invalid ss58. Read-only; never submits a claim.",
    "short",
    ["accounts"],
    [],
    [{ name: "ss58", schema: { type: "string" } }],
  ),
  route(
    "account-locks",
    "GET",
    "/api/v1/accounts/{ss58}/locks",
    "/metagraph/accounts/{ss58}/locks.json",
    "One account's conviction locks, Lending collateral and open positions. lock_count counts conviction locks only. lending reports short collateral that remains staked on root, per subnet and per hotkey, plus optional flow clocks. lending_positions lists open shorts, longs and buy longs by subnet. Each reading is independently nullable. Empty arrays in a completed observation mean no matching entries.",
    "short",
    ["accounts"],
    [],
    [{ name: "ss58", schema: { type: "string" } }],
  ),
  route(
    "account-autostake",
    "GET",
    "/api/v1/accounts/{ss58}/autostake",
    "/metagraph/accounts/{ss58}/autostake.json",
    "Fetch one account's autostake: the hotkey its mining incentive is staked to as it is paid on each subnet where it set one as a coldkey (SubtensorModule.AutoStakeDestination), the coldkeys that autostake into it as a hotkey on each subnet (AutoStakeDestinationColdkeys, at most 1,000 a subnet with coldkey_count counting every one), and its newest AutoStakeAdded events (at most 100, newest first, over the event store's coverage). Served live from the state schema's storage values, which the producer reads whole every six hours, and the ingested event stream (no static file). Until the producer has read the autostake maps destination_count and incoming_count are null, never 0; history is null when the event store is unbound. Returns 400 on invalid ss58.",
    "short",
    ["accounts"],
    [],
    [{ name: "ss58", schema: { type: "string" } }],
  ),
  route(
    "pending-coldkey-swaps",
    "GET",
    "/api/v1/accounts/pending-coldkey-swaps",
    "/metagraph/accounts/pending-coldkey-swaps.json",
    "Fetch every in-flight v2 coldkey-swap announcement (#13166): each announcing account with its reserved destination (SubtensorModule.ColdkeySwapReservedDestination), commitment hash and execute block (ColdkeySwapAnnouncements), dispute state (ColdkeySwapDisputes), policy snapshot (ColdkeySwapV2PolicySnapshots) and capture stamp, soonest-executable first, beside the chain-wide announcement/reannouncement delays. Since runtime spec 500 the chain refuses new announcements (SubtensorModule.swap_coldkey now swaps at once, signed by the account being swapped), so this set only drains as the announcements made before then are executed, disputed or cleared. Served live from the coldkey-swaps store; until the engine's swap capture lands the state holds no rows and the response is the schema-stable decline — an empty swaps array with swap_count null (never 0, because an empty list is not a measured swap-free chain) and a null policy.",
    "short",
    ["accounts"],
    [],
    [],
  ),
  route(
    "account-coldkey-swap",
    "GET",
    "/api/v1/accounts/{ss58}/coldkey-swap",
    "/metagraph/accounts/{ss58}/coldkey-swap.json",
    "Fetch one account's v2 coldkey-swap state and key successor lineage (#13166): its in-flight announcement (SubtensorModule.ColdkeySwapAnnouncements and its dispute/reservation/policy companions), the global coldkey-swap successor/root lineage (ColdkeySuccessor / ColdkeyRoot) and the per-subnet hotkey-swap successor/root lineage (HotkeySuccessor / HotkeyRoot), with capture stamps. Served live from the coldkey-swaps store; until the engine's swap and lineage captures land every block declines to null and hotkey_count stays null over an empty list — never 0, because an empty capture is not a measured never-swapped account. Returns 400 on invalid ss58.",
    "short",
    ["accounts"],
    [],
    [{ name: "ss58", schema: { type: "string" } }],
  ),
  route(
    "account-gamma",
    "GET",
    "/api/v1/accounts/{ss58}/gamma",
    "/metagraph/accounts/{ss58}/gamma.json",
    "Fetch one account's gamma: the deposits it owns (as coldkey) or is the hotkey of (SubtensorModule.GammaDeposits), with balance and daily cap, and the spend totals it made as a hotkey or received as a service (GammaSpent), with the exact sums deposited, spent and received, each in u64 atomic units (10^9 gamma to the US dollar) as decimal strings. Each list is empty and its sums null until the gamma capture has observed its map; after that an empty list is a measurement. The GammaMinted, GammaMoved, GammaSpent and GammaDepositClosed events themselves are the account's events route's (?kind=). Returns 400 on invalid ss58.",
    "short",
    ["accounts"],
    [],
    [{ name: "ss58", schema: { type: "string" } }],
  ),
  route(
    "account-proxies",
    "GET",
    "/api/v1/accounts/{ss58}/proxies",
    "/metagraph/accounts/{ss58}/proxies.json",
    "Fetch one account's Proxy-pallet delegation state (#13166): each proxy definition's delegate, variant (the chain's 23-and-growing enum, spelled as the chain spells it) and announcement delay with its capture stamp, ordered by (delegate, proxy_type, delay), plus the account-level reserve (u64 atomic units as a decimal string). Served live from the proxies store; until the engine's Proxy.Proxies capture lands the state holds no rows and the response is the schema-stable decline — an empty proxies array with proxy_count null, never 0, because an empty list is not a measured delegation-free account. `announcements` lists the calls delayed proxies have announced and not yet made, where this account is the proxy or the one acted for, newest first. Returns 400 on invalid ss58.",
    "short",
    ["accounts"],
    [],
    [{ name: "ss58", schema: { type: "string" } }],
  ),
  route(
    "account-multisigs",
    "GET",
    "/api/v1/accounts/{ss58}/multisigs",
    "/metagraph/accounts/{ss58}/multisigs.json",
    "Fetch every multisig an account belongs to (#13166) — as the multisig account itself or as a signatory — each with its resolved signatory set, approval threshold, which side of the membership matched and the capture stamp, ordered by multisig address and store-capped. Served live from the multisigs store; until the engine's Multisig call/event capture lands the state holds no rows and the response is the schema-stable decline — an empty multisigs array with multisig_count null, never 0, because an empty list is not a measured multisig-free account. Returns 400 on invalid ss58.",
    "short",
    ["accounts"],
    [],
    [{ name: "ss58", schema: { type: "string" } }],
  ),
  route(
    "account-relations",
    "GET",
    "/api/v1/accounts/{ss58}/relations",
    "/metagraph/accounts/{ss58}/relations.json",
    `Fetch one account's relations over time: each chain event that set an identity, added or removed a proxy, ran a multisig operation, swapped a key, associated an EVM key, moved a liquidity position or limit order, leased a subnet, contributed to a crowdloan or deposited gamma, naming the account as its account or its counterparty (role), with its decoded arguments — the identity the extrinsic set, and a multisig's signatories and threshold where their hash is the multisig account. Newest first; ?family narrows to one family, and ?limit (default ${RELATIONS_PAGE_DEFAULT}, max ${RELATIONS_PAGE_MAX}) with ?cursor (the previous page's next_cursor) pages. coverage is the block range the answer is complete over: it holds nothing from outside it, and while coverage.derived is false the newest blocks may not be derived yet. With no store bound, coverage and event_count are null and there are no rows. Returns 400 on invalid ss58.`,
    "short",
    ["accounts"],
    [],
    [{ name: "ss58", schema: { type: "string" } }],
  ),
  route(
    "account-children",
    "GET",
    "/api/v1/accounts/{ss58}/children",
    "/metagraph/accounts/{ss58}/children.json",
    "Fetch the live child-hotkey delegation graph for one account (#6723, part of the child-hotkey delegation epic #6721) — every child hotkey this account currently delegates stake-weight to, per subnet, read at the finalized observation with a 120s cache. subnets is null on RPC failure. pending_updates lists PendingChildKeys including scheduled clears with no child entries. An omitted checked subnet has no pending entry. Null means unavailable evidence. The child_key_detail block beside the graph carries the STORED per-hotkey detail (#13166): the account's ChildkeyTake rows, its nonempty pending relations, its threshold bookkeeping and the ChildKeys capture history, read from the child-keys store — null until the engine's child-key capture lands, and on any testnet-addressed read.",
    "short",
    ["accounts"],
    [],
    [{ name: "ss58", schema: { type: "string" } }],
  ),
  route(
    "account-parents",
    "GET",
    "/api/v1/accounts/{ss58}/parents",
    "/metagraph/accounts/{ss58}/parents.json",
    "Fetch the live parent-hotkey delegation graph for one account (#6723, part of epic #6721) — every hotkey currently delegating stake-weight to this account, per subnet, queried from the chain's own ParentKeys storage map at request time with 120s KV cache. subnets is null on RPC failure, distinct from a confirmed empty graph. The child_key_detail block beside the graph carries the STORED per-hotkey detail (#13166): the account's ChildkeyTake rows and its child-keyed ChildKeys capture history, read from the child-keys store — null until the engine's child-key capture lands, and on any testnet-addressed read.",
    "short",
    ["accounts"],
    [],
    [{ name: "ss58", schema: { type: "string" } }],
  ),
  route(
    "evm-address-mapping",
    "GET",
    "/api/v1/evm/address/{h160}",
    "/metagraph/evm/address/{h160}.json",
    "Fetch the H160 -> SS58 address mapping for one EVM address (#6725/#6728; #13165). The stored on-chain association (SubtensorModule.AssociatedEvmAddress; event EvmKeyAssociated) answers when the engine's capture holds the key's owning ss58 — with its capture history in `associations`, newest first and store-capped — otherwise the live AddressMapping EVM precompile's addressMapping(address), queried from the finney RPC at request time with 1h KV cache; `source` says which path answered. ss58 is null when neither resolves. associations is empty with association_count null until the engine's capture lands: an empty list is not a measured never-associated key, so a zero count is never published.",
    "short",
    ["accounts"],
    [],
    [{ name: "h160", schema: { type: "string" } }],
  ),
  route(
    "evm-transactions",
    "GET",
    "/api/v1/evm/transactions",
    "/metagraph/evm/transactions.json",
    "Fetch the newest EVM transactions, newest first, from the chain core's Ethereum.Executed events: each one's hash, block, sender, recipient (the new contract's address on a create), status and exit reason. ?limit caps the page (<=100, default 25); ?cursor passes back next_cursor for the next, older page, and a short page reached the oldest block the chain core holds. Mainnet only. Served live, no static file. Returns 400 on an unusable cursor and 503 when the chain core cannot answer.",
    "short",
    ["chain"],
    [],
  ),
  route(
    "evm-transaction",
    "GET",
    "/api/v1/evm/transactions/{hash}",
    "/metagraph/evm/transactions/{hash}.json",
    "Fetch one EVM transaction by its hash: its Ethereum.Executed event (sender, recipient, status, exit reason), the signed transaction from its Ethereum.transact extrinsic (type, nonce, value, gas limit and price or EIP-1559 fee caps, call data), its logs (its extrinsic's EVM.Log events, in order) and its receipt's gas_used and logs_bloom, which are null until the chain-core lane has posted the block's Ethereum.CurrentReceipts, never 0. Found through the chain core's hash index (migration 0118). Mainnet only. Served live, no static file. Returns 400 on a malformed hash, 404 when the chain core's blocks hold no such transaction, and 503 while the hash index is still filling the blocks held before it or the chain core cannot answer.",
    "short",
    ["chain"],
    [],
    [{ name: "hash", schema: { type: "string" } }],
  ),
  route(
    "sudo-key",
    "GET",
    "/api/v1/sudo/key",
    "/metagraph/sudo/key.json",
    "Fetch the current Sudo::Key holder, queried from the finney RPC at request time with 1h KV cache (re-scoped from the original Senate/Council membership framing — subtensor has no such pallet, #4310). hotkey is null on RPC failure or an unset sudo key. `field_sources` marks hotkey measured and names the storage item behind it (Sudo.Key).",
    "short",
    ["accounts"],
    [],
    [],
  ),
  route(
    "tao-usd",
    "GET",
    "/api/v1/network/tao-usd",
    "/metagraph/network/tao-usd.json",
    "Fetch the TAO/USD index. The TAO/USD index (#9609) -- the current USD price of one TAO with the derivation that produced it, plus the recent series, labelled source `pool_composite` -- COMPOSED off-chain per ADR 0025 (src/tao-usd-index.ts): a LIQUIDITY-WEIGHTED median across three wTAO pools, each read as its 30-minute TWAP rather than a spot price -- two wTAO/WETH pools priced through an ETH/USDC anchor TWAP, and the wTAO/USDC 1% pool priced directly -- rejecting any pool more than 2% from the unweighted median and refusing to publish below a quorum of two pools. The direct USDC pool joined by an ADR 0025 amendment: measured 2026-12-03 it held $898k TVL and traded $211k/day, where on 2026-07-31 all three wTAO/USDC pools traded $81k/day combined and the thin ones mispriced. `latest` carries the whole reading together (price, price_basis, eth_usd, block_number, pool_count and the per-pool breakdown) so the number and its audit trail always describe the same block. A NULL usd_per_tao is a STATED OUTCOME, not a gap: the producer writes price_basis `insufficient_pools` when the quorum was not met, and the schema enforces that pairing as a CHECK constraint -- read it as 'not priceable at that block', never as a zero price. ?window=1h|24h|7d|30d (default 24h), newest first, capped at 2000 points; change_usd/change_pct describe the movement across the RETURNED window over PRICED points only, and are null when there is nothing to compare against. point_count and priced_point_count are reported separately: a gap between them is how a window with unpriceable blocks announces itself. The chain's own TaoUsdPrice (runtime v490) rides beside the index as the `oracle` block, labelled source `chain_oracle` with its TaoUsdPriceFed history (#13164); it is NULL until an oracle capture is observed -- an absent capture is never served as a price. The point_limit_reached and oldest_observed_at fields describe the returned slice. The change_from_observed_at and change_through_observed_at fields identify the priced readings used for the change. Mainnet-only: wrapped TAO on Ethereum has no testnet counterpart.",
    "short",
    ["accounts"],
    [],
    [],
  ),
  route(
    "network-parameters",
    "GET",
    "/api/v1/network/parameters",
    "/metagraph/network/parameters.json",
    "Fetch live global Subtensor protocol/governance parameters (#6343) — TaoWeight, StakeThreshold, PendingChildKeyCooldown — queried from the finney RPC at request time with 300s KV cache. Each field is independently null on its own RPC failure. READ `field_sources` BEFORE CITING ANY VALUE HERE: it labels every field measured (with the storage item behind it) or reconstructed (our arithmetic), and three are reconstructed. `block_emission_tao` and `block_emission_halvings` are derived from TotalIssuance, never read from the `BlockEmission` storage item, which is stale at 1.0 TAO (#8747). `emission_gate_exponent_effective` is the runtime default (3) whenever the storage item is unset, which is its current state on finney — that 3 comes from our source tree, not from chain. `limits` holds network-wide waits and bounds from stored state, mainnet only: transaction rate limits, the admin freeze window, the root unstaking wait, coldkey-swap and subnet delays, and take bounds. Its `runtime_defaults` names the ones the chain holds no value for, which show the runtime's declared default.",
    "short",
    ["accounts"],
    [],
    [],
  ),
  route(
    "randomness",
    "GET",
    "/api/v1/network/randomness",
    "/metagraph/network/randomness.json",
    "Fetch the live drand randomness-beacon status (#6730/#6731) — LastStoredRound, OldestStoredRound — queried from the finney RPC at request time with 30s KV cache. A current-state snapshot, not a history feed. Each field is independently null on its own RPC failure. `field_sources` marks the two rounds measured (Drand.LastStoredRound / Drand.OldestStoredRound) and `stored_round_span` reconstructed — it is our subtraction of them, not a retention window the beacon publishes.",
    "short",
    ["accounts"],
    [],
    [],
  ),
  route(
    "subnet-wallets",
    "GET",
    "/api/v1/subnets/{netuid}/wallets",
    "/metagraph/subnets/{netuid}/wallets.json",
    "Fetch one subnet's declared wallets: the chain-derived owner keys, plus any treasury, burn, payment-collector or multisig address the team has published and somebody has evidenced. EVERY DECLARED WALLET CARRIES ITS source_urls HERE -- reporting an attribution without the evidence is an unsourced allegation, so the proof travels with the claim. `owner` is flagged chain_derived so a consumer can tell a chain read from a human attribution without knowing our schema. Activity is per denomination and never summed across TAO and alpha. An empty list means nothing has been attributed, not that nothing exists.",
    "short",
    ["subnets"],
    [],
    [
      {
        name: "netuid",
        in: "path",
        required: true,
        schema: { type: "integer", minimum: 0, maximum: 65535 },
      },
    ],
  ),
  route(
    "subnet-owner-cut",
    "GET",
    "/api/v1/subnets/{netuid}/owner-cut",
    "/metagraph/subnets/{netuid}/owner-cut.json",
    "Estimate the current owner share over a nominal block count using the latest available emission, split and prices. Historical credits and profit remain unknown. Owner activity measures stake movements by the current owner address on this registration within the trailing window. It can include principal. Mirrors GET /api/v1/subnets/{netuid}/owner-cut.",
    "short",
    ["subnets"],
    [],
    [
      {
        name: "netuid",
        in: "path",
        required: true,
        schema: { type: "integer", minimum: 0, maximum: 65535 },
      },
    ],
  ),
  route(
    "subnet-revenue",
    "GET",
    "/api/v1/subnets/{netuid}/revenue",
    "/metagraph/subnets/{netuid}/revenue.json",
    "Fetch one subnet's external revenue against the TAO the network emits to it: the measured tao_total denominator with its alternates, the observed revenue, and the two ratios. coverage_ratio and subsidy_multiple are NULL whenever revenue is not observed -- the normal case for 126 of 128 subnets -- and a client must render null as 'not observed', never as 0%. Only chain-verified and probe-derived contribute to the headline; every declared surface is listed in `sources` with its own provenance. verification.verified false means the response is not defensible.",
    "short",
    ["subnets"],
    [],
    [
      {
        name: "netuid",
        schema: { type: "integer", minimum: 0, maximum: 65535 },
      },
    ],
  ),
  route(
    "chain-revenue-coverage",
    "GET",
    "/api/v1/chain/revenue-coverage",
    "/metagraph/chain/revenue-coverage.json",
    "Fetch every subnet's revenue coverage in one response. observed_count against subnet_count states how much of the network has a readable revenue figure at all. Subnets with no observed revenue are included with null ratios rather than dropped.",
    "short",
    ["chain"],
    [],
    [],
  ),
  route(
    "subnet-recycled",
    "GET",
    "/api/v1/subnets/{netuid}/recycled",
    "/metagraph/subnets/{netuid}/recycled.json",
    "Fetch the live cumulative TAO recycled for registration on one subnet, queried from the chain's own RAORecycledForRegistration storage map at request time with 600s KV cache. recycled_tao is null on RPC failure; a subnet with zero registrations reads back a real 0.",
    "short",
    ["subnets"],
    [],
    [
      {
        name: "netuid",
        schema: { type: "integer", minimum: 0, maximum: 65535 },
      },
    ],
  ),
  route(
    "subnet-burn",
    "GET",
    "/api/v1/subnets/{netuid}/burn",
    "/metagraph/subnets/{netuid}/burn.json",
    "Fetch the live current registration/burn cost for one subnet (#6321) — the dynamic price between the static min_burn_tao/max_burn_tao bounds already in /subnets/{netuid}/hyperparameters, queried from the chain's own Burn storage map at request time with 120s KV cache. burn_tao is null on RPC failure; a subnet with a genuinely zero burn cost reads back a real 0.",
    "short",
    ["subnets"],
    [],
    [
      {
        name: "netuid",
        schema: { type: "integer", minimum: 0, maximum: 65535 },
      },
    ],
  ),
  route(
    "subnet-burn-history",
    "GET",
    "/api/v1/subnets/{netuid}/burn/history",
    "/metagraph/subnets/{netuid}/burn-history.json",
    "Fetch one subnet's registration-cost series. Registration cost in TAO, newest first. Choose series=metagraph for finalized epoch, daily and latest passes or series=timed for independently sampled prices without a block pin. The default prefers metagraph while available. Use window=all and pass next_before as before with the same series to read older pages. A null series signals unavailable storage. Changes compare returned prices only and are suppressed across distinct or unknown metagraph registrations.",
    "short",
    ["subnets"],
    [],
    [
      {
        name: "netuid",
        schema: { type: "integer", minimum: 0, maximum: 65535 },
      },
    ],
  ),
  route(
    "subnet-holders",
    "GET",
    "/api/v1/subnets/{netuid}/holders",
    "/metagraph/subnets/{netuid}/holders.json",
    `Fetch who owns one subnet's alpha (#9557) — the top coldkeys by alpha held on that netuid, with each holder's share of the subnet total, how many hotkeys they hold it through, and whole-subnet aggregates (distinct holder count, total measured alpha, top5/top10/top20 concentration). The reverse index of /accounts/{ss58}/positions, which reads the same ledger one coldkey (one account) at a time. Distinct from /subnets/{netuid}/concentration, which computes its scalars off neurons.stake_tao and therefore sees REGISTERED UIDs only: this reads nominator_positions, keyed on (coldkey, hotkey, netuid) whether or not the hotkey holds a UID on the subnet, so alpha staked to UNREGISTERED hotkeys is included — on netuid 74, 92 hotkeys carry positions and 10 are registered there, which is the part no other public source reaches without a full-chain map scan. Valued as share_fraction x hotkey_alpha.total_alpha against ONE proven pool pass, and ranked in ALPHA rather than TAO: within a single subnet alpha is already a common unit, so there is no subnet_snapshots price join and none of its up-to-24h staleness — multiply by the subnet's alpha_price_tao for TAO. limit caps the returned rows (default ${SUBNET_HOLDERS_LIMIT_DEFAULT}, max ${SUBNET_HOLDERS_LIMIT_MAX}); holder_count, total_alpha and the three concentration shares are computed across the FULL holder set and then sliced, never over the capped rows, because the top of a sum is not contained in the union of the tops of its addends. TWO STATES DECLINE rather than answer, both with holders:[] plus a degraded.reason and NULL counts: pool_totals_unproven while no hotkey_alpha pass is recorded complete (a partially loaded pool ledger silently UNDERPRICES holders rather than visibly dropping them, so the ranking would be plausible and wrong), and root_not_in_alpha_map for netuid 0, which SubtensorModule::Alpha does not cover at all. A zero in any count is therefore a measured zero, never a decline. Mainnet-only: neither source table carries a network dimension.`,
    "short",
    ["subnets"],
    [],
    [
      {
        name: "netuid",
        schema: { type: "integer", minimum: 0, maximum: 65535 },
      },
    ],
  ),
  route(
    "subnet-surface-history",
    "GET",
    "/api/v1/subnets/{netuid}/surface-history",
    "/metagraph/subnets/{netuid}/surface-history.json",
    `Fetch one subnet's surface audit trail. When one subnet's public surfaces were added, changed or removed, and in which commit (#9612). The registry publishes what a subnet exposes TODAY; this answers when that became true -- the question behind 'did this API move?' and 'when did this subnet stop publishing an OpenAPI spec?'. Each entry names the surface (id, kind, url, name lifted from the recorded overlay), the action (insert, update or delete), the source_commit that produced it, and when it was recorded. A DELETE entry is the only evidence a surface ever existed -- the registry itself carries no trace of a removed surface, which is what makes this trail rather than the surface list the place to ask. IDENTITY IS COALESCED: the upsert path omitted surface_id from its INSERT column list, so 8,831 of the table's 8,892 rows carried a NULL and only the 61 deletes recorded one. Migration 0024 backfilled the column from the overlay's own id -- present on every row -- and the writer now records it, but this route still falls back to the overlay because migrations here are applied by hand and a fresh or restored database will have the nulls back. The overlay itself is READ, not republished: only the fields identifying WHAT changed are lifted out, and a caller wanting the full surface record reads /subnets/{netuid}/surfaces, which is that document's home. surface_count counts distinct surfaces with a recorded mutation, which is NOT the subnet's current surface count -- a deleted surface appears here and not there, and that difference is the point. limit caps the entries (default ${SURFACE_HISTORY_LIMIT_DEFAULT}, max ${SURFACE_HISTORY_LIMIT_MAX}), newest first. A subnet whose surfaces have never changed returns an empty trail, never a 404 -- stability is the common case. Mainnet-only: the registry sync that writes this table is mainnet's.`,
    "short",
    ["subnets"],
    [],
    [
      {
        name: "netuid",
        schema: { type: "integer", minimum: 0, maximum: 65535 },
      },
    ],
  ),
  route(
    "emission-gate-changes",
    "GET",
    "/api/v1/chain/governance/emission-changes",
    "/metagraph/chain/governance/emission-changes.json",
    EMISSION_CHANGES_DESCRIPTION,
    "short",
    ["chain"],
    [],
    [],
  ),
  route(
    "chain-holders",
    "GET",
    "/api/v1/chain/holders",
    "/metagraph/chain/holders.json",
    `Fetch every subnet ranked by alpha-ownership concentration. Every subnet ranked by how concentrated its alpha OWNERSHIP is (#9607) — per subnet: the distinct holder count, the measured alpha total, top1/top5/top10/top20 shares, and the largest holder's coldkey (an ss58 address). The cross-subnet companion to /subnets/{netuid}/holders, which answers this one subnet at a time and so costs 129 requests to compare the network. DISTINCT FROM /chain/concentration, which computes Gini/HHI/Nakamoto off neurons.stake_tao and therefore sees REGISTERED UIDs only — on netuid 74 that is 10 of the 92 hotkeys actually carrying positions. This reads the position ledger, so alpha parked on hotkeys holding no UID is measured rather than invisible, and the two routes disagree by design. ALPHA IS NEVER SUMMED ACROSS SUBNETS: each subnet's alpha is a different token, so total_alpha is reported per subnet and the network rollup carries only dimension-free facts — subnets measured, how many have a single account holding a majority, how many have exactly one holder, and the MEDIAN of the top-1 shares. A cross-subnet total requires pricing each subnet's alpha through its own alpha_price_tao first, which is what /accounts/top-holders does. ?sort=top1_share (default), top5_share, top10_share, top20_share, holder_count or total_alpha; a subnet whose share could not be computed sorts LAST rather than reading as the least concentrated. limit caps the returned subnets (default ${CHAIN_HOLDERS_LIMIT_DEFAULT}, max ${CHAIN_HOLDERS_LIMIT_MAX}) and the max sits above the subnet count so ranking the whole network is one request. DECLINES rather than answering while the hotkey_alpha pool ledger has no complete pass — an empty subnets array with degraded.reason pool_totals_unproven and a NULL subnet_count, never a zero one. Mainnet-only: neither source table carries a network dimension.`,
    "short",
    ["chain"],
    [],
    [],
  ),
  route(
    "failure-reasons",
    "GET",
    "/api/v1/health/failure-reasons",
    "/metagraph/health/failure-reasons.json",
    "Fetch the probe failure-reason mix. WHY surfaces fail, and whether the mix is changing (#9622). surface_checks.classification is the only record of why a probe failed -- live, redirected, transient, rate-limited, timeout, dead, content-mismatch, unsupported, auth-required, across 1,263,089 checks measured 2026-08-06 -- and nothing served that distribution. /health/history/{date} accepts ?classification= as a FILTER over a dated snapshot ('which surfaces were dead on day D'), which is a different question from 'why are surfaces failing'. THIS READS A ROLLUP, NOT THE RAW TABLE, and that is the point: the raw checks are pruned at 30 days, and the pre-existing daily rollup keeps samples/ok_count/uptime_ratio with NO classification -- it records the RATE of failure and discards the REASON, so every day the answer to 'why did this fail' was expiring. Migration 0025 adds surface_failure_daily, backfills it from everything the raw table still held, and the hourly rollup keeps it current under the same rolled-before-prune contract, so this route is both cheap (7,312 rows for 26 days, against a 7-day raw GROUP BY reading 955,783 rows in 1.14s) and no longer capped at the retention window. SUCCESSFUL PROBES ARE COUNTED TOO, because a rate needs its denominator: 400 timeouts is a different story against 500 checks than against 500,000. share is of every probe in the window and failure_share is of the failing ones only, so neither has to be reconstructed from the other, and failure_share is NULL on a succeeding classification rather than zero. redirected is NOT counted as a failure -- a surface answering from a new location is serving, and the probe's own status says so. THE DEPTH IS PUBLISHED: days_covered is counted from the ROWS rather than from the requested window, so a day the prober did not run is absent rather than reported as a day of perfect health, and oldest_day/newest_day say what was actually covered. ?window= is 7d, 30d (default), 90d or 180d -- windows rather than a free hour count, because the source is a DAILY rollup and an arbitrary hour would imply a resolution it does not have; ?netuid= scopes to one subnet and ?kind= to one surface kind, both applied in SQL. An EMPTY window is a measurement, not a decline: it means the prober recorded nothing in that range. Mainnet-only: the registry whose surfaces are probed is mainnet's.",
    "short",
    ["health"],
    [],
    [],
  ),
  route(
    "search-resolve",
    "GET",
    "/api/v1/search/resolve",
    "/metagraph/search/resolve.json",
    "Resolve a pasted query to the chain entities it could name. A block explorer's most common search is an IDENTIFIER, not a question -- an account, a block hash, an extrinsic hash, a netuid -- and every one is recognisable from its shape with no index lookup and no inference. Use this BEFORE /api/v1/search or /api/v1/search/semantic: it answers instantly when the query is an identifier, and returns an empty `matches` when it is not, which is the signal to fall through to corpus search. AMBIGUITY IS RETURNED, NOT GUESSED. `matches` is a list because two inputs have more than one correct reading: a 64-hex string is a block hash OR an extrinsic hash, and a small integer is a netuid AND a block height. Each candidate carries `exact`; `false` means another kind shares the shape, so present the alternatives rather than redirecting. `exact` is NOT an existence claim -- this route looks nothing up. `unambiguous` is true only for a single exact candidate, and is the one field a UI needs to decide between navigating and rendering a choice. An ss58 is checksum-verified, so a one-character typo resolves to NOTHING rather than to an empty account page that reads as 'no activity'. `?q=` is the query; whitespace is trimmed, hex is normalised to lowercase with an 0x prefix. Served live on every network.",
    "short",
    ["search"],
    [],
    [],
  ),
  route(
    "indexer-lag",
    "GET",
    "/api/v1/chain/indexer-lag",
    "/metagraph/chain/indexer-lag.json",
    `Fetch the block-indexing latency card. How long after a block is produced it becomes queryable here (#9620). chain_detail_blocks has carried two clocks since migration 0010 -- observed_at, the chain's own timestamp as the firehose poller read it, and synced_at, the wall clock of the sync handler that wrote the row -- and nothing had ever selected the second: the writer binds it on every row and no route, watchdog or artifact read it back. Their difference is the end-to-end age of a block at the moment it became answerable, which is the headline latency question for an API over a chain. TWO DIFFERENT NUMBERS, NAMED SEPARATELY: write_latency_ms is the distribution of synced_at - observed_at -- how long each block took to land, as min/p50/p95/p99/max/mean over the retained window (nearest-rank percentiles). head_age_ms is now - the newest observed_at: how far behind the lane is RIGHT NOW. They diverge exactly when it matters, because a stalled lane keeps a perfect write-latency distribution -- every block it did write, it wrote promptly -- while its head age climbs without bound, so serving either under the other's name would report a dead lane as healthy. THE WINDOW IS PUBLISHED because the table is pruned on a rolling basis (1,862 contiguous blocks, about 6.2 hours, measured 2026-08-05): the block range and the observed_at bounds ride on every response, so this reads as the RECENT distribution it is rather than a lifetime one. A NEGATIVE LATENCY IS SERVED AS MEASURED, never clamped to zero -- the two timestamps come from two clocks, so under block-author clock skew a block can appear to have been written before it was produced, and clamping would suppress that evidence on the one route whose whole subject is the difference between those clocks. DECLINES rather than answering on an empty table: degraded.reason no_retained_blocks with NULL measurements, because a zero-millisecond lag is the most flattering thing this route could say about a dead pipeline. Mainnet-only: the hot tier is written by the mainnet firehose poller and carries no network column, the same reason every off-mainnet block ref resolves against the lakehouse instead.`,
    "short",
    ["chain"],
    [],
    [],
  ),
  route(
    "chain-concentration-history",
    "GET",
    "/api/v1/chain/concentration/history",
    "/metagraph/chain/concentration/history.json",
    NETWORK_CONCENTRATION_HISTORY_DESCRIPTION,
    "short",
    ["chain"],
    [
      {
        name: "window",
        description: CONCENTRATION_WINDOW_DESCRIPTION,
        schema: { type: "string", enum: CHAIN_CONCENTRATION_HISTORY_WINDOWS },
      },
    ],
    [],
  ),
  route(
    "subnet-price-share-composition",
    "GET",
    "/api/v1/chain/subnet-price-share-composition",
    "/metagraph/chain/subnet-price-share-composition.json",
    "Fetch an estimated artifact-normalized moving-price share composition timeline. Mainnet only; at most 56 closed UTC daily points, six fixed netuids chosen from the newest eligible date with netuid tie-breaking, and one bounded indexed query of existing snapshots. Series identify netuids, not projects across reuse. Each day requires unique netuids, one writing pass for numeric shares (one pool block sample or one snapshot capture, with one persisted writer timestamp), shares on the six-decimal grid (each block share rounded to it) and a total within the rounding envelope. Mixed, malformed, partially normalized, uncaptured, cap-truncated days and missing selected observations are omitted, never zero-filled. Other artifact-normalized price share is the exact residual of one after selected recorded shares, not a stored bucket or a sum of unselected rows. A cold or unavailable store returns a schema-stable decline. Quality is estimated_observed_price_set: these checks do not identify a source artifact or certify complete chain coverage. " +
      LEGACY_EMISSION_SHARE_DESCRIPTION,
    "short",
    ["chain"],
    [],
    [],
  ),
  route(
    "subnet-emission-pipeline-history",
    "GET",
    "/api/v1/subnets/{netuid}/emission-pipeline/history",
    "/metagraph/subnets/{netuid}/emission-pipeline/history.json",
    "Fetch one subnet's emission-pipeline series. One subnet's stored pipeline inputs and legacy price share OVER TIME (#9625). /chain/emission-pipeline decomposes the v440 pipeline for every subnet as of ONE BLOCK; subnet_snapshots has persisted pipeline inputs alongside its legacy emission_share daily since 2026-08-02 -- emission_share, tao_in_pool_tao, the TAO split (tao_in_emission_tao pool-liquidity injection vs excess_tao chain buys), alpha_in/out_emission, miner_burned_fraction, emission_enabled, first_emission_block, alpha_price_tao, each pinned by pipeline_block/pipeline_block_hash -- and no route read the series, so 'was this subnet's miner burn climbing before its emission dropped?' was unanswerable from data already in the table. THE DEPTH IS FIVE DAYS AND THE ROUTE SAYS SO. subnet_snapshots holds 50,762 rows across 409 days; the PIPELINE columns hold 645 across 5 (measured 2026-08-06, 129 subnets a day, no gaps). oldest_day/newest_day and point_count come from the ROWS, not the window requested, and first_captured_day rides on every response so a caller receiving 5 points for a 90d window reads it as 'the series begins here' rather than '85 days were dropped'. A DAY CAN REPEAT THE PREVIOUS DAY'S OBSERVATION, AND THAT IS PUBLISHED. The daily snapshot writer carries the last pipeline capture forward when a fresh one has not landed for that day -- measured 2026-08-06, that day's row was captured at 05:00 UTC carrying block 8777280, yesterday's, while the chain was at 8782513. So two consecutive points can be THE SAME OBSERVATION, and a consumer reading them as two daily samples would conclude a value was flat when it was simply not re-measured. pipeline_block rides on every point, each point declares repeats_previous_observation, and distinct_observations is reported beside point_count -- the number of times the pipeline was actually READ, which is the honest denominator for any claim about how it moved. ?window= is 7d, 30d (default), 90d or 180d -- windows rather than a free day count, because the source is a daily snapshot. An EMPTY series is a measurement, not an error: a subnet registered after the capture began, or a window narrower than the days that exist, both return one legitimately. Mainnet-only: subnet_snapshots carries no network dimension. " +
      LEGACY_EMISSION_SHARE_DESCRIPTION,
    "short",
    ["subnets"],
    [],
    [
      {
        name: "netuid",
        schema: { type: "integer", minimum: 0, maximum: 65535 },
      },
    ],
  ),
  route(
    "subnet-deregistration-ranking-history",
    "GET",
    "/api/v1/subnets/{netuid}/deregistration-ranking/history",
    "/metagraph/subnets/{netuid}/deregistration-ranking/history.json",
    "Fetch one subnet's deregistration-rank trajectory. One subnet's trajectory toward or away from the deregistration bar (#10296). /chain/deregistration-ranking answers the pallet's pruning order AS OF ONE BLOCK; #10285's own argument is that 'a single day's rank is noise, a trend is a warning' -- a subnet owner reading rank 94 learns almost nothing, and reading '94, was 71 a month ago, and the price gap to rank 1 has halved' learns exactly what to act on. THE RANK IS NOT STORED AND MUST NOT BE. subnet_deregistration_daily persists the four MEASURED inputs (moving_price, registered_at_block, subnet_mechanism, network_immunity_period) plus the block they were pinned at, never the derived rank, so a later correction to the pallet rule reaches the whole series instead of leaving a record of the old rule's answers. The ranking is REPLAYED from those inputs on read. SO A ONE-SUBNET SERIES READS EVERY SUBNET'S ROWS: rank is RELATIVE and does not exist in one netuid's row, so each day is loaded whole, ranked, and only then narrowed -- 129 rows a day, ~23,000 at the widest window. rank is NULL while immune (an immune subnet holds no position in the prunable order and reporting one would invent a standing it does not have) with `immune` beside it to tell that from an unreadable rank; ranked_count rides with every rank because 94 means different things in a field of 100 and a field of 128; comparison_price is what the pallet compares -- a FLAT 1.0 for a Stable (SubnetMechanism 0) subnet -- published beside the raw moving_price so the substitution is visible rather than inferred. A DAY CAN REPEAT THE PREVIOUS DAY'S OBSERVATION, AND THAT IS PUBLISHED: pinned_block rides on every point, each point declares repeats_previous_observation, and distinct_observations is reported beside point_count -- the honest denominator for any claim that a rank MOVED, because a rank that was not re-measured must not read as a rank that held steady. WHAT THE SERIES ALREADY SHOWS, replayed against production 2026-08-15 with six days written: netuid 70 sat at rank 1 on 2026-08-10 and 2026-08-11 with registered_at_block 7,787,562; on 2026-08-12 its registered_at_block is 8,825,571 -- 130 blocks before that day's pin -- its moving price is 4.0e-8 and it is immune for another 863,870 blocks. It was deregistered and re-registered, exactly as the ranking had it two days earlier, and its price has climbed back every day since. Netuid 36 inherited rank 1 and has fallen on every one of the six days. Neither fact is visible in a single day's answer. ?window= is 7d, 30d (default), 90d or 180d -- windows rather than a free day count, because the source is a daily lane. oldest_day/newest_day and point_count come from the ROWS, not the window requested, and first_captured_day (2026-08-10) rides on every response so a caller receiving six points for a 90d window reads it as 'the series begins here' rather than '84 days were dropped'. An EMPTY series is a measurement, not an error: a subnet registered after the lane began returns one legitimately. Mainnet-only: subnet_deregistration_daily carries no network dimension.",
    "short",
    ["subnets"],
    [],
    [
      {
        name: "netuid",
        schema: { type: "integer", minimum: 0, maximum: 65535 },
      },
    ],
  ),
  route(
    "chain-burn",
    "GET",
    "/api/v1/chain/burn",
    "/metagraph/chain/burn.json",
    "Fetch registration prices for active subnets at one finalized block, ranked cheapest first. The burn is the TAO cost to register a UID. A team's token burns and validator permits are separate concepts. Membership comes from NetworksAdded, checked against TotalNetworks. All prices use SubtensorModule.Burn at block_number and block_hash. Read queried_at for the UTC request time. The 120-second cache keeps the original block. Older cache entries may omit both block fields. A failed RPC yields an empty ranking with a null pin. Measured zeroes are included. A read_count below subnet_count signals a partial observation. Use /subnets/{netuid}/burn for one subnet.",
    "short",
    ["chain"],
    [],
    [],
  ),
  route(
    "subnet-ownership-history",
    "GET",
    "/api/v1/subnets/{netuid}/ownership-history",
    "/metagraph/subnets/{netuid}/ownership-history.json",
    "One subnet’s ownership changes in time order. Each record identifies its source. `chain-event` means SubnetOwnerChanged, `coldkey-swap` matches both keys of a finalized ColdkeySwapped event, `registration` names a new registration, and `owner-observation` compares state captures. An observation without an exact block is dated by its first capture. observed_through gives the last owner observation.",
    "short",
    ["subnets"],
    [],
    [
      {
        name: "netuid",
        schema: { type: "integer", minimum: 0, maximum: 65535 },
      },
    ],
  ),
  route(
    "subnet-conviction",
    "GET",
    "/api/v1/subnets/{netuid}/conviction",
    "/metagraph/subnets/{netuid}/conviction.json",
    "Fetch the live per-subnet conviction leaderboard (#6638, part of the conviction/ownership-contest tracker epic #4302) — who currently holds the most rolled conviction, i.e. how close the subnet is to an automatic ownership flip. Companion to /ownership-history (that's the event log of past flips; this is the current standings). Rolls the current lock state forward using the CURRENT live-queried unlock_rate/maturity_rate — never a hardcoded figure, both are independently governance-adjustable and confirmed to differ from each other. Read from chain storage at request time, no static file. A subnet with no active challengers/owner lock returns an empty leaderboard, not an error — that's the common case. Each row's is_owner names the lock MAP (OwnerLock or DecayingOwnerLock); is_subnet_owner_hotkey says whether the hotkey is the subnet's SubnetOwnerHotkey, published as owner_hotkey, whichever map holds its lock (null when that read is missing).",
    "short",
    ["subnets"],
    [],
    [
      {
        name: "netuid",
        schema: { type: "integer", minimum: 0, maximum: 65535 },
      },
    ],
  ),
  route(
    "subnet-lease",
    "GET",
    "/api/v1/subnets/{netuid}/lease",
    "/metagraph/subnets/{netuid}/lease.json",
    "Fetch the live subnet-lease state (#6719, part of the subnet-leasing/crowdloan-tracking epic #6717) — whether a subnet is currently under a lease and, if so, its terms + accumulated-but-undistributed alpha dividends, queried from the chain's own SubnetUidToLeaseId/SubnetLeases/AccumulatedLeaseDividends storage maps at request time with 120s KV cache. leased is null (not false) on RPC failure, distinct from a confirmed no-lease (leased:false).",
    "short",
    ["subnets"],
    [],
    [
      {
        name: "netuid",
        schema: { type: "integer", minimum: 0, maximum: 65535 },
      },
    ],
  ),
  route(
    "crowdloans",
    "GET",
    "/api/v1/crowdloans",
    "/metagraph/crowdloans.json",
    "List every crowdloan the chain has ever opened (#8696), with its terms and how much it raised, queried from the Crowdloan pallet's own NextCrowdloanId/Crowdloans storage at request time with 120s KV cache. Not paginated: the collection is bounded by NextCrowdloanId and fetched in one batched storage read. A dissolved crowdloan is omitted, so crowdloan_count can be lower than next_crowdloan_id; a failed chain read yields crowdloan_count null plus a `degraded` block rather than 0 (#9898). Every crowdloan on finney today is finalized, so this is a record of completed raises rather than a feed of open ones — read `finalized` and `end` rather than assuming liveness.",
    "short",
    ["chain"],
  ),
  route(
    "crowdloan-detail",
    "GET",
    "/api/v1/crowdloans/{crowdloan_id}",
    "/metagraph/crowdloans/{crowdloan_id}.json",
    "Fetch one crowdloan's live state (#8696) from the Crowdloan pallet's Crowdloans storage map at request time with 120s KV cache. exists is null (not false) on RPC failure, distinct from a confirmed-absent id (exists:false) — an id can be legitimately absent because dissolve removes the record while NextCrowdloanId keeps counting.",
    "short",
    ["chain"],
    [],
    [
      {
        name: "crowdloan_id",
        schema: { type: "integer", minimum: 0, maximum: 4294967295 },
      },
    ],
  ),
  route(
    "subnet-lease-history",
    "GET",
    "/api/v1/subnets/{netuid}/lease/history",
    "/metagraph/subnets/{netuid}/lease/history.json",
    "Fetch every SubnetLeaseCreated/SubnetLeaseTerminated event one subnet has had (#6719, part of epic #6717), decoded from the account_events stream #6718 started capturing. Served live from the chain_events lakehouse table, no static file. A subnet that has never been leased returns an empty lease_events array, not an error — that's the common case.",
    "short",
    ["subnets"],
    [],
    [
      {
        name: "netuid",
        schema: { type: "integer", minimum: 0, maximum: 65535 },
      },
    ],
  ),
  route(
    "blocks-feed",
    "GET",
    "/api/v1/blocks",
    "/metagraph/blocks.json",
    "Fetch the recent-block feed (newest first) for the block explorer; ?limit (<=100) / ?offset, or ?cursor= for stable keyset paging under head-of-chain inserts (#1851). A conjunctive (AND-ed) filter set (#1991) narrows the feed: ?author=<ss58>, ?spec_version=<n>, ?from / ?to (observed_at epoch-ms), ?block_start / ?block_end (height range), ?min_extrinsics / ?min_events (non-empty blocks). Pass ?format=csv to download the filtered block rows as CSV. Computed live from the first-party blocks tier (#1345).",
    "short",
    ["blocks", "analytics"],
    csvRouteQuery([]),
    [],
  ),
  route(
    "blocks-summary",
    "GET",
    "/api/v1/blocks/summary",
    "/metagraph/blocks/summary.json",
    "Fetch block-production analytics over recent blocks: inter-block time distribution, extrinsic/event throughput, block-author decentralization (concentration over each author's block count), and the spec-version spread. Precomputed by a cron from that network's decoded blocks; schema-stable zeroed card when the projection is cold.",
    "short",
    ["blocks", "analytics"],
    [],
    [],
  ),
  route(
    "block-detail",
    "GET",
    "/api/v1/blocks/{ref}",
    "/metagraph/blocks/{ref}.json",
    "Fetch per-block detail by numeric block_number or 0x block_hash. Computed live from the first-party blocks tier (#1345); 200 with block:null when cold/unknown.",
    "short",
    ["blocks", "analytics"],
    [],
    [{ name: "ref", schema: { type: "string" } }],
  ),
  route(
    "block-extrinsics",
    "GET",
    "/api/v1/blocks/{ref}/extrinsics",
    "/metagraph/blocks/{ref}/extrinsics.json",
    "Fetch the extrinsics in one block (by numeric block_number or 0x block_hash), in natural order; ?limit (<=100) / ?offset. Computed live from the first-party extrinsics tier (#1845); 200 with extrinsics:[] when cold/unknown.",
    "short",
    ["blocks", "analytics"],
    csvRouteQuery([]),
    [{ name: "ref", schema: { type: "string" } }],
  ),
  route(
    "block-events",
    "GET",
    "/api/v1/blocks/{ref}/events",
    "/metagraph/blocks/{ref}/events.json",
    "Fetch the ACCOUNT-ATTRIBUTED events in one block (by numeric block_number or 0x block_hash), in natural order; ?limit (<=1000) / ?offset. This is the curated account_events projection -- a deliberate SUBSET of /api/v1/blocks/{ref}/chain-events (the complete pallet-level stream the block header's event_count counts), narrower by design rather than by loss. 200 with events:[] when cold/unknown.",
    "short",
    ["blocks", "analytics"],
    csvRouteQuery([]),
    [{ name: "ref", schema: { type: "string" } }],
  ),
  route(
    "export-chain-events",
    "GET",
    "/api/v1/export/chain-events",
    "/metagraph/export/chain-events.json",
    "Fetch up to 25,000 chain events, newest first. Filter by pallet and method (event name), or supply before to read strictly below a block. To continue without skipping events in a partially returned block, use /api/v1/chain-events with the same event filters and pass next_cursor as cursor. Only use next_before as before when next_cursor is null. An anonymous export uses 60 units of the shared 60-unit data budget over 60 seconds. See /.well-known/x402 for optional payment and additional headroom. Served live, no static file.",
    "short",
    ["chain", "analytics"],
    [
      {
        name: "limit",
        description: `Maximum events per export (1-${EXPORT_CHAIN_EVENTS_LIMIT_MAX}, default ${EXPORT_CHAIN_EVENTS_LIMIT_DEFAULT}). Even on a short or empty result, check next_cursor first, then next_before. Resume on /api/v1/chain-events.`,
        // Only override the wording. queryParametersFromSchema loads the
        // constraints from the route when a consumer asks for them.
        schema: {},
      },
    ],
  ),
  route(
    "chain-events-feed",
    "GET",
    "/api/v1/chain-events",
    "/metagraph/chain-events.json",
    "Fetch raw pallet events newest first. Filter by pallet, method, block and extrinsic, or use pool_tax_netuid for one non-root subnet's PoolLiquidityTaxed reports. The limit is 1-100 (default 50). Each page reads a bounded window. Even after an empty page, pass next_cursor as cursor or, when absent, next_before as before. Stop when both are null. Use format=csv for this page.",
    "short",
    ["chain", "analytics"],
    csvRouteQuery([
      {
        name: "limit",
        description: `Maximum events per page (1-${CHAIN_EVENTS_LIMIT_MAX}, default ${CHAIN_EVENTS_LIMIT_DEFAULT}). Values outside that range return 400 \`invalid_query\`. Even on a short or empty page, follow next_cursor first, otherwise next_before, until both are null.`,
        // Keep route construction lazy as on the export above.
        schema: {},
      },
    ]),
    [],
  ),
  route(
    "chain-events-stats",
    "GET",
    "/api/v1/chain-events/stats",
    "/metagraph/chain-events/stats.json",
    "Fetch the chain-activity aggregate — the pallet.method event distribution over the most recent N blocks the chain core holds — from the chain core's events. ?blocks sets the window (default 1000, capped 5000); activity is ordered by count descending (top 100). groups counts the returned rows. total_events and total_groups cover the full measured window and are absent when degraded. Backs the get_chain_activity MCP tool. Served live, no static file.",
    "short",
    ["chain", "analytics"],
    [],
    [],
  ),
  route(
    "block-chain-events",
    "GET",
    "/api/v1/blocks/{ref}/chain-events",
    "/metagraph/blocks/{ref}/chain-events.json",
    "Fetch EVERY raw pallet-level event in one block (by numeric block_number; event_index ascending), served live from the chain core's events, genesis to head (no static file). This is the complete stream, so its count matches the block header's own event_count; /api/v1/blocks/{ref}/events is deliberately a SUBSET of it -- the curated account-attributed projection, which is smaller by design and not a loss. A block neither tier can read declines with a typed 503 (block_detail_unavailable) rather than an empty list, because count:0 is indistinguishable from a block that emitted nothing.",
    "short",
    ["blocks", "chain", "analytics"],
    [],
    [{ name: "ref", schema: { type: "string" } }],
  ),
  route(
    "extrinsics-feed",
    "GET",
    "/api/v1/extrinsics",
    "/metagraph/extrinsics.json",
    "Fetch the recent-extrinsic feed (newest first) for the block explorer; ?limit (<=100) / ?offset (or ?cursor= for stable keyset paging, #1851) and a conjunctive filter set (#1846): ?block=<n>, ?signer=, ?call_module=, ?call_function=, ?call_hash= (0x-prefixed 64-hex-char decoded call hash, requires ?call_module= to keep the JSON scan scoped — matches a Multisig approval chain's linked calls, #4322), ?success=true|false, ?block_start/?block_end (block range), ?from/?to (observed_at epoch-ms range). Pass ?format=csv to download the filtered extrinsic rows as CSV. Computed live from the first-party extrinsics tier (#1345).",
    "short",
    ["extrinsics", "analytics"],
    csvRouteQuery([
      {
        name: "call_hash",
        description:
          "Requires call_module so the decoded call-args JSON scan stays scoped.",
        schema: { type: "string", pattern: "^0x[0-9a-fA-F]{64}$" },
      },
    ]),
    [],
  ),
  route(
    "extrinsic-detail",
    "GET",
    "/api/v1/extrinsics/{hash}",
    "/metagraph/extrinsics/{hash}.json",
    "Fetch per-extrinsic detail by 0x extrinsic_hash OR the composite <block_number>-<extrinsic_index> id (the guaranteed-present identifier, since the hash is best-effort/nullable). Computed live from the first-party extrinsics tier (#1345/#1848); 200 with extrinsic:null when cold/unknown/malformed.",
    "short",
    ["extrinsics", "analytics"],
    [],
    [{ name: "hash", schema: { type: "string" } }],
  ),
  route(
    "sudo-calls",
    "GET",
    "/api/v1/sudo",
    "/metagraph/sudo.json",
    "Fetch the root-origin call table, newest first: every call the sudo key dispatched, however it reached the chain (the key is a multisig account, so its calls arrive wrapped in Multisig.as_multi), and the Sudo pallet's own calls, including failed attempts by other accounts. Each row is its extrinsic with the root call as its headline: call_module and call_function name the call Sudo dispatched, call_args its arguments, and success its own result (Sudo.Sudid's sudo_result), not the wrapper's. ?limit (<=100) / ?offset (or ?cursor= for stable keyset paging) and a conjunctive filter set: ?block=<n>, ?call_function= (the dispatched call's name), ?success=true|false, ?block_start/?block_end (block range), ?from/?to (observed_at epoch-ms range). Pass ?format=csv to download the filtered rows as CSV. Computed live from the first-party extrinsics tier (#4310/2.2).",
    "short",
    ["extrinsics", "analytics"],
    csvRouteQuery([]),
    [],
  ),
  route(
    "governance-config-changes",
    "GET",
    "/api/v1/governance/config-changes",
    "/metagraph/governance/config-changes.json",
    "Fetch subtensor's own root-origin hyperparameter/network-config change feed, newest first — the extrinsics feed hardcoded to call_module='AdminUtils' (re-scoped from the original Council/Senate framing; subtensor has no such pallet). ?limit (<=100) / ?offset (or ?cursor= for stable keyset paging) and a conjunctive filter set: ?block=<n>, ?call_function= (e.g. sudo_set_tempo), ?success=true|false, ?block_start/?block_end (block range), ?from/?to (observed_at epoch-ms range). Pass ?format=csv to download the filtered rows as CSV. Computed live from the first-party extrinsics tier (#4310/2.3).",
    "short",
    ["extrinsics", "analytics"],
    csvRouteQuery([]),
    [],
  ),
  route(
    "network-capabilities",
    "GET",
    "/api/v1/networks",
    "/metagraph/networks.json",
    'List every addressable network and what it actually serves. For each network: its canonical id, chain name, every accepted alias, and the route families it serves, does not serve, or serves partially. Answers "can I get chain data on testnet?" without making a request that fails. Reachable under every network prefix (/api/v1/networks, /api/v1/testnet/networks, /api/v1/local/networks) and identical on all of them — it is the one route that never 404s on any network, because it is how you find out what does.',
    "short",
    ["operations"],
  ),
  route(
    "runtime-versions",
    "GET",
    "/api/v1/runtime",
    "/metagraph/runtime.json",
    'Fetch each runtime spec-version transition in the certified block range, ascending by block_number. coverage_from_block and coverage_from_at give the first covered block. coverage_complete is true when the range starts at genesis. Skipped spec numbers and long stretches on one runtime are possible within a complete timeline. The `current` block reports live mainnet and testnet spec versions, the latest Subtensor release, and the derived pending_upgrade state. A missing chain reading yields "unknown". Each transition also carries the block it ended at, a one-line headline from the reviewed notes, its upstream release tag, and how many declarations changed in which pallets; the full notes and difference are at /api/v1/runtime/{spec_version}. Pass ?format=csv for the transition rows.',
    "short",
    ["blocks", "analytics"],
    {
      csvResponse: true,
      parameters: [
        {
          name: "format",
          description:
            "Response format override. Use `csv` to download the transition timeline as text/csv; `json` (default) keeps the response envelope.",
          schema: { type: "string", enum: ["json", "csv"] },
        },
      ],
    },
    [],
  ),
  route(
    "runtime-version",
    "GET",
    "/api/v1/runtime/{spec_version}",
    "/metagraph/runtime/{spec_version}.json",
    "Fetch one runtime spec version: the block and time it went live, how long it ran, reviewed notes on what changed and for whom, the upstream release or commit whose own source declares that spec version, and every pallet, call, event, error, storage item and constant that differs from the version that ran immediately before it. comparison.status is `pending`, with null counts, until both versions' metadata are stored. 200 with version:null for a spec version that never ran on Finney.",
    "short",
    ["blocks", "analytics"],
    [],
    [
      {
        name: "spec_version",
        schema: { type: "integer", minimum: 0, maximum: 999999999 },
      },
    ],
  ),
  route(
    "chain-activity",
    "GET",
    "/api/v1/chain/activity",
    "/metagraph/chain/activity.json",
    "Fetch daily network-activity aggregates (extrinsic/event/block counts, success rate, unique signers) over a 7d or 30d window, newest day first. Computed live from the first-party chain tiers (#1987); schema-stable day_count:0/days:[] when the store is cold.",
    "short",
    ["chain", "analytics"],
    {
      csvResponse: true,
      parameters: [
        { name: "window", schema: { type: "string", enum: ["7d", "30d"] } },
        {
          name: "format",
          description:
            "Response format override. Use `csv` to download the daily activity series as text/csv; `json` (default) keeps the response envelope.",
          schema: { type: "string", enum: ["json", "csv"] },
        },
      ],
    },
    [],
  ),
  route(
    "chain-calls",
    "GET",
    "/api/v1/chain/calls",
    "/metagraph/chain/calls.json",
    "Fetch the extrinsic call-mix breakdown (count + share per call_module, or call_module/call_function with group_by=module_function) over a 7d or 30d window, optionally scoped to one pallet with ?call_module=. When scoped, total_extrinsics and share use the scoped module denominator. Computed live from the first-party extrinsics tier (#1989); schema-stable call_count:0/calls:[] when cold.",
    "short",
    ["chain", "analytics"],
    {
      csvResponse: true,
      parameters: [
        { name: "window", schema: { type: "string", enum: ["7d", "30d"] } },
        {
          name: "group_by",
          schema: { type: "string", enum: ["module", "module_function"] },
        },
        {
          name: "limit",
          schema: { type: "integer", minimum: 1, maximum: 100 },
        },
        { name: "call_module", schema: { type: "string", maxLength: 100 } },
        {
          name: "format",
          description:
            "Response format override. Use `csv` to download the call-mix rows as text/csv; `json` (default) keeps the response envelope.",
          schema: { type: "string", enum: ["json", "csv"] },
        },
      ],
    },
    [],
  ),
  route(
    "chain-signers",
    "GET",
    "/api/v1/chain/signers",
    "/metagraph/chain/signers.json",
    "Fetch the windowed most-active-account leaderboard (signers ranked by ?sort=tx_count or ?sort=total_fee_tao, with total fees/tips + newest signed block) over a 7d or 30d window, optionally scoped to one pallet with ?call_module=. Computed live from the first-party extrinsics tier (#1990); schema-stable signer_count:0/signers:[] when cold.",
    "short",
    ["chain", "analytics"],
    {
      csvResponse: true,
      parameters: [
        { name: "window", schema: { type: "string", enum: ["7d", "30d"] } },
        {
          name: "sort",
          schema: { type: "string", enum: ["tx_count", "total_fee_tao"] },
        },
        {
          name: "limit",
          schema: { type: "integer", minimum: 1, maximum: 100 },
        },
        { name: "call_module", schema: { type: "string", maxLength: 100 } },
        {
          name: "format",
          description:
            "Response format override. Use `csv` to download the signer leaderboard as text/csv; `json` (default) keeps the response envelope.",
          schema: { type: "string", enum: ["json", "csv"] },
        },
      ],
    },
    [],
  ),
  route(
    "chain-transfers",
    "GET",
    "/api/v1/chain/transfers",
    "/metagraph/chain/transfers.json",
    "Fetch network-wide native-TAO transfer analytics over a 7d or 30d window: total Balances.Transfer volume + count, distinct senders/receivers, the top senders and receivers ranked by volume (?limit, <=100), and the top senders' share of total volume. Computed live from the account_events Transfer feed; schema-stable zeros + empty leaderboards when cold. Pass ?format=csv to download the top senders and receivers as one CSV tagged by a `direction` column (the totals + top_sender_share stay JSON-only).",
    "short",
    ["chain", "analytics"],
    csvRouteQuery([]),
    [],
  ),
  route(
    "chain-transfers-daily",
    "GET",
    "/api/v1/chain/transfers/daily",
    "/metagraph/chain/transfers/daily.json",
    "Fetch native-TAO transfers per UTC day. Native-TAO transfers across the whole chain per UTC day: each day's Balances.Transfer count, volume in TAO (rao summed exactly, read as TAO once) and distinct senders and receivers, one row per day, oldest first, from the chain core's transfer spans (migration 0105) and the account index's blocks at each midnight. ?days= is 1-90 whole UTC days ending yesterday (default 30); today is never a row. A day the chain core holds whole with no transfer is a measured zero row; a day outside its coverage is left out, never zeroed, and coverage_complete is false. coverage_from_block is the lowest block the read answers from and observed_at the newest block it holds whole. With no chain store, or a read that fails, the response is the schema-stable decline: rows empty, every count null, degraded set. Mainnet only: the chain core holds finney's chain alone. Returns 400 on a days outside 1-90.",
    "short",
    ["chain", "analytics"],
    [],
    [],
  ),
  route(
    "chain-transfer-pairs",
    "GET",
    "/api/v1/chain/transfer-pairs",
    "/metagraph/chain/transfer-pairs.json",
    "Fetch network-wide directed native-TAO transfer-pair analytics over a 7d or 30d window: total pairable Balances.Transfer volume + count, unique sender/receiver pairs, returned pair count, top-pair share, and top sender -> receiver pairs ranked by ?sort=volume or ?sort=count (?limit, <=100). Computed live from the account_events Transfer feed; schema-stable zeros + an empty pairs list when cold. Pass ?format=csv to download the ranked pairs as CSV (the totals + top_pair_share stay JSON-only).",
    "short",
    ["chain", "analytics"],
    csvRouteQuery([]),
    [],
  ),
  route(
    "chain-stake-flow",
    "GET",
    "/api/v1/chain/stake-flow",
    "/metagraph/chain/stake-flow.json",
    "Fetch network-wide cross-subnet capital flow over a 7d or 30d window: every subnet that moved stake in the window ranked by net StakeAdded minus StakeRemoved TAO (subnets with no stake events in the window are excluded) (biggest net inflow first, ?limit <=100), with per-subnet staked/unstaked/net/gross totals and a direction label, a network rollup, and a distribution (count, mean, min, p25, median, p75, p90, max) of the per-subnet net flow. Computed live from the account_events stake stream; schema-stable zeros + empty leaderboard when cold.",
    "short",
    ["chain", "analytics"],
    {
      csvResponse: true,
      parameters: [
        { name: "window", schema: { type: "string", enum: ["7d", "30d"] } },
        {
          name: "limit",
          schema: { type: "integer", minimum: 1, maximum: 100 },
        },
        {
          name: "format",
          description:
            "Response format override. Use `csv` to download the per-subnet capital-flow leaderboard as text/csv; `json` (default) keeps the response envelope (which also carries the network rollup + net-flow distribution).",
          schema: { type: "string", enum: ["json", "csv"] },
        },
      ],
    },
    [],
  ),
  route(
    "chain-alpha-volume",
    "GET",
    "/api/v1/chain/alpha-volume",
    "/metagraph/chain/alpha-volume.json",
    "Fetch the network-wide rolling 24h buy/sell alpha-volume leaderboard: every subnet that had StakeAdded (buy) or StakeRemoved (sell) volume in the last 24h (subnets with no volume are excluded) ranked by total_volume_tao (biggest market activity first, ?limit <=100), each with the same buy/sell/total volume + sentiment scorecard as GET /api/v1/subnets/{netuid}/volume, plus a network rollup (with its own net/gross sentiment reading) and a distribution (count, mean, min, p25, median, p75, p90, max) of the per-subnet total volume. Computed live from the account_events stream; schema-stable zeros + empty leaderboard when cold. Fixed 24h window (no ?window= param), matching the per-subnet route's own framing.",
    "short",
    ["chain", "analytics"],
    csvRouteQuery([]),
    [],
  ),
  route(
    "chain-weights",
    "GET",
    "/api/v1/chain/weights",
    "/metagraph/chain/weights.json",
    "Fetch network-wide validator weight-setting activity over a 7d or 30d window across the subnets with observed weight-setting activity (subnets with no WeightsSet events are absent): a per-subnet leaderboard (distinct weight-setting validators, WeightsSet event count, and average updates per validator) ranked by total events, a network rollup with the true distinct setter count (a validator setting weights on several subnets counts once) and total events, and a distribution summary (count, mean, min, p25, median, p75, p90, max) of the per-subnet update intensity. `limit` caps the leaderboard (default 20, max 100). Computed live from the account_events WeightsSet stream; schema-stable empty block when cold. Pass ?format=csv to download the per-subnet leaderboard as CSV (the network rollup + intensity distribution stay JSON-only). What the totals count: a WeightsSet event names its subnet by the chain's mechanism storage index (netuid + mechanism x 4096), and a set on any of a subnet's mechanisms counts toward that subnet; a set whose index names no subnet is in no row and no total, so `network.weight_sets` equals GET /api/v1/chain/weights/setters' `weight_sets`.",
    "short",
    ["chain", "analytics"],
    csvRouteQuery([]),
    [],
  ),
  route(
    "chain-weight-setters",
    "GET",
    "/api/v1/chain/weights/setters",
    "/metagraph/chain/weights/setters.json",
    "Fetch the network-wide weight-setter leaderboard over a 7d or 30d window: the individual validators driving consensus across every subnet ranked by activity, each with its total WeightsSet count (summed across every subnet it operates on), its share of the network total, and its first/last set time. `limit` caps the returned page (default 20, max 100); `distinct_setters` always reports the true network-wide total regardless of `limit`. The network-wide companion to GET /api/v1/subnets/{netuid}/weights/setters. Computed live from the account_events WeightsSet stream; schema-stable empty leaderboard when cold. Pass ?format=csv to download the leaderboard as CSV. What the totals count: every WeightsSet event that names a subnet, on any of its mechanisms (the event's storage index is netuid + mechanism x 4096), counted toward that subnet's (netuid, uid) pair; a set whose index names no subnet is in no row and no total, so `weight_sets` here equals GET /api/v1/chain/weights' `network.weight_sets`.",
    "short",
    ["chain", "analytics"],
    csvRouteQuery([]),
    [],
  ),
  route(
    "chain-serving",
    "GET",
    "/api/v1/chain/serving",
    "/metagraph/chain/serving.json",
    "Fetch network-wide axon-serving announcement activity over a 7d or 30d window across the subnets with observed serving activity (subnets with no AxonServed events are absent): a per-subnet leaderboard (AxonServed event count, distinct servers, and average announcements per server) ranked by total announcements, a network rollup with the true distinct server count (a hotkey announcing on several subnets counts once) and total announcements, and a distribution summary (count, mean, min, p25, median, p75, p90, max) of the per-subnet re-announcement intensity. `limit` caps the leaderboard (default 20, max 100). Computed live from the account_events AxonServed stream; schema-stable empty block when cold. Pass ?format=csv to download the per-subnet leaderboard as CSV (the network rollup + intensity distribution stay JSON-only).",
    "short",
    ["chain", "analytics"],
    csvRouteQuery([]),
    [],
  ),
  route(
    "chain-axon-removals",
    "GET",
    "/api/v1/chain/axon-removals",
    "/metagraph/chain/axon-removals.json",
    "Fetch network-wide axon-removal activity over a 7d or 30d window across the subnets with observed removal activity (subnets with no AxonInfoRemoved events are absent): a per-subnet leaderboard (AxonInfoRemoved event count, distinct removers, and average removals per remover) ranked by total removals, a network rollup with the true distinct remover count (a hotkey removing an axon on several subnets counts once) and total removals, and a distribution summary (count, mean, min, p25, median, p75, p90, max) of the per-subnet re-teardown intensity. `limit` caps the leaderboard (default 20, max 100). The teardown-side companion to the axon-announcement GET /api/v1/chain/serving and the network-wide companion to GET /api/v1/subnets/{netuid}/axon-removals. Read from the account_events AxonInfoRemoved stream, which the runtime has never populated; an empty block is marked `degraded` rather than published as a measured zero. Pass ?format=csv to download the per-subnet leaderboard as CSV (the network rollup + intensity distribution stay JSON-only).",
    "short",
    ["chain", "analytics"],
    csvRouteQuery([]),
    [],
  ),
  route(
    "chain-prometheus",
    "GET",
    "/api/v1/chain/prometheus",
    "/metagraph/chain/prometheus.json",
    "Fetch network-wide Prometheus-endpoint serving activity over a 7d or 30d window across the subnets with observed telemetry activity (subnets with no PrometheusServed events are absent): a per-subnet leaderboard (PrometheusServed event count, distinct exporters, and average announcements per exporter) ranked by total announcements, a network rollup with the true distinct exporter count (a hotkey announcing on several subnets counts once) and total announcements, and a distribution summary (count, mean, min, p25, median, p75, p90, max) of the per-subnet re-announcement intensity. `limit` caps the leaderboard (default 20, max 100). The telemetry-endpoint companion to the axon-endpoint GET /api/v1/chain/serving — which subnets run observability infrastructure. Read from the account_events PrometheusServed stream. A successfully read quiet window returns measured zeros; an unavailable source carries `degraded.reason=unavailable`. Pass ?format=csv to download the per-subnet leaderboard as CSV (the network rollup + intensity distribution stay JSON-only).",
    "short",
    ["chain", "analytics"],
    csvRouteQuery([]),
    [],
  ),
  route(
    "chain-registrations",
    "GET",
    "/api/v1/chain/registrations",
    "/metagraph/chain/registrations.json",
    "Fetch network-wide neuron-registration activity over a 7d or 30d window across the subnets with observed registration activity (subnets with no NeuronRegistered events are absent): a per-subnet leaderboard (NeuronRegistered event count, distinct registrants, and average registrations per registrant) ranked by total registrations, a network rollup with the true distinct registrant count (a hotkey registering on several subnets counts once) and total registrations, and a distribution summary (count, mean, min, p25, median, p75, p90, max) of the per-subnet re-registration intensity. `limit` caps the leaderboard (default 20, max 100). Raw registration demand — the account_events companion to the neuron_daily validator-set churn in GET /api/v1/chain/turnover. Computed live from the account_events NeuronRegistered stream; schema-stable empty block when cold. Pass ?format=csv to download the per-subnet leaderboard as CSV (the network rollup + intensity distribution stay JSON-only).",
    "short",
    ["chain", "analytics"],
    csvRouteQuery([]),
    [],
  ),
  route(
    "chain-deregistrations",
    "GET",
    "/api/v1/chain/deregistrations",
    "/metagraph/chain/deregistrations.json",
    "Fetch network-wide neuron-deregistration activity over a 7d or 30d window across the subnets with observed deregistration activity (subnets with no NeuronDeregistered events are absent): a per-subnet leaderboard (NeuronDeregistered event count, distinct deregistered hotkeys, and average deregistrations per hotkey) ranked by total deregistrations, a network rollup with the true distinct hotkey count (a hotkey deregistered on several subnets counts once) and total deregistrations, and a distribution summary (count, mean, min, p25, median, p75, p90, max) of the per-subnet re-deregistration intensity. `limit` caps the leaderboard (default 20, max 100). Raw deregistration/eviction activity — the exit-side companion to GET /api/v1/chain/registrations and the account_events companion to the neuron_daily validator-set churn in GET /api/v1/chain/turnover. DERIVED from UID reuse in the NeuronRegistered stream by a scheduled projection (NeuronDeregistered has never been emitted by the runtime); the payload's `derivation` block states how many window registrations had no observable previous holder, and `degraded` marks an answer nothing derived. Pass ?format=csv to download the per-subnet leaderboard as CSV (the network rollup + intensity distribution stay JSON-only).",
    "short",
    ["chain", "analytics"],
    csvRouteQuery([]),
    [],
  ),
  route(
    "chain-stake-transfers",
    "GET",
    "/api/v1/chain/stake-transfers",
    "/metagraph/chain/stake-transfers.json",
    "Fetch network-wide stake-transfer activity over a 7d or 30d window across the subnets with observed transfer activity (subnets with no StakeTransferred events are absent): a per-subnet leaderboard (StakeTransferred event count, distinct senders, and average transfers per sender) ranked by total transfers, a network rollup with the true distinct sender count (an account transferring stake out of several subnets counts once) and total transfers, and a distribution summary (count, mean, min, p25, median, p75, p90, max) of the per-subnet transfer intensity. `limit` caps the leaderboard (default 20, max 100). The between-coldkeys companion to the within-account re-delegation churn of GET /api/v1/chain/stake-moves — transfer_stake relocates staked alpha from one account to another on the same hotkey (origin leg only), so it moves ownership, not net capital. Computed live from the account_events StakeTransferred stream; schema-stable empty block when cold. Pass ?format=csv to download the per-subnet leaderboard as CSV (the network rollup + intensity distribution stay JSON-only).",
    "short",
    ["chain", "analytics"],
    csvRouteQuery([]),
    [],
  ),
  route(
    "chain-stake-moves",
    "GET",
    "/api/v1/chain/stake-moves",
    "/metagraph/chain/stake-moves.json",
    "Fetch network-wide stake-movement (re-delegation) activity over a 7d or 30d window across the subnets with observed movement activity (subnets with no StakeMoved events are absent): a per-subnet leaderboard (StakeMoved event count, distinct movers, and average movements per mover) ranked by total movements, a network rollup with the true distinct mover count (an account moving stake out of several subnets counts once) and total movements, and a distribution summary (count, mean, min, p25, median, p75, p90, max) of the per-subnet re-move intensity. `limit` caps the leaderboard (default 20, max 100). The re-delegation-churn companion to the net-capital-flow GET /api/v1/chain/stake-flow — move_stake relocates stake between hotkeys/subnets without unstaking, so it is churn, not flow. Computed live from the account_events StakeMoved stream; schema-stable empty block when cold. Pass ?format=csv to download the per-subnet leaderboard as CSV (the network rollup + intensity distribution stay JSON-only).",
    "short",
    ["chain", "analytics"],
    csvRouteQuery([]),
    [],
  ),
  route(
    "chain-fees",
    "GET",
    "/api/v1/chain/fees",
    "/metagraph/chain/fees.json",
    "Fetch fee/tip market analytics — a per-UTC-day fee series (totals, plus averages and exact ordered-offset medians computed over signed extrinsics only) plus a windowed top-fee-payer list — over a 7d or 30d window, optionally scoped to one pallet with ?call_module=. extrinsic_count counts every extrinsic including unsigned inherents; signed_extrinsic_count is the denominator for the averages/medians. Computed live from the first-party extrinsics tier (#1988); schema-stable day_count:0 + empty lists when cold.",
    "short",
    ["chain", "analytics"],
    {
      csvResponse: true,
      parameters: [
        { name: "window", schema: { type: "string", enum: ["7d", "30d"] } },
        {
          name: "limit",
          schema: { type: "integer", minimum: 1, maximum: 100 },
        },
        { name: "call_module", schema: { type: "string", maxLength: 100 } },
        {
          name: "format",
          description:
            "Response format override. Use `csv` to download the daily fee series as text/csv; `json` (default) keeps the response envelope (which also carries top_fee_payers).",
          schema: { type: "string", enum: ["json", "csv"] },
        },
      ],
    },
    [],
  ),
  route(
    "chain-concentration",
    "GET",
    "/api/v1/chain/concentration",
    "/metagraph/chain/concentration.json",
    NETWORK_CONCENTRATION_DESCRIPTION,
    "short",
    ["chain", "analytics"],
    [],
    [],
  ),
  route(
    "chain-concentration-subnets",
    "GET",
    "/api/v1/chain/concentration/subnets",
    "/metagraph/chain/concentration/subnets.json",
    `Fetch every subnet ranked by distribution spread. ${CHAIN_CONCENTRATION_SUBNETS_DESCRIPTION}`,
    "short",
    ["chain", "analytics", "subnets"],
    [],
    [],
  ),
  route(
    "chain-performance",
    "GET",
    "/api/v1/chain/performance",
    "/metagraph/chain/performance.json",
    "Fetch network-wide reward-distribution & score-spread metrics aggregated across all subnets' neurons: reward concentration (Gini, HHI, Nakamoto coefficient, top-percentile shares, entropy) for incentive across all neurons and dividends across validators, plus the p10–p90 spread of the 0–1 trust, consensus, and validator_trust scores, computed live from the neurons store; schema-stable nulls when cold.",
    "short",
    ["chain", "analytics"],
    [],
    [],
  ),
  route(
    "chain-idle-stake",
    "GET",
    "/api/v1/chain/idle-stake",
    "/metagraph/chain/idle-stake.json",
    NETWORK_IDLE_STAKE_DESCRIPTION,
    "short",
    ["chain", "analytics"],
    [],
    [],
  ),
  route(
    "chain-identity-history",
    "GET",
    "/api/v1/chain/identity-history",
    "/metagraph/chain/identity-history.json",
    `Fetch the network-wide recent subnet-identity-change feed (newest first) aggregated across all subnets: the most-recent SubnetIdentitiesV3 changes, each carrying the netuid it belongs to plus the same tracked identity fields as the per-subnet identity-history route, capped to ?limit (default ${CHAIN_IDENTITY_HISTORY_LIMIT_DEFAULT}, max ${CHAIN_IDENTITY_HISTORY_LIMIT_MAX}) and reporting the distinct subnet_count the feed spans, computed from the frozen lakehouse export of subnet_identity_history; schema-stable empty feed when cold.`,
    "short",
    ["chain", "analytics"],
    [],
    [],
  ),
  route(
    "self-health",
    "GET",
    "/api/v1/self-health",
    "/metagraph/self-health.json",
    "metagraphed's OWN uptime: a verdict scoped strictly to our own components (api / site / publish) plus each one's trailing-90-day daily uptime ratios and latest probe state, served from the self_health_daily lakehouse rollup at /api/v1/self-health (no static file). Days with no probe rows are ABSENT, never zero-filled -- a gap means we weren't measuring, not that we were down. Never mixes in third-party subnet-surface health, which is what /api/v1/health covers. The per-component current_ok/http_status/latency_ms/checked_at/note fields are NULL for now, and null here means UNMEASURED, not down: the per-check ticks were written by the indexer box's self-health poller, the box is decommissioned, and only the daily rollup survived it. Synthesizing a current reading from the last frozen tick would state a probe we did not take.",
    "short",
    ["health"],
    [],
    [],
  ),
  route(
    "chain-yield",
    "GET",
    "/api/v1/chain/yield",
    "/metagraph/chain/yield.json",
    "Fetch network-wide emission-yield (return rate) aggregated across all subnets' neurons: the aggregate network return (total emission / total stake), the same split by validator vs miner role, and the count/mean/median/min/max plus p10–p90 spread of the per-neuron emission/stake return, computed live from the neurons store; schema-stable nulls when cold.",
    "short",
    ["chain", "analytics"],
    [],
    [],
  ),
  route(
    "chain-turnover",
    "GET",
    "/api/v1/chain/turnover",
    "/metagraph/chain/turnover.json",
    "Fetch network-wide validator-set turnover across all subnets between the window's start and end neuron_daily snapshots: a per-subnet leaderboard (validators entered, exited, Jaccard retention, and a 0-100 stability score) ranked by gross churn, a network rollup over the union of every subnet's validator hotkeys, and a distribution summary (count, mean, min, p25, median, p75, p90, max) of the per-subnet stability scores. Sort is fixed to most-volatile-first; limit caps the leaderboard (default 20, max 512). Computed live from the neuron_daily rollup; schema-stable zeros when cold. Pass ?format=csv to download the per-subnet leaderboard as CSV (the network rollup + stability distribution stay JSON-only).",
    "short",
    ["chain", "analytics"],
    csvRouteQuery([]),
    [],
  ),
  route(
    "subnet-uptime",
    "GET",
    "/api/v1/subnets/{netuid}/uptime",
    "/metagraph/subnets/{netuid}/uptime.json",
    "Fetch long-term daily uptime history per operational surface for one subnet over a 90d or 1y window (computed live from the surface_uptime_daily rollup). Pass `min_samples` to drop low-sample day rows (daily probe count below the threshold, including zero-sample 'unknown' days) from the history.",
    "short",
    ["health", "subnets", "analytics"],
    csvRouteQuery([]),
    [{ name: "netuid", schema: { type: "integer", minimum: 0 } }],
  ),
  route(
    "registry-leaderboards",
    "GET",
    "/api/v1/registry/leaderboards",
    "/metagraph/registry/leaderboards.json",
    "Fetch registry leaderboards computed live from the store + registry projections + the economics tier. Operational boards: healthiest, fastest-rpc, most-complete, most-enriched, fastest-growing, most-reliable. Economic opportunity boards (for miners/validators): open-slots, cheapest-registration, highest-emission, validator-headroom, biggest-alpha-gain-1d, biggest-alpha-gain-7d. Omit `board` for all boards.",
    "standard",
    ["registry", "analytics", "subnets"],
    [],
    [],
  ),
  route(
    "compare",
    "GET",
    "/api/v1/compare",
    "/metagraph/compare.json",
    `Compare several subnets side by side across the registry structure (completeness + surface counts), the live economics tier, and the live per-subnet health rollup — one call, requested order. \`netuids\` is a required comma-separated list of 1-${NETUID_LIST_MAX_IDS} subnet ids; \`dimensions\` selects a subset of structure,economics,health (default all). Composed live (no static file); for choosing between subnets without N separate detail/economics/health fetches.`,
    "standard",
    ["registry", "subnets", "analytics"],
    [],
    [],
  ),
  route(
    "compare-validators",
    "GET",
    "/api/v1/compare/validators",
    "/metagraph/compare/validators.json",
    "Place several validators side by side by take rate, nominator count, on-chain identity, emission, and trust. Total stake and APY come from each validator's own pools in the stake state. `hotkeys` is a required comma-separated list of 1-16 distinct SS58 validator addresses. `netuid` optionally includes each validator's raw membership row in that subnet (or null with no permit there); its legacy stake_alpha field is voting weight, not an alpha holding. Composed live with the requested order preserved.",
    "standard",
    ["validators", "analytics"],
    [],
    [],
  ),
  route(
    "domains",
    "GET",
    "/api/v1/domains",
    "/metagraph/domains.json",
    "Fetch the per-domain rollup overview: every domain/capability tag in the existing 14-tag taxonomy, each with its member subnet count, total stake, total emission share (a sum of legacy artifact-normalized moving-price shares), and within-domain emission concentration. Computed live from the subnets index + economics tier (no static file). The aggregation layer over the existing ?domain= filter on /api/v1/subnets. " +
      LEGACY_EMISSION_SHARE_DESCRIPTION,
    "standard",
    ["subnets", "analytics"],
    [],
    [],
  ),
  route(
    "domain-summary",
    "GET",
    "/api/v1/domains/{tag}/summary",
    "/metagraph/domains/{tag}/summary.json",
    "Fetch one domain/capability tag's own rollup: member subnet count, total stake, total emission share (a sum of legacy artifact-normalized moving-price shares), and within-domain emission concentration. `tag` must be one of the 14 fixed domain tags (the same enum ?domain= validates on /api/v1/subnets). Computed live from the subnets index + economics tier (no static file). " +
      LEGACY_EMISSION_SHARE_DESCRIPTION,
    "standard",
    ["subnets", "analytics"],
    [],
    [
      {
        name: "tag",
        schema: parameterSchema(enumSchema(DOMAIN_TAGS)),
      },
    ],
  ),
  route(
    "rpc-usage",
    "GET",
    "/api/v1/rpc/usage",
    "/metagraph/rpc/usage.json",
    "Fetch RPC reverse-proxy usage analytics — request volume, latency p50/p95, failover + error rate, cache-hit rate, per-endpoint distribution, and bounded time buckets for heatmaps — over a 7d or 30d window (computed live from the store telemetry).",
    "short",
    ["rpc", "analytics", "operations"],
    [],
    [],
  ),
  route(
    "freshness",
    "GET",
    "/api/v1/freshness",
    "/metagraph/freshness.json",
    "Fetch freshness and staleness state.",
    "short",
    ["operations"],
  ),
  route(
    "source-health",
    "GET",
    "/api/v1/source-health",
    "/metagraph/source-health.json",
    "Fetch upstream source health.",
    "short",
    ["operations"],
  ),
  route(
    "evidence",
    "GET",
    "/api/v1/evidence",
    "/metagraph/evidence-ledger.json",
    "Fetch public evidence ledger.",
    "standard",
    ["evidence"],
    listQuery("claims"),
  ),
  route(
    "subnet-evidence",
    "GET",
    "/api/v1/subnets/{netuid}/evidence",
    "/metagraph/evidence/{netuid}.json",
    "Fetch public evidence ledger claims for one subnet.",
    "standard",
    ["evidence", "subnets"],
    listQuery("claims"),
    [{ name: "netuid", schema: { type: "integer", minimum: 0 } }],
  ),
  route(
    "changelog",
    "GET",
    "/api/v1/changelog",
    "/metagraph/changelog.json",
    "Fetch latest generated change summary.",
    "short",
    ["operations"],
  ),
  route(
    "source-snapshots",
    "GET",
    "/api/v1/source-snapshots",
    "/metagraph/source-snapshots.json",
    "Fetch source input hashes and counts.",
    "standard",
    ["operations"],
    listQuery("sources"),
  ),
  route(
    "rpc-endpoints",
    "GET",
    "/api/v1/rpc/endpoints",
    "/metagraph/rpc-endpoints.json",
    "Fetch Bittensor RPC endpoint status.",
    "short",
    ["rpc"],
    listQuery("endpoints"),
  ),
  route(
    "rpc-pools",
    "GET",
    "/api/v1/rpc/pools",
    "/metagraph/rpc/pools.json",
    "Fetch endpoint pool scores.",
    "short",
    ["rpc"],
    listQuery("rpc-pools"),
  ),
  route(
    "endpoint-pools",
    "GET",
    "/api/v1/endpoint-pools",
    "/metagraph/endpoint-pools.json",
    "Fetch generalized endpoint pool scores.",
    "short",
    ["endpoints"],
    listQuery("endpoint-pools"),
  ),
  route(
    "endpoint-incidents",
    "GET",
    "/api/v1/endpoint-incidents",
    "/metagraph/endpoint-incidents.json",
    "Fetch probe-derived endpoint incidents.",
    "short",
    ["endpoints", "health"],
    listQuery("endpoint-incidents"),
  ),
  route(
    "incidents",
    "GET",
    "/api/v1/incidents",
    "/metagraph/incidents.json",
    "Fetch recent cross-subnet downtime incidents reconstructed from probe history over a 7d or 30d window (computed live from the store). Pair with /api/v1/health for the overall status summary.",
    "short",
    ["health", "analytics"],
    listQueryWith(
      "incidents",
      Object.entries(LIST_QUERY_ROUTE_EXTRAS["/api/v1/incidents"]).map(
        ([name, schema]) => ({ name, schema: parameterSchema(schema) }),
      ),
    ),
  ),
  route(
    "schemas",
    "GET",
    "/api/v1/schemas",
    "/metagraph/schemas/index.json",
    "Fetch captured schema index.",
    "standard",
    ["schemas"],
  ),
  route(
    "adapter",
    "GET",
    "/api/v1/adapters/{slug}",
    "/metagraph/adapters/{slug}.json",
    "Fetch adapter-backed public metrics.",
    "short",
    ["adapters"],
    [],
    [{ name: "slug", schema: { type: "string", pattern: "^[a-z0-9-]+$" } }],
  ),
  route(
    "search",
    "GET",
    "/api/v1/search",
    "/metagraph/search.json",
    "Fetch compact search index.",
    "standard",
    ["search"],
    listQuery("documents"),
  ),
  route(
    "search-index",
    "GET",
    "/api/v1/search-index",
    "/metagraph/search-index.json",
    "Fetch the slim search index — the same documents as /search without the per-document token blobs, for fast browser typeahead and listing.",
    "standard",
    ["search"],
    listQuery("documents"),
  ),
  route(
    "contracts",
    "GET",
    "/api/v1/contracts",
    "/metagraph/contracts.json",
    "Fetch artifact contract metadata.",
    "standard",
    ["contracts"],
    listQuery("contracts"),
  ),
  route(
    "openapi",
    "GET",
    "/api/v1/openapi.json",
    "/metagraph/openapi.json",
    "Fetch OpenAPI 3.1 contract.",
    "standard",
    ["contracts"],
  ),
  route(
    "build",
    "GET",
    "/api/v1/build",
    "/metagraph/build-summary.json",
    "Fetch generated build summary.",
    "short",
    ["operations"],
  ),
];

/**
 * Every HTTP method the registered routes actually use, derived from
 * {@link API_ROUTES} rather than listed (#9092).
 *
 * The route index publishes each route's method and constrains it against this
 * set. It was a hardcoded `"GET"` literal until POST /api/v1/ask was
 * registered -- the same "every route is a GET" assumption that lived in the
 * OpenAPI drift check and in validate-api's dispatcher, and that kept the
 * AI-native layer out of the contract. Deriving it means adding a route with a
 * new verb updates the constraint by construction.
 *
 * Sorted so the generated contract is stable regardless of declaration order.
 */
export const API_ROUTE_METHODS = [
  ...new Set(API_ROUTES.map((entry) => entry.method)),
].sort() as [string, ...string[]];

// ── feed routes (#8703) ─────────────────────────────────────────────────────
//
// The feed system (src/feeds.ts, #741) shipped complete and undocumented: no
// contract entry, no OpenAPI path, no autodiscovery tag. We built distribution
// infrastructure and then did not distribute it.
//
// WHY THIS IS A SEPARATE REGISTRY AND NOT MORE API_ROUTES ENTRIES. API_ROUTES
// is the ARTIFACT-BACKED route table: workers/api.ts derives its dispatcher
// from it (each entry resolves to an `artifact_path` it serves and wraps in the
// success envelope), and validate-api.ts asserts `checks.length ===
// API_ROUTES.length` over exactly that. Feeds are neither — they are rendered
// live from artifacts by a dedicated handler, and they emit RSS/Atom/JSON Feed
// documents with NO envelope at all. Adding them to API_ROUTES would register
// phantom artifact paths in the dispatcher and break the validator's invariant,
// to describe routes it cannot actually check. So they get their own list,
// surfaced in the contract artifact under `feeds` and in OpenAPI as their own
// paths.
//
// EVERY FAMILY src/feeds.ts SERVES MUST APPEAR HERE. tests/feed-contract.test.ts
// derives the expected set from parseFeedPath itself and fails if one is
// missing, so a future seventh feed cannot ship undocumented the way the first
// six did. That test is why this list is six entries and not the four the issue
// asked for: `watch` was already live and unlisted, and `upgrades` landed in
// #8702.

/** The three feed serializations, as content types. */
export const FEED_CONTENT_TYPES_BY_FORMAT = {
  rss: "application/rss+xml",
  atom: "application/atom+xml",
  json: "application/feed+json",
} as const;

/**
 * Query parameters every feed family accepts, emitted from the same Zod object
 * the router parses with (#10218).
 *
 * These were the last raw-JSON-Schema parameter declarations on the surface --
 * the second vocabulary #10073 deleted everywhere else, surviving because the
 * feed table is its own array and nothing swept it. The consequence was
 * measurable: all 24 published feed paths declared `limit` maximum 50 and
 * nothing enforced it, so `?limit=51` answered 200 with a full page.
 *
 * The PROSE stays here, per parameter, for the same reason it does on every
 * other route -- it names what the items are, which the vocabulary cannot.
 */
const FEED_COMMON_PARAMETERS = [
  {
    name: "tag",
    description:
      "Return only items carrying this tag (e.g. `upgrade`, `incident`, `subnet`). Exact match against the item's `tags` array.",
    schema: parameterSchema(FEED_QUERY_SCHEMAS.common.shape.tag),
  },
  {
    name: "since",
    // The feed-specific opening is written here because it names what the
    // items ARE, which the vocabulary cannot. The ORDERING half is appended
    // from `orderingNote`, the same declaration `blockBoundSchema` and
    // `daySchema` read (#10219) -- a second copy of that sentence is exactly
    // the drift this epic removes, and 41 published pairs all say it the same
    // way because only one of them says it.
    description:
      "Inclusive lower bound on item timestamps, as an ISO-8601 date (`2026-06-01`, a whole UTC day) or date-time with an explicit offset. Malformed values are a 400, never silently ignored." +
      orderingNote("first"),
    schema: parameterSchema(FEED_QUERY_SCHEMAS.common.shape.since),
  },
  {
    name: "until",
    description:
      "Inclusive upper bound, same format as `since`. A bare date covers the whole named UTC day." +
      orderingNote("last"),
    schema: parameterSchema(FEED_QUERY_SCHEMAS.common.shape.until),
  },
  {
    name: "limit",
    description: `Maximum items to return (1-${FEED_LIMIT_MAX}). Defaults to ${FEED_LIMIT_MAX}.`,
    schema: parameterSchema(FEED_QUERY_SCHEMAS.common.shape.limit),
  },
];

function feedRoute(
  id: string,
  kind: string,
  pathValue: string,
  description: string,
  extra: {
    pathParameters?: Row[];
    queryParameters?: Row[];
  } = {},
) {
  return {
    id,
    // The FeedTarget kind parseFeedPath resolves this path to. The derived
    // contract test matches on this, not on the path string, so a path rename
    // cannot silently orphan an entry.
    kind,
    method: "GET",
    path: pathValue,
    description,
    cache: "medium",
    tags: ["feeds"],
    formats: QUERY_ENUMS.feedFormat,
    path_parameters: extra.pathParameters ?? [],
    query_parameters: [
      ...FEED_COMMON_PARAMETERS,
      ...(extra.queryParameters ?? []),
    ],
  };
}

export const FEED_ROUTES = [
  feedRoute(
    "feed-registry",
    "registry",
    "/api/v1/feeds/registry",
    'The site-wide "what changed" feed: subnets, surfaces, and coverage added, removed, renamed, or updated in the metagraphed registry, plus Bittensor runtime upgrade activity (#8702). Served as RSS 2.0, Atom 1.0, or JSON Feed 1.1 — append `.rss`/`.atom`/`.json`, or negotiate with the `Accept` header on the bare path. Use `?tag=upgrade` to narrow to runtime upgrades alone.',
  ),
  feedRoute(
    "feed-incidents",
    "incidents",
    "/api/v1/feeds/incidents",
    "Operational incidents across Bittensor subnet surfaces — probe-detected downtime only, never hand-authored. Same three serializations and window/tag filters as the registry feed.",
  ),
  feedRoute(
    "feed-gaps",
    "gaps",
    "/api/v1/feeds/gaps",
    "Ranked subnet enrichment targets: missing surfaces, contributor lanes, and the recommended next action for each. The contributor-facing view of registry coverage debt.",
  ),
  feedRoute(
    "feed-upgrades",
    "upgrades",
    "/api/v1/feeds/upgrades",
    "Bittensor runtime upgrade activity (#8702): subtensor releases, observed mainnet/testnet spec-version changes, and BIT documents. Reports observed states only — the foundation publishes no deploy schedule, so this feed carries what has happened and never when something will.",
  ),
  feedRoute(
    "feed-revenue",
    "revenue",
    "/api/v1/feeds/revenue",
    "Movement in subnet revenue coverage (#10480): material coverage-ratio moves, provenance changes, newly-readable revenue surfaces, and revenue surfaces that STOP returning a figure. The last is the reason this feed exists -- a feed that silently stops is indistinguishable from a subnet that never had revenue, and those are very different facts. Every item states what was observed and never why. Also folded into the registry feed, where `?tag=revenue` narrows to exactly these.",
  ),
  feedRoute(
    "feed-wallets",
    "wallets",
    "/api/v1/feeds/wallets",
    "Movement across declared subnet wallets (#10512): new attributions, maintainer reviews, material treasury flow, and OUTBOUND MOVEMENT FROM AN ADDRESS DECLARED UNSPENDABLE. That last item is the highest-consequence thing this API emits: it states the published claim, the observed movement and the delta between them, names our own misattribution as a possible explanation, and asserts nothing about intent. Do not repeat one without its reading. Also folded into the registry feed, where `?tag=wallets` narrows to exactly these.",
  ),
  feedRoute(
    "feed-watch",
    "watch",
    "/api/v1/feeds/watch",
    "A personal watchlist feed built entirely from the URL: `?ids=s7,s64` selects subnets by netuid. Registry changes and incidents for the named entities only. There is no server-side subscription — anyone holding the URL sees which entities it tracks, so treat it as unlisted rather than private.",
    {
      queryParameters: [
        {
          name: "ids",
          description:
            "Comma-separated kind-prefixed entities: `s<netuid>` (subnet), `v<hotkey>` (validator), `a<ss58>` (account). Up to 50 per URL (WATCH_MAX_IDS in src/feeds.ts; more is a 413). Validator/account ids are accepted and counted toward that cap but produce no items yet — no change-tracking source exists for them.",
          schema: parameterSchema(FEED_QUERY_SCHEMAS.ids),
        },
      ],
    },
  ),
  feedRoute(
    "feed-subnet",
    "subnet",
    "/api/v1/feeds/subnets/{netuid}",
    "One subnet's combined feed: its registry changes and its surface incidents, merged chronologically. The per-subnet counterpart to the registry and incidents feeds.",
    {
      pathParameters: [
        {
          name: "netuid",
          description: "Subnet netuid.",
          schema: { type: "integer", minimum: 0 },
        },
      ],
    },
  ),
];

/**
 * The realtime firehose's published path (#11045) -- a registry-of-one, like
 * the feeds: an event stream, not the artifact envelope. The OpenAPI emitter,
 * the contract-drift gate, and the exact path counts all read this one name;
 * workers/api.ts dispatches the same string as a literal because the
 * api-coverage sweep extracts dispatch paths lexically.
 */
export const CHAIN_STREAM_OPENAPI_PATH = "/api/v1/chain/stream";

/** The network dimension, shared by the contract artifact and the API index. */
function networkContractBlock() {
  return {
    aliases: NETWORK_ALIASES,
    data_aliases: DATA_NETWORK_ALIASES,
    default: "mainnet",
    path_form: "/api/v1/{network}/...",
    note: "Omit the network segment for mainnet. `finney` aliases `mainnet` and `test` aliases `testnet`. `local` is served but hosts no registry data — it returns a setup pointer for a self-run node.",
    mainnet_only_route_count: MAINNET_ONLY_ROUTE_PATHS.length,
  };
}

/** The feed entries shared by the contract artifact and the API index. */
function feedContractEntries() {
  return FEED_ROUTES.map((entry) => ({
    id: entry.id,
    kind: entry.kind,
    method: entry.method,
    path: entry.path,
    description: entry.description,
    formats: entry.formats,
    content_types: entry.formats.map(
      (format) =>
        FEED_CONTENT_TYPES_BY_FORMAT[
          format as keyof typeof FEED_CONTENT_TYPES_BY_FORMAT
        ],
    ),
    public: true,
    path_parameters: entry.path_parameters,
    query_parameters: entry.query_parameters,
  }));
}

// ── network addressing (#8698) ──────────────────────────────────────────────
//
// Multi-network addressing has worked since it shipped — `/api/v1/testnet/...`
// serves testnet data — and openapi.json said nothing about it, so anyone
// generating a typed client from our published spec got one that could not
// address testnet and had no way to learn it existed.
//
// THE ALIAS LIST IS THE ROUTER'S. `NETWORK_ALIASES` below is consumed by both
// the spec generator here and workers/api.ts's own NETWORKS map, and
// tests/network-addressing.test.ts asserts they agree — so adding a network
// without updating the spec fails CI rather than shipping a spec that lies.
//
// WHY A PATH PARAMETER AND NOT A SERVER VARIABLE. Both are legal OpenAPI and
// the issue allows either. Our network segment sits INSIDE the path
// (`/api/v1/testnet/coverage`), while every path in this document already
// carries its own `/api/v1` prefix. Expressing it as a server variable would
// mean moving `/api/v1` out of all 178 paths and into `servers` — a breaking
// reshape of the whole document, and one that also changes every existing
// generated client's method paths. The `{network}` variant is additive: the
// mainnet paths keep their exact current form, and a client that wants testnet
// gets a second, explicitly-enumerated operation.
const NETWORK_ALIASES = ["finney", "local", "mainnet", "test", "testnet"];

// Aliases that address hosted registry DATA. `local` is deliberately excluded:
// it is a per-developer subtensor we cannot enumerate or host, and
// /api/v1/local/... returns a setup pointer rather than registry data.
// Advertising it here would tell a generated client it can fetch subnets from
// it, which is false. It stays served, and documented in prose, but it is not
// offered as a data-bearing target.
const DATA_NETWORK_ALIASES = ["finney", "mainnet", "test", "testnet"];

/**
 * Route templates served on mainnet only.
 *
 * DERIVED, NOT HAND-WRITTEN: produced by running workers/api.ts's own
 * isMainnetOnlyApiPath over every API_ROUTES template, and held to that by
 * tests/network-addressing.test.ts, which fails when the two disagree in
 * either direction. A hand-copied version of this list was wrong by 77 entries
 * on the first attempt, which is exactly why it is proven rather than trusted.
 *
 * 99 of 188 routes. #8700 took 19 out, in two steps.
 *
 * First the 13 LIVE chain-storage routes (burn, recycled, lease, crowdloans,
 * balance, root-claim, children, parents, sudo key, EVM address mapping,
 * network parameters, randomness): their storage keys are chain-agnostic
 * twox128 hashes and testnet runs the same runtime, so only the endpoint was
 * ever mainnet-specific.
 *
 * Then the 6 chain-HISTORY routes (blocks, extrinsics and their
 * sub-resources), once the decode lane began filling `chain_testnet` beside
 * `chain` and the cold-tier readers learned which namespace to read. They and
 * the chain-events family are mainnet-only again since that lane retired with
 * the lakehouse: nothing ingests testnet, so served there they could only
 * answer 503 for data no lane writes (CHAIN_HISTORY_MAINNET_ONLY_ROUTE_PATHS).
 *
 * What remains is mainnet-only because of the DATA behind it — the curated
 * registry, the AI indexes, the hot tier, and the analytics and chain-events
 * families whose readers have no network dimension yet — which is a real
 * constraint rather than a hardcoded endpoint.
 */
export const MAINNET_ONLY_ROUTE_PATHS: readonly string[] = [
  // The chain core holds finney's chain alone.
  "/api/v1/evm/transactions",
  "/api/v1/chain/transfers/daily",
  "/api/v1/evm/transactions/{hash}",
  // The AI-native layer (#9092). The embedded corpus and the retrieval index
  // are built from mainnet registry data, so a testnet-addressed question has
  // nothing to answer from. /api/v1/surfaces/{surface_id}/verify is NOT here:
  // it probes a URL off the surface record, which testnet has too.
  "/api/v1/ask",
  "/api/v1/search/semantic",
  // #9967: a webhook subscription and an alert trigger are per-CALLER records
  // in one control store, with no network column and no testnet counterpart --
  // a testnet-addressed request would be served the mainnet record. The router
  // already refuses it; this is the contract half of that same statement, and
  // network-addressing asserts the two equal in both directions.
  "/api/v1/webhooks/subscriptions/{id}",
  "/api/v1/alerts/triggers/{id}",
  // #9402: subnet_burn_history has no network dimension, so a testnet-addressed
  // request would be served MAINNET prices. Declared rather than silently wrong.
  "/api/v1/subnets/{netuid}/burn/history",
  // #9557: nominator_positions and hotkey_alpha are both written by mainnet-only
  // lanes and carry no network column, so a testnet-addressed request would be
  // served MAINNET holders. Same posture as /accounts/{ss58}/positions below,
  // which reads the first of those two tables.
  "/api/v1/subnets/{netuid}/holders",
  "/api/v1/chain/subnet-price-share-composition",
  // #13162: app.subnet_mechanisms has no network column -- a testnet-addressed
  // request would be served MAINNET mechanisms the day the registry fills.
  "/api/v1/subnets/{netuid}/mechanisms",
  // #13163: app.subnet_alpha_dividends and state.stake_locks have no network
  // column -- a testnet-addressed request would be served MAINNET accruals
  // and locks the day the captures fill.
  "/api/v1/subnets/{netuid}/alpha-dividends",
  "/api/v1/accounts/{ss58}/locks",
  // state.balance_days carries no network dimension: the balance pass reads
  // finney's System.Account.
  "/api/v1/accounts/{ss58}/balance/history",
  // state.stake_shares and market.pool_samples hold finney alone.
  "/api/v1/accounts/{ss58}/performance",
  // state.storage_values and the chain-detail event stream are the finney
  // lane's: no network column.
  "/api/v1/accounts/{ss58}/autostake",
  // #13166: app.coldkey_swap_announcements, app.coldkey_swap_policy and
  // app.key_successors have no network column -- a testnet-addressed request
  // would be served MAINNET swap state the day the captures fill.
  "/api/v1/accounts/pending-coldkey-swaps",
  "/api/v1/accounts/{ss58}/coldkey-swap",
  // #13166: the proxies and multisig relations have no network column -- a
  // testnet-addressed request would be served MAINNET delegations the day
  // the captures fill.
  "/api/v1/accounts/{ss58}/proxies",
  "/api/v1/accounts/{ss58}/multisigs",
  // ADR 0029 phase 5: the relation reads pin network 'finney' by
  // construction (src/pg-relations.ts); a testnet twin would serve mainnet's
  // relations.
  "/api/v1/accounts/{ss58}/relations",
  "/api/v1/admin-actions",
  // state.gamma_spent and state.gamma_deposits carry no network dimension.
  "/api/v1/accounts/{ss58}/gamma",
  "/api/v1/gamma/spends",
  // #13163: the basket routes serve the newest completed FINNEY capture by
  // construction (the loader pins network='finney'); a testnet twin would
  // advertise captures the lane does not take for it.
  "/api/v1/subnets/{netuid}/baskets",
  "/api/v1/chain/baskets",
  "/api/v1/chain/baskets/returns",
  "/api/v1/chain/baskets/coverage",
  "/api/v1/validators/{hotkey}/basket",
  "/api/v1/validators/{hotkey}/basket/history",
  // #13164: market.pool_samples and state.gamma_network, gamma_deposits and
  // subnet_services have no network column -- a testnet-addressed request
  // would be served MAINNET Gamma state.
  "/api/v1/subnets/{netuid}/gamma",
  "/api/v1/subnets/{netuid}/gamma/history",
  "/api/v1/chain/gamma",
  "/api/v1/gamma/deposits",
  "/api/v1/subnets/{netuid}/services",
  // MET-7365: state.subnet_emission_splits / state.subnet_lifecycle_states
  // carry no network dimension.
  "/api/v1/subnets/{netuid}/emission-split",
  "/api/v1/subnets/{netuid}/emission-recipients",
  "/api/v1/chain/emission-splits",
  // market.pool_samples, market.chain_samples and
  // state.mech_weight_delegates carry no network dimension.
  "/api/v1/subnets/{netuid}/pool",
  "/api/v1/chain/economics",
  "/api/v1/subnets/{netuid}/weight-delegates",
  // The runtime-API reads ask the deployment's mainnet endpoint only.
  "/api/v1/subnets/{netuid}/swap-quote",
  "/api/v1/chain/stake-fee",
  "/api/v1/accounts/{ss58}/baskets",
  "/api/v1/validators/{hotkey}/basket/live",
  "/api/v1/subnets/{netuid}/lending",
  "/api/v1/accounts/{ss58}/lending",
  // MET-7365: state.commitments carries no network dimension either.
  "/api/v1/subnets/{netuid}/commitments",
  "/api/v1/subnets/{netuid}/commitments/{hotkey}",
  // state.hotkey_alpha_epochs and state.stake_shares carry no network
  // dimension.
  "/api/v1/subnets/{netuid}/alpha-pools",
  "/api/v1/subnets/{netuid}/alpha-pools/{hotkey}",
  "/api/v1/subnets/{netuid}/alpha-pools/{hotkey}/history",
  // state.subnets, state.neuron_registrations and state.relation_events
  // carry no network dimension, and the transfer read is finney's.
  "/api/v1/subnets/{netuid}/owner-links",
  // state.subnets and state.subnet_identities carry no network dimension.
  "/api/v1/subnets/{netuid}/timeline",
  // The insider score rests on the insider signals, mainnet only.
  "/api/v1/subnets/{netuid}/insider-score",
  // The insider daily lane reads mainnet's signals into a table with no
  // network dimension.
  "/api/v1/subnets/{netuid}/insider-score/history",
  "/api/v1/chain/insider-scores",
  // state.metagraph_epochs and state.weights carry no network dimension,
  // and the funder read is finney's.
  "/api/v1/subnets/{netuid}/insider-signals",
  // #13165: market.pool_samples has no network column -- a testnet-addressed
  // request would be served MAINNET balancer state.
  "/api/v1/subnets/{netuid}/swap",
  "/api/v1/subnets/{netuid}/alpha-assets",
  // state.storage_values carries no network dimension.
  "/api/v1/subnets/{netuid}/collateral",
  // state.weight_commits carries no network dimension.
  "/api/v1/subnets/{netuid}/weight-commits",
  // #13165: the LimitOrders relation events have no network column either.
  "/api/v1/subnets/{netuid}/limit-orders",
  // #9607: the cross-subnet twin, reading the same two mainnet-only tables.
  "/api/v1/chain/holders",
  // #9717: `neurons` has no network column (verified against the live table:
  // netuid, uid, hotkey, coldkey, ... and nothing naming a chain), so a
  // testnet-addressed request would be served MAINNET distributions. Declared
  // rather than left to 404 incidentally because no testnet artifact exists --
  // an explicit decline says WHY, and the reason is a property of the data.
  "/api/v1/chain/concentration/subnets",
  // #9609: wrapped TAO on Ethereum has no testnet counterpart, and the table
  // carries no network column.
  "/api/v1/network/tao-usd",
  // #9612: written by the registry sync, which is mainnet's.
  "/api/v1/subnets/{netuid}/surface-history",
  // #9615: the sampler that writes these tables reads finney.
  "/api/v1/chain/governance/emission-changes",
  // #9622: the rollup this reads is aggregated from probes of REGISTRY
  // surfaces, and the registry is mainnet's -- the same reason /health and
  // /health/trends are already here.
  "/api/v1/health/failure-reasons",
  // #9620: chain_detail_blocks is the mainnet firehose poller's own hot tier
  // and carries no network column -- the same reason resolveChainDetail sends
  // every off-mainnet block ref to the lakehouse rather than consulting the store.
  "/api/v1/chain/indexer-lag",
  // #9628: neuron_daily carries no network dimension, and /chain/concentration
  // is already mainnet-only for the same reason.
  "/api/v1/chain/concentration/history",
  // #9625: subnet_snapshots carries no network dimension, so a testnet-
  // addressed request would be served MAINNET pipeline captures.
  "/api/v1/subnets/{netuid}/emission-pipeline/history",
  // #10296: subnet_deregistration_daily carries no network dimension either,
  // and a testnet-addressed request would be served MAINNET rankings.
  "/api/v1/subnets/{netuid}/deregistration-ranking/history",
  "/api/v1/economics/trends",
  "/api/v1/health",
  "/api/v1/subnets/{netuid}/health",
  "/api/v1/health/trends",
  "/api/v1/subnets/{netuid}/health/trends",
  "/api/v1/subnets/{netuid}/health/percentiles",
  "/api/v1/subnets/{netuid}/health/incidents",
  "/api/v1/subnets/{netuid}/trajectory",
  "/api/v1/subnets/{netuid}/concentration",
  "/api/v1/subnets/{netuid}/performance",
  "/api/v1/subnets/{netuid}/idle-stake",
  "/api/v1/subnets/{netuid}/performance/history",
  "/api/v1/subnets/{netuid}/concentration/history",
  "/api/v1/subnets/{netuid}/turnover",
  "/api/v1/subnets/{netuid}/stake-flow",
  "/api/v1/subnets/{netuid}/volume",
  "/api/v1/subnets/{netuid}/ohlc",
  "/api/v1/subnets/{netuid}/stake-quote",
  // Mainnet-only by construction rather than policy: the floors are derived
  // against StakeThreshold, TaoWeight and Burn read out of finney storage at
  // request time, so a testnet-addressed question has nothing to answer from.
  "/api/v1/subnets/{netuid}/validator-economics",
  "/api/v1/subnets/{netuid}/validator-economics/history",
  "/api/v1/validators/economics",
  "/api/v1/subnets/movers",
  "/api/v1/validators",
  "/api/v1/validators/operators",
  "/api/v1/accounts/directory",
  "/api/v1/accounts",
  "/api/v1/validators/{hotkey}",
  "/api/v1/validators/{hotkey}/nominators",
  "/api/v1/validators/{hotkey}/history",
  "/api/v1/subnets/{netuid}/metagraph",
  "/api/v1/subnets/{netuid}/neurons/{uid}",
  "/api/v1/subnets/{netuid}/hyperparameters",
  "/api/v1/subnets/{netuid}/validators",
  "/api/v1/subnets/{netuid}/yield",
  "/api/v1/subnets/{netuid}/emission-split/history",
  "/api/v1/subnets/{netuid}/owner-capture",
  "/api/v1/subnets/{netuid}/treasury",
  "/api/v1/subnets/{netuid}/cost-to-participate",
  "/api/v1/subnets/{netuid}/miner-fairness",
  "/api/v1/subnets/{netuid}/yield/history",
  "/api/v1/subnets/{netuid}/events",
  "/api/v1/subnets/{netuid}/neurons/{uid}/history",
  "/api/v1/subnets/{netuid}/history",
  "/api/v1/subnets/{netuid}/identity-history",
  "/api/v1/accounts/{ss58}",
  "/api/v1/accounts/{ss58}/entities",
  "/api/v1/accounts/{ss58}/events",
  "/api/v1/accounts/{ss58}/history",
  "/api/v1/accounts/{ss58}/extrinsics",
  "/api/v1/accounts/{ss58}/transfers",
  "/api/v1/accounts/{ss58}/counterparties",
  "/api/v1/accounts/{ss58}/funding",
  "/api/v1/accounts/{ss58}/stake-flow",
  "/api/v1/accounts/{ss58}/stake-moves",
  "/api/v1/accounts/{ss58}/deregistrations",
  "/api/v1/accounts/{ss58}/prometheus",
  "/api/v1/accounts/{ss58}/axon-removals",
  "/api/v1/accounts/{ss58}/serving",
  // NOT /api/v1/chain/serving or /chain/prometheus (#11419): both moved to a
  // per-network projection card, so every chain with a decode lane serves its
  // own. Their per-SUBNET and per-ACCOUNT siblings stay here -- those are
  // selective reads with no lane, and their cold tier names `chain.*` directly.
  "/api/v1/accounts/{ss58}/weight-setters",
  "/api/v1/accounts/{ss58}/registrations",
  "/api/v1/accounts/{ss58}/subnets",
  "/api/v1/accounts/{ss58}/portfolio",
  "/api/v1/accounts/{ss58}/positions",
  "/api/v1/accounts/{ss58}/subnets/{netuid}/history",
  "/api/v1/accounts/{ss58}/identity",
  "/api/v1/accounts/{ss58}/identity-history",
  "/api/v1/sudo",
  "/api/v1/governance/config-changes",
  "/api/v1/runtime",
  "/api/v1/runtime/{spec_version}",
  "/api/v1/chain/axon-removals",
  "/api/v1/chain/concentration",
  "/api/v1/chain/performance",
  "/api/v1/chain/idle-stake",
  "/api/v1/chain/identity-history",
  "/api/v1/self-health",
  "/api/v1/chain/yield",
  "/api/v1/chain/turnover",
  "/api/v1/subnets/{netuid}/uptime",
  "/api/v1/registry/leaderboards",
  "/api/v1/compare",
  "/api/v1/compare/validators",
  "/api/v1/domains",
  "/api/v1/domains/{tag}/summary",
  "/api/v1/rpc/usage",
  "/api/v1/incidents",
  // #9754: the curated registry, metagraphed's own build documents, and the
  // network-less store reads over them. All 65 already returned 404 on every
  // non-default network -- they fell through to an artifact read and the absent
  // testnet artifact answered `artifact_not_found`, an incident code for a
  // contract decision. Declared here so the answer is `not_found` naming
  // mainnet, and so `artifact_not_found` on testnet means something again.
  //
  // Proven before declared: every template was probed against /api/v1/testnet,
  // the parameterised ones with real ids, and all 65 returned 404. See
  // isRegistryOnlyApiPath in workers/api.ts for the reason each group is here.
  "/api/v1",
  "/api/v1/profiles",
  "/api/v1/subnets/{netuid}/profile",
  "/api/v1/subnets/{netuid}/overview",
  "/api/v1/agent-catalog",
  "/api/v1/agent-catalog/{netuid}",
  "/api/v1/surfaces",
  "/api/v1/subnets/{netuid}/surfaces",
  "/api/v1/endpoints",
  "/api/v1/subnets/{netuid}/endpoints",
  "/api/v1/candidates",
  "/api/v1/subnets/{netuid}/candidates",
  "/api/v1/providers",
  "/api/v1/providers/{slug}",
  "/api/v1/providers/{slug}/endpoints",
  "/api/v1/coverage-depth",
  "/api/v1/surfaces/{surface_id}/verify",
  "/api/v1/chain/emission-pipeline",
  // Same economics blob as its sibling above, built from the mainnet registry
  // index and carrying no network dimension (#10285).
  "/api/v1/chain/deregistration-ranking",
  // The same economics blob again: one network-wide reading at its block.
  "/api/v1/chain/tokenomics",
  // #10447: the revenue numerator is read from curated per-subnet surface
  // records, which exist only for mainnet. Declared rather than left to answer
  // `artifact_not_found`, which would report a contract decision as an incident.
  "/api/v1/chain/revenue-coverage",
  "/api/v1/subnets/{netuid}/revenue",
  // #10488: registry-derived for the same reason as `revenue` -- both read the
  // ENTITY registry plus SubnetOwner, and testnet has no entity records.
  "/api/v1/subnets/{netuid}/wallets",
  "/api/v1/subnets/{netuid}/owner-cut",
  "/api/v1/registry/summary",
  "/api/v1/lineage",
  "/api/v1/fixtures",
  "/api/v1/fixtures/{surface_id}",
  "/api/v1/agent-resources",
  "/api/v1/curation",
  "/api/v1/gaps",
  "/api/v1/review/gaps",
  "/api/v1/subnets/{netuid}/gaps",
  "/api/v1/review/profile-completeness",
  "/api/v1/review/adapter-candidates",
  "/api/v1/review/enrichment-queue",
  "/api/v1/review/enrichment-evidence",
  "/api/v1/review/enrichment-targets",
  // #11227: the sweep reads REGISTRY surfaces, and the registry is mainnet's.
  "/api/v1/review/attribution-candidates",
  "/api/v1/health/history/{date}",
  "/api/v1/subnets/{netuid}/weights",
  "/api/v1/subnets/{netuid}/weights/setters",
  // #9391: state.weights has no network column.
  "/api/v1/subnets/{netuid}/weights/similarity",
  // state.weights has no network column.
  "/api/v1/subnets/{netuid}/weight-matrix",
  "/api/v1/subnets/{netuid}/serving",
  "/api/v1/subnets/{netuid}/prometheus",
  "/api/v1/subnets/{netuid}/stake-transfers",
  "/api/v1/subnets/{netuid}/stake-moves",
  "/api/v1/subnets/{netuid}/registrations",
  "/api/v1/subnets/{netuid}/axon-removals",
  "/api/v1/subnets/{netuid}/deregistrations",
  "/api/v1/accounts/top-holders",
  "/api/v1/accounts/balances",
  "/api/v1/subnets/{netuid}/hyperparameters/history",
  "/api/v1/subnets/{netuid}/lifecycle",
  "/api/v1/chain/delegation-returns",
  "/api/v1/chain/subnet-screener",
  "/api/v1/chain/subnet-changes",
  "/api/v1/chain/watchlist-changes",
  "/api/v1/chain/subnet-lifecycle",
  "/api/v1/subnets/{netuid}/event-summary",
  "/api/v1/subnets/{netuid}/ownership-history",
  "/api/v1/subnets/{netuid}/conviction",
  "/api/v1/subnets/{netuid}/lease/history",
  "/api/v1/freshness",
  "/api/v1/source-health",
  "/api/v1/evidence",
  "/api/v1/subnets/{netuid}/evidence",
  "/api/v1/changelog",
  "/api/v1/source-snapshots",
  "/api/v1/rpc/endpoints",
  "/api/v1/rpc/pools",
  "/api/v1/endpoint-pools",
  "/api/v1/endpoint-incidents",
  "/api/v1/schemas",
  "/api/v1/adapters/{slug}",
  "/api/v1/search",
  "/api/v1/search-index",
  "/api/v1/contracts",
  "/api/v1/openapi.json",
  "/api/v1/build",
  // Chain history is mainnet-only while no other network is ingested
  // (src/chain-history-routes.ts), and served off mainnet again, from this
  // same derivation, in the change that ingests one.
  ...CHAIN_HISTORY_MAINNET_ONLY_ROUTE_PATHS,
];

// Parameters whose value space is finite and enumerable at build time. Anything
// else makes an artifact unbakeable BY DEFINITION rather than by effort -- the
// key space of {ref}/{ss58}/{hash}/{uid}/{h160} is every block, account,
// extrinsic and address that has ever existed.
const BOUNDED_ARTIFACT_PARAMS: ReadonlySet<string> = new Set(["netuid", "tag"]);

/**
 * Artifact path template -> the live route that answers it, for artifacts that
 * are computed live AND unbounded, i.e. the ones for which NO file is ever
 * written at any key.
 *
 * Both halves of that predicate matter. `computed` alone is not enough: a
 * computed artifact whose parameters are bounded ({netuid}, {tag}) IS baked to
 * R2 by scripts/bake-computed-artifacts.ts and must still be read from there.
 * It is the unbounded ones that no build can ever produce.
 *
 * DERIVED from the two contracts above rather than listed, for the same reason
 * COMPUTED_ARTIFACT_IDS is: a third hand-maintained list is how a route gets
 * renamed and leaves a stale orphan behind.
 */
const LIVE_ONLY_ARTIFACT_ROUTES: ReadonlyMap<string, string> = new Map(
  PUBLIC_ARTIFACTS.filter(
    (entry) =>
      entry.computed &&
      [...entry.path.matchAll(/\{(\w+)\}/g)].some(
        (m) => !BOUNDED_ARTIFACT_PARAMS.has(m[1]!),
      ),
  ).flatMap((entry) => {
    const live = API_ROUTES.find((r) => r.artifact_path === entry.path);
    return live ? [[entry.path, live.path] as [string, string]] : [];
  }),
);

/**
 * The live route serving this artifact path, when the artifact is computed live
 * with unbounded parameters -- otherwise null.
 *
 * A caller that gets a route back should NOT read R2 for the artifact: nothing
 * has ever written it, and nothing ever will. `/metagraph/blocks/{ref}.json` is
 * the case that made this worth having -- every request for it cost one R2
 * GetObject miss (two when the pointer names a run prefix) before answering the
 * 404 that was knowable without asking, and the site's own block pages link it,
 * so crawlers walk it continuously (#9485).
 */
export function liveOnlyArtifactRoute(artifactPath: string): string | null {
  return LIVE_ONLY_ARTIFACT_ROUTES.get(artifactPath) ?? null;
}

const MAINNET_ONLY_ROUTE_SET = new Set(MAINNET_ONLY_ROUTE_PATHS);

/** Is this route template mainnet-only? */
export function isMainnetOnlyRouteTemplate(path: string): boolean {
  return MAINNET_ONLY_ROUTE_SET.has(path);
}

/** The network-addressable form of a template, or null when there is none. */
export function networkVariantPath(path: string): string | null {
  if (!path.startsWith("/api/v1")) return null;
  if (isMainnetOnlyRouteTemplate(path)) return null;
  return `/api/v1/{network}${path.slice("/api/v1".length)}`;
}

export { NETWORK_ALIASES, DATA_NETWORK_ALIASES };

export function buildContractsArtifact(generatedAt: string) {
  return {
    schema_version: SCHEMA_VERSION,
    contract_version: CONTRACT_VERSION,
    generated_at: generatedAt,
    name: "Metagraphed public backend artifact contract",
    primary_domain: PRIMARY_DOMAIN,
    status_domain: null,
    base_path: ARTIFACT_BASE_PATH,
    openapi_url: `${ARTIFACT_BASE_PATH}/openapi.json`,
    type_definitions_url: TYPE_DEFINITIONS_PATH,
    notes: [
      "Native Bittensor chain data is canonical for active subnet existence.",
      "Curated overlays are canonical for public interface metadata.",
      "Candidate surfaces are discovery records only and are not published as verified registry surfaces.",
      "Health and schema artifacts are operational observations, not protocol authority.",
    ],
    artifacts: PUBLIC_ARTIFACTS.map((entry) => ({
      id: entry.id,
      path: entry.path,
      description: entry.description,
      content_type: artifactContentType(entry.path),
      schema_ref: entry.schema_ref
        ? `#/components/schemas/${entry.schema_ref}`
        : null,
      contract_version: CONTRACT_VERSION,
      storage_tier: entry.storage_tier,
      // Lifecycle (#6358): a retired entry always refuses the read, so a
      // consumer must not treat it as fetchable. `retirement` carries the
      // response the route actually returns; it is null for a live artifact.
      status: entry.status,
      retirement: entry.retirement,
    })),
    // #8703: the feed system, in the machine-readable contract for the first
    // time. Deliberately its own key rather than folded in with the artifact
    // list -- a feed is rendered live and emits RSS/Atom/JSON Feed, not a
    // stored artifact wrapped in the success envelope, and an agent that
    // treated one like the other would parse XML as JSON.
    feeds: feedContractEntries(),
    // #8698: the network dimension belongs in BOTH machine-readable surfaces —
    // this contract (what MCP agents read) and the API index (what route
    // consumers read). They are generated from the same constants, so they
    // cannot disagree.
    networks: networkContractBlock(),
  };
}

export function buildApiIndexArtifact(
  generatedAt: string,
  contractsArtifact: ReturnType<typeof buildContractsArtifact>,
) {
  return {
    schema_version: SCHEMA_VERSION,
    contract_version: CONTRACT_VERSION,
    generated_at: generatedAt,
    primary_domain: PRIMARY_DOMAIN,
    base_path: API_BASE_PATH,
    // The RAW artifact, not `${API_BASE_PATH}/openapi.json`.
    //
    // Both routes serve the spec, but the /api/v1 one wraps it in the standard success
    // envelope — correct per the envelope rule, and unusable as an OpenAPI document,
    // since the result has no top-level `openapi` key. This index advertised the
    // wrapped one while /api/v1/contracts advertised the raw one, so the two pointers
    // disagreed and the more prominent one broke every generator that followed it.
    openapi_url: `${ARTIFACT_BASE_PATH}/openapi.json`,
    type_definitions_url: TYPE_DEFINITIONS_PATH,
    response_envelope: {
      schema_version: SCHEMA_VERSION,
      fields: QUERY_ENUMS.responseEnvelopeField,
      success_schema_ref: "#/components/schemas/SuccessEnvelope",
      error_schema_ref: "#/components/schemas/ErrorEnvelope",
      notes:
        "Worker API routes wrap canonical /metagraph artifacts without changing artifact truth.",
    },
    // #8703: the same feed entries the contract artifact carries, so the
    // agent-facing index and the contract cannot describe different feeds.
    feeds: feedContractEntries(),
    // #8698: the network dimension, so an MCP agent reading this contract
    // learns testnet exists and which routes it covers — the same facts the
    // OpenAPI document now carries, for the consumer that reads JSON instead.
    networks: networkContractBlock(),
    routes: API_ROUTES.map((entry) => ({
      artifact_path: entry.artifact_path,
      cache: entry.cache,
      description: entry.description,
      id: entry.id,
      method: entry.method,
      path: entry.path,
      public: true,
      query_collection: entry.query_collection,
      query_filter_names: entry.query_filter_names,
      query_parameters: entry.query_parameters || [],
      // #8698: per-route, so a consumer does not have to cross-reference a
      // separate list to know whether a route answers on testnet.
      mainnet_only: isMainnetOnlyRouteTemplate(entry.path),
      networks: isMainnetOnlyRouteTemplate(entry.path)
        ? ["mainnet"]
        : DATA_NETWORK_ALIASES,
    })),
    artifact_contracts: contractsArtifact.artifacts.map((entry) => ({
      id: entry.id,
      path: entry.path,
      contract_version: entry.contract_version,
      schema_ref: entry.schema_ref,
      storage_tier: entry.storage_tier,
      // Carried here too (#6358): this index is the agent-facing catalog, so it
      // must not advertise a retired artifact as fetchable either.
      status: entry.status,
      retirement: entry.retirement,
    })),
  };
}

/** The 200 response schema for a route: the success envelope, narrowed to the
 * route's own artifact component. Shared by the example registry below and the
 * path emitter, so the example a route ships is sampled from exactly the schema
 * that route advertises — not a second, separately-built copy of it. */
function openApiResponseSchemaForRoute(entry: (typeof API_ROUTES)[number]) {
  return {
    allOf: [
      { $ref: "#/components/schemas/SuccessEnvelope" },
      {
        type: "object",
        properties: {
          data: {
            $ref: `#/components/schemas/${schemaRefForArtifactPath(entry.artifact_path)}`,
          },
        },
      },
    ],
  };
}

// ── worked examples live in components.examples, not inline (#8763) ─────────
//
// Every operation ships a deterministic, schema-valid worked response example.
// Those examples are POINTED AT rather than inlined: each distinct one is
// written once into `components.examples`, and every media type that shows it
// carries `examples: { <name>: { $ref } }` instead of its own `example:` copy.
//
// WHY. Examples sample the response schema with route-specific availability
// and fixture overrides. Routes sharing an artifact component must share those
// semantics; the registry rejects differing values. A network-addressed
// variant (#8698) copies its base route's whole operation and example.
// Inlining meant serializing the same blob once per route that showed it: 335
// media types carrying 211 distinct examples, ~94 KB of duplicate JSON in a
// document we ask clients to download.
//
// `examples` is also the shape OpenAPI 3.1 prefers — singular `example` is
// deprecated — so this moves toward the standard rather than away from it, and
// it is the branch fumadocs-openapi's response renderer checks FIRST (it
// resolves each entry through its own `$ref` resolver before reading `.value`).
//
// NAMING. A JSON example is named for the artifact component it demonstrates
// (`CoverageArtifactResponse` for `CoverageArtifact`) because that is what it
// is — the sample of that schema — which keeps the name stable for exactly as
// long as the component is. Two components that happen to sample identically
// deliberately keep two entries: collapsing them would file `RpcPoolsArtifact`'s
// example under `EndpointPoolsArtifactResponse` and make the document lie about
// what the reader is looking at, to save 3 KB. A CSV example has no schema to
// be named after (`type: string` is the whole schema), so those group by
// content and take the alphabetically-first operationId in the group —
// alphabetical rather than route order, so adding a route can never silently
// rename an entry that already shipped.
const OPENAPI_EXAMPLES_REF_PREFIX = "#/components/examples/";

/** The `examples` map a media type carries in place of an inline `example`. */
function exampleRef(name: string) {
  return { [name]: { $ref: `${OPENAPI_EXAMPLES_REF_PREFIX}${name}` } };
}

type OpenApiExampleRegistry = {
  /** The `components.examples` block: one entry per distinct worked example. */
  examples: Row;
  /** Route id -> the `components.examples` key holding its JSON example. */
  jsonNameByRouteId: Map<string, string>;
  /** Route id -> the `components.examples` key holding its CSV example. */
  csvNameByRouteId: Map<string, string>;
};

/**
 * Build the hoisted example set for every route, before any path is emitted.
 *
 * Two passes rather than one because a CSV example cannot be named until its
 * whole content group is known — the name is the alphabetically-first
 * operationId that shows it, which is not knowable while still walking routes.
 *
 * `routes` is injectable so the collision guard below can be exercised: it is
 * reachable (see the guard's own comment), and a test proves it fires rather
 * than the code merely asserting it never will.
 */
export function buildOpenApiExampleRegistry(
  componentSchemas: Record<string, Schema>,
  routes: readonly (typeof API_ROUTES)[number][] = API_ROUTES,
): OpenApiExampleRegistry {
  const examples: Row = {};
  const jsonNameByRouteId = new Map<string, string>();
  const csvNameByRouteId = new Map<string, string>();
  const csvOperationIdsByContent = new Map<string, string[]>();
  const csvContentByRouteId = new Map<string, string>();

  for (const entry of routes) {
    const name = `${schemaRefForArtifactPath(entry.artifact_path)}Response`;
    const value = openApiExampleForRoute(
      entry,
      openApiResponseSchemaForRoute(entry),
      componentSchemas,
    );
    const existing = examples[name] as { value: unknown } | undefined;
    // One component, one worked example. Sampling and route overrides are
    // deterministic, so routes on the same component must share their example
    // semantics, rather than one route quietly overwriting another's value.
    //
    // Reachable, not theoretical: openApiExampleForRoute overrides the sampled
    // value for `fixture-detail`, so a second route added on that same artifact
    // path would produce two different values under one name. Failing loudly
    // beats silently publishing whichever route was walked last.
    if (existing && JSON.stringify(existing.value) !== JSON.stringify(value)) {
      throw new Error(
        `OpenAPI example collision: ${name} was generated with two different values (route ${entry.id})`,
      );
    }
    examples[name] = { value };
    jsonNameByRouteId.set(entry.id, name);

    if (!entry.csv_response) {
      continue;
    }
    const csv = csvExampleForRoute(entry);
    const operationIds = csvOperationIdsByContent.get(csv);
    if (operationIds) {
      operationIds.push(openApiOperationId(entry.id));
    } else {
      csvOperationIdsByContent.set(csv, [openApiOperationId(entry.id)]);
    }
    csvContentByRouteId.set(entry.id, csv);
  }

  const csvNameByContent = new Map<string, string>();
  for (const [csv, operationIds] of csvOperationIdsByContent) {
    const first = [...operationIds].sort()[0] as string;
    const name = `${first.charAt(0).toUpperCase()}${first.slice(1)}Csv`;
    csvNameByContent.set(csv, name);
    examples[name] = { value: csv };
  }
  for (const [routeId, csv] of csvContentByRouteId) {
    csvNameByRouteId.set(routeId, csvNameByContent.get(csv) as string);
  }

  return { examples, jsonNameByRouteId, csvNameByRouteId };
}

/** The operationId for a route id — the same camelCase form every path emits. */
function openApiOperationId(routeId: string) {
  return routeId.replace(/[^a-z0-9]+([a-z0-9])/gi, (_, character: string) =>
    character.toUpperCase(),
  );
}

/**
 * Default descriptions for the query parameters that mean the same thing on
 * every route (#9131).
 *
 * 942 of the 1,327 query parameters we publish carried no description at all,
 * and they were not the obscure tail -- `limit` (134 operations), `cursor`
 * (77), `fields` (68) and `offset` had none, while `format` and `network` had
 * one on every single operation. The reason is mechanical: `format`'s were
 * hand-written inline, one per route, so the parameters nobody wanted to type
 * 134 times went undocumented.
 *
 * Writing them inline would mean ~480 more hand-maintained strings that go
 * stale the moment a behaviour changes -- the failure #9127 just fixed for the
 * `limit` ceiling. These parameters have one meaning, so they get one
 * description, applied at emit time to both parameter sites.
 *
 * An inline `description` always wins: a route that needs to say something
 * specific keeps saying it, and none of the existing 385 change.
 */
/**
 * What each PATH parameter means, applied at emit time (#11592).
 *
 * The same argument as SHARED_QUERY_PARAMETER_DESCRIPTIONS below, for the
 * other half of the parameter surface. Path parameters are declared as inline
 * literals at each `route(...)` call -- `{ name: "netuid", schema: { type:
 * "integer", minimum: 0 } }` appears 73 times -- and NONE of them carried a
 * description. Ten strings here document 123 parameter instances, and a
 * route added next year gets them without its author doing anything.
 *
 * Measured with `pay catalog check` (the Solana Foundation's catalog
 * validator, which reads our published spec the way an agent would): it
 * refuses a parameter with no description, no enum, no format and no pattern,
 * on the grounds that an agent cannot know what value to send. It is right.
 *
 * An inline `description` still wins, exactly as it does for query parameters.
 */
export const SHARED_PATH_PARAMETER_DESCRIPTIONS: Record<string, string> = {
  netuid:
    "The subnet's numeric id on the Bittensor network, as used by the chain itself.",
  // "hotkey or coldkey", not "a hotkey or a coldkey": scan-public-safety's
  // key-terminology rule allows the bare field-pair phrase in either order,
  // and the articles fall outside that allowance. The phrasing is equivalent,
  // so the sentence moves rather than the security rule.
  ss58: "An SS58-encoded account address -- a hotkey or coldkey.",
  hotkey: "An SS58-encoded hotkey address identifying one validator identity.",
  ref: "A block reference: either a decimal block number or a 0x-prefixed block hash.",
  hash:
    "An extrinsic reference: either a 0x-prefixed extrinsic hash or the composite " +
    "`<block_number>-<extrinsic_index>` id, which is the identifier guaranteed to be present.",
  uid: "A neuron's UID within its subnet's metagraph.",
  h160: "A 0x-prefixed, 20-byte EVM (H160) address.",
  crowdloan_id:
    "A crowdloan's numeric id in the Crowdloan pallet's storage map.",
  spec_version: "A runtime spec version that ran on Finney.",
  surface_id: "The id of a captured request/response fixture.",
  id: "The alert trigger's id, as returned when it was created.",
  slug: "A provider's URL-safe slug, as published in the provider list.",
  date: "A calendar day in `YYYY-MM-DD`, addressing that day's history row.",
  tag: "One of the fixed domain/capability tags, as validated by `?domain=` on /api/v1/subnets.",
};

/**
 * A VALID value for each path parameter, published as `example` (#11602).
 *
 * A description says what a parameter MEANS; an example says what to SEND. The
 * difference is not cosmetic -- a consumer that builds a request from this
 * document substitutes the example, and with none it substitutes the template.
 * Measured with `pay catalog check`: five of our fourteen catalogued endpoints
 * probed as `/api/v1/subnets/{netuid}` and answered 404. With these, the same
 * five probe `/api/v1/subnets/1` and answer 200.
 *
 * STABLE VALUES ONLY, which is what decides who gets one. Subnet 1 has existed
 * since genesis and the address below is long-lived. A block number or an
 * extrinsic hash is NOT stable -- any concrete one starts 404ing weeks after
 * it is written, which is worse than no example. Those keep their prose and no
 * example, deliberately.
 */
export const SHARED_PATH_PARAMETER_EXAMPLES: Record<string, string | number> = {
  netuid: 1,
  ss58: "5F4tQyWrhfGVcNhoqeiNsR6KjD4wMZ2kfhLj4oHYuyHbZAc3",
  hotkey: "5F4tQyWrhfGVcNhoqeiNsR6KjD4wMZ2kfhLj4oHYuyHbZAc3",
  uid: 0,
  spec_version: 602,
};

/**
 * Apply the shared path-parameter prose, without overriding an inline one.
 *
 * Exported for its own test: the "name not in the table" arm is unreachable
 * from the contract as it stands (every declared path parameter is covered,
 * and a test holds that), but it is the arm that decides what happens to the
 * NEXT parameter name somebody adds -- leaving it alone rather than
 * describing it wrongly. An arm no route can reach is still worth pinning
 * when it encodes that choice.
 */
export function withSharedPathParameterDescription<T extends object>(
  parameter: T,
): T {
  const spec = parameter as { name?: unknown; description?: unknown };
  if (typeof spec.name !== "string" || spec.description) return parameter;
  const shared = SHARED_PATH_PARAMETER_DESCRIPTIONS[spec.name];
  // The description gates BOTH. An example for a parameter with no prose
  // publishes a value with nothing saying what it means, and
  // tests/openapi-summary-description.test.ts forbids that pairing outright --
  // so returning early here is what keeps this function free of an arm no
  // input can reach.
  if (!shared) return parameter;
  const example = SHARED_PATH_PARAMETER_EXAMPLES[spec.name];
  return {
    ...parameter,
    description: shared,
    // Only where a STABLE value exists; see the table's header for why `ref`
    // and `hash` deliberately have none.
    ...(example === undefined ? {} : { example }),
  };
}

export const SHARED_QUERY_PARAMETER_DESCRIPTIONS: Record<
  string,
  (parameter: {
    schema?: {
      maximum?: number;
      minimum?: number;
      enum?: unknown[];
      default?: unknown;
    };
  }) => string
> = {
  // ── Why this map exists ALONGSIDE limitSchema's own .describe() ───────────
  //
  // Not two audiences reading the same fact differently -- the two surfaces
  // genuinely BEHAVE differently for this parameter, and each sentence is only
  // true of its own. Measured, not assumed:
  //
  //   GET  /api/v1/blocks?limit=99999   -> 400 "limit must be an integer
  //                                       between 1 and 100."
  //   MCP  list_blocks {limit: 99999}   -> 200, returns 100, echoes limit: 100
  //
  // REST rejects (#9916); MCP clamps, and tests/mcp-schema-enforcement.test.ts
  // pins the clamp on purpose so it cannot be "tightened" into a breaking
  // change for agent callers. One shared sentence would make one of the two
  // contracts a lie.
  //
  // Both sentences are now true of their WHOLE surface (#10174). They were not
  // when this map was written: /api/v1/chain-events clamped like MCP, so the
  // "on every route" clause below was false, and 15 MCP tools rejected, so the
  // clamp promise was false for them. Both are fixed rather than hedged --
  // chain-events runs the same parseLimitParam as the other 81 routes, and the
  // MCP dispatch clamps to the ceiling each tool's own inputSchema publishes.
  //
  // `tests/pagination-bound-parity.test.ts` holds both halves to that, derived
  // over every route and every tool, with both DECLARED lists now EMPTY -- so
  // a single route or tool drifting back fails the gate rather than earning an
  // exemption.
  limit: (parameter) => {
    const maximum = parameter.schema?.maximum;
    // The ceiling AND the omitted-value behaviour are read off the parameter's
    // own schema rather than restated, so both follow the route wherever it
    // sets its own (#10060). A route that publishes no `default` does not do so
    // by omission: it returns every matching row when `limit` is absent, which
    // is what the second sentence says instead of leaving a caller to guess.
    const fallback = parameter.schema?.default;
    return (
      "Maximum number of rows to return in one page" +
      (typeof maximum === "number" ? ` (at most ${maximum})` : "") +
      ". A larger value, or a non-positive one, is rejected with 400 " +
      "`invalid_query` -- so a short page means the result set is exhausted, " +
      "not that the server quietly capped you (#9916). " +
      (typeof fallback === "number"
        ? `Omitted, the server applies ${fallback}.`
        : "Omitted, every matching row is returned.")
    );
  },
  offset: () =>
    "Number of rows to skip before the page begins. Correct only in " +
    "combination with the page size the response actually returned -- prefer " +
    "`cursor` for anything beyond the first few pages, since a row inserted " +
    "mid-scan shifts every later offset.",
  // `cursor` USED TO LIVE HERE and had to leave (#10219).
  //
  // Its sentence said "echo the next_cursor back VERBATIM -- it encodes an
  // internal sort position, not a row number", which is true of the keyset
  // feeds and flatly false of the ~40 collection routes whose `cursor` is an
  // integer ROW OFFSET. Telling a caller to echo an offset back verbatim is
  // precisely the silent skip-or-repeat paging loop the sentence was written to
  // prevent, published as guidance on the routes that most needed the other
  // advice.
  //
  // This is the failure #10060 named when it called a NAME-keyed description
  // "structurally unable to be right": one name, two shapes, one sentence. It
  // could not be fixed by rewording -- only by letting each shape speak for
  // itself. `numericCursorSchema` and `keysetCursorSchema` each carry their own
  // sentence, and since #10219 a builder's prose reaches the spec for any
  // parameter this map does not claim.
  //
  // `tests/shared-query-parameter-descriptions.test.ts` now asserts per shape:
  // an integer cursor must say "offset" and must NOT say "verbatim", and an
  // opaque one must say the opposite.
  window: (parameter) => {
    const values = parameter.schema?.enum;
    // The allowed windows differ per route (7d/30d, +90d, +1y/all), so they
    // are read off the schema rather than restated -- the MEANING is what is
    // shared, and it is what was missing.
    return (
      "Trailing lookback window the response is computed over, ending at the " +
      "most recent data point rather than at today" +
      (Array.isArray(values) && values.length
        ? `. Accepts ${values.map((value) => `\`${String(value)}\``).join(", ")}`
        : "") +
      ". A longer window is not a superset of a shorter one -- rankings and " +
      "rates are recomputed over the whole window, not summed."
    );
  },
  netuid: () =>
    "Subnet id (netuid). `0` is the root subnet -- a stake-allocation " +
    "construct rather than a running subnet. It IS present in the registry " +
    "collections, but it is excluded from application-subnet counts, and " +
    "stake on it is denominated in TAO rather than in a subnet alpha token, " +
    "so its economics are not directly comparable to a running subnet's.",
  q: () =>
    "Free-text search query, matched case-insensitively against the " +
    "collection's indexed text fields. Whitespace-separated terms narrow the " +
    "result (AND), and an empty or whitespace-only value is treated as no " +
    "filter rather than as a search matching nothing.",
  fields: () =>
    "Comma-separated allow-list projecting the response's primary row " +
    "collection down to just these fields. A response carrying several " +
    "collections projects only the primary one -- the others keep their full " +
    "shape. An unrecognised field is a 400 `invalid_query` naming both the " +
    "field and the collection it was resolved against, rather than being " +
    "ignored.",

  // ── The 32 that a derived sentence cannot honestly cover (#11592) ─────────
  //
  // rangeFilterDescription handles `min_*`/`max_*` because the name states
  // the whole contract. These do not: each names a column, a pallet concept
  // or a toggle whose meaning is not recoverable from the string.
  author: () =>
    "Filter to blocks authored by this validator, as an SS58 address.",
  spec_version: () =>
    "Filter to blocks produced under this runtime spec version.",
  pallet: () =>
    "Filter to events emitted by this pallet, e.g. `SubtensorModule` or `Balances`.",
  method: () =>
    "Filter to events with this method name within the pallet, e.g. `StakeAdded`.",
  extrinsic: () =>
    "Filter to events emitted by the extrinsic at this index within its block.",
  blocks: (parameter) =>
    "How many of the most recent blocks to aggregate over" +
    (typeof parameter.schema?.maximum === "number"
      ? ` (1-${parameter.schema.maximum}).`
      : "."),
  call_module: () =>
    "Filter to calls dispatched into this pallet, e.g. `SubtensorModule`.",
  call_function: () =>
    "Filter to calls of this extrinsic within the pallet, e.g. `add_stake`.",
  signer: () => "Filter to extrinsics signed by this SS58 account.",
  dimensions: () =>
    "Comma-separated list of the comparison dimensions to return; omit for all of them.",
  include_points: () =>
    "Include the underlying time-series points alongside the summary, rather than the summary alone.",
  days: (parameter) =>
    "How many days of history to return" +
    (typeof parameter.schema?.default === "number"
      ? `; defaults to ${parameter.schema.default}.`
      : "."),
  amount: () => "The stake amount to quote, in TAO. Must be greater than zero.",
  min_samples: () =>
    // NOT a bound on a `samples` column, which is why it is here rather than
    // left to rangeFilterDescription: it drops whole day rows whose probe
    // count fell below the threshold, including zero-sample 'unknown' days.
    "Drop day rows whose daily probe count is below this, including zero-sample days.",
  emission_gate_open: () =>
    "Filter to subnets whose emission gate is currently open (true) or closed (false).",
  cap_binding: () =>
    "Filter to subnets where the alpha injection cap is currently binding (true) or not (false).",
};

/**
 * One query parameter as OpenAPI emits it, with a shared description filled in
 * when the route did not give it one of its own.
 */
function withSharedParameterDescription<T extends object>(parameter: T): T {
  const spec = parameter as {
    name?: unknown;
    description?: unknown;
    schema?: {
      maximum?: number;
      minimum?: number;
      enum?: unknown[];
      default?: unknown;
      description?: unknown;
    };
  };
  if (typeof spec.name !== "string" || spec.description) return parameter;
  const shared = SHARED_QUERY_PARAMETER_DESCRIPTIONS[spec.name];
  if (shared) {
    return { ...parameter, description: shared({ schema: spec.schema }) };
  }
  const derived = rangeFilterDescription(spec.name);
  return derived ? { ...parameter, description: derived } : parameter;
}

/**
 * `min_*` / `max_*`, described from the NAME rather than listed one by one.
 *
 * 61 of the 93 undescribed query parameters were one of these pairs
 * (#11592), and they mean the same thing every time: an inclusive bound. 61
 * hand-written strings would be 61 chances to call a bound exclusive when it
 * is not, and every future filter pair would start undocumented again -- the
 * exact failure the header above describes for `limit` and `cursor`.
 *
 * DOES NOT NAME THE COLUMN IT BOUNDS, deliberately. The obvious version of
 * this function reads the field out of the parameter name and says "rows
 * whose `extrinsics` is at least this value" -- and on /api/v1/blocks that is
 * false: `min_extrinsics` bounds `extrinsic_count`, and `extrinsics` is a
 * different field that exists and is an array. A derived sentence may only
 * assert what the derivation actually knows, which is the direction of the
 * bound and that it is inclusive.
 *
 * A parameter needing more than that says so in
 * SHARED_QUERY_PARAMETER_DESCRIPTIONS, which is consulted first --
 * `min_samples` is not a bound on a `samples` column but a minimum daily
 * probe count, and it has its own entry for that reason.
 */
function rangeFilterDescription(name: string): string | null {
  const match = /^(min|max)_[a-z0-9_]+$/.exec(name);
  if (!match) return null;
  return match[0].startsWith("min_")
    ? "Inclusive lower bound: only rows at or above this value are returned."
    : "Inclusive upper bound: only rows at or below this value are returned.";
}

/**
 * The one-line label for an operation, keyed by route id (#11592).
 *
 * OpenAPI's `summary` is what a client renders in a collapsed list; the full
 * prose belongs in `description`, and now goes there. A route with no entry
 * here publishes no `summary`, which is valid and is the honest state -- an
 * absent label beats a 3,000-character one.
 *
 * EVERY OPERATION HAS ONE (#11593), and each was written rather than
 * derived: only 60 of the original 296 had a first sentence that fits in 63
 * characters, so a mechanical split would have produced truncations and
 * called them summaries. tests/openapi-summary-description.test.ts refuses a
 * published operation without a label, so a new route needs its line here.
 * Every label opens with an action verb (see that test for the list).
 */
export const OPERATION_SUMMARIES: Record<string, string> = {
  // VERB FIRST, every one. `pay catalog check` -- the Solana Foundation's
  // catalogue validator, which reads this spec the way an agent would --
  // warns on a summary that opens with a noun phrase, because a label a
  // reader scans should say what the call DOES. It named `Search`, `Create`,
  // `Fetch` and `Generate` as examples and accepts `List` too; `Ask` it does
  // not recognise, so /api/v1/ask leads with `Generate` and says what it
  // generates.
  ask: "Generate a grounded answer with citations",
  "subnet-price-share-composition":
    "Fetch an estimated subnet price-share timeline",
  subnets: "List active Finney subnets",
  "subnet-detail": "Fetch one subnet's full profile",
  "subnet-mechanisms": "Fetch one subnet's mechanism registry",
  "subnet-alpha-dividends": "Fetch one subnet's pending alpha dividends",
  "subnet-weight-similarity": "Fetch one subnet's validator weight similarity",
  "subnet-weight-matrix": "Fetch one subnet's validator weight matrix",
  "subnet-gamma": "Fetch one subnet's current Gamma state",
  "subnet-gamma-history": "Fetch one subnet's Gamma capture series",
  "subnet-services": "Fetch one subnet's on-chain service URLs",
  "subnet-swap": "Fetch one subnet's balancer Swap state",
  "subnet-alpha-assets": "Fetch one subnet's alpha-asset accounting",
  "subnet-collateral": "Fetch the collateral miners hold on one subnet",
  "subnet-weight-commits":
    "Fetch the weight commits the chain holds for one subnet",
  "subnet-limit-orders": "Fetch one subnet's limit-order book",
  "subnet-emission-split":
    "Fetch one subnet's emission split and lifecycle state",
  "subnet-emission-recipients": "Fetch where one subnet's emission goes",
  "chain-emission-splits": "Fetch every subnet's emission split",
  "subnet-commitments": "Fetch one subnet's on-chain commitments",
  "subnet-hotkey-commitment": "Fetch one hotkey's commitment on a subnet",
  "subnet-alpha-pools": "Fetch a subnet's hotkey alpha pools",
  "alpha-pool-holders": "Fetch each account's share of a hotkey's alpha pool",
  "alpha-pool-history": "Fetch a hotkey's full recorded alpha pool history",
  "subnet-owner-links":
    "Fetch a subnet owner's keys and its on-chain linked accounts",
  "subnet-timeline": "Fetch a subnet's timeline",
  "subnet-insider-score":
    "Fetch a subnet's insider score and the factors behind it",
  "subnet-insider-score-history": "Fetch a subnet's insider score by day",
  "chain-insider-scores": "List every subnet's insider score",
  "subnet-insider-signals":
    "Fetch measured shares of a subnet held by its owner-linked set",
  "chain-gamma": "Fetch the chain-wide Gamma state",
  "subnet-pool": "Fetch one subnet's sampled pool and emission storage",
  "chain-economics": "Fetch the chain's sampled economics",
  "subnet-weight-delegates": "Fetch one subnet's mechanism weight delegates",
  "subnet-swap-quote": "Fetch a simulated swap on one subnet's pool",
  "chain-stake-fee": "Fetch the runtime's fee for one stake move",
  "account-baskets": "Fetch one account's basket positions, live",
  "validator-basket-live": "Fetch one validator's basket, live",
  "subnet-lending": "Fetch one subnet's borrowing rates, live",
  "account-lending": "Fetch one account's Lending positions and rates",
  "gamma-deposits": "Fetch the chain's Gamma deposits",
  "gamma-spends": "Fetch the chain's gamma spend totals",
  "account-gamma": "Fetch one account's gamma deposits and spends",
  "account-balance-history": "Fetch one account's balance by day",
  "account-performance": "Read how one account's value changed",
  "account-locks": "Fetch account locks, Lending collateral and positions",
  "account-autostake": "Fetch one account's autostake destinations and payouts",
  "pending-coldkey-swaps": "List every in-flight v2 coldkey-swap announcement",
  "account-coldkey-swap": "Fetch one account's coldkey-swap state and lineage",
  "account-proxies": "Fetch one account's proxy delegations",
  "account-multisigs": "List every multisig an account belongs to",
  "account-relations": "List one account's relations over time",
  "admin-actions": "List the chain's admin actions",
  "subnet-baskets": "List the basket funds holding or targeting a subnet",
  "chain-baskets": "Fetch every validator's Root basket fund",
  "chain-basket-returns":
    "List every basket fund's return over one shared period",
  "chain-basket-coverage": "Fetch the basket history's backfill report",
  "validator-basket": "Fetch one validator's Root basket detail",
  "validator-basket-history":
    "Fetch one validator's Root basket history and returns",
  "subnet-health": "Fetch probe-derived health for one subnet",
  "subnet-surfaces": "List the API surfaces one subnet publishes",
  "subnet-endpoints": "List live endpoints for one subnet, with probe results",
  search: "Search the registry by keyword",
  "search-semantic": "Search the registry by meaning, not keyword",
  surfaces: "List every published surface across the registry",
  coverage: "Fetch the registry coverage and completeness summary",
  economics: "List per-subnet validator and economic metrics",
  "global-validators": "Fetch the network-wide validator leaderboard",
  "account-summary": "Fetch a cross-subnet activity summary for one account",
  health: "Fetch aggregate health across all probed surfaces",
  // The bulk export needs a label for the same reason the other
  // catalogued routes do, and for one more: `pay catalog check` falls back to
  // `description` when `summary` is absent and then applies its 63-character
  // limit to THAT -- so a route with no short label is reported as having a
  // 633-character one. Publishing a real summary is the fix; shortening a
  // description that is doing its own job would not be.
  "export-chain-events": "Fetch up to 25,000 chain events in one paid call",
  // Every other route (#11593), in declaration order.
  "api-index": "List the API's routes and response envelope",
  profiles: "List subnet profiles with completeness scores",
  "subnet-profile": "Fetch one subnet's public profile",
  "subnet-overview": "Fetch one subnet's composed overview",
  "agent-catalog": "List subnets exposing callable services for agents",
  "agent-catalog-subnet": "Fetch one subnet's callable-services catalog",
  endpoints: "List endpoint resources and monitored surfaces",
  candidates: "List unpromoted candidate surfaces",
  "subnet-candidates": "List one subnet's unpromoted candidate surfaces",
  providers: "List providers and sources",
  "provider-detail": "Fetch one provider's detail",
  "provider-endpoints": "List one provider's endpoint resources",
  "coverage-depth": "Fetch the coverage-depth scorecard and enrichment queue",
  "webhook-subscription": "Read one webhook subscription and its deliveries",
  "alert-trigger": "Read one alert trigger and what it watches",
  "surface-verify": "Run a live probe of one registered surface",
  "emission-pipeline": "Fetch the emission pipeline decomposed per subnet",
  "deregistration-ranking": "Fetch the order subnets would be deregistered in",
  "chain-tokenomics": "Fetch TAO supply, emission and halving schedule",
  "economics-trends": "Fetch the network-wide daily economics series",
  "registry-summary": "Fetch the registry-wide summary",
  lineage: "Fetch cross-network subnet lineage",
  fixtures: "List captured live request/response fixtures",
  "fixture-detail": "Fetch one captured request/response fixture",
  "agent-resources": "List the AI resources: agent file, MCP, skill, specs",
  curation: "Fetch curation states by subnet",
  gaps: "Fetch the interface gap report",
  "review-gaps": "Fetch contributor-targeted subnet gap priorities",
  "subnet-gaps": "Fetch one subnet's gap priorities and enrichment queue",
  "review-profile-completeness":
    "Fetch profile-completeness gaps for contributors",
  "review-adapter-candidates": "List subnets worth deeper adapter work",
  "review-enrichment-queue": "Fetch the prioritized enrichment queue",
  "review-enrichment-evidence":
    "Fetch the evidence behind the enrichment queue",
  "review-enrichment-targets": "List contributor-ready enrichment targets",
  "review-attribution-candidates": "Fetch the attribution sweep's review queue",
  "health-history": "Fetch one day's compact health history",
  "health-trends-bulk":
    "Fetch 7d/30d uptime and latency trends for every subnet",
  "subnet-health-trends": "Fetch one subnet's uptime and latency trends",
  "subnet-health-percentiles":
    "Fetch one subnet's latency percentiles per surface",
  "subnet-health-incidents":
    "Fetch one subnet's uptime SLA and downtime incidents",
  "subnet-trajectory":
    "Fetch one subnet's week-over-week structural trajectory",
  "subnet-concentration":
    "Fetch one subnet's voting weight and emission concentration",
  "subnet-performance":
    "Fetch one subnet's reward distribution and score spread",
  "subnet-idle-stake": "Fetch subnet voting weight at zero dividends",
  "subnet-performance-history":
    "Fetch one subnet's daily reward-flow and trust trend",
  "subnet-concentration-history":
    "Fetch one subnet's daily concentration trend",
  "subnet-turnover": "Fetch one subnet's validator and registration churn",
  "subnet-weights": "Fetch one subnet's weight-setting activity",
  "subnet-weight-setters": "List one subnet's weight setters, ranked",
  "subnet-serving": "Fetch one subnet's axon-serving activity",
  "subnet-prometheus": "Fetch one subnet's Prometheus-endpoint activity",
  "subnet-stake-transfers": "Fetch one subnet's stake-transfer activity",
  "subnet-stake-moves": "Fetch one subnet's stake-movement activity",
  "subnet-registrations": "Fetch one subnet's neuron-registration activity",
  "subnet-axon-removals": "Fetch one subnet's axon-removal activity",
  "subnet-deregistrations": "Fetch one subnet's neuron-deregistration activity",
  "subnet-stake-flow": "Fetch one subnet's net stake flow",
  "subnet-alpha-volume": "Fetch one subnet's rolling 24h alpha buy/sell volume",
  "subnet-ohlc": "Fetch one subnet's alpha price candles",
  "subnet-stake-quote":
    "Fetch a stake or unstake slippage quote for one subnet",
  "subnet-validator-economics":
    "Fetch the cost and earnings of validating on one subnet",
  "subnet-validator-economics-history":
    "Fetch one subnet's daily validator-permit cost series",
  "validator-economics-ranking":
    "List subnets ranked by the cost to validate profitably",
  "subnet-movers": "List subnets ranked by stake and emission momentum",
  "validator-operator-directory":
    "List validator operators grouped by owner account",
  "accounts-list": "List registered hotkeys with membership counts",
  "account-holder-directory":
    "List accounts ranked by emission and subnet reach",
  "top-holders": "List the top holders by TAO balance",
  "validator-detail": "Fetch one validator's cross-subnet membership",
  "validator-nominators": "List one validator's nominators",
  "validator-history": "Fetch one validator's daily membership and emission",
  "subnet-metagraph": "Fetch one subnet's per-UID metagraph",
  "subnet-neuron": "Fetch one neuron's metagraph state by UID",
  "subnet-hyperparameters": "Fetch one subnet's hyperparameters",
  "subnet-hyperparameters-history":
    "Fetch one subnet's hyperparameter-change timeline",
  "subnet-lifecycle":
    "Fetch one subnet's registration and deregistration events",
  "chain-delegation-returns":
    "Fetch delegation returns by validator or by subnet",
  "chain-subnet-screener":
    "List active subnets that pass market and risk filters",
  "chain-subnet-changes": "List subnet changes across Finney",
  "watchlist-changes": "List what changed across a watchlist",
  "chain-subnet-lifecycle": "List every subnet registration and deregistration",
  "subnet-validators": "List one subnet's validators ranked by stake",
  "subnet-yield": "Fetch one subnet's per-UID emission yield",
  "subnet-yield-history": "Fetch one subnet's daily emission-yield trend",
  "subnet-miner-fairness": "Fetch whether one subnet's registered miners earn",
  "subnet-cost-to-participate": "Fetch what one subnet takes to participate in",
  "subnet-treasury": "Fetch one subnet's declared treasury against the chain",
  "subnet-owner-capture":
    "Fetch how much of one subnet's emission reaches its owner",
  "subnet-emission-split-history":
    "Fetch one subnet's daily emission split by recipient",
  "subnet-events": "List one subnet's chain events",
  "subnet-event-summary": "Fetch one subnet's windowed event summary",
  "subnet-neuron-history": "Fetch one UID's daily metagraph history",
  "subnet-history": "Fetch one subnet's daily aggregate history",
  "subnet-identity-history": "Fetch one subnet's on-chain identity timeline",
  "account-entities": "Fetch one address's entity labels and subnet ties",
  "account-events": "List one account's chain events",
  "account-history": "Fetch one account's daily activity series",
  "account-extrinsics": "List the extrinsics one account signed",
  "account-transfers": "List one account's native TAO transfers",
  "account-counterparties": "Fetch one account's fund flows by counterparty",
  "account-funding": "Fetch who first funded an account and whom it funds",
  "account-stake-flow": "Fetch one account's stake flow per subnet",
  "account-stake-moves": "Fetch one account's stake movements per subnet",
  "account-deregistrations": "Fetch one account's deregistrations per subnet",
  "account-prometheus": "Fetch one account's Prometheus serving per subnet",
  "account-axon-removals": "Fetch one account's axon removals per subnet",
  "account-serving": "Fetch one account's axon serving per subnet",
  "account-weight-setters": "Fetch one account's weight setting per subnet",
  "account-registrations": "Fetch one account's registrations per subnet",
  "account-subnets": "List the subnets one account's hotkey is registered on",
  "account-portfolio": "Fetch an account's stake and registered memberships",
  "account-positions": "Fetch one account's periodic nominator records",
  "account-subnet-position-history":
    "Fetch one wallet's position on one subnet over time",
  "account-identity": "Fetch one account's chain identity",
  "account-identity-history":
    "Fetch one account's chain-identity change timeline",
  "account-balance": "Fetch one account's live TAO balance",
  "account-balances": "Fetch several accounts' TAO balances at one block",
  "account-root-claim": "Read one account's Root-claim currency",
  "account-children": "Fetch one account's child-hotkey delegations",
  "account-parents": "Fetch one account's parent-hotkey delegations",
  "evm-address-mapping": "Fetch the SS58 address mapped to one EVM address",
  "evm-transactions": "List the newest EVM transactions",
  "evm-transaction": "Fetch one EVM transaction with its logs",
  "sudo-key": "Fetch the current Sudo key holder",
  "tao-usd": "Fetch the TAO/USD index",
  "network-parameters": "Fetch live global Subtensor parameters",
  randomness: "Fetch the drand randomness-beacon status",
  "subnet-wallets": "Fetch one subnet's declared wallets",
  "subnet-owner-cut": "Fetch owner cut estimates and observed stake activity",
  "subnet-revenue": "Fetch one subnet's external revenue against its emission",
  "chain-revenue-coverage": "Fetch every subnet's revenue coverage",
  "subnet-recycled": "Fetch one subnet's cumulative recycled TAO",
  "subnet-burn": "Fetch one subnet's live registration cost",
  "subnet-burn-history": "Fetch one subnet's registration-cost series",
  "subnet-holders": "List one subnet's top alpha holders",
  "subnet-surface-history": "Fetch one subnet's surface audit trail",
  "emission-gate-changes": "Fetch the emission-gate change log",
  "chain-holders": "List subnets ranked by alpha-ownership concentration",
  "failure-reasons": "Fetch the probe failure-reason mix",
  "search-resolve": "Search for the chain entities a pasted query names",
  "indexer-lag": "Fetch the block-indexing latency",
  "chain-concentration-history": "Fetch the network-wide concentration series",
  "subnet-emission-pipeline-history":
    "Fetch one subnet's emission-pipeline series",
  "subnet-deregistration-ranking-history":
    "Fetch one subnet's deregistration-rank trajectory",
  "chain-burn": "List every subnet's live registration cost",
  "subnet-ownership-history": "List one subnet's ownership transfers",
  "subnet-conviction": "Fetch one subnet's conviction leaderboard",
  "subnet-lease": "Fetch one subnet's lease state",
  crowdloans: "List every crowdloan with its terms and total raised",
  "crowdloan-detail": "Fetch one crowdloan's live state",
  "subnet-lease-history": "List one subnet's lease events",
  "blocks-feed": "List recent blocks, newest first",
  "blocks-summary": "Fetch block-production analytics over recent blocks",
  "block-detail": "Fetch one block by number or hash",
  "block-extrinsics": "List the extrinsics in one block",
  "block-events": "List the account-attributed events in one block",
  "chain-events-feed": "List recent chain events, newest first",
  "chain-events-stats": "Fetch the event distribution over recent blocks",
  "block-chain-events": "List every raw pallet event in one block",
  "extrinsics-feed": "List recent extrinsics, newest first",
  "extrinsic-detail": "Fetch one extrinsic by hash or block-index id",
  "sudo-calls": "List root-origin Sudo calls, newest first",
  "governance-config-changes": "List root-origin network-config changes",
  "network-capabilities": "List every addressable network and what it serves",
  "runtime-versions": "Fetch the runtime spec-version timeline",
  "runtime-version": "Fetch one runtime version's notes and changes",
  "chain-activity": "Fetch daily network-activity aggregates",
  "chain-calls": "Fetch the extrinsic call mix",
  "chain-signers": "List the most active signing accounts",
  "chain-transfers": "Fetch network-wide native TAO transfer analytics",
  "chain-transfer-pairs": "Fetch network-wide TAO transfer-pair analytics",
  "chain-transfers-daily": "Fetch native TAO transfers per UTC day",
  "chain-stake-flow": "Fetch network-wide cross-subnet stake flow",
  "chain-alpha-volume": "List subnets by rolling 24h alpha buy/sell volume",
  "chain-weights": "Fetch network-wide weight-setting activity",
  "chain-weight-setters": "List the network-wide weight setters, ranked",
  "chain-serving": "Fetch network-wide axon-serving activity",
  "chain-axon-removals": "Fetch network-wide axon-removal activity",
  "chain-prometheus": "Fetch network-wide Prometheus-endpoint activity",
  "chain-registrations": "Fetch network-wide neuron-registration activity",
  "chain-deregistrations": "Fetch network-wide neuron-deregistration activity",
  "chain-stake-transfers": "Fetch network-wide stake-transfer activity",
  "chain-stake-moves": "Fetch network-wide stake-movement activity",
  "chain-fees": "Fetch fee and tip market analytics",
  "chain-concentration":
    "Fetch network-wide voting weight and emission concentration",
  "chain-concentration-subnets": "List subnets ranked by distribution spread",
  "chain-performance":
    "Fetch network-wide reward distribution and score spread",
  "chain-idle-stake": "Fetch network voting weight at zero dividends",
  "chain-identity-history": "List recent subnet identity changes, newest first",
  "self-health": "Fetch metagraphed's own uptime verdict",
  "chain-yield": "Fetch network-wide emission yield",
  "chain-turnover": "Fetch network-wide validator-set turnover",
  "subnet-uptime": "Fetch one subnet's long-term daily uptime",
  "registry-leaderboards": "Fetch the registry leaderboards",
  compare: "Fetch several subnets side by side",
  "compare-validators": "Fetch several validators side by side",
  domains: "List domain tags with their subnet rollups",
  "domain-summary": "Fetch one domain tag's rollup",
  "rpc-usage": "Fetch RPC proxy usage analytics",
  freshness: "Fetch freshness and staleness state",
  "source-health": "Fetch upstream source health",
  evidence: "Fetch the public evidence ledger",
  "subnet-evidence": "Fetch one subnet's evidence-ledger claims",
  changelog: "Fetch the latest generated change summary",
  "source-snapshots": "Fetch source input hashes and counts",
  "rpc-endpoints": "Fetch Bittensor RPC endpoint status",
  "rpc-pools": "Fetch RPC endpoint pool scores",
  "endpoint-pools": "Fetch endpoint pool scores",
  "endpoint-incidents": "Fetch probe-derived endpoint incidents",
  incidents: "Fetch recent cross-subnet downtime incidents",
  schemas: "Fetch the captured schema index",
  adapter: "Fetch one adapter's public metrics",
  "search-index": "Fetch the slim search index",
  contracts: "Fetch artifact contract metadata",
  openapi: "Fetch the OpenAPI 3.1 contract",
  build: "Fetch the generated build summary",
  // The feeds, keyed by feed id. Each format variant appends its
  // serialization (FEED_FORMAT_LABELS), so these stay under 51 characters.
  "feed-registry": "Read the registry change feed",
  "feed-incidents": "Read the surface incident feed",
  "feed-gaps": "Read the ranked enrichment-target feed",
  "feed-upgrades": "Read the runtime upgrade feed",
  "feed-revenue": "Read the subnet revenue-coverage feed",
  "feed-wallets": "Read the declared-wallet movement feed",
  "feed-watch": "Read a watchlist feed for chosen subnets",
  "feed-subnet": "Read one subnet's combined change feed",
};

/** The label each feed format variant appends to its feed's summary. */
const FEED_FORMAT_LABELS = {
  rss: "RSS",
  atom: "Atom",
  json: "JSON Feed",
} as const satisfies Record<keyof typeof FEED_CONTENT_TYPES_BY_FORMAT, string>;

export function buildOpenApiArtifact(
  generatedAt: string,
  componentSchemas: Record<string, Schema> | null,
) {
  if (!componentSchemas) {
    throw new Error(
      "buildOpenApiArtifact requires canonical component schemas from schemas/api-components.schema.json",
    );
  }

  const exampleRegistry = buildOpenApiExampleRegistry(componentSchemas);

  const paths: Row = {};
  for (const entry of API_ROUTES) {
    const openApiPath = entry.path;
    // Runtime pricing sees concrete numeric subnet IDs. Classifying the
    // {netuid} template directly would omit payable subnet-history routes.
    const paymentPolicyPath = entry.path.replace("{netuid}", "1");
    const paymentPrice = x402PriceFor(paymentPolicyPath);
    const responseSchema = openApiResponseSchemaForRoute(entry);
    const successContent = {
      "application/json": {
        schema: responseSchema,
        // Deterministic worked example (schema-valid, no live data) so
        // Swagger UI + agents see a concrete response shape. Generated
        // from the schema and hoisted into components.examples (see above);
        // enforced by validate-openapi-examples.
        examples: exampleRef(
          exampleRegistry.jsonNameByRouteId.get(entry.id) as string,
        ),
      },
      ...(entry.csv_response
        ? {
            "text/csv": {
              schema: { type: "string" },
              examples: exampleRef(
                exampleRegistry.csvNameByRouteId.get(entry.id) as string,
              ),
            },
          }
        : {}),
    };
    // #8698: a consumer must be able to tell from the SPEC ALONE that a route
    // does not exist on testnet, without issuing a request and reading a 404.
    const mainnetOnly = isMainnetOnlyRouteTemplate(entry.path);
    const networkExtension = mainnetOnly
      ? {
          "x-metagraphed-networks": ["mainnet"],
          "x-metagraphed-mainnet-only": true,
        }
      : { "x-metagraphed-networks": DATA_NETWORK_ALIASES };

    paths[openApiPath] = {
      ...(paths[openApiPath] || {}),
      [entry.method.toLowerCase()]: {
        ...networkExtension,
        operationId: openApiOperationId(entry.id),
        // PROSE GOES IN `description`, NOT `summary` (#11592).
        //
        // These were emitted as `summary` since the contract was written, and
        // OpenAPI defines that field as "a short summary" -- tooling treats it
        // as a one-line label. 254 of 296 operations exceeded 63 characters,
        // median 382 and longest 3,122, so Swagger UI rendered whole
        // paragraphs in its collapsed operation list and `description` -- the
        // field defined as "a verbose explanation" -- was empty on 217 of
        // them. The prose was always right; it was in the wrong field.
        //
        // `summary` is now emitted only where a short one is written, which
        // is what OPERATION_SUMMARIES is for. Omitting it is valid OpenAPI and
        // strictly better than a 3,000-character label.
        ...(OPERATION_SUMMARIES[entry.id]
          ? { summary: OPERATION_SUMMARIES[entry.id] }
          : {}),
        description: entry.description,
        tags: entry.tags,
        parameters: [
          ...(paymentPrice
            ? [
                {
                  name: X402_SIGNATURE_HEADER,
                  in: "header",
                  required: false,
                  description:
                    "Base64-encoded x402 v2 signed payment payload. Copy one quote's accepts entry unchanged into accepted, then sign using the matching payment scheme. Omit this header to request a quote on required-payment operations or use anonymous limits on optional-payment operations.",
                  schema: {
                    type: "string",
                    contentEncoding: "base64",
                    contentMediaType: "application/json",
                  },
                },
              ]
            : []),
          ...entry.path_parameters.map((parameter) => ({
            ...withSharedPathParameterDescription(parameter),
            in: "path",
            required: true,
          })),
          ...entry.query_parameters.map((parameter) => ({
            ...withSharedParameterDescription(parameter),
            in: "query",
            // DERIVED from the route's own schema, not hardcoded (#10401).
            //
            // This was a flat `false`, which was true of all 103 query schemas
            // for as long as every parameter was optional. `stake-quote.amount`
            // is the first required one, and a hardcoded `false` would have
            // republished the exact lie the issue was filed about -- in the
            // spec this time, where `npm run build` produces no diff and
            // validate:contract-drift therefore sees nothing wrong.
            required: isRequiredQueryParameter(entry, parameter.name),
          })),
        ],
        // Omitted entirely rather than emitted empty for the 180 GET routes
        // that have none -- an empty requestBody is a claim, not an absence.
        ...(entry.request_body_schema
          ? {
              requestBody: {
                required: true,
                content: {
                  "application/json": {
                    schema: {
                      $ref: `#/components/schemas/${entry.request_body_schema}`,
                    },
                  },
                },
              },
            }
          : {}),
        responses: {
          200: {
            description: entry.csv_response
              ? csvResponseDescriptionForRoute(entry)
              : "Canonical artifact wrapped in the Metagraphed API envelope.",
            headers: {
              ...apiResponseHeaders(),
              ...(paymentPrice
                ? {
                    [X402_RESPONSE_HEADER]: {
                      $ref: "#/components/headers/X402PaymentResponse",
                    },
                  }
                : {}),
            },
            content: successContent,
          },
          304: {
            description: "ETag matched and the cached response is still valid.",
          },
          // DERIVED FROM THE GATE, not from a list (infra#629, #11599).
          //
          // Use the gate's family policy for every operation and its network
          // twin. A hand-kept operation list would miss new payable routes.
          ...(paymentPrice
            ? {
                402: {
                  description:
                    (x402RequiresPayment(paymentPolicyPath)
                      ? "Payment is required for this operation. Requests without payment and rejected payments receive a fresh x402 quote. "
                      : "Payment is optional for this operation. Requests without payment use anonymous limits; rejected payments receive a fresh x402 quote. ") +
                    "The direct JSON quote is also base64-encoded in PAYMENT-REQUIRED. Malformed payment encoding returns 400; replay conflicts and uncertain settlement outcomes use 409 or 503 instead.",
                  headers: {
                    [X402_REQUIRED_HEADER]: {
                      $ref: "#/components/headers/X402PaymentRequired",
                    },
                  },
                  content: {
                    "application/json": {
                      schema: {
                        $ref: "#/components/schemas/X402PaymentRequired",
                      },
                    },
                  },
                },
                409: {
                  description:
                    "The signed payment was already consumed or conflicts with an earlier request. " +
                    "`x402_payment_consumed` returns its saved settlement receipt in PAYMENT-RESPONSE without repeating the paid operation. " +
                    "`x402_payment_conflict` means the same signed payment identity was reused for a different HTTP method, URL, or body; no receipt is returned. " +
                    "Neither error supplies a new payment quote.",
                  headers: {
                    [X402_RESPONSE_HEADER]: {
                      $ref: "#/components/headers/X402PaymentResponse",
                      description:
                        "Saved settlement receipt for x402_payment_consumed. Omitted for x402_payment_conflict.",
                    },
                  },
                  content: {
                    "application/json": {
                      schema: { $ref: "#/components/schemas/ErrorEnvelope" },
                    },
                  },
                },
                503: {
                  description:
                    "Payment handling is temporarily unavailable. `x402_settlement_pending` means a submitted settlement has an unresolved outcome; " +
                    "the error meta carries `payment_status: pending` and `retry: same_payment_payload`. " +
                    "After Retry-After, retry the identical HTTP request with the identical PAYMENT-SIGNATURE to reconcile that attempt; do not create a new payment. " +
                    "`x402_unavailable` means payment discovery, the attempt store, or a pre-settlement dependency is unavailable. " +
                    "Neither error supplies a fresh quote or PAYMENT-REQUIRED header. An available facilitator result may be returned in PAYMENT-RESPONSE for a pending settlement.",
                  headers: {
                    "retry-after": {
                      $ref: "#/components/headers/X402RetryAfter",
                    },
                    [X402_RESPONSE_HEADER]: {
                      $ref: "#/components/headers/X402PaymentResponse",
                      description:
                        "Optional facilitator result for x402_settlement_pending; a transaction reference is not confirmation that settlement completed.",
                    },
                  },
                  content: {
                    "application/json": {
                      schema: { $ref: "#/components/schemas/ErrorEnvelope" },
                    },
                  },
                },
              }
            : {}),
          400: {
            description: paymentPrice
              ? "Query parameters or payment encoding were malformed or unsupported."
              : "Query parameters were malformed or unsupported.",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ErrorEnvelope" },
              },
            },
          },
          404: {
            description: "Artifact or API route was not found.",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ErrorEnvelope" },
              },
            },
          },
          405: {
            description: "HTTP method is not supported.",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ErrorEnvelope" },
              },
            },
          },
          500: {
            description: "Unexpected backend error.",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ErrorEnvelope" },
              },
            },
          },
        },
      },
    };

    // #8698: the network-addressable twin. Same operation, one extra required
    // path parameter whose enum comes from the router's own alias set — so a
    // generated client can call GET /api/v1/testnet/coverage, which it
    // previously had no way to even discover.
    const variantPath = networkVariantPath(entry.path);
    if (variantPath) {
      const base =
        rowOf(rowOf(paths[openApiPath])?.[entry.method.toLowerCase()]) ??
        EMPTY_CONTRACT_ROW;
      paths[variantPath] = {
        ...(paths[variantPath] || {}),
        [entry.method.toLowerCase()]: {
          ...base,
          operationId: `${base.operationId}ByNetwork`,
          // `summary` is INHERITED from `base` via the spread above, so the
          // variant gets the same short label as the route it varies -- or
          // none, when the base has none. It used to re-insert the full prose
          // here, which is how 44 of the 76 over-long summaries survived the
          // move to `description` (#11592).
          // Names the route it varies rather than saying "the route above".
          // "Above" is only true in a rendered spec read top to bottom: this
          // text is also the description of a generated docs page, a search
          // result, and an MCP tool, and in all three it referred to nothing.
          // 42 operations shared the one sentence, so it was also the only
          // description 14% of the API reference had. The first sentence is
          // kept free of backticks because it is what becomes the page's
          // <meta name="description">, where markdown renders as literal.
          description: `Network-scoped form of ${entry.path} — prefix the route with a network to choose which chain answers it. \`mainnet\`/\`finney\` return the same data as the unprefixed path; \`testnet\`/\`test\` return testnet data.`,
          parameters: [
            {
              name: "network",
              in: "path",
              required: true,
              description:
                "Network to address. `mainnet` and `finney` are the same network, as are `testnet` and `test`.",
              schema: { type: "string", enum: DATA_NETWORK_ALIASES },
            },
            /* v8 ignore next -- defensive: `base` is the operation built above
               in this same loop, which always assigns `parameters` an array
               literal (empty when the route has no path/query parameters), and
               an empty array is truthy -- so the fallback is unreachable. It
               stays because spreading an absent `parameters` would throw, not
               degrade, if that construction ever became conditional. */
            ...(Array.isArray(base.parameters) ? base.parameters : []),
          ],
        },
      };
    }
  }

  // #8703: the feed routes, modeled as their own paths.
  //
  // HOW THESE ARE MODELED, AND WHY. A feed response is NOT the success envelope
  // every API_ROUTES entry returns -- it is an RSS/Atom/JSON Feed document. So
  // these paths deliberately do not reference SuccessEnvelope, and their 200
  // content is the real media type with a `string` schema. OpenAPI 3.1 has no
  // way to describe an XML document's grammar short of inlining a schema that
  // would be fiction, and claiming `application/json` for an RSS body would be
  // worse than saying less: a generated client would parse XML as JSON.
  //
  // Each family emits FOUR paths: the bare path, which content-negotiates all
  // three serializations via `Accept`, plus one path per `.rss`/`.atom`/`.json`
  // suffix pinned to exactly one media type. Both are real, and the suffix form
  // is what feed readers actually request -- documenting only the negotiated
  // path would hide the URLs users paste, and documenting only the suffixes
  // would hide that `Accept` works at all.
  for (const feed of FEED_ROUTES) {
    const parameters = [
      ...feed.path_parameters.map((parameter) => ({
        ...withSharedPathParameterDescription(parameter),
        in: "path",
        required: true,
      })),
      ...feed.query_parameters.map((parameter) => ({
        ...withSharedParameterDescription(parameter),
        in: "query",
        required: false,
      })),
    ];
    const feedResponses = (contentTypes: readonly string[]) => ({
      200: {
        description:
          "The feed document. Cached for 10 minutes and ETagged; a matching `If-None-Match` yields 304.",
        headers: apiResponseHeaders(),
        content: Object.fromEntries(
          contentTypes.map((contentType) => [
            contentType,
            { schema: { type: "string" } },
          ]),
        ),
      },
      304: {
        description: "ETag matched and the cached feed is still valid.",
      },
      400: {
        description:
          "A `since`/`until`/`limit`/`ids` parameter was malformed. Feeds reject these rather than ignoring them.",
        content: {
          "application/json": {
            schema: { $ref: "#/components/schemas/ErrorEnvelope" },
          },
        },
      },
    });

    const allContentTypes = feed.formats.map(
      (format) =>
        FEED_CONTENT_TYPES_BY_FORMAT[
          format as keyof typeof FEED_CONTENT_TYPES_BY_FORMAT
        ],
    );
    const operationId = (suffix: string) =>
      `${feed.id}${suffix}`.replace(/[^a-z0-9]+([a-z0-9])/gi, (_, character) =>
        character.toUpperCase(),
      );

    paths[feed.path] = {
      ...(paths[feed.path] || {}),
      get: {
        operationId: operationId(""),
        summary: OPERATION_SUMMARIES[feed.id],
        // Same split as the routes above: the feed's own prose is a
        // description, and the transport note joins it rather than displacing
        // it. Before, the prose sat in `summary` (167 chars for the shortest)
        // and this one sentence was the whole `description`.
        description: `${feed.description}\n\nContent-negotiated: send \`Accept: application/rss+xml\`, \`application/atom+xml\`, or \`application/feed+json\`. JSON Feed is the default when nothing matches.`,
        tags: feed.tags,
        parameters,
        responses: feedResponses(allContentTypes),
      },
    };

    for (const format of feed.formats) {
      const contentType =
        FEED_CONTENT_TYPES_BY_FORMAT[
          format as keyof typeof FEED_CONTENT_TYPES_BY_FORMAT
        ];
      const suffixPath = `${feed.path}.${format}`;
      paths[suffixPath] = {
        ...(paths[suffixPath] || {}),
        get: {
          operationId: operationId(`-${format}`),
          summary: `${OPERATION_SUMMARIES[feed.id]} (${
            FEED_FORMAT_LABELS[format as keyof typeof FEED_FORMAT_LABELS]
          })`,
          description: `${feed.description}\n\nAlways returns \`${contentType}\`, regardless of \`Accept\`.`,
          tags: feed.tags,
          parameters,
          responses: feedResponses([contentType]),
        },
      };
    }
  }

  // #11045: the realtime chain firehose, modeled as its own path.
  //
  // Like the feeds above, this is NOT the success envelope: the 200 body is a
  // server-sent event stream, and a WebSocket `Upgrade` on the same path gets
  // the WS transport instead -- a handshake OpenAPI cannot describe, so prose
  // does. Published so the `topics` vocabulary rides the contract: the UI (and
  // any generated client) derives the four table names from
  // QUERY_PARAMETER_ENUMS instead of restating them, which was the last pinned
  // copy the #10994 repointing could not dissolve.
  paths[CHAIN_STREAM_OPENAPI_PATH] = {
    get: {
      operationId: openApiOperationId("chain-stream"),
      summary: "Read the realtime chain firehose over SSE or WebSocket",
      description:
        "Subscribe to decoded chain activity as it is captured (#4982, ADR 0015). " +
        "Server-sent events by default; send a WebSocket `Upgrade` header on this " +
        "same path for the WS transport. No auth: this is the same public read-only " +
        "data `/api/v1/chain-events` serves, pushed instead of polled. A filter " +
        "naming only unpublished topics yields a well-formed stream that never " +
        `emits (currently published: ${[...CHAIN_FIREHOSE_PUBLISHED_TABLES].join(", ")}); ` +
        "the stream says so once, at connect.",
      tags: ["chain"],
      parameters: [
        {
          name: "topics",
          in: "query",
          required: false,
          description:
            "Comma-separated source tables to subscribe to. Omitted means every " +
            "topic. Unrecognized names are dropped from the filter, and a filter " +
            "that is ENTIRELY unrecognized matches nothing rather than falling " +
            "back to everything -- a typo'd topic must not subscribe you to the " +
            "full firehose.",
          schema: {
            type: "array",
            items: { type: "string", enum: [...CHAIN_FIREHOSE_TOPICS] },
          },
          style: "form",
          explode: false,
        },
        {
          name: "netuid",
          in: "query",
          required: false,
          description:
            "Only deliver events for this subnet. Applies only to topics whose " +
            "rows carry a `netuid` (`account_events`); un-scoped topics such as " +
            "`blocks` pass through unfiltered. A malformed value degrades to no " +
            "filter rather than an error.",
          schema: parameterSchema(netuidSchema()),
        },
      ],
      responses: {
        200: {
          description:
            "The event stream. After a deploy restarts the hub, the stream is a " +
            "200 that closes immediately carrying an SSE `retry:` interval -- " +
            "the one signal `EventSource` honors -- rather than an error status " +
            "it would treat as fatal.",
          content: { "text/event-stream": { schema: { type: "string" } } },
        },
        503: {
          description:
            "A connection cap refused the subscription (every cap answers " +
            "identically), the firehose is not bound to this deployment, or a " +
            "WebSocket upgrade raced a deploy (with `Retry-After`).",
        },
      },
    },
  };

  return {
    openapi: "3.1.0",
    info: {
      title: "Metagraphed API",
      version: CONTRACT_VERSION,
      description:
        "Public API over Metagraphed registry artifacts and Bittensor chain data. " +
        "Each operation declares its HTTP method. Anonymous access is rate-limited. " +
        "Supported operations accept optional x402 payment for additional headroom. " +
        "JSON artifact responses use the stable " +
        "envelope `{ ok, schema_version, data, meta }` (API errors: `{ ok: false, error }`). " +
        "An x402 402 response is a direct payment quote; CSV, feeds, and streams " +
        "use their declared media types. Cacheable responses carry `ETag` + " +
        "`Cache-Control`. Multi-network: insert a `/{network}/` segment after `/api/v1/` " +
        "(mainnet is the default — omit it) to read testnet data, e.g. " +
        "`/api/v1/testnet/subnets`. Testnet exposes the subset of routes that have " +
        "data; `/api/v1/lineage` tracks which testnet subnets have graduated.",
    },
    servers: [
      {
        url: `https://${PRIMARY_DOMAIN}`,
        description:
          "Production (mainnet default; insert /testnet/ after /api/v1/ for testnet data)",
      },
    ],
    // The API is intentionally public + unauthenticated; an empty top-level
    // security requirement is the OpenAPI signal that no scheme applies (#743).
    security: [],
    paths,
    components: {
      schemas: {
        ...componentSchemas,
        GeneratedOpenApiMarker: {
          type: "object",
          properties: {
            generated_at: { const: generatedAt },
          },
        },
      },
      headers: {
        ETag: { schema: { type: "string" } },
        CacheControl: { schema: { type: "string" } },
        ContractVersion: { schema: { type: "string" } },
        X402PaymentRequired: {
          description:
            "Base64-encoded x402 v2 quote, identical to the direct JSON response body.",
          schema: {
            type: "string",
            contentEncoding: "base64",
            contentMediaType: "application/json",
            contentSchema: { $ref: "#/components/schemas/X402PaymentRequired" },
          },
        },
        X402PaymentResponse: {
          description:
            "Base64-encoded facilitator settlement result. Read the HTTP status and error code to distinguish a completed payment receipt from a pending settlement result.",
          schema: {
            type: "string",
            contentEncoding: "base64",
            contentMediaType: "application/json",
          },
        },
        X402RetryAfter: {
          description:
            "Seconds to wait before retrying the identical HTTP request and PAYMENT-SIGNATURE. A pending settlement must be reconciled with the same payment payload.",
          schema: { type: "integer", minimum: 1 },
          example: 5,
        },
      },
      // Every worked response example, once each — referenced by the media
      // types above rather than repeated into them. See the naming note on
      // buildOpenApiExampleRegistry.
      examples: exampleRegistry.examples,
    },
    "x-metagraphed": {
      schema_version: SCHEMA_VERSION,
      contract_version: CONTRACT_VERSION,
      generated_at: generatedAt,
      canonical_artifact_base_path: ARTIFACT_BASE_PATH,
      notes:
        "OpenAPI describes Worker response envelopes and canonical artifact payloads. Raw /metagraph JSON remains the reviewed source contract.",
    },
  };
}

const FIXTURE_DETAIL_OPENAPI_EXAMPLE = {
  schema_version: 1,
  generated_at: "1970-01-01T00:00:00.000Z",
  surface_id: "7:subnet-api:new_v2",
  netuid: 7,
  subnet_slug: "allways",
  subnet_name: "AllWays",
  kind: "subnet-api",
  captured_at: "2026-06-16T12:00:00.000Z",
  request: { method: "GET", url: "https://api.all-ways.io/health" },
  response: {
    status: 200,
    content_type: "application/json",
    body: { ok: true },
  },
};

const UNAVAILABLE_VALIDATOR_EXAMPLE_ROUTES = new Set(["validator-history"]);
const UNAVAILABLE_VALIDATOR_EXAMPLE_FIELDS = new Set([
  "total_stake_tao",
  "root_stake_tao",
  "alpha_stake_tao",
  "apy_estimate",
  "stake_dominance",
  "rewards_per_1000_tao",
  "rewards_per_1000_alpha",
  "stake_share",
  "dividend_efficiency",
  "realized_return_1d",
  "realized_return_1d_as_of",
  "realized_return_1w",
  "realized_return_1w_as_of",
  "realized_return_1m",
  "realized_return_1m_as_of",
]);
// The routes whose capital the stake pools fill (MET-7467): their examples
// sample it, and clear only the fields no source fills.
const STAKE_POOLS_EXAMPLE_ROUTES = new Set([
  "global-validators",
  "validator-detail",
  "compare-validators",
  "validator-operator-directory",
  "accounts-list",
  "account-holder-directory",
]);
const ALWAYS_NULL_EXAMPLE_FIELDS = new Set([
  "stake_concentration",
  "realized_return_1d",
  "realized_return_1d_as_of",
  "realized_return_1w",
  "realized_return_1w_as_of",
  "realized_return_1m",
  "realized_return_1m_as_of",
]);

// Nullable compatibility schemas also accept old payloads. Their worked examples
// must describe current availability, rather than the sampler's numeric branch.
// Only sampled fields are copied; absent fields stay absent in strict schemas.
function unavailableCapitalExample(
  value: unknown,
  fields: Set<string>,
): unknown {
  if (Array.isArray(value)) {
    return value.map((cell) => unavailableCapitalExample(cell, fields));
  }
  const row = rowOf(value);
  if (!row) return value;
  return Object.fromEntries(
    Object.entries(row).map(([key, cell]) => [
      key,
      fields.has(key) ? null : unavailableCapitalExample(cell, fields),
    ]),
  );
}

function openApiExampleForRoute(
  entry: (typeof API_ROUTES)[number],
  responseSchema: Row,
  componentSchemas: Record<string, Schema>,
) {
  const example =
    rowOf(sampleFromSchema(responseSchema, componentSchemas)) ??
    EMPTY_CONTRACT_ROW;
  if (entry.id === "economics-trends") {
    return {
      ...example,
      data: buildEconomicsTrends(
        [
          {
            snapshot_date: "2026-06-02",
            total_stake_tao: 12500.5,
            alpha_price_tao: 0.03125,
            validator_count: 64,
            miner_count: 192,
            emission_share: 0.007752,
          },
        ],
        { window: "30d", windowDays: 30 },
      ),
    };
  }
  if (entry.id === "tao-usd") {
    const observedAt = Date.parse("2026-08-03T00:02:00.000Z");
    return {
      ...example,
      data: buildTaoUsdSeries(
        [
          {
            observed_at: observedAt,
            block_number: 25_692_601,
            usd_per_tao: null,
            price_basis: "insufficient_pools",
            eth_usd: 1900,
            pool_count: 0,
          },
          {
            observed_at: observedAt - 60_000,
            block_number: 25_692_596,
            usd_per_tao: 198,
          },
          {
            observed_at: observedAt - 120_000,
            block_number: 25_692_591,
            usd_per_tao: 196,
          },
        ],
        { window: "1h", now: () => observedAt + 1000 },
      ),
    };
  }
  if (entry.id === "subnet-price-share-composition") {
    // The generic sampler includes optional degradation independently of the
    // measurements. Use the canonical decline so the worked example cannot
    // claim both an unavailable store and a populated timeline.
    return { ...example, data: buildSubnetPriceShareComposition(null) };
  }
  if (entry.id === "account-portfolio") {
    const pricedAt = "2026-06-01T00:00:00.000Z";
    return {
      ...example,
      data: {
        ...rowOf(example.data),
        total_stake_tao: 0.5,
        stake_concentration: null,
        stake_priced_at: pricedAt,
        stake_breakdown: {
          root_stake_tao: 0.125,
          alpha_stake_tao: 0.375,
          subnets: [
            {
              netuid: 7,
              hotkey_count: 2,
              stake_alpha: 1.5,
              stake_tao: 0.375,
              priced_at: pricedAt,
            },
          ],
        },
      },
    };
  }
  if (UNAVAILABLE_VALIDATOR_EXAMPLE_ROUTES.has(entry.id)) {
    return unavailableCapitalExample(
      example,
      UNAVAILABLE_VALIDATOR_EXAMPLE_FIELDS,
    );
  }
  if (STAKE_POOLS_EXAMPLE_ROUTES.has(entry.id)) {
    return unavailableCapitalExample(example, ALWAYS_NULL_EXAMPLE_FIELDS);
  }
  if (entry.id !== "fixture-detail") {
    return example;
  }
  return {
    ...example,
    data: FIXTURE_DETAIL_OPENAPI_EXAMPLE,
    meta: {
      artifact_path: "/metagraph/fixtures/7:subnet-api:new_v2.json",
      cache: "standard",
      contract_version: CONTRACT_VERSION,
      generated_at: FIXTURE_DETAIL_OPENAPI_EXAMPLE.generated_at,
      published_at: null,
      source: "r2",
    },
  };
}

export function artifactPathFromTemplate(template: string, params: Row = {}) {
  return (
    template
      .replace("{netuid}", String(params.netuid ?? ""))
      .replace("{uid}", String(params.uid ?? ""))
      .replace("{ss58}", String(params.ss58 ?? ""))
      // {hotkey} shares compileRoutePattern's __METAGRAPH_SS58__ token, so the
      // compiled regex's named capture group is `ss58`, not `hotkey` — read
      // from params.ss58 here too, or a matched /validators/{hotkey} route
      // would always substitute an empty string.
      .replace("{hotkey}", String(params.ss58 ?? ""))
      .replace("{slug}", String(params.slug ?? ""))
      .replace("{date}", String(params.date ?? ""))
      .replace("{surface_id}", String(params.surface_id ?? ""))
      .replace("{ref}", String(params.ref ?? ""))
      .replace("{hash}", String(params.hash ?? ""))
      .replace("{tag}", String(params.tag ?? ""))
  );
}

export function compileRoutePattern(pathTemplate: string) {
  const tokenized = pathTemplate
    .replace(/\{netuid\}/g, "__METAGRAPH_NETUID__")
    .replace(/\{uid\}/g, "__METAGRAPH_UID__")
    // Crowdloan {crowdloan_id} (#8696): a u32 id, same numeric shape as
    // {uid}, kept as its own token since it indexes an unrelated collection.
    .replace(/\{crowdloan_id\}/g, "__METAGRAPH_CROWDLOAN_ID__")
    .replace(/\{spec_version\}/g, "__METAGRAPH_SPEC_VERSION__")
    .replace(/\{ss58\}/g, "__METAGRAPH_SS58__")
    // {hotkey} (#4334/7.1) is structurally the same SS58 shape as {ss58} —
    // just a more self-documenting path-parameter name for a route that only
    // ever accepts a hotkey, not any account. Same character class/length.
    .replace(/\{hotkey\}/g, "__METAGRAPH_SS58__")
    .replace(/\{slug\}/g, "__METAGRAPH_SLUG__")
    .replace(/\{date\}/g, "__METAGRAPH_DATE__")
    .replace(/\{surface_id\}/g, "__METAGRAPH_SURFACE_ID__")
    // Block-explorer {ref} (#1345): a numeric block_number OR a 0x block_hash.
    .replace(/\{ref\}/g, "__METAGRAPH_REF__")
    // Block-explorer {hash} (#1345/#1848): a 0x extrinsic_hash OR
    // composite <block_number>-<extrinsic_index> ref.
    .replace(/\{hash\}/g, "__METAGRAPH_HASH__")
    // Domain rollup {tag} (#6749/#6750): one of the fixed 14 domain/capability
    // tags (src/domain-tags.ts) — same lowercase-hyphen shape as {slug}, kept
    // as its own token since it's a distinct, unrelated enum.
    .replace(/\{tag\}/g, "__METAGRAPH_TAG__")
    // EVM {h160} (#6725/#6728): a 20-byte 0x-prefixed hex address, distinct
    // from {ss58}/{hotkey}'s base58 shape.
    .replace(/\{h160\}/g, "__METAGRAPH_H160__")
    // {id} (#9967): the opaque record id on the two per-caller routes --
    // /api/v1/webhooks/subscriptions/{id} (a UUID v4, which the handler
    // enforces) and /api/v1/alerts/triggers/{id} (an opaque string). One token
    // for both, at the looser of the two shapes: this only decides whether a
    // path MATCHES the template, and each handler validates its own id
    // properly. Tightening it to a UUID here would make the alerts route
    // unmatchable, which is the bug this is fixing.
    .replace(/\{id\}/g, "__METAGRAPH_ID__");
  const pattern = tokenized
    .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
    .replace(/__METAGRAPH_NETUID__/g, "(?<netuid>\\d+)")
    .replace(/__METAGRAPH_UID__/g, "(?<uid>\\d+)")
    .replace(/__METAGRAPH_CROWDLOAN_ID__/g, "(?<crowdloan_id>\\d+)")
    .replace(/__METAGRAPH_SPEC_VERSION__/g, "(?<spec_version>\\d+)")
    .replace(/__METAGRAPH_SS58__/g, "(?<ss58>[1-9A-HJ-NP-Za-km-z]{47,48})")
    .replace(/__METAGRAPH_SLUG__/g, "(?<slug>[a-z0-9-]+)")
    .replace(/__METAGRAPH_DATE__/g, "(?<date>\\d{4}-\\d{2}-\\d{2})")
    .replace(
      /__METAGRAPH_SURFACE_ID__/g,
      "(?<surface_id>[A-Za-z0-9][A-Za-z0-9:._-]*)",
    )
    .replace(/__METAGRAPH_REF__/g, "(?<ref>\\d+|0x[0-9a-fA-F]{64})")
    .replace(/__METAGRAPH_HASH__/g, "(?<hash>0x[0-9a-fA-F]{64}|\\d+-\\d+)")
    .replace(/__METAGRAPH_TAG__/g, "(?<tag>[a-z-]+)")
    .replace(/__METAGRAPH_H160__/g, "(?<h160>0x[0-9a-fA-F]{40})")
    .replace(/__METAGRAPH_ID__/g, "(?<id>[A-Za-z0-9][A-Za-z0-9:._-]*)")
    // `{network}` on the /api/v1/{network}/… twins. The alternation is
    // NETWORK_ALIASES itself rather than a `[^/]+` catch-all, so a twin
    // template cannot swallow a sibling literal segment.
    .replace(
      /__METAGRAPH_NETWORK__/g,
      `(?<network>${NETWORK_ALIASES.join("|")})`,
    );
  return new RegExp(`^${pattern}\\/?$`);
}

/**
 * The contract path template a concrete request pathname resolves to, or null
 * when no route matches (#10065).
 *
 * Derived from `API_ROUTES` through `compileRoutePattern`, so it is the same
 * statement the OpenAPI artifact is built from rather than a second table.
 * The handlers use it to look their own declared query parameters up, which is
 * what lets 119 hand-written allowlist arrays go away.
 *
 * Specificity: a fully literal template wins over a parameterised one, so
 * `/api/v1/subnets/movers` resolves to itself and not to
 * `/api/v1/subnets/{netuid}`. Ties break on the number of path parameters,
 * fewest first — `compileRoutePattern`'s character classes already keep an
 * ss58 out of a `{netuid}` slot, so this only has to settle overlap between
 * templates that could both legitimately match.
 */
const ROUTE_PATTERNS = (() => {
  const paths = new Map<string, { path: string; method: string }>();
  for (const route of API_ROUTES) {
    paths.set(`${route.method}:${route.path}`, {
      path: route.path,
      method: route.method,
    });
    // The /{network}/ twins are not their own API_ROUTES entries -- they are
    // generated from the base template, the same way buildOpenApiArtifact
    // emits them. Deriving them here keeps the two in step by construction.
    const twin = networkVariantPath(route.path);
    if (twin)
      paths.set(`${route.method}:${twin}`, {
        path: twin,
        method: route.method,
      });
  }
  return [...paths.values()]
    .map(({ path, method }) => ({
      path,
      method,
      parameters: (path.match(/\{[a-z_0-9]+\}/g) ?? []).length,
      pattern: compileRoutePattern(
        path.replace(/\{network\}/g, "__METAGRAPH_NETWORK__"),
      ),
    }))
    .sort((a, b) => a.parameters - b.parameters);
})();

/**
 * The contract path a request pathname resolves to, with any `/{network}/`
 * prefix stripped back to the base template.
 *
 * A twin serves the same payload from a different store, so it declares the
 * same query parameters; callers asking "what may this request carry" want the
 * base template's answer. GET remains the default for query parsing; callers
 * checking write-route existence can pass the request method explicitly.
 */
export function contractPathForPathname(
  pathname: string,
  method = "GET",
): string | null {
  for (const route of ROUTE_PATTERNS) {
    if (route.method === method && route.pattern.test(pathname)) {
      return route.path.startsWith("/api/v1/{network}/")
        ? `/api/v1/${route.path.slice("/api/v1/{network}/".length)}`
        : route.path;
    }
  }
  return null;
}

function artifact(
  id: string,
  pathValue: string,
  description: string,
  schemaRef: string | null,
  options: {
    status?: string;
    retirement?: RetirementInfo | null;
    computed?: boolean;
  } = {},
) {
  const {
    status = ARTIFACT_STATUS_LIVE,
    retirement = null,
    computed = false,
  } = options;
  return {
    id,
    path: pathValue,
    description,
    schema_ref: schemaRef,
    storage_tier: artifactStorageTierForPath(pathValue),
    status,
    // Null for a live artifact; for a retired one it mirrors the response the
    // route actually returns, so the catalog and the runtime cannot disagree.
    retirement,
    // True when the route is computed live per request and no file is ever
    // written for it (see COMPUTED_LIVE above). Build/validation concern only —
    // deliberately NOT emitted in contracts.json, where `storage_tier` already
    // tells a consumer where the bytes come from.
    computed,
  };
}

function artifactContentType(pathValue: string) {
  if (pathValue.endsWith(".d.ts")) {
    return "text/plain; charset=utf-8";
  }
  return "application/json";
}

function route(
  id: string,
  method: string,
  pathValue: string,
  artifactPath: string,
  description: string,
  cache: string,
  tags: string[],
  queryParameters: QueryParametersInput = [],
  pathParameters: Row[] = [],
  // #9092: the component name of a JSON request body, for the routes that take
  // one. Every route was GET until /api/v1/ask was registered, so nothing in
  // this contract could express a body -- and an operation whose body is
  // undocumented is worse than no entry at all when the body IS the input.
  requestBodySchema: string | null = null,
) {
  const querySpec = normalizeQueryParameters(queryParameters);
  let publishedQueryParameters: QueryParameterSpec[] | undefined;
  return {
    id,
    method,
    path: pathValue,
    request_body_schema: requestBodySchema,
    artifact_path: artifactPath,
    description,
    cache,
    tags,
    query_collection: querySpec.collection,
    query_filter_names: querySpec.filterNames,
    // OpenAPI/catalog generation needs every parameter's JSON Schema. A data
    // request only needs its own Zod validator, so defer this separate output.
    get query_parameters() {
      return (publishedQueryParameters ??= queryParametersFromSchema(
        pathValue,
        querySpec,
      ));
    },
    csv_response: querySpec.csvResponse,
    path_parameters: pathParameters,
  };
}

/**
 * A route's published query parameters, with every CONSTRAINT read from Zod
 * (#10063).
 *
 * 3/5 of #10060. `schemas-src/route-queries.ts` and `listQuerySchema()` became
 * the single statement of a route's query contract in 2/5, and
 * `validate:route-query-parity` proved they equal what is published. This is
 * where that proof gets cashed in: the `schema` object on every published
 * parameter now comes from the Zod, so there is nothing left to keep in step.
 *
 * WHERE THE PROSE COMES FROM, three sources in precedence order (#10219):
 *
 *   1. the route's own inline `description` -- it names what the rows are, and
 *      135 parameters have one for that reason;
 *   2. `SHARED_QUERY_PARAMETER_DESCRIPTIONS`, keyed by name;
 *   3. the BUILDER's `.describe()`, taken from the Zod.
 *
 * Rung 3 is new, and #10063 deferred it correctly: that step's whole value was
 * being a provable no-op, and moving sentences inside it would have made the
 * proof meaningless. The reason to add it now is measurable -- 310 of 910
 * published query parameters carried NO description at all, including every
 * `block_start`, `block_end`, `from` and `to`, which are exactly the ones whose
 * prose holds something a caller cannot infer. `blockBoundSchema(edge)` knows
 * it is the first or last end of a range and which way the pair is ordered;
 * none of that reached `openapi.json` while the builder's sentence was dropped.
 *
 * THE BUILDER GOES LAST, NOT SECOND, and that ordering is the whole care in
 * this change. The first attempt put it above the shared map and would have
 * published a contract lie on ~130 routes: `limitSchema`'s sentence says an
 * over-ceiling value "is clamped to the ceiling rather than rejected", which is
 * true of MCP and false of REST, where it is a 400. The shared map exists
 * BECAUSE the two surfaces behave differently for that one parameter -- see its
 * own header, which measured both -- so it has to outrank a builder shared by
 * both surfaces. A parameter the map does not cover falls through to the
 * builder, which is where the 310 get their prose.
 *
 * ORDER IS THE ZOD'S. Object keys are authored in the order the route
 * published them, which is what makes this emit an identical parameter list
 * rather than a re-sorted one.
 *
 * A route with no schema keeps what it declared. That cannot happen while
 * `validate:route-query-parity` passes -- it fails on any unclassified route --
 * but falling back beats emitting nothing if it ever does.
 */
/**
 * The builder's own sentence, lifted out of the emitted schema object.
 *
 * `.describe()` lands INSIDE the JSON Schema, and a published parameter carries
 * its prose at the PARAMETER level. `parameterSchemaFor` strips it from the
 * schema below, so this is the only chance to keep it.
 */
function describedByBuilder(property: Row): string | undefined {
  const description = property.description;
  return typeof description === "string" && description.length > 0
    ? description
    : undefined;
}

function queryParametersFromSchema(
  pathValue: string,
  querySpec: ReturnType<typeof normalizeQueryParameters>,
): QueryParameterSpec[] {
  const declared = querySpec.parameters as QueryParameterSpec[];
  const schema = querySchemaForRoute({
    path: pathValue,
    query_collection: querySpec.collection,
    query_filter_names: querySpec.filterNames,
    csv_response: querySpec.csvResponse,
  });
  if (!schema) return declared;
  const describedBy = new Map(
    declared.map((parameter) => [parameter.name, parameter.description]),
  );
  const catalogLimit = CATALOG_JSON_LIMITS.get(pathValue);
  if (catalogLimit !== undefined && querySpec.csvResponse) {
    describedBy.set(
      "limit",
      `Maximum rows per page (1-${MAX_LIMIT}). JSON defaults to ${catalogLimit}. Follow meta.pagination.next_cursor for more rows. CSV returns every matching row unless limit, cursor or page_snapshot is supplied.`,
    );
  }
  const emitted = z.toJSONSchema(schema, {
    target: "draft-2020-12",
    io: "input",
  }) as Row;
  return Object.entries((emitted.properties ?? {}) as Record<string, Row>).map(
    ([name, property]) => {
      // All three rungs resolve here, because this is the only point where all
      // three are still visible: `parameterSchemaFor` strips the builder's
      // sentence out of the schema object below, so a later pass cannot see it.
      //
      // Rung 2 is checked by NAME rather than applied here --
      // `withSharedParameterDescription` still owns the wording, and it
      // interpolates each route's own ceiling/enum into it. Asking only
      // "does the map cover this name" keeps one owner for the sentence, stops
      // the builder from pre-empting it, and avoids reading the map itself
      // from a point where it is not yet initialized (see
      // SHARED_DESCRIPTION_NAMES).
      const description =
        describedBy.get(name) ??
        (SHARED_DESCRIPTION_NAMES.has(name)
          ? undefined
          : describedByBuilder(property));
      return {
        name,
        ...(description === undefined ? {} : { description }),
        // `description` is stripped from the schema OBJECT for the same reason
        // the parity gate strips it: every vocabulary builder carries one, and
        // the published schema does not. The three parameters that DO publish
        // one inside their schema keep it, because it is re-applied below from
        // what the route declared.
        schema: parameterSchemaFor(property, declared, name),
      };
    },
  );
}

/**
 * One parameter's published `schema` object.
 *
 * Zod's `.describe()` lands INSIDE the emitted schema, and 675 of the 678
 * published parameters carry their description at the PARAMETER level instead
 * -- so the Zod description is dropped. Three publish theirs inside the schema
 * (`counterparty` and `limit` on /accounts/{ss58}/counterparties, `cursor` on
 * /chain-events); those keep the one the route declared, so this stays
 * byte-identical rather than quietly relocating three descriptions.
 */
function parameterSchemaFor(
  property: Row,
  declared: QueryParameterSpec[],
  name: string,
): Row {
  // `examples` goes with it, for the same reason and with the same list the
  // parity gate strips: the vocabulary carries example values for the MCP
  // surface, REST has never published them, and emitting them here would add
  // an `examples` array to 400+ schema objects under cover of a refactor.
  // Publishing them is a real improvement and belongs in the content pass,
  // where the diff is the point rather than a side effect.
  const {
    description: _zodDescription,
    examples: _zodExamples,
    ...constraints
  } = stripSentinelIntegerBounds(property);
  const declaredSchema = declared.find((entry) => entry.name === name)
    ?.schema as Row | undefined;
  const inSchemaDescription = declaredSchema?.description as string | undefined;
  return inSchemaDescription === undefined
    ? constraints
    : { description: inSchemaDescription, ...constraints };
}

/**
 * What `queryCollection` accepts, DECLARED.
 *
 * It was `Row & { filters?; sort? }`, so the two named options were typed and
 * every other one was `any` -- `options.rangeFilters` could have been a
 * string and `options.search` a number, and both would have compiled straight
 * into the published collection config (#10782).
 */
interface QueryCollectionOptions<
  Filters extends Record<string, z.ZodType>,
  Sort extends readonly [string, ...string[]],
> {
  filters?: Filters;
  sort?: Sort;
  /** Param name -> the row field a comma-separated list matches against. */
  csvFilters?: Record<string, string>;
  /** Param name -> the row array field(s) whose union is tested. */
  arrayFilters?: Record<string, string[]>;
  /** Fields accepting `min_F` / `max_F` inclusive numeric bounds. */
  rangeFilters?: string[];
  /** Param name -> the row field whose PRESENCE it tests. */
  presenceFilters?: Record<string, string>;
  /** Boolean param -> whether the row field belongs to the configured values. */
  valueSetFilters?: Record<
    string,
    { field: string; values: readonly string[] }
  >;
  /** Row fields a free-text `q` searches across. */
  search?: string[];
}

function queryCollection<
  Filters extends Record<string, z.ZodType> = Record<string, z.ZodType>,
  Sort extends readonly [string, ...string[]] = readonly [string, ...string[]],
>(dataKey: string, options: QueryCollectionOptions<Filters, Sort> = {}) {
  // `filters` is authored as ZOD and stored twice (#10080): once as the emitted
  // JSON every existing reader already uses, and once as the Zod itself so
  // `listQuerySchema()` can compose with it.
  //
  // Two renderings of ONE authored input, both computed here -- not two
  // declarations. The distinction matters: the JSON form is what
  // `validateListQuery` reads at RUNTIME (`type`, `enum`, `maxLength`,
  // `pattern`, `maximum`) to decide a 400, so it cannot become a second thing
  // somebody edits.
  // Typed as the AUTHORED filters, not widened to Record<string, ZodType>.
  // Widening erased which filters a collection has, so a reader could not
  // reference `API_QUERY_COLLECTIONS.curation.filter_schemas.netuid` and had to
  // restate the schema instead -- which is exactly what the 34 collection
  // routes' MCP tools were doing (#10064).
  const filterSchemas = (options.filters || {}) as Filters;
  return {
    data_key: dataKey,
    filters: Object.fromEntries(
      Object.entries(filterSchemas).map(([name, schema]) => [
        name,
        parameterSchema(schema),
      ]),
    ),
    filter_schemas: filterSchemas,
    // CSV membership filters: param name -> the row field it matches against.
    // e.g. { netuids: "netuid" } makes `?netuids=1,7,74` return those rows.
    csv_filters: options.csvFilters || {},
    // Array-membership filters: param name -> the row array field(s) whose
    // union is tested for the value. e.g. { domain: ["categories",
    // "derived_categories"] } makes `?domain=inference` match either array.
    array_filters: options.arrayFilters || {},
    // Numeric range filters: each field F here accepts `min_F` and `max_F` query
    // params (inclusive bounds on the numeric row[F]). Generalizes the one-off
    // hand-rolled min_readiness the MCP list_subnets tool did.
    range_filters: options.rangeFilters || [],
    // Presence filters: param name -> the row field whose PRESENCE it tests.
    // e.g. { rate_limited: "rate_limit_notes" } makes `?rate_limited=true`
    // return rows that document a limit and `=false` those that do not.
    //
    // A fourth filter kind rather than a derived boolean on the row, because
    // "has a rate limit" IS `rate_limit_notes != null` -- publishing both would
    // be two fields that can disagree. The engine already carries csv/array/
    // range kinds; presence is the one it was missing, and it is the reason
    // /apis had to filter this one client-side over a single page (#9117).
    presence_filters: options.presenceFilters || {},
    value_set_filters: options.valueSetFilters || {},
    search_keys: options.search || [],
    // Typed as the AUTHORED list for the same reason `filter_schemas` is: a
    // reader that cannot see WHICH columns a collection sorts by has to
    // restate the enum, and 30 MCP tools did (#10064).
    sort_fields: (options.sort || []) as Sort,
  };
}

// A closed-set filter. Returns Zod so a collection's filters are all one kind
// of thing (#10080); queryCollection() renders it to `{type:"string", enum}`,
// byte-for-byte what this used to return directly.
function enumSchema(values: readonly string[]) {
  return z.enum(values as [string, ...string[]]);
}

/**
 * One collection list route's query parameters, as Zod (#10080).
 *
 * The 34 collection routes are the ones no hand-written `*QuerySchema` can
 * cover: `listQuery()` GENERATES their 9-18 parameters from the collection
 * config, so a hand-written copy would be a second declaration of a computed
 * thing — the exact failure #10073 removed one layer of.
 *
 * This composes the same parameter set from the same config, so 3/5 can emit
 * the published parameters from Zod and 4/5 can derive the MCP tool's inputs
 * from it. `tests/query-collection-schema.test.ts` asserts the two agree for
 * every collection, because two producers of one parameter list is precisely
 * what must not be able to drift.
 *
 * Everything is `.optional()`: a query parameter is, and the handlers own their
 * own defaults (see limitSchema's note on why the default is declared rather
 * than applied).
 */
export function listQuerySchema(
  collection: string,
  {
    exclude = [],
    csvResponse = false,
    defaultLimit,
    extend = {},
  }: ListQuerySchemaOptions = {},
): z.ZodObject {
  const config =
    API_QUERY_COLLECTIONS[collection as keyof typeof API_QUERY_COLLECTIONS];
  /* v8 ignore next 3 -- same developer config invariant listQuery() guards */
  if (!config) {
    throw new Error(`Unknown API query collection: ${collection}`);
  }
  const excluded = new Set(exclude);
  const shape: Record<string, z.ZodType> = { ...extend };

  for (const [name, schema] of Object.entries(
    config.filter_schemas as Record<string, z.ZodType>,
  )) {
    if (!excluded.has(name)) shape[name] = schema.optional();
  }
  if ((config.search_keys as string[]).length > 0) {
    shape.q = querySchema().optional();
  }
  // Each numeric range field F -> an inclusive `min_F` + `max_F` pair. Plain
  // numbers, not integers: `numberParam` is what validateListQuery accepts, and
  // several of these fields are ratios.
  for (const field of config.range_filters as string[]) {
    shape[`min_${field}`] = z.number().optional();
    shape[`max_${field}`] = z.number().optional();
  }
  shape.fields = fieldsSchema().optional();
  shape.limit = limitSchema(MAX_LIMIT, defaultLimit).optional();
  shape.cursor = numericCursorSchema().optional();
  shape.page_snapshot = collectionSnapshotParamSchema().optional();
  // A collection that declares no sort keys publishes `enum: []`, which
  // `z.enum()` cannot express — it stays absent rather than being invented.
  const sortFields = config.sort_fields as string[];
  if (sortFields.length > 0) {
    shape.sort = sortSchema(sortFields as [string, ...string[]]).optional();
  }
  shape.order = orderSchema().optional();
  // formatSchema()'s twin for the collection routes, and it carries the same
  // published default (#10060): omitting `format` keeps the JSON envelope.
  if (csvResponse) {
    shape.format = z.enum(["json", "csv"]).meta({ default: "json" }).optional();
  }

  return z.object(shape).strict();
}

/**
 * The Zod query schema for one route, whichever producer owns it (#10062).
 *
 * Two producers, because the surface genuinely has two kinds of route and a
 * single one would be wrong for half of them:
 *
 *   COLLECTION routes generate 9-18 parameters from `API_QUERY_COLLECTIONS`,
 *   so `listQuerySchema()` composes from that same config. Hand-writing them
 *   would be a second declaration of a computed thing.
 *
 *   EVERY OTHER route states its own, in `ROUTE_QUERY_SCHEMAS`.
 *
 * `null` means the route is classified NOWHERE, which
 * `validate:route-query-parity` treats as a failure rather than as "takes no
 * parameters" -- the two are different claims, and only one of them should
 * survive a route quietly losing its query contract.
 *
 * Used by the gate today. 3/5 (#10063) makes `route()` emit from it and 4/5
 * (#10064) derives the MCP tool inputs from it.
 */
/**
 * Does the route REQUIRE this query parameter? (#10401)
 *
 * Asks the schema by parsing `undefined` rather than reading a flag: that is
 * the same question the runtime validator answers, so the spec cannot disagree
 * with the parse. It also gets `.default()` right for free -- a defaulted field
 * accepts `undefined` and returns the default, so it is NOT required, which a
 * naive "has .optional()" check would get wrong in the direction that publishes
 * a mandatory parameter nobody has to send.
 *
 * A parameter with no schema entry is reported optional. That is the shape of
 * the routes that declare parameters without a Zod object at all, and inventing
 * a requirement for them would fail requests the handler accepts.
 */
export function isRequiredQueryParameter(
  entry: {
    path: string;
    query_collection?: string | null;
    query_filter_names?: string[];
    csv_response?: boolean;
  },
  name: string,
): boolean {
  const field = querySchemaForRoute(entry)?.shape?.[name];
  return field ? !field.safeParse(undefined).success : false;
}

export function querySchemaForRoute(entry: {
  path: string;
  query_collection?: string | null;
  query_filter_names?: string[];
  csv_response?: boolean;
}): z.ZodObject | null {
  if (entry.query_collection) {
    const config = (API_QUERY_COLLECTIONS as Record<string, Row>)[
      entry.query_collection
    ];
    /* v8 ignore next 3 -- same developer config invariant listQuery() guards */
    if (!config) {
      throw new Error(
        `Unknown API query collection: ${entry.query_collection}`,
      );
    }
    // `query_filter_names` is the KEPT set, so the exclusion is its complement.
    // Read that way round rather than re-deriving the exclusions, because the
    // route entry is what listQuery() actually produced.
    const kept = new Set(entry.query_filter_names ?? []);
    return listQuerySchema(entry.query_collection, {
      defaultLimit: CATALOG_JSON_LIMITS.get(entry.path),
      exclude: Object.keys(config.filter_schemas as Row).filter(
        (name) => !kept.has(name),
      ),
      csvResponse: entry.csv_response === true,
      extend: LIST_QUERY_ROUTE_EXTRAS[entry.path] ?? {},
    });
  }
  // ROUTE_QUERY_SCHEMAS is literal-keyed so mcp-tools can `z.infer<>` a single
  // route's shape (#10064); this lookup is by a runtime string, which that
  // typing deliberately does not admit.
  const declared = (ROUTE_QUERY_SCHEMAS as Record<string, z.ZodObject>)[
    entry.path
  ];
  if (declared) return declared;
  return NO_QUERY_PARAMETERS.includes(entry.path)
    ? z.object({}).strict()
    : null;
}

/**
 * The GET route a request pathname resolves to, or null.
 *
 * A map rather than the linear `.find()` three call sites were each doing:
 * this is on the request path for every GET, and `API_ROUTES` is ~250 entries.
 */
const GET_ROUTES_BY_PATH: ReadonlyMap<string, ApiRouteEntry> = new Map(
  API_ROUTES.filter((entry) => entry.method === "GET").map((entry) => [
    entry.path,
    entry,
  ]),
);

/**
 * One entry of `API_ROUTES`, derived from it rather than restated.
 *
 * This used to be a hand-written interface listing six of the fields `route()`
 * builds, so `API_ROUTES` -- whose element type is inferred from that builder
 * -- was not assignable to it and the one consumer wrote
 * `API_ROUTES as unknown as ApiRouteEntry[]` (#11339). A restated shape also
 * cannot notice a field being renamed in the builder; an indexed access
 * cannot miss it.
 */
type ApiRouteEntry = (typeof API_ROUTES)[number];

export function getRouteForPathname(pathname: string): ApiRouteEntry | null {
  // The contract path itself first, so a caller that already HAS one -- a
  // GraphQL resolver naming the route its field mirrors -- resolves. Matching
  // it as a request pathname would fail: `{netuid}` is a template token, and
  // the compiled patterns only accept the concrete segment it stands for.
  const declared = GET_ROUTES_BY_PATH.get(pathname);
  if (declared) return declared;
  const routePath = contractPathForPathname(pathname);
  if (routePath === null) return null;
  return GET_ROUTES_BY_PATH.get(routePath) ?? null;
}

/**
 * A route's query schema in BOTH the form it publishes and the form a URL can
 * carry (#10218) -- the pair the REST boundary parses with.
 *
 * `plain` is what the contract says: `limit` is an integer, `netuid` is a u16.
 * `wire` is the same schema re-typed for the encoding a query string actually
 * uses, where every value is a string. The schema declares the TYPE; the
 * boundary declares the ENCODING. Coercing in the shared vocabulary instead
 * would loosen MCP -- which is handed real JSON numbers and must keep
 * rejecting `limit: "20"` as a type error -- to fix REST.
 *
 * Both are returned together because the boundary needs both: `wire` decides
 * whether the request is valid, and `plain` is what a rejection message is
 * derived from (the bound a caller violated is only legible in the published
 * form).
 *
 * `args` is the third form, and it is the one that was missing (#10772). The
 * two above conflated a VOCABULARY affordance with an ENCODING one: `wire`
 * carries the string->number coercion a query string needs AND the
 * case-insensitive enum, which has nothing to do with encoding. A surface
 * handed real JSON values -- GraphQL, MCP -- needs the second without the
 * first, and had nowhere to get it, so the GraphQL dispatch parse validated
 * against `plain` and came out STRICTER THAN THE ROUTE: `?status=Active`
 * answers 200 with the filter applied, while the same value through GraphQL
 * would have been rejected. `caseInsensitiveEnum`'s own comment already said
 * the rule belongs "everywhere an enum is declared"; this is the layer that
 * makes that true, with `wire` built on top of it so the rule has ONE
 * definition rather than one per surface.
 */
export interface RouteQuerySchemas {
  plain: z.ZodObject;
  args: z.ZodObject;
  wire: z.ZodObject;
  graphql: z.ZodObject;
}

const routeQuerySchemas = new Map<string, RouteQuerySchemas | null>();

// A pure derivation of the module's own literals, so nothing a test does can
// poison it -- registered because the gate computes the mutable set rather than
// trusting that judgement, which is the point of computing it.
registerModuleStateReset("src/contracts.ts", () => {
  routeQuerySchemas.clear();
});

/**
 * The feed paths, and the schema each one parses with.
 *
 * `FEED_ROUTES` is its own table, so `contractPathForPathname` -- which reads
 * `API_ROUTES` -- has never resolved a feed path, and the boundary would have
 * skipped all 24 of them (#10218). Each family contributes four published
 * paths: the bare one plus the three serialization suffixes, which are the
 * same route with the format chosen in the URL instead of the Accept header.
 */
const FEED_QUERY_PATTERNS: ReadonlyArray<{
  pattern: RegExp;
  schema: z.ZodObject;
}> = FEED_ROUTES.flatMap((entry) => {
  const shape: Record<string, z.ZodType> = {
    ...FEED_QUERY_SCHEMAS.common.shape,
  };
  for (const parameter of entry.query_parameters) {
    if (parameter.name === "ids") shape.ids = FEED_QUERY_SCHEMAS.ids;
  }
  // The subnet feed echoes its path segment as a filter, the same way the
  // per-subnet REST routes do.
  if (entry.path.includes("{netuid}")) shape.netuid = FEED_QUERY_SCHEMAS.netuid;
  const schema = z.object(shape);
  return ["", ".rss", ".atom", ".json"].map((suffix) => ({
    pattern: compileRoutePattern(`${entry.path}${suffix}`),
    schema,
  }));
});

function feedQuerySchemaForPathname(pathname: string): z.ZodObject | null {
  for (const feed of FEED_QUERY_PATTERNS) {
    if (feed.pattern.test(pathname)) return feed.schema;
  }
  return null;
}

export function routeQuerySchemasForPathname(
  pathname: string,
): RouteQuerySchemas | null {
  const entry = getRouteForPathname(pathname);
  if (!entry) {
    const feed = feedQuerySchemaForPathname(pathname);
    if (!feed) return null;
    const cached = routeQuerySchemas.get(pathname);
    if (cached !== undefined) return cached;
    const schemas = {
      plain: feed,
      args: argsSchema(feed),
      wire: wireSchema(feed),
      graphql: graphqlSchema(feed),
    };
    routeQuerySchemas.set(pathname, schemas);
    return schemas;
  }
  const cached = routeQuerySchemas.get(entry.path);
  if (cached !== undefined) return cached;
  const plain = querySchemaForRoute(entry);
  const schemas = plain
    ? {
        plain,
        args: argsSchema(plain),
        wire: wireSchema(plain),
        graphql: graphqlSchema(plain),
      }
    : null;
  // Built once per route: the shape never changes at runtime, and this sits on
  // the request path for every GET.
  routeQuerySchemas.set(entry.path, schemas);
  return schemas;
}

/**
 * The same pair for a COLLECTION rather than a route.
 *
 * The list engine is reached through two doors: a REST pathname, which
 * `routeQuerySchemasForPathname` resolves, and an MCP tool, which hands it a
 * collection name and a `URLSearchParams` it built itself. MCP's enforcement
 * deliberately lives in the handler (#8942), and for the ~40 list-backed tools
 * the handler IS the list engine -- so it needs the same check, keyed the way
 * it knows the collection.
 */
export function collectionQuerySchemas(
  collection: string,
  filterNames: string[] = [],
  { csvResponse = false }: { csvResponse?: boolean } = {},
): RouteQuerySchemas | null {
  const config =
    API_QUERY_COLLECTIONS[collection as keyof typeof API_QUERY_COLLECTIONS];
  if (!config) return null;
  const key = `${collection}|${filterNames.join(",")}|${csvResponse}`;
  const cached = routeQuerySchemas.get(key);
  if (cached !== undefined) return cached;
  const kept = new Set(filterNames);
  const plain = listQuerySchema(collection, {
    exclude:
      filterNames.length > 0
        ? Object.keys(config.filter_schemas as Row).filter(
            (name) => !kept.has(name),
          )
        : [],
    csvResponse,
  });
  const schemas = {
    plain,
    args: argsSchema(plain),
    wire: wireSchema(plain),
    graphql: graphqlSchema(plain),
  };
  routeQuerySchemas.set(key, schemas);
  return schemas;
}

/**
 * `format` is accepted on every route whether or not it declares one.
 *
 * The one API-wide parameter whose no-op is DELIBERATE and tested:
 * /api/v1/chain-events/stats is an aggregate with no top-level row array, so
 * `?format=csv` deliberately falls through to the JSON envelope rather than
 * producing a bogus export. Rejecting it would break that contract to guard
 * against a typo that cannot silently change any result -- the harm this
 * boundary exists to prevent is a dropped FILTER, and `format` is not one.
 *
 * Untyped on the routes that do not declare it, deliberately: those routes
 * ignore the value entirely, so constraining it would start rejecting requests
 * whose outcome it cannot change. The 85 routes that DO declare it get the
 * published `json|csv` enum from their own schema, and this never sees them.
 */
const GLOBALLY_ACCEPTED_PARAM = "format";

/** Owned end-to-end by `src/field-projection.ts` -- see `wireSchema`. */
const PROJECTION_PARAM = "fields";

function wireSchema(schema: z.ZodObject): z.ZodObject {
  const shape: Record<string, z.ZodType> = {};
  for (const [name, field] of Object.entries(schema.shape)) {
    // `fields` is checked against the ROWS, not against the schema:
    // `parseProjection` names the field that does not exist on this route's
    // rows, which the published pattern cannot know and a pattern violation
    // fails anyway. One owner, and it is the one with the better answer.
    shape[name] =
      name === PROJECTION_PARAM
        ? z.string().optional()
        : wireField(field as z.ZodType);
  }
  if (!shape[GLOBALLY_ACCEPTED_PARAM]) {
    shape[GLOBALLY_ACCEPTED_PARAM] = z.string().optional();
  }
  return z.object(shape).strict();
}

/**
 * The type a field declares, with `optional`/`default`/`nullable` unwrapped.
 *
 * Read off Zod's own `def`, not by serializing each field to JSON Schema:
 * `z.toJSONSchema` per field is far more work and a second representation to
 * keep honest, and this runs for every parameter of every route.
 */
/**
 * The JSON kind a route parameter declares, in the vocabulary a published
 * GraphQL type is compared against (#10772).
 *
 * Read off `def` like `declaredBaseType`, not by serializing the field:
 * `publishedShape` says in its own doc that it is only ever computed on the
 * rejection path, and this runs for every argument of every request. An enum
 * crosses as a string, which is why it is folded to one here -- the question
 * is whether the route's schema can HOLD the value, not what it names it.
 */
export function routeParameterKind(field: z.ZodType): string | undefined {
  const declared = declaredBaseType(field);
  return declared === "enum" ? "string" : declared;
}

function declaredBaseType(field: z.ZodType): string | undefined {
  // `def` is Zod v4's own public property, so this walks the schema through
  // its declared type rather than a hand-written shape. Only the WRAPPERS
  // (optional/default/nullable) carry `innerType`, which is why each hop is
  // narrowed rather than assumed -- the loop ends at the first def without one.
  /** The wrapper shape: only optional/default/nullable carry an inner schema. */
  type Wrapper = { innerType?: { def?: z.core.$ZodTypeDef } };
  let current: z.core.$ZodTypeDef = field.def;
  for (let hops = 0; hops < 10; hops += 1) {
    const inner = (current as Wrapper).innerType?.def;
    if (!inner) break;
    current = inner;
  }
  return current.type;
}

/**
 * Re-type one field for the string form a URL carries.
 *
 * Derived from the field's own Zod type rather than from a list of parameter
 * names, so a parameter is covered the moment it is declared. The emitted JSON
 * Schema is unaffected -- only `plain` is ever published -- and a coerced
 * number and a plain one serialize identically anyway.
 *
 * An EMPTY value is dropped rather than coerced. `Number("")` is 0, so
 * `?netuid=` would parse as subnet 0 and `?offset=` as row 0, turning "the
 * caller sent no value" into a specific answer they never asked for. Measured
 * before this guard existed: 152 parameters did exactly that. Undefined
 * instead lets `.optional()` / `.default()` decide, which is what an absent
 * parameter already means.
 */
/**
 * A query-string enum matches case-insensitively (#2073, moved here by #10218).
 *
 * The vocabularies are all lowercase, and an agent that sends `?status=Active`
 * is not making the mistake this boundary exists to catch -- the MCP tool for
 * the same route lowercases its arguments, so rejecting here would make one
 * surface stricter than the other for a value both understand. It applied to
 * the 34 collection routes only, because that is where the check happened to
 * live; deriving it from the field's TYPE applies the one rule everywhere an
 * enum is declared.
 *
 * Only a value that is not already a member is lowercased, so an exact match
 * is never rewritten and a non-member still fails against the published enum.
 */
function caseInsensitiveEnum(field: z.ZodType): z.ZodType {
  return z.preprocess((value) => {
    if (typeof value !== "string") return value;
    if (field.safeParse(value).success) return value;
    const lowered = value.toLowerCase();
    return field.safeParse(lowered).success ? lowered : value;
  }, field);
}

/**
 * The affordances that are about the VOCABULARY, not the encoding (#10772).
 *
 * Applied by every surface, because a value both understand should not depend
 * on which one was asked. Read off `declaredBaseType(field)` on the RAW field:
 * `z.preprocess` reports `def.type === "pipe"`, so wrapping first would blind
 * the very detection that decides whether to wrap.
 */
function vocabularyField(field: z.ZodType): z.ZodType {
  return declaredBaseType(field) === "enum"
    ? caseInsensitiveEnum(field)
    : field;
}

/** `plain` with the vocabulary affordances, for surfaces handed real JSON. */
function argsSchema(schema: z.ZodObject): z.ZodObject {
  const shape: Record<string, z.ZodType> = {};
  for (const [name, field] of Object.entries(schema.shape)) {
    shape[name] = vocabularyField(field as z.ZodType);
  }
  return z.object(shape);
}

/**
 * Is this parameter's published enum the QUERY-STRING SPELLING of a boolean?
 *
 * Answers for ANY field, not only an enum -- a caller that had to establish
 * that first would be asking the same question twice, and the second ask is
 * where the two drift.
 *
 * EVERY value being a boolean word, not exactly two of them.
 * `/subnets/{netuid}/metagraph` publishes `validator_permit` as `["true"]`
 * alone -- absent means "both", so "false" would be a third answer rather than
 * the other half of a pair. It is still the spelling a query string has for a
 * boolean, and requiring arity 2 read it as an ordinary enum.
 *
 * Read off `def` for the reason `declaredBaseType` gives: serializing every
 * field to JSON Schema is far more work and a second representation to keep
 * honest.
 */
export function isBooleanWordEnum(field: z.ZodType): boolean {
  type Wrapper = { innerType?: { def?: z.core.$ZodTypeDef } };
  type EnumDef = { entries?: Record<string, unknown> };
  let current: z.core.$ZodTypeDef = field.def;
  for (let hops = 0; hops < 10; hops += 1) {
    const inner = (current as Wrapper).innerType?.def;
    if (!inner) break;
    current = inner;
  }
  const values = Object.values((current as EnumDef).entries ?? {});
  return (
    values.length > 0 &&
    values.every((value) => value === "true" || value === "false")
  );
}

/**
 * Re-type one field for the shape GRAPHQL carries (#10787).
 *
 * THE THIRD LAYER, and it was the missing one. `wire` is REST's codec and
 * `args` is MCP's, both derived from the field's own declared type -- while
 * GraphQL's lived in `src/route-query.ts` as a hand-written switch over a
 * `RouteShape` union, reached through a second table nothing else read. One
 * canonical schema with two codecs beside it and a third somewhere else is how
 * a surface comes to decode differently from the gate that checks it, which is
 * the failure #10772 shipped and this issue exists to close.
 *
 * Two conversions, and each is a SPELLING rather than a divergence:
 *
 *   a GraphQL Boolean against a published `["true","false"]` enum. A query
 *   string can carry those two words only as text; GraphQL has a real Boolean,
 *   so the SDL publishes the stricter of the two spellings and this writes it
 *   back in the route's terms.
 *
 *   a GraphQL list against a comma-joined string. `/api/v1/compare` bounds its
 *   arity with a regex because a query string has no list type; GraphQL has
 *   one, so the SDL takes a list and this joins it.
 *
 * The DESTINATION decides, never the value. Converting every boolean seen is
 * wrong wherever the route's own parameter is a real boolean:
 * `validator_economics(emission_gate_open: true)` became `"true"` and the parse
 * answered `emission_gate_open must be true or false` (#10772).
 */
function graphqlField(field: z.ZodType): z.ZodType {
  const declared = declaredBaseType(field);
  if (declared === "enum") {
    const vocabulary = vocabularyField(field);
    return isBooleanWordEnum(field)
      ? z.preprocess(booleanWord, vocabulary)
      : vocabulary;
  }
  if (declared === "string") {
    return z.preprocess(
      (value) => (Array.isArray(value) ? value.join(",") : value),
      field,
    );
  }
  return field;
}

/**
 * Does the GraphQL codec RESHAPE this parameter, rather than pass it through?
 *
 * Asked by the argument boundary, and the answer decides ownership: a spelling
 * the codec converts is one the route can still validate a line later, so the
 * route keeps its bounds and its published default. Reading the two kinds and
 * comparing them without asking this cost two arguments their validation --
 * a GraphQL list against a comma-joined string and a Boolean against a
 * `["true","false"]` enum are different KINDS that the codec turns into the
 * route's spelling, so `compare_validators(hotkeys: [])` was rejected by a
 * parse that was right about the route and wrong about the field (#10772).
 */
export function graphqlReshapes(field: z.ZodType): boolean {
  return declaredBaseType(field) === "string" || isBooleanWordEnum(field);
}

/** A GraphQL Boolean in the words a query string spells it with. */
function booleanWord(value: unknown): unknown {
  if (value === true) return "true";
  if (value === false) return "false";
  return value;
}

/** `plain` with the two shape conversions GraphQL's type system forces. */
function graphqlSchema(schema: z.ZodObject): z.ZodObject {
  const shape: Record<string, z.ZodType> = {};
  for (const [name, field] of Object.entries(schema.shape)) {
    shape[name] = graphqlField(field as z.ZodType);
  }
  return z.object(shape);
}

function wireField(field: z.ZodType): z.ZodType {
  const declared = declaredBaseType(field);
  // Delegated rather than repeated: the enum rule is surface-independent and
  // has exactly one definition, which `args` reads too.
  if (declared === "enum") return vocabularyField(field);
  switch (declared) {
    case "number":
    case "bigint":
      return z.preprocess(
        (value) =>
          typeof value === "string"
            ? value.trim() === ""
              ? undefined
              : Number(value)
            : value,
        field,
      );
    case "boolean":
      return z.preprocess(
        (value) =>
          value === "true"
            ? true
            : value === "false"
              ? false
              : value === ""
                ? undefined
                : value,
        field,
      );
    default:
      return field;
  }
}

interface ListQuerySchemaOptions {
  exclude?: string[];
  csvResponse?: boolean;
  defaultLimit?: number;
  /** Route-level parameters on top of the collection's, from LIST_QUERY_ROUTE_EXTRAS. */
  extend?: Record<string, z.ZodType>;
}

function listQuery(collection: string, options: { exclude?: string[] } = {}) {
  const config =
    API_QUERY_COLLECTIONS[collection as keyof typeof API_QUERY_COLLECTIONS];
  /* v8 ignore next 3 -- developer config invariant validated by OpenAPI/schema checks */
  if (!config) {
    throw new Error(`Unknown API query collection: ${collection}`);
  }

  const excluded = new Set(options.exclude || []);
  const filterParameters = Object.entries(config.filters)
    .map(([name, schema]) => ({ name, schema }))
    .filter((parameter) => !excluded.has(parameter.name));
  const searchParameters =
    config.search_keys.length > 0
      ? [{ name: "q", schema: searchTextSchema }]
      : [];
  // Each numeric range field F → a `min_F` + `max_F` inclusive-bound parameter.
  const rangeParameters = config.range_filters.flatMap((field: string) => [
    { name: `min_${field}`, schema: { type: "number" } },
    { name: `max_${field}`, schema: { type: "number" } },
  ]);
  return {
    collection,
    filterNames: filterParameters.map((parameter) => parameter.name),
    parameters: [
      ...filterParameters,
      ...searchParameters,
      ...rangeParameters,
      {
        name: "fields",
        schema: fieldListSchema,
      },
      {
        name: "limit",
        schema: parameterSchema(limitSchema(MAX_LIMIT)),
      },
      {
        // A collection `cursor` is a ROW OFFSET, not a keyset token:
        // validateListQuery rejects a non-integer and clamps it to rows.length,
        // and `meta.pagination.next_cursor` is the integer offset of the next
        // page. numericCursorSchema() is the vocabulary entry that says so —
        // the pair exists precisely because the two page differently and only
        // one is safe across an inserting table.
        name: "cursor",
        schema: parameterSchema(numericCursorSchema()),
      },
      {
        name: "page_snapshot",
        schema: parameterSchema(collectionSnapshotParamSchema()),
      },
      {
        name: "sort",
        description:
          "Field to sort by — the bare field name only (e.g. `sort=total_stake_alpha`). Pair with the separate `order` parameter to choose direction; a combined `field:desc` token is NOT supported.",
        schema: { type: "string", enum: config.sort_fields },
      },
      {
        // `sort` stays on enumSchema: its values are per-collection, so the
        // vocabulary's sortSchema() would contribute only prose this strips —
        // and z.enum() cannot express a collection that declares no sort keys.
        // The constraint shape is already identical on both surfaces.
        name: "order",
        description:
          "Sort direction for `sort`: `asc` or `desc` (default `desc`). This is a separate parameter from `sort` — e.g. `?sort=emission_share&order=desc`.",
        schema: parameterSchema(orderSchema()),
      },
    ],
  };
}

// A list-query spec (pagination/sort/filter) fronted by a set of route-specific
// query parameters the collection itself doesn't own — e.g. the incidents route's
// `window` scope (#6571). The extra parameters lead, then the standard list-query
// params, so `window` still reads first in the OpenAPI parameter list.
function listQueryWith(
  collection: string,
  extraParameters: QueryParameterSpec[],
) {
  const spec = listQuery(collection);
  return { ...spec, parameters: [...extraParameters, ...spec.parameters] };
}

function csvListQuery(
  collection: string,
  options: { exclude?: string[] } = {},
) {
  const spec = listQuery(collection, options);
  return {
    ...spec,
    csvResponse: true,
    parameters: [
      ...spec.parameters,
      {
        name: "format",
        description:
          "Response format override. Use `csv` to download the transformed list as text/csv; `json` keeps the default response envelope.",
        schema: { type: "string", enum: ["json", "csv"] },
      },
    ],
  };
}

function csvRouteQuery(parameters: QueryParameterSpec[] = []) {
  return {
    collection: null,
    filterNames: [],
    csvResponse: true,
    parameters: [
      ...parameters,
      {
        name: "format",
        description:
          "Response format override. Use `csv` to download the route rows as text/csv; `json` keeps the default response envelope.",
        schema: { type: "string", enum: ["json", "csv"] },
      },
    ],
  };
}

function csvExampleForRoute(entry: (typeof API_ROUTES)[number]) {
  const supplemental = ROUTE_CSV_EXAMPLES[entry.id];
  if (supplemental) return supplemental;
  if (entry.id === "subnet-movers") {
    return [
      "netuid,stake_start_tao,stake_end_tao,stake_delta_tao,stake_pct_change,emission_start_tao,emission_end_tao,emission_delta_tao,emission_pct_change,validators_start,validators_end,validators_delta,neurons_start,neurons_end,neurons_delta",
      "7,1000,1250,250,25,10,12,2,20,16,18,2,256,256,0",
    ].join("\r\n");
  }
  if (entry.id === "global-validators") {
    return [
      "hotkey,coldkey,coldkey_count,subnet_count,uid_count,total_stake_tao,total_emission_tao,stake_dominance,avg_validator_trust,max_validator_trust,latest_captured_at,latest_block_number,subnets",
      'hk_sample,ck_sample,1,3,3,,10.25,,0.98,0.99,2026-07-03T00:00:00.000Z,8454388,"[{""netuid"":1,""uid"":0}]"',
    ].join("\r\n");
  }
  if (entry.id === "accounts-list") {
    return [
      "hotkey,coldkey,coldkey_count,subnet_count,uid_count,validator_count,miner_count,total_stake_tao,total_emission_tao,stake_dominance,latest_captured_at,latest_block_number,subnets",
      'hk_sample,ck_sample,1,3,3,1,2,,10.25,,2026-07-03T00:00:00.000Z,8454388,"[{""netuid"":1,""uid"":0}]"',
    ].join("\r\n");
  }
  if (entry.id === "subnet-metagraph" || entry.id === "subnet-validators") {
    return [
      "uid,hotkey,coldkey,active,validator_permit,rank,trust,validator_trust,consensus,incentive,dividends,emission_tao,stake_tao,registered_at_block,is_immunity_period,axon",
      "0,hk_sample,ck_sample,true,true,1,0.5,0.99,0.4,0.1,0.2,22.1,1000.5,6702485,false,1.2.3.4:8091",
    ].join("\r\n");
  }
  if (entry.id === "economics-trends") {
    return [
      "snapshot_date,subnet_count,total_stake_alpha,alpha_price_tao_weighted,alpha_price_tao_median,validator_count,miner_count,mean_emission_share",
      "2026-06-02,129,1250000.5,0.03125,0.028,2048,28672,0.007752",
    ].join("\r\n");
  }
  if (entry.id === "subnet-trajectory") {
    return [
      "date,completeness_score,surface_count,endpoint_count,validator_count,miner_count,total_stake_alpha,alpha_price_tao,emission_share,tao_in_pool_tao,alpha_in_pool,alpha_out_pool,subnet_volume_tao",
      "2026-06-01,35,1,1,8,60,90,0.01,0.02,26707.57,2956464.98,2257199.02,798027.45",
    ].join("\r\n");
  }
  if (entry.id === "extrinsics-feed") {
    return [
      "extrinsic_id,block_number,signer,call_module,call_function,success",
      "8454388-2,8454388,5Signer,SubtensorModule,add_stake,true",
    ].join("\r\n");
  }
  if (entry.id === "sudo-calls") {
    return [
      "extrinsic_id,block_number,signer,call_module,call_function,success",
      "8454388-1,8454388,5SudoKey,Sudo,sudo,true",
    ].join("\r\n");
  }
  if (entry.id === "governance-config-changes") {
    return [
      "extrinsic_id,block_number,extrinsic_index,extrinsic_hash,signer,call_module,call_function,success,fee_tao,tip_tao,observed_at",
      "8454388-3,8454388,3,0xhash_sample,5AdminKey,AdminUtils,sudo_set_tempo,true,0.000123,0,2026-07-03T00:00:00.000Z",
    ].join("\r\n");
  }
  if (entry.id === "chain-activity") {
    return [
      "day,block_count,extrinsic_count,event_count,successful_extrinsics,success_rate,unique_signers",
      "2026-07-01,7200,15000,42000,14950,0.9967,320",
    ].join("\r\n");
  }
  if (entry.id === "chain-calls") {
    // Default grouping (group_by=module) omits call_function; add ?group_by=
    // module_function for the call_module,call_function,count,share shape.
    return ["call_module,count,share", "SubtensorModule,8200,0.5467"].join(
      "\r\n",
    );
  }
  if (entry.id === "chain-signers") {
    return [
      "signer,tx_count,total_fee_tao,total_tip_tao,last_tx_block",
      "5GrwvaEF5zXb26Fz9rcQpDWS57CtERHpNehXCPcNoHGKutQY,1200,3.42,0,8454388",
    ].join("\r\n");
  }
  if (entry.id === "chain-fees") {
    return [
      "day,extrinsic_count,signed_extrinsic_count,total_fee_tao,avg_fee_tao,median_fee_tao,total_tip_tao,avg_tip_tao,median_tip_tao",
      "2026-07-01,15000,9200,42.5,0.004620,0.0025,0,0,0",
    ].join("\r\n");
  }
  if (entry.id === "chain-stake-flow") {
    // The row-shaped per-subnet leaderboard (data.subnets); the network rollup +
    // net_flow_distribution stay JSON-only, mirroring chain-fees' top_fee_payers.
    return [
      "netuid,total_staked_tao,total_unstaked_tao,net_flow_tao,gross_flow_tao,stake_events,unstake_events,direction",
      "1,100,30,70,130,5,2,inflow",
    ].join("\r\n");
  }
  if (entry.id === "chain-alpha-volume") {
    // The row-shaped per-subnet leaderboard (data.subnets); the network rollup +
    // volume_distribution stay JSON-only, mirroring chain-stake-flow.
    return [
      "netuid,buy_volume_alpha,sell_volume_alpha,total_volume_alpha,buy_volume_tao,sell_volume_tao,total_volume_tao,buy_count,sell_count,net_volume_alpha,sentiment_ratio,sentiment,vol_mcap_ratio",
      "1,700,300,1000,70,30,100,5,2,400,0.4,bullish,",
    ].join("\r\n");
  }
  if (entry.id === "blocks-feed") {
    return [
      "block_number,block_hash,parent_hash,author,extrinsic_count,event_count,spec_version,observed_at",
      "8454388,0xblock,0xparent,5Author,3,12,204,2026-07-03T00:00:00.000Z",
    ].join("\r\n");
  }
  if (entry.id === "account-extrinsics") {
    return [
      "extrinsic_id,block_number,extrinsic_index,extrinsic_hash,signer,call_module,call_function,success,fee_tao,tip_tao,observed_at",
      "6702485-2,6702485,2,0xhash_sample,5F_sample,SubtensorModule,add_stake,true,0.000123,0,2026-06-02T00:00:00.000Z",
    ].join("\r\n");
  }
  if (entry.id === "account-transfers") {
    return [
      "block_number,event_index,from,to,amount_tao,direction,observed_at",
      "6702485,3,5F_sample,5G_sample,12.5,sent,2026-06-02T00:00:00.000Z",
    ].join("\r\n");
  }
  if (entry.id === "account-counterparties") {
    return [
      "address,sent_tao,received_tao,net_tao,transfer_count,last_block",
      "5G_sample,12.5,4.25,-8.25,3,6702485",
    ].join("\r\n");
  }
  return "netuid,name\r\n7,Allways";
}

function csvResponseDescriptionForRoute(entry: (typeof API_ROUTES)[number]) {
  if (entry.query_collection) {
    return "Canonical artifact wrapped in the Metagraphed API envelope, or the transformed list as text/csv when CSV is requested.";
  }
  return "Canonical artifact wrapped in the Metagraphed API envelope, or route rows as text/csv when CSV is requested.";
}

function normalizeQueryParameters(queryParameters: QueryParametersInput) {
  if (Array.isArray(queryParameters)) {
    return { collection: null, filterNames: [], parameters: queryParameters };
  }
  return {
    collection: queryParameters.collection || null,
    csvResponse: Boolean(queryParameters.csvResponse),
    filterNames: queryParameters.filterNames || [],
    parameters: queryParameters.parameters || [],
  };
}

export function schemaRefForArtifactPath(artifactPath: string) {
  const contract = PUBLIC_ARTIFACTS.find((entry) =>
    pathTemplatesMatch(entry.path, artifactPath),
  );
  /* v8 ignore next 5 -- developer config invariant validated by OpenAPI/schema checks */
  if (!contract) {
    throw new Error(
      `No public artifact contract maps API artifact ${artifactPath}`,
    );
  }
  /* v8 ignore next 3 -- developer config invariant validated by OpenAPI/schema checks */
  if (!contract.schema_ref) {
    throw new Error(`Public artifact ${contract.id} has no JSON schema ref`);
  }
  return contract.schema_ref;
}

function pathTemplatesMatch(contractPath: string, artifactPath: string) {
  if (contractPath === artifactPath) {
    return true;
  }
  const contractPattern = contractPath
    .replace("{netuid}", ":netuid")
    .replace("{slug}", ":slug")
    .replace("{date}", ":date")
    .replace("{surface_id}", ":surface_id");
  const artifactPattern = artifactPath
    .replace("{netuid}", ":netuid")
    .replace("{slug}", ":slug")
    .replace("{date}", ":date")
    .replace("{surface_id}", ":surface_id");
  return contractPattern === artifactPattern;
}

function apiResponseHeaders() {
  return {
    etag: { $ref: "#/components/headers/ETag" },
    "cache-control": { $ref: "#/components/headers/CacheControl" },
    "x-metagraph-contract-version": {
      $ref: "#/components/headers/ContractVersion",
    },
  };
}
