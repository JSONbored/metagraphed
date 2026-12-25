import {
  CONCENTRATION_LENS_DESCRIPTION,
  CONCENTRATION_ORDER_DESCRIPTION,
  CONCENTRATION_WINDOW_DESCRIPTION,
} from "./concentration-descriptions.ts";
import { GATE_PARAMS } from "../src/emission-gate-history.ts";
import { lazySchemaMap } from "./lazy-schema-map.ts";
// What every route accepts as a query parameter, in ONE place (#10062).
//
// Part of the epic that collapses MCP, REST and GraphQL onto one schema layer
// (#10060). Until this file, a single parameter was described in up to four
// places: the literal at the `route()` call in `src/contracts.ts`, the shared
// description keyed by NAME, the route's prose, and a `*QuerySchema` export in
// `schemas-src/routes/` that nothing imported. 142 of those 143 exports were
// dead code -- and dead code that disagreed: measured on emitted JSON, 51 of
// the 88 routes that had one published something its schema did not say.
//
// ── What this is FOR ───────────────────────────────────────────────────────
//
// It is not published yet. 3/5 (#10063) makes `route()` emit its parameters
// from here and deletes the literals, and 4/5 (#10064) derives the MCP tool
// inputs from the same objects. The whole value of this step is that the flip
// is then provably a NO-OP: `validate:route-query-parity` asserts, for every
// route, that this file emits exactly what the route publishes today, so
// `openapi.json` stays byte-identical when the source of truth moves.
//
// Correcting the contract is deliberately NOT part of this step. Two sources
// existing is what let them drift; changing what they say while both are still
// alive is how it happened the first time. The `DIVERGENCE` markers below are
// the checklist for that pass, and they are here rather than in a tracking
// document because this is where someone will be standing when it matters.
//
// ── Keyed by path, matching MCP_TOOL_ROUTES ────────────────────────────────
//
// `src/mcp-route-map.ts` already declares which route each MCP tool mirrors,
// keyed by the plain (non-network-prefixed) path. Using the same key means 4/5
// is a lookup rather than a second mapping to keep in step. The 42
// `/api/v1/{network}/…` forms are the same handlers behind a prefix and are
// deliberately absent, exactly as they are there.
//
// ── What is NOT here ───────────────────────────────────────────────────────
//
// COLLECTION ROUTES. The 34 list routes generate their 9-18 parameters from
// `API_QUERY_COLLECTIONS`, and `listQuerySchema()` (#10080) already composes
// the matching Zod from the same config. A hand-written copy would be a second
// declaration of a computed thing -- the exact failure this file removes a
// layer of. `querySchemaForRoute()` in `src/contracts.ts` resolves a route to
// whichever producer owns it; the gate proves the union covers every route.
//
// DESCRIPTIONS. This file states CONSTRAINTS. A parameter's prose is per-route
// (it names what the rows are) and still lives with the route, so the gate
// compares schema objects with `description` stripped. Unifying the prose is a
// later step and a different judgement -- not an oversight here.
//
// STRICTNESS. These objects are deliberately NOT `.strict()` yet, and that is a
// decision rather than a default. `.strict()` is what makes an unknown argument
// a parse error, which is exactly what 5/5's `safeParse` needs -- but the
// runtime accepts `format` on EVERY route whether it declares one or not
// (`GLOBALLY_ACCEPTED_PARAMS`, a documented judgement that exists so
// /chain-events/stats can keep ignoring it). A blanket `.strict()` here would
// assert a rejection the server does not perform, on 118 routes. Choosing per
// route needs the runtime's answer for each, which is 5/5's work, not a default
// worth guessing now. The gate compares `properties`, so this does not affect
// what 3/5 publishes either way.
import { ALPHA_POOL_HISTORY_CAP } from "../src/alpha-pools-store.ts";
import {
  DEFAULT_RETURN_WINDOW,
  RETURN_WINDOWS,
} from "../src/delegation-returns.ts";
import {
  DEFAULT_RECIPIENT_WINDOW,
  RECIPIENT_WINDOWS,
} from "../src/emission-recipients-store.ts";
import { CHANGE_LIMIT, CHANGE_MAX } from "../src/subnet-changes.ts";
import {
  DEFAULT_MIN_CHANGE_PCT,
  DEFAULT_MIN_FLOW_TAO,
  DEFAULT_MIN_MOVE_TAO,
  MIN_MOVE_TAO_FLOOR,
  WATCH_CHANGE_LIMIT,
  WATCH_CHANGE_MAX,
  WATCH_NETUIDS_MAX,
} from "../src/watch-change-limits.ts";
import { NETUID_LIST_PATTERN } from "../src/route-limits.ts";
import { WATCH_CHANGE_KINDS } from "./routes/watchlist-changes.ts";
import {
  DEFAULT_SCREEN_SORT,
  DEFAULT_SCREEN_WINDOW,
  SCREEN_CURSOR_PATTERN,
  SCREEN_EXIT_MAX,
  SCREEN_EXIT_TAO,
  SCREEN_FILTER_MAX,
  SCREEN_FILTER_PATTERN,
  SCREEN_LIMIT,
  SCREEN_MAX,
  SCREEN_SORTS,
} from "../src/subnet-screen-limits.ts";
import { TIMELINE_KINDS } from "../src/subnet-timeline.ts";
import { z } from "zod";

/** A swap quote's two directions: SwapRuntimeApi's sim_swap_tao_for_alpha and
 * sim_swap_alpha_for_tao. Held here, not with the route's schema, so the query
 * registry's readers do not import the route's artifact schemas. */
export const SWAP_DIRECTIONS = ["tao_for_alpha", "alpha_for_tao"] as const;
import { SUBNET_DETAIL_SECTIONS } from "./routes/subnet-detail.ts";
import { SUBNET_OVERVIEW_SECTIONS } from "./routes/subnet-overview.ts";
import { SUBNET_PROFILE_SECTIONS } from "./routes/subnet-profiles.ts";
import {
  ACCOUNTS_LIST_LIMIT_DEFAULT,
  ACCOUNTS_LIST_LIMIT_MAX,
  ANALYTICS_WINDOWS,
  BULK_HEALTH_TRENDS_LIMIT_MAX,
  CHAIN_CONCENTRATION_HISTORY_WINDOWS,
  DEFAULT_SUBNET_EMISSION_SPLIT_HISTORY_WINDOW,
  DEFAULT_SUBNET_REVENUE_WINDOW,
  CHAIN_CALL_MODULE_MAX_LENGTH,
  CHAIN_CONCENTRATION_SUBNETS_LIMIT_DEFAULT,
  CHAIN_CONCENTRATION_SUBNETS_LIMIT_MAX,
  CHAIN_EVENTS_LIMIT_DEFAULT,
  CHAIN_EVENTS_LIMIT_MAX,
  CHAIN_EVENT_NAME_MAX_LENGTH,
  EVM_TRANSACTIONS_LIMIT_DEFAULT,
  EVM_TRANSACTIONS_LIMIT_MAX,
  CHAIN_TRANSFERS_DAILY_DAYS_DEFAULT,
  CHAIN_TRANSFERS_DAILY_DAYS_MAX,
  EXPORT_CHAIN_EVENTS_LIMIT_DEFAULT,
  EXPORT_CHAIN_EVENTS_LIMIT_MAX,
  CHAIN_HOLDERS_LIMIT_DEFAULT,
  CHAIN_HOLDERS_LIMIT_MAX,
  CHAIN_IDENTITY_HISTORY_LIMIT_DEFAULT,
  CHAIN_IDENTITY_HISTORY_LIMIT_MAX,
  CHAIN_TURNOVER_LIMIT_DEFAULT,
  CHAIN_TURNOVER_LIMIT_MAX,
  EMISSION_CHANGES_LIMIT_DEFAULT,
  EMISSION_CHANGES_LIMIT_MAX,
  EMISSION_PIPELINE_LIMIT_MAX,
  FAILURE_REASONS_WINDOWS,
  FEED_LIMIT_MAX,
  FEED_WATCH_IDS_MAX_LENGTH,
  GLOBAL_VALIDATOR_LIMIT_DEFAULT,
  GLOBAL_VALIDATOR_LIMIT_MAX,
  HISTORY_WINDOWS,
  LEADERBOARDS_LIMIT_DEFAULT,
  LEADERBOARDS_LIMIT_MAX,
  MOVERS_LIMIT_DEFAULT,
  MOVERS_LIMIT_MAX,
  ATTRIBUTION_CANDIDATES_LIMIT_DEFAULT,
  ATTRIBUTION_CANDIDATES_LIMIT_MAX,
  BURN_HISTORY_MAX_POINTS,
  BURN_HISTORY_WINDOWS,
  DEFAULT_BURN_HISTORY_WINDOW,
  DEREGISTRATION_HISTORY_WINDOWS,
  PIPELINE_HISTORY_WINDOWS,
  INSIDER_SCORE_HISTORY_WINDOWS,
  BALANCE_HISTORY_WINDOWS,
  DEFAULT_PERFORMANCE_WINDOW,
  PERFORMANCE_WINDOWS,
  SEMANTIC_LIMIT_DEFAULT,
  SEMANTIC_LIMIT_MAX,
  SEMANTIC_QUERY_MAX_LENGTH,
  SEMANTIC_TYPES,
  SUBNET_EMISSION_SPLIT_HISTORY_WINDOWS,
  SUBNET_REVENUE_WINDOWS,
  SUBNET_EVENT_SUMMARY_RECENT_LIMIT_DEFAULT,
  SUBNET_EVENT_SUMMARY_RECENT_LIMIT_MAX,
  UPTIME_WINDOWS,
  SUBNET_HOLDERS_LIMIT_DEFAULT,
  SUBNET_HOLDERS_LIMIT_MAX,
  SURFACE_HISTORY_LIMIT_DEFAULT,
  SURFACE_HISTORY_LIMIT_MAX,
  TOP_HOLDERS_LIMIT_DEFAULT,
  TOP_HOLDERS_LIMIT_MAX,
  VALIDATOR_ECONOMICS_LIMIT_DEFAULT,
  VALIDATOR_ECONOMICS_LIMIT_MAX,
  TREND_WINDOWS,
  SUBNET_COMMITMENTS_LIMIT_DEFAULT,
  SUBNET_COMMITMENTS_LIMIT_MAX,
  RELATIONS_PAGE_DEFAULT,
  RELATIONS_PAGE_MAX,
} from "../src/route-limits.ts";
import { QUERY_ENUMS } from "./query-enums.ts";
import {
  BLOCK_PAGINATION,
  FEED_PAGINATION,
  MAX_LIMIT,
} from "../workers/request-params.ts";
import {
  CHAIN_ALPHA_VOLUME_LIMIT_DEFAULT,
  CHAIN_ALPHA_VOLUME_LIMIT_MAX,
} from "../src/chain-alpha-volume.ts";
import {
  CHAIN_AXON_REMOVALS_LIMIT_DEFAULT,
  CHAIN_AXON_REMOVALS_LIMIT_MAX,
} from "../src/chain-axon-removals.ts";
import {
  CHAIN_CALLS_LIMIT_DEFAULT,
  CHAIN_CALLS_LIMIT_MAX,
} from "../src/chain-calls-artifact.ts";
import {
  CHAIN_DEREGISTRATIONS_LIMIT_DEFAULT,
  CHAIN_DEREGISTRATIONS_LIMIT_MAX,
} from "../src/chain-deregistrations.ts";
import {
  CHAIN_SUBNET_LIFECYCLE_LIMIT_DEFAULT,
  CHAIN_SUBNET_LIFECYCLE_LIMIT_MAX,
} from "../src/subnet-lifecycle-read.ts";
import { CHAIN_EVENTS_STATS_BLOCKS_MAX } from "../src/chain-events-cold-tier.ts";
import {
  CHAIN_FEES_LIMIT_DEFAULT,
  CHAIN_FEES_LIMIT_MAX,
} from "../src/chain-fees-artifact.ts";
import {
  CHAIN_PROMETHEUS_LIMIT_DEFAULT,
  CHAIN_PROMETHEUS_LIMIT_MAX,
} from "../src/chain-prometheus.ts";
import {
  CHAIN_REGISTRATIONS_LIMIT_DEFAULT,
  CHAIN_REGISTRATIONS_LIMIT_MAX,
} from "../src/chain-registrations.ts";
import {
  CHAIN_SERVING_LIMIT_DEFAULT,
  CHAIN_SERVING_LIMIT_MAX,
} from "../src/chain-serving.ts";
import {
  CHAIN_SIGNERS_LIMIT_DEFAULT,
  CHAIN_SIGNERS_LIMIT_MAX,
} from "../src/chain-signers-artifact.ts";
import {
  CHAIN_STAKE_FLOW_LIMIT_DEFAULT,
  CHAIN_STAKE_FLOW_LIMIT_MAX,
} from "../src/chain-stake-flow.ts";
import {
  CHAIN_STAKE_MOVES_LIMIT_DEFAULT,
  CHAIN_STAKE_MOVES_LIMIT_MAX,
} from "../src/chain-stake-moves.ts";
import {
  CHAIN_STAKE_TRANSFERS_LIMIT_DEFAULT,
  CHAIN_STAKE_TRANSFERS_LIMIT_MAX,
} from "../src/chain-stake-transfers.ts";
import {
  CHAIN_TRANSFER_PAIR_LIMIT_DEFAULT,
  CHAIN_TRANSFER_PAIR_LIMIT_MAX,
} from "../src/chain-transfer-pairs.ts";
import {
  CHAIN_TRANSFER_LIMIT_DEFAULT,
  CHAIN_TRANSFER_LIMIT_MAX,
} from "../src/chain-transfers.ts";
import {
  CHAIN_WEIGHT_SETTERS_LIMIT_DEFAULT,
  CHAIN_WEIGHT_SETTERS_LIMIT_MAX,
} from "../src/chain-weight-setters.ts";
import {
  CHAIN_WEIGHTS_LIMIT_DEFAULT,
  CHAIN_WEIGHTS_LIMIT_MAX,
} from "../src/chain-weights.ts";
import {
  COUNTERPARTIES_LIMIT_DEFAULT,
  COUNTERPARTIES_LIMIT_MAX,
} from "../src/counterparties.ts";
import {
  DEFAULT_OHLC_WINDOW_DAYS,
  MAX_CANDLES,
  MAX_OHLC_WINDOW_DAYS,
  OHLC_INTERVAL_DEFAULT,
  OHLC_INTERVAL_NAMES,
} from "../src/subnet-ohlc.ts";
import {
  DEFAULT_NOMINATOR_BASIS,
  NOMINATOR_BASES,
} from "../src/validator-nominator-positions.ts";
import { TOP_HOLDERS_SORTS } from "../src/top-holders.ts";
import { NOMINATOR_LIMIT_DEFAULT } from "../src/validator-nominators.ts";
import { VALIDATOR_ECONOMICS_SORTS } from "../src/validator-economics.ts";
import {
  accountKeySchema,
  blockBoundSchema,
  blockEventCursorSchema,
  observedAtBoundSchema,
  daySchema,
  directionSchema,
  fieldsSchema,
  filterTokenSchema,
  keysetCursorSchema,
  formatSchema,
  kindSchema,
  kindStringSchema,
  limitSchema,
  mechidSchema,
  weightsMechidSchema,
  netuidListSchema,
  netuidSchema,
  offsetSchema,
  orderingNote,
  orderSchema,
  feedInstantSchema,
  querySchema,
  balanceHistoryBeforeSchema,
  rankingHistoryBeforeSchema,
  relationsCursorSchema,
  sectionsSchema,
  SERVING_BOUND,
  sortSchema,
  stakeActionSchema,
  ss58Schema,
  uidSchema,
  windowSchema,
} from "./query-params.ts";

