import { ACCOUNT_POSITIONS_DESCRIPTION } from "../routes/account-positions.ts";
// Which OPERATION each GraphQL field exposes (#10781).
//
// THE FIELD NAMES AN OPERATION ID, NOT A PATH, and that is the change. Until
// this file existed, GraphQL restated the route as a string -- `route:
// "/api/v1/subnets"` -- and MCP restated it again in `src/mcp-route-map.ts`,
// so one operation was named in three places in three vocabularies. Nothing
// could tell a typo from a route that had been renamed: `saved_query` named
// `/api/v1/queries/{id}`, a path the OpenAPI document has never contained, and
// `extrinsic` named `{ref}` where the route publishes `{hash}`. Both read as
// ordinary strings for months (#10772).
//
// An id resolves through `OPERATIONS`, whose lookup THROWS on a miss rather
// than answering null -- so the same mistake is now a load-time failure with
// the offending field named, not a silent skip.
//
// `operation: null` is a CLASSIFICATION and it means exactly one thing: no
// operation serves this field at all. `saved_query` is the only Query field it
// applies to, and the Subscription root is reached over WebSocket rather than
// a route. The response-side fact -- "the operation's response does not
// describe this field's return type" -- is `reshapes`, separate, because
// conflating the two is what #10772 spent an issue undoing.

import { EMISSION_CHANGES_DESCRIPTION } from "../routes/emission-gate-changes.ts";
import {
  NETWORK_CONCENTRATION_DESCRIPTION,
  NETWORK_CONCENTRATION_HISTORY_DESCRIPTION,
  NETWORK_IDLE_STAKE_DESCRIPTION,
  SUBNET_CONCENTRATION_DESCRIPTION,
  SUBNET_CONCENTRATION_HISTORY_DESCRIPTION,
  SUBNET_IDLE_STAKE_DESCRIPTION,
} from "../concentration-descriptions.ts";
import {
  LEGACY_EMISSION_SHARE_DESCRIPTION,
  MEAN_LEGACY_EMISSION_SHARE_DESCRIPTION,
  TOTAL_LEGACY_EMISSION_SHARE_DESCRIPTION,
} from "../legacy-emission-share.ts";
import {
  DECLARATIONS_REQUIRING_A_GPU,
  MIN_COMPUTE_SURFACES_REGISTERED,
} from "../../src/compute-declaration-figures.ts";

/**
 * Every Query field, the operation it exposes, and the type it returns.
 *
 * `operation` NAMES THE REQUEST, and that is the whole of what it means. The
 * field it replaced -- `route`, a path string -- said two things at once until
 * #10214 reached the Query root: six fields carried `route: null` on the
 * grounds that they "read a published artifact directly rather than mirroring
 * an /api/v1 route with a component", and every one of the six HAD a route,
 * with parameters, whose response named a component:
 *
 *   subnets              subnets           30 parameters
 *   subnet               subnet-detail      1
 *   providers            providers          9
 *   provider             provider           1
 *   health               health
 *   opportunity_boards   registry-leaderboards  2
 *
 * What the null cost was not documentation. `deriveQueryArguments` reads the
 * operation's parameters, so a null derives NO arguments -- and
 * `buildSchema(SDL)` has no resolver hook that could add one back. The
 * generated `subnet` field lost `netuid: Int!` entirely; 75 of the resolver
 * suite's queries came back 400 against the generated schema, and every gate
 * that could have caught it SKIPPED these fields for the same reason the
 * generator did. `validate:graphql-query-arguments` printed "9 skipped" and
 * passed, which is what a gate that skips always does.
 *
 * Naming the OPERATION rather than the path closes the other half (#10781). A
 * path was a string this file and `src/mcp-route-map.ts` each had to spell
 * correctly and independently, and neither could tell a typo from a rename --
 * `saved_query` named `/api/v1/queries/{id}`, which has never existed. An id
 * resolves through `OPERATIONS`, and that lookup throws.
 *
 * The response-side fact is real, and it is `reshapes` -- separate, because it
 * is a different claim about a different half of the exchange.
 */
export interface GraphqlExposure {
  field: string;
  /**
   * The id of the operation whose published PARAMETERS this field's arguments
   * derive from -- a key into `OPERATIONS`, resolved there, never a path.
   *
   * Null only where no operation serves the field at all: `saved_query`, and
   * the Subscription root, which is reached over WebSocket. That is the one
   * thing it means.
   */
  operation: string | null;
  /**
   * Why the operation's RESPONSE does not describe this field's return type.
   *
   * Present on the three where the resolver re-keys or re-scopes what the
   * route returns, so response-side gates keep pairing them with the component
   * the type is actually declared over rather than the route's. Absent means
   * the two agree, which is the normal case and the checked one.
   */
  reshapes?: string;
  /** The published return type, nullability included -- `SubnetList!`. */
  returns: string;
  /**
   * The published field description, verbatim.
   *
   * NOT derived from the route's own description, which was the first thing
   * tried: zero of the 196 GraphQL descriptions start with their route's, and
   * reading a sample says why. REST's prose talks about `?limit=`, `?format=
   * csv` and "Fetch …", none of which a GraphQL caller can act on, while
   * GraphQL's states the thing REST has no word for -- "resolves to a
   * schema-stable zeroed card, never null" is a nullability promise about
   * THIS surface. Deriving one from the other would make both worse.
   *
   * So this is documentation, not shape, and it lives in exactly one place --
   * here, beside the binding it documents -- the way `API_ROUTES[].description`
   * is the one place REST's lives. Extracted from `src/graphql-sdl.ts` by
   * codemod at the commit that added the field; from here it is the source and
   * the SDL is generated from it.
   */
  description: string;
}

export const GRAPHQL_EXPOSURES: readonly GraphqlExposure[] = [
  {
    field: "subnets",
    operation: "subnets",
    returns: "SubnetList!",
    description:
      "Paginated active-subnet index. Reads the same static /metagraph/subnets.json artifact as the list_subnets MCP tool and supports its full query surface: network scoping, categorical inclusion + negation filters, min_/max_ range bounds, and sort/order. Mirrors GET /api/v1/subnets.",
  },
  {
    field: "subnet",
    operation: "subnet-detail",
    // The route serves the fuller `SubnetDetailArtifact`; this field returns
    // the registry card the index publishes. The parameter is the same one.
    reshapes:
      "returns the registry card (SubnetIndexEntry), where the route's response is the fuller SubnetDetailArtifact",
    returns: "Subnet",
    description:
      "One subnet with its health, surfaces, endpoints, and economics. network scopes which static artifact the registry-metric backfill reads (finney default, test for testnet), mirroring list_subnets. Mirrors GET /api/v1/subnets/{netuid}.",
  },
  {
    field: "subnet_registrations",
    operation: "subnet-registrations",
    returns: "SubnetRegistrations!",
    description:
      "Per-subnet neuron-registration activity over a 7d/30d window (distinct registrants, NeuronRegistered count, and registrations per registrant); a subnet with no events in the window resolves to a schema-stable zeroed card, never null. Mirrors GET /api/v1/subnets/{netuid}/registrations.",
  },
  {
    field: "subnet_hyperparameters",
    operation: "subnet-hyperparameters",
    returns: "SubnetHyperparameters",
    description:
      "One subnet's live on-chain hyperparameters (latest snapshot only). The hyperparameters block is null when the subnet has no captured row -- a schema-stable card, never a GraphQL error, matching the Query.block ref-lookup convention. Mirrors GET /api/v1/subnets/{netuid}/hyperparameters.",
  },
  {
    field: "subnet_hyperparameters_history",
    operation: "subnet-hyperparameters-history",
    returns: "SubnetHyperparamsHistory!",
    description:
      "One subnet's append-only hyperparameter-change history, newest first, one entry per observed change. Forward-only: entries exist only from when the diff-on-change write started. A subnet with no recorded changes resolves to an empty entry list, never null. Mirrors GET /api/v1/subnets/{netuid}/hyperparameters/history.",
  },
  {
    field: "subnet_lifecycle",
    operation: "subnet-lifecycle",
    returns: "SubnetLifecycle!",
    description:
      "When one subnet was registered or deregistered, newest first. Entries with predates_capture=true are older than detection and carry a null block_number -- a real answer, not a missing one. A subnet with no recorded transition resolves to an empty entry list, never null. Mirrors GET /api/v1/subnets/{netuid}/lifecycle.",
  },
  {
    field: "subnet_timeline",
    operation: "subnet-timeline",
    returns: "SubnetTimeline!",
    description:
      "Registrations, retirements, owner transfers, token and identity changes for one netuid, oldest first. exact_from and complete_from describe coverage. A null entry_count means unavailable. Mirrors GET /api/v1/subnets/{netuid}/timeline.",
  },
  {
    field: "subnet_owner_links",
    operation: "subnet-owner-links",
    returns: "SubnetOwnerLinks!",
    description:
      "Current owner keys, child keys and one-hop accounts with on-chain evidence, coverage and limitations. A transfer alone does not establish common ownership. Mirrors GET /api/v1/subnets/{netuid}/owner-links.",
  },
  {
    field: "chain_subnet_changes",
    operation: "chain-subnet-changes",
    returns: "ChainSubnetChanges!",
    description:
      "Finney subnet activity, newest first. Filter by subnet, change kind, inclusive block range or timestamps. Mirrors GET /api/v1/chain/subnet-changes.",
  },
  {
    field: "subnet_screener",
    operation: "chain-subnet-screener",
    returns: "SubnetScreener!",
    description:
      "Screen and compare every active non-root Finney subnet over 1, 7, 30 or 90 days in one request. Filter and sort by price and delegation returns, net flows and their acceleration, volume, pool depth, the price impact of an exit of a chosen size, emissions, dilution, burns, owner capture, validator concentration, drawdown, volatility, deregistration exposure, registration age, ownership changes, repository activity and probed endpoint health. Each row states its registration, its sample blocks and the reason for every null. A null matches no filter and sorts last. There is no score. Mirrors GET /api/v1/chain/subnet-screener.",
  },
  {
    field: "subnet_emission_recipients",
    operation: "subnet-emission-recipients",
    returns: "SubnetEmissionRecipients!",
    description:
      "Where one subnet's emission goes over 1, 7 or 30 days, from its split down to the accounts paid. The slots are the owner's cut, validators, miners, burned, recycled and gamma. Miner pay divides into the treasury a reviewed record of the subnet's published policy names, accounts linked to the owner's by a coldkey swap, accounts the owner's account paid directly, the largest other miners, all other miners, and incentive the runtime withholds from the owner's UIDs. Validator pay divides into the owner's validators with their stakers, and the others. Every UID's pay is counted once over every epoch read and every mechanism, and a part no registered account was paid is not attributed. A direct transfer proves only itself and can be an ordinary payment: never report it as common ownership. Shares are fractions of the whole emission, with alpha a day and the newest prices. Mirrors GET /api/v1/subnets/{netuid}/emission-recipients.",
  },
  {
    field: "delegation_returns",
    operation: "chain-delegation-returns",
    returns: "DelegationReturns!",
    description:
      "Constant-share delegation returns over 1, 7, 30 or 90 days, best TAO return first. Pass netuid for every permitted validator of a subnet, hotkey for every subnet where it holds a pool, or both. With neither, subnets alone compares every subnet's aggregate. Each row separates alpha growth per share, after validator take, from the alpha price in TAO and TAO in USD. subnets carries the exact start and end blocks, UTC times and prices, and how the validators aggregate to the subnet. Stake flows are not returns. A figure the observations cannot support is null with its reasons. Realized wallet gains are not measured. Mirrors GET /api/v1/chain/delegation-returns.",
  },
  {
    field: "watchlist_changes",
    operation: "watchlist-changes",
    returns: "WatchlistChanges!",
    description:
      "What changed on up to 64 subnets over a range of up to 7 days, newest first: registrations, owners, names, repositories, validator take, large stake movements, net flow, liquidity and emission. sources says how far each was read. Mirrors GET /api/v1/chain/watchlist-changes.",
  },
  {
    field: "chain_subnet_lifecycle",
    operation: "chain-subnet-lifecycle",
    returns: "ChainSubnetLifecycle!",
    description:
      "Every subnet's registrations and deregistrations across the network, newest first. window is 7d|30d|90d|1y|all and defaults to all, because a subnet changes state a handful of times in its lifetime. Mirrors GET /api/v1/chain/subnet-lifecycle.",
  },
  {
    field: "subnet_deregistrations",
    operation: "subnet-deregistrations",
    returns: "SubnetDeregistrations!",
    description:
      "Per-subnet neuron-deregistration activity over a 7d/30d window (distinct deregistered hotkeys, deregistration count, and deregistrations per hotkey), DERIVED from UID reuse in the NeuronRegistered stream -- NeuronDeregistered has never been emitted by the runtime (#9307). A subnet with no slot turnover in the window resolves to a schema-stable zeroed card, never null; when nothing derived the window the card carries a degraded block instead of a confident zero. Mirrors GET /api/v1/subnets/{netuid}/deregistrations.",
  },
  {
    field: "subnet_serving",
    operation: "subnet-serving",
    returns: "SubnetServing!",
    description:
      "Per-subnet axon-serving activity over a 7d/30d window (distinct servers, AxonServed announcement count, and announcements per server); a subnet with no events in the window resolves to a schema-stable zeroed card, never null. Mirrors GET /api/v1/subnets/{netuid}/serving.",
  },
  {
    field: "subnet_health_trends",
    operation: "subnet-health-trends",
    returns: "SubnetHealthTrends!",
    description:
      "One subnet's uptime + success-only latency trend windows (7d/30d) from the live health-probe history: per-window samples, uptime_ratio, latency sample count, and the per-surface uptime/latency series. A subnet with no probe history resolves to a schema-stable zeroed-windows card, never null. Mirrors GET /api/v1/subnets/{netuid}/health/trends.",
  },
  {
    field: "subnet_uptime",
    operation: "subnet-uptime",
    returns: "SubnetUptime!",
    description:
      "One subnet's long-term daily uptime history for its operational surfaces from the live surface_uptime_daily rollup: per-surface day series, window-wide uptime ratios, and reliability scores for the requested window (90d or 1y, default 90d). Optional min_samples drops day rows whose daily probe count is below the threshold (including zero-sample 'unknown' days). A subnet with no history resolves to a schema-stable empty card (surfaces []), never null. Mirrors GET /api/v1/subnets/{netuid}/uptime.",
  },
  {
    field: "subnet_health_incidents",
    operation: "subnet-health-incidents",
    returns: "SubnetHealthIncidents!",
    description:
      "One subnet's per-surface SLA (uptime ratio) and reconstructed downtime incidents over a 7d/30d window (default 7d), computed live from the health-probe history: each surface's sample count, uptime_ratio, incident_count, total downtime_ms, and the gap-island incident list. A subnet with no probe history resolves to a schema-stable empty surfaces list, never null. Mirrors GET /api/v1/subnets/{netuid}/health/incidents.",
  },
  {
    field: "subnet_health_percentiles",
    operation: "subnet-health-percentiles",
    returns: "SubnetHealthPercentiles!",
    description:
      "One subnet's per-surface latency percentiles (p50/p90/p95/p99) over a 7d/30d window (default 7d), computed live from the success-only health-probe history. The latency-distribution companion of subnet_health_incidents' availability view. A subnet with no probe history resolves to a schema-stable empty surfaces list, never null. Mirrors GET /api/v1/subnets/{netuid}/health/percentiles.",
  },
  {
    field: "subnet_health",
    operation: "subnet-health",
    returns: "JSON",
    description:
      "One subnet's current live operational-health card: the per-surface status/latency/last-ok rows from the latest ~15-minute cron probe (summarized into ok/degraded/failed/unknown counts) plus the cross-window reliability score. The at-a-glance base card completing the health family whose windowed views are subnet_health_trends/subnet_health_incidents/subnet_health_percentiles. A subnet with no live health data resolves to the same schema-stable unknown card (summary.status of unknown, empty surfaces), never null. Filter with kind, provider, status, and classification; sort with sort + order; project with fields; and page with limit (1-100) / cursor, exactly as REST does -- an unsupported value is a GraphQL error, not a silently substituted default. The envelope carries the same pagination meta REST reports (total, returned, limit, cursor, next_cursor, sort, order) alongside the surfaces. Opaque JSON otherwise matching the get_subnet_health MCP/REST shape (the existing typed SubnetHealth is the flat health-list item, a different shape, so this base card is JSON like the sibling surfaces payloads). Mirrors GET /api/v1/subnets/{netuid}/health.",
  },
  {
    field: "subnet_volume",
    operation: "subnet-alpha-volume",
    returns: "SubnetVolume!",
    description:
      "One subnet's rolling 24h alpha trading volume from the StakeAdded/StakeRemoved trade stream: buy/sell volume in alpha and TAO, trade counts, net flow, a buy-vs-sell sentiment ratio, and volume-to-market-cap ratio. A subnet with no trades resolves to a schema-stable zeroed card, never null. Mirrors GET /api/v1/subnets/{netuid}/volume.",
  },
  {
    field: "agent_resources",
    operation: "agent-resources",
    returns: "JSON",
    description:
      "The machine-readable AI-resources index: the copyable agent prompt (/agent.md), MCP server install metadata and tool listing, the Bittensor skill, llms.txt, OpenAPI, and links to the agent-facing APIs. Use it to bootstrap an agent integration before calling the catalog/search fields. Null when the index has not been baked in this environment (rather than a GraphQL error). Opaque JSON passed through verbatim, matching the get_agent_resources MCP/REST shape. Mirrors GET /api/v1/agent-resources.",
  },
  {
    field: "curation",
    operation: "curation",
    returns: "CurationList!",
    description:
      "Per-subnet curation states with full REST filter parity: each subnet's coverage_level, curation_level, and source counts. Filter by netuid/coverage_level/curation_level, sort with sort/order, and page with limit (1-100)/cursor. The envelope carries the same pagination meta REST returns (total, returned, limit, cursor, next_cursor, sort, order) alongside the curation rows, as opaque JSON. An invalid filter/sort is a GraphQL error, and a cold/absent artifact is a GraphQL error (matching REST/MCP not_found), not a null. Mirrors GET /api/v1/curation.",
  },
  {
    field: "candidates",
    operation: "candidates",
    returns: "JSON",
    description:
      "The discovered candidate-surface ledger: every machine-discovered surface awaiting review, with its subnet (netuid), kind, provider, and review state. Filter by netuid/kind/provider/state/id/confidence, sort with sort + order, and page with limit (1-1000) / cursor, exactly like the REST route — an unsupported filter/sort value is a GraphQL error, not a silently substituted default. The envelope carries the same pagination meta REST returns (total, returned, limit, cursor, next_cursor, sort, order) alongside the candidates rows, as opaque JSON. A cold/absent artifact is a GraphQL error (matching REST/MCP not_found). Mirrors GET /api/v1/candidates.",
  },
  {
    field: "saved_query",
    // No such route, and there never has been: `/api/v1/queries/{id}` is
    // absent from API_ROUTES and answers 404 live. The binding named a path
    // the document does not describe, which `deriveQueryArguments` and every
    // gate treated exactly like `operation: null` -- silently, because a route
    // that cannot be found and a route that is not claimed reached the same
    // skip. Null states the fact instead of implying a mirror that does not
    // exist.
    operation: null,
    returns: "JSON",
    description:
      "Run one maintainer-curated saved-query template by id, with its template-defined params object -- the same parameterized query library REST and the run_saved_query MCP tool execute. Resolves to {query_id, params, data} as opaque JSON. An unknown id or invalid params is a BAD_USER_INPUT error listing the valid template ids, not a silently substituted default.",
  },
  {
    field: "fixtures",
    operation: "fixtures",
    returns: "JSON",
    description:
      "The recorded response fixtures for registered surfaces, used to replay/verify a surface without calling it. Null when no fixture index has been baked in this environment. Opaque JSON passed through verbatim, matching the list_fixtures MCP/REST shape. Mirrors GET /api/v1/fixtures.",
  },
  {
    field: "fixture",
    operation: "fixture-detail",
    returns: "JSON",
    description:
      "One captured live request/response fixture by surface_id — the sanitized sample get_fixture / GET /api/v1/fixtures/{surface_id} return. Resolves deprecated surface_id aliases the same way MCP does. Null when no fixture exists for the id (rather than a GraphQL error). An invalid surface_id is BAD_USER_INPUT. Opaque JSON passed through verbatim. Mirrors GET /api/v1/fixtures/{surface_id}.",
  },
  {
    field: "agent_catalog",
    operation: "agent-catalog",
    returns: "JSON",
    description:
      "The agent-callable service catalog: without a netuid, the global index of subnets exposing callable services; with one, that subnet's full per-service catalog. Both are overlaid with live health exactly as REST composes them. Null when the catalog has not been baked. Opaque JSON, matching the get_agent_catalog MCP/REST shape. Mirrors GET /api/v1/agent-catalog.",
  },
  {
    field: "freshness",
    operation: "freshness",
    returns: "JSON",
    description:
      "Artifact freshness: each published artifact's generated_at/age, merged with the live cron snapshot stamp when the health store is warm. Null when no freshness artifact has been baked. Opaque JSON, matching the get_freshness MCP/REST shape. Mirrors GET /api/v1/freshness.",
  },
  {
    field: "top_holders",
    operation: "top-holders",
    returns: "JSON",
    description:
      "The largest TAO holders ranked by the chosen sort (total_tao by default), limit 1-100 (default 20). An unknown sort is a BAD_USER_INPUT error. Resolves to a schema-stable empty list when every holders tier is cold, never null. TWO TIERS (#9469): the net_flow_7d/30d/90d sorts are LIVE, recomputed daily from the account_events stake stream; the free_tao/delegated_tao/total_tao sorts are served from a fixed snapshot taken 2026-08-02 whose source scan has no writer any more, so on those captured_at/last_updated do not advance and balances are as of that date -- read that ranking as historical, and use account(ss58) for a live balance. On a flow-sorted page the three holdings columns are null, never zero. Opaque JSON, matching the get_top_holders MCP/REST shape. Mirrors GET /api/v1/accounts/top-holders.",
  },
  {
    field: "search",
    operation: "search",
    returns: "SearchDocumentList!",
    description:
      "The full compact search index: one document per subnet/surface/provider/doc, each with its id, type, title, subtitle, url, and the per-document token blob that widens server-side recall. Filter by type/netuid, keyword-search with q, sort with sort/order, and page with limit (1-100)/cursor -- the same list-query transforms REST and MCP apply. An invalid type/sort/order/limit/cursor is a GraphQL error, not a silently substituted default. Documents are heterogeneous by type, so each is passed through as opaque JSON. Mirrors GET /api/v1/search.",
  },
  {
    field: "search_index",
    operation: "search-index",
    returns: "SearchIndexList!",
    description:
      "The slim search index -- the same documents as search without the per-document token blobs, for fast browser typeahead and listing. Filter by type/netuid/q, sort with sort/order, and page with limit/cursor. An invalid filter/sort/limit/cursor is a GraphQL error. Mirrors GET /api/v1/search-index.",
  },
  {
    field: "domains",
    operation: "domains",
    returns: "DomainOverview!",
    description:
      "The per-domain rollup overview: every tag in the fixed 14-tag capability taxonomy with its member subnet count, total stake, total emission share, and within-domain emission concentration. Computed live from the subnets index + economics tier. Mirrors GET /api/v1/domains. " +
      TOTAL_LEGACY_EMISSION_SHARE_DESCRIPTION,
  },
  {
    field: "domain_summary",
    operation: "domain-summary",
    returns: "DomainSummary!",
    description:
      "One domain/capability tag's own rollup. tag must be one of the 14 fixed domain tags (the same enum ?domain= validates on subnets); an unknown tag is a BAD_USER_INPUT error. Mirrors GET /api/v1/domains/{tag}/summary. " +
      TOTAL_LEGACY_EMISSION_SHARE_DESCRIPTION,
  },
  {
    field: "compare_validators",
    operation: "compare-validators",
    returns: "ValidatorComparison!",
    description:
      "Several validators side by side for a stake/delegate decision: each hotkey's take, estimated APY, nominator count, identity, and cross-subnet stake/emission/trust aggregates. hotkeys takes 1-16 distinct SS58 addresses (a real GraphQL list, like the sibling compare field's netuids, rather than REST's comma-separated string); the optional netuid adds each validator's membership row in that subnet. The validator equivalent of the compare field. Mirrors GET /api/v1/compare/validators.",
  },
  {
    field: "coverage",
    operation: "coverage",
    returns: "JSON",
    description:
      "The registry coverage summary: surface/subnet counts, domain coverage, and overall completeness across the whole Bittensor application layer. Null when the coverage artifact has not been baked in this environment (rather than a GraphQL error). Opaque JSON passed through verbatim, matching the get_coverage MCP/REST shape. Mirrors GET /api/v1/coverage.",
  },
  {
    field: "coverage_depth",
    operation: "coverage-depth",
    returns: "JSON",
    description:
      "The machine-usable coverage-depth scorecard and ranked enrichment queue: per-subnet tier/score/priority rows plus the ranked queue of enrichment targets. Null when the coverage-depth artifact has not been baked in this environment (rather than a GraphQL error). Opaque JSON passed through verbatim, matching the /api/v1/coverage-depth REST shape. Mirrors GET /api/v1/coverage-depth.",
  },
  {
    field: "subnet_ohlc",
    operation: "subnet-ohlc",
    returns: "SubnetOhlc!",
    description:
      "One subnet's alpha-price OHLC candles bucketed by interval (5m, 15m, 1h, 4h, 1d or 1w from Monday, default 1h) from the same executed-trade stream subnet_volume reads. Each days window (default 90, max 365) ends at before or the current time. Pass next_before as before to continue into older windows. A subnet with no trades resolves to a schema-stable empty candle list, never null. Mirrors GET /api/v1/subnets/{netuid}/ohlc.",
  },
  {
    field: "subnet_stake_quote",
    operation: "subnet-stake-quote",
    returns: "SubnetStakeQuote!",
    description:
      "A read-only quote for a hypothetical stake/unstake against one subnet's live AMM pool: expected amount out, spot vs effective price, and estimated price impact. Computes nothing on-chain and signs nothing. Mirrors GET /api/v1/subnets/{netuid}/stake-quote.",
  },
  {
    field: "validator_economics",
    operation: "validator-economics-ranking",
    returns: "ValidatorEconomicsRanking!",
    description:
      "Rank every subnet by what it costs to become an EARNING validator there: the same fields as subnet_validator_economics, one row per subnet, sortable by earning_floor_cost_tao (default, cheapest first), permit_floor_cost_tao, permit_to_earning_multiple, tao_inflow_per_day or validator_headroom, and filterable on emission_gate_open / cap_binding (omitting a filter means BOTH, which is not the same as false). Every subnet the ranking drops is returned in the excluded list with a reason. The registration burn is excluded from the ranking -- it is a live per-subnet read and immaterial to the order. Mirrors GET /api/v1/validators/economics.",
  },
  {
    field: "subnet_validator_economics_history",
    operation: "subnet-validator-economics-history",
    returns: "SubnetValidatorEconomicsHistory!",
    description:
      "Whether validating on one subnet is getting cheaper or more expensive: a daily series of the OBSERVED permit floor and earning floor in alpha (the smallest stake that actually held a permit, and that actually earned, each day), validator set composition as three separate counts, and the emission-gate state with daily TAO inflow. window accepts 7d, 30d or 90d (default 30d). TAO cost is deliberately absent from the series -- a historical cost needs the pool reserves as they were, and reconstructing one from today's reserves would be wrong; alpha floors are unambiguous. Mirrors GET /api/v1/subnets/{netuid}/validator-economics/history.",
  },
  {
    field: "subnet_validator_economics",
    operation: "subnet-validator-economics",
    returns: "SubnetValidatorEconomics!",
    description:
      "What it costs to validate on one subnet and whether a permit there earns: the permit floor and the earning floor (which differ by a median of ~7x -- a permit is not income), the TAO to reach each priced against live pool reserves plus the registration burn, open validator slots, the commission (take) distribution among permit-holders, the emission-gate state, and the live StakeThreshold/TaoWeight the floors were derived against. Permitted, active and earning are three different counts and all three are returned. Every derived field is nullable and degrades with a stated reason rather than reporting a confident zero. Mirrors GET /api/v1/subnets/{netuid}/validator-economics.",
  },
  {
    field: "subnet_validators",
    operation: "subnet-validators",
    returns: "SubnetValidatorList!",
    description:
      "One subnet's current validator set (permitted neurons) from the live metagraph snapshot, with each validator's full neuron record. A subnet with no snapshot resolves to a schema-stable empty list, never null. Mirrors GET /api/v1/subnets/{netuid}/validators.",
  },
  {
    field: "subnet_event_summary",
    operation: "subnet-event-summary",
    returns: "SubnetEventSummary!",
    description:
      "One subnet's chain-event activity summary over a 7d/30d/90d window (default 30d): total events, the per-kind and per-category breakdowns with hotkey/coldkey participation and TAO/alpha amounts, and a bounded newest-first recent-event list (limit 1-50, default 10). A subnet with no events resolves to a schema-stable zeroed card, never null. Mirrors GET /api/v1/subnets/{netuid}/event-summary.",
  },
  {
    field: "subnet_gaps",
    operation: "subnet-gaps",
    returns: "JSON",
    description:
      "One subnet's registry gap report — the reviewer-facing list of missing/incomplete surface coverage backing its curation state. Null when no gap report has been baked for the netuid (rather than a GraphQL error). Filter with curation_level, missing_kinds, and review_state; sort with sort + order; project with fields; and page with limit (1-100) / cursor, exactly as REST does -- an unsupported filter/sort value is a GraphQL error, not a silently substituted default. The envelope carries the same pagination meta REST returns (total, returned, limit, cursor, next_cursor, sort, order) alongside the priorities rows. Mirrors GET /api/v1/subnets/{netuid}/gaps.",
  },
  {
    field: "subnet_evidence",
    operation: "subnet-evidence",
    returns: "JSON",
    description:
      "One subnet's curation evidence record — the provenance trail (source URLs, checks, reviewer notes) behind its registry entry. Search with q across subject, claim, source_url, and support_summary; sort with sort + order; project with fields; and page with limit (1-100) / cursor, exactly as REST does — an unsupported sort/limit/cursor is a GraphQL error, not a silently substituted default. The envelope carries the same pagination meta REST returns (total, returned, limit, cursor, next_cursor, sort, order) alongside the claims rows. Null when no evidence record has been baked for the netuid (rather than a GraphQL error). Mirrors GET /api/v1/subnets/{netuid}/evidence.",
  },
  {
    field: "subnet_candidates",
    operation: "subnet-candidates",
    returns: "JSON",
    description:
      "One subnet's unpromoted candidate-surface queue — the baked per-subnet /metagraph/candidates/{netuid}.json artifact the REST route and get_subnet_candidates MCP tool read. Filter with kind, provider, state, id, and confidence; sort with sort + order; and page with limit (1-100) / cursor, exactly as REST does — an unsupported filter/sort value is a GraphQL error, not a silently substituted default. The envelope carries the same pagination meta REST returns (total, returned, limit, cursor, next_cursor, sort, order) alongside the candidates rows. Null when no candidate artifact has been baked for the netuid (rather than a GraphQL error). Distinct from candidates(...) (the filterable network-wide candidate catalog). Mirrors GET /api/v1/subnets/{netuid}/candidates.",
  },
  {
    field: "subnet_endpoints",
    operation: "subnet-endpoints",
    returns: "JSON",
    description:
      "One subnet's endpoint/resource registry as a filtered/sorted/paged list — the baked per-subnet /metagraph/endpoints/{netuid}.json artifact the REST route and list_subnet_endpoints MCP tool read. Filter with kind, layer, provider, publication_state, status, known_status, and pool_eligible; threshold with min_/max_latency_ms and min_/max_score; project with fields; sort with sort + order; and page with limit (1-100) / cursor, exactly as REST does — an unsupported filter/sort value is a GraphQL error, not a silently substituted default. The envelope carries the same pagination meta REST returns (total, returned, limit, cursor, next_cursor, sort, order) alongside the endpoints rows. Null when no endpoint artifact has been baked for the netuid (rather than a GraphQL error). Distinct from endpoints(...) (the filterable network-wide endpoint registry). Mirrors GET /api/v1/subnets/{netuid}/endpoints.",
  },
  {
    field: "subnet_axon_removals",
    operation: "subnet-axon-removals",
    returns: "SubnetAxonRemovals!",
    description:
      "Per-subnet axon-removal activity over a 7d/30d window (distinct removers, AxonInfoRemoved count, and removals per remover); a subnet with no events in the window resolves to a schema-stable zeroed card, never null. Mirrors GET /api/v1/subnets/{netuid}/axon-removals.",
  },
  {
    field: "subnet_weights",
    operation: "subnet-weights",
    returns: "SubnetWeights!",
    description:
      "Per-subnet validator weight-setting activity over a 7d/30d window (distinct weight-setters, WeightsSet count, and sets per setter); a subnet with no events in the window resolves to a schema-stable zeroed card, never null. Mirrors GET /api/v1/subnets/{netuid}/weights.",
  },
  {
    field: "subnet_mechanisms",
    operation: "subnet-mechanisms",
    returns: "SubnetMechanisms!",
    description:
      "One subnet's mechanism (sub-subnet) registry (#13162): each mechanism's mechid, emission split (0..1) and consensus mode with its capture stamp, ordered by mechid. Until a mechanism capture is observed, the registry holds no rows and this resolves to the schema-stable decline -- an empty mechanisms array with mechanism_count NULL, never 0, because every subnet has at least mechanism 0 and a zero count would be a fabricated measurement. Mirrors GET /api/v1/subnets/{netuid}/mechanisms.",
  },
  {
    field: "subnet_alpha_dividends",
    operation: "subnet-alpha-dividends",
    returns: "SubnetAlphaDividends!",
    description:
      "One subnet's pending alpha dividend accrual (#13163): each hotkey's AlphaDividendsPerSubnet / RootAlphaDividendsPerSubnet amounts (u64 alpha atomic units as decimal strings) with their capture stamp, largest alpha_divs first. Until the engine's dividend capture lands, the registry holds no rows and this resolves to the schema-stable decline -- an empty dividends array with hotkey_count NULL, never 0, because an empty registry is not a measured zero accrual. Mirrors GET /api/v1/subnets/{netuid}/alpha-dividends.",
  },
  {
    field: "subnet_weight_similarity",
    operation: "subnet-weight-similarity",
    returns: "SubnetWeightSimilarity!",
    description:
      "Validator weight-vector similarity on one subnet (#9391): the cosine of every pair of validators' current mechanism-0 weight vectors (self-weight excluded), with the distribution's mean, median and near-identical share, each validator's nearest neighbour and the 100 most similar pairs. Until the producer has observed the weights family this resolves to the schema-stable decline -- validator_count NULL, never 0. Mirrors GET /api/v1/subnets/{netuid}/weights/similarity.",
  },
  {
    field: "subnet_weight_matrix",
    operation: "subnet-weight-matrix",
    returns: "SubnetWeightMatrix!",
    description:
      "One subnet's weight matrix: every validator's current mechanism-0 weights as shares of its whole weight (self-share, largest share, normalized entropy and its 10 largest targets), and what each UID receives across every setter, self-weights excluded, largest share sum first. `setter` adds that UID's whole vector, or vector NULL when it holds no weight row. Until the producer has observed the weights family this resolves to the schema-stable decline -- setter_count NULL, never 0. Mirrors GET /api/v1/subnets/{netuid}/weight-matrix.",
  },
  {
    field: "subnet_gamma",
    operation: "subnet-gamma",
    returns: "SubnetGamma!",
    description:
      "One subnet's current Gamma state (#13164): the SubnetGammaEnabled / SubnetGammaEmissionWhitelisted flags, the raw SubnetGammaPrice as a canonical decimal string, and the SubnetGammaEmission / PendingGammaEmission / UnconvertedGammaEmission counters (u64 atomic units as decimal strings) with their capture stamp. Until a Gamma capture is observed, the store holds no rows and this resolves to the schema-stable decline -- gamma NULL, never a zeroed state, because an absent capture is not a measured Gamma-off subnet. Mirrors GET /api/v1/subnets/{netuid}/gamma.",
  },
  {
    field: "subnet_emission_split",
    operation: "subnet-emission-split",
    returns: "SubnetEmissionSplit!",
    description:
      "One subnet's emission split as the chain declares it (MET-7365, runtime spec 497): the five fixed slots SubtensorModule.SubnetEmissionWeights holds -- burn, recycle, owner, validator, miner -- and the gamma shares SubnetGammaEmission routes to other subnets' gamma, as fractions and exact u64 parts, with its lifecycle stage, epoch consensus and lease origin and the validity-range history of both. The owner's cut is per subnet since v497: never assume 18%. With no capture observed, observed_block is null and there is no split. Mirrors GET /api/v1/subnets/{netuid}/emission-split.",
  },
  {
    field: "chain_emission_splits",
    operation: "chain-emission-splits",
    returns: "ChainEmissionSplits!",
    description:
      "Every subnet's current emission split and lifecycle state (MET-7365, runtime spec 497), with how many left the runtime's default split and how many route emission to gamma. With no capture observed, the list is empty and every count null. Mirrors GET /api/v1/chain/emission-splits.",
  },
  {
    field: "subnet_commitments",
    operation: "subnet-commitments",
    returns: "SubnetCommitments!",
    description:
      "A subnet's current on-chain commitments (MET-7365, runtime spec 497): each hotkey's deposit and Data fields from Commitments.set_commitment, with their bytes and printable text, and the timelock payloads the chain has revealed, most recently committed first and paged. With no capture observed, observed_block and total are null and there are no rows. Mirrors GET /api/v1/subnets/{netuid}/commitments.",
  },
  {
    field: "subnet_hotkey_commitment",
    operation: "subnet-hotkey-commitment",
    returns: "HotkeyCommitment!",
    description:
      "One hotkey's on-chain commitment and reveals on one subnet (MET-7365, runtime spec 497), current and as validity ranges since the capture began, newest first. With no capture observed, observed_block and exists are null. Mirrors GET /api/v1/subnets/{netuid}/commitments/{hotkey}.",
  },
  {
    field: "subnet_alpha_pools",
    operation: "subnet-alpha-pools",
    returns: "SubnetAlphaPools!",
    description:
      "A subnet's hotkey alpha pools at its newest epoch: each pool's alpha (TotalHotkeyAlpha, u64 atomic units as decimal text), its shares (TotalHotkeySharesV2, an exact decimal), alpha per share, its share of the subnet's alpha and its holder count, the most alpha first (at most 1,024). Until the producer has observed the stake families pool_count is NULL, never 0. Mirrors GET /api/v1/subnets/{netuid}/alpha-pools.",
  },
  {
    field: "alpha_pool_holders",
    operation: "alpha-pool-holders",
    returns: "AlphaPoolHolders!",
    description:
      "Each account's share of one hotkey's alpha pool on a subnet: its AlphaV2 shares, the alpha they are worth at the newest epoch and their fraction of the pool, the most shares first (at most 1,000), beside the pool itself. Until the producer has observed the stake families holder_count is NULL, never 0. Mirrors GET /api/v1/subnets/{netuid}/alpha-pools/{hotkey}.",
  },
  {
    field: "alpha_pool_history",
    operation: "alpha-pool-history",
    returns: "AlphaPoolHistory!",
    description:
      "All recorded epochs of one subnet registration for one hotkey, newest first, the newest registration unless registration names an earlier one from registrations. Pass next_before as before to continue. Storage bounds cover all pages. Set include_performance to measure constant-share returns through this page's first row. An unavailable read has null epoch_count. Mirrors GET /api/v1/subnets/{netuid}/alpha-pools/{hotkey}/history.",
  },
  {
    field: "subnet_pool",
    operation: "subnet-pool",
    returns: "SubnetPool!",
    description:
      "One subnet's pool, emission, flow and gamma storage as the gamma capture and the producer's archive walk sample it (market.pool_samples): SubnetTAO, SubnetAlphaIn/Out, the spot and moving prices, SubnetVolume, the per-block emissions, flows and their EMAs, the pending epoch emissions and owner cut, MinerBurned, RootProp, SubnetLocked, Swap's fee rate, balancer reservoirs, quote weight and scrap, AlphaAssets' issuance, burn and recycle, and gamma's price, pending and unconverted emission. Every amount is the runtime's integer as a decimal string and every fixed-point value its exact decimal; a value the block did not hold is null. The 7d default returns up to 168 samples, one per 300 blocks. Use window=30d or 90d for the last sample of each observed UTC day, including the latest partial day. Missing intervals are omitted. With no sample held, latest is null and history empty. Mirrors GET /api/v1/subnets/{netuid}/pool.",
  },
  {
    field: "chain_economics",
    operation: "chain-economics",
    returns: "ChainEconomics!",
    description:
      "The chain's economics as the gamma capture and the producer's archive walk sample them (market.chain_samples): TotalIssuance, TotalStake, BlockEmission, TaoWeight, SubnetMovingAlpha, BasketTradingEnabled, and the beta baskets' root NAV and index levels from BetaBasketRuntimeApi, each the runtime's integer or exact decimal as a string. The 7d default returns up to 168 samples, one per 300 blocks. Use window=30d or 90d for the last sample of each observed UTC day, including the latest partial day. Missing intervals are omitted. With no sample held, latest is null and history empty. Mirrors GET /api/v1/chain/economics.",
  },
  {
    field: "subnet_weight_delegates",
    operation: "subnet-weight-delegates",
    returns: "SubnetWeightDelegates!",
    description:
      "Every validator on one subnet that has delegated its weights, per mechanism (SubtensorModule.MechWeightDelegate, runtime spec 497): the validator, the hotkey that sets its weights on that mechanism, and the capture block the delegation was first observed at, at the block the gamma capture last read the map whole. Until that capture has run, observed_block and delegate_count are null over an empty list; after it, an empty list is a measurement. Mirrors GET /api/v1/subnets/{netuid}/weight-delegates.",
  },
  {
    field: "swap_quote",
    operation: "subnet-swap-quote",
    returns: "SwapQuoteResult!",
    description:
      "A simulated swap on one subnet's pool at the finalized head, from the runtime itself (SwapRuntimeApi.sim_swap_tao_for_alpha or sim_swap_alpha_for_tao, with current_alpha_price): the TAO and alpha amounts, the fee on each side and the slippage against spot, each the runtime's u64 as a decimal string. Simulated, never submitted. A failed read is the decline: block_number null and every value null. Mirrors GET /api/v1/subnets/{netuid}/swap-quote.",
  },
  {
    field: "stake_fee",
    operation: "chain-stake-fee",
    returns: "StakeFee!",
    description:
      "The fee the runtime would charge one stake move at the finalized head, from StakeInfoRuntimeApi.get_stake_fee: an add (no origin position), a remove (no destination position), or a move or transfer, in rao as a decimal string. A failed read is the decline: block_number null and fee null. Mirrors GET /api/v1/chain/stake-fee.",
  },
  {
    field: "account_baskets",
    operation: "account-baskets",
    returns: "AccountBaskets!",
    description:
      "One account's Root basket and beta positions at the finalized head, live from BetaBasketRuntimeApi: its portfolio, beta portfolio, claim previews and what the baskets owe it. All four calls answer at one block or none is served. Mirrors GET /api/v1/accounts/{ss58}/baskets.",
  },
  {
    field: "validator_basket_live",
    operation: "validator-basket-live",
    returns: "ValidatorBasketLive!",
    description:
      "One validator's Root basket at the finalized head, live from BetaBasketRuntimeApi: the fund summary and holdings, its trading status and its beta pricing (null with the block set is the runtime's None). GET /api/v1/validators/{hotkey}/basket serves the hourly capture instead. Mirrors GET /api/v1/validators/{hotkey}/basket/live.",
  },
  {
    field: "subnet_lending",
    operation: "subnet-lending",
    returns: "SubnetLending!",
    description:
      "One subnet's borrowing rates at the finalized head, live from LendingRuntimeApi (runtime 508+). Shorts: the measured staker yield, the base rate it gives, the open interest against its limit, and the subnet rate utilization raises toward the cap. Longs and buy longs: the configured APR floor, the staker yield and the subnet rate, with the TAO already lifted. Rates are yearly, in basis points, and are the runtime's own integers. A single position can pay more than the subnet rate: /api/v1/accounts/{ss58}/lending gives each position's own rate. market is null when the subnet does not exist. A failed read is the decline: block_number null and every value null. Mirrors GET /api/v1/subnets/{netuid}/lending.",
  },
  {
    field: "account_lending",
    operation: "account-lending",
    returns: "AccountLendingRates!",
    description:
      "One account's open shorts, longs and buy longs at the finalized head, live from LendingRuntimeApi (runtime 508+). Each position carries the yearly rate it accrues at now, in basis points, beside the subnet rate it starts from. A position pays more than the subnet rate when its debt is worth more than what backs it, up to the cap. Each also carries its debt or sale value and the window in which the chain ends it. Empty lists with the block set mean no open position. A failed read is the decline: block_number null and every list null. Mirrors GET /api/v1/accounts/{ss58}/lending.",
  },
  {
    field: "subnet_services",
    operation: "subnet-services",
    returns: "SubnetServices!",
    description:
      "One subnet's on-chain service-URL registry (#13164): each hotkey's published service URL (SubtensorModule.Services; events ServiceSet / ServiceRemoved) with the block it was set at and its capture stamp, ordered by hotkey. A subnet the last whole read found no binding for is a measured service_count 0; with no whole read observed this resolves to the schema-stable decline -- an empty services array with service_count NULL, never 0 from absence. Mirrors GET /api/v1/subnets/{netuid}/services.",
  },
  {
    field: "subnet_swap",
    operation: "subnet-swap",
    returns: "SubnetSwap!",
    description:
      "One subnet's current balancer-based Swap state (#13165, runtime v490): the pool's TAO and alpha reservoirs (Swap.BalancerTaoReservoir / Swap.BalancerAlphaReservoir; u64 atomic units as decimal strings) and the raw u16 fee rate (Swap.FeeRate) with their capture stamp. Until the engine's balancer capture lands, the store holds no rows and this resolves to the schema-stable decline -- swap NULL, never a zeroed state, because an absent capture is not a measured empty pool. Mirrors GET /api/v1/subnets/{netuid}/swap.",
  },
  {
    field: "subnet_alpha_assets",
    operation: "subnet-alpha-assets",
    returns: "SubnetAlphaAssets!",
    description:
      "One subnet's current AlphaAssets accounting (#13165, runtime v490): total alpha issuance and its burn/recycle sinks (AlphaAssets.TotalAlphaIssuance / AlphaAssets.AlphaBurned / AlphaAssets.AlphaRecycled; u64 alpha atomic units as decimal strings) with their capture stamp. Until the engine's alpha-assets capture lands, the store holds no rows and this resolves to the schema-stable decline -- alpha_assets NULL, never a zeroed state, because an absent capture is not a measured zero issuance. Mirrors GET /api/v1/subnets/{netuid}/alpha-assets.",
  },
  {
    field: "subnet_collateral",
    operation: "subnet-collateral",
    returns: "SubnetCollateral!",
    description:
      "The registration collateral miners hold on one subnet, largest lock first: the alpha still locked, the miner's own floor, the emission earned and the alpha released per alpha earned, with the count and total of all of them. A lock outlives deregistration. 0 is measured; null means it was not read. Mirrors GET /api/v1/subnets/{netuid}/collateral.",
  },
  {
    field: "subnet_weight_commits",
    operation: "subnet-weight-commits",
    returns: "SubnetWeightCommits!",
    description:
      "The weight commits the chain still holds for one subnet, newest first, on every mechanism: who committed, by hash or by timelock, and the drand round a timelocked one opens at, with the count of all of them. A hash commit whose reveal window has passed can remain. 0 is measured; null means it was not read. Mirrors GET /api/v1/subnets/{netuid}/weight-commits.",
  },
  {
    field: "subnet_limit_orders",
    operation: "subnet-limit-orders",
    returns: "SubnetLimitOrders!",
    description:
      "One subnet's LimitOrders order book (#13165, runtime v490): each captured order's H256 key, owner, OrderType variant, amount (u64 atomic units as a decimal string), raw price (canonical decimal text -- the engine's decode owns the scaling) and state, newest capture first and store-capped. Until the engine's order-book capture lands, the book holds no rows and this resolves to the schema-stable decline -- an empty orders array with order_count NULL, never 0, because an empty book is not a measured order-less subnet. Mirrors GET /api/v1/subnets/{netuid}/limit-orders.",
  },
  {
    field: "subnet_stake_moves",
    operation: "subnet-stake-moves",
    returns: "SubnetStakeMoves!",
    description:
      "Per-subnet stake-movement (re-delegation) activity over a 7d/30d window (distinct movers, StakeMoved count, and movements per mover); a subnet with no events in the window resolves to a schema-stable zeroed card, never null. Mirrors GET /api/v1/subnets/{netuid}/stake-moves.",
  },
  {
    field: "subnet_stake_transfers",
    operation: "subnet-stake-transfers",
    returns: "SubnetStakeTransfers!",
    description:
      "Per-subnet stake-transfer activity over a 7d/30d window (distinct senders, StakeTransferred count, and transfers per sender); a subnet with no events in the window resolves to a schema-stable zeroed card, never null. Mirrors GET /api/v1/subnets/{netuid}/stake-transfers.",
  },
  {
    field: "subnet_idle_stake",
    operation: "subnet-idle-stake",
    returns: "SubnetIdleStake!",
    description:
      SUBNET_IDLE_STAKE_DESCRIPTION +
      " Mirrors GET /api/v1/subnets/{netuid}/idle-stake.",
  },
  {
    field: "subnet_stake_flow",
    operation: "subnet-stake-flow",
    returns: "SubnetStakeFlow!",
    description:
      "Per-subnet net stake flow over a 7d/30d/90d window (default 30d): TAO staked (StakeAdded) vs unstaked (StakeRemoved), the net capital flow, and event counts, summed live from the account_events stream. direction narrows to inflow (in) or outflow (out); all (default) reports both. A subnet with no events resolves to a schema-stable zeroed card, never null. Mirrors GET /api/v1/subnets/{netuid}/stake-flow.",
  },
  {
    field: "subnet_events",
    operation: "subnet-events",
    returns: "SubnetEvents!",
    description:
      "One subnet's paginated first-party chain-event feed (newest first): each event's kind, block, UID, hot/cold keys, amount, and timestamp. Filter by kind and by block_start/block_end (inclusive block bounds); page with limit (1-1000, default 100)/offset. event_count is the page count, not a grand total. A subnet with no matching events resolves to a schema-stable empty feed, never null. Mirrors GET /api/v1/subnets/{netuid}/events.",
  },
  {
    field: "subnet_history",
    operation: "subnet-history",
    returns: "SubnetHistory!",
    description:
      "One subnet's daily history from the neuron_daily rollup over a 7d/30d/90d/1y/all window (default 30d): neuron count, validator count, total stake (TAO), and total emission (TAO) per snapshot_date, newest first. A subnet with no daily rollup resolves to a schema-stable empty series (point_count 0), never null. Mirrors GET /api/v1/subnets/{netuid}/history.",
  },
  {
    field: "subnet_prometheus",
    operation: "subnet-prometheus",
    returns: "SubnetPrometheus!",
    description:
      "Per-subnet Prometheus telemetry-endpoint serving activity over a 7d/30d window (default 7d): distinct exporters (hotkeys), PrometheusServed announcement count, and announcements per exporter, summed live from the account_events stream. A subnet with no announcements resolves to a schema-stable zeroed card, never null. Mirrors GET /api/v1/subnets/{netuid}/prometheus.",
  },
  {
    field: "subnet_weight_setters",
    operation: "subnet-weight-setters",
    returns: "SubnetWeightSetters!",
    description:
      "Per-subnet weight-setter leaderboard over a 7d/30d window (default 7d): the individual validators behind /weights ranked by WeightsSet activity, each with count, share, and first/last set times; a subnet with no events resolves to a schema-stable empty leaderboard, never null. Mirrors GET /api/v1/subnets/{netuid}/weights/setters.",
  },
  {
    field: "subnet_yield",
    operation: "subnet-yield",
    returns: "SubnetYield!",
    description:
      "Per-subnet emission-per-stake yield over the current metagraph snapshot: each UID's yield plus the subnet-wide aggregate and p25/median/p75/p90 distribution; a subnet with no neurons resolves to a schema-stable zeroed card, never null. Mirrors GET /api/v1/subnets/{netuid}/yield.",
  },
  {
    field: "subnet_yield_history",
    operation: "subnet-yield-history",
    returns: "SubnetYieldHistory!",
    description:
      "Per-subnet per-day emission-per-stake yield trend from the neuron_daily rollup over a 7d/30d/90d window (default 30d): each day's subnet-wide yield plus the mean/median/p25/p75/p90 distribution across UIDs, newest first; a subnet with no daily rollup resolves to a schema-stable empty series (point_count 0), never null. Mirrors GET /api/v1/subnets/{netuid}/yield/history.",
  },
  {
    field: "subnet_emission_split_history",
    operation: "subnet-emission-split-history",
    returns: "SubnetEmissionSplitHistory!",
    description:
      "Per-subnet per-day emission split by recipient class from the neuron_daily rollup over a 7d/30d/90d window (default 30d): the owner, validator and miner legs, and how many UIDs of each class actually earned, newest first; each side's share is the subnet's own split, and which UIDs were paid as miners is read from their incentive, never from the validator permit; a subnet with no daily rollup resolves to a schema-stable empty series (point_count 0), never null. The owner leg and every absolute figure are reconstructed — the owner cut is paid outside the UID set. Mirrors GET /api/v1/subnets/{netuid}/emission-split/history.",
  },
  {
    field: "subnet_miner_fairness",
    operation: "subnet-miner-fairness",
    returns: "SubnetMinerFairness!",
    description:
      "Whether a subnet's registered miners actually earn, over a 7d/30d/90d window (default 30d), from the neuron_daily rollup. Reports the daily zero-emission rate, how many days each miner UID earned on — persistent-zero and occasionally-zero are different facts a snapshot collapses — and emission concentration across controlling entities as the headline lens with the per-UID lens beside it. Descriptive only: no fairness score and no grade, because a high Gini on a subnet whose task genuinely has one best answer is not misconduct. `days_covered` rides beside every distribution figure. A subnet with no daily rollup resolves to a schema-stable empty series (days_covered 0), never null. Mirrors GET /api/v1/subnets/{netuid}/miner-fairness.",
  },
  {
    field: "subnet_cost_to_participate",
    operation: "subnet-cost-to-participate",
    returns: "SubnetCostToParticipate!",
    description: `What one subnet says it takes to participate, and what the chain charges to enter. Three kinds of number that are not interchangeable: \`entry_cost\` is measured on chain and exact (the registration burn and the validator permit/earning floors, re-served from the routes that already compute them); \`declared_compute\` is what the subnet's own min_compute file SAYS, from a template that is filled in inconsistently; \`earnings\` is what miners there actually earned, projected from miner-fairness so a floor-to-run never appears without it. NO COST PER DAY IS PUBLISHED — of the ${MIN_COMPUTE_SURFACES_REGISTERED} registered declarations ${DECLARATIONS_REQUIRING_A_GPU} ask for a GPU, so crossing the fleet with a rental rate priced hardware most subnets never asked for. The GPU answer is four-valued: required, not-required, declared-inconsistently (a \`required: False\` beside a non-zero minimum VRAM, never coerced to either boolean) and null (no declaration read at all, which is the state most subnets are in). Mirrors GET /api/v1/subnets/{netuid}/cost-to-participate.`,
  },
  {
    field: "subnet_treasury",
    operation: "subnet-treasury",
    returns: "SubnetTreasury!",
    description:
      "What one subnet's own published source declares it allocates to a treasury, against what the chain shows. A cut disclosed in a public repo is a business model, not a discovery, and agreement between declared and observed is the expected result — published as prominently as any divergence. Three states are kept apart: no reading (nobody looked, and the response claims nothing), `found: false` (read at a commit and found nothing — evidence), and a reviewed share. `declared_matches_observed` is tri-state and null is the normal answer today; null must never render as false. Machine readings publish their read status and withhold their finding until reviewed. Mirrors GET /api/v1/subnets/{netuid}/treasury.",
  },
  {
    field: "subnet_owner_capture",
    operation: "subnet-owner-capture",
    returns: "SubnetOwnerCapture!",
    description:
      "How much of one subnet's emission reaches its owner, per day over a 7d/30d/90d window (default 30d), from the neuron_daily rollup joined to the declared `owner_coldkey`. Two CHAIN-VISIBLE layers only: the protocol owner cut (L1, the owner slot of the subnet's own split) and dividends paid to owner-held UIDs (L2, which varies enormously). Miner incentive on those UIDs is burned or recycled by the runtime and is reported apart. Also lists those UIDs, each validator's take, and the measured fraction of stake behind them that is not the owner's. It is NOT what the owner keeps — the identity of those nominators (L3) and any treasury cut in the subnet's own code (L4) are not observable here, and `blind_spots` states that in the response. Every other stakeholder address reports `unresolved`, which is the honest default and never a finding against them. A subnet with no daily rollup resolves to a schema-stable empty series (point_count 0), never null. Mirrors GET /api/v1/subnets/{netuid}/owner-capture.",
  },
  {
    field: "subnet_performance",
    operation: "subnet-performance",
    returns: "SubnetPerformance!",
    description:
      "Per-subnet reward-distribution and score-spread card over the current neurons snapshot: incentive/dividends concentration plus p10–p90 trust/consensus/validator_trust; a subnet with no neurons resolves to a schema-stable zeroed card (metric blocks null), never null. Mirrors GET /api/v1/subnets/{netuid}/performance.",
  },
  {
    field: "subnet_performance_history",
    operation: "subnet-performance-history",
    returns: "SubnetPerformanceHistory!",
    description:
      "Per-subnet per-day reward-distribution and score-spread trend from the neuron_daily rollup over a 7d/30d/90d window (default 30d): each day's incentive/dividends Gini, Nakamoto coefficient, and top-10% share plus mean/median trust, consensus, and validator_trust, newest first; a subnet with no daily rollup resolves to a schema-stable empty series (point_count 0), never null. Mirrors GET /api/v1/subnets/{netuid}/performance/history.",
  },
  {
    field: "subnet_concentration",
    operation: "subnet-concentration",
    returns: "SubnetConcentration!",
    description:
      SUBNET_CONCENTRATION_DESCRIPTION +
      " Mirrors GET /api/v1/subnets/{netuid}/concentration.",
  },
  {
    field: "subnet_holders",
    operation: "subnet-holders",
    returns: "SubnetHolders!",
    description:
      "Who OWNS a subnet's alpha: the top coldkeys by alpha held on that netuid, each with its share of the subnet total and how many hotkeys it holds through, plus whole-subnet aggregates (distinct holder count, total measured alpha, top5/top10/top20 concentration). The reverse index of account_positions, which reads the same ledger one coldkey (one account) at a time, and distinct from subnet_concentration: that card is computed off registered UIDs' stake, while this one includes alpha staked to UNREGISTERED hotkeys. Ranked in ALPHA, not TAO. limit caps the rows (default 20, max 100); the aggregates are always computed over the FULL holder set, so holder_count is not the length of what you got back. TWO STATES DECLINE rather than answer, both with an empty holders list, a degraded block and NULL counts: pool_totals_unproven while the pool ledger has no complete pass, and root_not_in_alpha_map for netuid 0, which the chain's Alpha map does not cover. An empty holders list WITHOUT a degraded block is therefore a measurement. Mainnet only. Mirrors GET /api/v1/subnets/{netuid}/holders.",
  },
  {
    field: "chain_holders",
    operation: "chain-holders",
    returns: "ChainHolders!",
    description:
      "Every subnet ranked by how concentrated its alpha OWNERSHIP is: per subnet the distinct holder count, measured alpha total, top1/top5/top10/top20 shares and the largest holder's coldkey (an ss58 address). The cross-subnet companion to subnet_holders, which answers one subnet at a time. NOT chain_concentration, which computes Gini/HHI/Nakamoto off registered UIDs' stake and cannot see alpha held on hotkeys with no UID. ALPHA IS NEVER SUMMED ACROSS SUBNETS -- each subnet's alpha is a different token, so total_alpha is per subnet and the network block carries only counts plus the median top-1 share. sort is one of top1_share (default), top5_share, top10_share, top20_share, holder_count, total_alpha; unmeasurable subnets sort LAST. Declines with an empty list plus a degraded block while the pool ledger has no complete pass, so an empty list WITHOUT that block is a measurement. Mainnet only. Mirrors GET /api/v1/chain/holders.",
  },
  {
    field: "chain_concentration_history",
    operation: "chain-concentration-history",
    returns: "ChainConcentrationHistory!",
    description:
      NETWORK_CONCENTRATION_HISTORY_DESCRIPTION +
      " Mirrors GET /api/v1/chain/concentration/history.",
  },
  {
    field: "subnet_price_share_composition",
    operation: "subnet-price-share-composition",
    returns: "SubnetPriceShareComposition!",
    description:
      "Estimated artifact-normalized moving-price share over up to 56 closed UTC days and six stable netuids. Other is an exact residual. No runtime eligibility or complete source-pass certification; Root stays in the stored denominator. Mixed, malformed, partial or cap-truncated dates are omitted. Mainnet only. Mirrors GET /api/v1/chain/subnet-price-share-composition. " +
      LEGACY_EMISSION_SHARE_DESCRIPTION,
  },
  {
    field: "subnet_emission_pipeline_history",
    operation: "subnet-emission-pipeline-history",
    returns: "SubnetPipelineHistory!",
    description:
      "One subnet's stored pipeline inputs and legacy price share OVER TIME: emission share, the TAO split (pool-liquidity injection vs chain buys), alpha in/out emission, miner burned fraction and whether emission is enabled, one point per day, each pinned to the block it was captured at. chain_emission_pipeline answers ONE BLOCK for every subnet; this answers one subnet across days. READ THE DEPTH: the pipeline columns began on 2026-08-02, so a wide window returns the days that EXIST -- first_captured_day says where the series starts. READ distinct_observations, NOT point_count, when claiming a value moved: the snapshot writer carries the last capture forward when a fresh one has not landed, so two consecutive points can be THE SAME OBSERVATION, flagged per point as repeats_previous_observation. Treating one as an independent sample reports a value as FLAT when it was simply not re-measured. window is 7d, 30d (default), 90d or 180d. An empty series is a measurement. Mainnet only. Mirrors GET /api/v1/subnets/{netuid}/emission-pipeline/history. " +
      LEGACY_EMISSION_SHARE_DESCRIPTION,
  },
  {
    field: "emission_changes",
    operation: "emission-gate-changes",
    returns: "EmissionGateChanges!",
    description:
      EMISSION_CHANGES_DESCRIPTION +
      " Mirrors GET /api/v1/chain/governance/emission-changes.",
  },
  {
    field: "failure_reasons",
    operation: "failure-reasons",
    returns: "FailureReasons!",
    description:
      "WHY registry surfaces fail and whether the mix is changing: the classification breakdown (live, redirected, transient, rate-limited, timeout, dead, content-mismatch, unsupported, auth-required) over a window, plus a per-day series. NOT health_history, which filters one dated snapshot BY classification; this aggregates the reasons themselves. Successful probes are counted too, because a rate needs its denominator -- share is of every probe in the window, failure_share is of the failing ones only and is NULL rather than zero on a succeeding classification. redirected is NOT a failure: a surface answering from a new location is serving. days_covered is counted from the rows, so a day the prober did not run is ABSENT rather than a day of perfect health. window is 7d, 30d (default), 90d or 180d. An empty window is a MEASUREMENT, not a decline. Mainnet only. Mirrors GET /api/v1/health/failure-reasons.",
  },
  {
    field: "indexer_lag",
    operation: "indexer-lag",
    returns: "IndexerLag!",
    description:
      "How long after a block is produced it becomes queryable here: the write-latency distribution (min/p50/p95/p99/max/mean, in ms) over the retained block window, plus how far behind the lane is right now. TWO DIFFERENT NUMBERS -- write_latency_ms is how long each block TOOK to land, head_age_ms is how stale the newest block IS, and a stalled lane keeps a perfect latency distribution while its head age climbs without bound, so read head_age_ms for staleness. The window is pruned on a rolling basis, so this is the RECENT distribution and window reports which blocks it covers. A NEGATIVE latency is real -- the two timestamps come from different clocks -- and is served as measured rather than clamped. Null measurements are a DECLINE, not a zero-latency lane; check degraded.reason. Mainnet only. Mirrors GET /api/v1/chain/indexer-lag.",
  },
  {
    field: "tao_usd",
    operation: "tao-usd",
    returns: "TaoUsd!",
    description:
      "The USD price of one TAO with the derivation behind it, plus the recent series. Composed per ADR 0025 -- a liquidity-weighted median of three wTAO pools' 30-minute TWAPs (two wTAO/WETH through an ETH/USDC anchor, one wTAO/USDC directly) with 2% outlier rejection and a quorum of two -- and labelled source pool_composite. The chain's own TaoUsdPrice (runtime v490) rides beside it as the `oracle` block, labelled source chain_oracle with its TaoUsdPriceFed history (#13164), and stays NULL until an oracle capture is observed -- an absent capture is never served as a price. A null usd_per_tao is a STATED OUTCOME (price_basis insufficient_pools), never a zero price. window is 1h, 24h (default), 7d or 30d. The newest 2,000 readings are returned at most. point_limit_reached and oldest_observed_at describe the returned slice, and change_from_observed_at and change_through_observed_at identify the priced comparison. Mainnet only. Mirrors GET /api/v1/network/tao-usd.",
  },
  {
    field: "subnet_surface_history",
    operation: "subnet-surface-history",
    returns: "SubnetSurfaceHistory!",
    description:
      "When one subnet's public surfaces were added, changed or removed, and in which commit. subnet_surfaces says what a subnet exposes TODAY; this says when that became true. A delete entry is the ONLY evidence a surface ever existed -- the registry keeps no trace of a removed surface. surface_count counts distinct surfaces with a recorded mutation, which is NOT the current surface count. The full surface record is not repeated here; read subnet_surfaces for that. Newest first. A subnet whose surfaces never changed resolves to an empty trail, never an error. Mainnet only. Mirrors GET /api/v1/subnets/{netuid}/surface-history.",
  },
  {
    field: "subnet_concentration_history",
    operation: "subnet-concentration-history",
    returns: "SubnetConcentrationHistory!",
    description:
      SUBNET_CONCENTRATION_HISTORY_DESCRIPTION +
      " Mirrors GET /api/v1/subnets/{netuid}/concentration/history.",
  },
  {
    field: "neuron",
    operation: "subnet-neuron",
    returns: "Neuron!",
    description:
      "One neuron in a subnet by UID: hot/cold keys, stake, rank, trust, consensus, incentive, dividends, emission, validator permit, immunity, axon, and take. The nested neuron field is null when that UID is absent from the latest snapshot -- a schema-stable card, never a GraphQL error. Mirrors GET /api/v1/subnets/{netuid}/neurons/{uid}.",
  },
  {
    field: "neuron_history",
    operation: "subnet-neuron-history",
    returns: "NeuronHistory!",
    description:
      "One neuron's per-day metagraph history in a subnet by UID from the neuron_daily rollup (window: 7d/30d/90d/1y/all, default 30d), newest first: stake, rank, trust, consensus, incentive, dividends, emission, validator permit, axon, and take per snapshot_date. A UID with no matching rows resolves to a schema-stable empty-points card, never null. Mirrors GET /api/v1/subnets/{netuid}/neurons/{uid}/history.",
  },
  {
    field: "subnet_identity_history",
    operation: "subnet-identity-history",
    returns: "SubnetIdentityHistory!",
    description:
      "Append-only on-chain SubnetIdentitiesV3 change timeline for one subnet (name, symbol, description, repo, website, discord, logo), newest first; page with limit/offset or follow next_cursor. A subnet with no matching events resolves to a schema-stable empty timeline (entry_count 0), never null. Mirrors GET /api/v1/subnets/{netuid}/identity-history.",
  },
  {
    field: "subnet_trajectory",
    operation: "subnet-trajectory",
    returns: "SubnetTrajectory!",
    description:
      "One subnet's weekly structural + economics trajectory from the daily snapshots: a chronological series of points (completeness/surface/endpoint counts plus validator/miner counts and economics — stake, alpha price, emission share, pool reserves, volume), and the latest-vs-window-ago deltas for the 7d and 30d windows. A subnet with no snapshots resolves to a schema-stable empty trajectory (point_count 0), never null. Mirrors GET /api/v1/subnets/{netuid}/trajectory. " +
      LEGACY_EMISSION_SHARE_DESCRIPTION,
  },
  {
    field: "subnet_metagraph",
    operation: "subnet-metagraph",
    returns: "JSON",
    description:
      "One subnet's live metagraph: every neuron with its uid, keys, stake, trust/consensus/incentive/dividends, emission, and axon, plus the subnet's aggregate counters. Set validator_permit to true to return only permit-holding validators. A subnet with no indexed neurons resolves to a schema-stable empty metagraph, never null. Opaque JSON passed through verbatim, matching the get_subnet_metagraph MCP/REST shape. Mirrors GET /api/v1/subnets/{netuid}/metagraph.",
  },
  {
    field: "subnet_overview",
    operation: "subnet-overview",
    returns: "JSON",
    description:
      "One subnet's composed overview card: the baked static subnet record overlaid with live probe-derived health, exactly as the REST route composes it. Null when no overview has been baked for that netuid (rather than a GraphQL error). Opaque JSON passed through verbatim, matching the get_subnet MCP/REST shape. Mirrors GET /api/v1/subnets/{netuid}/overview.",
  },
  {
    field: "subnet_profile",
    operation: "subnet-profile",
    returns: "JSON",
    description:
      "One subnet's contributor-review profile: candidate surfaces, contract version, endpoints, and completeness/curation metadata. Null when no profile has been baked for that netuid (rather than a GraphQL error); a negative netuid is a BAD_USER_INPUT error. Opaque JSON passed through verbatim, matching the get_subnet_profile MCP/REST shape. Mirrors GET /api/v1/subnets/{netuid}/profile.",
  },
  {
    field: "providers",
    operation: "providers",
    returns: "ProviderList!",
    description:
      "Paginated provider/source registry -- filter by id/kind/authority, sort with sort/order, project with fields, and page with limit/cursor. An invalid filter/sort is a GraphQL error, not a silently substituted default. Cursor remains the pre-existing opaque string id-keyset (not REST's integer offset), and a cold/absent artifact still resolves to an empty list. Filter/sort reuse loadProvidersList (same logic as GET /api/v1/providers / list_providers). Mirrors GET /api/v1/providers.",
  },
  {
    field: "provider",
    operation: "provider-detail",
    reshapes:
      "returns the provider row itself, where the route's response is the ProviderArtifact envelope around it",
    returns: "Provider",
    description:
      "One provider with its subnets. The id argument is the route's slug path parameter under the name the rest of this surface uses. Mirrors GET /api/v1/providers/{slug}.",
  },
  {
    field: "adapter",
    operation: "adapter",
    returns: "Adapter",
    description:
      "One adapter-backed public metrics snapshot by slug (e.g. 'gittensor', 'allways', 'sn-64'): the captured adapter snapshot, extension metadata, and netuid linkage. An invalid slug is a BAD_USER_INPUT error; a missing slug resolves to null (schema-stable, never a GraphQL error). Mirrors GET /api/v1/adapters/{slug}.",
  },
  {
    field: "economics",
    operation: "economics",
    returns: "EconomicsList!",
    description:
      "Paginated per-subnet economic + validator metrics with full REST filter parity: optionally scope to one subnet (netuid), filter by registration_allowed, search by name/slug (q), sort with sort/order, and page with limit/cursor. An invalid filter/sort is a GraphQL error, not a silently substituted default. Mirrors GET /api/v1/economics. " +
      LEGACY_EMISSION_SHARE_DESCRIPTION,
  },
  {
    field: "surfaces",
    operation: "surfaces",
    returns: "SurfaceList!",
    description:
      "Curated public interface surfaces with full REST filter parity: optionally scope to one subnet (netuid) and filter by kind/provider/id, sort with sort/order, and page with limit/cursor. An invalid filter/sort is a GraphQL error, not a silently substituted default. Mirrors GET /api/v1/surfaces.",
  },
  {
    field: "endpoints",
    operation: "endpoints",
    returns: "EndpointList!",
    description:
      "Endpoint/resource registry with full REST filter parity: optionally scope to one subnet (netuid) and filter by kind/layer/provider/publication_state/status/known_status/pool_eligible, threshold with min_/max_latency_ms and min_/max_score, project with fields, sort with sort/order, and page with limit/cursor. An invalid filter/sort is a GraphQL error (matching endpoint_pools/rpc_pools/rpc_endpoints), not a silently substituted default. Mirrors GET /api/v1/endpoints.",
  },
  {
    field: "provider_endpoints",
    operation: "provider-endpoints",
    returns: "JSON",
    description:
      "One provider's endpoint rows with full REST filter parity: filter by netuid/kind/layer/publication_state/status/known_status/pool_eligible, latency and score ranges, sort + order, and page with limit/cursor. Composed live from the baked /metagraph/providers/{slug}/endpoints.json artifact. An unsupported filter/sort or an unknown provider is a GraphQL error (matching REST/MCP), not a silently substituted default. Opaque JSON passed through verbatim, matching the list_provider_endpoints MCP/REST shape. Mirrors GET /api/v1/providers/{slug}/endpoints.",
  },
  {
    field: "endpoint_pools",
    operation: "endpoint-pools",
    returns: "EndpointPoolList!",
    description:
      "Generalized endpoint pool scores -- each pool's kind, eligible/total endpoint count, and probe-derived routing score. Filter by id/kind, threshold with min_/max_eligible_count and min_/max_endpoint_count, sort with sort/order, and page with limit (1-100)/cursor. An invalid filter/sort/limit/cursor is a GraphQL error, not a silently substituted default. Mirrors GET /api/v1/endpoint-pools.",
  },
  {
    field: "rpc_pools",
    operation: "rpc-pools",
    returns: "PoolList!",
    description:
      "The load-balanced Bittensor RPC pool scores -- the RPC-specific predecessor of endpoint_pools (#6570): same pools[] row shape and filter/sort/page surface, with a live 15-minute cron eligibility overlay applied before filtering/sorting. An invalid filter/sort/limit/cursor is a GraphQL error, not a silently substituted default. Mirrors GET /api/v1/rpc/pools.",
  },
  {
    field: "endpoint_incidents",
    operation: "endpoint-incidents",
    returns: "IncidentList!",
    description:
      "Probe-derived endpoint incident feed -- active endpoint failures/degradations with severity, state, provider, and subnet. Filter by netuid/kind/provider/status/severity/state, sort with sort/order, and page with limit (1-100)/cursor. An invalid filter/sort/limit/cursor is a GraphQL error, not a silently substituted default. Mirrors GET /api/v1/endpoint-incidents.",
  },
  {
    field: "source_snapshots",
    operation: "source-snapshots",
    returns: "SourceSnapshotList!",
    description:
      "Per-source input-hash ledger -- each registry data source's captured input hash and record count at ingest time, for detecting hash drift or seeing per-source contribution volume. Filter with q (keyword search across id/kind/path), sort with sort/order, and page with limit (1-100)/cursor. An invalid sort/limit/cursor is a GraphQL error, not a silently substituted default. Mirrors GET /api/v1/source-snapshots.",
  },
  {
    field: "gaps",
    operation: "gaps",
    returns: "GapsList!",
    description:
      "Registry-wide interface gap report -- every active subnet's missing/unsupported public interface facets, gap_count, coverage_level, and curation_level. Filter by netuid/coverage_level/curation_level, sort with sort/order, and page with limit (1-100)/cursor. An invalid filter/sort/limit/cursor is a GraphQL error, not a silently substituted default. Distinct from subnet_gaps(netuid) (one subnet's contributor enrichment queue). Mirrors GET /api/v1/gaps.",
  },
  {
    field: "evidence",
    operation: "evidence",
    returns: "EvidenceList!",
    description:
      "Network-wide public evidence ledger -- the append-only provenance record behind registry surfaces. Search with q across subject/claim/source_url/support_summary, sort with sort/order, project with fields, and page with limit (1-100)/cursor. An invalid sort/limit/cursor is a GraphQL error, not a silently substituted default. Distinct from subnet_evidence(netuid) (one subnet's claims). Mirrors GET /api/v1/evidence.",
  },
  {
    field: "profiles",
    operation: "profiles",
    returns: "ProfileList!",
    description:
      "Public-safe subnet profile index -- completeness scores, surface/interface counts, curation level, review state, and confidence for every registered subnet. Filter by netuid/subnet_type/curation_level/review_state/confidence/profile_level, search name/slug/project/team/categories with q, sort with sort/order, and page with limit (1-1000)/cursor. An invalid filter/sort/limit/cursor is a GraphQL error, not a silently substituted default. Mirrors GET /api/v1/profiles.",
  },
  {
    field: "review_adapter_candidates",
    operation: "review-adapter-candidates",
    returns: "ReviewAdapterCandidateList!",
    description:
      "Subnets worth deeper adapter work -- recommended_adapter_kind, operational and candidate API kinds, priority_score, and reason_codes. Filter by netuid/curation_level/candidate_api_kinds/operational_kinds/recommended_adapter_kind/reason_codes, sort with sort/order, and page with limit (1-100)/cursor. An invalid filter/sort/limit/cursor is a GraphQL error, not a silently substituted default. Mirrors GET /api/v1/review/adapter-candidates.",
  },
  {
    field: "review_enrichment_evidence",
    operation: "review-enrichment-evidence",
    returns: "ReviewEnrichmentEvidenceList!",
    description:
      "Detailed candidate evidence behind the enrichment queue -- evidence_action, lane, missing kinds, and priority_score per subnet. Filter by netuid/lane/evidence_action/direct_submission_kinds/missing_kinds, search with q, sort with sort/order, and page with limit (1-100)/cursor. An invalid filter/sort/limit/cursor is a GraphQL error, not a silently substituted default. Mirrors GET /api/v1/review/enrichment-evidence.",
  },
  {
    field: "review_enrichment_queue",
    operation: "review-enrichment-queue",
    returns: "ReviewEnrichmentQueueList!",
    description:
      "Prioritized all-subnet enrichment queue -- lane, priority_score, missing kinds, and recommended_action per subnet. Filter by netuid/lane/evidence_action/identity_level/curation_level/profile_level/direct_submission_kinds/missing_kinds/manual_review_required/reason_codes/review_state, search with q, sort with sort/order, and page with limit (1-100)/cursor. An invalid filter/sort/limit/cursor is a GraphQL error, not a silently substituted default. Mirrors GET /api/v1/review/enrichment-queue.",
  },
  {
    field: "review_enrichment_targets",
    operation: "review-enrichment-targets",
    returns: "ReviewEnrichmentTargetList!",
    description:
      "Contributor-facing enrichment targets -- target_type, target_action, lane, priority_score, and submission_route. Filter by netuid/target_type/target_action/kind/lane/evidence_action/identity_level/profile_level/submission_route/auto_review_candidate/manual_review_required/missing_kinds/reason_codes, search with q, sort with sort/order, and page with limit (1-100)/cursor. An invalid filter/sort/limit/cursor is a GraphQL error, not a silently substituted default. Mirrors GET /api/v1/review/enrichment-targets.",
  },
  {
    field: "review_gaps",
    operation: "review-gaps",
    returns: "ReviewGapPriorityList!",
    description:
      "Contributor-targeted review gap priorities -- priority_score, missing surface kinds, curation_level, and review_state. Distinct from the per-subnet subnet_gaps field and the global gaps ledger. Filter by netuid/curation_level/missing_kinds/review_state, sort with sort/order, and page with limit (1-100)/cursor. An invalid filter/sort/limit/cursor is a GraphQL error, not a silently substituted default. Mirrors GET /api/v1/review/gaps.",
  },
  {
    field: "review_profile_completeness",
    operation: "review-profile-completeness",
    returns: "ReviewProfileCompletenessList!",
    description:
      "Contributor review queue of subnet profile-completeness gaps -- identity, native name, confidence, and promotion signals. Filter by netuid/profile_level/confidence/identity_level/identity_promotion_kinds/native_name_quality, sort with sort/order, and page with limit (1-100)/cursor. An invalid filter/sort/limit/cursor is a GraphQL error, not a silently substituted default. Mirrors GET /api/v1/review/profile-completeness.",
  },
  {
    field: "registry_summary",
    operation: "registry-summary",
    returns: "JSON",
    description:
      "The registry-wide summary: overall subnet count, coverage/curation-level/profile-level counts, recent registry changes, and the most-complete top subnets. A fast orientation for the whole Bittensor application layer. Null when the summary has not been baked in this environment (rather than a GraphQL error). Opaque JSON passed through verbatim, matching the registry_summary MCP/REST shape. Mirrors GET /api/v1/registry/summary.",
  },
  {
    field: "schemas",
    operation: "schemas",
    returns: "JSON",
    description:
      "The registry's captured API-schema index: which subnet surfaces publish a machine-readable OpenAPI/Swagger schema, each schema's hash, and its drift status (new/unchanged/changed). Null when the schema index has not been baked in this environment (rather than a GraphQL error). Opaque JSON passed through verbatim, matching the list_schemas MCP/REST shape. Mirrors GET /api/v1/schemas.",
  },
  {
    field: "source_health",
    operation: "source-health",
    returns: "JSON",
    description:
      "The per-provider source-health rollup: for each provider/source, the candidate-surface count and its live/redirected/dead classification, endpoint and RPC-endpoint counts, verification-result count, and an overall status. Null when the rollup has not been baked in this environment (rather than a GraphQL error). Opaque JSON passed through verbatim, matching the get_source_health MCP/REST shape. Mirrors GET /api/v1/source-health.",
  },
  {
    field: "lineage",
    operation: "lineage",
    returns: "JSON",
    description:
      "The maintainer-approved cross-network subnet lineage: which testnet subnets have graduated to mainnet (mainnet <-> testnet pairs with match evidence), plus any flagged broken links. Null when the lineage has not been baked in this environment (rather than a GraphQL error). Opaque JSON passed through verbatim, matching the get_lineage MCP/REST shape. Mirrors GET /api/v1/lineage.",
  },
  {
    field: "rpc_endpoints",
    operation: "rpc-endpoints",
    returns: "JSON",
    description:
      "The full catalog of monitored Bittensor base-layer RPC endpoints and their status (each endpoint's URL, network, and probe-derived health/latency), with the same live 15-minute cron RPC-pool overlay REST and MCP apply before serving. Filter by kind/layer/netuid/pool_eligible/provider/publication_state/status/known_status, threshold with min_/max_latency_ms and min_/max_score, project with fields, sort with sort/order, and page with limit/cursor. An invalid filter/sort/limit/cursor is a GraphQL error, not a silently substituted default; a cold/absent catalog is likewise a GraphQL error (matching endpoint_pools / rpc_pools). Opaque JSON passed through verbatim, matching the list_rpc_endpoints MCP/REST shape. Mirrors GET /api/v1/rpc/endpoints.",
  },
  {
    field: "changelog",
    operation: "changelog",
    returns: "Changelog",
    description:
      "The latest generated registry changelog: artifact added/modified/removed rows, subnet added/removed/renamed events, and coverage deltas since the previous publish. Resolves to a GraphQL error (not null) when the changelog artifact has not been baked in this environment, matching the REST route's 404 and the get_changelog MCP tool. Mirrors GET /api/v1/changelog.",
  },
  {
    field: "contracts",
    operation: "contracts",
    returns: "Contracts",
    description:
      "The registry's public artifact contract metadata: every baked artifact path, storage tier, schema reference, and consumer notes. Resolves to a GraphQL error (not null) when the contracts artifact has not been baked in this environment, matching the REST route's 404 and the get_contracts MCP tool. Mirrors GET /api/v1/contracts.",
  },
  {
    field: "build",
    operation: "build",
    returns: "BuildSummary!",
    description:
      "The generated build summary: artifact inventory counts and sizes, subnet/provider/surface totals, coverage rollup, and publish metadata. Resolves to a GraphQL error (not null) when the build-summary artifact has not been baked in this environment, matching the REST route's 404 and the get_build MCP tool. Mirrors GET /api/v1/build.",
  },
  {
    field: "self_health",
    operation: "self-health",
    returns: "SelfHealth!",
    description:
      "metagraphed's OWN uptime: the api/site/publish component views with their latest probe state and trailing-90-day daily uptime ratios, plus the rolled-up operational/degraded/outage verdict. Scoped strictly to our own surfaces -- never third-party subnet health (that is the health rollup). Resolves to a GraphQL error (not null) when the self-health artifact has not been baked in this environment, matching the REST route's 404 and the get_self_health MCP tool. Mirrors GET /api/v1/self-health.",
  },
  {
    field: "health_history",
    operation: "health-history",
    returns: "HealthHistory!",
    description:
      "A compact daily operational health snapshot for one UTC date (YYYY-MM-DD): per-surface status/latency plus summary incident counts from the archived health/history tier. Filter by netuid/kind/provider/status/classification, sort with sort/order, and page with limit (1-1000)/cursor. An invalid date/filter/sort/limit/cursor or a missing snapshot is a GraphQL error, not a silently substituted default. Distinct from the live health rollup and health_trends. Mirrors GET /api/v1/health/history/{date}.",
  },
  {
    field: "health",
    operation: "health",
    returns: "GlobalHealth",
    description:
      "Global operational health rollup with per-subnet summaries. Mirrors GET /api/v1/health.",
  },
  {
    field: "opportunity_boards",
    operation: "registry-leaderboards",
    // The artifact keys its boards by NAME ("open-slots"), which are not valid
    // GraphQL field names, so the resolver re-keys the six economic boards
    // into fields -- which is what the `OpportunityBoards` component models.
    reshapes:
      "re-keys the leaderboards record into six named board fields, which RegistryLeaderboardsArtifact does not describe",
    returns: "OpportunityBoards!",
    description:
      "Cross-subnet economic opportunity boards (where to register, what it costs, where the emission and validator headroom are). Each board is a FIELD here, so the route's board selector is the selection set's job. Mirrors GET /api/v1/registry/leaderboards.",
  },
  {
    field: "compare",
    operation: "compare",
    returns: "Compare!",
    description:
      "Cross-subnet comparison: registry structure, live economics, and live health placed side by side for the requested netuids, in requested order. Mirrors GET /api/v1/compare.",
  },
  {
    field: "incidents",
    operation: "incidents",
    returns: "GlobalIncidents!",
    description:
      "Global endpoint-incident ledger over a 7d/30d window; degrades to a schema-stable empty ledger (never a GraphQL error) on a cold/retired health tier. Mirrors GET /api/v1/incidents.",
  },
  {
    field: "global_incidents",
    operation: "incidents",
    returns: "GlobalIncidents!",
    description:
      "The get_global_incidents-aligned name for the same global downtime-incident ledger (#7643): identical 7d/30d window validation, tier fallback, and cold-tier degradation as incidents — a thin alias so MCP tool names and GraphQL fields line up. Distinct from endpoint_incidents (the active endpoint failure/degradation feed, GET /api/v1/endpoint-incidents): this is the historical incident ledger. Returns the typed GlobalIncidents envelope rather than the issue's literal JSON suggestion, matching incidents. Mirrors GET /api/v1/incidents.",
  },
  {
    field: "extrinsics",
    operation: "extrinsics-feed",
    returns: "ExtrinsicList!",
    description:
      "Recent-extrinsic feed (newest first), optionally filtered. Optionally narrow by call_hash, block (exact height), block_start/block_end (inclusive height range), or from/to (observed_at epoch-ms range — String args because epoch-ms exceeds GraphQL Int's 32-bit range, matching account_history) — the same filters GET /api/v1/extrinsics and the list_extrinsics MCP tool accept. Mirrors GET /api/v1/extrinsics.",
  },
  {
    field: "chain_events",
    operation: "chain-events-feed",
    returns: "ChainEventsFeed!",
    description:
      "Paginated mainnet events, newest first, with block, event index, pallet, method, decoded args, phase, and emitting extrinsic index. Filter by pallet, method (event name), exact block or pool_tax_netuid for one subnet’s tax reports. An extrinsic index requires a block. Page with limit (1-200, default 50). Select degraded { reason } to distinguish tier_unavailable or data_rate_limited from a measured page. On measured pages follow next_cursor first, otherwise next_before (exclusive block height), even on empty pages. Invalid filter combinations raise BAD_USER_INPUT. Mirrors GET /api/v1/chain-events. Distinct from the curated account_events and subnet_events streams and the live Subscription.chainEvents firehose.",
  },
  {
    field: "chain_events_stats",
    operation: "chain-events-stats",
    returns: "ChainEventsStats!",
    description:
      "Mainnet event counts by pallet.method for the 100 busiest groups, with total_events and total_groups across all groups, over the most recent N blocks (blocks defaults to 1000 and is clamped to 1-5000). Select degraded { reason } to distinguish tier_unavailable or data_rate_limited from a measured window. The aggregate sibling of chain_events. Mirrors GET /api/v1/chain-events/stats and MCP get_chain_activity.",
  },
  {
    field: "extrinsic",
    // `{hash}` is the published path parameter; the SDL takes `ref`, which
    // accepts a hash OR a composite block_number-extrinsic_index (the
    // description says so). The binding named `{ref}`, a path the document
    // does not contain, so nothing derived and nothing complained.
    operation: "extrinsic-detail",
    returns: "ExtrinsicDetail",
    description:
      "One extrinsic by hash or composite block_number-extrinsic_index ref; extrinsic is null when the ref doesn't resolve (schema-stable, never a GraphQL error). Mirrors GET /api/v1/extrinsics/{hash}.",
  },
  {
    field: "governance_config_changes",
    operation: "governance-config-changes",
    returns: "ExtrinsicList!",
    description:
      "Subtensor's root-origin hyperparameter/network-config change feed (newest first) -- the extrinsics feed fixed to call_module=AdminUtils, so it takes no signer/call_module filter. Same ExtrinsicList shape as extrinsics. Mirrors GET /api/v1/governance/config-changes.",
  },
  {
    field: "blocks",
    operation: "blocks-feed",
    returns: "BlockList!",
    description:
      "Recent-block feed (newest first). Optionally filter by author (SS58), spec_version, block_start/block_end (inclusive block-height range), from/to (observed_at epoch-ms range — String args because epoch-ms exceeds GraphQL Int's 32-bit range, matching account_history), min_extrinsics, and min_events — the same filter set MCP list_blocks and GET /api/v1/blocks accept. Mirrors GET /api/v1/blocks.",
  },
  {
    field: "block",
    operation: "block-detail",
    returns: "BlockDetail",
    description:
      "One block by numeric height or 0x block hash; block is null when the ref doesn't resolve (schema-stable, never a GraphQL error). Mirrors GET /api/v1/blocks/{ref}.",
  },
  {
    field: "block_extrinsics",
    operation: "block-extrinsics",
    returns: "BlockExtrinsics!",
    description:
      "The extrinsics in one block by ref (numeric block_number or 0x hash), in natural read order (extrinsic_index ASC), paginated with limit (1-100, default 50)/offset. Returns block_number:null + extrinsics:[] for an unknown ref or cold store, never a GraphQL error. Mirrors GET /api/v1/blocks/{ref}/extrinsics.",
  },
  {
    field: "block_events",
    operation: "block-events",
    returns: "BlockEvents!",
    description:
      "The decoded, account-attributed chain events in one block by ref, in read order (event_index ASC), paginated with limit (1-1000, default 100)/offset. Returns block_number:null + events:[] for an unknown ref or cold store, never a GraphQL error. Mirrors GET /api/v1/blocks/{ref}/events.",
  },
  {
    field: "block_chain_events",
    // `{ref}` is the published path parameter; this field takes a numeric
    // `block_number`, which its own description states. Same silent skip as
    // `extrinsic`: the binding named a path the document does not contain.
    operation: "block-chain-events",
    returns: "BlockChainEvents!",
    description:
      "Every raw pallet.method event in one block from the Postgres all-events tier (ADR 0013), by numeric block_number, in read order. Distinct from block_events (the curated account-attributed stream); requires the all-events data Worker, so it is a GraphQL error where that tier is unavailable (e.g. preview deploys). Mirrors GET /api/v1/blocks/{ref}/chain-events.",
  },
  {
    field: "blocks_summary",
    operation: "blocks-summary",
    returns: "BlocksSummary!",
    description:
      "Block-production summary over the recent-block window -- counts, inter-block timing, throughput, and author-concentration. Every aggregate is null (never a GraphQL error) when the retired-D1 store is cold. Mirrors GET /api/v1/blocks/summary.",
  },
  {
    field: "runtime",
    operation: "runtime-versions",
    returns: "RuntimeVersionHistory!",
    description:
      "Site-wide runtime spec-version transition timeline: the earliest known block at each distinct spec_version observed (ascending), the current spec_version, and where coverage starts. The empty shape (transition_count 0, current_spec_version null) is schema-stable, never a GraphQL error, when the store has no reading yet. Mirrors GET /api/v1/runtime.",
  },
  {
    field: "runtime_version",
    operation: "runtime-version",
    returns: "RuntimeVersion!",
    description:
      "One runtime spec version on Finney: when it ran and for how long, the reviewed notes with their upstream sources, and every call, event, error, storage item, constant and pallet that differs from the version before it. `version` is null for a spec version that never ran on Finney. Mirrors GET /api/v1/runtime/{spec_version}.",
  },
  {
    field: "validators",
    operation: "global-validators",
    returns: "ValidatorList!",
    description:
      "Network-wide validator/operator leaderboard, grouped by hotkey across every subnet it operates in. Paginate with limit/cursor like providers. Mirrors GET /api/v1/validators.",
  },
  {
    field: "validator",
    operation: "validator-detail",
    returns: "Validator",
    description:
      "One validator's cross-subnet aggregate by hotkey; a hotkey with no validator_permit=1 rows resolves to a schema-stable zeroed aggregate, never null. Mirrors GET /api/v1/validators/{hotkey}.",
  },
  {
    field: "validator_nominators",
    operation: "validator-nominators",
    returns: "NominatorList!",
    description:
      "One validator's nominator leaderboard over a 7d/30d/90d window (default 30d): every coldkey that staked to or unstaked from this hotkey in the window, with its staked/unstaked/net/gross TAO, event count, and last-activity time, ranked by sort (net_staked | gross_staked | last_activity, default net_staked), paginated with limit (1-2000, default 20)/offset. An unsupported window/sort or an out-of-range limit/offset is a GraphQL error, not a silently substituted default; a hotkey with no nominators resolves to a schema-stable empty list, never null and never a GraphQL error. Mirrors GET /api/v1/validators/{hotkey}/nominators.",
  },
  {
    field: "validator_history",
    operation: "validator-history",
    returns: "ValidatorHistory!",
    description:
      "One validator's cross-subnet staked-over-time history: one point per day (window: 7d/30d/90d/1y/all, default 30d), summed across every subnet it validates in, plus a rewards-per-1000-TAO rate. A hotkey with no matching neuron_daily rows resolves to a schema-stable empty-points card, never null. Mirrors GET /api/v1/validators/{hotkey}/history.",
  },
  {
    field: "subnet_wallets",
    operation: "subnet-wallets",
    returns: "SubnetWallets!",
    description:
      "A subnet's owner keys and the wallets it has declared, each with its sources. attribution_search says whether anyone has looked; without it an empty list is not a finding. Mirrors GET /api/v1/subnets/{netuid}/wallets.",
  },
  {
    field: "subnet_baskets",
    operation: "subnet-baskets",
    returns: "SubnetBaskets!",
    description:
      "Basket funds holding or targeting one subnet at a finalized block. Amounts are exact rao and atomic strings. Counts are null when no complete capture can be read. Mirrors GET /api/v1/subnets/{netuid}/baskets.",
  },
  {
    field: "basket_returns",
    operation: "chain-basket-returns",
    returns: "BasketReturns!",
    description:
      "Every basket fund's return over one shared period: a fixed window, or a custom block_start with an optional block_end. A fund without both ends is unranked. Mirrors GET /api/v1/chain/baskets/returns.",
  },
  {
    field: "basket_coverage",
    operation: "chain-basket-coverage",
    returns: "BasketCoverage!",
    description:
      "How far the basket samples reach, their gaps and each current fund's first sample. Mirrors GET /api/v1/chain/baskets/coverage.",
  },
  {
    field: "validator_basket_history",
    operation: "validator-basket-history",
    returns: "ValidatorBasketHistory!",
    description:
      "One validator's basket samples and period returns, with the coverage and gaps behind them. block_start, with an optional block_end, adds a custom period. Mirrors GET /api/v1/validators/{hotkey}/basket/history.",
  },
  {
    field: "subnet_insider_score",
    operation: "subnet-insider-score",
    returns: "SubnetInsiderScore!",
    description:
      "A subnet's insider score with each factor's measured value. The score is null with withheld_reason when too little could be measured. Mirrors GET /api/v1/subnets/{netuid}/insider-score.",
  },
  {
    field: "subnet_insider_score_history",
    operation: "subnet-insider-score-history",
    returns: "SubnetInsiderScoreHistory!",
    description:
      "One subnet's insider score by UTC day, oldest first. captured_from and window_truncated state how much of the window was recorded. Mirrors GET /api/v1/subnets/{netuid}/insider-score/history.",
  },
  {
    field: "chain_insider_scores",
    operation: "chain-insider-scores",
    returns: "ChainInsiderScores!",
    description:
      "Every subnet's insider score on the newest recorded day. Subnets with a withheld score are listed unranked. Mirrors GET /api/v1/chain/insider-scores.",
  },
  {
    field: "subnet_insider_signals",
    operation: "subnet-insider-signals",
    returns: "SubnetInsiderSignals!",
    description:
      "The measured signals behind a subnet's insider score, with evidence, basis and coverage. missing says why a value is null. Mirrors GET /api/v1/subnets/{netuid}/insider-signals.",
  },
  {
    field: "chain_concentration_subnets",
    operation: "chain-concentration-subnets",
    returns: "ChainConcentrationSubnets!",
    description:
      "Subnets ranked by how widely emission or voting weight is spread. Without order each sort key runs widest first. A limit above the maximum is clamped. Mirrors GET /api/v1/chain/concentration/subnets.",
  },
  {
    field: "crowdloans",
    operation: "crowdloans",
    returns: "Crowdloans!",
    description:
      "Every live crowdloan and its terms, read from chain storage at request time. crowdloan_count is null when the chain could not be read. Mirrors GET /api/v1/crowdloans.",
  },
  {
    field: "crowdloan",
    operation: "crowdloan-detail",
    returns: "CrowdloanDetail!",
    description:
      "One crowdloan's live state. exists is false for a confirmed absent id and null when the chain could not be read. Mirrors GET /api/v1/crowdloans/{crowdloan_id}.",
  },
  {
    field: "networks",
    operation: "network-capabilities",
    returns: "NetworkCapabilities!",
    description:
      "The addressable networks and the route families each one serves, partly serves or does not serve. Mirrors GET /api/v1/networks.",
  },
  {
    field: "subnet_surfaces",
    operation: "subnet-surfaces",
    returns: "SubnetSurfaceList!",
    description:
      "One subnet's curated surfaces with the REST route's filters, sorting and paging. total counts the matches and next_cursor is null on the last page. Mirrors GET /api/v1/subnets/{netuid}/surfaces.",
  },
  {
    field: "subnet_agent_catalog",
    operation: "agent-catalog-subnet",
    returns: "AgentCatalogSubnet",
    description:
      "One subnet's callable services with authentication, schema, fixture, example calls and live health. Null when the subnet has no catalog. Mirrors GET /api/v1/agent-catalog/{netuid}.",
  },
  {
    field: "feed",
    operation: "feed-registry",
    returns: "JSON!",
    description:
      "What changed, newest first: { kind, netuid, filters, returned, items }, each item with id, url, title, summary, timestamp and tags. kind selects registry (the default), incidents, gaps, upgrades, or subnet with a netuid. Mirrors GET /api/v1/feeds/registry.",
  },
  {
    field: "semantic_search",
    operation: "search-semantic",
    returns: "SemanticSearch!",
    description:
      "Rank subnets, surfaces and providers by meaning. Spends the same allowance as the REST route, and is a GraphQL error where the AI layer is off. Mirrors GET /api/v1/search/semantic.",
  },
  {
    field: "validator_baskets",
    operation: "chain-baskets",
    returns: "ValidatorBaskets!",
    description:
      "Every validator's Root basket fund at the newest completed capture (#13163): shares, spot/realizable NAV in rao, deposit/redemption watermarks and Q64.64 pricing marks as canonical decimal strings, largest spot NAV first, with the capture's finalized block, runtime era and acceptance stamp. Until the capture lane has completed a capture -- or where no capture store is bound -- this resolves to the schema-stable decline: capture NULL with fund_count NULL and an empty baskets array; with a capture present, fund_count 0 would be a real measurement, because a completed capture is a verified complete enumeration of every fund. Mirrors GET /api/v1/chain/baskets.",
  },
  {
    field: "gamma_deposits",
    operation: "gamma-deposits",
    returns: "GammaDeposits!",
    description:
      "The chain's Gamma deposit state (#13164): each deposit's owning account and hotkey, subnet, balance (u64 atomic units as a decimal string), authorized spender, daily spend cap and closed-at block with its capture stamp, largest balance first and store-capped. Until a GammaDeposits capture is observed, the state holds no rows and this resolves to the schema-stable decline -- an empty deposits array with deposit_count NULL, never 0, because an empty list is not a measured deposit-free chain. Mirrors GET /api/v1/gamma/deposits.",
  },
  {
    field: "gamma_spends",
    operation: "gamma-spends",
    returns: "GammaSpends!",
    description:
      "The chain's gamma spend totals (SubtensorModule.GammaSpent): what each hotkey has spent at each service on each subnet, in u64 atomic units (10^9 gamma to the US dollar) as decimal strings, largest first and capped at 1,024 rows, with how many totals the chain holds and their exact sum, at the block the gamma capture last read the map whole. Each spend itself is a GammaSpent event, served by an account's events route. Until the capture has observed the map, the response is the schema-stable decline: observed_block, spend_count and total_amount null over an empty list. After it, an empty list and a 0 count are measurements. Mirrors GET /api/v1/gamma/spends.",
  },
  {
    field: "accounts",
    operation: "accounts-list",
    returns: "AccountList!",
    description:
      "Site-wide accounts leaderboard -- every currently-registered hotkey, aggregated cross-subnet from the current neurons snapshot. Mirrors GET /api/v1/accounts.",
  },
  {
    field: "account",
    operation: "account-summary",
    returns: "AccountSummary",
    description:
      "One account's cross-subnet event-history summary by ss58 address; an address with no matching account_events rows resolves to a schema-stable zero summary, never null. Mirrors GET /api/v1/accounts/{ss58}.",
  },
  {
    field: "account_prometheus",
    operation: "account-prometheus",
    returns: "AccountPrometheus!",
    description:
      "One account's Prometheus telemetry-serving footprint across subnets over a 7d/30d/90d window (default 30d) -- which subnets it announces a Prometheus endpoint on, how often, first/last announcement times, and an HHI concentration of where that activity is focused. An address with no matching announcements resolves to a schema-stable zeroed footprint, never null. Mirrors GET /api/v1/accounts/{ss58}/prometheus.",
  },
  {
    field: "account_registrations",
    operation: "account-registrations",
    returns: "AccountRegistrations!",
    description:
      "One account's per-subnet registration footprint over a 7d/30d/90d window (default 30d): NeuronRegistered count and first/last timestamps per subnet, an HHI concentration of where its registration activity is focused, and the dominant subnet; an address with no registrations in the window resolves to a schema-stable zeroed card, never null. Mirrors GET /api/v1/accounts/{ss58}/registrations.",
  },
  {
    field: "account_deregistrations",
    operation: "account-deregistrations",
    returns: "AccountDeregistrations!",
    description:
      "One account's per-subnet deregistration footprint over a 7d/30d/90d window (default 30d) -- the slots where this hotkey was the PREVIOUS holder, DERIVED from UID reuse (#9307): eviction count and first/last timestamps per subnet, an HHI concentration of where its deregistration activity is focused, and the dominant subnet. An address with no evictions resolves to a schema-stable zeroed card, never null; the 90d window is not precomputed, so it carries a degraded block instead of a confident zero. Mirrors GET /api/v1/accounts/{ss58}/deregistrations.",
  },
  {
    field: "account_stake_flow",
    operation: "account-stake-flow",
    returns: "AccountStakeFlow!",
    description:
      "One account's StakeAdded/StakeRemoved flow per subnet over a 7d/30d/90d window (default 30d) -- net + gross flow, a direction label (accumulating/exiting/churning/idle), and an HHI concentration of where its flow is focused. direction narrows to inflow (in) or outflow (out) only; all (default) reports both sides. An address with no flow in the window resolves to a schema-stable zeroed card, never null. Mirrors GET /api/v1/accounts/{ss58}/stake-flow.",
  },
  {
    field: "account_position_history",
    operation: "account-subnet-position-history",
    returns: "AccountPositionHistory!",
    description:
      "One account's per-subnet position (uid/role/active plus stake/emission/rank/trust/incentive/dividends/yield) day-by-day over a 7d/30d/90d/1y/all window (default 30d), newest first, one point per neuron_daily snapshot. An account with no rows for the subnet in the window resolves to a schema-stable empty-points card, never null. Mirrors GET /api/v1/accounts/{ss58}/subnets/{netuid}/history.",
  },
  {
    field: "account_portfolio",
    operation: "account-portfolio",
    returns: "AccountPortfolio!",
    description:
      "An address's pool-backed holdings, with Root principal and subnet alpha grouped across hotkeys, and its registered neuron memberships in netuid/uid order. The holdings carry their own capture time and subnet price coverage. An address can hold stake without any registered memberships. Mirrors GET /api/v1/accounts/{ss58}/portfolio.",
  },
  {
    field: "account_positions",
    operation: "account-positions",
    returns: "AccountPositions!",
    description:
      ACCOUNT_POSITIONS_DESCRIPTION +
      " Mirrors GET /api/v1/accounts/{ss58}/positions.",
  },
  {
    field: "account_subnets",
    operation: "account-subnets",
    returns: "AccountSubnets!",
    description:
      "One account's live cross-subnet footprint: every subnet where the hotkey is currently registered as a neuron, each with its netuid, uid, stake, validator-permit and active flag, plus a subnet_count. The registration snapshot only (netuid/uid/stake/permit/active) -- account_portfolio is the richer economics view over the same neurons. An unregistered or never-seen address resolves to a schema-stable empty footprint (subnet_count 0, subnets []), never null. Mirrors GET /api/v1/accounts/{ss58}/subnets.",
  },
  {
    field: "account_serving",
    operation: "account-serving",
    returns: "AccountServing!",
    description:
      "One account's per-subnet axon-serving footprint over a 7d/30d/90d window (default 30d): AxonServed announcement count and first/last timestamps per subnet, an HHI concentration of where its serving activity is focused, and the dominant subnet; an address with no announcements in the window resolves to a schema-stable zeroed card, never null. Mirrors GET /api/v1/accounts/{ss58}/serving.",
  },
  {
    field: "account_axon_removals",
    operation: "account-axon-removals",
    returns: "AccountAxonRemovals!",
    description:
      "One account's per-subnet axon-removal footprint over a 7d/30d/90d window (default 30d): AxonInfoRemoved count and first/last timestamps per subnet, an HHI concentration of where its teardown activity is focused, and the dominant subnet; an address with no removals in the window resolves to a schema-stable zeroed card, never null. Mirrors GET /api/v1/accounts/{ss58}/axon-removals.",
  },
  {
    field: "account_stake_moves",
    operation: "account-stake-moves",
    returns: "AccountStakeMoves!",
    description:
      "One account's per-subnet StakeMoved footprint over a 7d/30d/90d window (default 30d): movement count, first/last timestamps, and the alpha price (TAO) at its most recent move per subnet, an HHI concentration of where its re-delegation churn is focused, and the dominant subnet; an address with no moves in the window resolves to a schema-stable zeroed card, never null. Mirrors GET /api/v1/accounts/{ss58}/stake-moves.",
  },
  {
    field: "account_weight_setters",
    operation: "account-weight-setters",
    returns: "AccountWeightSetters!",
    description:
      "One account's (validator hotkey's) WeightsSet weight-setting footprint per subnet over a 7d/30d window (default 7d): each subnet's weight-set count with the first/last WeightsSet timestamps, plus account totals, an HHI concentration of where its weight-setting activity is focused, and the dominant subnet. An address with no weight-sets in the window resolves to a schema-stable zeroed card, never null. Mirrors GET /api/v1/accounts/{ss58}/weight-setters.",
  },
  {
    field: "account_entities",
    operation: "account-entities",
    returns: "AccountEntities!",
    description:
      "One coldkey's community-contributed entity labels (exchange/foundation/operator/other) plus every subnet-ownership tie it has via the chain_events SubnetOwnerChanged stream (either side of an automatic conviction-contest transfer). Only tracks automatic SubnetOwnerChanged transfers, not genesis ownership -- a coldkey that has held a subnet since registration and never lost it to a challenger will not appear in ownership_ties. An address with no labels or ties resolves to a schema-stable empty card, never null. Mirrors GET /api/v1/accounts/{ss58}/entities.",
  },
  {
    field: "account_identity",
    operation: "account-identity",
    returns: "AccountIdentity!",
    description:
      "One account's on-chain identity (its latest set_identity values, sanitized at serve time). has_identity is false with every field null for an account that never set one -- the common case, so this is a schema-stable card, never null and never a GraphQL error. Mirrors GET /api/v1/accounts/{ss58}/identity.",
  },
  {
    field: "account_identity_history",
    operation: "account-identity-history",
    returns: "AccountIdentityHistory!",
    description:
      "One account's on-chain identity change history, newest first -- an append-only diff-tracking timeline (name/url/github/image/discord/description/additional plus a stable hash per entry). Page with limit/offset or cursor (opaque keyset from a prior response's next_cursor). An address with no identity-history rows resolves to a schema-stable empty timeline, never null. Mirrors GET /api/v1/accounts/{ss58}/identity-history.",
  },
  {
    field: "account_counterparties",
    operation: "account-counterparties",
    returns: "AccountCounterparties!",
    description:
      "Rank who one account transacts native TAO with, by total transfer volume, from the Balances.Transfer feed: per counterparty the sent/received/net TAO, transfer count, and last block, plus scan totals. Pass counterparty=<ss58> (must differ from ss58) to drill into a single relationship instead -- its fund-flow totals plus direction-aware transfer evidence under relationship, newest first. limit caps the ranked list (default 20) or the relationship's transfer evidence (default 50); 1-100. An address with no transfers resolves to a schema-stable zero card, never null. Mirrors GET /api/v1/accounts/{ss58}/counterparties.",
  },
  {
    field: "account_transfers",
    operation: "account-transfers",
    returns: "AccountTransfers!",
    description:
      "One account's native-TAO transfer feed from the Balances.Transfer event stream, newest first -- each event's block/index, from/to, amount_tao, a direction relative to the queried address (sent = it paid, received = it was paid), and observed_at. direction narrows to sent | received only (default both); block_start/block_end bound the block-height range; page with limit/offset or cursor (opaque keyset from a prior response's next_cursor). An address with no transfers resolves to a schema-stable empty feed, never null. Mirrors GET /api/v1/accounts/{ss58}/transfers.",
  },
  {
    field: "account_extrinsics",
    operation: "account-extrinsics",
    returns: "AccountExtrinsics!",
    description:
      "One account's signed-extrinsic feed, newest first -- the extrinsics whose signer is this address (matched by signer only, not the hotkey/coldkey union account_events uses), each carrying its block/index, hash, call_module/call_function, decoded call_args, success flag, fee and tip. block_start/block_end bound the block-height range; page with limit/offset or cursor (opaque keyset from a prior response's next_cursor). extrinsic_count is the page count, not a grand total. An address that signed nothing resolves to a schema-stable empty feed, never null. Mirrors GET /api/v1/accounts/{ss58}/extrinsics.",
  },
  {
    field: "account_events",
    operation: "account-events",
    returns: "AccountEvents!",
    description:
      "One account's first-party chain-event feed, newest first -- every event where this address is the hotkey OR coldkey (the union account_extrinsics does not use), each carrying its block/event index, event_kind, hotkey/coldkey, netuid/uid, amount_tao/alpha_amount, extrinsic_index and observed_at. kind filters to one event kind (e.g. StakeAdded, NeuronRegistered, AxonServed, StakeMoved); netuid scopes to one subnet; block_start/block_end bound the block-height range; page with limit/offset or cursor (opaque keyset from a prior response's next_cursor). event_count is the page count, not a grand total. An address with no matching events resolves to a schema-stable empty feed, never null. Mirrors GET /api/v1/accounts/{ss58}/events.",
  },
  {
    field: "account_history",
    operation: "account-history",
    returns: "AccountHistory!",
    description:
      "One account's durable per-day activity series from the hotkey-keyed account_events_daily rollup, newest day first -- each day's netuid, event_count, event_kinds, and first/last block. netuid filters to one subnet; from/to are YYYY-MM-DD bounds; page with limit/offset or cursor (opaque keyset from a prior response's next_cursor). day_count is the page count, not a grand total. Note: the rollup is hotkey-attributed only -- a coldkey-only address returns zero days even when account_events shows activity. An address with no matching days resolves to a schema-stable empty series, never null. Mirrors GET /api/v1/accounts/{ss58}/history.",
  },
  {
    field: "economics_trends",
    operation: "economics-trends",
    returns: "EconomicsTrends!",
    description:
      "Network-wide economics time series, aggregated per UTC day across all subnets; day_count is 0 and days is empty on a cold rollup, never null. Mirrors GET /api/v1/economics/trends. " +
      MEAN_LEGACY_EMISSION_SHARE_DESCRIPTION,
  },
  {
    field: "subnet_owner_cut",
    operation: "subnet-owner-cut",
    returns: "SubnetOwnerCut!",
    description:
      "Estimate the current owner share over a nominal block count. Observed stake movements can include principal. Historical credits and profit remain unknown. The two hyphenated disposition buckets use underscores here. Mirrors GET /api/v1/subnets/{netuid}/owner-cut.",
  },
  {
    field: "subnet_revenue",
    operation: "subnet-revenue",
    returns: "SubnetRevenueCard!",
    description:
      "One subnet's external revenue against the TAO the network emits to it. ALWAYS read provenance and verification.verified: only chain-verified and probe-derived figures reach the headline, and revenue_usd/coverage_ratio/subsidy_multiple are NULL whenever revenue is unobserved -- the normal case, true of 127 of 129 subnets. NULL MEANS NOT OBSERVED, NEVER ZERO: rendering an unmeasured subnet as '0% covered' is a false claim about it. A declared surface that did not reach the headline is still reported in sources, with excluded_reason saying why. Never errors for a subnet with no revenue data. Mirrors GET /api/v1/subnets/{netuid}/revenue Takes ?window=1d|7d|30d (default 1d): a surface contributes only when the window is a whole number of its declared grain's periods, so a monthly figure needs 30d and is invisible at 1d.",
  },
  {
    field: "chain_revenue_coverage",
    operation: "chain-revenue-coverage",
    returns: "ChainRevenueCoverage!",
    description:
      "Every subnet's revenue coverage in one response. Subnets with no observed revenue are INCLUDED with null ratios rather than dropped, because omitting them would make the covered set look like the whole network -- observed_count against subnet_count is the honest headline. Mirrors GET /api/v1/chain/revenue-coverage Takes ?window=1d|7d|30d (default 1d): a surface contributes only when the window is a whole number of its declared grain's periods, so a monthly figure needs 30d and is invisible at 1d.",
  },
  {
    field: "emission_pipeline",
    operation: "emission-pipeline",
    returns: "EmissionPipeline!",
    description:
      "The Finney emission pipeline decomposed per subnet at the block the economics capture was pinned to: each subnet's stage-1 price share, its gate input (equal to price share from block 9729426) and Hill-gated share, its final share of block emission, and the split of its TAO intake between pool injection (tao_in_emission) and chain buys (excess_tao). netuid narrows the per-subnet rows only -- aggregate and verification stay network-wide, since a one-subnet slice of a network identity cannot be verified. ALWAYS read verification.verified: false means a verification check failed on these exact rows and the response is not defensible. field_sources labels every field measured or reconstructed. A capture with no chain_state is an EMISSION_PIPELINE_UNAVAILABLE error, never a partial body. Mirrors GET /api/v1/chain/emission-pipeline.",
  },
  {
    field: "registry_leaderboards",
    operation: "registry-leaderboards",
    returns: "RegistryLeaderboards!",
    description:
      "Registry leaderboards: the operational boards (healthiest, fastest-rpc, most-complete, most-enriched, fastest-growing, most-reliable) and the economic-opportunity boards (open-slots, cheapest-registration, highest-emission, validator-headroom, biggest-alpha-gain-1d, biggest-alpha-gain-7d), composed live from the registry profiles projection plus store health/rpc/growth/reliability rows and the economics tier. Pass board to return just that board (default: every board); limit caps each board's entries (default 20, max 100). An unknown board is a BAD_USER_INPUT error, matching REST's invalid_query 400. Mirrors GET /api/v1/registry/leaderboards.",
  },
  {
    field: "subnet_movers",
    operation: "subnet-movers",
    returns: "SubnetMovers!",
    description:
      "Cross-subnet momentum leaderboard: every subnet ranked by its stake/emission/validator change between a window's start and end snapshots; movers is empty on a cold or single-snapshot store, never null. Mirrors GET /api/v1/subnets/movers.",
  },
  {
    field: "chain_turnover",
    operation: "chain-turnover",
    returns: "ChainTurnover!",
    description:
      "Validator turnover over 7d, 30d (default) or 90d between neuron_daily snapshots. Subnets rank by validators entered plus exited, then by netuid. Page with limit and offset. Advance by the number returned until reaching subnet_count. Restart if snapshot dates change. The network rollup and stability distribution cover the whole ranking. A cold or single-snapshot store returns comparable=false and an empty list. Mirrors GET /api/v1/chain/turnover.",
  },
  {
    field: "chain_identity_history",
    operation: "chain-identity-history",
    returns: "ChainIdentityHistory!",
    description:
      "Network-wide identity-change feed: the most-recent SubnetIdentitiesV3 changes across every subnet (each entry carries its netuid), newest first, capped by limit; a cold/absent store resolves to a schema-stable empty feed (count 0), never null. Mirrors GET /api/v1/chain/identity-history.",
  },
  {
    field: "chain_weights",
    operation: "chain-weights",
    returns: "ChainWeights!",
    description:
      "Network-wide validator weight-setting activity leaderboard over a 7d/30d window (default 7d): subnets ranked by WeightsSet events with each's distinct-setter count and sets-per-setter update intensity, plus a network rollup and the per-subnet intensity spread, summed live from the account_events stream. Mirrors GET /api/v1/chain/weights.",
  },
  {
    field: "chain_serving",
    operation: "chain-serving",
    returns: "ChainServing!",
    description:
      "Network-wide axon-serving announcement leaderboard over a 7d/30d window (default 7d): subnets ranked by AxonServed announcements with each's distinct-server count and announcements-per-server re-announcement intensity, plus a network rollup and the per-subnet intensity spread, summed live from the account_events stream. The network-wide counterpart of subnet_serving. limit caps the leaderboard (default 20, max 100). A cold store yields a schema-stable zeroed card, never a GraphQL error. Mirrors GET /api/v1/chain/serving.",
  },
  {
    field: "chain_calls",
    operation: "chain-calls",
    returns: "ChainCalls!",
    description:
      "Extrinsic call-mix breakdown over a 7d/30d window (default 7d): the extrinsic count and share per call_module, or per call_module+call_function when group_by is module_function (default module), optionally scoped to a single call_module, ranked by count (limit default 50, max 100). Computed live from the extrinsics tier; a cold store yields a schema-stable empty breakdown, never a GraphQL error. Mirrors GET /api/v1/chain/calls.",
  },
  {
    field: "chain_prometheus",
    operation: "chain-prometheus",
    returns: "ChainPrometheus!",
    description:
      "Network-wide Prometheus telemetry-endpoint announcement leaderboard over a 7d/30d window (default 7d): subnets ranked by PrometheusServed announcements with each's distinct-exporter count and announcements-per-exporter re-announcement intensity, plus a network rollup and the per-subnet intensity spread, summed live from the account_events stream. The telemetry-endpoint companion to chain_serving's axon endpoints -- which subnets run observability infrastructure. limit caps the leaderboard (default 20, max 100). A cold store yields a schema-stable zeroed card, never a GraphQL error. Mirrors GET /api/v1/chain/prometheus.",
  },
  {
    field: "deregistration_ranking",
    operation: "deregistration-ranking",
    returns: "DeregistrationRanking!",
    description:
      "Pruning order at the captured block. Immune subnets have no rank. The first candidate can change before a registration occurs. Mirrors GET /api/v1/chain/deregistration-ranking.",
  },
  {
    field: "subnet_deregistration_ranking_history",
    operation: "subnet-deregistration-ranking-history",
    returns: "DeregistrationRankingHistory!",
    description:
      "Daily pruning rank reconstructed from the network at each pinned block. Use next_before as before to page back across registrations. Check registered_at_block for a new registration and repeats_previous_observation for carried readings. A null point_count means unavailable. Mirrors GET /api/v1/subnets/{netuid}/deregistration-ranking/history.",
  },
  {
    field: "chain_tokenomics",
    operation: "chain-tokenomics",
    returns: "ChainTokenomics!",
    description:
      "TAO issuance, reserves, emission and halving thresholds at one block. tao_removal includes previous-block burn and recycling in rao and the signed issuance difference frozen at migration. The earliest halving date assumes the current rate. Mirrors GET /api/v1/chain/tokenomics.",
  },
  {
    field: "chain_deregistrations",
    operation: "chain-deregistrations",
    returns: "ChainDeregistrations!",
    description:
      "Network-wide neuron-deregistration leaderboard over a 7d/30d window (default 7d): subnets ranked by deregistration events with each's distinct-hotkey count and deregistrations-per-hotkey churn intensity, plus a network rollup and the per-subnet intensity spread, DERIVED from UID reuse in the NeuronRegistered stream by a scheduled projection -- NeuronDeregistered has never been emitted by the runtime (#9307). The network-wide, exit-side counterpart of subnet_deregistrations -- where neurons are being pushed out. limit caps the leaderboard (default 20, max 100). A window nothing derived carries a degraded block rather than a confident zero. Mirrors GET /api/v1/chain/deregistrations.",
  },
  {
    field: "chain_registrations",
    operation: "chain-registrations",
    returns: "ChainRegistrations!",
    description:
      "Network-wide neuron-registration leaderboard over a 7d/30d window (default 7d): subnets ranked by NeuronRegistered events with each's distinct-hotkey count and registrations-per-registrant re-registration intensity, plus a network rollup and the per-subnet intensity spread, summed live from the account_events stream. The network-wide, entry-side counterpart of subnet_registrations -- where neurons are joining. limit caps the leaderboard (default 20, max 100). A cold store yields a schema-stable zeroed card, never a GraphQL error. Mirrors GET /api/v1/chain/registrations.",
  },
  {
    field: "chain_fees",
    operation: "chain-fees",
    returns: "ChainFees!",
    description:
      "Per-UTC-day network fee/tip series over a 7d/30d window (default 7d): each day's extrinsic count and total/avg/median fee + tip in TAO, plus the top fee-paying signers (limit default 25, max 100), optionally scoped to a single call_module. Computed live from the extrinsics tier; a cold store yields a schema-stable empty series, never a GraphQL error. Mirrors GET /api/v1/chain/fees.",
  },
  {
    field: "chain_activity",
    operation: "chain-activity",
    returns: "ChainActivity!",
    description:
      "Per-UTC-day network activity series over a 7d/30d window (default 7d): each UTC day's block count, extrinsic count (with its successful-extrinsic count and success rate), on-chain event count, and distinct signer count, newest day first. Computed live from the extrinsics/blocks tiers; a cold store yields a schema-stable empty series, never a GraphQL error. Mirrors GET /api/v1/chain/activity.",
  },
  {
    field: "chain_axon_removals",
    operation: "chain-axon-removals",
    returns: "ChainAxonRemovals!",
    description:
      "Network-wide axon-removal (teardown) leaderboard over a 7d/30d window (default 7d): subnets ranked by AxonInfoRemoved events with each's distinct-remover count and removals-per-remover teardown intensity, plus a network rollup and the per-subnet intensity spread, summed live from the account_events stream. The teardown counterpart of chain_serving's announcements -- where neurons are tearing endpoints down. limit caps the leaderboard (default 20, max 100). A cold store yields a schema-stable zeroed card, never a GraphQL error. Mirrors GET /api/v1/chain/axon-removals.",
  },
  {
    field: "chain_weight_setters",
    operation: "chain-weight-setters",
    returns: "ChainWeightSetters!",
    description:
      "Network-wide weight-setter leaderboard over a 7d/30d window (default 7d): the individual validators driving consensus network-wide, each with its total WeightsSet count, share of the network total, and first/last set times, ranked by activity. The setter-level drill-in behind chain_weights. Mirrors GET /api/v1/chain/weights/setters.",
  },
  {
    field: "chain_signers",
    operation: "chain-signers",
    returns: "ChainSigners!",
    description:
      "Most-active signer leaderboard over a 7d/30d window (default 7d): the accounts submitting the most extrinsics, each with its extrinsic count, total fees and tips paid in TAO, and last-seen block. Rank by tx_count (default) or total_fee_tao, optionally scoped to a single call_module pallet (limit default 50, max 100). Computed live from the extrinsics tier; a cold store yields a schema-stable empty leaderboard, never a GraphQL error. Mirrors GET /api/v1/chain/signers.",
  },
  {
    field: "health_trends",
    operation: "health-trends-bulk",
    returns: "HealthTrends!",
    description:
      "Compact all-subnet 7d/30d daily uptime + latency trend matrix from the live health-probe history (probed every ~15 minutes); a cold store still returns both windows, schema-stable and zeroed, never a GraphQL error. Mirrors GET /api/v1/health/trends.",
  },
  {
    field: "rpc_usage",
    operation: "rpc-usage",
    returns: "RpcUsage!",
    description:
      "RPC reverse-proxy usage analytics over a 7d/30d window (default 7d): total request volume, error + failover rates, cache-hit rate, latency p50/p95/avg, the per-endpoint and per-network request distribution, and bounded time buckets (1h for 7d, 6h for 30d). Counts are summed across two disjoint stores -- Workers Analytics Engine for live traffic, the R2 lakehouse for history -- and coverage reports the span each contributed plus any gap between them. p50/p95 are measured only over the Analytics Engine span (coverage.latency_percentiles) and are null where nothing measured them; the lakehouse has no percentile function. A cold store yields a schema-stable zeroed card, never a GraphQL error. Mirrors GET /api/v1/rpc/usage.",
  },
  {
    field: "chain_performance",
    operation: "chain-performance",
    returns: "ChainPerformance!",
    description:
      "Network-wide reward-distribution & score-spread card across every subnet's neurons: incentive/dividends concentration (who actually captures rewards network-wide) plus the trust/consensus/validator_trust score spread. Current snapshot only (no window/params). Every metric block is null (never a GraphQL error) on a cold store. The network analog of subnet_performance. Mirrors GET /api/v1/chain/performance.",
  },
  {
    field: "chain_yield",
    operation: "chain-yield",
    returns: "ChainYield!",
    description:
      "Network-wide emission-yield (return rate) aggregated across every subnet's neurons -- the aggregate network return, the same split by validator vs miner role, and the distribution of the per-neuron return rate. Every aggregate is null (never a GraphQL error) on a cold store. Mirrors GET /api/v1/chain/yield.",
  },
  {
    field: "chain_concentration",
    operation: "chain-concentration",
    returns: "ChainConcentration!",
    description:
      NETWORK_CONCENTRATION_DESCRIPTION +
      " Mirrors GET /api/v1/chain/concentration.",
  },
  {
    field: "chain_alpha_volume",
    operation: "chain-alpha-volume",
    returns: "ChainAlphaVolume!",
    description:
      "Network-wide rolling 24h buy/sell alpha-volume leaderboard: every subnet with StakeAdded (buy) or StakeRemoved (sell) volume in the last 24h ranked by total_volume_tao, each carrying its full buy/sell/total volume + sentiment scorecard (vol_mcap_ratio always null here -- no per-subnet market-cap input at the network level), plus a network rollup with its own net/gross sentiment reading and the per-subnet total-volume spread, summed live from the account_events stream. Fixed 24h window (no window arg); limit caps the leaderboard (default 20, max 100). A cold store yields a schema-stable zeroed card, never a GraphQL error. Mirrors GET /api/v1/chain/alpha-volume.",
  },
  {
    field: "chain_idle_stake",
    operation: "chain-idle-stake",
    returns: "ChainIdleStake!",
    description:
      NETWORK_IDLE_STAKE_DESCRIPTION + " Mirrors GET /api/v1/chain/idle-stake.",
  },
  {
    field: "chain_stake_flow",
    operation: "chain-stake-flow",
    returns: "ChainStakeFlow!",
    description:
      "Network-wide cross-subnet capital-flow leaderboard over a 7d/30d window (default 7d): subnets ranked by net StakeAdded minus StakeRemoved TAO with staked/unstaked/gross totals and an inflow/outflow/balanced direction label, plus a network rollup and the per-subnet net-flow spread, summed live from the account_events stream. limit caps the leaderboard (default 20, max 100). A cold store yields a schema-stable zeroed card, never a GraphQL error. Mirrors GET /api/v1/chain/stake-flow.",
  },
  {
    field: "chain_stake_moves",
    operation: "chain-stake-moves",
    returns: "ChainStakeMoves!",
    description:
      "Network-wide stake-movement (re-delegation) leaderboard over a 7d/30d window (default 7d): subnets ranked by StakeMoved events with each's distinct-mover count and movements-per-mover intensity, plus a network rollup and the per-subnet intensity spread, summed live from the account_events stream. StakeMoved relocates stake between hotkeys/subnets without unstaking -- re-delegation churn, not net capital flow. limit caps the leaderboard (default 20, max 100). A cold store yields a schema-stable zeroed card, never a GraphQL error. Mirrors GET /api/v1/chain/stake-moves.",
  },
  {
    field: "chain_stake_transfers",
    operation: "chain-stake-transfers",
    returns: "ChainStakeTransfers!",
    description:
      "Network-wide stake-transfer (between-coldkeys) leaderboard over a 7d/30d window (default 7d): subnets ranked by StakeTransferred events with each's distinct-sender count and transfers-per-sender intensity, plus a network rollup and the per-subnet intensity spread, summed live from the account_events stream. StakeTransferred relocates ownership on the same hotkey -- not net capital or re-delegation churn. limit caps the leaderboard (default 20, max 100). A cold store yields a schema-stable zeroed card, never a GraphQL error. Mirrors GET /api/v1/chain/stake-transfers.",
  },
  {
    field: "chain_transfer_pairs",
    operation: "chain-transfer-pairs",
    returns: "ChainTransferPairs!",
    description:
      "Network-wide directed native-TAO transfer-corridor leaderboard over a 7d/30d window (default 7d): top sender->receiver pairs ranked by volume (default) or transfer count, each with volume, count, and last block/time, plus a network rollup (total volume, transfer count, unique corridors, top-corridor share). Self-transfers and malformed rows are excluded. limit caps the corridors (default 25, max 100). A cold store yields a schema-stable zeroed card, never a GraphQL error. Mirrors GET /api/v1/chain/transfer-pairs.",
  },
  {
    field: "chain_transfers",
    operation: "chain-transfers",
    returns: "ChainTransfers!",
    description:
      "Network-wide native-TAO transfer analytics over a 7d/30d window (default 7d): total Balances.Transfer volume and count, distinct senders/receivers, top senders and receivers ranked by volume, and the top senders' share of total volume. limit caps each leaderboard (default 25, max 100). A cold store yields a schema-stable zeroed card, never a GraphQL error. Mirrors GET /api/v1/chain/transfers.",
  },
  {
    field: "chain_transfers_daily",
    operation: "chain-transfers-daily",
    returns: "ChainTransfersDaily!",
    description:
      "Native-TAO transfers across the whole chain per UTC day: each day's Balances.Transfer count, volume in TAO and distinct senders and receivers, one row per day, oldest first, from the chain core's transfer spans. days is 1-90 whole UTC days ending yesterday (default 30; a larger value answers 90). A covered day with no transfer is a zero row; a day outside the chain core's coverage is left out, never zeroed, and coverage_complete is false. With no chain store this resolves to the schema-stable decline -- rows empty, every count NULL, degraded set -- never a GraphQL error. Mainnet only. Mirrors GET /api/v1/chain/transfers/daily.",
  },
  {
    field: "subnet_recycled",
    operation: "subnet-recycled",
    returns: "SubnetRecycled",
    description:
      "Live cumulative TAO recycled for registration on one subnet, read directly from chain via RPC (not the Postgres tier). recycled_tao is null on RPC failure, schema-stable, never a GraphQL error. Mirrors GET /api/v1/subnets/{netuid}/recycled.",
  },
  {
    field: "subnet_burn",
    operation: "subnet-burn",
    returns: "SubnetBurn",
    description:
      "Live current registration/burn cost for one subnet -- the dynamic price between the static min_burn_tao/max_burn_tao bounds, read directly from chain via RPC (not the Postgres tier). burn_tao is null on RPC failure, schema-stable, never a GraphQL error. Mirrors GET /api/v1/subnets/{netuid}/burn.",
  },
  {
    field: "chain_burn",
    operation: "chain-burn",
    returns: "ChainBurn",
    description:
      "Live UID registration costs for active subnets, ranked cheapest first. block_number and block_hash identify the finalized state behind the prices. queried_at is the original UTC request time. A failed read yields an empty ranking with a null pin. Mirrors GET /api/v1/chain/burn.",
  },
  {
    field: "subnet_burn_history",
    operation: "subnet-burn-history",
    returns: "SubnetBurnHistory!",
    description:
      "Registration cost in TAO, newest first. Choose series=metagraph for finalized epoch, daily and latest passes or series=timed for independently sampled prices without a block pin. The default prefers metagraph while available. Use window=all and pass next_before as before with the same series to read older pages. A null series signals unavailable storage. Changes compare returned prices only and are suppressed across distinct or unknown metagraph registrations. Mirrors GET /api/v1/subnets/{netuid}/burn/history.",
  },
  {
    field: "subnet_turnover",
    operation: "subnet-turnover",
    returns: "SubnetTurnover!",
    description:
      "One subnet's validator/neuron-set turnover (entered/exited/retention/0-100 stability) between the boundary snapshots of a 7d/30d/90d/1y/all window (default 30d), from neuron_daily. comparable is false and the churn metrics zeroed on a single-snapshot or cold store, never null. Mirrors GET /api/v1/subnets/{netuid}/turnover.",
  },
  {
    field: "subnet_ownership_history",
    operation: "subnet-ownership-history",
    returns: "SubnetOwnershipHistory!",
    description:
      "Recorded subnet ownership changes with their evidence sources. See subnet_conviction for current support and eligibility. Mirrors GET /api/v1/subnets/{netuid}/ownership-history.",
  },
  {
    field: "subnet_conviction",
    operation: "subnet-conviction",
    returns: "SubnetConviction!",
    description:
      "Finalized conviction leaderboard, controlling wallets and eligibility for a change of subnet owner. A leading hotkey alone does not confirm a transfer. Mirrors GET /api/v1/subnets/{netuid}/conviction.",
  },
  {
    field: "subnet_lease",
    operation: "subnet-lease",
    returns: "SubnetLease",
    description:
      "Live subnet-lease state (#6719, part of the subnet-leasing/crowdloan-tracking epic #6717) -- whether a subnet is currently under a lease (a crowdfunded, time-boxed primary market for new subnets) and, if so, its terms and accumulated-but-undistributed alpha dividends, read directly from chain via RPC (not the Postgres tier). leased is null (not false) on RPC failure, distinct from a confirmed no-lease (leased:false); schema-stable, never a GraphQL error except for an out-of-range netuid. Mirrors GET /api/v1/subnets/{netuid}/lease.",
  },
  {
    field: "subnet_lease_history",
    operation: "subnet-lease-history",
    returns: "SubnetLeaseHistory!",
    description:
      "Every SubnetLeaseCreated/SubnetLeaseTerminated event one subnet has had (#6719, part of the subnet-leasing/crowdloan-tracking epic #6717), decoded from the account_events stream. Companion to subnet_lease (that's the current state; this is the event log). A subnet that has never been leased returns an empty list. Reaches the Postgres-only all-events tier directly; an out-of-range netuid or an unavailable tier is a GraphQL error, never a silent empty list. Mirrors GET /api/v1/subnets/{netuid}/lease/history.",
  },
  {
    field: "account_balance",
    operation: "account-balance",
    returns: "AccountBalance",
    description:
      "Live free+reserved balance in TAO for one Finney ss58 account, read directly from chain via RPC (KV-cached, not the Postgres tier). balance_tao is null on RPC failure, schema-stable, never a GraphQL error. Mirrors GET /api/v1/accounts/{ss58}/balance.",
  },
  {
    field: "account_balances",
    operation: "account-balances",
    returns: "AccountBalances!",
    description:
      "TAO balances for up to 25 Finney accounts, all read at one block of the producer's System.Account pass: queried_at_block names it. Asking account_balance once per account can read two passes. An account with no entry is a measured zero; with no pass every amount is null. Mirrors GET /api/v1/accounts/balances.",
  },
  {
    field: "account_balance_history",
    operation: "account-balance-history",
    returns: "AccountBalanceHistory!",
    description:
      "Recorded UTC balance changes in TAO and exact rao. Pass next_before as before for earlier observations. A carried value retains its original source_day and block. The table start does not certify continuous coverage. Mirrors GET /api/v1/accounts/{ss58}/balance/history.",
  },
  {
    field: "account_performance",
    operation: "account-performance",
    returns: "AccountPerformance!",
    description:
      "How and why one account's value changed over 7d, 30d (default) or 90d, reconciled from beginning to ending value with the unexplained residual shown. Stake others delegated is reported apart. A figure without enough evidence is null with a reason. Mirrors GET /api/v1/accounts/{ss58}/performance.",
  },
  {
    field: "account_funding",
    operation: "account-funding",
    returns: "AccountFunding!",
    description:
      "Earliest indexed Finney evidence, first native TAO funders and recent recipients. Amounts are decimal rao strings. Coverage marks incomplete history. Account links do not establish identity. Mirrors GET /api/v1/accounts/{ss58}/funding.",
  },
  {
    field: "account_root_claim",
    operation: "account-root-claim",
    returns: "AccountRootClaim",
    description:
      "One account's Root-claim currency across both eras. The legacy block: deprecated per-subnet state with explicit runtime compatibility -- only audited node-subtensor v440 is supported; v441+ reports unsupported, other runtimes or failed reads unavailable, with claim_type/hotkeys null; runtime and legacy storage are pinned to a finalized block, checked before the 120s KV cache. The current era (#13163): basket_claims carries the newest BasketClaimed (staked on root), BasketRedeemed (paid to free balance) and BasketClaimDustSkipped events from the ingested event stream with the store's coverage floor -- claims flow through Basket* events since Root Reborn (v441), and basket state lives on validator_baskets. Read-only; never submits a claim. Mirrors GET /api/v1/accounts/{ss58}/root-claim.",
  },
  {
    field: "account_locks",
    operation: "account-locks",
    returns: "AccountLocks!",
    description:
      "One account's conviction locks, Lending collateral and open positions. lock_count counts conviction locks only. lending reports short collateral that remains staked on root, per subnet and per hotkey, plus optional flow clocks. lending_positions lists open shorts, longs and buy longs by subnet. Each reading is independently nullable. Empty arrays in a completed observation mean no matching entries. Mirrors GET /api/v1/accounts/{ss58}/locks.",
  },
  {
    field: "account_autostake",
    operation: "account-autostake",
    returns: "AccountAutostake!",
    description:
      "One account's autostake: the destination hotkey its mining incentive is staked to on each subnet where it set one as a coldkey (SubtensorModule.AutoStakeDestination), the coldkeys that autostake into it as a hotkey (AutoStakeDestinationColdkeys, at most 1,000 a subnet), and its newest AutoStakeAdded events (at most 100) over the event store's coverage. Until the producer has read the autostake maps destination_count and incoming_count are NULL, never 0; history is null when the event store is unbound. Mirrors GET /api/v1/accounts/{ss58}/autostake.",
  },
  {
    field: "pending_coldkey_swaps",
    operation: "pending-coldkey-swaps",
    returns: "PendingColdkeySwaps!",
    description:
      "Every in-flight v2 coldkey-swap announcement (#13166): each announcing account with its reserved destination, commitment hash, announce/execute/dispute blocks, policy snapshot and capture stamp, soonest-executable first, beside the chain-wide announcement/reannouncement delays. Since runtime spec 500 the chain refuses new announcements (SubtensorModule.swap_coldkey now swaps at once, signed by the account being swapped), so this set only drains as the announcements made before then are executed, disputed or cleared. Until the engine's swap capture lands, the state holds no rows and this resolves to the schema-stable decline -- an empty swaps array with swap_count NULL (never 0, because an empty list is not a measured swap-free chain) and a null policy. Mirrors GET /api/v1/accounts/pending-coldkey-swaps.",
  },
  {
    field: "account_coldkey_swap",
    operation: "account-coldkey-swap",
    returns: "AccountColdkeySwap!",
    description:
      "One account's v2 coldkey-swap state and key successor lineage (#13166): its in-flight announcement, the global coldkey-swap successor/root lineage and the per-subnet hotkey-swap successor/root lineage, with capture stamps. An account the swap capture read and holds nothing for resolves to null blocks with hotkey_count 0, dated by that read; hotkey_count is NULL only when no capture has run. Mirrors GET /api/v1/accounts/{ss58}/coldkey-swap.",
  },
  {
    field: "account_proxies",
    operation: "account-proxies",
    returns: "AccountProxies!",
    description:
      "One account's Proxy-pallet delegation state (#13166): each proxy definition's delegate, variant (spelled as the chain's enum spells it) and announcement delay with its capture stamp, ordered by (delegate, proxy_type, delay), plus the account-level reserve. Until the engine's Proxy.Proxies capture lands, the state holds no rows and this resolves to the schema-stable decline -- an empty proxies array with proxy_count NULL, never 0, because an empty list is not a measured delegation-free account. Mirrors GET /api/v1/accounts/{ss58}/proxies.",
  },
  {
    field: "account_gamma",
    operation: "account-gamma",
    returns: "AccountGamma!",
    description:
      "One account's gamma: the deposits it owns (as coldkey) or is the hotkey of (SubtensorModule.GammaDeposits), with balance and daily cap, and the spend totals it made as a hotkey or received as a service (GammaSpent), with the exact sums deposited, spent and received, each in u64 atomic units (10^9 gamma to the US dollar) as decimal strings. Each list is empty and its sums null until the gamma capture has observed its map; after that an empty list is a measurement. The GammaMinted, GammaMoved, GammaSpent and GammaDepositClosed events themselves are the account's events route's (?kind=). Mirrors GET /api/v1/accounts/{ss58}/gamma.",
  },
  {
    field: "account_multisigs",
    operation: "account-multisigs",
    returns: "AccountMultisigs!",
    description:
      "Every multisig an account belongs to (#13166) -- as the multisig account itself or as a signatory -- each with its resolved signatory set, approval threshold, which side of the membership matched and the capture stamp, ordered by multisig address and store-capped. Until the engine's Multisig call/event capture lands, the state holds no rows and this resolves to the schema-stable decline -- an empty multisigs array with multisig_count NULL, never 0, because an empty list is not a measured multisig-free account. Mirrors GET /api/v1/accounts/{ss58}/multisigs.",
  },
  {
    field: "account_relations",
    operation: "account-relations",
    returns: "AccountRelations!",
    description:
      "One account's relations over time: each chain event that set an identity, added or removed a proxy, ran a multisig operation, swapped a key, associated an EVM key, moved a liquidity position or limit order, leased a subnet, contributed to a crowdloan or deposited gamma, naming the account as its account or its counterparty, with its decoded arguments. Newest first; family narrows to one family, and limit with cursor (the previous page's next_cursor) pages. coverage is the block range the answer is complete over. With no store bound, coverage and event_count are null and there are no rows. Mirrors GET /api/v1/accounts/{ss58}/relations.",
  },
  {
    field: "admin_actions",
    operation: "admin-actions",
    returns: "AdminActions!",
    description:
      "The chain's admin actions: every AdminUtils call and every Sudo call, the call a Sudo call dispatched unwrapped, with its signer, the Sudo call it came through, its subnet, whether it took effect and its decoded arguments. Newest first; netuid narrows to one subnet, and limit with cursor (the previous page's next_cursor) pages. coverage is the block range the answer is complete over. With no store bound, coverage and action_count are null and there are no rows. Mirrors GET /api/v1/admin-actions.",
  },
  {
    field: "account_children",
    operation: "account-children",
    returns: "AccountChildren",
    description:
      "Live child-hotkey delegation graph (#6723) for one Finney ss58 account -- every child hotkey it currently delegates stake-weight to, per subnet, with the proportion charged -- read directly from chain via RPC (KV-cached, not the Postgres tier). subnets is null on RPC failure, distinct from a confirmed-empty [] (the account genuinely has no children on any subnet). pending_updates lists scheduled changes at the same finalized hash, including empty clears. Null indicates unavailable evidence. Companion to account_parents. Mirrors GET /api/v1/accounts/{ss58}/children.",
  },
  {
    field: "account_parents",
    operation: "account-parents",
    returns: "AccountParents",
    description:
      "Live parent-hotkey delegation graph (#6723) for one Finney ss58 account -- every hotkey currently delegating stake-weight to it, per subnet -- read directly from chain via RPC (KV-cached, not the Postgres tier). subnets is null on RPC failure, distinct from a confirmed-empty [] (the account genuinely has no parents on any subnet). Companion to account_children. Mirrors GET /api/v1/accounts/{ss58}/parents.",
  },
  {
    field: "sudo_key",
    operation: "sudo-key",
    returns: "SudoKey",
    description:
      "The network's on-chain sudo (superuser) key hotkey, read live from chain via RPC (not the Postgres tier). hotkey is null on RPC failure or a renounced sudo, schema-stable, never a GraphQL error. Mirrors GET /api/v1/sudo/key.",
  },
  {
    field: "network_parameters",
    operation: "network-parameters",
    returns: "NetworkParameters",
    description:
      "Live global Subtensor protocol/governance parameters (TaoWeight, StakeThreshold, PendingChildKeyCooldown), read directly from chain via RPC (not the Postgres tier). Each field is independently null on its own RPC failure, schema-stable, never a GraphQL error. Mirrors GET /api/v1/network/parameters.",
  },
  {
    field: "network_randomness",
    operation: "randomness",
    returns: "NetworkRandomness",
    description:
      "Live drand randomness-beacon status read directly from chain via RPC (not the Postgres tier): the newest and oldest stored beacon rounds and the span between them. Each field is independently null on its own RPC failure, schema-stable, never a GraphQL error. Mirrors GET /api/v1/network/randomness.",
  },
  {
    field: "randomness_status",
    operation: "randomness",
    returns: "NetworkRandomness",
    description:
      "The get_randomness_status-aligned name for the same live drand beacon snapshot (#7649): identical loader, KV cache, and independently-null RPC-failure behavior as network_randomness — a thin alias so MCP tool names and GraphQL fields line up. Returns the typed NetworkRandomness envelope rather than the issue's literal JSON suggestion, matching network_randomness. Mirrors GET /api/v1/network/randomness.",
  },
  {
    field: "evm_address",
    operation: "evm-address-mapping",
    returns: "EvmAddressMapping",
    description:
      "Live EVM (H160) -> Substrate (SS58) account-address mapping for a 20-byte 0x-prefixed hex address, resolved directly from chain via RPC (not the Postgres tier). ss58 is null when the address has no association or the RPC lookup fails, schema-stable, never a GraphQL error. Mirrors GET /api/v1/evm/address/{h160}.",
  },
  {
    field: "evm_address_mapping",
    operation: "evm-address-mapping",
    returns: "EvmAddressMapping",
    description:
      "The get_evm_address_mapping-aligned name for evm_address, so the MCP tool name and this Query field line up. Structurally identical to evm_address -- same live RPC read, same validation, same schema-stable null on an unresolved mapping -- not a second lookup. Mirrors GET /api/v1/evm/address/{h160}.",
  },
  {
    field: "evm_transactions",
    operation: "evm-transactions",
    returns: "EvmTransactionList!",
    description:
      "The newest EVM transactions, newest first, from the chain core's Ethereum.Executed events: hash, block, sender, recipient (the new contract's address on a create), status and exit reason. limit caps the page (<=100, default 25); cursor passes back next_cursor for the next, older page. Mainnet only. Mirrors GET /api/v1/evm/transactions.",
  },
  {
    field: "evm_transaction",
    operation: "evm-transaction",
    returns: "EvmTransaction",
    description:
      "One EVM transaction by its 0x hash: its Ethereum.Executed event, the signed transaction from its Ethereum.transact extrinsic, its logs (EVM.Log events, in order) and its receipt's gas_used and logs_bloom (null until the chain-core lane has posted the block's receipts, never 0). Null when the chain core's blocks hold no such transaction; an error while the hash index is still filling or the chain core cannot answer. Mainnet only. Mirrors GET /api/v1/evm/transactions/{hash}.",
  },
  {
    field: "sudo",
    operation: "sudo-calls",
    returns: "ExtrinsicList!",
    description:
      "The root-origin call table (newest first): every call the sudo key dispatched, however it reached the chain (its calls arrive wrapped in Multisig.as_multi), and the Sudo pallet's own calls, in the extrinsics feed's shape with the root call as each row's headline (call_module/call_function/call_args the dispatched call, success its own result), so no signer/call_module args. Optionally narrow by block (exact height), block_start/block_end (inclusive height range), or from/to (observed_at epoch-ms range — String args because epoch-ms exceeds GraphQL Int's 32-bit range, matching account_history) — the same block/time filters GET /api/v1/sudo and the get_sudo MCP tool accept. Mirrors GET /api/v1/sudo.",
  },
];

export const SUBSCRIPTION_EXPOSURES: readonly GraphqlExposure[] = [
  {
    field: "chainEvents",
    operation: null,
    returns: "ChainEvent!",
    description:
      "Live chain events as they land (blocks/extrinsics/chain_events/account_events), optionally filtered to one or more tables. Field shape mirrors the #4980 NOTIFY payload -- only the fields relevant to the event's table are populated.",
  },
];