/** The fixed windows a basket benchmark takes (src/validator-baskets.ts's
 * BASKET_RETURN_WINDOWS, which tests/validator-basket-benchmark.test.ts pins
 * to these). */
export const BASKET_BENCHMARK_WINDOWS = ["1d", "7d", "30d"] as const;
/** The series a basket benchmark ranks on. */
export const BASKET_BENCHMARK_RANKINGS = [
  "root_staker_return",
  "staker_return",
  "display_price_return",
] as const;

/** A basket return's target block: the block a custom window's start or end
 * answers for, read through the newest sample at or before it within the
 * methodology's tolerance. */
const basketTargetBlockSchema = (edge: "first" | "last") =>
  z
    .int()
    .min(0)
    .describe(
      edge === "first"
        ? "A custom return window's start target block: the baseline is the newest sample at or before it, within the methodology's baseline tolerance; a start equal to block_end is refused too." +
            orderingNote("first")
        : "A return's end target block: the end is the newest sample at or before it, within the methodology's baseline tolerance. Omit to end at the newest sample." +
            orderingNote("last"),
    )
    .meta({ examples: [edge === "first" ? 9_400_000 : 9_600_000] });

/** An amount in the runtime's u64, as a decimal integer string: rao of TAO
 * or raw alpha, which can exceed a JSON number's exact range. */
const u64AmountSchema = () =>
  z
    .string()
    .regex(/^\d{1,20}$/)
    .describe(
      "The amount as a decimal integer: rao of TAO (10^9 to one TAO) or raw " +
        "alpha (10^9 to one alpha), at most 18446744073709551615.",
    )
    .meta({ examples: ["1000000000"] });

/**
 * `offset` on the two routes that genuinely enforce NO ceiling.
 *
 * Everything else clamps at MAX_OFFSET via `clampOffset`/`parsePagination` and
 * publishes `offsetSchema()` for it. These two read the parameter with
 * `parseNonNegativeIntParam`, which applies no upper bound at all, so
 * publishing one would claim a limit the handler does not impose.
 *
 * Told apart by probe rather than by reading, because the two paths are
 * indistinguishable from a normal request: a non-safe integer
 * (`?offset=99999999999999999999`) is a 400 from parseNonNegativeIntParam and
 * a clamp-to-empty 200 from clampOffset. Measured 2026-08-08 -- these two
 * answered 400, the other 14 answered 200 with zero rows, which is the clamp
 * honouring the parameter rather than ignoring it (`?offset=0` returns rows).
 *
 * #10096 originally recorded all 16 as one divergence. They are not: two of
 * them are correct, and publishing MAX_OFFSET on those would have been a new
 * contract lie rather than a fix.
 */
// `default: 0` for the same reason offsetSchema() carries one (#10060):
// omitting the parameter starts at row 0, and a caller could not read that
// anywhere machine-readable.
// A page offset with no deep-paging ceiling of its own. Still a SERVING bound
// -- it is a page position, so a surface that clamps page bounds clamps this
// one too (#10316); it just has nothing to clamp the top of.
const unboundedOffsetSchema = () =>
  z
    .int()
    .min(0)
    .meta({ [SERVING_BOUND]: true, default: 0 });

/**
 * Routes that accept no query parameters at all.
 *
 * Listed rather than left to fall out of the map's absence: "declares nothing"
 * and "nobody wrote it down" are different claims, and only one of them should
 * survive a route quietly losing its parameters. The gate reads this list, so
 * a new route must appear in one place or the other.
 */
export const NO_QUERY_PARAMETERS: readonly string[] = [
  // One EVM transaction by its hash: one Executed event, its block's logs
  // and its extrinsic, nothing a caller could widen.
  "/api/v1/evm/transactions/{hash}",
  // #10933: per-netuid card, no window and no paging -- a subnet has a handful
  // of source repos, not a series.
  "/api/v1/subnets/{netuid}/treasury",
  // #13162: per-netuid registry card -- a subnet has a handful of mechanisms,
  // not a series; the mechid filter lives on the per-UID surfaces instead.
  "/api/v1/subnets/{netuid}/mechanisms",
  // #13163: per-netuid accrual card over one bounded store read -- the row
  // bound lives in the store (SUBNET_ALPHA_DIVIDENDS_ROW_CAP), not in a
  // query parameter a caller could widen.
  "/api/v1/subnets/{netuid}/alpha-dividends",
  // #9391: per-netuid similarity card over one bounded store read -- the
  // vector bound lives in the store (WEIGHT_VECTOR_ROW_CAP), not in a query
  // parameter a caller could widen.
  "/api/v1/subnets/{netuid}/weights/similarity",
  // #13164: per-netuid Gamma card -- one current state, not a series.
  "/api/v1/subnets/{netuid}/gamma",
  // #13164: the Gamma capture series -- the row bound lives in the store
  // (SUBNET_GAMMA_HISTORY_ROW_CAP), not in a query parameter a caller could
  // widen; the capture cadence is the engine's, so a window vocabulary here
  // would promise a density nothing guarantees yet.
  "/api/v1/subnets/{netuid}/gamma/history",
  // #13164: the chain-wide Gamma card -- one newest state per subnet, store
  // capped (CHAIN_GAMMA_ROW_CAP).
  "/api/v1/chain/gamma",
  // #13164: the chain-wide deposit card -- largest-first and store-capped
  // (GAMMA_DEPOSITS_ROW_CAP), not a query parameter a caller could widen.
  "/api/v1/gamma/deposits",
  // The chain-wide spend totals -- largest first and store-capped
  // (GAMMA_LEDGER_ROW_CAP), not a query parameter a caller could widen.
  "/api/v1/gamma/spends",
  // #13164: per-netuid service registry -- a subnet carries a handful of
  // service bindings, not a series.
  "/api/v1/subnets/{netuid}/services",
  // MET-7365: per-netuid emission split -- the current split and its validity
  // ranges, bounded in the store (SUBNET_EMISSION_HISTORY_LIMIT), not by a
  // query parameter a caller could widen.
  "/api/v1/subnets/{netuid}/emission-split",
  // MET-7365: every subnet's current split -- one row per subnet the chain
  // holds, a set the chain itself bounds.
  "/api/v1/chain/emission-splits",
  // A subnet's weight delegations: one row per delegating validator and
  // mechanism, a set the chain itself bounds.
  "/api/v1/subnets/{netuid}/weight-delegates",
  // MET-7365: one hotkey's commitment on one subnet -- its current state and
  // its validity ranges, bounded in the store (COMMITMENT_HISTORY_LIMIT).
  "/api/v1/subnets/{netuid}/commitments/{hotkey}",
  // Pool and holder lists are bounded in the store.
  "/api/v1/subnets/{netuid}/alpha-pools",
  "/api/v1/subnets/{netuid}/alpha-pools/{hotkey}",
  // A subnet owner's keys and linked accounts: every read is bounded in the
  // store (OWNER_LINK_RELATION_CAP, OWNER_LINK_TRANSFER_SPAN_CAP,
  // OWNER_LINK_ACCOUNT_CAP), not by a query parameter a caller could widen.
  "/api/v1/subnets/{netuid}/owner-links",
  // A subnet's timeline: its whole record, bounded in the store
  // (TIMELINE_ROW_CAP) and the builder (TIMELINE_ENTRY_CAP), not paged.
  "/api/v1/subnets/{netuid}/timeline",
  // A subnet's insider score: the method is the deployment's, not chosen by
  // a query parameter.
  "/api/v1/subnets/{netuid}/insider-score",
  // Every subnet's insider score on the newest day written: one day, one
  // method, nothing for a query parameter to choose.
  "/api/v1/chain/insider-scores",
  // A subnet's insider signals: every read is bounded in the store
  // (INSIDER_DAYS, INSIDER_REGISTRANT_CAP, INSIDER_FUNDER_CAP), not by a
  // query parameter.
  "/api/v1/subnets/{netuid}/insider-signals",
  // #13165: per-netuid balancer Swap card -- one current state, not a series.
  "/api/v1/subnets/{netuid}/swap",
  // #13165: per-netuid AlphaAssets card -- one current state, not a series.
  "/api/v1/subnets/{netuid}/alpha-assets",
  // Per-netuid collateral: the row bound lives in the store.
  "/api/v1/subnets/{netuid}/collateral",
  // Per-netuid weight commits: the row bound lives in the store.
  "/api/v1/subnets/{netuid}/weight-commits",
  // #13165: per-netuid LimitOrders book -- the row bound lives in the store
  // (SUBNET_LIMIT_ORDERS_ROW_CAP), not in a query parameter a caller could
  // widen.
  "/api/v1/subnets/{netuid}/limit-orders",
  // #13163: per-account lock card -- an account holds a handful of locks,
  // not a series.
  "/api/v1/accounts/{ss58}/locks",
  // One account's autostake card: one destination per subnet, bounded in the
  // store (AUTOSTAKE_COLDKEY_CAP, AUTOSTAKE_HISTORY_LIMIT), not by a query
  // parameter a caller could widen.
  "/api/v1/accounts/{ss58}/autostake",
  // One account's first funders and recent recipients: every read is bounded
  // in the reader (FUNDING_FIRST_SPAN_SCAN, FUNDING_RECIPIENT_SPAN_CAP), not
  // by a query parameter a caller could widen.
  "/api/v1/accounts/{ss58}/funding",
  // #13166: the chain-wide pending-swap list is one bounded store read (the
  // row bound lives in PENDING_COLDKEY_SWAPS_ROW_CAP, not in a query
  // parameter a caller could widen), and the per-account swap/lineage card
  // is a handful of rows.
  "/api/v1/accounts/pending-coldkey-swaps",
  "/api/v1/accounts/{ss58}/coldkey-swap",
  // #13166: per-account delegation/membership cards -- an account holds a
  // handful of proxies and multisigs, not a series (the membership read is
  // store-capped, not a query parameter a caller could widen).
  "/api/v1/accounts/{ss58}/proxies",
  "/api/v1/accounts/{ss58}/multisigs",
  // One account's gamma deposits and spend totals, each store-capped.
  "/api/v1/accounts/{ss58}/gamma",
  // #13163: the newest completed basket capture is one capture -- the row
  // bound lives in the capture receiver's own fund ceiling, not in a query
  // parameter a caller could widen; the per-validator card takes none either.
  "/api/v1/chain/baskets",
  // #12021: the funds holding and targeting one subnet -- bounded by the
  // basket fund ceiling, not a query parameter a caller could widen.
  "/api/v1/subnets/{netuid}/baskets",
  "/api/v1/validators/{hotkey}/basket",
  // #12020: the basket store's backfill report -- its sampled blocks are
  // walked one index probe each and its funds are bounded by the fund
  // ceiling, so nothing here is a caller's to widen.
  "/api/v1/chain/baskets/coverage",
  // One account's basket positions and one validator's basket, live from
  // BetaBasketRuntimeApi at the finalized head: the runtime bounds both.
  "/api/v1/accounts/{ss58}/baskets",
  "/api/v1/validators/{hotkey}/basket/live",
  // LendingRuntimeApi at the finalized head: one market, and one account's
  // positions, which the runtime caps at 256.
  "/api/v1/subnets/{netuid}/lending",
  "/api/v1/accounts/{ss58}/lending",
  // #10932: per-netuid card. The earnings block it carries is projected from
  // miner-fairness at that route's own default window, so exposing a window
  // here would be a second place to set one.
  "/api/v1/subnets/{netuid}/cost-to-participate",
  "/api/v1",
  // #10285. Declaring nothing here is NOT the same as taking no parameters:
  // querySchemaForRoute returns null for a route absent from this list, and a
  // null schema means the router validates nothing at all -- so the route
  // would silently ACCEPT any query string instead of rejecting it.
  "/api/v1/chain/deregistration-ranking",
  "/api/v1/chain/tokenomics",
  "/api/v1/agent-catalog/{netuid}",
  "/api/v1/providers/{slug}",
  "/api/v1/coverage",
  "/api/v1/ask",
  "/api/v1/webhooks/subscriptions/{id}",
  "/api/v1/alerts/triggers/{id}",
  "/api/v1/surfaces/{surface_id}/verify",
  "/api/v1/registry/summary",
  "/api/v1/lineage",
  "/api/v1/fixtures/{surface_id}",
  "/api/v1/agent-resources",
  "/api/v1/subnets/{netuid}/health/trends",
  "/api/v1/subnets/{netuid}/concentration",
  "/api/v1/subnets/{netuid}/performance",
  "/api/v1/subnets/{netuid}/idle-stake",
  "/api/v1/subnets/{netuid}/volume",
  "/api/v1/subnets/{netuid}/validator-economics",
  "/api/v1/validators/{hotkey}",
  "/api/v1/subnets/{netuid}/hyperparameters",
  "/api/v1/accounts/{ss58}",
  "/api/v1/accounts/{ss58}/entities",
  "/api/v1/accounts/{ss58}/subnets",
  "/api/v1/accounts/{ss58}/portfolio",
  "/api/v1/accounts/{ss58}/positions",
  "/api/v1/accounts/{ss58}/identity",
  "/api/v1/accounts/{ss58}/balance",
  "/api/v1/accounts/{ss58}/root-claim",
  "/api/v1/accounts/{ss58}/children",
  "/api/v1/accounts/{ss58}/parents",
  "/api/v1/evm/address/{h160}",
  "/api/v1/sudo/key",
  "/api/v1/network/parameters",
  "/api/v1/network/randomness",
  "/api/v1/subnets/{netuid}/recycled",
  // #10488: both wallet routes take no query parameters. The window is fixed
  // by the loader, so an accepted-but-ignored ?window= would be worse than a
  // 400 -- the caller would believe it narrowed something.
  "/api/v1/subnets/{netuid}/wallets",
  "/api/v1/subnets/{netuid}/owner-cut",
  "/api/v1/subnets/{netuid}/burn",
  "/api/v1/chain/indexer-lag",
  "/api/v1/chain/subnet-price-share-composition",
  "/api/v1/chain/burn",
  "/api/v1/subnets/{netuid}/ownership-history",
  "/api/v1/subnets/{netuid}/conviction",
  "/api/v1/subnets/{netuid}/lease",
  "/api/v1/crowdloans",
  "/api/v1/crowdloans/{crowdloan_id}",
  "/api/v1/subnets/{netuid}/lease/history",
  "/api/v1/blocks/summary",
  "/api/v1/blocks/{ref}",
  "/api/v1/blocks/{ref}/chain-events",
  // One runtime version in full: its whole difference is one stored row.
  "/api/v1/runtime/{spec_version}",
  "/api/v1/extrinsics/{hash}",
  "/api/v1/networks",
  "/api/v1/chain/concentration",
  "/api/v1/chain/performance",
  "/api/v1/chain/idle-stake",
  "/api/v1/self-health",
  "/api/v1/chain/yield",
  "/api/v1/domains",
  "/api/v1/domains/{tag}/summary",
  "/api/v1/freshness",
  "/api/v1/source-health",
  "/api/v1/changelog",
  "/api/v1/schemas",
  "/api/v1/adapters/{slug}",
  "/api/v1/openapi.json",
  "/api/v1/build",
];

/**
 * Every non-collection route's query parameters, as Zod.
 *
 * Composed from `schemas-src/query-params.ts` wherever the parameter is a
 * shared one (242 of 286 are), and stated inline where the values are genuinely
 * this route's own -- a `board` enum, a `lens`, a call hash pattern. The split
 * is the point: a shared parameter cannot be given a second definition here,
 * and a route-specific one is not forced into a vocabulary it does not belong
 * to.
 */
/**
 * The literal-keyed map is the point: `Record<string, z.ZodObject>` erased the
 * per-route type, so a consumer indexing it got a generic object and could not
 * `z.infer<>` the real shape. `satisfies` keeps the annotation's guarantee
 * (every value is a ZodObject) while preserving each key's own type, which is
 * what lets schemas-src/mcp-tools/* build a tool input FROM its route instead
 * of restating it (#10064).
 */
/**
 * What every feed family accepts (#10218).
 *
 * The feed routes live in their own table (`FEED_ROUTES`), and their
 * parameters were the one set still written as raw JSON Schema -- the second
 * vocabulary #10073 deleted everywhere else, surviving because it was in a
 * different array. What that cost: all 24 published feed paths declare
 * `limit` maximum 50 and nothing enforced it, so `?limit=51` answered 200.
 *
 * `since`/`until` carry no PATTERN, for the reason they never did: `src/feeds.ts`
 * accepts a whole UTC day OR an offset-bearing date-time and rejects a malformed
 * one with a message naming which, and a published regex would make the router's
 * derived message preempt that better one on all 24 paths.
 *
 * They no longer publish NOTHING, though (#10219). `feedInstantSchema` states the
 * two accepted forms, which end of the day a bare date resolves to, and the
 * ordering between the pair -- the three things a caller cannot infer and the
 * handler was never going to tell them in advance.
 */
export const FEED_QUERY_SCHEMAS = {
  common: z.object({
    tag: filterTokenSchema().optional(),
    since: feedInstantSchema("first").optional(),
    until: feedInstantSchema("last").optional(),
    limit: limitSchema(FEED_LIMIT_MAX, FEED_LIMIT_MAX).optional(),
  }),
  /** `/api/v1/feeds/watch` -- the URL-carried watchlist. */
  ids: z.string().max(FEED_WATCH_IDS_MAX_LENGTH).optional(),
  /** `/api/v1/feeds/subnets/{netuid}` -- the path parameter, echoed as a filter. */
  netuid: netuidSchema().optional(),
} as const;

const marketHistoryQuery = () =>
  z.object({
    window: windowSchema(
      TREND_WINDOWS as [string, ...string[]],
      "7d",
    ).optional(),
  });

export const ROUTE_QUERY_SCHEMAS = lazySchemaMap({
  "/api/v1/subnets/{netuid}/alpha-pools/{hotkey}/history": () =>
    z.object({
      include_performance: z
        .boolean()
        .describe(
          "Measure constant-share returns as of this page's first observation.",
        )
        .meta({ examples: [true] })
        .optional(),
      before: z
        .int()
        .min(0)
        .max(2_147_483_647)
        .describe(
          "Exclusive observation block. Pass next_before for the next older page.",
        )
        .meta({ examples: [9712312] })
        .optional(),
      registration: z
        .int()
        .min(0)
        .max(2_147_483_647)
        .describe(
          "registered_at_block of the registration to read, from the answer's registrations. Defaults to the netuid's newest one.",
        )
        .meta({ examples: [9568319] })
        .optional(),
      limit: limitSchema(
        ALPHA_POOL_HISTORY_CAP,
        ALPHA_POOL_HISTORY_CAP,
      ).optional(),
    }),
  "/api/v1/subnets/{netuid}/pool": marketHistoryQuery,
  "/api/v1/chain/economics": marketHistoryQuery,
  // #12020: the history's points span the longest fixed window, so every
  // answer's 1d/7d/30d share one rule (methodology.version); a custom window
  // names its own target blocks and is judged by the same rule, through two
  // primary-key lookups rather than a wider span.
  "/api/v1/validators/{hotkey}/basket/history": () =>
    z.object({
      block_start: basketTargetBlockSchema("first").optional(),
      block_end: basketTargetBlockSchema("last").optional(),
    }),
  // #12020: every fund's return over one shared period -- a fixed window
  // before the end, or a custom start -- ranked on one series.
  "/api/v1/chain/baskets/returns": () =>
    z.object({
      window: windowSchema(BASKET_BENCHMARK_WINDOWS, "30d").optional(),
      block_start: basketTargetBlockSchema("first").optional(),
      block_end: basketTargetBlockSchema("last").optional(),
      rank_by: z
        .enum(BASKET_BENCHMARK_RANKINGS)
        .describe(
          "The return series funds rank on: root_staker_return (the shares one staked TAO earned, valued at the end's realizable NAV), staker_return (the runtime's TWR, flat for a fund paid through deferred conversions) or display_price_return (the basket holder's). Defaults to root_staker_return.",
        )
        .meta({
          default: "root_staker_return",
          examples: ["root_staker_return"],
        })
        .optional(),
    }),
  // The runtime's own swap simulation at the finalized head. Both are
  // required: a quote is meaningless without its side and size.
  "/api/v1/subnets/{netuid}/swap-quote": () =>
    z.object({
      direction: z
        .enum(SWAP_DIRECTIONS)
        .describe(
          "tao_for_alpha simulates staking `amount` rao of TAO into the pool; " +
            "alpha_for_tao simulates unstaking `amount` raw alpha (10^9 to one alpha).",
        )
        .meta({ examples: ["tao_for_alpha"] }),
      amount: u64AmountSchema(),
    }),
  // The runtime's stake fee for one move. A side with no hotkey is free TAO:
  // no origin is new stake, no destination is an unstake.
  "/api/v1/chain/stake-fee": () =>
    z.object({
      amount: u64AmountSchema(),
      origin_coldkey: ss58Schema().describe(
        "The account the stake moves from (SS58).",
      ),
      origin_hotkey: ss58Schema()
        .describe(
          "The hotkey the stake moves from (SS58); omit for new stake from free TAO.",
        )
        .optional(),
      origin_netuid: netuidSchema()
        .describe(
          "The subnet the stake moves from; required with origin_hotkey.",
        )
        .optional(),
      destination_coldkey: ss58Schema()
        .describe(
          "The account the stake moves to (SS58); origin_coldkey when omitted.",
        )
        .optional(),
      destination_hotkey: ss58Schema()
        .describe(
          "The hotkey the stake moves to (SS58); omit for an unstake to free TAO.",
        )
        .optional(),
      destination_netuid: netuidSchema()
        .describe(
          "The subnet the stake moves to; required with destination_hotkey.",
        )
        .optional(),
    }),
  // #10600: the two composite subnet routes. They took NO parameters until
  // now -- not for want of size (272,825 B and 202,948 B) but because the
  // ordinary lever does not fit: a query collection pages ONE data_key, and
  // their bulk is four parallel arrays over the same subject, so paging one
  // would narrow a quarter of the payload and leave the rest.
  //
  // `sections` rather than `fields`, decided on #10600: `fields` means "pick
  // columns out of the rows of a list" on all five routes that carry it, and
  // its published description says so. One name with two units of selection
  // would give a caller a different KIND of answer with nothing telling them.
  "/api/v1/subnets/{netuid}": () =>
    z.object({
      sections: sectionsSchema(SUBNET_DETAIL_SECTIONS, [
        "subnet",
        "economics",
      ]).optional(),
    }),
  "/api/v1/subnets/{netuid}/profile": () =>
    z.object({
      sections: sectionsSchema(SUBNET_PROFILE_SECTIONS, [
        "subnet",
        "profile",
      ]).optional(),
    }),
  // #11100: the third composite subnet route. The overview is the payload the
  // field report measured as very large with heavy duplication, and get_subnet
  // -- the tool most likely to be an agent's first call -- serves it; an agent
  // pays the unprojected bytes in context window.
  "/api/v1/subnets/{netuid}/overview": () =>
    z.object({
      sections: sectionsSchema(SUBNET_OVERVIEW_SECTIONS, [
        "profile",
        "health",
      ]).optional(),
    }),
  // The export tier keeps its narrower filters. A continuation inside a
  // block belongs on the ordinary feed, which accepts the full cursor.
  "/api/v1/export/chain-events": () =>
    z.object({
      pallet: z.string().max(CHAIN_EVENT_NAME_MAX_LENGTH).optional(),
      method: z
        .string()
        .max(CHAIN_EVENT_NAME_MAX_LENGTH)
        .optional()
        .describe(
          "Filter by the case-sensitive event name, e.g. `WeightsSet`.",
        ),
      before: z
        .int()
        .min(0)
        .optional()
        .describe(
          "Return events strictly before this block height. If an export ends within a block, resume with next_cursor on /api/v1/chain-events.",
        ),
      limit: limitSchema(
        EXPORT_CHAIN_EVENTS_LIMIT_MAX,
        EXPORT_CHAIN_EVENTS_LIMIT_DEFAULT,
      ).optional(),
    }),
  "/api/v1/search/semantic": () =>
    z.object({
      // Both were wrong before #10075: `q` published no ceiling though the
      // handler rejects one over SEMANTIC_QUERY_MAX_LENGTH, and `limit`
      // published `{"type":"string"}` for a value the handler reads as an
      // integer and clamps -- so a client generated from this spec sent a
      // string where an integer was wanted, with no way to learn either bound.
      // The bounds come FROM src/route-limits.ts rather than being restated
      // here -- that module is the owner, and schemas-src/mcp-tools/ has read it
      // directly since #9127.
      // REQUIRED, and published that way (#11599). The handler has always
      // rejected a call without it -- `GET /api/v1/search/semantic` returns 400
      // `invalid_query`, "Query parameter `q` is required.", verified against
      // production -- while this schema said `.optional()`, so the spec told a
      // client the one mandatory input was optional. That is the third time this
      // route published something it does not do (see #10075 and #10065 above);
      // the derivation in isRequiredQueryParameter reads THIS, so the fix
      // belongs here rather than in a hand-written `required: true`.
      //
      // /api/v1/search is genuinely different and stays optional: it returns 200
      // with no `q`. The two routes are not the same contract.
      q: querySchema(SEMANTIC_QUERY_MAX_LENGTH),
      limit: limitSchema(SEMANTIC_LIMIT_MAX, SEMANTIC_LIMIT_DEFAULT).optional(),
      // #10065: the handler has scoped on this since semantic search shipped --
      // it filters the results and rejects an unknown value by name ("Unknown
      // type `bogus`. Valid types: subnet, surface, provider", verified live) --
      // and the contract never mentioned it. The vocabulary comes FROM
      // src/ai-search.ts rather than being restated, so the two cannot drift.
      type: z.enum(SEMANTIC_TYPES).optional(),
    }),
  "/api/v1/chain/emission-pipeline": () =>
    z.object({
      netuid: netuidSchema().optional(),
      sort: sortSchema([
        "final_share",
        "emission_share",
        "weighted_share",
        "gated_share",
        "gate_delta",
        "distance_to_bar",
        "tao_in_emission",
        "excess_tao",
        "tao_total",
        "liquidity_fraction",
        "miner_burned",
        "netuid",
      ] as const).optional(),
      order: orderSchema().optional(),
      limit: limitSchema(EMISSION_PIPELINE_LIMIT_MAX).optional(),
      fields: fieldsSchema().optional(),
    }),
  "/api/v1/economics/trends": () =>
    z.object({
      window: windowSchema(
        HISTORY_WINDOWS as [string, ...string[]],
        "30d",
      ).optional(),
      format: formatSchema().optional(),
    }),
  "/api/v1/health/trends": () =>
    z.object({
      // Integers, not strings (#10089). handleBulkHealthTrends runs
      // parseLimitParam / parseNonNegativeIntParam, so `?limit=abc` has always
      // been a 400 -- the published `{"type":"string"}` said otherwise. `offset`
      // carries no ceiling because the handler enforces none.
      // The one windowed route with NO default, and deliberately (#10060): this
      // route answers EVERY window at once and `?window=` narrows to one.
      // Verified live -- bare, `windows` carries `7d` and `30d`; `?window=7d`
      // carries only `7d`. Publishing a default here would describe a narrowing
      // the server does not perform.
      window: windowSchema(
        ANALYTICS_WINDOWS as [string, ...string[]],
      ).optional(),
      limit: limitSchema(BULK_HEALTH_TRENDS_LIMIT_MAX).optional(),
      offset: unboundedOffsetSchema().optional(),
    }),
  "/api/v1/subnets/{netuid}/health/percentiles": () =>
    z.object({
      window: windowSchema(
        ANALYTICS_WINDOWS as [string, ...string[]],
        "7d",
      ).optional(),
    }),
  "/api/v1/subnets/{netuid}/health/incidents": () =>
    z.object({
      window: windowSchema(
        ANALYTICS_WINDOWS as [string, ...string[]],
        "7d",
      ).optional(),
    }),
  "/api/v1/subnets/{netuid}/performance/history": () =>
    z.object({
      window: windowSchema(
        TREND_WINDOWS as [string, ...string[]],
        "30d",
      ).optional(),
      format: formatSchema().optional(),
    }),
  "/api/v1/subnets/{netuid}/concentration/history": () =>
    z.object({
      window: windowSchema(TREND_WINDOWS as [string, ...string[]], "30d")
        .optional()
        .describe(CONCENTRATION_WINDOW_DESCRIPTION),
      format: formatSchema().optional(),
    }),
  "/api/v1/subnets/{netuid}/turnover": () =>
    z.object({
      window: windowSchema(
        HISTORY_WINDOWS as [string, ...string[]],
        "30d",
      ).optional(),
      // The same boolean-as-string filter `validator_permit` is on
      // /subnets/{netuid}/metagraph, and published the same way: both values,
      // because the handler reads `=== "true"` and `changes=false` therefore
      // MEANS something -- "no change filter". Publishing only `true` said the
      // other half of a boolean was an error, which nothing enforced until
      // #10218 started parsing with this object and turned the claim into a 400.
      changes: z.enum(["true", "false"] as const).optional(),
    }),
  "/api/v1/subnets/{netuid}/weights": () =>
    z.object({
      window: windowSchema(
        ANALYTICS_WINDOWS as [string, ...string[]],
        "7d",
      ).optional(),
      // #13162: the mechanism dimension. Accepted-and-echoed rather than
      // ignored, and bounded to the one mechanism the WeightsSet stream can
      // honestly answer for -- see weightsMechidSchema's own header.
      mechid: weightsMechidSchema().optional(),
    }),
  "/api/v1/subnets/{netuid}/weights/setters": () =>
    z.object({
      window: windowSchema(
        ANALYTICS_WINDOWS as [string, ...string[]],
        "7d",
      ).optional(),
    }),
  // The weight matrix reads one bounded store read whole; `setter` only picks
  // which row's full vector rides along, bounded to the u16 a UID is.
  "/api/v1/subnets/{netuid}/weight-matrix": () =>
    z.object({
      setter: uidSchema()
        .max(65535)
        .describe(
          "A setter UID whose whole current weight vector the response carries as `vector`. Omit it for the matrix alone; a UID with no weight row read answers `vector: null`.",
        )
        .meta({ examples: [0, 128] })
        .optional(),
    }),
  "/api/v1/subnets/{netuid}/serving": () =>
    z.object({
      window: windowSchema(
        ANALYTICS_WINDOWS as [string, ...string[]],
        "7d",
      ).optional(),
    }),
  "/api/v1/subnets/{netuid}/prometheus": () =>
    z.object({
      window: windowSchema(
        ANALYTICS_WINDOWS as [string, ...string[]],
        "7d",
      ).optional(),
    }),
  "/api/v1/subnets/{netuid}/stake-transfers": () =>
    z.object({
      window: windowSchema(
        ANALYTICS_WINDOWS as [string, ...string[]],
        "7d",
      ).optional(),
    }),
  "/api/v1/subnets/{netuid}/stake-moves": () =>
    z.object({
      window: windowSchema(
        ANALYTICS_WINDOWS as [string, ...string[]],
        "7d",
      ).optional(),
    }),
  "/api/v1/subnets/{netuid}/registrations": () =>
    z.object({
      window: windowSchema(
        ANALYTICS_WINDOWS as [string, ...string[]],
        "7d",
      ).optional(),
    }),
  "/api/v1/subnets/{netuid}/axon-removals": () =>
    z.object({
      window: windowSchema(
        ANALYTICS_WINDOWS as [string, ...string[]],
        "7d",
      ).optional(),
    }),
  "/api/v1/subnets/{netuid}/deregistrations": () =>
    z.object({
      window: windowSchema(
        ANALYTICS_WINDOWS as [string, ...string[]],
        "7d",
      ).optional(),
    }),
  "/api/v1/subnets/{netuid}/stake-flow": () =>
    z.object({
      window: windowSchema(
        TREND_WINDOWS as [string, ...string[]],
        "30d",
      ).optional(),
      direction: directionSchema(["all", "in", "out"] as const).optional(),
    }),
  "/api/v1/subnets/{netuid}/ohlc": () =>
    z.object({
      before: z.iso
        .datetime({ precision: 3 })
        .refine((value) => Date.parse(value) >= 0)
        .describe(
          "Exclusive UTC bound on candle start times, with milliseconds. Pass next_before with the same interval and days to read older windows.",
        )
        .meta({ examples: ["2025-09-10T00:00:00.000Z"] })
        .optional(),
      interval: z
        .enum(OHLC_INTERVAL_NAMES)
        .meta({ default: OHLC_INTERVAL_DEFAULT })
        .optional(),
      days: z
        .int()
        .min(1)
        .max(MAX_OHLC_WINDOW_DAYS)
        .meta({ default: DEFAULT_OHLC_WINDOW_DAYS })
        .optional(),
      // The candle ceiling, published (#9981/#10318). MAX_CANDLES has capped
      // this response at 2,000 since it shipped, and a caller had no way to ask
      // for fewer and no way to learn the cap existed -- 1h over the default 90
      // days is 486 KB and 13.5 s, the largest and slowest thing this API
      // serves. The DEFAULT is the cap, so today's answer is unchanged for
      // every existing consumer; what is new is the lever.
      limit: limitSchema(MAX_CANDLES, MAX_CANDLES).optional(),
    }),
  "/api/v1/subnets/{netuid}/stake-quote": () =>
    z.object({
      // THE ONLY REQUIRED QUERY PARAMETER ON THE API (#10401).
      //
      // It was `.optional()` while the handler rejected every request without it,
      // so the contract published a possibility that could not be exercised --
      // the divergence #10214's generator found by comparing this against
      // GraphQL's honest `amount: Float!`.
      //
      // Being the first required one is not incidental: src/route-query.ts's
      // violation reporting was written when every field was optional, and its
      // "the failing key is always one the caller supplied" invariant does not
      // survive a required field being ABSENT. That path is fixed and tested
      // alongside this change rather than left to be discovered.
      amount: z.number().gt(0),
      direction: stakeActionSchema().optional(),
    }),
  "/api/v1/subnets/{netuid}/validator-economics/history": () =>
    z.object({
      window: windowSchema(
        TREND_WINDOWS as [string, ...string[]],
        "30d",
      ).optional(),
    }),
  "/api/v1/validators/economics": () =>
    z.object({
      // Was the only `sort` on the surface published without an enum, while the
      // handler has a closed set and says so in its own 400 ("Supported:
      // earning_floor_cost_tao, ..."). A caller had to guess a column name, and
      // every wrong guess was a rejected request the contract gave no way to
      // avoid (#10096). Read from VALIDATOR_ECONOMICS_SORTS, the module that
      // owns it, not a fourth copy.
      sort: sortSchema(
        VALIDATOR_ECONOMICS_SORTS,
        "earning_floor_cost_tao",
      ).optional(),
      limit: limitSchema(
        VALIDATOR_ECONOMICS_LIMIT_MAX,
        VALIDATOR_ECONOMICS_LIMIT_DEFAULT,
      ).optional(),
      // Bounded by the ranking's own ceiling, not the generic deep-paging one:
      // one row per subnet, so seeking past the limit seeks nothing.
      offset: z
        .int()
        .min(0)
        .max(VALIDATOR_ECONOMICS_LIMIT_MAX)
        .meta({ [SERVING_BOUND]: true })
        .optional(),
      emission_gate_open: z.boolean().optional(),
      cap_binding: z.boolean().optional(),
    }),
  "/api/v1/subnets/movers": () =>
    z.object({
      window: windowSchema(
        TREND_WINDOWS as [string, ...string[]],
        "30d",
      ).optional(),
      sort: sortSchema(
        ["stake", "emission", "validators", "neurons"] as const,
        "stake",
      ).optional(),
      limit: limitSchema(MOVERS_LIMIT_MAX, MOVERS_LIMIT_DEFAULT).optional(),
      format: formatSchema().optional(),
    }),
  "/api/v1/validators": () =>
    z.object({
      sort: sortSchema(
        [
          "avg_validator_trust",
          "max_validator_trust",
          "stake_dominance",
          "subnet_count",
          "total_emission",
          "total_stake",
          "uid_count",
        ] as const,
        "subnet_count",
      ).optional(),
      limit: limitSchema(
        GLOBAL_VALIDATOR_LIMIT_MAX,
        GLOBAL_VALIDATOR_LIMIT_DEFAULT,
      ).optional(),
      format: formatSchema().optional(),
    }),
  "/api/v1/validators/operators": () => z.object({}),
  "/api/v1/accounts/directory": () => z.object({}),
  "/api/v1/accounts": () =>
    z.object({
      sort: sortSchema(
        [
          "total_stake",
          "total_emission",
          "subnet_count",
          "uid_count",
          "validator_count",
          "stake_dominance",
          "last_active",
        ] as const,
        "total_stake",
      ).optional(),
      limit: limitSchema(
        ACCOUNTS_LIST_LIMIT_MAX,
        ACCOUNTS_LIST_LIMIT_DEFAULT,
      ).optional(),
      format: formatSchema().optional(),
    }),
  // The list is comma-joined because a query string has no list type; the
  // pattern bounds it at ACCOUNT_BALANCES_MAX addresses (src/route-limits.ts).
  "/api/v1/accounts/balances": () =>
    z.object({
      accounts: z
        .string()
        .regex(
          /^[1-9A-HJ-NP-Za-km-z]{47,48}(,[1-9A-HJ-NP-Za-km-z]{47,48}){0,24}$/,
        )
        .max(1224)
        .describe(
          "1-25 SS58 account addresses, comma-separated. A repeat is answered once.",
        )
        .meta({
          examples: ["5EYCAe5jLQhn6ofDSvqF6iY53erXNkwhyE1aCEgvi1NNs91F"],
        })
        .optional(),
    }),
  "/api/v1/accounts/top-holders": () =>
    z.object({
      // `sort` is TOP_HOLDERS_SORTS, not a copy of it. The copy that used to sit
      // in contracts.ts listed the three HOLDINGS sorts and omitted
      // net_flow_7d/30d/90d (#10089) -- so the published enum offered exactly
      // the three that DECLINE to a fixed 2026-08-02 materialization when their
      // producer's last pass is unproven, and withheld the three that are
      // recomputed daily. The route's own 400 has always named all six.
      // The enum IS TOP_HOLDERS_SORTS, read from the module that owns it.
      sort: sortSchema(
        // Spread, not cast: the owner's tuple is readonly now that it derives
        // from the route's declaration, and a copy for the schema builder is
        // exactly what a mutable-cast would have pretended not to make.
        [...TOP_HOLDERS_SORTS] as [string, ...string[]],
        "total_tao",
      ).optional(),
      limit: limitSchema(
        TOP_HOLDERS_LIMIT_MAX,
        TOP_HOLDERS_LIMIT_DEFAULT,
      ).optional(),
      format: formatSchema().optional(),
    }),
  "/api/v1/validators/{hotkey}/nominators": () =>
    z.object({
      // Described here rather than on the MCP tool, so BOTH surfaces carry the
      // sentence -- REST published this parameter with no prose at all, and the
      // one thing a caller cannot guess about it is that the two values answer
      // different questions rather than the same one better or worse (#10793).
      basis: z
        .enum(NOMINATOR_BASES)
        .describe(
          "Which question to answer. `flow` (the default) sums TAO MOVED inside " +
            "`window`, so a delegator who staked earlier and has not touched it " +
            "since is absent. `positions` reads the standing ledger instead: " +
            // "coldkey (an ss58 address)" rather than a bare one, matching this
            // route's existing description and scan-public-safety's explanatory-
            // parenthetical exemption: an ss58 coldkey is public on-chain data,
            // and the scan's job is to catch prose that treats it as a secret.
            "every coldkey (an ss58 address) delegating right now and how much " +
            "alpha each holds " +
            "per subnet, whenever they staked. Different units over different " +
            "time semantics, so the two are not comparable. On `positions`, " +
            "`window` and `sort` are REJECTED rather than ignored.",
        )
        .meta({ default: DEFAULT_NOMINATOR_BASIS, examples: ["positions"] })
        .optional(),
      window: windowSchema(
        TREND_WINDOWS as [string, ...string[]],
        "30d",
      ).optional(),
      sort: sortSchema(
        ["net_staked", "gross_staked", "last_activity"] as const,
        "net_staked",
      ).optional(),
      // PUBLISHED 100 while the route enforced 2000 (#10064 sweep). Three
      // statements disagreed: this contract and the cold-tier builder said
      // NOMINATOR_LIMIT_MAX (100), handleValidatorNominators validated against
      // GLOBAL_VALIDATOR_LIMIT_MAX (2000), and production serves 2000 --
      // verified live, `?limit=2000` returns 2000 rows and `?limit=2001` is the
      // 400. A caller reading the contract made 20 requests where one would do.
      //
      // Declared as what the route ENFORCES rather than narrowing the route,
      // because narrowing would 400 callers who are being served today. The
      // cold-tier builder still clamps at NOMINATOR_LIMIT_MAX, so a fallback
      // page is shorter than this ceiling; that is a tier difference, not a
      // second contract.
      limit: limitSchema(
        GLOBAL_VALIDATOR_LIMIT_MAX,
        NOMINATOR_LIMIT_DEFAULT,
      ).optional(),
      offset: unboundedOffsetSchema().optional(),
      // The handler DOES validate this -- `?coldkey=notanaddress` is a 400,
      // verified live -- and the contract simply did not say so, while
      // ss58Schema() carries the same 47-48 base58 pattern on 26 other
      // parameters (#10096). Publishing it costs no behaviour change and lets a
      // generated client catch a typo before the request.
      //
      // NOT done for `author` on /blocks or `signer` on /extrinsics: both answer
      // 200 to a malformed address and filter to nothing, so publishing the
      // pattern there would claim validation the server does not perform --
      // the #10073 mistake inverted. Making THEM reject is a behaviour change
      // and needs its own decision.
      coldkey: ss58Schema().optional(),
      format: formatSchema().optional(),
    }),
  "/api/v1/validators/{hotkey}/history": () =>
    z.object({
      window: windowSchema(
        HISTORY_WINDOWS as [string, ...string[]],
        "30d",
      ).optional(),
      // #9383 added this to the handler's allowlist, the MCP tool and the
      // GraphQL field, and the response echoes it back as `data.netuid` -- but
      // it was never declared, so openapi.json told every generated client that
      // passing it was an error. Verified live before declaring: the scoped and
      // unscoped series differ (#10065).
      netuid: netuidSchema().optional(),
    }),
  "/api/v1/subnets/{netuid}/metagraph": () =>
    z.object({
      // A PRESENCE flag, one value. #10096 and #10218 landed in the same window
      // and disagreed: #10096 made the handler 400 anything but `true`, and
      // #10218 published both values on the belief that `false` still meant "the
      // unfiltered metagraph". The server settles it -- verified live 2026-08-09,
      // `?validator_permit=false` is a 400 and `=true` a 200 -- so the published
      // enum was the half that was wrong, and a generated client was being told
      // to send a value the route refuses.
      //
      // Declared as what the route ENFORCES, and #10096's reasoning is why that
      // is the right half to keep: `=false` reads as "the ones WITHOUT a permit",
      // and answering it with all 256 rows is the silent wrong answer. A caller
      // who wants the complement omits the parameter and filters the rows.
      validator_permit: z.enum(["true"] as const).optional(),
      // #13162: the mechanism dimension, published as the runtime's range and
      // bounded per subnet by mechanismScopeError -- see mechidSchema.
      mechid: mechidSchema().optional(),
      fields: fieldsSchema().optional(),
      format: formatSchema().optional(),
    }),
  "/api/v1/subnets/{netuid}/neurons/{uid}": () =>
    z.object({
      // #13162: see mechidSchema's own header.
      mechid: mechidSchema().optional(),
      fields: fieldsSchema().optional(),
    }),
  "/api/v1/subnets/{netuid}/hyperparameters/history": () =>
    z.object({
      limit: limitSchema(MAX_LIMIT, FEED_PAGINATION.defaultLimit).optional(),
      offset: offsetSchema().optional(),
      cursor: keysetCursorSchema().optional(),
      format: formatSchema().optional(),
    }),
  // No `cursor`: the sibling above pages a table that grows per subnet per
  // change, this one a table that grows per subnet per LIFETIME. Publishing a
  // keyset token here would advertise resumability the loader does not provide.
  "/api/v1/subnets/{netuid}/lifecycle": () =>
    z.object({
      limit: limitSchema(MAX_LIMIT, FEED_PAGINATION.defaultLimit).optional(),
      offset: offsetSchema().optional(),
      format: formatSchema().optional(),
    }),
  // MET-7365: a subnet's current commitments, one per hotkey that set one.
  // No `cursor`: a capture moves rows hourly, so an offset page is what a
  // caller can honestly be promised.
  "/api/v1/subnets/{netuid}/commitments": () =>
    z.object({
      limit: limitSchema(
        SUBNET_COMMITMENTS_LIMIT_MAX,
        SUBNET_COMMITMENTS_LIMIT_DEFAULT,
      ).optional(),
      offset: offsetSchema().optional(),
    }),
  "/api/v1/subnets/{netuid}/validators": () =>
    z.object({
      fields: fieldsSchema().optional(),
      format: formatSchema().optional(),
    }),
  "/api/v1/subnets/{netuid}/yield": () =>
    z.object({
      format: formatSchema().optional(),
    }),
  "/api/v1/subnets/{netuid}/yield/history": () =>
    z.object({
      window: windowSchema(
        TREND_WINDOWS as [string, ...string[]],
        "30d",
      ).optional(),
      format: formatSchema().optional(),
    }),
  // #10925: the window a revenue figure is compared against. It was hardcoded
  // to one day at nine sites, which capped `observed_count` by ARITHMETIC
  // rather than by coverage -- SN51 publishes a real monthly figure that no
  // served window could express, because 1 % 30 != 0.
  "/api/v1/subnets/{netuid}/revenue": () =>
    z.object({
      window: windowSchema(
        SUBNET_REVENUE_WINDOWS as [string, ...string[]],
        DEFAULT_SUBNET_REVENUE_WINDOW,
      ).optional(),
    }),
  "/api/v1/chain/revenue-coverage": () =>
    z.object({
      window: windowSchema(
        SUBNET_REVENUE_WINDOWS as [string, ...string[]],
        DEFAULT_SUBNET_REVENUE_WINDOW,
      ).optional(),
    }),
  "/api/v1/subnets/{netuid}/emission-split/history": () =>
    z.object({
      window: windowSchema(
        SUBNET_EMISSION_SPLIT_HISTORY_WINDOWS as [string, ...string[]],
        DEFAULT_SUBNET_EMISSION_SPLIT_HISTORY_WINDOW,
      ).optional(),
      format: formatSchema().optional(),
    }),
  // #10929: same window vocabulary as its emission-split sibling, on purpose —
  // both series are read off neuron_daily over the same days, and two spellings
  // for one window is how two surfaces start disagreeing about one subnet.
  // #10931: same window vocabulary again -- same table, same days, and two
  // spellings for one window is how two surfaces start disagreeing about the
  // same subnet.
  "/api/v1/subnets/{netuid}/miner-fairness": () =>
    z.object({
      window: windowSchema(
        SUBNET_EMISSION_SPLIT_HISTORY_WINDOWS as [string, ...string[]],
        DEFAULT_SUBNET_EMISSION_SPLIT_HISTORY_WINDOW,
      ).optional(),
    }),
  "/api/v1/subnets/{netuid}/emission-recipients": () =>
    z.object({
      window: windowSchema(
        RECIPIENT_WINDOWS,
        DEFAULT_RECIPIENT_WINDOW,
      ).optional(),
    }),
  "/api/v1/subnets/{netuid}/owner-capture": () =>
    z.object({
      window: windowSchema(
        SUBNET_EMISSION_SPLIT_HISTORY_WINDOWS as [string, ...string[]],
        DEFAULT_SUBNET_EMISSION_SPLIT_HISTORY_WINDOW,
      ).optional(),
    }),
  "/api/v1/subnets/{netuid}/events": () =>
    z.object({
      kind: kindStringSchema().optional(),
      block_start: blockBoundSchema("first").optional(),
      block_end: blockBoundSchema("last").optional(),
      limit: limitSchema(MAX_LIMIT, FEED_PAGINATION.defaultLimit).optional(),
      offset: offsetSchema().optional(),
      // The handler has always accepted and forwarded this, and the sibling
      // /accounts/{ss58}/events feed publishes it -- but this route did not, so
      // the contract said passing it was an error while the route paged on it.
      // Found by sweeping all 202 GET routes through the real router (#10065).
      cursor: keysetCursorSchema().optional(),
      format: formatSchema().optional(),
    }),
  "/api/v1/subnets/{netuid}/event-summary": () =>
    z.object({
      window: windowSchema(
        TREND_WINDOWS as [string, ...string[]],
        "30d",
      ).optional(),
      limit: limitSchema(
        SUBNET_EVENT_SUMMARY_RECENT_LIMIT_MAX,
        SUBNET_EVENT_SUMMARY_RECENT_LIMIT_DEFAULT,
      ).optional(),
    }),
  "/api/v1/subnets/{netuid}/neurons/{uid}/history": () =>
    z.object({
      window: windowSchema(
        HISTORY_WINDOWS as [string, ...string[]],
        "30d",
      ).optional(),
    }),
  "/api/v1/subnets/{netuid}/history": () =>
    z.object({
      window: windowSchema(
        HISTORY_WINDOWS as [string, ...string[]],
        "30d",
      ).optional(),
    }),
  "/api/v1/subnets/{netuid}/identity-history": () =>
    z.object({
      limit: limitSchema(MAX_LIMIT, FEED_PAGINATION.defaultLimit).optional(),
      offset: offsetSchema().optional(),
      cursor: keysetCursorSchema().optional(),
      format: formatSchema().optional(),
    }),
  "/api/v1/accounts/{ss58}/events": () =>
    z.object({
      kind: kindStringSchema().optional(),
      netuid: netuidSchema().optional(),
      block_start: blockBoundSchema("first").optional(),
      block_end: blockBoundSchema("last").optional(),
      limit: limitSchema(MAX_LIMIT, FEED_PAGINATION.defaultLimit).optional(),
      offset: offsetSchema().optional(),
      cursor: keysetCursorSchema().optional(),
      format: formatSchema().optional(),
    }),
  // ADR 0029 phase 5: an account's relations, newest first, keyset-paged on
  // (block, event index). No `offset`: the cursor is the page, and an offset
  // would move under every derived event.
  "/api/v1/accounts/{ss58}/relations": () =>
    z.object({
      family: z
        .enum(QUERY_ENUMS.relationFamily)
        .describe(
          "Restrict the relations to one family. Omit for every family.",
        )
        .meta({ examples: ["proxy"] })
        .optional(),
      cursor: relationsCursorSchema().optional(),
      limit: limitSchema(RELATIONS_PAGE_MAX, RELATIONS_PAGE_DEFAULT).optional(),
    }),
  // ADR 0029 phase 5: every AdminUtils and Sudo call, newest first, keyset-
  // paged on (block, extrinsic index), optionally for one subnet.
  "/api/v1/admin-actions": () =>
    z.object({
      netuid: netuidSchema().optional(),
      cursor: relationsCursorSchema().optional(),
      limit: limitSchema(RELATIONS_PAGE_MAX, RELATIONS_PAGE_DEFAULT).optional(),
    }),
  "/api/v1/accounts/{ss58}/history": () =>
    z.object({
      netuid: netuidSchema().optional(),
      from: daySchema("first").optional(),
      to: daySchema("last").optional(),
      limit: limitSchema(MAX_LIMIT, FEED_PAGINATION.defaultLimit).optional(),
      offset: offsetSchema().optional(),
      // handleAccountHistory forwards this to loadAccountHistoryColdTier and has
      // since #9315; only the contract left it out (#10065).
      cursor: keysetCursorSchema().optional(),
      format: formatSchema().optional(),
    }),
  "/api/v1/accounts/{ss58}/extrinsics": () =>
    z.object({
      block_start: blockBoundSchema("first").optional(),
      block_end: blockBoundSchema("last").optional(),
      limit: limitSchema(MAX_LIMIT, FEED_PAGINATION.defaultLimit).optional(),
      offset: offsetSchema().optional(),
      cursor: keysetCursorSchema().optional(),
      format: formatSchema().optional(),
    }),
  "/api/v1/accounts/{ss58}/transfers": () =>
    z.object({
      direction: directionSchema([
        "all",
        "sent",
        "received",
      ] as const).optional(),
      block_start: blockBoundSchema("first").optional(),
      block_end: blockBoundSchema("last").optional(),
      limit: limitSchema(MAX_LIMIT, FEED_PAGINATION.defaultLimit).optional(),
      offset: offsetSchema().optional(),
      cursor: keysetCursorSchema().optional(),
      format: formatSchema().optional(),
    }),
  "/api/v1/accounts/{ss58}/counterparties": () =>
    z.object({
      counterparty: z
        .string()
        .regex(/^[1-9A-HJ-NP-Za-km-z]{47,48}$/)
        .optional(),
      limit: limitSchema(
        COUNTERPARTIES_LIMIT_MAX,
        COUNTERPARTIES_LIMIT_DEFAULT,
      ).optional(),
      format: formatSchema().optional(),
    }),
  "/api/v1/accounts/{ss58}/stake-flow": () =>
    z.object({
      window: windowSchema(
        TREND_WINDOWS as [string, ...string[]],
        "30d",
      ).optional(),
      direction: directionSchema(["all", "in", "out"] as const).optional(),
    }),
  "/api/v1/accounts/{ss58}/stake-moves": () =>
    z.object({
      window: windowSchema(
        TREND_WINDOWS as [string, ...string[]],
        "30d",
      ).optional(),
    }),
  "/api/v1/accounts/{ss58}/deregistrations": () =>
    z.object({
      window: windowSchema(
        TREND_WINDOWS as [string, ...string[]],
        "30d",
      ).optional(),
    }),
  "/api/v1/accounts/{ss58}/prometheus": () =>
    z.object({
      window: windowSchema(
        TREND_WINDOWS as [string, ...string[]],
        "30d",
      ).optional(),
    }),
  "/api/v1/accounts/{ss58}/axon-removals": () =>
    z.object({
      window: windowSchema(
        TREND_WINDOWS as [string, ...string[]],
        "30d",
      ).optional(),
    }),
  "/api/v1/accounts/{ss58}/serving": () =>
    z.object({
      window: windowSchema(
        TREND_WINDOWS as [string, ...string[]],
        "30d",
      ).optional(),
    }),
  "/api/v1/accounts/{ss58}/weight-setters": () =>
    z.object({
      window: windowSchema(
        ANALYTICS_WINDOWS as [string, ...string[]],
        "7d",
      ).optional(),
    }),
  "/api/v1/accounts/{ss58}/registrations": () =>
    z.object({
      window: windowSchema(
        TREND_WINDOWS as [string, ...string[]],
        "30d",
      ).optional(),
    }),
  "/api/v1/accounts/{ss58}/subnets/{netuid}/history": () =>
    z.object({
      window: windowSchema(
        HISTORY_WINDOWS as [string, ...string[]],
        "30d",
      ).optional(),
    }),
  "/api/v1/accounts/{ss58}/identity-history": () =>
    z.object({
      limit: limitSchema(MAX_LIMIT, FEED_PAGINATION.defaultLimit).optional(),
      offset: offsetSchema().optional(),
      cursor: keysetCursorSchema().optional(),
      format: formatSchema().optional(),
    }),
  "/api/v1/network/tao-usd": () =>
    z.object({
      window: windowSchema(
        ["1h", "24h", "7d", "30d"] as const,
        "24h",
      ).optional(),
      include_points: z.boolean().optional(),
    }),
  "/api/v1/subnets/{netuid}/burn/history": () =>
    z.object({
      window: windowSchema(
        Object.keys(BURN_HISTORY_WINDOWS) as [string, ...string[]],
        DEFAULT_BURN_HISTORY_WINDOW,
      ).optional(),
      series: z
        .enum(["timed", "metagraph"])
        .describe(
          "Choose timed samples or finalized metagraph observations. Omit to prefer the metagraph, falling back only before its first capture.",
        )
        .meta({ examples: ["timed"] })
        .optional(),
      before: z.iso
        .datetime({ precision: 3 })
        .refine((value) => Date.parse(value) >= 0)
        .describe(
          "Exclusive UTC timestamp with milliseconds. For all older prices pass next_before, window=all and the same series.",
        )
        .meta({ examples: ["2026-09-10T00:00:00.000Z"] })
        .optional(),
      limit: limitSchema(
        BURN_HISTORY_MAX_POINTS,
        BURN_HISTORY_MAX_POINTS,
      ).optional(),
    }),
  "/api/v1/subnets/{netuid}/holders": () =>
    z.object({
      limit: limitSchema(
        SUBNET_HOLDERS_LIMIT_MAX,
        SUBNET_HOLDERS_LIMIT_DEFAULT,
      ).optional(),
    }),
  "/api/v1/subnets/{netuid}/surface-history": () =>
    z.object({
      limit: limitSchema(
        SURFACE_HISTORY_LIMIT_MAX,
        SURFACE_HISTORY_LIMIT_DEFAULT,
      ).optional(),
    }),
  "/api/v1/chain/governance/emission-changes": () =>
    z.object({
      kind: kindSchema(["param", "subnet", "flow"] as const).optional(),
      param: z
        .enum(GATE_PARAMS)
        .describe(
          "Restrict changes to one emission parameter before applying the limit. Implies kind=param.",
        )
        .optional(),
      limit: limitSchema(
        EMISSION_CHANGES_LIMIT_MAX,
        EMISSION_CHANGES_LIMIT_DEFAULT,
      ).optional(),
    }),
  "/api/v1/chain/holders": () =>
    z.object({
      sort: sortSchema(
        [
          "top1_share",
          "top5_share",
          "top10_share",
          "top20_share",
          "holder_count",
          "total_alpha",
        ] as const,
        "top1_share",
      ).optional(),
      limit: limitSchema(
        CHAIN_HOLDERS_LIMIT_MAX,
        CHAIN_HOLDERS_LIMIT_DEFAULT,
      ).optional(),
    }),
  "/api/v1/health/failure-reasons": () =>
    z.object({
      window: windowSchema(
        FAILURE_REASONS_WINDOWS as [string, ...string[]],
        "30d",
      ).optional(),
      netuid: netuidSchema().optional(),
      kind: kindStringSchema().optional(),
    }),
  "/api/v1/search/resolve": () =>
    z.object({
      // NOT a divergence, recorded so the next sweep does not file one. `q` is
      // unbounded on purpose: this route recognises an identifier by SHAPE and
      // returns an empty `matches` for anything else, so a long string is
      // answered rather than rejected. Verified live -- 512 characters is a 200
      // with `matches: []`.
      q: z.string().optional(),
    }),
  "/api/v1/chain/concentration/history": () =>
    z.object({
      window: windowSchema(
        CHAIN_CONCENTRATION_HISTORY_WINDOWS as [string, ...string[]],
        "30d",
      )
        .optional()
        .describe(CONCENTRATION_WINDOW_DESCRIPTION),
    }),
  "/api/v1/subnets/{netuid}/emission-pipeline/history": () =>
    z.object({
      window: windowSchema(
        PIPELINE_HISTORY_WINDOWS as [string, ...string[]],
        "30d",
      ).optional(),
    }),
  "/api/v1/review/attribution-candidates": () =>
    z.object({
      // The subnet filter. Optional, because the queue is normally read whole --
      // 162 rows across 49 subnets -- and per-subnet is the drill-down.
      netuid: z.coerce
        .number()
        .int()
        .min(0)
        .max(65535)
        .describe(
          "Narrow the queue to one subnet. Omit to read every subnet's candidates, which is the normal way to work the queue.",
        )
        // NO default: the absence of this parameter means "no filter", which is a
        // different answer from any netuid -- so there is nothing to publish one
        // as. The examples still ride, because a generated client needs a value
        // it can fill the field with.
        .meta({ examples: [64, 74] })
        .optional(),
      limit: limitSchema(
        ATTRIBUTION_CANDIDATES_LIMIT_MAX,
        ATTRIBUTION_CANDIDATES_LIMIT_DEFAULT,
      ).optional(),
      offset: offsetSchema().optional(),
    }),
  "/api/v1/subnets/{netuid}/deregistration-ranking/history": () =>
    z.object({
      before: rankingHistoryBeforeSchema.optional(),
      window: windowSchema(
        DEREGISTRATION_HISTORY_WINDOWS as [string, ...string[]],
        "30d",
      ).optional(),
    }),
  "/api/v1/subnets/{netuid}/insider-score/history": () =>
    z.object({
      window: windowSchema(
        INSIDER_SCORE_HISTORY_WINDOWS as [string, ...string[]],
        "90d",
      ).optional(),
    }),
  "/api/v1/accounts/{ss58}/balance/history": () =>
    z.object({
      before: balanceHistoryBeforeSchema.optional(),
      window: windowSchema(
        BALANCE_HISTORY_WINDOWS as [string, ...string[]],
        "90d",
      )
        .describe("UTC lookback from the page end. Defaults to 90d.")
        .optional(),
    }),
  "/api/v1/accounts/{ss58}/performance": () =>
    z.object({
      window: windowSchema(
        PERFORMANCE_WINDOWS as [string, ...string[]],
        DEFAULT_PERFORMANCE_WINDOW,
      )
        .describe(
          "UTC days before today to measure from, through the newest indexed block. Defaults to 30d.",
        )
        .optional(),
    }),
  "/api/v1/blocks": () =>
    z.object({
      limit: limitSchema(
        BLOCK_PAGINATION.maxLimit,
        BLOCK_PAGINATION.defaultLimit,
      ).optional(),
      offset: offsetSchema().optional(),
      cursor: keysetCursorSchema().optional(),
      // DIVERGENCE: the block author is an SS58 and publishes no pattern.
      author: z.string().optional(),
      spec_version: z.int().min(0).optional(),
      from: observedAtBoundSchema("first").optional(),
      to: observedAtBoundSchema("last").optional(),
      block_start: blockBoundSchema("first").optional(),
      block_end: blockBoundSchema("last").optional(),
      min_extrinsics: z.int().min(0).optional(),
      min_events: z.int().min(0).optional(),
      format: formatSchema().optional(),
    }),
  "/api/v1/blocks/{ref}/extrinsics": () =>
    z.object({
      limit: limitSchema(
        BLOCK_PAGINATION.maxLimit,
        BLOCK_PAGINATION.defaultLimit,
      ).optional(),
      offset: offsetSchema().optional(),
      format: formatSchema().optional(),
    }),
  "/api/v1/blocks/{ref}/events": () =>
    z.object({
      limit: limitSchema(MAX_LIMIT, FEED_PAGINATION.defaultLimit).optional(),
      offset: offsetSchema().optional(),
      format: formatSchema().optional(),
    }),
  "/api/v1/chain-events": () =>
    z.object({
      pallet: z.string().max(CHAIN_EVENT_NAME_MAX_LENGTH).optional(),
      method: z
        .string()
        .max(CHAIN_EVENT_NAME_MAX_LENGTH)
        .optional()
        .describe("Filter by the case-sensitive event name, e.g. `WeightsSet`.")
        .meta({ examples: ["WeightsSet"] }),
      pool_tax_netuid: z
        .int()
        .min(1)
        .max(65535)
        .optional()
        .describe(
          "Only SubtensorModule.PoolLiquidityTaxed reports for this non-root subnet. A page may be empty. Follow next_cursor first, otherwise next_before, until both are null.",
        ),
      block: z
        .int()
        .min(0)
        .optional()
        .describe("Restrict events to this exact block height.")
        .meta({ examples: [8783000] }),
      extrinsic: z
        .int()
        .min(0)
        .optional()
        .describe(
          "Restrict events to this zero-based extrinsic index. Requires `block`.",
        )
        .meta({ examples: [14] }),
      // OPAQUE, like the twelve sibling feeds -- and this is a live bug fix, not
      // a tidy-up (#10316). The hand-written `^\d+\.\d+$` here published a
      // TWO-part cursor while `chain-events-cold-tier.ts` decodes THREE
      // (`CURSOR_ARITY = 3`, observed_at.block_number.event_index), so the route
      // rejected the only cursor that works and accepted one it ignores.
      // Verified against production 2026-08-09:
      //
      //   GET /api/v1/chain-events?limit=1
      //     -> next_cursor "1786310148001.8809458.214"
      //   GET /api/v1/chain-events?limit=1&cursor=1786310148001.8809458.214
      //     -> 400 invalid_query, "cursor must match ^\d+\.\d+$."
      //
      // Following the route's own `next_cursor` -- the documented way to page --
      // was a 400. The cold tier already treats an unusable cursor as inert
      // rather than an error (see its own comment), so an opaque token is what
      // this route has always actually accepted.
      cursor: keysetCursorSchema()
        .meta({ examples: ["1786310148001.8809458.214"] })
        .optional(),
      before: z
        .int()
        .min(0)
        .optional()
        .describe(
          "Return events strictly before this block height. A valid cursor takes precedence. Ignored for an exact block.",
        )
        .meta({ examples: [8783000] }),
      // Resolved (#10109): this published 200 while the serving path clamped at
      // 100, because TWO constants carried the name CHAIN_EVENTS_LIMIT_MAX with
      // different values and the contract was written from the one the request
      // path does not use. One constant now, in src/route-limits.ts, and it is
      // the number the route enforces.
      limit: limitSchema(CHAIN_EVENTS_LIMIT_MAX, CHAIN_EVENTS_LIMIT_DEFAULT)
        .describe(
          `Maximum events per page (1-${CHAIN_EVENTS_LIMIT_MAX}, default ${CHAIN_EVENTS_LIMIT_DEFAULT}). A short or empty page can have a continuation.`,
        )
        .optional(),
      format: formatSchema().optional(),
    }),
  // A page of the newest EVM transactions (src/evm-transactions.ts): the
  // cursor is the last row's block_number.event_index, a shape the route
  // publishes and enforces.
  "/api/v1/evm/transactions": () =>
    z.object({
      cursor: blockEventCursorSchema().optional(),
      limit: limitSchema(
        EVM_TRANSACTIONS_LIMIT_MAX,
        EVM_TRANSACTIONS_LIMIT_DEFAULT,
      ).optional(),
    }),
  "/api/v1/chain-events/stats": () =>
    z.object({
      // A WINDOW SIZE, so its ceiling is a serving policy like `limit`'s and
      // bends the same way -- `blocks: 99999` answers over the newest 5000
      // rather than refusing (#10316).
      blocks: z
        .int()
        .min(1)
        .max(CHAIN_EVENTS_STATS_BLOCKS_MAX)
        .meta({ [SERVING_BOUND]: true })
        .optional(),
    }),
  "/api/v1/extrinsics": () =>
    z.object({
      limit: limitSchema(
        BLOCK_PAGINATION.maxLimit,
        BLOCK_PAGINATION.defaultLimit,
      ).optional(),
      offset: offsetSchema().optional(),
      cursor: keysetCursorSchema().optional(),
      block: blockBoundSchema("first").optional(),
      // DIVERGENCE: see `coldkey` on /validators/{hotkey}/nominators -- an SS58
      // published without the shared pattern.
      signer: z.string().optional(),
      // The same cap its three sibling feeds enforce (#10096). This took the
      // identical filter with no bound at all, so a 150-character value was a
      // 400 on /chain/calls and a 200 here -- handleExtrinsics now applies
      // validateMaxLength, so the number is published because it is enforced.
      call_module: z.string().max(CHAIN_CALL_MODULE_MAX_LENGTH).optional(),
      call_function: z.string().optional(),
      call_hash: z
        .string()
        .regex(/^0x[0-9a-fA-F]{64}$/)
        .optional(),
      success: z.enum(["true", "false"] as const).optional(),
      block_start: blockBoundSchema("first").optional(),
      block_end: blockBoundSchema("last").optional(),
      from: observedAtBoundSchema("first").optional(),
      to: observedAtBoundSchema("last").optional(),
      format: formatSchema().optional(),
    }),
  "/api/v1/sudo": () =>
    z.object({
      limit: limitSchema(
        BLOCK_PAGINATION.maxLimit,
        BLOCK_PAGINATION.defaultLimit,
      ).optional(),
      offset: offsetSchema().optional(),
      cursor: keysetCursorSchema().optional(),
      block: blockBoundSchema("first").optional(),
      call_function: z.string().optional(),
      success: z.enum(["true", "false"] as const).optional(),
      block_start: blockBoundSchema("first").optional(),
      block_end: blockBoundSchema("last").optional(),
      from: observedAtBoundSchema("first").optional(),
      to: observedAtBoundSchema("last").optional(),
      format: formatSchema().optional(),
    }),
  "/api/v1/governance/config-changes": () =>
    z.object({
      limit: limitSchema(
        BLOCK_PAGINATION.maxLimit,
        BLOCK_PAGINATION.defaultLimit,
      ).optional(),
      offset: offsetSchema().optional(),
      cursor: keysetCursorSchema().optional(),
      block: blockBoundSchema("first").optional(),
      call_function: z.string().optional(),
      success: z.enum(["true", "false"] as const).optional(),
      block_start: blockBoundSchema("first").optional(),
      block_end: blockBoundSchema("last").optional(),
      from: observedAtBoundSchema("first").optional(),
      to: observedAtBoundSchema("last").optional(),
      format: formatSchema().optional(),
    }),
  "/api/v1/runtime": () =>
    z.object({
      format: formatSchema().optional(),
    }),
  "/api/v1/chain/activity": () =>
    z.object({
      window: windowSchema(
        ANALYTICS_WINDOWS as [string, ...string[]],
        "7d",
      ).optional(),
      format: formatSchema().optional(),
    }),
  "/api/v1/chain/calls": () =>
    z.object({
      window: windowSchema(
        ANALYTICS_WINDOWS as [string, ...string[]],
        "7d",
      ).optional(),
      group_by: z.enum(["module", "module_function"] as const).optional(),
      limit: limitSchema(
        CHAIN_CALLS_LIMIT_MAX,
        CHAIN_CALLS_LIMIT_DEFAULT,
      ).optional(),
      call_module: z.string().max(CHAIN_CALL_MODULE_MAX_LENGTH).optional(),
      format: formatSchema().optional(),
    }),
  "/api/v1/chain/signers": () =>
    z.object({
      window: windowSchema(
        ANALYTICS_WINDOWS as [string, ...string[]],
        "7d",
      ).optional(),
      sort: sortSchema(
        ["tx_count", "total_fee_tao"] as const,
        "tx_count",
      ).optional(),
      limit: limitSchema(
        CHAIN_SIGNERS_LIMIT_MAX,
        CHAIN_SIGNERS_LIMIT_DEFAULT,
      ).optional(),
      call_module: z.string().max(CHAIN_CALL_MODULE_MAX_LENGTH).optional(),
      format: formatSchema().optional(),
    }),
  "/api/v1/chain/transfers": () =>
    z.object({
      window: windowSchema(
        ANALYTICS_WINDOWS as [string, ...string[]],
        "7d",
      ).optional(),
      limit: limitSchema(
        CHAIN_TRANSFER_LIMIT_MAX,
        CHAIN_TRANSFER_LIMIT_DEFAULT,
      ).optional(),
      format: formatSchema().optional(),
    }),
  "/api/v1/chain/transfers/daily": () =>
    z.object({
      // A WINDOW SIZE, so its ceiling is a serving policy like `limit`'s and
      // bends the same way on the lenient surfaces: MCP and GraphQL answer an
      // over-ceiling `days` with the newest 90, REST refuses it. Why 90 is
      // in src/route-limits.ts beside the number.
      days: z
        .int()
        .min(1)
        .max(CHAIN_TRANSFERS_DAILY_DAYS_MAX)
        .describe(
          `Whole UTC days to answer, ending yesterday (1-${CHAIN_TRANSFERS_DAILY_DAYS_MAX}). ` +
            `Defaults to ${CHAIN_TRANSFERS_DAILY_DAYS_DEFAULT} when omitted.`,
        )
        .meta({
          [SERVING_BOUND]: true,
          default: CHAIN_TRANSFERS_DAILY_DAYS_DEFAULT,
          examples: [CHAIN_TRANSFERS_DAILY_DAYS_DEFAULT],
        })
        .optional(),
    }),
  "/api/v1/chain/transfer-pairs": () =>
    z.object({
      window: windowSchema(
        ANALYTICS_WINDOWS as [string, ...string[]],
        "7d",
      ).optional(),
      limit: limitSchema(
        CHAIN_TRANSFER_PAIR_LIMIT_MAX,
        CHAIN_TRANSFER_PAIR_LIMIT_DEFAULT,
      ).optional(),
      sort: sortSchema(["volume", "count"] as const, "volume").optional(),
      format: formatSchema().optional(),
    }),
  "/api/v1/chain/stake-flow": () =>
    z.object({
      window: windowSchema(
        ANALYTICS_WINDOWS as [string, ...string[]],
        "7d",
      ).optional(),
      limit: limitSchema(
        CHAIN_STAKE_FLOW_LIMIT_MAX,
        CHAIN_STAKE_FLOW_LIMIT_DEFAULT,
      ).optional(),
      format: formatSchema().optional(),
    }),
  "/api/v1/chain/alpha-volume": () =>
    z.object({
      limit: limitSchema(
        CHAIN_ALPHA_VOLUME_LIMIT_MAX,
        CHAIN_ALPHA_VOLUME_LIMIT_DEFAULT,
      ).optional(),
      format: formatSchema().optional(),
    }),
  "/api/v1/chain/weights": () =>
    z.object({
      window: windowSchema(
        ANALYTICS_WINDOWS as [string, ...string[]],
        "7d",
      ).optional(),
      limit: limitSchema(
        CHAIN_WEIGHTS_LIMIT_MAX,
        CHAIN_WEIGHTS_LIMIT_DEFAULT,
      ).optional(),
      format: formatSchema().optional(),
    }),
  "/api/v1/chain/weights/setters": () =>
    z.object({
      window: windowSchema(
        ANALYTICS_WINDOWS as [string, ...string[]],
        "7d",
      ).optional(),
      limit: limitSchema(
        CHAIN_WEIGHT_SETTERS_LIMIT_MAX,
        CHAIN_WEIGHT_SETTERS_LIMIT_DEFAULT,
      ).optional(),
      format: formatSchema().optional(),
    }),
  "/api/v1/chain/serving": () =>
    z.object({
      window: windowSchema(
        ANALYTICS_WINDOWS as [string, ...string[]],
        "7d",
      ).optional(),
      limit: limitSchema(
        CHAIN_SERVING_LIMIT_MAX,
        CHAIN_SERVING_LIMIT_DEFAULT,
      ).optional(),
      format: formatSchema().optional(),
    }),
  "/api/v1/chain/axon-removals": () =>
    z.object({
      window: windowSchema(
        ANALYTICS_WINDOWS as [string, ...string[]],
        "7d",
      ).optional(),
      limit: limitSchema(
        CHAIN_AXON_REMOVALS_LIMIT_MAX,
        CHAIN_AXON_REMOVALS_LIMIT_DEFAULT,
      ).optional(),
      format: formatSchema().optional(),
    }),
  "/api/v1/chain/prometheus": () =>
    z.object({
      window: windowSchema(
        ANALYTICS_WINDOWS as [string, ...string[]],
        "7d",
      ).optional(),
      limit: limitSchema(
        CHAIN_PROMETHEUS_LIMIT_MAX,
        CHAIN_PROMETHEUS_LIMIT_DEFAULT,
      ).optional(),
      format: formatSchema().optional(),
    }),
  "/api/v1/chain/registrations": () =>
    z.object({
      window: windowSchema(
        ANALYTICS_WINDOWS as [string, ...string[]],
        "7d",
      ).optional(),
      limit: limitSchema(
        CHAIN_REGISTRATIONS_LIMIT_MAX,
        CHAIN_REGISTRATIONS_LIMIT_DEFAULT,
      ).optional(),
      format: formatSchema().optional(),
    }),
  "/api/v1/chain/deregistrations": () =>
    z.object({
      window: windowSchema(
        ANALYTICS_WINDOWS as [string, ...string[]],
        "7d",
      ).optional(),
      limit: limitSchema(
        CHAIN_DEREGISTRATIONS_LIMIT_MAX,
        CHAIN_DEREGISTRATIONS_LIMIT_DEFAULT,
      ).optional(),
      format: formatSchema().optional(),
    }),
  "/api/v1/chain/delegation-returns": () =>
    z.object({
      netuid: netuidSchema().optional(),
      hotkey: accountKeySchema("hotkey")
        .describe(
          "One validator's SS58 hotkey. Without netuid, every subnet where it holds a pool.",
        )
        .meta({
          examples: ["5CS3g6nVJM6ouns8n9buN9CzFf2C1YDHVcVGRcxoirKs2xbV"],
        })
        .optional(),
      window: windowSchema(RETURN_WINDOWS, DEFAULT_RETURN_WINDOW).optional(),
    }),
  "/api/v1/chain/subnet-screener": () =>
    z.object({
      window: windowSchema(RETURN_WINDOWS, DEFAULT_SCREEN_WINDOW).optional(),
      exit_tao: z
        .number()
        .min(0.001)
        .max(SCREEN_EXIT_MAX)
        .describe(
          `Size of the exit that exit_price_impact and exit_cost price, in TAO at spot. Defaults to ${SCREEN_EXIT_TAO}.`,
        )
        .meta({ default: SCREEN_EXIT_TAO, examples: [SCREEN_EXIT_TAO, 2500] })
        .optional(),
      netuids: netuidListSchema().optional(),
      filter: z
        .string()
        .max(1000)
        .regex(SCREEN_FILTER_PATTERN)
        .describe(
          `Up to ${SCREEN_FILTER_MAX} comma-separated conditions, all of which must hold, each metric:op:value with op one of gt, gte, lt or lte. The metrics are the sort columns other than netuid. Fractions are fractions, 0.05 for 5%.`,
        )
        .meta({
          examples: [
            "delegation_tao_return:gt:0,exit_price_impact:lte:0.02,max_drawdown:gte:-0.2",
          ],
        })
        .optional(),
      sort: sortSchema(SCREEN_SORTS, DEFAULT_SCREEN_SORT).optional(),
      order: orderSchema("desc").optional(),
      limit: limitSchema(SCREEN_MAX, SCREEN_LIMIT).optional(),
      cursor: z
        .string()
        .max(64)
        .regex(SCREEN_CURSOR_PATTERN)
        .describe(
          "Pass next_cursor verbatim with the same window, filters, sort and order.",
        )
        .meta({ examples: ["0.0123:64"] })
        .optional(),
      format: formatSchema().optional(),
    }),
  "/api/v1/chain/subnet-changes": () =>
    z.object({
      netuid: netuidSchema().optional(),
      kind: kindSchema(TIMELINE_KINDS).optional(),
      from_block: blockBoundSchema("first").optional(),
      to_block: blockBoundSchema("last").optional(),
      since: z.iso
        .datetime({ offset: true })
        .describe(
          "Earliest instant, including the offset." + orderingNote("first"),
        )
        .meta({ examples: ["2026-12-14T00:00:00Z"] })
        .optional(),
      until: z.iso
        .datetime({ offset: true })
        .describe(
          "Latest instant, including the offset." + orderingNote("last"),
        )
        .meta({ examples: ["2026-12-14T23:59:59Z"] })
        .optional(),
      cursor: z
        .string()
        .max(39)
        .regex(/^\d+\.\d+\.\d+$/)
        .describe("Pass next_cursor verbatim with the same filters.")
        .meta({ examples: ["9722595.92.0"] })
        .optional(),
      limit: limitSchema(CHANGE_MAX, CHANGE_LIMIT).optional(),
    }),
  "/api/v1/chain/watchlist-changes": () =>
    z.object({
      netuids: z
        .string()
        .max(WATCH_NETUIDS_MAX * 6 - 1)
        .regex(NETUID_LIST_PATTERN)
        .describe(
          `Comma-separated subnet ids to watch, 1 to ${WATCH_NETUIDS_MAX} of them, each 0-65535.`,
        )
        .meta({ examples: ["1,7,64"] }),
      kinds: z
        .string()
        .max(400)
        .regex(/^[a-z_]+(,[a-z_]+)*$/)
        .describe(
          `Comma-separated change kinds. Every kind when omitted: ${WATCH_CHANGE_KINDS.join(", ")}.`,
        )
        .meta({ examples: ["deregistered,owner_changed,net_flow"] })
        .optional(),
      since: z.iso
        .datetime({ offset: true })
        .describe(
          "Earliest instant, including the offset. Defaults to 24 hours before until, and spans 7 days at most." +
            orderingNote("first"),
        )
        .meta({ examples: ["2026-12-21T00:00:00Z"] })
        .optional(),
      until: z.iso
        .datetime({ offset: true })
        .describe(
          "Latest instant, including the offset. Defaults to now." +
            orderingNote("last"),
        )
        .meta({ examples: ["2026-12-22T00:00:00Z"] })
        .optional(),
      min_flow_tao: z
        .number()
        .min(0)
        .describe(
          `Smallest net stake flow to list, in TAO either way. Defaults to ${DEFAULT_MIN_FLOW_TAO}.`,
        )
        .meta({ examples: [DEFAULT_MIN_FLOW_TAO] })
        .optional(),
      min_move_tao: z
        .number()
        .min(MIN_MOVE_TAO_FLOOR)
        .describe(
          `Smallest single stake movement to list, in TAO, ${MIN_MOVE_TAO_FLOOR} at least. Defaults to ${DEFAULT_MIN_MOVE_TAO}.`,
        )
        .meta({ examples: [DEFAULT_MIN_MOVE_TAO] })
        .optional(),
      min_change_pct: z
        .number()
        .min(0)
        .describe(
          `Smallest liquidity or emission change to list, in percent either way. Defaults to ${DEFAULT_MIN_CHANGE_PCT}.`,
        )
        .meta({ examples: [DEFAULT_MIN_CHANGE_PCT] })
        .optional(),
      cursor: z
        .string()
        .max(39)
        .regex(/^\d+\.\d+\.\d+$/)
        .describe(
          "Pass next_cursor verbatim, with the same filters and the until the first page returned.",
        )
        .meta({ examples: ["9722595.92.0"] })
        .optional(),
      limit: limitSchema(WATCH_CHANGE_MAX, WATCH_CHANGE_LIMIT).optional(),
    }),
  // The five-value window, not the 7d/30d the per-UID feed above takes: a
  // SUBNET registers or deregisters a handful of times in its life, so a 7d
  // default would answer "nothing happened" almost always. Defaults to `all`
  // for the same reason.
  // No `offset`: the chain feeds do not page, and with a 1000 ceiling over a
  // few-hundred-row table the whole network's lifecycle fits in one request.
  "/api/v1/chain/subnet-lifecycle": () =>
    z.object({
      window: windowSchema(
        HISTORY_WINDOWS as [string, ...string[]],
        "all",
      ).optional(),
      limit: limitSchema(
        CHAIN_SUBNET_LIFECYCLE_LIMIT_MAX,
        CHAIN_SUBNET_LIFECYCLE_LIMIT_DEFAULT,
      ).optional(),
      format: formatSchema().optional(),
    }),
  "/api/v1/chain/stake-transfers": () =>
    z.object({
      window: windowSchema(
        ANALYTICS_WINDOWS as [string, ...string[]],
        "7d",
      ).optional(),
      limit: limitSchema(
        CHAIN_STAKE_TRANSFERS_LIMIT_MAX,
        CHAIN_STAKE_TRANSFERS_LIMIT_DEFAULT,
      ).optional(),
      format: formatSchema().optional(),
    }),
  "/api/v1/chain/stake-moves": () =>
    z.object({
      window: windowSchema(
        ANALYTICS_WINDOWS as [string, ...string[]],
        "7d",
      ).optional(),
      limit: limitSchema(
        CHAIN_STAKE_MOVES_LIMIT_MAX,
        CHAIN_STAKE_MOVES_LIMIT_DEFAULT,
      ).optional(),
      format: formatSchema().optional(),
    }),
  "/api/v1/chain/fees": () =>
    z.object({
      window: windowSchema(
        ANALYTICS_WINDOWS as [string, ...string[]],
        "7d",
      ).optional(),
      limit: limitSchema(
        CHAIN_FEES_LIMIT_MAX,
        CHAIN_FEES_LIMIT_DEFAULT,
      ).optional(),
      call_module: z.string().max(CHAIN_CALL_MODULE_MAX_LENGTH).optional(),
      format: formatSchema().optional(),
    }),
  "/api/v1/chain/concentration/subnets": () =>
    z.object({
      lens: z
        .enum([
          "emission",
          "stake",
          "entity_emission",
          "entity_stake",
          "validator_stake",
        ] as const)
        .optional()
        .describe(CONCENTRATION_LENS_DESCRIPTION),
      sort: sortSchema(
        [
          "nakamoto_coefficient",
          "gini",
          "holders",
          "top_1pct_share",
          "total",
          "netuid",
        ] as const,
        "nakamoto_coefficient",
      ).optional(),
      order: orderSchema().optional().describe(CONCENTRATION_ORDER_DESCRIPTION),
      limit: limitSchema(
        CHAIN_CONCENTRATION_SUBNETS_LIMIT_MAX,
        CHAIN_CONCENTRATION_SUBNETS_LIMIT_DEFAULT,
      ).optional(),
    }),
  "/api/v1/chain/identity-history": () =>
    z.object({
      limit: limitSchema(
        CHAIN_IDENTITY_HISTORY_LIMIT_MAX,
        CHAIN_IDENTITY_HISTORY_LIMIT_DEFAULT,
      ).optional(),
    }),
  "/api/v1/chain/turnover": () =>
    z.object({
      window: windowSchema(
        TREND_WINDOWS as [string, ...string[]],
        "30d",
      ).optional(),
      limit: limitSchema(
        CHAIN_TURNOVER_LIMIT_MAX,
        CHAIN_TURNOVER_LIMIT_DEFAULT,
      ).optional(),
      offset: offsetSchema()
        .describe(
          "Ranked subnets to skip. Start at 0 and advance by the number returned until reaching subnet_count. Restart if the snapshot dates change.",
        )
        .optional(),
      format: formatSchema().optional(),
    }),
  "/api/v1/subnets/{netuid}/uptime": () =>
    z.object({
      window: windowSchema(
        UPTIME_WINDOWS as [string, ...string[]],
        "90d",
      ).optional(),
      min_samples: z.int().min(0).optional(),
      format: formatSchema().optional(),
    }),
  "/api/v1/registry/leaderboards": () =>
    z.object({
      board: z
        .enum([
          "healthiest",
          "fastest-rpc",
          "most-complete",
          "most-enriched",
          "fastest-growing",
          "most-reliable",
          "open-slots",
          "cheapest-registration",
          "highest-emission",
          "validator-headroom",
          "biggest-alpha-gain-1d",
          "biggest-alpha-gain-7d",
        ] as const)
        .optional(),
      limit: limitSchema(
        LEADERBOARDS_LIMIT_MAX,
        LEADERBOARDS_LIMIT_DEFAULT,
      ).optional(),
    }),
  "/api/v1/compare": () =>
    z.object({
      netuids: netuidListSchema().optional(),
      dimensions: z.string().optional(),
    }),
  "/api/v1/compare/validators": () =>
    z.object({
      hotkeys: z
        .string()
        .regex(
          /^[1-9A-HJ-NP-Za-km-z]{47,48}(,[1-9A-HJ-NP-Za-km-z]{47,48}){0,15}$/,
        )
        .max(783)
        .optional(),
      netuid: netuidSchema().optional(),
    }),
  "/api/v1/rpc/usage": () =>
    z.object({
      window: windowSchema(
        ANALYTICS_WINDOWS as [string, ...string[]],
        "7d",
      ).optional(),
    }),
}) satisfies Record<string, z.ZodObject>;
