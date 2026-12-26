import { AsyncLocalStorage } from "node:async_hooks";
import { blockEventRevisions } from "../src/block-event-cache.ts";
import type {
  AppExecutionContext,
  AppScheduledEvent,
} from "./runtime-context.ts";
import { selectedNativeProducerStore } from "../src/native-producer-store.ts";
import {
  chainFirehoseService,
  ChainFirehoseUnavailableError,
} from "../src/chain-firehose-service.ts";
import { createAccountIdentitySyncReporter } from "../src/account-identity-sync-diagnostics.ts";
const reportAccountIdentitySyncFailure = createAccountIdentitySyncReporter();
import { RetainedHistoryUnavailableError } from "../src/retained-history-store.ts";
import { withArchiveObjects } from "../src/archive-object-store.ts";
import { handleNativeStoreExportRequest } from "../src/native-store-export.ts";
import { recordMatchedUsageRollup } from "./usage-rollup.ts";
export { flushUsageRollup, usageRollupBufferSize } from "./usage-rollup.ts";
import { scheduleExceptionEvent } from "./request-lifecycle.ts";
import { withResponseTiming } from "./request-lifecycle.ts";
import {
  withRequestUsageTelemetry,
  auditRouteResponse,
  markRequestAuthTier,
  markRequestErrorCode,
} from "./request-lifecycle.ts";
export {
  markRequestAuthTier,
  markRequestErrorCode,
} from "./request-lifecycle.ts";
import {
  X402_RESPONSE_HEADER,
  X402_SIGNATURE_HEADER,
  x402Manifest,
  paymentRequirements,
  paymentRequiredResponse,
  resolveX402Config,
  verifyAndSettle,
  x402PriceFor,
  x402RequiresPayment,
} from "../src/x402.ts";
import { resolveX402SupportedConfig } from "../src/x402-supported.ts";
import {
  ANONYMOUS_EXPORT_MINUTE_COST,
  routeCost,
} from "../src/route-cost-weights.ts";
import { malformedPathParameter } from "../src/path-parameter-hint.ts";
import { unknownBlockMessage } from "../src/chain-core-detail.ts";
import {
  selectedX402AttemptStore,
  x402AttemptStoreReady,
} from "../src/x402-attempt-store.ts";
import { DEFAULT_ACCOUNT_KIND, type AccountKind } from "../src/account-kind.ts";
import { economicsFieldSources } from "../src/economics-field-sources.ts";
import { rollupChainConcentration } from "../src/chain-concentration-rollup.ts";
import { selectedChainConcentrationStore } from "../src/chain-concentration-store.ts";
import { storeBoolean, type ProducerStore } from "../src/producer-store.ts";
import {
  API_ROUTES,
  CATALOG_JSON_LIMITS,
  PUBLIC_ARTIFACTS,
  artifactPathFromTemplate,
  compileRoutePattern,
  contractPathForPathname,
  liveOnlyArtifactRoute,
} from "../src/contracts.ts";
import {
  CHAIN_FIREHOSE_RECONNECT_MS,
  isDurableObjectReset,
} from "../src/durable-object-reset.ts";

type Row = Record<string, unknown>;

/**
 * No stored artifact to read.
 *
 * The live-only routes assigned a bare `{ ok: false }` here, which typed fine
 * while the slot was `Record<string, any>` -- and the shared failure path below
 * reads `artifact.code`, `.message` and `.status` off it. Those branches always
 * set `live`, so the read never happened; the invariant was real and nothing
 * stated it. A COMPLETE sentinel makes the slot exactly `StorageReadResult`,
 * and if that invariant ever breaks the caller gets this 404 instead of an
 * error response built from three `undefined`s (#10782).
 */
const NO_STORED_ARTIFACT: StorageReadError = {
  ok: false,
  status: 404,
  code: "not_found",
  message: "No stored artifact for this route (live-only).",
};

/**
 * The three diagnostics headers a served artifact advertises (#8301), or none.
 *
 * `source`, `storage_tier` and `resolution` exist only on the SUCCESS arm of a
 * `StorageReadResult`. Reading them straight off the union compiled while the
 * slot was a bag, and the envelope relied on `envelopeResponse` dropping the
 * three `undefined`s it got back on a live-only response. That is still the
 * behaviour -- a response with no artifact behind it omits all three rather
 * than asserting a tier it did not read -- it is just stated here now, once,
 * instead of being a property of what the header writer happens to do with
 * `undefined` (#10782).
 */
function artifactDiagnosticHeaders(
  artifact: StorageReadResult,
): Record<string, string> {
  if (!artifact.ok) return {};
  return {
    [X_METAGRAPH_ARTIFACT_SOURCE_HEADER]: artifact.source,
    "x-metagraph-storage-tier": artifact.storage_tier,
    ...(artifact.resolution
      ? { [X_METAGRAPH_ARTIFACT_RESOLUTION_HEADER]: artifact.resolution }
      : {}),
  };
}

/** The row under an untyped value, or null. */
function rowOf(value: unknown): Row | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Row)
    : null;
}

/** The rows under an untyped value, or empty. */
function rowsOf(value: unknown): Row[] {
  return Array.isArray(value) ? (value as Row[]) : [];
}

/**
 * The items under an untyped value, or empty.
 *
 * `rowsOf` with the row claim withheld, and that is the whole difference: a
 * `value is T` filter only narrows when `T` is assignable to the array's
 * element type, and an INTERFACE is never assignable to `Row` -- TypeScript
 * keeps interfaces open to declaration merging, so it will not grant them an
 * index signature. Filtering a `Row[]` with a predicate therefore picks
 * `filter`'s non-narrowing overload and hands back `Row[]` while looking like
 * it worked (#10782).
 */
function itemsOf(value: unknown): unknown[] {
  return Array.isArray(value) ? (value as unknown[]) : [];
}

/** An integer, or null. `Number.isInteger` is not a type predicate, so the
 *  `typeof` is what lets the value be used as a number afterwards. */
function intOf(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) ? value : null;
}

/** A non-empty string, or null -- the exact reading `value || null` had while
 *  the value was `any`, now stated where a caller can rely on it. */
function stringOf(value: unknown): string | null {
  return typeof value === "string" && value !== "" ? value : null;
}

/**
 * A thrown value's message.
 *
 * `catch` binds `unknown`, and reading `.message` off it through a `Row` cast
 * was the shape that let a thrown STRING or a rejected non-Error render as
 * `undefined` in a log line and an error body. `String(value)` is the honest
 * fallback: something was thrown, and this says what (#10782).
 */
function errorMessage(value: unknown): string {
  return value instanceof Error ? value.message : String(value);
}
// Loose ctx shape (matches request-handlers/analytics.ts's own EdgeCacheCtx) --
// call sites here sometimes pass a real Workers-runtime ExecutionContext,
// sometimes {} (e.g. handleScheduled's default), so a full ExecutionContext
// isn't required to satisfy every caller.
type Ctx = {
  waitUntil?: (promise: Promise<unknown>) => void;
  /**
   * Set only by the method gate's own existence probe (see `pathResolves`). It
   * suppresses the side effects a real request has -- usage rollup, rate-limit charge --
   * so asking "does this path exist" cannot be mistaken for someone having called it.
   */
  methodProbe?: boolean;
};
/**
 * The Workers Cache API, or null where there isn't one.
 *
 * `caches` IS in the generated types -- `declare const caches: CacheStorage`
 * in worker-configuration.d.ts -- which is not what the comment here used to
 * say while it reached the global through a cast on `globalThis`.
 *
 * That cast was carrying a second job, though, and it is why this is a
 * function rather than a plain reference: outside the Workers runtime the
 * identifier is not merely undefined, it is UNDECLARED, so naming it throws
 * `ReferenceError` before any `?.` can help -- which is exactly what the test
 * suite does. Reading it off `globalThis` turned that into a property access
 * on an object that simply lacked the key. `typeof` is the narrowing that
 * survives both, and it keeps the real `CacheStorage` type.
 */
function edgeCacheStore(): Cache | null {
  return typeof caches === "undefined" ? null : caches.default;
}

/** A key paired with the store, or null where the runtime has no cache. */
function cacheableWith(key: Request): { store: Cache; key: Request } | null {
  const store = edgeCacheStore();
  return store ? { store, key } : null;
}
import {
  recordExceptionEvent,
  recordUsageEvent,
} from "../src/usage-telemetry.ts";

import {
  loadLatestLaneHealth,
  recordLaneVerdict,
  type LaneHealthDb,
  type LaneVerdict,
} from "../src/lane-health.ts";
import {
  lanesDue,
  lastRunFromLaneHealth,
  type ScheduledLane,
} from "../src/lane-scheduler.ts";
import {
  runDueStalenessWatchdogs,
  type StalenessWatchdogLane,
} from "../src/staleness-watchdog-heartbeat.ts";
import {
  handleDeadLetterBatch,
  isDeadLetterQueue,
} from "../src/dead-letter.ts";
import {
  PROBE_JOBS_QUEUE,
  type ProbeJobType,
} from "../schemas-src/probe-jobs.ts";
import {
  asJsonObject,
  readJsonObjectBody,
} from "../schemas-src/json-request.ts";
import {
  declineUnknownProbeJobs,
  partitionProbeJobs,
} from "../src/probe-jobs.ts";
import {
  applyQueryFilters,
  canonicalListSearch,
  paginationLinkHeader,
  queryCollectionConfig,
} from "./list-query.ts";
import {
  parseSectionsParam,
  projectSections,
} from "../src/section-projection.ts";
import { SUBNET_DETAIL_SECTIONS } from "../schemas-src/routes/subnet-detail.ts";
import { SUBNET_OVERVIEW_SECTIONS } from "../schemas-src/routes/subnet-overview.ts";
import { SUBNET_PROFILE_SECTIONS } from "../schemas-src/routes/subnet-profiles.ts";
import { AbuseScanAnomaliesResponseSchema } from "../schemas-src/internal-wire.ts";

/**
 * Route id -> the sections that route serves (#10600).
 *
 * Keyed on the matched route id rather than the path so the lookup cannot drift
 * from the router, and read off each artifact's own schema rather than restated
 * -- the same vocabulary the published parameter validates against, so the edge
 * and the handler cannot disagree about what `sections=economics` means.
 */
const SECTION_VOCABULARIES: Record<string, readonly string[] | undefined> = {
  "subnet-detail": SUBNET_DETAIL_SECTIONS,
  "subnet-profile": SUBNET_PROFILE_SECTIONS,
  "subnet-overview": SUBNET_OVERVIEW_SECTIONS,
};
import { csvRequested, csvResponse } from "./csv.ts";
import {
  apiHeaders,
  errorResponse,
  EXPOSED_RESPONSE_HEADERS_VALUE,
  exposeCustomResponseHeaders,
  ifNoneMatchSatisfied,
  isPathUnder,
  METAGRAPH_SETTLED_SHORT_CACHE,
  weakEtag,
  withCacheStatus,
  X_METAGRAPH_ARTIFACT_RESOLUTION_HEADER,
  X_METAGRAPH_ARTIFACT_SOURCE_HEADER,
  type CacheProfile,
  type SettledShortCacheResponse,
  readBoundedRequestText,
} from "./http.ts";
import {
  latestPointer,
  logEvent,
  readArtifact,
  readHealthKv,
  readR2Object,
} from "./storage.ts";
import type { StorageReadError, StorageReadResult } from "./storage.ts";
import {
  contractStaleness,
  contractVersion,
  dataResponse,
  envelopeResponse,
  publishedAt,
} from "./responses.ts";
import {
  A2A_CARD_PATH,
  A2A_ENDPOINT_PATH,
} from "./request-handlers/a2a-paths.ts";
import { BOT_KEY_DIRECTORY_PATH } from "../src/web-bot-auth-paths.ts";
import {
  BADGE_SVG_PATTERN,
  homepageResponse,
  apiCatalogResponse,
  mcpServerCardResponse,
  agentToolsResponse,
  handleBadgeSvgRequest,
} from "./request-handlers/discovery.ts";
import {
  analyticsQueryError,
  configureAnalytics,
  edgeCacheScope,
  handleBulkHealthTrends,
  handleChainActivity,
  handleChainAlphaVolume,
  handleChainAxonRemovals,
  handleChainCalls,
  handleChainDeregistrations,
  handleChainSubnetChanges,
  handleDelegationReturns,
  handleWatchlistChanges,
  handleChainSubnetLifecycle,
  handleChainFees,
  handleChainPrometheus,
  handleChainRegistrations,
  handleChainServing,
  handleChainSigners,
  handleChainStakeFlow,
  handleChainStakeMoves,
  handleChainStakeTransfers,
  handleChainTransferPairs,
  handleChainTransfers,
  handleChainWeightSetters,
  handleChainWeights,
  handleGlobalIncidents,
  handleHealthIncidents,
  handleHealthPercentiles,
  handleHealthTrends,
  resolveGlobalIncidentsForFeed,
  withEdgeCache,
} from "./request-handlers/analytics.ts";
import {
  ACCOUNT_EDGE_CACHE_LABEL,
  accountCacheStamp,
  accountEdgeCacheEligible,
} from "./account-edge-cache.ts";
import { parseRouteQuery, routeQuery, routeText } from "../src/route-query.ts";
import {
  DataApiTierCapacityError,
  readExplorerDirectoryCacheStamp,
  hasNeuronCapitalPolicy,
  normalizeNeuronCapitalForRoute,
  rejectCapacityRefusal,
} from "./data-api-tier.ts";
import {
  ACCOUNT_HOLDER_DIRECTORY_CACHE_LABEL,
  VALIDATOR_OPERATOR_DIRECTORY_CACHE_LABEL,
} from "./request-handlers/explorer-directories.ts";
import { handleSubnetEmissionRecipients } from "./request-handlers/emission-recipients.ts";
import {
  DEGRADED_HEADER,
  degradedSince,
  degradedSnapshot,
  labelDegradedResponse,
} from "./edge-cache.ts";

import {
  handleSubnetMetagraph,
  handleNeuron,
  handleSubnetHyperparams,
  handleSubnetHyperparamsHistory,
  handleSubnetLifecycle,
  handleSubnetValidators,
  handleSubnetEventSummary,
  handleSubnetEvents,
  handleNeuronHistory,
  handleSubnetHistory,
  handleSubnetIdentityHistory,
  handleSubnetConcentration,
  handleSubnetConcentrationHistory,
  handleSubnetPerformanceHistory,
  handleSubnetEmissionSplitHistory,
  handleSubnetOwnerCapture,
  canonicalSubnetOwnerCaptureCachePath,
  handleSubnetTreasury,
  handleSubnetCostToParticipate,
  handleSubnetMinerFairness,
  canonicalSubnetMinerFairnessCachePath,
  handleSubnetYieldHistory,
  handleChainConcentration,
  handleChainConcentrationSubnets,
  handleChainPerformance,
  handleChainIdentityHistory,
  canonicalChainIdentityHistoryCachePath,
  handleSelfHealth,
  handleChainYield,
  canonicalSubnetHistoryCachePath,
  canonicalValidatorHistoryCachePath,
  canonicalSubnetConcentrationHistoryCachePath,
  canonicalSubnetPerformanceHistoryCachePath,
  canonicalSubnetEmissionSplitHistoryCachePath,
  canonicalSubnetYieldHistoryCachePath,
  handleSubnetTurnover,
  canonicalSubnetTurnoverCachePath,
  handleSubnetStakeFlow,
  canonicalChainRevenueCoverageCachePath,
  canonicalSubnetStakeFlowCachePath,
  handleSubnetAlphaVolume,
  handleSubnetOhlc,
  handleSubnetStakeQuote,
  handleSubnetValidatorEconomics,
  handleValidatorEconomicsRanking,
  handleSubnetValidatorEconomicsHistory,
  handleSubnetRecycled,
  handleSubnetRevenue,
  handleSubnetWallets,
  handleSubnetOwnerCut,
  handleChainRevenueCoverage,
  handleSubnetBurn,
  handleChainBurn,
  handleChainHolders,
  handleChainConcentrationHistory,
  handleEmissionChanges,
  handleFailureReasons,
  handleIndexerLag,
  handleTaoUsd,
  handleSubnetSurfaceHistory,
  handleAttributionCandidatesReview,
  handleSubnetDeregistrationHistory,
  handleSubnetPipelineHistory,
  handleSubnetPriceShareComposition,
  handleSubnetBurnHistory,
  handleSubnetHolders,
  handleCrowdloan,
  handleCrowdloans,
  handleSubnetLease,
  handleSubnetMechanisms,
  handleSubnetAlphaDividends,
  handleSubnetWeightSimilarity,
  handleSubnetWeightMatrix,
  handleAccountLocks,
  handleAccountBalanceHistory,
  handleAccountPerformance,
  handleAccountAutostake,
  handlePendingColdkeySwaps,
  handleAccountColdkeySwap,
  handleAccountProxies,
  handleAccountMultisigs,
  handleAccountRelations,
  handleAdminActions,
  handleBasketCoverage,
  handleBasketReturns,
  handleChainBaskets,
  handleSubnetBaskets,
  handleValidatorBasket,
  handleValidatorBasketHistory,
  handleSubnetGamma,
  handleSubnetGammaHistory,
  handleChainGamma,
  handleGammaDeposits,
  handleGammaSpends,
  handleAccountGamma,
  handleSubnetServices,
  handleSubnetEmissionSplit,
  handleChainEmissionSplits,
  handleSubnetPool,
  handleChainEconomics,
  handleSwapQuote,
  handleStakeFee,
  handleAccountBaskets,
  handleAccountLending,
  handleSubnetLending,
  handleValidatorBasketLive,
  handleSubnetWeightDelegates,
  handleSubnetCommitments,
  handleSubnetHotkeyCommitment,
  handleSubnetAlphaPools,
  handleAlphaPoolHolders,
  handleAlphaPoolHistory,
  handleSubnetOwnerLinks,
  handleSubnetTimeline,
  handleSubnetInsiderScore,
  handleSubnetInsiderScoreHistory,
  handleChainInsiderScores,
  handleSubnetInsiderSignals,
  handleSubnetSwap,
  handleSubnetAlphaAssets,
  handleSubnetCollateral,
  handleSubnetWeightCommits,
  handleSubnetLimitOrders,
  handleSubnetWeights,
  canonicalSubnetWeightsCachePath,
  handleSubnetWeightSetters,
  canonicalSubnetWeightSettersCachePath,
  handleSubnetServing,
  canonicalSubnetServingCachePath,
  handleSubnetPrometheus,
  canonicalSubnetPrometheusCachePath,
  handleSubnetStakeMoves,
  canonicalSubnetStakeMovesCachePath,
  handleSubnetStakeTransfers,
  canonicalSubnetStakeTransfersCachePath,
  handleSubnetRegistrations,
  canonicalSubnetRegistrationsCachePath,
  handleSubnetAxonRemovals,
  canonicalSubnetAxonRemovalsCachePath,
  handleSubnetDeregistrations,
  canonicalSubnetDeregistrationsCachePath,
  handleSubnetYield,
  handleSubnetPerformance,
  handleSubnetIdleStake,
  handleChainIdleStake,
  handleSubnetMovers,
  canonicalSubnetMoversCachePath,
  handleChainTurnover,
  canonicalChainTurnoverCachePath,
  handleGlobalValidators,
  canonicalGlobalValidatorsCachePath,
  handleValidatorOperatorDirectory,
  handleAccountsList,
  handleAccountHolderDirectory,
  canonicalAccountsListCachePath,
  handleTopHoldersList,
  canonicalTopHoldersCachePath,
  handleValidatorDetail,
  handleValidatorNominators,
  handleValidatorHistory,
  canonicalSubnetMetagraphCachePath,
  canonicalSubnetValidatorsCachePath,
  canonicalSubnetYieldCachePath,
  handleAccount,
  handleAccountHistory,
  handleAccountBalance,
  handleAccountBalances,
  handleAccountRootClaim,
  handleAccountChildren,
  handleAccountParents,
  handleAccountEntities,
  handleAccountEvents,
  handleAccountExtrinsics,
  handleAccountTransfers,
  handleAccountCounterparties,
  handleAccountFunding,
  handleAccountStakeFlow,
  handleAccountStakeMoves,
  handleAccountWeightSetters,
  handleAccountRegistrations,
  handleAccountServing,
  handleAccountDeregistrations,
  handleAccountPrometheus,
  handleAccountAxonRemovals,
  handleAccountSubnets,
  handleAccountPortfolio,
  handleAccountPositions,
  handleAccountPositionHistory,
  handleAccountIdentity,
  handleAccountIdentityHistory,
  handleBlocks,
  handleBlocksSummary,
  handleBlock,
  handleBlockExtrinsics,
  handleBlockEvents,
  chainDetailGapResponse,
  handleExtrinsics,
  handleExtrinsic,
  handleSudo,
  handleSudoKey,
  handleEvmAddressMapping,
  handleEvmTransaction,
  handleEvmTransactions,
  handleChainTransfersDaily,
  handleNetworkParameters,
  handleRandomnessStatus,
  handleGovernanceConfigChanges,
  handleRuntime,
  handleRuntimeVersion,
} from "./request-handlers/entities.ts";
import {
  canonicalCompareCachePath,
  canonicalEconomicsTrendsCachePath,
  canonicalLeaderboardsCachePath,
  canonicalTrajectoryCachePath,
  canonicalUptimeCachePath,
  configureAnalyticsRoutes,
  handleCompare,
  handleCompareValidators,
  handleDomains,
  handleDomainSummary,
  handleEconomicsTrends,
  handleEmissionPipeline,
  handleDeregistrationRanking,
  handleChainTokenomics,
  handleLeaderboards,
  handleTrajectory,
  handleUptime,
} from "./request-handlers/analytics-routes.ts";
import { handleSubnetScreener } from "./request-handlers/subnet-screener.ts";
import {
  classifyUpstreamAttempt,
  configureRpcProxy,
  graphqlRateLimited,
  handleRpcProxyRequest,
  handleRpcUsage,
  handleSurfaceVerify,
  isPrivateOrLocalHostname,
  isRpcEndpointEjected,
  orderSafeRpcEndpoints,
  proxyWithFailover,
  readRpcPoolArtifact,
  recordRpcFailure,
  recordRpcSuccess,
  rpcCachePolicy,
  RPC_POOL_ARTIFACT_TTL_MS,
  selectSafeRpcEndpoint,
  weightedPickEndpoint,
} from "./request-handlers/rpc-proxy.ts";
import { handleFullnodeRpcProxyRequest } from "./request-handlers/fullnode-rpc-proxy.ts";
import {
  buildChangeEvent,
  deliverChangeEvent,
  deliveryRecordFor,
  eventMatchesFilters,
  webhookEventId,
  resolveWebhookHostnamesWithDoh,
  generateSecret,
  mapBounded,
  generateSubscriptionId,
  isValidSubscriptionId,
  publicSubscriptionView,
  summarizeDeliveryRecords,
  WEBHOOK_REDELIVERY_LIST_LIMIT,
  timingSafeEqual,
  validateSubscriptionInput,
  WEBHOOK_DELIVERY_TTL_SECONDS,
  WEBHOOK_EVENT_ID_HEADER,
  WEBHOOK_IDEMPOTENCY_HEADER,
  WEBHOOK_SECRET_HEADER,
  WEBHOOK_SIGNATURE_HEADER,
} from "../src/webhooks.ts";
import {
  classifyWebhookBatch,
  groupWebhookBatchBySubscription,
  planWebhookFanOut,
  shouldDispatchChangeEvent,
  WEBHOOK_DELIVERY_CONCURRENCY,
  WEBHOOK_DELIVERY_HTTP_ATTEMPTS,
  WEBHOOK_LAST_DISPATCHED_KEY,
  webhookDeliveryDisposition,
  webhookRetryDelaySeconds,
  WEBHOOK_QUEUE_MAX_ATTEMPTS,
} from "../src/webhook-queue.ts";
import {
  selectedWebhookStore,
  WebhookCapacityError,
  type WebhookStore,
} from "../src/webhook-store.ts";
import { buildSearchResolve } from "../src/identifier-resolver.ts";
import {
  ALERT_TRIGGER_CREATE_TOKEN_HEADER,
  ALERT_TRIGGER_OWNER_TOKEN_HEADER,
} from "../src/alert-triggers.ts";
import {
  GATE_PARAM_SOURCES,
  gateParamChanges,
  subnetEnabledChanges,
  type GateParam,
  type GateParamReading,
} from "../src/emission-gate-history.ts";
import {
  EMA_FROZEN_BASELINE_BLOCK,
  FLOW_PARAM_ITEMS,
  emaAdvancedEvents,
  flowParamEvents,
  type FlowParamItem,
  type FlowParamObservation,
} from "../src/emission-flow-monitor.ts";
import {
  KV_HEALTH_META,
  KV_HEALTH_RPC_POOL,
  pruneHealthHistory,
  rollupDailyUptime,
  runHealthProber,
  writeSubnetSnapshot,
} from "../src/health-prober.ts";
import { KV_ECONOMICS_CURRENT } from "../src/kv-keys.ts";
import { readCachedNetworkParametersSnapshot } from "../src/network-parameters.ts";
import {
  mergeFreshness,
  mergeRpcEndpoints,
  overlayArtifactEndpoints,
  overlayCatalogDetail,
  overlayCatalogIndex,
  overlayOverviewHealth,
  overlayRpcPoolEligibility,
  overlaySubnetEconomics,
  overlaySubnetHealth,
  resolveLiveEconomics,
  resolveLiveHealth,
  withSpotPricedEconomics,
} from "../src/health-serving.ts";
import {
  deriveNetuidGroupedAliases,
  derivePreviouslyKnownAs,
  overlayPreviouslyKnownAs,
} from "../src/subnet-identity-history.ts";
import { chainEventsQueryError } from "../src/chain-events-cold-tier.ts";
import {
  type BlockChainEventsPayload,
  type ColdTierAnswer,
  parseCachedColdTierAnswer,
  chainEventsQueryFromUrl,
  coldTierChainEventsPayload,
  degradedChainEventsPayload,
  hotTierBlockChainEvents,
} from "../src/chain-events-degraded.ts";
import { markDataApiTierFallbackResponse } from "./request-handlers/analytics.ts";
import { loadGlobalOperationalHealth } from "../src/global-operational-health.ts";
import {
  CHAIN_FIREHOSE_CAP_HEADER,
  CHAIN_FIREHOSE_INGEST_TOKEN_HEADER,
  ChainFirehoseHub,
} from "./chain-firehose-hub.ts";
import { McpSessionHub } from "./mcp-session-hub.ts";
import { AlerterHub } from "./alerter-hub.ts";
import { SubnetStatusHub } from "./subnet-status-hub.ts";
import {
  handleFeedRequest,
  resolveFeedFormat,
  type FeedItem,
  type FeedSources,
} from "../src/feeds.ts";
import { handleBadgeRequest } from "../src/badge.ts";
import { handleOgImage } from "../src/og-image.ts";
import { handleEntityOgImage, edgeCardCache } from "../src/og-entity-card.ts";
import { handleIconProxy } from "../src/icon-proxy.ts";
import { maskRouteParams } from "../src/route-label.ts";
import { sampleEmissionGateWithFailover } from "../src/emission-gate-sampler.ts";
import { checkEmissionDriftWithFailover } from "../src/emission-drift-check.ts";
import { emissionRpcUrls } from "../src/emission-rpc.ts";
import { runFinneyRuntimeWatchdog } from "../src/finney-runtime-watchdog.ts";
import { refreshLiveEconomics } from "../src/live-economics-refresh.ts";
import { runNeuronsStalenessWatchdog } from "../src/neurons-staleness-watchdog.ts";
import { runLaneAlarm } from "../src/lane-alarm.ts";
import { runProjectionStalenessWatchdog } from "../src/projection-staleness-watchdog.ts";
import { isFinneySs58Address } from "../src/finney-ss58.ts";
import { safeBlockNumber } from "../src/history-readers.ts";
import { isU16Netuid } from "../src/subnet-recycled.ts";
import { runSubnetBurnCoverageWatchdog } from "../src/subnet-burn-coverage-watchdog.ts";
import { chainViewsStore } from "../src/chain-core-read.ts";
import {
  readChainDetailHead,
  runChainDetailStalenessWatchdog,
} from "../src/chain-detail-staleness-watchdog.ts";
import { runRegistrySyncLane } from "../src/registry-sync-lane.ts";
import { runRegistryResyncLane } from "../src/registry-resync-lane.ts";
import { runDailySeriesCoverageWatchdog } from "../src/daily-series-coverage-watchdog.ts";
import { runAxonAnnouncementWatchdog } from "../src/axon-announcement-watchdog.ts";
import { runDegenerateOutputWatchdog } from "../src/degenerate-output-watchdog.ts";
import { runSubnetLifecycleLane } from "../src/subnet-lifecycle.ts";
import { runSubnetDeregistrationDailyLane } from "../src/subnet-deregistration-daily.ts";
import { recoverDeregistrationClose } from "../src/subnet-deregistration-recovery.ts";
import {
  insiderDailyFillDue,
  runSubnetInsiderDailyLane,
} from "../src/insider-daily.ts";
import { resolveEmissionPipelineEconomics } from "../src/emission-pipeline-surface.ts";
import { runTopHoldersStalenessWatchdog } from "../src/top-holders-staleness-watchdog.ts";
import {
  ResponseSchemaDriftError,
  validateResponseTripwire,
} from "../src/response-validation-tripwire.ts";

import {
  handleAuthorizeConsent,
  handleAuthorizeRequest,
  handleGithubOAuthCallback,
  isMcpCorePath,
  isMcpEndpointPath,
} from "../src/github-oauth.ts";
import { handleWalletAuthorize } from "../src/wallet-oauth.ts";
import { pruneAgentAuthState } from "../src/agent-auth-prune.ts";
import {
  handleSavedQueryRequest,
  SAVED_QUERIES_PATH_PREFIX,
} from "./request-handlers/saved-queries.ts";
import {
  aiEnabled,
  AI_TIERED_RATE_LIMIT,
  askQuestion,
  normalizeAskInput,
  normalizeSemanticInput,
  runEmbeddingSync,
  semanticSearch,
} from "../src/ai-search.ts";
import { runGithubSignalsSync } from "../src/github-signals-sync.ts";
import { runLinkStatusSync } from "../src/link-status-sync.ts";
import { runRawCaptureSync } from "../src/raw-capture-sync.ts";
import {
  captureSubnetBurnHistory,
  SUBNET_BURN_HISTORY_TABLE,
  type BurnHistoryDb,
} from "../src/subnet-burn-history.ts";
import {
  CHAIN_GAMMA_CAPTURE_TABLES,
  captureChainGamma,
  type ChainGammaDb,
} from "../src/chain-gamma-capture.ts";
import {
  selectedGammaStateStore,
  selectedMarketStore,
} from "../src/market-store.ts";
import { taoUsdArchiveAnchor } from "../src/market-capture.ts";
import { captureSubnetEmission } from "../src/subnet-emission-capture.ts";
import { selectedSubnetEmissionStore } from "../src/subnet-emission-store.ts";
import {
  captureCommitments,
  commitmentsCaptureDue,
} from "../src/commitments-capture.ts";
import { selectedCommitmentsStore } from "../src/commitments-store.ts";
import { runOperationalSurfacesSync } from "../src/operational-surfaces-sync.ts";
import { runSchemaSnapshotsSync } from "../src/schema-snapshots-sync.ts";
import { runSurfaceVerificationSync } from "../src/surface-verification-sync.ts";
import {
  ACCOUNT_BALANCE_PATH_PATTERN,
  ACCOUNT_ROOT_CLAIM_PATH_PATTERN,
  ACCOUNT_CHILDREN_PATH_PATTERN,
  ACCOUNT_PARENTS_PATH_PATTERN,
  ACCOUNT_ENTITIES_PATH_PATTERN,
  ACCOUNT_SS58_SEGMENT_PATH_PATTERN,
  ACCOUNT_EVENTS_PATH_PATTERN,
  ACCOUNT_HISTORY_PATH_PATTERN,
  ACCOUNT_EXTRINSICS_PATH_PATTERN,
  ACCOUNT_TRANSFERS_PATH_PATTERN,
  ACCOUNT_COUNTERPARTIES_PATH_PATTERN,
  ACCOUNT_FUNDING_PATH_PATTERN,
  ACCOUNT_STAKE_FLOW_PATH_PATTERN,
  ACCOUNT_STAKE_MOVES_PATH_PATTERN,
  ACCOUNT_WEIGHT_SETTERS_PATH_PATTERN,
  ACCOUNT_REGISTRATIONS_PATH_PATTERN,
  ACCOUNT_SERVING_PATH_PATTERN,
  ACCOUNT_DEREGISTRATIONS_PATH_PATTERN,
  ACCOUNT_PROMETHEUS_PATH_PATTERN,
  ACCOUNT_AXON_REMOVALS_PATH_PATTERN,
  ACCOUNT_PATH_PATTERN,
  ACCOUNT_SUBNETS_PATH_PATTERN,
  ACCOUNT_PORTFOLIO_PATH_PATTERN,
  ACCOUNT_POSITIONS_PATH_PATTERN,
  ACCOUNT_SUBNET_POSITION_HISTORY_PATH_PATTERN,
  ACCOUNT_IDENTITY_PATH_PATTERN,
  ACCOUNT_IDENTITY_HISTORY_PATH_PATTERN,
  BLOCK_DETAIL_PATH_PATTERN,
  BLOCK_EXTRINSICS_PATH_PATTERN,
  BLOCK_EVENTS_PATH_PATTERN,
  BLOCK_CHAIN_EVENTS_PATH_PATTERN,
  BLOCKS_FEED_PATH_PATTERN,
  EXTRINSIC_DETAIL_PATH_PATTERN,
  EXTRINSICS_FEED_PATH_PATTERN,
  FRESHNESS_WATCHDOG_CRON,
  LANE_ALARM_CRON,
  SAFE_MODE_WATCHDOG_CRON,
  EMISSION_GATE_SAMPLE_CRON,
  EMISSION_GATE_SAMPLE_INTERVAL_MS,
  EMISSION_DRIFT_CHECK_CRON,
  WATCHDOG_HEARTBEAT_CRON,
  DAILY_SERIES_COVERAGE_CRON,
  REGISTRY_RESYNC_CRON,
  REGISTRY_SYNC_CRON,
  CHAIN_CONCENTRATION_ROLLUP_CRON,
  TOP_HOLDERS_FLOW_CRON,
  TOP_HOLDERS_HOLDINGS_REFRESH_CRON,
  SUBNET_DEREGISTRATION_DAILY_CRON,
  LIVE_ECONOMICS_REFRESH_CRON,
  PROJECTION_LANES_CRON,
  FRESHNESS_WATCHDOG_STATE_KEY,
  BULK_TRENDS_PATH_PATTERN,
  ABUSE_SCAN_CRON,
  UPGRADE_RADAR_CRON,
  WEBHOOK_DISPATCH_CRON,
  EMBEDDING_SYNC_CRON,
  GITHUB_SIGNALS_SYNC_CRON,
  LINK_STATUS_SYNC_CRON,
  RAW_CAPTURE_CRON,
  SUBNET_BURN_CAPTURE_CRON,
  OPERATIONAL_SURFACES_SYNC_CRON,
  SCHEMA_SNAPSHOTS_SYNC_CRON,
  SURFACE_VERIFICATION_SYNC_CRON,
  GOVERNANCE_CONFIG_CHANGES_PATH_PATTERN,
  HEALTH_PROBER_CRON,
  HEALTH_PRUNE_CRON,
  LANE_HEARTBEAT_CRONS,
  INCIDENTS_PATH_PATTERN,
  JSON_CONTENT_TYPE,
  MAX_ASK_BODY_BYTES,
  MAX_WEBHOOK_BODY_BYTES,
  PERCENTILES_PATH_PATTERN,
  RETIRED_CURRENT_HEALTH_ARTIFACT_PATTERN,
  resolveClientIp,
  RUNTIME_VERSIONS_PATH_PATTERN,
  RUNTIME_VERSION_PATH_PATTERN,
  SUBNET_BURN_HISTORY_PATH_PATTERN,
  SUBNET_HOLDERS_PATH_PATTERN,
  SUBNET_SURFACE_HISTORY_PATH_PATTERN,
  SUBNET_DEREGISTRATION_HISTORY_PATH_PATTERN,
  SUBNET_PIPELINE_HISTORY_PATH_PATTERN,
  SUBNET_HISTORY_PATH_PATTERN,
  SUBNET_HYPERPARAMS_PATH_PATTERN,
  SUBNET_HYPERPARAMS_HISTORY_PATH_PATTERN,
  SUBNET_LIFECYCLE_PATH_PATTERN,
  SUBNET_IDENTITY_HISTORY_PATH_PATTERN,
  SUBNET_METAGRAPH_PATH_PATTERN,
  SUBNET_NEURON_HISTORY_PATH_PATTERN,
  SUBNET_NEURON_PATH_PATTERN,
  SUBNET_VALIDATORS_PATH_PATTERN,
  VALIDATOR_DETAIL_PATH_PATTERN,
  VALIDATOR_NOMINATORS_PATH_PATTERN,
  VALIDATOR_HISTORY_PATH_PATTERN,
  SUBNET_EVENT_SUMMARY_PATH_PATTERN,
  SUBNET_EVENTS_PATH_PATTERN,
  TRAJECTORY_PATH_PATTERN,
  SUBNET_CONCENTRATION_PATH_PATTERN,
  SUBNET_CONCENTRATION_HISTORY_PATH_PATTERN,
  SUBNET_PERFORMANCE_HISTORY_PATH_PATTERN,
  SUBNET_EMISSION_SPLIT_HISTORY_PATH_PATTERN,
  SUBNET_OWNER_CAPTURE_PATH_PATTERN,
  SUBNET_TREASURY_PATH_PATTERN,
  SUBNET_COST_TO_PARTICIPATE_PATH_PATTERN,
  SUBNET_MINER_FAIRNESS_PATH_PATTERN,
  SUBNET_YIELD_HISTORY_PATH_PATTERN,
  SUBNET_TURNOVER_PATH_PATTERN,
  SUBNET_STAKE_FLOW_PATH_PATTERN,
  SUBNET_ALPHA_VOLUME_PATH_PATTERN,
  SUBNET_OHLC_PATH_PATTERN,
  SUBNET_STAKE_QUOTE_PATH_PATTERN,
  SUBNET_VALIDATOR_ECONOMICS_PATH_PATTERN,
  VALIDATOR_ECONOMICS_RANKING_PATH,
  SUBNET_VALIDATOR_ECONOMICS_HISTORY_PATH_PATTERN,
  SUBNET_RECYCLED_PATH_PATTERN,
  SUBNET_REVENUE_PATH_PATTERN,
  SUBNET_WALLETS_PATH_PATTERN,
  SUBNET_OWNER_CUT_PATH_PATTERN,
  CHAIN_REVENUE_COVERAGE_PATH,
  SUBNET_BURN_PATH_PATTERN,
  CROWDLOANS_PATH_PATTERN,
  CROWDLOAN_DETAIL_PATH_PATTERN,
  SUBNET_LEASE_PATH_PATTERN,
  SUBNET_MECHANISMS_PATH_PATTERN,
  SUBNET_ALPHA_DIVIDENDS_PATH_PATTERN,
  SUBNET_WEIGHT_SIMILARITY_PATH_PATTERN,
  SUBNET_WEIGHT_MATRIX_PATH_PATTERN,
  ACCOUNT_LOCKS_PATH_PATTERN,
  ACCOUNT_AUTOSTAKE_PATH_PATTERN,
  ACCOUNT_BALANCE_HISTORY_PATH_PATTERN,
  ACCOUNT_PERFORMANCE_PATH_PATTERN,
  PENDING_COLDKEY_SWAPS_PATH,
  ACCOUNT_COLDKEY_SWAP_PATH_PATTERN,
  ACCOUNT_PROXIES_PATH_PATTERN,
  ACCOUNT_MULTISIGS_PATH_PATTERN,
  ACCOUNT_RELATIONS_PATH_PATTERN,
  ADMIN_ACTIONS_PATH,
  CHAIN_BASKETS_PATH,
  CHAIN_BASKET_COVERAGE_PATH,
  CHAIN_BASKET_RETURNS_PATH,
  SUBNET_BASKETS_PATH_PATTERN,
  VALIDATOR_BASKET_PATH_PATTERN,
  VALIDATOR_BASKET_HISTORY_PATH_PATTERN,
  SUBNET_GAMMA_HISTORY_PATH_PATTERN,
  SUBNET_GAMMA_PATH_PATTERN,
  CHAIN_GAMMA_PATH,
  GAMMA_DEPOSITS_PATH,
  GAMMA_SPENDS_PATH,
  ACCOUNT_GAMMA_PATH_PATTERN,
  SUBNET_SERVICES_PATH_PATTERN,
  SUBNET_EMISSION_RECIPIENTS_PATH_PATTERN,
  SUBNET_EMISSION_SPLIT_PATH_PATTERN,
  CHAIN_EMISSION_SPLITS_PATH,
  SUBNET_POOL_PATH_PATTERN,
  CHAIN_ECONOMICS_PATH,
  SUBNET_SWAP_QUOTE_PATH_PATTERN,
  CHAIN_STAKE_FEE_PATH,
  ACCOUNT_BASKETS_PATH_PATTERN,
  VALIDATOR_BASKET_LIVE_PATH_PATTERN,
  SUBNET_LENDING_PATH_PATTERN,
  ACCOUNT_LENDING_PATH_PATTERN,
  SUBNET_WEIGHT_DELEGATES_PATH_PATTERN,
  SUBNET_COMMITMENTS_PATH_PATTERN,
  SUBNET_HOTKEY_COMMITMENT_PATH_PATTERN,
  SUBNET_ALPHA_POOLS_PATH_PATTERN,
  ALPHA_POOL_HOLDERS_PATH_PATTERN,
  ALPHA_POOL_HISTORY_PATH_PATTERN,
  SUBNET_OWNER_LINKS_PATH_PATTERN,
  SUBNET_TIMELINE_PATH_PATTERN,
  SUBNET_INSIDER_SCORE_PATH_PATTERN,
  SUBNET_INSIDER_SCORE_HISTORY_PATH_PATTERN,
  SUBNET_INSIDER_SIGNALS_PATH_PATTERN,
  SUBNET_SWAP_PATH_PATTERN,
  SUBNET_ALPHA_ASSETS_PATH_PATTERN,
  SUBNET_COLLATERAL_PATH_PATTERN,
  SUBNET_WEIGHT_COMMITS_PATH_PATTERN,
  SUBNET_LIMIT_ORDERS_PATH_PATTERN,
  SUBNET_WEIGHTS_PATH_PATTERN,
  SUBNET_WEIGHT_SETTERS_PATH_PATTERN,
  SUBNET_SERVING_PATH_PATTERN,
  SUBNET_PROMETHEUS_PATH_PATTERN,
  SUBNET_STAKE_MOVES_PATH_PATTERN,
  SUBNET_STAKE_TRANSFERS_PATH_PATTERN,
  SUBNET_REGISTRATIONS_PATH_PATTERN,
  SUBNET_AXON_REMOVALS_PATH_PATTERN,
  SUBNET_DEREGISTRATIONS_PATH_PATTERN,
  SUBNET_YIELD_PATH_PATTERN,
  SUBNET_PERFORMANCE_PATH_PATTERN,
  SUBNET_IDLE_STAKE_PATH_PATTERN,
  DOMAIN_SUMMARY_PATH_PATTERN,
  SUDO_CALLS_PATH_PATTERN,
  SUDO_KEY_PATH_PATTERN,
  EVM_ADDRESS_MAPPING_PATH_PATTERN,
  EVM_TRANSACTIONS_PATH,
  EVM_TRANSACTION_PATH_PATTERN,
  CHAIN_TRANSFERS_DAILY_PATH,
  NETWORK_PARAMETERS_PATH_PATTERN,
  RANDOMNESS_PATH_PATTERN,
  TRENDS_PATH_PATTERN,
  UPTIME_PATH_PATTERN,
  WEBHOOK_SUBSCRIPTION_TOKEN_HEADER,
  WEBHOOK_TTL_SECONDS,
} from "./config.ts";
import { evaluateUpgradeRadarScan } from "../src/upgrade-radar.ts";
import { RUNTIME_METADATA_SYNC_PATH } from "../src/runtime-metadata-receiver.ts";
import { CHAIN_BLOBS_SYNC_PATH } from "../src/chain-blobs-receiver.ts";
import { evaluateFreshness, shouldReport } from "../src/freshness-watchdog.ts";
import { answerNetworks, NETWORKS } from "../src/networks-answer.ts";
import { sharedFeedLoad } from "../src/feed-source-memo.ts";
import { type ChainNetworkId, chainNetworkId } from "../src/chain-network.ts";
import { CHAIN_HISTORY_SERVED_OFF_MAINNET } from "../src/chain-history-routes.ts";
import {
  subnetNewsItems,
  type ChainEventRow,
  type HyperparamSnapshot,
  type NewsItem,
  type SubnetRelease,
} from "../src/subnet-news.ts";
import {
  applyTieredRateLimit,
  rateLimiterBinding,
  type RateLimitTierPolicy,
  markPaidCall,
  copyPaidCall,
  tieredRejectionResponse,
  type TieredRateLimitConfig,
  type TieredRateLimitResult,
} from "./tiered-rate-limit.ts";
import { buildTierPolicies, DATA_TIERED_RATE_LIMIT } from "../src/api-tiers.ts";
import {
  API_KEY_LOOKUP_TOKEN_HEADER,
  API_KEY_REFUSAL_MESSAGES,
  apiKeyChallengeHeaders,
  presentsApiKey,
  validateRequestApiKey,
} from "../src/api-key-validation.ts";

import { coalescedReadMemo } from "../src/coalesced-read-memo.ts";
import { registerModuleStateReset } from "../src/module-state-registry.ts";
import {
  STATE_SYNC_TOTAL_BUCKET,
  STATE_SYNC_TOTAL_RATE_LIMIT,
} from "../src/state-history.ts";
import { withAlphaUsdEconomics } from "../src/alpha-usd-overlay.ts";
import { withRegistryState } from "../src/registry-currency.ts";
import { readTaoUsdCurrentKv } from "./tao-usd-current.ts";
import { runSafeModeWatchdog } from "../src/safe-mode-watchdog.ts";
import {
  runProjectionLane,
  runProjectionLanes,
} from "../src/projection-lanes.ts";
import { TOP_HOLDERS_FLOW_LANE } from "../src/top-holders-flow-tier.ts";
import { TOP_HOLDERS_HOLDINGS_REFRESH_LANE } from "../src/top-holders-holdings-refresh.ts";
import { laneHealthStore } from "../src/lane-health-store.ts";
import type {
  ConsumeResult,
  EnqueueResult,
  LaneMessage,
} from "../src/lane-queue.ts";
import {
  OPERATIONAL_SURFACES_ARTIFACT,
  eligibleRevenueSurfaces,
  enqueueRevenueProbes,
  fetchRevenuePayload,
  handleRevenueProbeBatch,
  sha256Hex,
  type RevenueStoreDb,
} from "../src/revenue-observations.ts";
import {
  EMISSION_CHANGES_TABLES,
  REVENUE_FEED_TABLES,
  REVENUE_OBSERVATION_TABLES,
  TAO_USD_TABLES,
} from "../src/read-store-tables.ts";
import {
  SWEEP_FETCH_TIMEOUT_MS,
  SWEEP_MAX_BYTES,
  enqueueSweeps,
  handleSweepBatch,
  type SweepStoreDb,
} from "../src/attribution-sweep.ts";
import {
  ATTRIBUTION_SWEEP_TABLES,
  COMPUTE_DECLARATIONS_TABLES,
  ORIGIN_REACHABILITY_TABLES,
} from "../src/read-store-tables.ts";
import {
  ORIGIN_PROBE_MAX_BYTES,
  ORIGIN_PROBE_TIMEOUT_MS,
  enqueueOriginChecks,
  handleOriginBatch,
  normaliseBody,
  surfacesByOrigin,
  type OriginStoreDb,
  type SurfaceRef,
} from "../src/origin-reachability.ts";
import { githubAuthHeader } from "../src/link-status-core.ts";
import {
  COMPUTE_DECLARATIONS_LANE,
  enqueueComputeDeclarations,
  handleComputeDeclarationBatch,
  minComputeSurfaces,
  type ComputeStoreDb,
  type SurfaceRef as ComputeSurfaceRef,
} from "../src/compute-declarations-lane.ts";
import {
  loadRevenueFeedItems,
  type RevenueFeedDb,
} from "../src/revenue-feed.ts";
import {
  walletFeedItems,
  type WalletAttributionRecord,
} from "../src/wallet-feed.ts";
import type { WalletFlowRow } from "../src/wallet-activity.ts";
import { ENTITY_LABELS_ARTIFACT } from "../src/entity-labels.ts";
import { LIVE_CRON_PROBER, SOURCES } from "../src/field-provenance.ts";
import { readStore, recordOrNull } from "../src/read-store.ts";

export { DATA_TIERED_RATE_LIMIT } from "../src/api-tiers.ts";

// Route-template matchers for #8597's usage rollup, built once at module load
// from the SAME API_ROUTES table the dispatcher uses. Reusing that table is the
// whole point: the rollup's family set is bounded by the route table by
// construction, and cannot drift from the routes actually served the way a
// hand-maintained family map would.
const USAGE_ROLLUP_MATCHERS = API_ROUTES.map((entry) => ({
  path: entry.path,
  pattern: compileRoutePattern(entry.path),
}));

// Fire-and-forget usage-counter increment for the self-serve dashboard
// (#8386) -- via ctx.waitUntil so it never adds latency to the response that
// triggered it, and swallows its own failure (a usage-counter miss must
// never surface as an error on the actual API call).
export function recordApiKeyUsage(
  env: Env,
  ctx: Ctx | undefined,
  accountId: string,
  route: string,
  // #8609: a REJECTED request increments rejected_count instead of
  // request_count, so the tenant dashboard can show "you were throttled N
  // times" without those attempts inflating the usage they are billed against.
  rejected = false,
  // #11573: WHICH identity system `accountId` belongs to. Defaulted so every
  // existing caller keeps its exact meaning -- each one passes an
  // `rpc_accounts` id -- while an OAuth caller can say so and stop having its
  // usage filed against the rpc account of the same number.
  accountKind: AccountKind = DEFAULT_ACCOUNT_KIND,
): void {
  if (!env.DATA_API?.fetch || !env.API_KEY_LOOKUP_INTERNAL_TOKEN) return;
  const pending = env.DATA_API.fetch(
    new Request("https://api.metagraph.sh/api/v1/internal/keys/usage", {
      method: "POST",
      headers: {
        [API_KEY_LOOKUP_TOKEN_HEADER]: env.API_KEY_LOOKUP_INTERNAL_TOKEN,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        account_id: Number(accountId),
        account_kind: accountKind,
        route,
        rejected,
      }),
    }),
  ).catch(() => {});
  if (typeof ctx?.waitUntil === "function") {
    ctx.waitUntil(pending);
  }
}

// #8611: the daily per-key abuse scan.
//
// Calls the internal anomalies route (the one place that scores usage) and
// reports the result to the ops channel -- PostHog, which is where this
// codebase's operational signal already goes. Notification ONLY: nothing here
// blocks anyone. An automated block on a heuristic like "used many route
// families" would eventually cut off a legitimate integration doing exactly
// what the API is for, so the scan ranks a queue and a human decides.
export const ABUSE_SCAN_ALERT_THRESHOLD = 1;

export async function runAbuseScan(env: Env, ctx?: Ctx) {
  const token = env.API_KEY_BLOCK_INTERNAL_TOKEN;
  if (!env.DATA_API?.fetch || !token) {
    return { ok: false, reason: "not_provisioned" };
  }
  const startedAt = Date.now();
  try {
    const upstream = await env.DATA_API.fetch(
      new Request(
        "https://api.metagraph.sh/api/v1/internal/keys/anomalies?days=7",
        { headers: { "x-api-key-block-token": token } },
      ),
    );
    if (!upstream.ok)
      return { ok: false, reason: `upstream_${upstream.status}` };
    // PARSED, NOT CAST (#11194). `Number(...) || 0` below already coerced,
    // so this changes no arithmetic -- what it changes is that a body we
    // cannot read now scans as zero flagged accounts EXPLICITLY rather than
    // by accident, on a job whose only output is an alert threshold.
    const parsedBody = AbuseScanAnomaliesResponseSchema.safeParse(
      await upstream.json(),
    );
    if (!parsedBody.success) return { ok: false, reason: "unreadable_body" };
    const body = parsedBody.data;
    const flagged = Number(body?.flagged_count) || 0;
    // Quiet when there is nothing to say. A daily "0 flagged" event would
    // train whoever watches this channel to skip it.
    if (flagged >= ABUSE_SCAN_ALERT_THRESHOLD) {
      const pending = recordUsageEvent(env, {
        route: "abuse-scan",
        ok: true,
        durationMs: Date.now() - startedAt,
      }).catch(() => false);
      if (typeof ctx?.waitUntil === "function") ctx.waitUntil(pending);
    }
    return {
      ok: true,
      flagged,
      accountsSeen: Number(body?.accounts_seen) || 0,
    };
  } catch {
    // A scan that cannot run is not an outage -- it is one missed daily report.
    return { ok: false, reason: "unreachable" };
  }
}

// #8702: twice-hourly upgrade radar tick. Two jobs, in this order: refresh the
// captured GitHub sources so the request path's KV read stays fresh, then
// decide whether a NEW testnet soak deserves the ops channel.
//
// The once-per-spec-version guard lives in evaluateUpgradeRadarScan (which
// persists the alerted version before returning), not here -- so this function
// cannot double-fire even if it is invoked twice for the same tick, and the
// guard is unit-testable without a transport. Emitting is all that is left.
export async function runUpgradeRadarScan(env: Env, ctx?: Ctx) {
  const startedAt = Date.now();
  try {
    const scan = await evaluateUpgradeRadarScan(env);
    if (scan.alert) {
      const pending = recordUsageEvent(env, {
        route: "upgrade-radar",
        ok: true,
        durationMs: Date.now() - startedAt,
      }).catch(() => false);
      if (typeof ctx?.waitUntil === "function") ctx.waitUntil(pending);
    }
    return {
      ok: true,
      state: scan.state,
      mainnet_spec_version: scan.mainnetSpec,
      testnet_spec_version: scan.testnetSpec,
      alerted: scan.alert,
    };
  } catch {
    // A tick that cannot run is one stale capture, not an outage.
    return { ok: false, reason: "unreachable" };
  }
}

// Hourly freshness watchdog tick.
//
// Reads the freshness artifact the build already writes and compares every
// source against the staleness policy that source declares for ITSELF -- see
// src/freshness-watchdog.ts for why that is the signal worth alarming on, and
// why this is the one alarm that survives the boxes.
//
// Degrades to a no-op rather than throwing when the artifact or the KV binding
// is missing: a watchdog that can take the Worker's cron down with it is a
// liability, and a missed tick is one missed report.
export async function runFreshnessWatchdog(
  env: Env,
  ctx?: Ctx,
  deps: { readArtifact?: ArtifactReader; laneHealthDb?: LaneHealthDb } = {},
) {
  const startedAt = Date.now();
  const readArtifactFn: ArtifactReader = deps.readArtifact ?? readArtifact;
  // laneHealthStore, not the binding (#10158) -- one of the last three callers
  // still reaching past it.
  const laneHealthDb = laneHealthStore(env, deps.laneHealthDb);
  try {
    const artifact = (await readArtifactFn(
      env,
      "/metagraph/freshness.json",
    )) as { sources?: unknown } | null;
    if (!artifact) {
      // #9440: `unknown` is the vocabulary's own word for "the watchdog could
      // not evaluate the lane", and it is NOT a synonym for ok. Without this
      // row, a watchdog that cannot read its own artifact is indistinguishable
      // from one reporting everything fresh -- both produce silence.
      await recordFreshnessLaneVerdict(laneHealthDb, {
        verdict: "unknown",
        detail: "artifact_unavailable",
      });
      return { ok: false, reason: "artifact_unavailable" };
    }

    const verdict = evaluateFreshness(artifact.sources, Date.now());
    // No KV means no memory of what was already reported. Report anyway rather
    // than going silent -- a noisy alarm beats an absent one, and this is the
    // only alarm left.
    const kv = env.METAGRAPH_CONTROL;
    const last = kv?.get
      ? await kv.get(FRESHNESS_WATCHDOG_STATE_KEY).catch(() => null)
      : null;
    const report = shouldReport(verdict, last);

    if (report) {
      const pending = recordUsageEvent(env, {
        route: "freshness-watchdog",
        // `ok` describes whether the TICK ran, not whether the data is fresh --
        // the staleness itself is carried by the fields below, and marking a
        // successful check as a failure would make the watchdog look broken
        // every time it correctly found something.
        ok: true,
        durationMs: Date.now() - startedAt,
      }).catch(() => false);
      if (typeof ctx?.waitUntil === "function") ctx.waitUntil(pending);
      if (kv?.put) {
        await kv
          .put(FRESHNESS_WATCHDOG_STATE_KEY, verdict.signature)
          .catch(() => undefined);
      }
    }

    // #9440: the DURABLE record, written on EVERY tick rather than only when
    // shouldReport decides this verdict is worth notifying about.
    //
    // That distinction is the whole bug. `shouldReport` deliberately
    // suppresses a repeat of the same signature, so a lane that has been
    // critical for six hours notifies once and then goes quiet -- correct for
    // a notification, useless as a record. Everything this watchdog computed
    // (which sources are stale, which are critical, how many were checked)
    // existed only in the return value, and workers/api.entry.ts discards
    // what `scheduled` returns. It was measured, then dropped.
    //
    // Never throws -- see recordLaneVerdict.
    await recordFreshnessLaneVerdict(laneHealthDb, {
      // `critical` is a subset of `stale`, so the latter alone decides the
      // verdict; severity lives in `detail` and in the notification.
      verdict: verdict.stale.length > 0 ? "stale" : "ok",
      // The names, not the counts: "which source" is the first question asked
      // of a stale verdict, and the count is derivable from it.
      detail:
        verdict.stale.length > 0
          ? // The ids, not the entries: a stale entry is an object, and
            // joining those yields a row of "[object Object]". Critical
            // sources are a SUBSET of stale (critical = stale filtered by
            // behavior+required), so listing stale alone covers both without
            // repeating any id.
            verdict.stale
              .slice(0, FRESHNESS_LANE_DETAIL_LIMIT)
              .map((entry) => entry.id)
              .join(",")
          : null,
    });

    return {
      ok: true,
      checked: verdict.checked,
      skipped: verdict.skipped,
      stale_count: verdict.stale.length,
      critical_count: verdict.critical.length,
      reported: report,
      // Bounded: a total publish stall makes EVERY source stale at once, and an
      // alert body listing all of them is one nobody reads.
      critical: verdict.critical.slice(0, 10),
      stale: verdict.stale.slice(0, 10),
    };
  } catch {
    // A tick that cannot run is one missed report, not an outage -- but it is
    // still a tick that produced no measurement, and saying so is the point of
    // the `unknown` verdict. Before this, an unreachable watchdog and a
    // healthy one were both silent.
    await recordFreshnessLaneVerdict(laneHealthDb, {
      verdict: "unknown",
      detail: "unreachable",
    });
    return { ok: false, reason: "unreachable" };
  }
}

// Same bound the alert body uses, for the same reason: a total publish stall
// makes every source stale at once, and a row listing all of them is one
// nobody reads.
const FRESHNESS_LANE_DETAIL_LIMIT = 10;

/**
 * One freshness verdict, in the shape src/lane-health.ts stores. Wrapped
 * because this watchdog records from four places (no artifact, stale, ok,
 * unreachable) and the lane name and clock must be identical across all of
 * them -- a lane whose name varies by branch is a lane the self-health card
 * reads as several.
 */
function recordFreshnessLaneVerdict(
  db: LaneHealthDb | null | undefined,
  { verdict, detail }: { verdict: LaneVerdict; detail: string | null },
) {
  return recordLaneVerdict(db, {
    lane: "freshness",
    verdict,
    // This watchdog evaluates each source against the policy that source
    // declares for itself, so there is no single fleet-wide age to report --
    // unlike the per-lane watchdogs, whose age_ms is one lane's own lag.
    age_ms: null,
    detail,
    checked_at: Date.now(),
  });
}

// #8704: per-subnet chain news for the subnet feed.
//
// Builds FRESH requests against the upstream paths rather than forwarding the
// feed's own request. That distinction is the #8242/#8353 bug twice over: a
// forwarded request carries a path DATA_API has no route for, and the failure
// is silent -- it degrades to an empty result that looks exactly like "this
// subnet has no news". Every fetch here names the path it wants.
//
// Each source is isolated: one tier being unavailable costs its own items and
// nothing else, and a total failure yields [] so the feed still serves its
// registry and incident items.
const SUBNET_NEWS_SOURCE_LIMIT = 40;

async function fetchDataApiJson(env: Env, path: string): Promise<Row | null> {
  if (!env.DATA_API?.fetch) return null;
  try {
    const upstream = await env.DATA_API.fetch(
      new Request(`https://api.metagraph.sh${path}`),
    );
    if (!upstream.ok) return null;
    return asJsonObject(await upstream.json());
  } catch {
    return null;
  }
}

// The subnet record carries github_releases (scripts/github-signals.ts). Read
// from the served artifact rather than DATA_API: it is the same file the
// subnet page already reads, so this adds no query to the indexer box.
/**
 * The artifact reader, tied to the real one rather than restated.
 *
 * This used to say `=> Promise<Row>` while `readArtifact` returns
 * `Promise<StorageReadResult>` -- so every default reached the alias through
 * `readArtifact as unknown as ArtifactReader`, and the alias's own return type
 * was never checked against the function it exists to describe (#11339).
 * `typeof` cannot drift from it.
 */
type ArtifactReader = typeof readArtifact;

async function readSubnetProfileForNews(
  env: Env,
  netuid: number,
  read: ArtifactReader,
): Promise<Row | null> {
  try {
    const result = await read(env, `/metagraph/subnets/${netuid}.json`);
    return result?.ok ? ((result.data ?? null) as Row | null) : null;
  } catch {
    return null;
  }
}

export async function resolveSubnetNewsForFeed(
  env: Env,
  netuid: number,
  // Injected rather than closed over, matching writeSubnetSnapshot's own
  // deps-injection: mocking workers/storage.ts wholesale breaks this module's
  // initialization order, and a seam is cheaper than a mock anyway.
  deps: { readArtifact?: ArtifactReader } = {},
): Promise<NewsItem[]> {
  const readArtifactFn: ArtifactReader = deps.readArtifact ?? readArtifact;
  if (!Number.isInteger(netuid) || netuid < 0) return [];
  const limit = SUBNET_NEWS_SOURCE_LIMIT;
  const [hyperparams, ownership, lease, profile] = await Promise.all([
    fetchDataApiJson(
      env,
      `/api/v1/subnets/${netuid}/hyperparameters/history?limit=${limit}`,
    ),
    fetchDataApiJson(
      env,
      `/api/v1/subnets/${netuid}/ownership-history?limit=${limit}`,
    ),
    fetchDataApiJson(
      env,
      `/api/v1/subnets/${netuid}/lease/history?limit=${limit}`,
    ),
    // #8704 part 2: releases ride along on the subnet's own record, captured
    // by scripts/github-signals.ts. No new GitHub call from the request path —
    // same reasoning as the upgrade radar's, and the data is already here.
    readSubnetProfileForNews(env, netuid, readArtifactFn),
  ]);
  // The hyperparameter tier returns newest-first; the differ needs ascending
  // order to compare a row against the one before it in time.
  const snapshots = Array.isArray(hyperparams?.entries)
    ? [...(hyperparams.entries as HyperparamSnapshot[])].sort(
        (a, b) => Number(a?.block_number) - Number(b?.block_number),
      )
    : [];
  return subnetNewsItems({
    netuid,
    hyperparamSnapshots: snapshots,
    ownershipRows: (ownership?.ownership_changes as ChainEventRow[]) ?? [],
    leaseRows: (lease?.lease_events as ChainEventRow[]) ?? [],
    releases: (profile?.github_releases as SubnetRelease[] | null) ?? null,
  });
}

const RAW_ARTIFACT_ROUTES = PUBLIC_ARTIFACTS.filter((entry) =>
  entry.path.endsWith(".json"),
).map((entry) => ({
  ...entry,
  pattern: compileRoutePattern(entry.path),
}));

const ROUTES = API_ROUTES.map((entry) => ({
  // Keep published JSON Schema lazy: spreading the contract entry would read
  // query_parameters for every route before the first request could start.
  id: entry.id,
  artifact_path: entry.artifact_path,
  cache: entry.cache,
  query_collection: entry.query_collection,
  catalogLimit: CATALOG_JSON_LIMITS.get(entry.path),
  query_filter_names: entry.query_filter_names,
  csv_response: entry.csv_response,
  pattern: compileRoutePattern(entry.path),
  artifactPath(params: Row) {
    return artifactPathFromTemplate(entry.artifact_path, params);
  },
}));

// Routes that can include live operational-health overlays must never use the
// edge Cache API. Cache eligibility is route-based instead of checking whether
// live data was available for a particular request, so a cold KV/D1 overlay
// cannot seed stale static fallbacks into the edge cache.
const LIVE_OVERLAY_ROUTE_IDS = new Set([
  "health",
  "subnet-health",
  "rpc-endpoints",
  "rpc-pools",
  "freshness",
  "subnet-overview",
  "agent-catalog",
  "agent-catalog-subnet",
  "endpoints",
  "subnet-endpoints",
  "provider-endpoints",
  // Economics serves live from KV 'economics:current' (refreshed independently of
  // the data publish), falling back to the committed R2 economics.json — so it must
  // not be static-edge-cached.
  "economics",
  // subnet-detail overlays live economics (alpha price, registration cost) from
  // the same KV blob, plus D1 identity aliases -- see the `matched.id ===
  // "subnet-detail"` branch below. It was missing here: this set was introduced
  // to skip the edge cache for live overlays, and the subnet-detail overlay was
  // added later without updating it, so isStaticEdgeCacheEligible returned true
  // and a live alpha price could be edge-cached for 300s + 300s SWR with no
  // invalidation. Masked today only because the generic endpoint overlay happens
  // to fire for every currently-catalogued subnet -- which is NOT true of a
  // newly-registered subnet with no catalogued surfaces, i.e. exactly the one
  // whose price and registration cost move fastest.
  "subnet-detail",
]);

/** The overlaid routes whose whole answer is the probes'. Every other one is a
 * registry record with their readings on it, and names both. */
const PROBE_ROUTE_IDS = new Set(["health", "subnet-health", "freshness"]);

function isStaticEdgeCacheEligible(
  matched: MatchedRoute,
  network: typeof DEFAULT_NETWORK,
) {
  return !network.isDefault || !LIVE_OVERLAY_ROUTE_IDS.has(matched.id);
}

// Live-overlay COLLECTION routes worth caching keyed on the cron snapshot's
// last_run_at (not the static edge cache, since their body carries live status).
// Scoped to the large /api/v1/endpoints index (~1.43 MB / 1160 rows) whose
// overlay output is fully determined by (contract_version, last_run_at) — the
// per-subnet `subnet-endpoints` variant is small and intentionally excluded.
const CACHEABLE_OVERLAY_ROUTE_IDS = new Set([
  "endpoints",
  // #11023: the two health routes, for a DIFFERENT reason than `endpoints`.
  //
  // `endpoints` is here because its OUTPUT is large (~1.43 MB to re-stringify),
  // which is why the note above excludes the small per-subnet variant. Health's
  // cost is not its output -- `/api/v1/health` returns a summary -- it is its
  // INPUT: `loadGlobalOperationalHealth` reads KV `health:current`, a 253 KB
  // value, with `{ type: "json" }`, so every request pays a 253 KB fetch plus a
  // full JSON.parse before projecting a fraction of it. Measured in production
  // over 3 days: `cpu_time_ms` of 294, 318, 343, 411, 457, 483, 489, 591 and
  // 660 on plain `GET /api/v1/health`, against `cpu_time_ms: 1` for a
  // multi-second lakehouse scan on `/blocks/{ref}`. That scan is I/O; this is
  // CPU, and CPU is the metered resource.
  //
  // `subnet-health` is included for the same reason and NOT excluded by the
  // small-output argument: it parses the identical 253 KB snapshot to answer
  // for one subnet, so its input cost is the global route's while its output is
  // a fraction of it -- the worst ratio of the three.
  //
  // Correctness rests on `last_run_at` genuinely gating the snapshot, and it
  // does: src/health-prober.ts writes KV_HEALTH_CURRENT and KV_HEALTH_META in
  // one `Promise.all`, so a stamp that has not moved means a snapshot that has
  // not moved. The residual window -- KV being eventually consistent, so the
  // meta could be visible in a colo slightly before the snapshot it stamps --
  // is not new: `endpoints` already overlays the same health data under the
  // same key and has shipped with it.
  "health",
  "subnet-health",
]);

// Reduce a request's query string to its canonical, cache-relevant form: keep
// only the params that actually steer the response body (the collection's
// filters / search / sort / pagination / projection), single-valued, and emit
// them in a deterministic order. URLSearchParams.set sorts nothing, but the
// fixed iteration order below makes `?b=2&a=1` and `?a=1&b=2&unused=x` collapse
// to the same key — so param order and ignored params stop fragmenting the
// cache. Routes with no query collection (pure static artifacts) honour no
// params at all, so their canonical search is the empty string. Shared by both
// the static edge cache and the live-overlay collection cache.
function canonicalCacheSearch(url: URL, matched: MatchedRoute) {
  return canonicalListSearch(
    url,
    matched.queryCollection,
    matched.queryFilterNames || [],
  );
}

// Product-usage telemetry (#6032 / #366). The Worker entry is the single
// cross-cutting chokepoint every REST and GraphQL request passes through while
// an ExecutionContext is still live, so it is the one place a usage event can
// be recorded exactly once per request. Every wrapper further down is partial:
// withEdgeCache covers only the cached analytics GETs (and returns before
// buildResponse on a hit, so it never sees a full request), the artifact edge
// cache is artifact-routes-only, and handleGraphQLRequest is not handed ctx at
// all. Instrumenting here also keeps this to one point per transport rather
// than one per route handler.

// GraphQL is one transport with one HTTP route — every operation shares this
// label rather than fanning out into client-supplied operation names, which are
// unbounded and would have to be read out of the request body.
const GRAPHQL_USAGE_ROUTE = "graphql";

/**
 * Low-cardinality usage label for a request URL, or null when the request must
 * not be recorded at this chokepoint.
 *
 * Route ids come from the shared API_ROUTES contract, so path parameters
 * (netuid, ss58, block ref, ...) collapse into one stable label instead of one
 * label per account. Non-default networks are namespaced onto the label, which
 * is what gives #366 its route+network dimensions without widening the event
 * allowlist (the day dimension is the event timestamp).
 *
 * @param {URL} url
 * @returns {string | null}
 */
// #8996: the auth-surface paths that get a usage label despite living outside
// /api/v1/. Low-volume by nature -- an authorize round trip happens once per
// client, and the two OAuth metadata documents are fetched once per client that
// speaks the spec -- so this is a bounded addition, unlike the crawler-facing
// discovery documents deliberately left out.
//
// #9430: the three DISCOVERY entries this map used to declare
// (/.well-known/oauth-authorization-server,
// /.well-known/oauth-protected-resource and its /mcp variant) were dead
// labels. workers/api.entry.ts hands every request except a bare no-token
// /mcp to `oauthProvider.fetch`, and @cloudflare/workers-oauth-provider
// answers its own discovery documents, /oauth/token and /oauth/register
// internally -- only then falling through to the default handler. So those
// paths never reach withUsageTelemetry and never could: the labels described
// traffic this Worker does not serve, and #8996's stated goal ("does anyone
// actually authenticate?") was answered with three permanent zeroes.
//
// tests/request-usage-telemetry.test.ts asserted them by calling
// usageRouteLabel directly, which is why nothing caught it -- a label test
// that never routes a request cannot tell a live label from a dead one.
//
// The two that remain are genuinely app-served: the library delegates
// /authorize to the default handler (it has no consent UI of its own) and
// /oauth/callback/github is not a library endpoint at all. Both are confirmed
// live in production telemetry.
const AUTH_SURFACE_ROUTES: Record<string, string> = {
  "/authorize": "oauth-authorize",
  "/authorize/wallet": "oauth-authorize-wallet",
  "/oauth/callback/github": "oauth-callback",
};

export function usageRouteLabel(url: URL) {
  const { network, url: resolved } = resolveNetworkPrefix(url);
  const { pathname } = resolved;

  // MCP tool dispatch is instrumented at its own chokepoint, keyed by tool
  // name (companion issue) — recording it here too would double-count every
  // tool call, including the ones it bridges into GraphQL internally.
  if (pathname === "/mcp" || pathname.startsWith("/mcp/")) {
    return null;
  }

  // #9005: internal machine-to-machine plumbing is not API usage by anyone.
  // /api/v1/internal/chain-firehose-ingest is our own relay POSTing into our
  // own Worker (client "node"), and it alone emitted 177,894 usage_events in
  // 24 hours -- 19% of the entire project's event volume, for a number nobody
  // reads. It qualified only because it starts with /api/v1/ and so fell into
  // the maskUsageRouteParams fallback below.
  //
  // Counting it is also actively misleading, not merely expensive: "requests
  // served" silently included our own ingest traffic.
  //
  // $exception capture on these routes is UNAFFECTED and deliberately so -- a
  // failing internal ingest must stay visible (6 of those 177,894 were 5xx).
  // This excludes the per-request usage event, not error tracking.
  if (pathname.startsWith("/api/v1/internal/")) {
    return null;
  }

  // #8996: the auth surface, which had no usage telemetry at all because none
  // of it lives under /api/v1/. ADR 0027 established that /mcp is a live OAuth
  // 2.1 protected resource and that authentication currently buys throughput
  // rather than reach -- and the next question that decision invites is
  // "does anyone actually authenticate?". Without these, the answer is
  // unobtainable: the authorize flow and the discovery documents that make
  // spec-aware MCP clients authenticate natively were entirely unmeasured.
  //
  // A CLOSED LIST, not a prefix. `/.well-known/` as a prefix would also sweep
  // in the agent-tools and server-card documents, which are crawler traffic
  // measured in thousands per day -- and this project is ~30x over its PostHog
  // free tier (#9004), so "instrument the auth surface" must not quietly mean
  // "instrument every crawler fetch". /health is excluded for the same reason:
  // our own prober hits it every minute.
  const authSurfaceRoute = AUTH_SURFACE_ROUTES[pathname];
  if (authSurfaceRoute) {
    return network.isDefault
      ? authSurfaceRoute
      : `${network.id}:${authSurfaceRoute}`;
  }

  const route =
    pathname === "/api/v1/graphql"
      ? GRAPHQL_USAGE_ROUTE
      : (matchRoute(pathname)?.id ??
        // Anything outside /api/v1/ is not API usage: static assets, OG
        // images, the RPC proxy, /health, /.well-known/*, raw /metagraph/*
        // artifacts. #9001: this used to say "badges" too, which was wrong --
        // badges are served at /api/v1/{subnets,providers}/{id}/badge.svg, so
        // they DO start with /api/v1/ and DO get a masked label here.
        (pathname.startsWith("/api/v1/")
          ? maskUsageRouteParams(pathname)
          : null));

  if (route === null) {
    return null;
  }

  return network.isDefault ? route : `${network.id}:${route}`;
}

/**
 * Fallback label for the handful of /api/v1 routes that predate the API_ROUTES
 * contract (/ask, /webhooks/..., /internal/...). Path segments that look like
 * identifiers are masked so an unlisted route can never emit unbounded labels.
 *
 * #9001: the masking itself moved to src/route-label.ts so workers/data-api.ts
 * can apply the identical rules to its span names and exception routes, which
 * were using the raw pathname. This wrapper stays because the NAME documents
 * the caller's intent (a usage-route fallback) even though the body is now one
 * call.
 *
 * @param {string} pathname
 * @returns {string}
 */
function maskUsageRouteParams(pathname: string) {
  return maskRouteParams(pathname);
}

/**
 * The four probe lanes, one function each.
 *
 * EXTRACTED WHEN THE QUEUES COLLAPSED (#10894). They were inline `if
 * (batch.queue === ...)` blocks, which worked while a batch belonged to one
 * lane; a partitioned dispatch calls them per group instead, and four bodies
 * inline in a switch would have buried the routing they exist to serve.
 *
 * EACH OPENS ITS OWN STORE, and that is why they cannot be merged: `producerStore`
 * refuses a table it was not told about, so the table list is per lane and a
 * shared store would either over-grant or fail.
 */
async function runAttributionSweepJobs(
  messages: LaneMessage[],
  env: Env,
  ctx: AppExecutionContext,
): Promise<ConsumeResult> {
  // One subnet per message. The registry record is read HERE rather than
  // carried in the message, so a message that waited in the queue cannot
  // sweep a stale copy of the subnet's surfaces.
  const store = producerStore(env, ctx, [...ATTRIBUTION_SWEEP_TABLES]);
  try {
    const byNetuid = new Map(
      (await sweepableSubnets(env)).map((s) => [s.netuid, s.record]),
    );
    return await handleSweepBatch(messages, store.db as SweepStoreDb, {
      fetchText: fetchSweepText,
      recordFor: async (netuid: number) =>
        sweepRecordFor(env, netuid, byNetuid.get(netuid)),
    });
  } finally {
    store.close();
  }
}

async function runRevenueProbeJobs(
  messages: LaneMessage[],
  env: Env,
  ctx: AppExecutionContext,
): Promise<ConsumeResult> {
  // The eligible set is re-read HERE, so a message that waited cannot probe
  // a surface the registry has since withdrawn.
  const store = producerStore(env, ctx, [...REVENUE_OBSERVATION_TABLES]);
  try {
    const artifact = await readArtifact(
      env,
      `${OPERATIONAL_SURFACES_ARTIFACT}.json`,
    );
    const byId = new Map(
      eligibleRevenueSurfaces(
        artifact.ok ? (artifact.data as Row | undefined) : null,
      ).map((s) => [s.id, s]),
    );
    return await handleRevenueProbeBatch(messages, store.db as RevenueStoreDb, {
      fetchPayload: (url: string) => fetchRevenuePayload(url),
      hash: sha256Hex,
      now: Date.now,
      surfaceFor: (id: string) => byId.get(id) ?? null,
    });
  } finally {
    store.close();
  }
}

async function runComputeDeclarationJobs(
  messages: LaneMessage[],
  env: Env,
  ctx: AppExecutionContext,
): Promise<ConsumeResult> {
  const store = producerStore(env, ctx, [...COMPUTE_DECLARATIONS_TABLES]);
  try {
    return await handleComputeDeclarationBatch(
      messages,
      store.db as ComputeStoreDb,
      {
        // The same token the link lane uses. Without one the GitHub API
        // allows 60 requests an hour, which still covers 17 surfaces --
        // so a missing token degrades the rate limit, never the lane.
        githubAuth: await githubAuthHeader(env),
      },
    );
  } finally {
    store.close();
  }
}

async function runOriginReachabilityJobs(
  messages: LaneMessage[],
  env: Env,
  ctx: AppExecutionContext,
): Promise<ConsumeResult> {
  // The surfaces are resolved HERE, so a message that waited cannot check a
  // stale copy of what the registry advertises.
  const store = producerStore(env, ctx, [...ORIGIN_REACHABILITY_TABLES]);
  try {
    const byOrigin = surfacesByOrigin(await registeredSurfaces(env));
    return await handleOriginBatch(messages, store.db as OriginStoreDb, {
      probe: probeOrigin,
      surfacesFor: async (origin: string) => byOrigin.get(origin) ?? [],
    });
  } finally {
    store.close();
  }
}

/**
 * Which lane owns which job type.
 *
 * A `Record<ProbeJobType, ...>` RATHER THAN A SWITCH, and the difference is not
 * style. A switch needs a `default` for exhaustiveness -- `const _: never =
 * jobType` -- and that branch is unreachable by construction, so it can never be
 * covered and costs the patch-coverage gate a line nobody can test. This gets
 * the same guarantee from the type: adding a member to `ProbeJobTypeSchema`
 * without adding it here is a compile error, and there is no runtime arm to
 * leave untested.
 *
 * `partitionProbeJobs` only ever yields keys from the vocabulary, so the lookup
 * cannot miss.
 */
const PROBE_JOB_HANDLERS: Record<
  ProbeJobType,
  (
    messages: LaneMessage[],
    env: Env,
    ctx: AppExecutionContext,
  ) => Promise<ConsumeResult>
> = {
  "attribution-sweep": runAttributionSweepJobs,
  "origin-reachability": runOriginReachabilityJobs,
  "revenue-probe": runRevenueProbeJobs,
  "compute-declaration": runComputeDeclarationJobs,
};

export default {
  async fetch(request: Request, env: Env, ctx: Ctx) {
    const response = await withUsageTelemetry(request, env, ctx, () =>
      handleRequest(request, env, ctx),
    );
    return auditResponse(request, env, ctx, response);
  },
  async scheduled(
    controller: AppScheduledEvent,
    env: Env,
    ctx: AppExecutionContext,
  ) {
    return handleScheduled(controller, env, ctx);
  },
  /**
   * Webhook delivery (metagraphed-infra#354).
   *
   * One message is one (subscription, event). What used to be a KV-parked
   * record swept on the next publish run, with its own persisted round counter
   * and a per-subscription share of a 64-redelivery budget, is now a message
   * that reschedules itself.
   *
   * THE SUBSCRIPTION IS READ AT DELIVERY, not carried on the message: a
   * subscription deleted or re-pointed between enqueue and delivery must not be
   * delivered to from a stale copy, and a 12-hour retry window makes that a
   * real interval rather than a theoretical one.
   *
   * THE BODY IS CARRIED, because the signature is over those exact bytes. A
   * retry that re-serialised the event could produce different key order, and a
   * subscriber verifying the signature would read a legitimate redelivery as a
   * forgery.
   */
  async queue(
    batch: MessageBatch<unknown>,
    env: Env,
    ctx: AppExecutionContext,
  ): Promise<void> {
    env = withArchiveObjects(env);
    // THE DEAD-LETTER BRANCH COMES FIRST (metagraphed-infra#354/#363). The DLQ
    // is bound to this same handler, so without it a delivery that a subscriber
    // has already refused eight times would be POSTed at them a ninth. Acked
    // and recorded, never re-delivered.
    if (isDeadLetterQueue(batch.queue)) {
      // The dead-letter record is a lane verdict, so it goes where the other
      // 27 do (#10158). recordLaneVerdict swallows failures, so a dead letter
      // written to a store nobody reads is a message lost twice over.
      await handleDeadLetterBatch(
        batch,
        laneHealthStore(env),
        Date.now(),
        env.METAGRAPH_CONTROL,
      );
      return;
    }
    if (batch.queue === PROBE_JOBS_QUEUE) {
      // ONE QUEUE, FOUR OWNERS (#10894). A batch may mix them freely, so it is
      // partitioned before anything runs -- the handlers are not
      // interchangeable, each opening a store scoped to its own tables.
      const { byType, unrecognised } = partitionProbeJobs(batch.messages);
      // DECLINED FIRST, and never by falling through to a default branch. An
      // unmatched discriminator must produce a verdict (#10827); a silent ack
      // would make a half-deployed rename look like a healthy queue draining.
      declineUnknownProbeJobs(unrecognised);
      for (const [jobType, messages] of byType) {
        const outcome = await PROBE_JOB_HANDLERS[jobType](messages, env, ctx);
        // WHY A MESSAGE WENT BACK, on a channel somebody reads.
        //
        // `consumeBatch` has computed this since #10777 replaced a bare
        // `catch { message.retry(); }` -- its comment says exactly why, that "a
        // retry nobody can explain is how a lane dies silently". It then handed
        // the string to `console.error` and returned a result every one of these
        // handlers discarded. Workers logs are not a channel anybody watches
        // here, so the reason reached nothing: not PostHog, not `lane_health`,
        // and not the dead-letter verdict, which names the lost SUBJECT and
        // never the cause.
        //
        // Measured on the first `alarm(lane):` issue this repo ever filed
        // (#11251): `sn-51-lium-revenue-for-validators` retried and
        // dead-lettered roughly hourly for 3.7 days -- 89 rows -- while its
        // endpoint answered 200 and this repo's own extractor turned that
        // payload into 20 valid observations. The diagnosis was recomputed on
        // every one of those ticks and discarded each time.
        //
        // FINGERPRINTED ON THE JOB TYPE, not on `batch.queue`. Since #10894
        // there is one queue for all four lanes, so the queue name is a
        // constant -- and the fingerprint is also the storm guard's throttle
        // key, so using it would put four independent lanes in one window and
        // drop the second lane to fail as a repeat of the first. `jobType` IS
        // the lane name these verdicts already use, and the set is closed by
        // ProbeJobType.
        //
        // Unguarded: `recordExceptionEvent` wraps its whole body and returns
        // false rather than rejecting, so there is no failure to catch, and a
        // `.catch()` would be a branch no test could reach. Every message is
        // acked or retried by the time this runs either way.
        if (outcome.firstFailure !== null) {
          await recordExceptionEvent(env, {
            error: new Error(
              `${jobType}: ${outcome.retried} message(s) retried -- ${outcome.firstFailure}`,
            ),
            route: "lane:retry",
            fingerprintDetail: jobType,
            errorCode: "lane_retry",
          });
        }
      }
      return;
    }
    return handleWebhookQueue(batch, env, ctx);
  },
};

/**
 * POST /api/v1/internal/webhook-dispatch -- fan one change event out to the queue.
 *
 * THE FAN-OUT IS THE PRODUCER, and it lives here rather than in the publish
 * script for a reason worth stating: the script runs on a GitHub Actions runner
 * with no queue binding, and the alternative -- having it deliver inline, as it
 * did -- is what made a hand-written retry system necessary in the first place.
 *
 * Enqueuing is all this does. It does not deliver, so a slow or dead subscriber
 * cannot make the publish that triggered it slow or dead, which was already the
 * stated rule ("a bad subscriber must not block the data pipeline") and is now
 * structural rather than maintained by care.
 */
/** Queue sends one publish keeps in flight at once. */
export const WEBHOOK_SEND_CONCURRENCY = 32;

/**
 * List every subscription, select the ones this event matches, and enqueue one
 * delivery each.
 *
 * Shared by the internal route and the cron below so there is ONE fan-out rule.
 * Two would be two chances to disagree about which subscribers an event reaches,
 * and the disagreement would be invisible -- a subscriber simply would not hear
 * about something, which looks exactly like nothing having changed.
 */
async function fanOutChangeEvent(
  env: Env,
  /** Every live subscription, from the webhook store. */
  listSubscriptions: NonNullable<WebhookStore["list"]>,
  event: Record<string, unknown>,
): Promise<{
  eventId: string;
  subscriptions: number;
  messages: number;
  skipped: number;
  oversize: number;
}> {
  // ONE BODY FOR EVERY SUBSCRIBER, serialised once. Only the per-subscriber
  // signature and idempotency header differ, and both are computed at delivery
  // -- so what is enqueued is byte-identical to what is signed, on the first
  // attempt and on the eighth.
  const bodyText = JSON.stringify(event);
  const eventId = await webhookEventId(bodyText);

  const subscriptions = await listSubscriptions();

  const { messages, skipped, oversize } = planWebhookFanOut({
    subscriptions,
    eventId,
    bodyText,
    matches: (subscription) =>
      eventMatchesFilters(
        event,
        subscription.filters as Parameters<typeof eventMatchesFilters>[1],
      ),
  });

  // A bounded number of sends in flight, however many subscriptions match.
  for (let at = 0; at < messages.length; at += WEBHOOK_SEND_CONCURRENCY)
    await Promise.all(
      messages
        .slice(at, at + WEBHOOK_SEND_CONCURRENCY)
        .map((message) => env.WEBHOOK_DELIVERIES!.send(message)),
    );
  return {
    eventId,
    subscriptions: subscriptions.length,
    messages: messages.length,
    skipped,
    oversize,
  };
}

/** The published change event, as the SSE feed builds it -- one construction,
 * so a webhook and the feed can never describe the same publish differently. */
async function defaultChangeEvent(env: Env): Promise<Record<string, unknown>> {
  const [pointer, changelogArtifact] = await Promise.all([
    latestPointer(env),
    readArtifact(env, "/metagraph/changelog.json"),
  ]);
  // A FAILED READ IS "NOTHING CHANGED", not an error: buildChangeEvent treats a
  // null changelog as no changes, and shouldDispatchChangeEvent then declines --
  // so a bad tick costs one quiet cycle rather than firing an empty
  // notification at every subscriber, and the next tick recovers on its own.
  return buildChangeEvent({
    changelog: (changelogArtifact.ok ? changelogArtifact.data : null) as Row,
    pointer,
  }) as Record<string, unknown>;
}

/**
 * The webhook trigger, as a cron (metagraphed-infra#354).
 *
 * WHY A CRON AND NOT THE PUBLISH. Delivery used to be a step inside the publish
 * workflow, which made it hostage to every earlier step: when `Smoke live API`
 * broke on 2026-08-02, subscribers heard nothing for four days and no webhook
 * alarm fired, because the thing that would have fired was downstream of the
 * failure (#9650). A trigger that is not part of the publish cannot be taken
 * down by it.
 *
 * NOTHING TELLS IT A PUBLISH HAPPENED, and it does not need to be told. The
 * event id is content-addressed, so an unchanged snapshot hashes to the id
 * already dispatched and is skipped; any real change hashes differently. That
 * makes the cadence a cost decision rather than a correctness one, and makes a
 * missed tick self-healing -- the next one still sees the change.
 */
export async function dispatchWebhooksFromChangelog(
  env: Env,
  /** Injected so a test can drive a snapshot that actually changed. The local
   * artifact fixture is whatever the last build wrote, so without this the
   * dispatch path is only reachable when that fixture happens to carry
   * changes -- which is a test that passes for the wrong reason. */
  loadEvent: (
    env: Env,
  ) => Promise<Record<string, unknown>> = defaultChangeEvent,
): Promise<{ ok: boolean; reason?: string; enqueued?: number }> {
  const store = selectedWebhookStore(env);
  // The dispatch watermark stays in the control namespace: it is the
  // runtime's own record, not a row a subscriber created.
  const control = env.METAGRAPH_CONTROL;
  if (!env.WEBHOOK_DELIVERIES || !store?.list || !control?.put) {
    return { ok: true, reason: "not_provisioned" };
  }
  // Lapsed subscriptions and outcomes leave a table store here, a bounded
  // batch a tick. A failed cleanup is the next tick's to finish and never
  // costs subscribers a publish.
  if (store.purgeExpired) {
    try {
      await store.purgeExpired(WEBHOOK_PURGE_BATCH);
    } catch (err) {
      console.error("webhook expiry cleanup failed:", err);
    }
  }
  const event = await loadEvent(env);

  const eventId = await webhookEventId(JSON.stringify(event));
  // No cast (#11194): `KVNamespace.get(key)` with no type option already
  // returns `string | null`, so this asserted nothing the compiler did not
  // already know -- and asserting it anyway is how a real type change would
  // have been hidden the day the second argument was added.
  const last = await control.get(WEBHOOK_LAST_DISPATCHED_KEY);
  if (!shouldDispatchChangeEvent(event, eventId, last)) {
    return { ok: true, reason: "unchanged" };
  }

  const result = await fanOutChangeEvent(env, store.list.bind(store), event);
  // Recorded only AFTER the fan-out succeeds. Recording first would mark an
  // event dispatched that the queue refused, and the next tick would skip it --
  // one failed enqueue would silently cost subscribers a whole publish.
  await control.put(WEBHOOK_LAST_DISPATCHED_KEY, eventId);
  return { ok: true, enqueued: result.messages };
}

/** Lapsed webhook rows one dispatch tick deletes from each table. A tick
 * dispatches at most one event, and an event leaves at most one outcome per
 * subscriber, so the cleanup keeps pace with up to this many subscribers. */
const WEBHOOK_PURGE_BATCH = 5000;

/** Same shape as every other internal sync token header in this Worker. */
const WEBHOOK_DISPATCH_TOKEN_HEADER = "x-webhook-dispatch-token";

async function handleWebhookDispatch(request: Request, env: Env) {
  if (request.method !== "POST") {
    return errorResponse(
      "webhook_dispatch_method_not_allowed",
      "Use POST.",
      405,
    );
  }
  if (!env.WEBHOOK_DISPATCH_SECRET) {
    return errorResponse(
      "webhook_dispatch_unavailable",
      "Webhook dispatch is not provisioned on this deployment.",
      503,
    );
  }
  const provided = request.headers.get(WEBHOOK_DISPATCH_TOKEN_HEADER) || "";
  if (!provided || !timingSafeEqual(provided, env.WEBHOOK_DISPATCH_SECRET)) {
    return errorResponse(
      "webhook_dispatch_unauthorized",
      `Provide a valid ${WEBHOOK_DISPATCH_TOKEN_HEADER} header.`,
      401,
    );
  }
  // DECLINES rather than dropping. An event silently discarded because a
  // binding is missing is a webhook nobody was told failed, which is worse than
  // one that visibly did.
  if (!env.WEBHOOK_DELIVERIES) {
    return errorResponse(
      "webhook_dispatch_unavailable",
      "The webhook-deliveries queue is not bound to this deployment.",
      503,
    );
  }
  const store = selectedWebhookStore(env);
  if (!store?.list) {
    return errorResponse(
      "webhook_dispatch_unavailable",
      "The control KV namespace is not bound to this deployment.",
      503,
    );
  }

  // ONE check where there were two. The second used to re-test `!event ||
  // typeof event !== "object"` after the cast had already claimed the body was
  // an object -- a guard the compiler believed could not fire and which, for a
  // body of `null`, was the only thing that did. Parsing decides it once.
  const event = await readJsonObjectBody(request);
  if (!event) {
    return errorResponse(
      "webhook_dispatch_invalid_body",
      "Body must be a change event object.",
      400,
    );
  }

  let fanOut: Awaited<ReturnType<typeof fanOutChangeEvent>>;
  try {
    fanOut = await fanOutChangeEvent(env, store.list.bind(store), event);
  } catch (err) {
    console.error("webhook fan-out enqueue failed:", err);
    return errorResponse(
      "webhook_dispatch_enqueue_failed",
      "The queue refused the fan-out; the caller should retry.",
      502,
    );
  }
  const { eventId, subscriptions, messages, skipped, oversize } = fanOut;

  return new Response(
    JSON.stringify({
      ok: true,
      event_id: eventId,
      subscriptions,
      enqueued: messages,
      skipped,
      oversize,
    }),
    { headers: apiHeaders("short") },
  );
}

export async function handleWebhookQueue(
  batch: MessageBatch<unknown>,
  env: Env,
  _ctx: AppExecutionContext,
  /** Injected so the unmodelled-throw path is reachable from a test. Every
   * other seam in this delivery path (`fetchFn`, `resolveHostnames`, the
   * delivery store) is injected for the same reason -- see src/webhooks.ts. */
  deliver: typeof deliverChangeEvent = deliverChangeEvent,
): Promise<void> {
  const { valid, invalid } = classifyWebhookBatch(batch.messages);
  const groups = groupWebhookBatchBySubscription(batch.messages);
  const store = selectedWebhookStore(env);
  console.log(
    `webhook-deliveries: ${batch.messages.length} message(s), ` +
      `${valid.length} valid, ${invalid} unparseable, ` +
      `${groups.length} subscriber group(s)`,
  );

  // ONE SLOT PER SUBSCRIBER, up to six at a time (metagraphed-infra#354). The
  // batch used to be processed by a serial `for` loop, so one subscriber that
  // hung took the other nine messages down with it -- the starvation the
  // deleted per-subscription cap existed to prevent, reintroduced by the loop
  // rather than by the budget it rationed.
  //
  // Groups run in parallel, and each group runs SERIALLY: a subscriber with a
  // backlog cannot crowd out the batch by having more of it, and deliveries to
  // one endpoint keep the order they were enqueued in.
  await mapBounded(groups, WEBHOOK_DELIVERY_CONCURRENCY, async (group) => {
    for (const message of group) await deliverOne(message);
  });

  async function deliverOne(
    message: (typeof batch.messages)[number],
  ): Promise<void> {
    const body = message.body as {
      subscription_id?: unknown;
      event_id?: unknown;
      body?: unknown;
    } | null;
    // Unparseable is ACKED, not retried -- it will not parse on the eighth
    // attempt either, and the DLQ is more useful holding deliveries that might
    // still succeed. Same rule the sync-batches consumer follows.
    // `event_id` is checked here too, not just by validWebhookDeliveryMessage:
    // it keys the delivery record AND half the idempotency header, so a message
    // without one cannot be reported on even if it delivers.
    if (
      !body ||
      typeof body.subscription_id !== "string" ||
      typeof body.event_id !== "string" ||
      typeof body.body !== "string"
    ) {
      message.ack();
      return;
    }

    const subscription = await store?.get(body.subscription_id);
    // A deleted subscription is done, not failed: acking is how an unsubscribe
    // takes effect on a delivery already in flight.
    if (!subscription) {
      message.ack();
      return;
    }

    // PARSED BEFORE THE TRY, and a failure here ACKS. A body that is not JSON
    // will not become JSON on the eighth attempt, so retrying it would spend
    // the whole budget and dead-letter anyway -- the same rule the unparseable
    // message above follows.
    // A body that PARSES but is not an object (`null`, a bare string) is as
    // undeliverable as one that does not parse, and for the same reason: it
    // will not become an object on the eighth attempt.
    let event: Record<string, unknown> | null;
    try {
      event = asJsonObject(JSON.parse(body.body));
    } catch {
      event = null;
    }
    if (!event) {
      message.ack();
      return;
    }

    let result: Record<string, unknown>;
    try {
      result = (await deliver({
        subscription,
        event,
        bodyText: body.body,
        fetchFn: fetch,
        now: () => new Date().toISOString(),
        // ONE HTTP ATTEMPT PER QUEUE ATTEMPT. deliverChangeEvent defaults to
        // three with its own backoff, and accepting that default meant one
        // message could cost 24 POSTs and hold a slot for ~25 seconds -- a
        // second retry scheduler inside the one the queue replaced, which made
        // both the published eight-round promise and the delivery record's
        // `attempts` untrue.
        maxAttempts: WEBHOOK_DELIVERY_HTTP_ATTEMPTS,
        // Delivery-time DNS re-resolution is the SSRF guard, not an
        // optimisation: a hostname that resolved public at subscribe time can
        // point at a private address by the time a 12-hour-old retry fires.
        resolveHostnames: (host: string) =>
          resolveWebhookHostnamesWithDoh(host, { fetchImpl: fetch }),
      })) as Record<string, unknown>;
    } catch (err) {
      // deliverChangeEvent turns every KNOWN failure into a result, so reaching
      // here means something unmodelled -- and unmodelled is exactly what a
      // retry is for. Letting it propagate instead would fail the whole batch,
      // punishing nine healthy subscribers for one broken one.
      console.error("webhook delivery threw:", err);
      result = { status: "failed", retryable: true };
    }

    const disposition = webhookDeliveryDisposition(
      result,
      message.attempts,
      WEBHOOK_QUEUE_MAX_ATTEMPTS,
    );

    // THE STATUS SURFACE STILL HAS TO ANSWER. GET
    // /api/v1/webhooks/subscriptions/{id} reports recent delivery outcomes from
    // these records, and it is part of the product -- a subscriber debugging a
    // missed event reads it. The PARKING is gone (the queue schedules retries
    // now), but the RECORD is not: this writes the outcome, it does not drive
    // anything. Best-effort, because a store hiccup must not turn a delivered
    // event into a retried one.
    //
    // BUILT BY deliveryRecordFor, which sits next to the summariser that reads
    // it. Spelling the record out here is what let the two drift apart into
    // disjoint vocabularies while every test still passed.
    const retryDelaySeconds = webhookRetryDelaySeconds(message.attempts);
    const nowIso = new Date().toISOString();
    try {
      await store?.recordDelivery?.(
        deliveryRecordFor({
          subscriptionId: body.subscription_id,
          eventId: body.event_id,
          result,
          disposition,
          attempts: message.attempts,
          nowIso,
          nextAttemptAt: new Date(
            Date.parse(nowIso) + retryDelaySeconds * 1000,
          ).toISOString(),
        }),
        WEBHOOK_DELIVERY_TTL_SECONDS,
      );
    } catch {
      /* status reporting must never change a delivery's disposition */
    }
    if (disposition === "retry") {
      message.retry({ delaySeconds: retryDelaySeconds });
    } else {
      // Delivered, or terminal. A terminal failure acks so the platform routes
      // it to the dead-letter queue on the final attempt rather than spinning
      // out the remaining budget on a 400 that will never become a 200.
      message.ack();
    }
  }
}

// Durable Object classes must be named exports of this Worker's main entry
// module (wrangler.jsonc's "main": "workers/api.entry.ts") -- re-exporting the
// classes defined in chain-firehose-hub.ts/mcp-session-hub.ts is what
// makes the "durable_objects"/"migrations" bindings in wrangler.jsonc
// resolvable.
export { ChainFirehoseHub, McpSessionHub, AlerterHub, SubnetStatusHub };

// The staged-artifact loaders (request-handlers/staging.mjs, #1763) are fully
// retired: loadStagedNeurons/Events/Blocks/Extrinsics went alongside their D1
// tables (#4772 D1 chain-data retirement), loadStagedSubnetHyperparams went
// once subnet_hyperparams/subnet_hyperparams_history became fully
// Postgres-served, and loadStagedAccountIdentity (the last one) went once
// refresh-account-identity moved to a direct-to-Postgres sync on the
// indexer-box cron pipeline. workers/request-handlers/staging.mjs itself is
// deleted — nothing left to re-export.

// The RPC-proxy subsystem now lives in request-handlers/rpc-proxy.ts (#1763).
// The router dispatches the handlers directly via the imports above; these
// helpers + constants are re-exported only so the rpc-cache / rpc-failover /
// rpc-endpoint-selection / rpc-pool-cache tests keep importing them from this
// module (their public test surface is api.ts, not the new file).
export {
  classifyUpstreamAttempt,
  isPrivateOrLocalHostname,
  isRpcEndpointEjected,
  orderSafeRpcEndpoints,
  proxyWithFailover,
  readRpcPoolArtifact,
  recordRpcFailure,
  recordRpcSuccess,
  rpcCachePolicy,
  RPC_POOL_ARTIFACT_TTL_MS,
  selectSafeRpcEndpoint,
  weightedPickEndpoint,
};

export { composeCompareData } from "./request-handlers/analytics-routes.ts";

// Cron entrypoint. Cloudflare passes the exact cron string that fired in
// `controller.cron`; the hourly trigger prunes the time-series, every other
// trigger (the 15-minute one) runs a full operational-health probe sweep.

// #8998: cron branches, by the name they are reported under.
//
// Before this, of the six branches below THREE emitted nothing at all (health
// probe, health prune, account-events rollup) and two emitted only on the
// alert-worthy outcome (abuse-scan when flagged >= 1, upgrade-radar when
// scan.alert). So a cron that stopped firing entirely was indistinguishable
// from one that ran fine, and so was one that ran and failed -- silent in both
// directions, with no exception storm to eventually notice.
//
// The health probe is the sharpest case: it is what writes surface_checks and
// surface_status, the observations behind every third-party surface's health.
// If it stops, the health pages keep serving the last good sweep and nothing
// reports the gap.
//
// It does NOT write self_health_checks, which this comment claimed until #9541.
// That table was written by the decommissioned indexer box's own poller, and
// nothing in this repo has ever written it -- a tree-wide grep finds only
// comments and tests.
//
// A closed name table rather than the raw cron expression: the expressions come
// from wrangler.jsonc so they are bounded today, but a label built from input
// is the shape #9001 removed elsewhere, and a name survives a schedule change
// where "0 * * * *" does not.
export function cronLabel(cron: string): string {
  // Membership, not equality: the heartbeat runs on more than one expression
  // (see LANE_HEARTBEAT_CRONS), and every one of them is the same lane for
  // reporting purposes -- a per-expression label would split one lane's cron
  // outcomes across three series.
  if (LANE_HEARTBEAT_CRONS.includes(cron)) return "lane-heartbeat";
  // The eight staleness watchdogs report under ONE label, the same way the
  // producer heartbeat does: they share a tick, and a per-lane cron label would
  // now be a label for a cron that no longer exists. Each lane still records its
  // own lane_health verdict, which is where per-lane outcomes are read.
  if (cron === WATCHDOG_HEARTBEAT_CRON) return "staleness-watchdogs";
  if (cron === HEALTH_PRUNE_CRON) return "health-prune";
  if (cron === EMBEDDING_SYNC_CRON) return "embedding-sync";
  if (cron === GITHUB_SIGNALS_SYNC_CRON) return "github-signals-sync";
  if (cron === LINK_STATUS_SYNC_CRON) return "link-status-sync";
  if (cron === RAW_CAPTURE_CRON) return "raw-capture";
  if (cron === SUBNET_BURN_CAPTURE_CRON) return "subnet-burn-capture";
  if (cron === OPERATIONAL_SURFACES_SYNC_CRON)
    return "operational-surfaces-sync";
  if (cron === SCHEMA_SNAPSHOTS_SYNC_CRON) return "schema-snapshots-sync";
  if (cron === SURFACE_VERIFICATION_SYNC_CRON)
    return "surface-verification-sync";
  if (cron === ABUSE_SCAN_CRON) return "abuse-scan";
  if (cron === UPGRADE_RADAR_CRON) return "upgrade-radar";
  if (cron === FRESHNESS_WATCHDOG_CRON) return "freshness-watchdog";
  if (cron === LANE_ALARM_CRON) return "lane-alarm";
  if (cron === SAFE_MODE_WATCHDOG_CRON) return "safe-mode-watchdog";
  if (cron === PROJECTION_LANES_CRON) return "projection-lanes";
  if (cron === EMISSION_GATE_SAMPLE_CRON) return "emission-gate-sample";
  if (cron === EMISSION_DRIFT_CHECK_CRON) return "emission-drift-check";
  if (cron === REGISTRY_SYNC_CRON) return "registry-sync";
  if (cron === REGISTRY_RESYNC_CRON) return "registry-resync";
  if (cron === DAILY_SERIES_COVERAGE_CRON) return "daily-series-coverage";
  if (cron === CHAIN_CONCENTRATION_ROLLUP_CRON)
    return "chain-concentration-rollup";
  if (cron === TOP_HOLDERS_FLOW_CRON) return "top-holders-flow";
  if (cron === TOP_HOLDERS_HOLDINGS_REFRESH_CRON)
    return "top-holders-holdings-refresh";
  if (cron === SUBNET_DEREGISTRATION_DAILY_CRON)
    return "subnet-deregistration-daily";
  if (cron === LIVE_ECONOMICS_REFRESH_CRON) return "live-economics-refresh";
  // FOUND BY THE SWEEP, not by reading: webhook-dispatch had a dispatch
  // branch and no label branch, so every one of its ticks has been filed
  // under `health-prober` since it shipped.
  if (cron === WEBHOOK_DISPATCH_CRON) return "webhook-dispatch";
  // A BRANCH, mirroring dispatch. #10815 made `dispatchScheduled` explicit --
  // `if (cron === HEALTH_PROBER_CRON)` with an `unknown cron` decline after it
  // -- and left this function on the old fall-through, so the two disagreed
  // about the same tick: dispatch reported `{ok: false, reason: "unknown
  // cron"}` while the usage record called it a health-prober run.
  if (cron === HEALTH_PROBER_CRON) return "health-prober";
  // NAMED AS UNKNOWN, not as somebody else's lane. An expression no branch
  // matched is an orphaned schedule -- a typo, or a handler that was deleted --
  // and labelling it `health-prober` filed the one event that would reveal it
  // under a lane that is working fine. A reader chasing "why did health-prober
  // fail?" is then looking at the wrong lane, which is the same
  // name-a-cause-you-did-not-measure failure the dispatch side already fixed.
  //
  // tests/api-crons-have-handlers.test.ts makes an undeclared expression hard to
  // reach at all; this is what it looks like when one gets there anyway.
  return "unknown-cron";
}

/**
 * Run a cron tick and record exactly one usage_event for it.
 *
 * Wraps the whole dispatch rather than instrumenting six call sites, for the
 * same reason the MCP protocol chokepoint does (#8993): a branch added later is
 * covered by existing rather than by remembering.
 *
 * A handler's own `ok: false` is honoured when it reports one -- the
 * account-events rollup returns `{ok: false, skipped: true}` when
 * ROLLUP_SYNC_SECRET is unset, and that is a real "did not do the work"
 * outcome, not a success.
 */
/**
 * The handle a producer lane writes through (#10104): the native producer
 * store when it owns every table the lane touches, otherwise none. The lanes
 * take an injected `db` and never learn which store answered. The native store
 * is shared by the process, so `close` has nothing to release; it stays so the
 * lanes' call shape does not depend on the store.
 */
export function producerStore(
  env: Env,
  // Unused since the per-tick connection retired; kept so the lanes' callers
  // need no change.
  _ctx: { waitUntil?: (promise: Promise<unknown>) => void } | undefined,
  tables: readonly string[],
): { db: unknown; close: () => void } {
  return {
    db: selectedNativeProducerStore(env, tables),
    close: () => undefined,
  };
}

/**
 * #10480: the revenue feed's items, read from the observation store.
 *
 * Uses producerStore, the same store the probe lane writes through. No store,
 * or one that does not own the tables, yields NO items rather than an error:
 * the revenue items are folded into the registry feed, and a store blip must
 * cost this feed its revenue entries, never 500 the feed it sits inside.
 */
export async function resolveRevenueFeedItems(
  env: Env,
  ctx?: { waitUntil?: (promise: Promise<unknown>) => void },
): Promise<FeedItem[]> {
  const store = producerStore(env, ctx, [...REVENUE_FEED_TABLES]);
  if (!store.db) return [];
  // The price leg reads the TAO/USD index through its own handle: the typed
  // series in the market schema, which the app store does not reach. A
  // missing handle suppresses only the priced ratio items.
  let priceDb: RevenueFeedDb | undefined;
  try {
    priceDb = readStore(env, TAO_USD_TABLES) as RevenueFeedDb | undefined;
  } catch {
    priceDb = undefined;
  }
  try {
    return await loadRevenueFeedItems(store.db as RevenueFeedDb, { priceDb });
  } finally {
    store.close();
  }
}

/**
 * #10512: the wallet feed's items.
 *
 * Reads the entity registry from the served artifact and the transfer history
 * through DATA_API, the same seam `resolveSubnetNewsForFeed` uses -- this
 * Worker has no direct route to the transfer tier and must not grow one.
 *
 * ONE FETCH PER DECLARED ADDRESS, and the registry currently declares NONE, so
 * this makes zero upstream calls today. That is stated rather than left to be
 * discovered: a lane whose producer never runs looks exactly like a lane that
 * ran and found nothing (#10566), and WALLET_FEED_MAX_ADDRESSES caps the fan-out
 * for the day the registry is populated.
 */
export const WALLET_FEED_MAX_ADDRESSES = 40;

/**
 * Is this artifact record one the wallet feed can read?
 *
 * A type PREDICATE, where the filter used to be a plain boolean followed by
 * `as WalletAttributionRecord[]`. The two are not the same claim: the filter
 * checked `ss58` and `category`, and the cast then asserted the OPTIONAL
 * members too -- `netuid` reaches `subnetPageUrl` and is interpolated into a
 * published URL, `source_urls` reaches `evidenceClause` and is `.join`ed. A
 * string netuid would have published `/subnets/12abc` and a non-array
 * `source_urls` would have thrown inside a feed item, and nothing here would
 * have said so first.
 *
 * schemas/entity.schema.json already enforces all of this at contribution
 * time. This is the read side of that boundary, and a served artifact is not
 * the file that was validated (#10782/#10789).
 */
function isWalletAttributionRecord(
  value: unknown,
): value is WalletAttributionRecord {
  const row = rowOf(value);
  if (!row) return false;
  if (typeof row.ss58 !== "string" || !row.ss58) return false;
  if (typeof row.category !== "string") return false;
  if (row.netuid != null && typeof row.netuid !== "number") return false;
  if (row.name != null && typeof row.name !== "string") return false;
  if (
    row.source_urls !== undefined &&
    !(
      Array.isArray(row.source_urls) &&
      row.source_urls.every((url) => typeof url === "string")
    )
  ) {
    return false;
  }
  // `review` is read only through `?.`, so absent and null are both fine; a
  // non-object present under the name is not.
  return row.review == null || rowOf(row.review) !== null;
}

export async function resolveWalletFeedItems(env: Env): Promise<FeedItem[]> {
  const artifact = await readArtifact(env, ENTITY_LABELS_ARTIFACT);
  const entities = artifact.ok ? rowOf(artifact.data)?.entities : undefined;
  const wallets = itemsOf(entities).filter(isWalletAttributionRecord);
  if (wallets.length === 0) return [];

  // Only the roles whose movement is an event: a burn's outbound is the
  // discrepancy, a treasury's is material flow. Fetching for every attributed
  // address would spend calls on ones whose movement this feed says nothing
  // about.
  const watched = wallets
    .filter((w) => w.category === "burn" || w.category === "treasury")
    .slice(0, WALLET_FEED_MAX_ADDRESSES);
  const rowsByAddress = new Map<string, WalletFlowRow[]>();
  await Promise.all(
    watched.map(async (wallet) => {
      const payload = await fetchDataApiJson(
        env,
        `/api/v1/accounts/${encodeURIComponent(wallet.ss58)}/transfers?limit=100`,
      );
      const transfers = rowOf(payload?.data)?.transfers;
      // Still `Array.isArray` rather than `rowsOf(...).length`: an ABSENT
      // `transfers` and an empty one are different answers here, and only the
      // first should leave the address out of the map.
      if (!Array.isArray(transfers)) return;
      rowsByAddress.set(
        wallet.ss58,
        rowsOf(transfers).map((t) => ({
          address: wallet.ss58,
          denomination: "tao" as const,
          netuid: null,
          // The route says `received`/`sent` from the queried account's point
          // of view; the aggregator's vocabulary is in/out.
          direction: t.direction === "received" ? "in" : "out",
          amount: typeof t.amount_tao === "number" ? t.amount_tao : null,
          observed_at: typeof t.observed_at === "string" ? t.observed_at : null,
        })),
      );
    }),
  );

  const taoUsd = await readArtifact(env, "/metagraph/network/tao-usd.json");
  const usdPerTao = taoUsd.ok
    ? rowOf(rowOf(taoUsd.data)?.latest)?.usd_per_tao
    : undefined;

  return walletFeedItems({
    wallets,
    rowsByAddress,
    prices: {
      usd_per_tao: typeof usdPerTao === "number" ? usdPerTao : null,
    },
  });
}

/**
 * What the change feeds fold in, for the REST routes, GraphQL and MCP. Each
 * source is composed once a minute, however many readers ask for it.
 */
export function feedSources(ctx?: {
  waitUntil?: (promise: Promise<unknown>) => void;
}): FeedSources {
  return {
    loadSubnetNews: (env, netuid) =>
      sharedFeedLoad(env, `news:${netuid}`, () =>
        resolveSubnetNewsForFeed(env, netuid),
      ),
    loadRevenueFeed: (env) =>
      sharedFeedLoad(env, "revenue", () => resolveRevenueFeedItems(env, ctx)),
    loadWalletFeed: (env) =>
      sharedFeedLoad(env, "wallets", () => resolveWalletFeedItems(env)),
  };
}

/** The registry records the sweep reads, from the served artifact this Worker
 * already publishes -- no new capture and no query on the indexer box. */
export async function sweepableSubnets(
  env: Env,
): Promise<Array<{ netuid: number; record: Row }>> {
  const artifact = await readArtifact(env, "/metagraph/subnets.json");
  if (!artifact.ok) return [];
  const list = (artifact.data as Row | undefined)?.subnets;
  const out: Array<{ netuid: number; record: Row }> = [];
  for (const raw of Array.isArray(list) ? list : []) {
    const record = (raw ?? {}) as Row;
    const netuid = Number(record.netuid);
    // Root is emission-ineligible, so there is no owner cut to account for and
    // nothing this sweep is looking for on its behalf.
    if (!Number.isInteger(netuid) || netuid <= 0) continue;
    out.push({ netuid, record });
  }
  return out;
}

/**
 * One subnet's registry record WITH the surfaces the sweep reads.
 *
 * SURFACES ARE NOT ON THE LIST RECORD, and assuming they were made this lane a
 * no-op for its entire life. `/metagraph/subnets.json` publishes
 * `surface_count` and the four headline URLs; it has never carried
 * `surfaces[]`. So `sweepableSources` read `undefined` for every subnet,
 * produced no URLs, and every sweep recorded `no-sources` -- which reads as
 * "the subnet declares nothing fetchable" and was in fact "we looked in the
 * wrong artifact".
 *
 * Measured against production 2026-08-14: 128 sweeps, one per subnet, ALL
 * verdict `no-sources`, `sources_checked` 0 on every row, and
 * `attribution_candidates` empty -- against 2,900 sweepable http(s) surfaces
 * the registry publishes across all 129 subnets (metagraphed#10818).
 *
 * PER-SUBNET, not the 4.26 MB aggregate. `/metagraph/surfaces.json` carries all
 * 3,442 surfaces; this resolver runs once per QUEUE MESSAGE, so reading the
 * aggregate would parse 4.26 MB per subnet inside a Worker whose whole heap is
 * 128 MB. `/metagraph/surfaces/{netuid}.json` is a declared contract path and
 * ~93 KB, and it is the only part any one message needs.
 *
 * Returns null when the subnet is not in the registry any more -- it was
 * enqueued and then delisted -- which the caller records as a resolved
 * absence.
 *
 * THROWS when the subnet exists but its surfaces cannot be read. That is OUR
 * artifact failing, not the subnet declaring nothing, and the two must not
 * produce the same row: a throw retries the message, while returning a
 * surface-less record would persist a `no-sources` finding built out of our own
 * outage. Same distinction `unreachable` keeps from `none-published`.
 */
/**
 * The declared template for one subnet's surfaces artifact, READ FROM THE
 * CONTRACT rather than restated here.
 *
 * A literal `/metagraph/surfaces/${netuid}.json` would compile, pass every unit
 * test, and silently stop resolving the day the contract moves the path -- which
 * is the same failure mode as the bug this whole resolver exists to fix, one
 * level up. `PUBLIC_ARTIFACTS` is the owner; this reads it.
 *
 * Throwing on a missing id is deliberate: the artifact is declared in
 * `src/contracts.ts` and a build where it is not is a broken contract, not a
 * condition to degrade through.
 */
const SURFACES_SUBNET_ARTIFACT_PATH = (() => {
  const declared = PUBLIC_ARTIFACTS.find(
    (entry) => entry.id === "surfaces-subnet",
  )?.path;
  if (!declared) {
    throw new Error(
      "contracts: PUBLIC_ARTIFACTS has no `surfaces-subnet` entry, which the attribution sweep resolves against",
    );
  }
  return declared;
})();

export async function sweepRecordFor(
  env: Env,
  netuid: number,
  base: Row | undefined,
): Promise<Row | null> {
  if (!base) return null;
  const surfaces = await readArtifact(
    env,
    artifactPathFromTemplate(SURFACES_SUBNET_ARTIFACT_PATH, { netuid }),
  );
  if (!surfaces.ok) {
    throw new Error(
      `attribution-sweep: surfaces artifact unavailable for netuid ${netuid}`,
    );
  }
  const published = (surfaces.data as Row | undefined)?.surfaces;
  return { ...base, surfaces: Array.isArray(published) ? published : [] };
}

/** One source, bounded. A treasury address on a page is near the top of it;
 * reading a megabyte of metagraph JSON whole would spend the budget on noise.
 * Null on any failure -- the caller counts that as reach we did not have. */
export async function fetchSweepText(url: string): Promise<string | null> {
  try {
    const res = await fetch(url, {
      headers: { "user-agent": "metagraphed-attribution-sweep" },
      signal: AbortSignal.timeout(SWEEP_FETCH_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    const text = await res.text();
    return text.slice(0, SWEEP_MAX_BYTES);
  } catch {
    return null;
  }
}

/** Every registered surface url, from the served artifact this Worker already
 * publishes -- including the probe-disabled ones, which is the entire point. */
export async function registeredSurfaces(
  env: Env,
): Promise<Array<SurfaceRef & ComputeSurfaceRef>> {
  const artifact = await readArtifact(env, "/metagraph/surfaces.json");
  if (!artifact.ok) return [];
  const list = (artifact.data as Row | undefined)?.surfaces;
  const out: Array<SurfaceRef & ComputeSurfaceRef> = [];
  for (const raw of Array.isArray(list) ? list : []) {
    const surface = (raw ?? {}) as Row;
    if (typeof surface.id === "string" && typeof surface.url === "string") {
      // `netuid` and `public_safe` ride along for the compute-declarations
      // lane (#10932), which needs to know WHOSE declaration a URL is and
      // whether it may be fetched on a schedule. The origin lane ignores them
      // -- it groups by host and a surface's owner is irrelevant to whether
      // the host is up -- so one read of the artifact still serves both rather
      // than each lane opening it for a different subset of the same rows.
      out.push({
        id: surface.id,
        url: surface.url,
        netuid: surface.netuid,
        public_safe: surface.public_safe,
      });
    }
  }
  return out;
}

/** One sample. Reads the body only to HASH it -- never for content, and never
 * with a credential: the question is whether the host is there. */
export async function probeOrigin(
  url: string,
): Promise<{ status: number | null; bodyHash: string | null }> {
  try {
    const res = await fetch(url, {
      headers: { "user-agent": "metagraphed-origin-check" },
      signal: AbortSignal.timeout(ORIGIN_PROBE_TIMEOUT_MS),
    });
    const body = (await res.text()).slice(0, ORIGIN_PROBE_MAX_BYTES);
    const digest = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(normaliseBody(body)),
    );
    const hash = [...new Uint8Array(digest)]
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    return { status: res.status, bodyHash: hash };
  } catch {
    return { status: null, bodyHash: null };
  }
}

/**
 * Every queue-backed lane's producer.
 *
 * THE POINT OF THE TABLE is that adding a lane is one entry here rather than a
 * cron minute, a dispatch branch and a constant. The grid was 97% full when the
 * third of these went in; the fourth would have taken the last slot.
 *
 * Each `enqueue` reads a list and sends it. None fetches, none opens a store --
 * that work belongs to the consumer, one invocation per subject.
 */
/**
 * One producer's result as a lane verdict (#10777).
 *
 * The RULE alone, so both shapes are assertable without standing up three
 * producers — the same split evaluateSafeMode and evaluateNeuronsStaleness use.
 *
 * `detail` prefers the producer's own words and falls back to the count,
 * because `reason` is set on every failure path in enqueueAll and absent on
 * success. Writing it as one `??` rather than a second ternary keeps "what the
 * producer said" and "how many it sent" from being two independent decisions
 * that could disagree about which case they are in.
 *
 * `age_ms` is null and not a number: nothing here is behind, something here
 * either enqueued or did not, and a number would be read as lag by every
 * consumer of lane_health.
 */
export function laneHeartbeatVerdict(result: {
  lane: string;
  ok: boolean;
  enqueued: number;
  reason?: string;
}): { lane: string; verdict: "ok" | "stale"; age_ms: null; detail: string } {
  return {
    lane: result.lane,
    verdict: result.ok ? "ok" : "stale",
    age_ms: null,
    detail: result.reason ?? `${result.enqueued} enqueued`,
  };
}

/**
 * Every queue-backed lane, with the cadence it wants (#10709).
 *
 * Typed as the scheduler's own `ScheduledLane` rather than restating `name` and
 * `everyMinutes` here, so a lane cannot be registered in a shape `lanesDue`
 * would not understand.
 *
 * `everyMinutes` is a FLOOR quantised up to the tick grid, never an exact
 * period -- see src/lane-scheduler.ts. All four are hourly today, matching the
 * dedicated crons they replaced, so the widened grid changes nothing about how
 * often any of them runs; it only shortens the wait when a tick fails.
 */
export const LANE_PRODUCERS: ReadonlyArray<
  ScheduledLane & {
    enqueue: (env: Env) => Promise<EnqueueResult>;
  }
> = [
  {
    name: "attribution-sweep",
    // Hourly with a SLICE of the eight least-recently-swept subnets: a full
    // pass over 129 subnets x up to 8 sources is ~1000 outbound requests, so
    // the cadence is what keeps a pass inside a day without ever bursting.
    everyMinutes: 60,
    enqueue: async (env) =>
      enqueueSweeps(
        env.PROBE_JOBS,
        (await sweepableSubnets(env)).map((s) => s.netuid),
      ),
  },
  {
    name: "origin-reachability",
    // Hourly, also a slice: 277 origins x up to 3 samples is ~800 requests.
    everyMinutes: 60,
    enqueue: async (env) =>
      enqueueOriginChecks(env.PROBE_JOBS, [
        ...surfacesByOrigin(await registeredSurfaces(env)).keys(),
      ]),
  },
  {
    name: COMPUTE_DECLARATIONS_LANE,
    // The surface list is the registry's, read the same way the origin lane
    // reads it -- so a declaration surface added by a contributor PR joins the
    // lane on the next tick with nothing else to change.
    everyMinutes: 60,
    enqueue: async (env) =>
      enqueueComputeDeclarations(
        env.PROBE_JOBS,
        minComputeSurfaces(await registeredSurfaces(env)),
      ),
  },
  {
    name: "revenue-probe",
    // Hourly for CITIZENSHIP rather than freshness -- these are a small team's
    // billing endpoints. SN64's `daily_revenue_summary` restates the current
    // day all day, so an hourly pass settles each day's final value where a
    // daily snapshot would freeze whatever it read mid-afternoon.
    everyMinutes: 60,
    enqueue: async (env) => {
      const artifact = await readArtifact(
        env,
        `${OPERATIONAL_SURFACES_ARTIFACT}.json`,
      );
      return enqueueRevenueProbes(
        env.PROBE_JOBS,
        eligibleRevenueSurfaces(
          artifact.ok ? (artifact.data as Row | undefined) : null,
        ).map((s) => s.id),
      );
    },
  },
];

/**
 * The staleness watchdogs, which declare a cadence instead of taking a minute.
 *
 * The sibling of LANE_PRODUCERS above, for the family that ALARMS rather than
 * enqueues, and the same trade: eight cron expressions became one heartbeat
 * (#10849 item 5). `everyMinutes` is now the single source for how often each
 * runs -- it replaces the cron expression that src/producer-cadence.ts used to
 * read the silence bound out of, so the two can no longer drift apart.
 *
 * `name` MUST equal the lane's own `lane_health.lane` value. That row's
 * `checked_at` is what gates the cadence, and each of these stamps it at the
 * moment it runs -- checked per module, and not a property of `lane_health`
 * generally. A typo here reads as never-run, so the lane runs every tick: loud,
 * which is the right way round for a mistake in a table of alarms.
 *
 * The env is `{ env, ctx }` rather than a bare Env because the neurons lane
 * carries a second write that needs a waitUntil. Nothing else here does.
 */
export const STALENESS_WATCHDOGS: ReadonlyArray<
  StalenessWatchdogLane<{ env: Env; ctx?: AppExecutionContext }>
> = [
  {
    // The poller Container feeds D1 on a 15-minute tick, and the lane's first
    // stall (a zombie instance, 2026-08-03) ran three silent hours because
    // nothing read that table. Same cadence as the lane it watches.
    name: "neurons-staleness",
    everyMinutes: 15,
    run: async ({ env, ctx }) => {
      // #10262 rides this lane rather than taking a cron of its own: it needs
      // exactly what the watchdog already reads. Guarded, and deliberately
      // AFTER the watchdog -- the alarm is the load-bearing half, so a
      // lifecycle write that throws must not cost the estate its staleness
      // verdict.
      const staleness = await runNeuronsStalenessWatchdog(env);
      const lifecycle = runSubnetLifecycleLane(env).catch(() => undefined);
      // waitUntil where there is one, AWAIT where there is not. A bare `{}` ctx
      // reaches here from callers that have none to give, and calling
      // `ctx.waitUntil` on it throws -- which would take the staleness alarm
      // down with it, the outcome the guard above exists to prevent.
      if (typeof ctx?.waitUntil === "function") ctx.waitUntil(lifecycle);
      else await lifecycle;
      return staleness;
    },
  },
  {
    // #9208. The ONLY signal that the chain-detail lane has stopped: a stalled
    // lane keeps the block list live and merely starts declining drill-down,
    // which is silent in aggregate.
    name: "chain-detail-staleness",
    everyMinutes: 15,
    run: ({ env }) => runChainDetailStalenessWatchdog(env),
  },
  {
    // #9423. Two lanes stopped writing on 2026-08-03 and nothing noticed for 31
    // hours -- the read path degrades by serving the previous card, so routes
    // kept answering 200 off numbers 44 hours old under a `7d` label.
    name: "projection-staleness",
    everyMinutes: 30,
    run: ({ env }) => runProjectionStalenessWatchdog(env),
  },
  {
    // #9464. Named for the FLOW row because this module writes two verdicts
    // (`top-holders-flow-staleness` and `top-holders-holdings-staleness`) on
    // every run, so either is a true last-run stamp and the gate needs one.
    name: "top-holders-flow-staleness",
    everyMinutes: 30,
    run: ({ env }) => runTopHoldersStalenessWatchdog(env),
  },
  {
    name: "finney-runtime",
    everyMinutes: 15,
    run: ({ env }) =>
      runFinneyRuntimeWatchdog(
        laneHealthStore(env),
        emissionRpcUrls(env.EMISSION_DRIFT_RPC_URL),
      ),
  },
  {
    name: "subnet-deregistration-recovery",
    everyMinutes: 15,
    run: ({ env }) =>
      recoverDeregistrationClose(
        env,
        emissionRpcUrls(env.EMISSION_DRIFT_RPC_URL),
      ),
  },
];

export async function handleScheduled(
  controller: AppScheduledEvent,
  env: Env,
  ctx: AppExecutionContext,
) {
  env = withArchiveObjects(env);
  const startedAt = Date.now();
  const label = cronLabel(controller?.cron || "");
  try {
    const result = await dispatchScheduled(controller, env, ctx);
    const reported = (result as { ok?: unknown } | null | undefined)?.ok;
    recordCronOutcome(
      env,
      ctx,
      label,
      typeof reported === "boolean" ? reported : true,
      startedAt,
    );
    return result;
  } catch (error) {
    recordCronOutcome(env, ctx, label, false, startedAt);
    // A cron has no caller to return an error to, so capture is the only
    // signal that it failed at all.
    const pending = Promise.resolve(
      recordExceptionEvent(env, {
        error,
        route: `cron:${label}`,
        errorCode: "internal_error",
      }),
    ).catch(() => false);
    ctx?.waitUntil?.(pending);
    throw error;
  }
}

function recordCronOutcome(
  env: Env,
  ctx: AppExecutionContext,
  label: string,
  ok: boolean,
  startedAt: number,
): void {
  try {
    const pending = Promise.resolve(
      recordUsageEvent(env, {
        route: `cron:${label}`,
        ok,
        durationMs: Date.now() - startedAt,
      }),
    ).catch(() => false);
    ctx?.waitUntil?.(pending);
  } catch {
    // Telemetry must never surface into the cron path.
  }
}

/**
 * Every cron expression this Worker handles.
 *
 * READ BY THE TEST, NOT BY THE DISPATCHER, and that is deliberate. An earlier
 * cut had `dispatchScheduled` decline against this set before its branches,
 * which made the set load-bearing at runtime -- and made the guard at the
 * bottom unreachable, because nothing could get past the first check without
 * also matching a branch. An unreachable guard is a branch no test can cover
 * and no reader can trust.
 *
 * So the set answers the question a test should ask (does wrangler.jsonc agree
 * with what this file handles, in BOTH directions) and the dispatcher answers
 * the question a request should ask (is there a branch for this cron). The two
 * are tied together by tests/api-crons-have-handlers.test.ts, which asserts
 * every entry here has an `if (cron === ...)` branch in this file.
 *
 * `HEALTH_PROBER_CRON` is a member like the other 36. Until #10815 it was the
 * absence of one: the prober ran as the unconditional fall-through, so an
 * unrecognised cron did not go quiet the way it did on data-api (#10814), it
 * ran a REAL PRODUCER on the wrong cadence.
 */
export const API_HANDLED_CRONS: readonly string[] = [
  HEALTH_PROBER_CRON,
  WEBHOOK_DISPATCH_CRON,
  HEALTH_PRUNE_CRON,
  EMBEDDING_SYNC_CRON,
  ...LANE_HEARTBEAT_CRONS,
  WATCHDOG_HEARTBEAT_CRON,
  SUBNET_BURN_CAPTURE_CRON,
  RAW_CAPTURE_CRON,
  GITHUB_SIGNALS_SYNC_CRON,
  LINK_STATUS_SYNC_CRON,
  OPERATIONAL_SURFACES_SYNC_CRON,
  SURFACE_VERIFICATION_SYNC_CRON,
  SCHEMA_SNAPSHOTS_SYNC_CRON,
  ABUSE_SCAN_CRON,
  UPGRADE_RADAR_CRON,
  SAFE_MODE_WATCHDOG_CRON,
  PROJECTION_LANES_CRON,
  FRESHNESS_WATCHDOG_CRON,
  EMISSION_GATE_SAMPLE_CRON,
  LANE_ALARM_CRON,
  REGISTRY_SYNC_CRON,
  REGISTRY_RESYNC_CRON,
  DAILY_SERIES_COVERAGE_CRON,
  CHAIN_CONCENTRATION_ROLLUP_CRON,
  SUBNET_DEREGISTRATION_DAILY_CRON,
  TOP_HOLDERS_FLOW_CRON,
  TOP_HOLDERS_HOLDINGS_REFRESH_CRON,
  LIVE_ECONOMICS_REFRESH_CRON,
  EMISSION_DRIFT_CHECK_CRON,
];

/**
 * The Gamma, service and TAO/USD oracle state (MET-7365): one finalized
 * block's storage in one transaction, with its own store and its own verdict.
 * It never rejects, even when its store cannot open, so a failure is this
 * lane's alone and never the burn series' it rides with.
 */
export async function runChainGammaLane(
  env: Env,
  ctx: { waitUntil?: (promise: Promise<unknown>) => void },
): Promise<void> {
  let ok = false;
  let detail: string;
  let store: { db: unknown; close: () => void } | undefined;
  try {
    store = producerStore(env, ctx, [...CHAIN_GAMMA_CAPTURE_TABLES]);
    const gamma = await captureChainGamma(env, {
      db: store.db as ChainGammaDb,
      // The typed tables of migration 0074, beside the capture's own.
      market: selectedMarketStore(env),
      gammaState: selectedGammaStateStore(env),
    });
    ok = gamma.ok;
    // A capture that did not succeed always names its reason.
    detail = gamma.reason ?? `captured ${gamma.captured}`;
  } catch (error) {
    detail = `store_unavailable: ${String(error)}`;
  } finally {
    store?.close();
  }
  await recordLaneVerdict(laneHealthStore(env), {
    lane: "chain-gamma",
    verdict: ok ? "ok" : "stale",
    age_ms: null,
    detail,
    checked_at: Date.now(),
  });
}

/**
 * The market families built in the database from the chain core (migration
 * 0074): each subnet's hourly candles from the account index's trades, its
 * five-minute candles (migration 0125), and
 * the TAO/USD oracle's feeds from its events. Each runs bounded slices for at
 * most its budget, newest hours first and then back toward the core's first
 * whole hour, with its own verdict; it never rejects, so a failure is this
 * lane's alone.
 */
export async function runMarketBuildLane(env: Env): Promise<void> {
  let market: ReturnType<typeof selectedMarketStore> = null;
  let unavailable: string | null = null;
  try {
    market = selectedMarketStore(env);
  } catch (error) {
    unavailable = `store_unavailable: ${String(error)}`;
  }
  const builds = [
    ["market-candles", () => market!.buildCandles()],
    ["market-candles-5m", () => market!.buildCandles5m()],
    [
      "tao-usd-feeds",
      () =>
        market!.buildTaoUsdFeeds({
          // The archive anchors the first feed the core holds unanchored.
          anchorBefore: taoUsdArchiveAnchor(env),
        }),
    ],
  ] as const;
  for (const [lane, build] of builds) {
    let ok = false;
    let detail: string;
    if (!market) detail = unavailable ?? "no_store_binding";
    else
      try {
        const outcome = await build();
        ok = outcome.reason === undefined && outcome.coverage !== null;
        detail =
          outcome.reason ??
          `built ${outcome.built}, wrote ${outcome.rows}, covers ` +
            (outcome.coverage
              ? `${outcome.coverage.from}..=${outcome.coverage.through}`
              : "nothing");
      } catch (error) {
        detail = `build_failed: ${String((error as Error)?.message ?? error)}`;
      }
    await recordLaneVerdict(laneHealthStore(env), {
      lane,
      verdict: ok ? "ok" : "stale",
      age_ms: null,
      detail,
      checked_at: Date.now(),
    });
  }
}

/**
 * Each subnet's emission split and lifecycle state (MET-7365): one finalized
 * block's storage, written as validity ranges through the state store. Its
 * own verdict, and it never rejects, even when its store binding is
 * malformed, so a failure is this lane's alone.
 */
export async function runSubnetEmissionLane(env: Env): Promise<void> {
  let ok = false;
  let detail: string;
  try {
    const capture = await captureSubnetEmission(env, {
      store: selectedSubnetEmissionStore(env),
    });
    ok = capture.ok;
    detail =
      capture.reason ??
      `${capture.subnets} subnets, ${capture.changed} ranges changed`;
  } catch (error) {
    detail = `store_unavailable: ${String(error)}`;
  }
  await recordLaneVerdict(laneHealthStore(env), {
    lane: "subnet-emission",
    verdict: ok ? "ok" : "stale",
    age_ms: null,
    detail,
    checked_at: Date.now(),
  });
}

/**
 * Every hotkey's commitment on every subnet (MET-7365): one finalized block's
 * Commitments storage, written as validity ranges through the state store.
 * Hourly -- the maps are 47,000 entries -- with its own verdict, and it never
 * rejects, even when its store binding is malformed, so a failure is this
 * lane's alone.
 */
export async function runCommitmentsLane(env: Env): Promise<void> {
  let ok = false;
  let detail: string;
  try {
    const capture = await captureCommitments(env, {
      store: selectedCommitmentsStore(env),
    });
    ok = capture.ok;
    detail =
      capture.reason ??
      `${capture.commitments} commitments, ${capture.changed} ranges changed`;
  } catch (error) {
    detail = `store_unavailable: ${String(error)}`;
  }
  await recordLaneVerdict(laneHealthStore(env), {
    lane: "commitments",
    verdict: ok ? "ok" : "stale",
    age_ms: null,
    detail,
    checked_at: Date.now(),
  });
}

async function dispatchScheduled(
  controller: AppScheduledEvent,
  env: Env,
  ctx: AppExecutionContext,
) {
  const cron = controller?.cron || "";
  // The former fast-load cron (#1346 Option A, EVENTS_LOAD_CRON, "*/3 * * * *")
  // drained R2-staged batches into the store. Its last consumer, loadStagedAccountIdentity
  // (#4324/5.1), was removed once refresh-account-identity moved to a
  // direct-to-Postgres sync running on the indexer-box cron pipeline instead of
  // GitHub Actions + R2 staging -- see workers/request-handlers/staging.mjs's
  // deletion. The trigger itself is removed from wrangler.jsonc; nothing
  // dispatches on it here anymore.
  if (cron === WEBHOOK_DISPATCH_CRON) {
    return dispatchWebhooksFromChangelog(env);
  }
  if (cron === HEALTH_PRUNE_CRON) {
    // Roll the day's raw checks into the durable daily uptime table BEFORE
    // pruning, so long-term history is never lost when 30-day raw rows are
    // deleted (PR3). Skip prune when the rollup fails so raw rows are never
    // deleted without being aggregated first.
    //
    // #4772 D1 chain-data retirement: the D1-side rollupAccountEventsDaily/
    // pruneAccountEvents/pruneBlocks/pruneExtrinsics calls that used to run here
    // are removed alongside their store tables. account_events_daily (explicitly
    // retained, NOT part of this retirement) already has its own fully
    // independent Postgres-side rollup — a dedicated hourly GitHub Actions
    // workflow calling POST /api/v1/internal/rollup-account-events-daily, reading
    // and writing Postgres directly — so it never depended on this store rollup for
    // its real production data. Leaving the D1-side call in here after dropping
    // the store's account_events would have made it fail every tick (querying a table
    // that no longer exists) and, worse, its `!eventsRollup.rolled` gate would
    // have silently skipped THIS cron's unrelated pruneHealthHistory
    // (surface_checks) prune forever — a regression to fix here, not carry.

    // Expired Auth.md registration state, independent of the rollup gate:
    // admission caps bound it, and this keeps the caps rarely met.
    const agentAuth = await pruneAgentAuthState(
      env,
      Math.floor(Date.now() / 1000),
    );
    const uptimeRollup = await rollupDailyUptime(env, { ctx });
    const snapshotPromise = writeSubnetSnapshot(env, {
      ctx,
      readArtifact,
    });
    if (!uptimeRollup.rolled) {
      const snapshot = await snapshotPromise;
      return {
        pruned: false,
        rollup_skipped_prune: true,
        uptime_rolled: uptimeRollup.rolled,
        snapshot,
        agent_auth: agentAuth,
      };
    }
    const [pruned] = await Promise.all([
      // .catch-isolated — a transient D1 error must degrade to a no-op for this
      // tick, not abort the whole Promise.all and discard the snapshot write.
      // The raw-checks prune is gated on the surface_checks rollup having
      // succeeded this tick (see pruneHealthHistory's pruneStoreChecks
      // comment) -- the combined `rolled` only proves the day aggregated,
      // not that the raw window's own rollup landed.
      pruneHealthHistory(env, {
        ctx,
        pruneRawChecks:
          (uptimeRollup as { checks_rolled?: boolean }).checks_rolled === true,
      }).catch(() => ({ pruned: false })),
      snapshotPromise,
    ]);
    return { ...pruned, agent_auth: agentAuth };
  }
  if (cron === EMBEDDING_SYNC_CRON) {
    return runEmbeddingSync(env, { readArtifact });
  }
  if (cron === WATCHDOG_HEARTBEAT_CRON) {
    // ONE clock for the eight staleness watchdogs (#10849 item 5). Each used to
    // hold a minute of its own, and the grid ran out -- counted with the step
    // expressions expanded, exactly ONE minute of sixty was unclaimed.
    //
    // Quarter-hourly, so `lanesDue` reproduces all three cadences (15/30/60)
    // exactly rather than approximately. See WATCHDOG_HEARTBEAT_CRON.
    //
    // A FAILED READ RUNS EVERYTHING, the same polarity as the producer
    // heartbeat below: loadLatestLaneHealth returns `{}` on any error, every
    // lane then reads as never-run, and all eight run. The opposite would let
    // one failed query silently stop every alarm in the estate.
    return runDueStalenessWatchdogs(
      STALENESS_WATCHDOGS,
      { env, ctx },
      {
        lastRunMs: lastRunFromLaneHealth(
          await loadLatestLaneHealth(laneHealthStore(env)),
        ),
      },
    );
  }
  if (LANE_HEARTBEAT_CRONS.includes(cron)) {
    // ONE clock for every queue-backed lane (#10715). Each producer reads a
    // list and enqueues it -- no fetching, no store handle -- so running them
    // together costs one artifact read each and nothing else.
    //
    // A new lane is added to LANE_PRODUCERS, not to the cron grid. The three
    // this replaced took three of the two minutes that were still free.
    //
    // #10709: the grid ticks more often than any lane wants, so the lanes are
    // filtered to those actually DUE. `lane_health.checked_at` is the last-run
    // stamp, and for THESE lanes it genuinely is one -- the verdict write below
    // stamps `Date.now()` at the moment the heartbeat ran. That is not true of
    // lane_health generally: several lanes are stamped with their producer's
    // pass time, which freezes while the producer is down, so this read must
    // never be generalised into "ask lane_health when anything last ran".
    //
    // A FAILED READ RUNS EVERYTHING. loadLatestLaneHealth returns `{}` on any
    // error, every lane then reads as never-run, and `lanesDue` returns them
    // all -- so a broken store degrades to the pre-#10709 behaviour of running
    // every lane every tick. The opposite polarity would let one failed query
    // silently stop all four producers, which is the exact class of failure
    // this issue exists to remove.
    const due = lanesDue(
      LANE_PRODUCERS,
      lastRunFromLaneHealth(await loadLatestLaneHealth(laneHealthStore(env))),
      Date.now(),
    );
    // NOTHING DUE NEEDS NO SPECIAL CASE, and deliberately does not get one. On a
    // widened grid most ticks legitimately have no work, and every step below
    // already does the right thing on an empty list: each due lane writes its
    // verdict, so a lane that did not run is not stamped -- which matters,
    // because a fresh `checked_at` on a lane that never ran would push its next
    // due time out by a tick and starve it. `[].every()` is `true`, so an idle
    // tick reports ok. An early return here would only add a branch reachable
    // solely with a live Postgres handle.
    // Isolate both the enqueue and its verdict. Artifact reads can throw before
    // enqueueAll gets a chance to return a decline; one such failure must not
    // erase a sibling's successful enqueue from lane_health (#12854).
    const enqueueErrors: unknown[] = [];
    const results = await Promise.all(
      due.map(async (lane) => {
        let outcome: EnqueueResult;
        try {
          outcome = await lane.enqueue(env);
        } catch (error) {
          enqueueErrors.push(error);
          outcome = {
            ok: false,
            enqueued: 0,
            // lane_health is public. Keep upstream bodies and credentials out
            // of the verdict; retain originals in the AggregateError below.
            reason: "enqueue_threw",
          };
        }
        const result = { lane: lane.name, ...outcome };
        ctx.waitUntil(
          recordLaneVerdict(laneHealthStore(env), {
            ...laneHeartbeatVerdict(result),
            checked_at: Date.now(),
          }),
        );
        return result;
      }),
    );
    // The heartbeat is ok only if EVERY producer is. One lane silently failing
    // to enqueue while the others succeed is precisely the shape that let the
    // revenue lane sit dead for two months (#10566).
    //
    // A VERDICT PER LANE, because returning them was not reporting them
    // (#10777). This computed exactly the right object and handed it to
    // handleScheduled, whose return value workers/api.entry.ts discards -- the
    // same #9440 shape the SafeMode watchdog had, reintroduced by the three
    // lanes that moved onto this heartbeat and lost their own verdict writes on
    // the way. Measured 2026-08-11: `revenue-probe` read `unknown -- no verdict
    // for 194m (cadence ~60m)` while the heartbeat had run on schedule every
    // hour, because "ran and could not enqueue" and "never ran" produce the
    // same nothing.
    //
    // Per lane rather than one row for the heartbeat: `no_eligible_surfaces` on
    // the revenue lane and a missing binding on the sweep lane send a reader to
    // different places, and a single verdict would collapse them into "the
    // heartbeat is unhappy".
    // Preserve the cron's exception telemetry after every settled producer has
    // scheduled its own verdict. A thrown producer must not turn the tick ok.
    if (enqueueErrors.length) {
      throw new AggregateError(enqueueErrors, "Lane heartbeat enqueue failed");
    }
    return {
      ok: results.every((r) => r.ok),
      lanes: results,
      // How many were gated out, so a tick that ran two of four is readable as
      // "two were not due" rather than as two lanes having gone missing.
      skipped: LANE_PRODUCERS.length - results.length,
    };
  }
  if (cron === SUBNET_BURN_CAPTURE_CRON) {
    // #9402: one state_queryStorageAt covering every subnet, then one batched D1
    // write. Never throws -- a capture lane that could take down the cron it runs on
    // would be worse than a gap in the series.
    {
      const store = producerStore(env, ctx, [SUBNET_BURN_HISTORY_TABLE]);
      try {
        const result = await captureSubnetBurnHistory(env, {
          db: store.db as BurnHistoryDb,
        });
        // A VERDICT, because this lane had none (#10172). captureSubnetBurnHistory
        // never throws by design -- a capture lane that could take down its own
        // cron would be worse than a gap -- so its failures arrive as a returned
        // `{ ok: false, reason }` that nothing was reading. That is how an
        // INSERT OR REPLACE rejected by Postgres went unnoticed for five hours
        // while the series sat frozen. Now it lands where every other lane's
        // does, and lane-alarm can see it.
        ctx.waitUntil(
          recordLaneVerdict(laneHealthStore(env), {
            lane: "subnet-burn",
            verdict: result.ok ? "ok" : "stale",
            age_ms: null,
            detail: result.ok
              ? `captured ${result.captured}${result.pruned ? ", pruned" : ""}`
              : (result.reason ?? "capture failed"),
            checked_at: Date.now(),
          }).then(() => undefined),
        );
        // COVERAGE, on the same tick that wrote it (#10308).
        //
        // Deliberately not its own cron -- but NOT for the reason this comment
        // used to give. It cited Workers Builds deploying code without cron
        // triggers; measured 2026-08-15 that is false for this Worker (#11362's
        // new schedule appeared two seconds after its deploy, with no manual
        // step). See workers/config.ts's LANE_HEARTBEAT_EXTRA_CRON note.
        //
        // The reasons that survive are the ones below: a minute on this grid is
        // scarce (three were free), and riding the capture tick is when the
        // answer is knowable at all.
        //
        // Riding the capture tick is also when the answer is knowable: the
        // rows have just landed, so "how many netuids does the newest stamp
        // carry" is a question about THIS pass rather than about whichever
        // pass happened to be newest when a separate schedule fired.
        //
        // waitUntil, not awaited: the capture's own result is what the cron
        // reports, and a watchdog must never be able to fail the lane it
        // watches.
        ctx.waitUntil(runSubnetBurnCoverageWatchdog(env).then(() => undefined));
        // The Gamma, service and TAO/USD oracle state (MET-7365) rides the
        // same tick, in the background like the watchdog: the burn result is
        // what the cron reports.
        ctx.waitUntil(runChainGammaLane(env, ctx));
        // The market families the database builds from the chain core
        // (candles, the oracle's feeds), the same way.
        ctx.waitUntil(runMarketBuildLane(env));
        // Each subnet's emission split and lifecycle state (MET-7365), the
        // same way.
        ctx.waitUntil(runSubnetEmissionLane(env));
        // Every hotkey's commitment (MET-7365), on the hour's first tick.
        if (commitmentsCaptureDue(controller.scheduledTime))
          ctx.waitUntil(runCommitmentsLane(env));
        return result;
      } finally {
        store.close();
      }
    }
  }
  if (cron === RAW_CAPTURE_CRON) {
    // Gap-free capture of raw extrinsic/event bytes into PostgreSQL, replacing
    // what the decommissioned indexer box used to produce. Durable-first on
    // purpose: the bytes land before anything decodes them, because decode is
    // re-runnable and a missed block is not. See src/raw-chain-capture.ts.
    return runRawCaptureSync(env);
  }
  if (cron === GITHUB_SIGNALS_SYNC_CRON) {
    // #233 pattern: daily GitHub dev-signal capture written straight to the
    // R2 store, replacing the retired sync-github-signals.yml bot-PR lane --
    // see src/github-signals-sync.ts's header for the provenance, repo-list
    // sourcing, token posture, and subrequest budget.
    return runGithubSignalsSync(env, ctx, { readArtifact });
  }
  if (cron === LINK_STATUS_SYNC_CRON) {
    // #9907/#9914/#9917: the daily link-rot sweep over the registry's
    // REFERENCE urls -- source_urls, provider urls, and the surface kinds
    // OPERATIONAL_SURFACE_KINDS keeps out of the prober. Writes its own R2
    // store and never touches health/uptime/incidents; see
    // src/link-status-sync.ts's header for why those are separate lanes.
    return runLinkStatusSync(env, ctx, { readArtifact });
  }
  if (cron === OPERATIONAL_SURFACES_SYNC_CRON) {
    // #9096: hourly derivation of the prober's cold-start surface list from
    // the published registry, written straight to the R2 store the prober now
    // reads first -- replacing the retired sync-operational-surfaces.yml
    // bot-PR lane. See src/operational-surfaces-sync.ts's header for the
    // derivation-equivalence argument and the schema_source carry-forward.
    return runOperationalSurfacesSync(env, ctx, { readArtifact });
  }
  if (cron === SURFACE_VERIFICATION_SYNC_CRON) {
    // #9096: daily per-surface probe-evidence sweep straight out of D1,
    // replacing the retired sync-surface-verification.yml bot-PR lane. This
    // snapshot is the ONLY producer of `machine-verified`, so the module
    // refuses to run rather than run degraded -- see its header.
    return runSurfaceVerificationSync(env, ctx, { readArtifact });
  }
  if (cron === SCHEMA_SNAPSHOTS_SYNC_CRON) {
    // #9096: daily promotion of the published OpenAPI index into the durable
    // drift baseline, with last-good retention, replacing the retired
    // sync-schema-snapshots.yml bot-PR lane. The live capture itself stays in
    // Node -- see the module header for why that split is deliberate.
    return runSchemaSnapshotsSync(env, ctx, { readArtifact });
  }
  if (cron === ABUSE_SCAN_CRON) {
    // #8611: score recent per-key usage and report a spike to the ops channel.
    //
    // Daily, not hourly. Every signal is an aggregate over whole DAYS of usage
    // (sustained ceiling-riding needs a multi-day run), so a tighter cadence
    // would re-report the same standing set of accounts and train whoever
    // watches the channel to ignore it. Nothing here blocks anybody -- it
    // notifies, and a human decides via the block route.
    return runAbuseScan(env, ctx);
  }
  if (cron === UPGRADE_RADAR_CRON) {
    // #8702: capture GitHub's release/BIT state and report a new testnet soak.
    return runUpgradeRadarScan(env, ctx);
  }
  if (cron === SAFE_MODE_WATCHDOG_CRON) {
    // SafeMode is the emergency chain pause. Zero alerts is the correct steady
    // state -- it means nothing has gone wrong, not that the watchdog is idle.
    return runSafeModeWatchdog(env);
  }
  if (cron === PROJECTION_LANES_CRON) {
    // #9146: recompute the windowed-aggregate artifacts (every lane in
    // PROJECTION_LANES) from the lakehouse. See src/projection-lanes.ts's
    // header for why these routes are a cron and not a one-shot artifact or
    // a request-time reader. The #8998 wrapper above records the tick's
    // usage_event; lane-level failures record their own exceptions.
    return runProjectionLanes(env);
  }
  if (cron === FRESHNESS_WATCHDOG_CRON) {
    // The alarm that replaces the box-side monitoring stack: notice when a
    // publish lane stops moving, which serving a 200 from stale artifacts
    // otherwise hides completely.
    return runFreshnessWatchdog(env, ctx);
  }
  if (cron === EMISSION_GATE_SAMPLE_CRON) {
    // The emission-gate sampler, formerly the 10-minute Actions schedule.
    // Chain reads live in src/emission-gate-sampler.ts (shared verbatim with
    // the script shell); persistence goes through the SAME token-authed sync
    // handler the external callers use, as an in-process synthetic Request --
    // one code path for the differs and their store writes no matter who calls.
    if (!env.EMISSION_GATE_SYNC_SECRET) {
      return {
        ok: false,
        skipped: true,
        reason: "EMISSION_GATE_SYNC_SECRET not configured",
      };
    }
    // A dedicated override runs alone. The generic head URL equals the first
    // archive in production; treating that default as an override disabled
    // failover despite the sampler supporting it (#10742).
    //
    // The offset is derived from the tick rather than kept in module state: an
    // isolate-local counter restarts at zero on every cold start, so it would
    // pin nearly every sample to the first endpoint and spread nothing.
    const sample = await sampleEmissionGateWithFailover({
      urls: emissionRpcUrls(
        env.EMISSION_SAMPLER_RPC_URL,
        env.CHAIN_HEAD_RPC_URL,
      ),
      offset: Math.floor(Date.now() / EMISSION_GATE_SAMPLE_INTERVAL_MS),
    });
    const response = await handleEmissionGateSync(
      new Request(
        "https://internal.metagraph.sh/api/v1/internal/emission-gate-sync",
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-emission-gate-sync-token": env.EMISSION_GATE_SYNC_SECRET,
          },
          body: JSON.stringify(sample),
        },
      ),
      env,
      ctx,
    );
    const body = asJsonObject(await response.json());
    return { ok: response.ok, status: response.status, body };
  }
  if (cron === LANE_ALARM_CRON) {
    // The reader for everything the watchdogs below write. Every other branch
    // in this dispatcher produces a verdict; this is the only one that CONSUMES
    // them, which is why a 28-hour outage could sit in lane_health with a
    // correct verdict on every tick and reach nobody (#9330/#9340).
    return runLaneAlarm(env);
  }
  if (cron === REGISTRY_SYNC_CRON) {
    // #9779: the registry had NO writer. Its only sync path was a pair of
    // scripts invoked from GitHub Actions that no workflow calls, and
    // surface_history froze on 2026-08-02 as a result. Returns a summary
    // rather than throwing, like the rest of the cron family.
    return runRegistrySyncLane(env);
  }
  if (cron === REGISTRY_RESYNC_CRON) {
    // #10236: the incremental lane above only ever syncs forward from its
    // cursor, and the "scheduled full resync" its comment relies on to close
    // any pre-existing gap was one of the same dead GitHub Actions scripts.
    // The registry tables sat 145-160h stale while `registry-sync` reported
    // `ok` on every tick, because "no registry files changed" was true for the
    // window it looks at and the gap was outside it.
    return runRegistryResyncLane(env);
  }
  if (cron === DAILY_SERIES_COVERAGE_CRON) {
    // #9781: 2026-08-06 is missing entirely from neuron_daily and
    // account_position_daily, and nothing noticed, because every watchdog here
    // asks how old the NEWEST row is -- a question structurally blind to a hole
    // in the middle. neuron_daily is the history source and only ~26 days deep,
    // so a missed day ages out of any recomputable window and becomes permanent.
    //
    // THREE WATCHDOGS, ONE MINUTE (#11226, #11328). The degenerate-output and
    // axon-announcement checks share this tick rather than taking crons of
    // their own: #10709 halved nothing by adding two more, and this Worker
    // still declares 39. The cadence argument is the same one written above --
    // neither a lane that classifies nothing nor a subnet whose miners stopped
    // announcing heals on its own, so the value is noticing at all, not
    // noticing fast. They record separate lane verdicts, so sharing a minute
    // does not merge their reporting.
    //
    // The axon check belongs on THIS tick specifically rather than any spare
    // one: it reads `neuron_daily`, which is the table the coverage watchdog
    // beside it already opens, and 07:35/19:35 is after both daily rollup
    // windows -- so it compares a day that is complete rather than one being
    // written underneath it.
    const bag = env;
    const [series] = await Promise.all([
      runDailySeriesCoverageWatchdog(bag),
      runDegenerateOutputWatchdog(bag),
      runAxonAnnouncementWatchdog(bag),
    ]);
    return series;
  }
  if (cron === CHAIN_CONCENTRATION_ROLLUP_CRON) {
    // #9628: compute the network-wide concentration card for every COMPLETE
    // day that has none yet, bounded per tick. Runs the same builder
    // /chain/concentration serves, so a historical point and the live card are
    // one computation -- see src/chain-concentration-rollup.ts.
    // The native concentration store is the only source: the relational
    // `neuron_daily` the rollup once fell back to is no longer written, so a
    // day derived from it would be a frozen one. Unbound, the rollup answers
    // `unavailable` rather than reading it.
    const native = selectedChainConcentrationStore(env) ?? undefined;
    // The insider day's rows ride this hourly tick once the daily pass is over:
    // whatever a stopped or short pass left is read here. Two small reads when
    // the day is whole. The lane reports its own verdict and never throws.
    const [rollup] = await Promise.all([
      rollupChainConcentration(null, { env, native }),
      ...(insiderDailyFillDue(controller.scheduledTime)
        ? [runSubnetInsiderDailyLane(env, { fill: true, signal: ctx.signal })]
        : []),
    ]);
    return rollup;
  }
  if (cron === SUBNET_DEREGISTRATION_DAILY_CRON) {
    // #10296: one row per subnet per day of what the deregistration ranking is
    // computed FROM. It stores the four MEASURED inputs, never the derived
    // rank -- so a later correction to the ranking rule reaches the whole
    // series instead of leaving it a record of the old rule's answers.
    //
    // Reads the same economics blob the live route does, so there is no
    // producer change and no new chain read. Never throws: a capture lane that
    // could take down the cron it shares would be worse than a gap.
    //
    // The insider signals' daily row rides the same tick (src/insider-daily.ts):
    // each subnet's signal values, read as the live route reads them, from
    // which the score is replayed. It records its own lane verdict and never
    // throws either, so sharing the minute merges neither lane's reporting.
    const [deregistration] = await Promise.all([
      runSubnetDeregistrationDailyLane(env, {
        readEconomics: () =>
          resolveEmissionPipelineEconomics({
            env,
            // Wrapped rather than passed by reference: readEconomicsCurrentKv's
            // second parameter is `now`, not the `key` this seam declares, and
            // handing it over directly would bind a cache key into a clock.
            readHealthKv: (e: Env) => readEconomicsCurrentKv(e),
            contractVersion: contractVersion(env),
            // NO ARTIFACT FALLBACK, deliberately. The published
            // /metagraph/economics.json cannot produce a ranking -- measured
            // 2026-08-10, it carries `moving_price_pinned` and NOTHING ELSE
            // this needs:
            //
            //   chain_state.network_immunity_period   absent
            //   subnets[].registered_at_block         null
            //   subnets[].subnet_mechanism            null
            //
            // Only the live KV blob (meta.source: live-cron-prober) has them,
            // which is why /api/v1/chain/deregistration-ranking answers from
            // it. Passing a fallback that provably cannot succeed would mean an
            // `economics_unavailable` verdict has two possible causes and the
            // operator has to rule one out; with KV as the only source it has
            // exactly one.
            readArtifact: async () => null,
          }),
      }),
      runSubnetInsiderDailyLane(env, { signal: ctx.signal }),
    ]);
    return deregistration;
  }
  if (cron === TOP_HOLDERS_FLOW_CRON) {
    // #9469: recompute the top-holders net_flow_7d/30d/90d ranking from
    // chain.account_events. Its own daily branch rather than a slot in
    // PROJECTION_LANES because the shared tick is twice-hourly and this scan
    // is 1.65 GB -- see TOP_HOLDERS_FLOW_CRON in workers/config.ts. The lane
    // reuses runProjectionLane, so a declined compute leaves yesterday's
    // ranking in place and records one exception under
    // projection:top-holders-flow rather than publishing an empty one.
    return runProjectionLane(env, TOP_HOLDERS_FLOW_LANE);
  }
  if (cron === TOP_HOLDERS_HOLDINGS_REFRESH_CRON) {
    // #9632: republish free_tao/delegated_tao/total_tao over the row set the
    // branch above already produced, three-hourly, WITHOUT touching the
    // net_flow_* ranking or its vintage. Same runner and therefore the same
    // all-or-nothing posture: every decline in that module leaves the published
    // leaderboard exactly as it is, including the one that matters most --
    // "there is no artifact yet" is the daily lane's job, never this one's.
    return runProjectionLane(env, TOP_HOLDERS_HOLDINGS_REFRESH_LANE);
  }
  if (cron === LIVE_ECONOMICS_REFRESH_CRON) {
    // The live-economics refresh, formerly the 3-hourly Actions schedule and
    // the last data lane on it. All the chain/store reading and the whole build
    // live in src/live-economics-refresh.ts; this branch owns only the
    // reader injection, exactly as the github-signals branch above does.
    //
    // NOTHING HERE THROWS BY DESIGN. The KV key it writes SHADOWS the R2
    // economics artifact, so a degraded blob is worse than no write at all --
    // the module returns ok:false and skips the write instead, and the #8998
    // wrapper records that as a failed tick.
    return refreshLiveEconomics(env, { readArtifact });
  }
  if (cron === EMISSION_DRIFT_CHECK_CRON) {
    // The live emission-drift check, formerly the 30-minute Actions schedule.
    // The whole read-reconstruct-judge sequence lives in
    // src/emission-drift-check.ts (shared verbatim with the script shell);
    // this branch owns only the cron-caller policy. A divergence THROWS -- the
    // scheduled-run scaffolding then records the cron failure and the
    // exception under cron:emission-drift-check, which is the same visibility
    // the Actions run's red X provided.
    const { summary, reasons } = await checkEmissionDriftWithFailover({
      urls: emissionRpcUrls(env.EMISSION_DRIFT_RPC_URL),
    });
    if (reasons.length > 0) {
      throw new Error(`emission drift: ${reasons.join("; ")}`);
    }
    return { ok: true, ...summary };
  }
  // A BRANCH, where this used to be the fall-through. Everything inside belongs
  // to HEALTH_PROBER_CRON and nothing else may reach it: runHealthProber
  // writes surface_checks, surface_status, surface_uptime_daily,
  // subnet_snapshots and lane_health. An unrecognised expression reaching
  // either of those was the bug (#10815).
  if (cron === HEALTH_PROBER_CRON) {
    // The head poll's bootstrap is not here any more: crons run in the
    // producer, where no chain owner is composed, so the call was refused on
    // every tick. The serving owner arms its own head poll
    // (createNativeChainOwner's runDueAlarm, src/native-chain-firehose.ts).
    return runHealthProber(env, ctx);
  }

  // The only way out that is not a named lane. Reached by an expression no
  // branch above matched -- whether it is undeclared (a typo, or a schedule
  // whose handler was deleted) or declared in API_HANDLED_CRONS with no branch
  // written for it. Both are the same fault from a caller's side: a schedule
  // that fires and does nothing, which is strictly better than the health
  // prober running on someone else's cadence.
  return { ok: false, skipped: true, reason: "unknown cron" };
}

// Postgres-backed all-events tier proxy (ADR 0013). The dedicated data Worker
// (DATA_API) returns a bare JSON body; this rewraps it in the canonical API
// envelope so /api/v1/chain-events* matches the OpenAPI contract (typed `data`
// payload + ETag/cache headers) like every other route. The MCP get_chain_activity
// tool calls DATA_API directly and keeps consuming the bare shape — only this
// public REST path is enveloped. 503 when the binding is absent (e.g. a preview
// deploy without the data Worker); upstream non-2xx maps to a clean error envelope.
// Stable CSV column order for the ?format=csv download of the all-events feed —
// the flat scalar fields of the DATA_API event rows. The nested `args` object is
// intentionally omitted (it has no flat CSV representation); callers who need it
// use the JSON envelope.
const CHAIN_EVENTS_CSV_COLUMNS = [
  "block_number",
  "event_index",
  "pallet",
  "method",
  "phase",
  "extrinsic_index",
  "observed_at",
];

// Response cache for this proxy's upstream (DATA_API) body, keyed on the
// request path+search -- every param (netuid, kind, window, limit) fully
// determines the content. Deliberately caches the parsed upstream JSON, not
// the final client-facing Response: envelopeResponse's ETag/304 handling and
// the CSV-vs-JSON format branch below both stay per-request and cheap
// (no Postgres/Hyperdrive round trip either way), while the one expensive
// part -- the DATA_API fetch -- gets skipped on a hit. Mirrors the
// caches.default pattern already proven in request-handlers/rpc-proxy.ts
// and request-handlers/analytics.ts (metagraphed#6767); short, fixed TTL
// (no freshness-stamp invalidation, unlike analytics.ts's D1-fallback-aware
// version) since this tier has no publish-time snapshot to key off of.
const CHAIN_EVENTS_PROXY_CACHE_TTL_SECONDS = 60;

/**
 * How long one chain-events answer may sit at the edge (#11003).
 *
 * The flat 60 s this replaces was throwing away answers incapable of changing.
 * `chainEventsCacheKey` is namespaced by contract version, network and the
 * full request, so an answer whose whole window is FINAL cannot go stale within
 * its own key. Production showed the cost of pretending otherwise: a
 * `cache_status: STALE` on finalized block 8803453, i.e. an answer we
 * computed, stored, discarded 60 seconds later, and re-derived.
 *
 * FINALITY, not a tier label, decides it. The chain core writes finalized
 * blocks only, so the reader marks an answer `final` when its window lies at
 * or below the coverage's head: one block's events, and a feed page a cursor
 * or `before` pins there. Page 1 reads down from the moving head, and the
 * stats aggregate covers the newest blocks, so neither is final and both keep
 * 60 s; so does anything the reader did not mark.
 */
export function chainEventsCacheTtlSeconds(
  answer: { final?: boolean } | null,
): number {
  return answer?.final === true
    ? CHAIN_DETAIL_EDGE_CACHE_TTL_SECONDS
    : CHAIN_EVENTS_PROXY_CACHE_TTL_SECONDS;
}

// A service binding can REJECT, not merely return a bad status. An unreachable
// DATA_API -- Hyperdrive down, the upstream Worker over its duration limit, the
// binding absent at runtime -- makes `fetch` throw. Every proxy below used to
// let that rejection propagate into handleRequest, which has no top-level
// try/catch (and api.entry.ts stopped wrapping when Sentry was removed), so the
// caller got an opaque 500 instead of a diagnosis.
//
// This matters most in exactly the situation it was least tested for: when the
// Postgres tier goes away for good, EVERY one of these paths throws rather than
// degrades. A structured 503 is the difference between a site that is honestly
// degraded and one that looks broken.
//
// Returns a discriminated result rather than a Response so each call site keeps
// its own error code -- the codes are part of the published contract and must
// not be flattened into a shared one.
async function fetchDataApiOrUnreachable(
  env: Env,
  request: Request,
): Promise<{ upstream: Response } | { unreachable: true }> {
  let upstream: Response;
  try {
    upstream = await env.DATA_API.fetch(request);
  } catch {
    return { unreachable: true };
  }
  // Not one of the caller's own codes: the tier is there, and a retry works.
  await rejectCapacityRefusal(upstream, request);
  return { upstream };
}

/**
 * Edge-cache key for one chain-events family answer.
 *
 * NETWORK-SCOPED, because the `/{network}/` prefix is stripped before dispatch:
 * mainnet and testnet reach this handler with byte-identical pathnames, so a
 * key built from the path alone would serve a testnet page to the next mainnet
 * caller. The two chains' block numbers overlap, so nothing downstream -- not
 * the envelope, not the caller -- could tell that had happened.
 */
async function chainEventsCacheKey(
  env: Env,
  url: URL,
  network: ChainNetworkId,
) {
  return new Request(
    `https://edge-cache.metagraph.sh/chain-events/${encodeURIComponent(
      contractVersion(env),
    )}/${network}${url.pathname}${url.search}`,
  );
}

/**
 * Fire a cache write into `waitUntil` WITHOUT letting its failure surface
 * (#11022).
 *
 * A `cache.put` can reject — most often `Network connection lost.` when the
 * caller disconnected and the response body being cloned is already gone. An
 * unhandled rejection inside `waitUntil` is recorded by the runtime as an
 * exception span event, so a visitor closing a tab produced an ERROR carrying
 * `outcome: "ok"`: the request succeeded, and we filed a fault anyway.
 *
 * That was ~27% of this Worker's entire error channel over a 3-day window, and
 * the routes it named are exactly the cache-eligible ones — `/api/v1/health`,
 * `/api/v1/subnets/{n}/health`, `/api/v1/subnets/{n}/endpoints`,
 * `/api/v1/economics`, `/api/v1/validators/economics`,
 * `/api/v1/endpoint-incidents`.
 *
 * Caching is best-effort by definition: a write we could not make is a cache
 * miss next time, not an incident. This is the same posture src/icon-proxy.ts
 * already takes on its own `bucket.put` ("caching is best-effort"), applied to
 * the four edge-cache writes that never got it.
 *
 * Deliberately swallowing rather than logging: the condition is
 * indistinguishable from an ordinary disconnect, it is not actionable, and a
 * log line per disconnect just moves the noise rather than removing it.
 *
 * Takes a THUNK, not a promise. `ctx?.waitUntil?.(store.put(...))` does not
 * evaluate its argument when `waitUntil` is nullish -- optional CALL syntax
 * skips the arguments entirely -- so passing the promise to a helper would
 * start the write on a context that cannot defer it, which is a behaviour
 * change and not the one intended.
 */
function cacheWrite(ctx: Ctx | undefined, write: () => Promise<unknown>): void {
  ctx?.waitUntil?.(write().catch(() => {}));
}

/** An unavailable optional edge cache must not prevent a canonical read. */
async function cacheRead(cacheable: { store: Cache; key: Request }) {
  try {
    return await cacheable.store.match(cacheable.key);
  } catch {
    return undefined;
  }
}

/**
 * Edge-cache TTL for a chain-detail answer the handler has declared immutable
 * (#11001).
 *
 * One hour, and the bound is the decode lane's own reconciliation window rather
 * than a guess: chainDetailGapResponse states the lane "closes [a gap] within
 * the hour", so an hour is the longest a re-decode can leave a stored answer
 * disagreeing with the store behind it. The key is already namespaced by
 * contract version and response-shape generation, so either kind of change
 * invalidates independently of this.
 *
 * Deliberately longer than the 600 s `static` profile the response advertises to
 * clients: that number is a browser's revalidation interval, this one is how
 * long OUR edge may answer without re-paying a lakehouse scan. They are
 * different questions and were never the same number.
 */
const CHAIN_DETAIL_EDGE_CACHE_TTL_SECONDS = 3600;
const CHAIN_DETAIL_SETTLED_SHORT_CACHE_TTL_SECONDS = 60;

/**
 * Cache namespace for the serialized chain-detail response shape.
 *
 * The public contract version is intentionally long-lived across compatible
 * field additions. Those additions can still make a previously cached body
 * fail the current response audit, so advance this generation whenever a
 * chain-detail response gains required fields or changes serialization.
 */
const CHAIN_DETAIL_CACHE_SCHEMA_GENERATION = "2";

/**
 * Edge-cache key for one chain-detail answer (block / extrinsic detail).
 *
 * NETWORK-SCOPED for the same reason chainEventsCacheKey is: the `/{network}/`
 * prefix is stripped before dispatch, so mainnet and testnet reach these
 * handlers with byte-identical pathnames and the two chains' block numbers
 * overlap. A key built from the path alone would serve a testnet block to the
 * next mainnet caller and nothing downstream could tell.
 */
export function chainDetailCacheKey(
  env: Env,
  url: URL,
  network: ChainNetworkId,
) {
  const events =
    network === "mainnet" && BLOCK_EVENTS_PATH_PATTERN.exec(url.pathname);
  const revision = events && blockEventRevisions()?.version(events[1]);
  const suffix = revision ? `/r${revision}` : "";
  return new Request(
    `https://edge-cache.metagraph.sh/chain-detail/${encodeURIComponent(
      contractVersion(env),
    )}/${CHAIN_DETAIL_CACHE_SCHEMA_GENERATION}${suffix}/${network}${url.pathname}${url.search}`,
  );
}

/**
 * Serve one chain-detail route through the edge cache (#11001).
 *
 * `/api/v1/blocks/{ref}` and `/api/v1/extrinsics/{hash}` reached NO cache at
 * all before this. They return from dispatchChainHistoryRoute, which is upstream
 * of handleNetworkScopedRequest's `edgeCacheable` lookup, so every request paid a
 * full lakehouse scan — measured at 747–3465 ms TTFB, on what #9004 measured as
 * the single largest route in the project at 758,995 requests/day. Neither route
 * is in LIVE_OVERLAY_ROUTE_IDS, the set that names deliberate exclusions, so
 * nothing had decided this; dispatch order had.
 *
 * WHAT MAY BE STORED is decided by the handler, not here. Each one already
 * knows whether its answer is settled -- a resolved, non-empty answer from the
 * chain core, which writes finalized blocks only -- and encodes it in the
 * response's cache profile: settled gets `static`, an empty or unresolved one
 * `short`. So this reads one header rather than re-deriving a "how final is
 * this block" rule that would then have to agree with three handlers'
 * independent judgement. A gap (503) and a 304 are excluded by the same test,
 * without naming either.
 *
 * The rate limiter stays UPSTREAM of this, on purpose. A cache hit is cheap for
 * us but a caller walking 8.8M blocks is still a caller walking 8.8M blocks, and
 * metering that is the whole point of #11000's ceiling — serving it from cache
 * must not make it free.
 */
export async function withChainDetailEdgeCache(
  request: Request,
  env: Env,
  url: URL,
  network: ChainNetworkId,
  ctx: Ctx,
  produce: () => Promise<Response>,
): Promise<Response> {
  const cacheable =
    request.method === "GET"
      ? cacheableWith(chainDetailCacheKey(env, url, network))
      : null;
  if (!cacheable) return produce();

  const hit = await cacheRead(cacheable);
  if (hit) {
    // Honour a conditional request against the stored body's weak ETag, so a
    // polling agent gets a 304 off a warm edge rather than the whole payload
    // (mirrors envelopeResponse and the artifact cache's own hit path).
    if (ifNoneMatchSatisfied(request, hit.headers.get("etag"))) {
      return withCacheStatus(
        new Response(null, { status: 304, headers: hit.headers }),
        "hit",
      );
    }
    return withCacheStatus(hit, "hit");
  }

  const before = degradedSnapshot();
  const response = await produce();
  labelDegradedResponse(response, before);
  const profile = response.headers.get("x-metagraph-cache-profile");
  const settledShort =
    profile === "short" &&
    (response as SettledShortCacheResponse)[METAGRAPH_SETTLED_SHORT_CACHE] ===
      true;
  const cacheTtl =
    profile === "static"
      ? CHAIN_DETAIL_EDGE_CACHE_TTL_SECONDS
      : settledShort
        ? CHAIN_DETAIL_SETTLED_SHORT_CACHE_TTL_SECONDS
        : null;
  if (
    response.status === 200 &&
    cacheTtl !== null &&
    !degradedSince(before).transient &&
    !response.headers.has(DEGRADED_HEADER)
  ) {
    // Stored with OUR ttl, not the client-facing one. Built explicitly rather
    // than by passing the Response as an init so the headers are copied into a
    // fresh Headers and mutating them cannot reach the response we return.
    const stored = new Response(response.clone().body, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
    stored.headers.set("cache-control", `public, s-maxage=${cacheTtl}`);
    cacheWrite(ctx, () => cacheable.store.put(cacheable.key, stored));
  }
  // Stamped on the returned response only -- `stored` above is the cache's own
  // copy and must not carry this request's verdict. See `withCacheStatus`.
  return withCacheStatus(response, "miss");
}

/**
 * The chain-events family: the all-events feed, its stats aggregate, one
 * block's raw events, and the three per-subnet histories that read the same
 * store.
 *
 * NOT A PROXY ANY MORE (#8700). All six used to be forwarded to the DATA_API
 * service binding first, with the lakehouse ladder below as a FAILURE path.
 * That binding's Postgres store is gone -- #9186 unbound HYPERDRIVE, #9193
 * deleted the reader behind it -- so the forward was a subrequest that could
 * only 503. Measured in production 2026-08-04: every one of the six reports a
 * ladder-produced `meta.source`, and the proxy's own `data-worker-postgres`
 * label is unreachable.
 *
 * The round-trip that cannot succeed was the obvious cost. The expensive one
 * was silent: the edge cache was written only `if (upstreamOk)`, so it was
 * never written, never read, and every request paid a full R2 SQL scan
 * (18.6 MB for one feed page). The ladder is the primary path now and ITS
 * answers are what get cached.
 *
 * It is also what lets the family serve off mainnet at all. DATA_API has no
 * network dimension, so forwarding a testnet request there would have answered
 * it with mainnet's events under a testnet path -- well-formed, and therefore
 * undetectable by anything downstream.
 */
/* Exported for tests: the unmapped-path branch is unreachable through the
 * router, which admits only paths the payload map covers. */
export async function handleChainEventsFamily(
  request: Request,
  env: Env,
  url: URL,
  ctx: Ctx,
  network: typeof DEFAULT_NETWORK = DEFAULT_NETWORK,
) {
  // Reject a parameter this route does not declare, BEFORE the cache lookup
  // (#9149). Readers ignore what they do not recognise, so `?palet=Balances`
  // used to return the UNFILTERED feed as a 200 -- and
  // `?pallet=Balances&methd=Transfer` was worse, applying one filter and
  // dropping the other, which looks filtered.
  //
  // Ahead of the cache on purpose: the key is built from the full search
  // string, so an unknown param would otherwise mint a fresh cache entry per
  // typo, all holding the same unfiltered body.
  //
  // The allow-list is derived from API_ROUTES rather than written out here, so
  // it cannot drift from the contract the way #9127's ceiling did.
  // #8386: tiered -- a caller with a valid mg_... API key gets the `keyed`
  // policy (DATA_RATE_LIMITER_KEYED, 5x the anonymous ceiling, keyed by
  // accountId), everyone else gets the anonymous DATA_RATE_LIMITER policy
  // (60/60s, keyed by IP; tests/tiered-rate-limit.test.ts +
  // tests/api-anonymous-limits.test.ts prove neither was reduced).
  //
  // HERE rather than at the two dispatch sites: this family is reached from
  // both the bare path and the /{network}/ one, and a gate written at one of
  // them is a gate the other silently skips.
  const rateLimit = await applyTieredRateLimit(
    request,
    env,
    DATA_TIERED_RATE_LIMIT,
    url.pathname === "/api/v1/export/chain-events"
      ? {
          minuteCostUnits: routeCost(url.pathname).weight,
          anonymousMinuteCostUnits: ANONYMOUS_EXPORT_MINUTE_COST,
        }
      : undefined,
  );
  recordRestPolicy(request, env, rateLimit);
  // #8609: recorded for BOTH outcomes, BEFORE the rejection return, with the
  // flag derived from the gate's own verdict -- so a 429 lands in
  // rejected_count instead of request_count. Recording after the return would
  // mean throttled requests were never counted at all, which is the gap that
  // issue exists to close.
  if (rateLimit.accountId) {
    recordApiKeyUsage(
      env,
      ctx,
      rateLimit.accountId,
      "chain-events",
      !rateLimit.allowed,
    );
  }
  if (!rateLimit.allowed) {
    // #8611: a blocked account gets 403 + reason code, not a 429 that invites
    // the retry storm a block exists to stop.
    const rejection = tieredRejectionResponse(rateLimit, {
      code: "data_rate_limited",
      message: "Too many data API requests from this client; slow down.",
    })!;
    return errorResponse(
      rejection.code,
      rejection.message,
      rejection.status,
      {},
      rejection.headers,
    );
  }

  // The same parse the router runs, reached again here because a
  // /{network}/-prefixed request arrives on a rewritten URL. Memoized per URL
  // instance, so the bare form pays for it once.
  const parsedQuery = parseRouteQuery(url);
  // Same error builder the other 136 routes use, so the body, code and
  // `parameter` field are identical rather than merely similar.
  if ("error" in parsedQuery) return analyticsQueryError(parsedQuery.error);
  // A DECLARED parameter whose value the tier cannot express is still the
  // caller's error, and the reader cannot report it as one -- it returns null
  // for an unusable filter and for an unreachable door alike, so degrading here
  // would hide a typo'd filter behind an empty feed that looks measured. MCP
  // raises the same condition as `invalid_params` and GraphQL as
  // BAD_USER_INPUT, off this one shared check.
  if (url.pathname === "/api/v1/chain-events") {
    const badValue = chainEventsQueryError(chainEventsQueryFromUrl(url));
    if (badValue) {
      return analyticsQueryError({
        parameter: badValue,
        message: `${badValue} is not a usable value for this feed.`,
      });
    }
  }

  const chain = chainNetworkId(network.id);
  // ONE nullable, not two: the store and its key are only ever both present or
  // both absent, and holding them apart made that a fact only the reader kept
  // -- `cache.match(cacheKey)` type-checked solely because reaching `caches`
  // through a cast had erased the store's type.
  const cacheable =
    request.method === "GET" || request.method === "HEAD"
      ? cacheableWith(await chainEventsCacheKey(env, url, chain))
      : null;
  const cacheHit = cacheable ? await cacheRead(cacheable) : null;
  // The tier travels WITH the payload through the cache, so a hit reports the
  // same `meta.source` the miss did rather than guessing one back. PARSED, not
  // cast (#11194) -- see parseCachedColdTierAnswer for why a cache read is a
  // boundary even though this Worker wrote the bytes.
  // Either tier's payload: the cold one answers with a `Row`, the hot one with
  // its own typed `BlockChainEventsPayload`. Naming both is what lets the hot
  // branch below assign without a cast (#11339).
  let answer: ColdTierAnswer<Row | BlockChainEventsPayload> | null = cacheHit
    ? parseCachedColdTierAnswer(await cacheHit.json())
    : null;

  if (!answer) {
    // #9208/#9260: the block-detail read first. /blocks/{n}/chain-events is
    // the one route here a user reaches by clicking a block, so it answers
    // from the chain core inside the events coverage and DECLINES outside it
    // rather than degrading to an `events: []` no caller can tell from a quiet
    // block. A gap is transient by definition and is returned WITHOUT being
    // cached.
    const hot = await hotTierBlockChainEvents(env, url, chain);
    if (hot?.kind === "gap") return chainDetailGapResponse(hot);
    if (hot?.kind === "unknown") {
      return errorResponse(
        "block_not_found",
        unknownBlockMessage(hot.block, hot.head),
        404,
        { block_number: hot.block, newest_block: hot.head },
      );
    }
    answer =
      hot?.kind === "answer"
        ? // The chain core holds finalized blocks only, so one block's
          // events are final the moment they answer.
          { data: hot.data, source: "chain-detail-hot-tier", final: true }
        : await coldTierChainEventsPayload(env, url, chain);
    if (answer && cacheable) {
      const { data, source } = answer;
      const ttl = chainEventsCacheTtlSeconds(answer);
      cacheWrite(ctx, () =>
        cacheable.store.put(
          cacheable.key,
          new Response(JSON.stringify({ data, source }), {
            status: 200,
            headers: {
              "content-type": "application/json",
              "cache-control": `public, s-maxage=${ttl}`,
            },
          }),
        ),
      );
    }
  }

  if (!answer) {
    // Nothing could answer: the schema-stable empty, MARKED, so a caller can
    // tell it from a measured one and the edge cache refuses it.
    const data = degradedChainEventsPayload(url);
    // A path this map does not cover keeps an error rather than serving a
    // payload that satisfies no schema. Unreachable through the router -- the
    // dispatch admits only paths the map covers, asserted in
    // tests/chain-events-degraded.test.ts -- so it is observable only in tests.
    if (!data) {
      return errorResponse(
        "data_tier_unavailable",
        "The chain-events tier could not answer this route.",
        503,
      );
    }
    const response = await envelopeResponse(
      request,
      {
        data,
        meta: {
          artifact_path: url.pathname,
          cache: "short",
          contract_version: contractVersion(env),
          source: "data-worker-unavailable",
        },
      },
      "short",
    );
    return markDataApiTierFallbackResponse(response);
  }

  // CSV download of the page: the /api/v1/chain-events feed exposes `events`, so
  // serialize that array to text/csv when negotiated. The stats/blocks paths this
  // handler also serves have no top-level row array, so their CSV request falls
  // through to the JSON envelope (a header-only export would be meaningless).
  if (url.pathname === "/api/v1/chain-events" && csvRequested(url, request)) {
    const events = recordOrNull(answer.data)?.events;
    return csvResponse(
      Array.isArray(events) ? events : [],
      "chain-events",
      "short",
      request,
      CHAIN_EVENTS_CSV_COLUMNS,
    );
  }
  return envelopeResponse(
    request,
    {
      data: answer.data,
      meta: {
        artifact_path: url.pathname,
        cache: "short",
        contract_version: contractVersion(env),
        // From the dispatcher, not hardcoded here: conviction reads live chain
        // storage rather than the lakehouse, and this used to report every cold
        // answer as `lakehouse-cold-tier` regardless (#9319).
        source: answer.source,
      },
    },
    "short",
  );
}

// Proxies /api/v1/alerts/triggers* (#4984 Part 1) to the DATA_API service
// binding. Unlike proxyToDataApi below (POST-only), this forwards every
// method as-is: POST/GET/PATCH/DELETE all reach
// workers/data-api.ts's handleAlertTriggersRoute, which owns all
// auth (creation token / per-trigger owner token) and routing itself --
// mirrors handleChainEventsFamily's envelope-translation shape above, just
// generalized past GET.
// Distinct error code per upstream failure condition instead of collapsing
// every non-2xx into one generic `alert_trigger_request_failed`, following the
// one-code-per-condition convention handleAccountBalance/handleSubnetRecycled
// already use (#5475). The upstream (data-api handleAlertTriggersRoute) returns
// a plain `{ error: "message" }` with no code of its own, so we key off status.
function alertTriggerErrorCode(status: number) {
  switch (status) {
    case 400:
      return "alert_trigger_invalid";
    case 401:
      return "alert_trigger_unauthorized";
    case 404:
      return "alert_trigger_not_found";
    case 413:
      return "alert_trigger_payload_too_large";
    case 429:
      return "alert_trigger_rate_limited";
    case 502:
    case 503:
      return "alert_triggers_unavailable";
    default:
      return "alert_trigger_request_failed";
  }
}

// Rate-limit family the proxy forwards from an upstream error so clients can
// honour back-off; the proxy otherwise strips every upstream header.
const FORWARDED_RATE_LIMIT_HEADERS = [
  "retry-after",
  "x-ratelimit-limit",
  "x-ratelimit-remaining",
  "x-ratelimit-policy",
];

async function handleAlertTriggersProxy(request: Request, env: Env) {
  if (!env.DATA_API) {
    return errorResponse(
      "alert_triggers_unavailable",
      "The alert triggers tier is not bound to this deployment.",
      503,
    );
  }
  const fetched = await fetchDataApiOrUnreachable(env, request);
  if ("unreachable" in fetched) {
    return errorResponse(
      "alert_triggers_unavailable",
      "The alert triggers tier is unreachable.",
      503,
    );
  }
  const upstream = fetched.upstream;
  let body: Row;
  try {
    body = await upstream.json();
  } catch {
    return errorResponse(
      "alert_triggers_unavailable",
      "The alert triggers tier returned an unreadable response.",
      502,
    );
  }
  if (!upstream.ok) {
    const extraHeaders: Record<string, string> = {};
    for (const name of FORWARDED_RATE_LIMIT_HEADERS) {
      const value = upstream.headers.get(name);
      if (value != null) extraHeaders[name] = value;
    }
    return errorResponse(
      alertTriggerErrorCode(upstream.status),
      typeof body?.error === "string"
        ? body.error
        : "The alert triggers tier returned an error.",
      upstream.status,
      {},
      extraHeaders,
    );
  }
  return dataResponse(env, body, upstream.status);
}

// Distinct error code per upstream failure condition, same reasoning as
// alertTriggerErrorCode above -- workers/data-api.ts's handleWallet* return
// a plain `{ error: "message" }` with no code of its own.
function walletAuthErrorCode(status: number) {
  switch (status) {
    case 400:
      return "wallet_auth_invalid";
    case 401:
      return "wallet_auth_unauthorized";
    case 413:
      return "wallet_auth_payload_too_large";
    case 429:
      return "wallet_auth_rate_limited";
    case 502:
    case 503:
      return "wallet_auth_unavailable";
    default:
      return "wallet_auth_request_failed";
  }
}

// Proxies POST /api/v1/auth/wallet/challenge and /verify (ADR 0021, #6835) to
// the DATA_API service binding -- all challenge issuance, sr25519
// verification, and session issuance live in workers/data-api.ts (via
// src/wallet-auth.ts); this is only the forwarding + envelope-translation
// boundary, same shape as handleAlertTriggersProxy above.
async function handleWalletAuthProxy(request: Request, env: Env) {
  if (!env.DATA_API) {
    return errorResponse(
      "wallet_auth_unavailable",
      "The wallet-auth tier is not bound to this deployment.",
      503,
    );
  }
  const fetched = await fetchDataApiOrUnreachable(env, request);
  if ("unreachable" in fetched) {
    return errorResponse(
      "wallet_auth_unavailable",
      "The wallet-auth tier is unreachable.",
      503,
    );
  }
  const upstream = fetched.upstream;
  let body: Row;
  try {
    body = await upstream.json();
  } catch {
    return errorResponse(
      "wallet_auth_unavailable",
      "The wallet-auth tier returned an unreadable response.",
      502,
    );
  }
  if (!upstream.ok) {
    const extraHeaders: Record<string, string> = {};
    for (const name of FORWARDED_RATE_LIMIT_HEADERS) {
      const value = upstream.headers.get(name);
      if (value != null) extraHeaders[name] = value;
    }
    return errorResponse(
      walletAuthErrorCode(upstream.status),
      typeof body?.error === "string"
        ? body.error
        : "The wallet-auth tier returned an error.",
      upstream.status,
      {},
      extraHeaders,
    );
  }
  return dataResponse(env, body, upstream.status);
}

// #8374: distinct error-code family from walletAuthErrorCode above, same
// reasoning -- a distinct surface's failures get their own code namespace
// even though the status-to-shape mapping happens to be identical.
function watchAuthErrorCode(status: number) {
  switch (status) {
    case 400:
      return "watch_auth_invalid";
    case 401:
      return "watch_auth_unauthorized";
    case 403:
      return "watch_auth_limit_reached";
    case 413:
      return "watch_auth_payload_too_large";
    case 429:
      return "watch_auth_rate_limited";
    case 502:
    case 503:
      return "watch_auth_unavailable";
    default:
      return "watch_auth_request_failed";
  }
}

// Proxies POST /api/v1/watch/challenges and /tokens (#8374) to the DATA_API
// service binding -- same forwarding + envelope-translation boundary as
// handleWalletAuthProxy above, kept as its own function (rather than a
// shared helper) matching this file's existing per-surface-proxy
// convention (see handleAlertTriggersProxy / handleWalletAuthProxy).
async function handleWatchAuthProxy(request: Request, env: Env) {
  if (!env.DATA_API) {
    return errorResponse(
      "watch_auth_unavailable",
      "The watch-alert-issuance tier is not bound to this deployment.",
      503,
    );
  }
  const fetched = await fetchDataApiOrUnreachable(env, request);
  if ("unreachable" in fetched) {
    return errorResponse(
      "watch_auth_unavailable",
      "The watch-alert-issuance tier is unreachable.",
      503,
    );
  }
  const upstream = fetched.upstream;
  let body: Row;
  try {
    body = await upstream.json();
  } catch {
    return errorResponse(
      "watch_auth_unavailable",
      "The watch-alert-issuance tier returned an unreadable response.",
      502,
    );
  }
  if (!upstream.ok) {
    const extraHeaders: Record<string, string> = {};
    for (const name of FORWARDED_RATE_LIMIT_HEADERS) {
      const value = upstream.headers.get(name);
      if (value != null) extraHeaders[name] = value;
    }
    return errorResponse(
      watchAuthErrorCode(upstream.status),
      typeof body?.error === "string"
        ? body.error
        : "The watch-alert-issuance tier returned an error.",
      upstream.status,
      {},
      extraHeaders,
    );
  }
  return dataResponse(env, body, upstream.status);
}

function accountKeysErrorCode(status: number) {
  switch (status) {
    case 400:
      return "account_key_invalid";
    case 401:
      return "account_key_unauthorized";
    case 404:
      return "account_key_not_found";
    case 405:
      return "account_key_method_not_allowed";
    case 413:
      return "account_key_payload_too_large";
    case 429:
      return "account_key_rate_limited";
    case 502:
    case 503:
      return "account_keys_unavailable";
    default:
      return "account_key_request_failed";
  }
}

// Proxies POST/GET /api/v1/keys and DELETE /api/v1/keys/{prefix} (ADR 0021,
// #6835) to the DATA_API service binding -- session validation, the invite-
// code gate, and all Postgres plumbing live in workers/data-api.ts; this is
// only the forwarding + envelope-translation boundary.
async function handleAccountKeysProxy(request: Request, env: Env) {
  if (!env.DATA_API) {
    return errorResponse(
      "account_keys_unavailable",
      "The account-keys tier is not bound to this deployment.",
      503,
    );
  }
  const fetched = await fetchDataApiOrUnreachable(env, request);
  if ("unreachable" in fetched) {
    return errorResponse(
      "account_keys_unavailable",
      "The account-keys tier is unreachable.",
      503,
    );
  }
  const upstream = fetched.upstream;
  let body: Row;
  try {
    body = await upstream.json();
  } catch {
    return errorResponse(
      "account_keys_unavailable",
      "The account-keys tier returned an unreadable response.",
      502,
    );
  }
  if (!upstream.ok) {
    const extraHeaders: Record<string, string> = {};
    for (const name of FORWARDED_RATE_LIMIT_HEADERS) {
      const value = upstream.headers.get(name);
      if (value != null) extraHeaders[name] = value;
    }
    return errorResponse(
      accountKeysErrorCode(upstream.status),
      typeof body?.error === "string"
        ? body.error
        : "The account-keys tier returned an error.",
      upstream.status,
      {},
      extraHeaders,
    );
  }
  return dataResponse(env, body, upstream.status);
}

// Proxies POST /api/v1/internal/registry-sync to the dedicated registry-sync
// Worker (REGISTRY_SYNC_API service binding), the sole write path into the
// registry Postgres instance. This function forwards the request as-is
// (including the x-registry-sync-token header) -- the shared-secret check
// happens once, downstream in workers/registry-sync-api.ts, which is the
// only place the secret needs to be provisioned. There is no bypass path
// here to defend against: REGISTRY_SYNC_API has no public routes of its own,
// so this route is the only way to reach it.
async function handleRegistrySyncProxy(request: Request, env: Env) {
  if (request.method !== "POST") {
    return errorResponse("method_not_allowed", "Only POST is supported.", 405);
  }
  if (!env.REGISTRY_SYNC_API) {
    return errorResponse(
      "registry_sync_unavailable",
      "The registry-sync tier is not bound to this deployment.",
      503,
    );
  }
  const upstream = await env.REGISTRY_SYNC_API.fetch(request);
  let body;
  try {
    body = await upstream.json();
  } catch {
    return errorResponse(
      "registry_sync_unavailable",
      "The registry-sync tier returned an unreadable response.",
      502,
    );
  }
  return new Response(JSON.stringify(body), {
    status: upstream.status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

// Per-client abuse control for the six internal sync routes proxied through
// proxyToDataApi below (neurons-sync, backfill-neuron-daily, rollup-account-
// events-daily, subnet-hyperparams-sync, account-identity-sync, #5549; the
// stake ledgers' four sync routes retired with their lanes). Each authenticates
// with its OWN shared static secret downstream in data-api.ts -- this proxy
// has no auth of its own, so a leaked secret could otherwise script unbounded
// write volume against the chain-indexer Postgres, the same shape
// handleAlertTriggerCreate guards against. Looser than that route's 10/60s
// posture: legitimate callers include chunked historical backfills
// (scripts/backfill-neuron-history.py, scripts/backfill-stake-monthly.py)
// that POST many sequential chunks in one run -- 30/60s still firmly bounds
// abuse while tolerating that pattern. Keyed on a single shared bucket across
// all six routes (one leaked secret can't just switch routes to dodge the
// limit). Bound here in wrangler.jsonc (not wrangler.data.jsonc) because
// ratelimit namespaces are scoped to the Worker script that checks them, and
// this check runs in api.ts, not data-api.ts. Optional-chained so it's a
// no-op when the binding is absent (local dev/CI).
//
// RESIZED 30 -> 300 (#10180), for the same reason and with the same arithmetic
// #5027 used on CHAIN_FIREHOSE_INGEST_RATE_LIMIT forty lines below: a cap sized
// for one traffic shape, never recalibrated when the producer's changed.
//
// THE MEASUREMENT. The validator-nominators job posts BOTH its tables in one
// run -- validator_nominator_counts (112,250 rows) and nominator_positions
// (123,511) -- and `lane_health` recorded "739565 scanned, 222343 written"
// against 429s on 2026-08-07 18:22, 18:37 and 2026-08-08 08:51. At the per-route
// row caps (50,000 and 25,000) a full pass would be ~8 requests and could never
// trip 30, so the producer is chunking far smaller; at the alpha scan's
// page_size of 1000 a pass is ~236 requests, which trips 30/60s about eight
// seconds in. nominator_positions sat 28 HOURS stale as a result, and
// hotkey_alpha's #9558 filter prices against whatever positions it can see.
//
// 300 lets one full pass through a single window with headroom. It is not a
// number invented here: DATA_RATE_LIMITER_KEYED in this same file is 300/60s,
// and the firehose precedent was a 10x lift for an identical diagnosis.
//
// WHAT IT DOES NOT WEAKEN. The abuse ceiling was never really the request count
// -- each route independently caps ROWS per request, and each authenticates
// downstream with its own secret. This bucket is keyed per IP, so it slows a
// single leaked-secret script rather than stopping a distributed one; it is a
// speed bump by construction, and 300 keeps it one.
//
// The better fix is upstream and is filed as such: a producer posting at the
// row cap would put a pass at ~8 requests and need no limit here at all.
export const INTERNAL_SYNC_RATE_LIMIT = { limit: 300, windowSeconds: 60 };

async function internalSyncRateLimited(
  request: Request,
  env: Env,
  bucket = "internal-sync",
  limiter = env.INTERNAL_SYNC_RATE_LIMITER,
  policy = INTERNAL_SYNC_RATE_LIMIT,
) {
  if (!limiter?.limit) return null;
  const { success } = await limiter.limit({
    key: `${bucket}:${resolveClientIp(request)}`,
  });
  if (success) return null;
  return errorResponse(
    "internal_sync_rate_limited",
    "Too many internal sync requests from this client; slow down.",
    429,
    {},
    {
      "retry-after": String(policy.windowSeconds),
      "x-ratelimit-limit": String(policy.limit),
      "x-ratelimit-policy": `${policy.limit};w=${policy.windowSeconds}`,
      "x-ratelimit-remaining": "0",
    },
  );
}

// #5550: the chain-firehose ingest write path authenticates with a single
// static shared secret and then fans each accepted payload out to every live
// SSE/WS/GraphQL-subscription subscriber -- so a leaked CHAIN_FIREHOSE_SYNC_SECRET
// could flood every connected client with unbounded forged events, a distinct
// amplification angle from the one-record-per-request internal-sync routes.
// Keyed per client IP; optional-chained so it's a no-op when the binding is
// absent (local dev/CI).
//
// CORRECTED 2026-07 (real incident): the original 120/60s cap was sized for
// the box relay's OLD LISTEN/NOTIFY design (one notification per BLOCK,
// ~5/min at ~12s blocks). #5027 replaced that with an outbox-table poll,
// forwarding one row per BLOCKS/EXTRINSICS/CHAIN_EVENTS/ACCOUNT_EVENTS row
// (chain_events alone can be many per block) at up to
// CHAIN_FIREHOSE_FORWARD_CONCURRENCY=16 concurrent requests -- a genuinely
// different, much higher-volume traffic shape this limit was never
// recalibrated for. The mismatch caused a real, confirmed incident: every
// legitimate backlog-drain burst immediately 429'd, the relay's own retry
// logic didn't back off on 429 any differently than any other failure, and
// the resulting thundering-herd loop meant the backlog never actually
// drained -- millions of rows accumulated over ~40h. Raised to a cap sized
// for the CURRENT architecture's real legitimate throughput with meaningful
// headroom, not "no real limit" -- still authenticated + per-IP, so this
// isn't opening the endpoint to anonymous abuse, just no longer rate-limiting
// the one legitimate caller into a permanent failure loop. The relay's own
// forwardWithRetry now also properly respects retry-after and pauses its
// whole poll loop on a 429 (the since-retired relay), so a real
// spike still degrades gracefully instead of repeating this failure mode.
export const CHAIN_FIREHOSE_INGEST_RATE_LIMIT = {
  limit: 1200,
  windowSeconds: 60,
};

async function chainFirehoseIngestRateLimited(request: Request, env: Env) {
  if (!env.CHAIN_FIREHOSE_INGEST_RATE_LIMITER?.limit) return null;
  const { success } = await env.CHAIN_FIREHOSE_INGEST_RATE_LIMITER.limit({
    key: `chain-firehose-ingest:${resolveClientIp(request)}`,
  });
  if (success) return null;
  return errorResponse(
    "chain_firehose_ingest_rate_limited",
    "Too many chain-firehose ingest requests from this client; slow down.",
    429,
    {},
    {
      "retry-after": String(CHAIN_FIREHOSE_INGEST_RATE_LIMIT.windowSeconds),
      "x-ratelimit-limit": String(CHAIN_FIREHOSE_INGEST_RATE_LIMIT.limit),
      "x-ratelimit-policy": `${CHAIN_FIREHOSE_INGEST_RATE_LIMIT.limit};w=${CHAIN_FIREHOSE_INGEST_RATE_LIMIT.windowSeconds}`,
      "x-ratelimit-remaining": "0",
    },
  );
}

// Generic forwarder to the DATA_API service binding for the internal
// write/rollup routes that live inside workers/data-api.ts itself rather
// than a dedicated Worker (#4771's neurons-sync pattern) -- splitting read
// and write into two Workers for the IDENTICAL Postgres instance/Hyperdrive
// origin data-api.ts already reads from (the way registry-sync-api.ts is
// split, for a genuinely SEPARATE database) would only add a redundant
// deploy pipeline for zero bundle-budget benefit. Forwards the request as-is
// (including any shared-secret header) -- the auth check happens once,
// downstream in data-api.ts.
async function proxyToDataApi(
  request: Request,
  env: Env,
  {
    code,
    notBoundMessage,
    unreadableMessage,
    method = "POST",
    preserveResponse = false,
    rateLimited = true,
    rateLimitBucket,
  }: {
    code: string;
    notBoundMessage: string;
    unreadableMessage: string;
    /** The ONE method this route accepts. Defaults to POST because every sync
     * route is a write; #9208's chain-detail head read is the first GET, and it
     * is still a single-method route -- the gate stays "exactly one", not "any
     * method", so a POST to a read route is still a clean 405. */
    method?: "GET" | "POST";
    /** The authenticated exporter serves JSON metadata and binary ranges.
     * Preserve its stream, original identity headers and no-store policy. */
    preserveResponse?: boolean;
    /** Whether the per-IP internal-sync speed bump applies (default true). */
    rateLimited?: boolean;
    /** The speed bump's bucket, when a route keeps its own budget of the same
     * per-IP limit instead of sharing the internal-sync one. */
    rateLimitBucket?: string;
  },
) {
  if (request.method !== method) {
    return errorResponse(
      "method_not_allowed",
      `Only ${method} is supported.`,
      405,
    );
  }
  if (!env.DATA_API) {
    return errorResponse(code, notBoundMessage, 503);
  }
  if (rateLimited) {
    const limited = await internalSyncRateLimited(
      request,
      env,
      rateLimitBucket,
    );
    if (limited) return limited;
  }
  const fetched = await fetchDataApiOrUnreachable(env, request);
  if ("unreachable" in fetched) {
    return errorResponse(code, notBoundMessage, 503);
  }
  const upstream = fetched.upstream;
  if (preserveResponse) return upstream;
  let body;
  try {
    body = await upstream.json();
  } catch {
    if (code === "account_identity_sync_unavailable") {
      reportAccountIdentitySyncFailure({
        stage: "upstream_response",
        status: upstream.status,
      });
    }
    return errorResponse(code, unreadableMessage, 502);
  }
  const headers = new Headers({
    "content-type": "application/json; charset=utf-8",
  });
  // A refusal the data role took itself keeps the numbers it advertises.
  if (upstream.status === 429)
    for (const name of RATE_LIMIT_HEADERS) {
      const value = upstream.headers.get(name);
      if (value !== null) headers.set(name, value);
    }
  return new Response(JSON.stringify(body), {
    status: upstream.status,
    headers,
  });
}

const RATE_LIMIT_HEADERS = [
  "retry-after",
  "x-ratelimit-limit",
  "x-ratelimit-policy",
  "x-ratelimit-remaining",
] as const;

// Proxies POST /api/v1/internal/neurons-sync -- the write path into the
// chain-indexer Postgres's neurons/neuron_daily tables (#4771). Mirrors
// handleRegistrySyncProxy's shape otherwise (forwards the request as-is,
// including the x-neurons-sync-token header).
async function handleNeuronsSyncProxy(request: Request, env: Env) {
  return proxyToDataApi(request, env, {
    code: "neurons_sync_unavailable",
    notBoundMessage: "The neurons-sync tier is not bound to this deployment.",
    unreadableMessage: "The neurons-sync tier returned an unreadable response.",
  });
}

// Proxies POST /api/v1/internal/chain-detail-sync -- the write path into the
// chain core and the chain-detail hot tier (#9208): the poller's block
// follower, its re-post lane, and its backfill that fills the core down to
// genesis. Same DATA_API service binding as neurons-sync above, but its speed
// bump is not taken here: the data role takes it after the route's secret, so
// that an authenticated lane can spend its own bucket and an unverified claim
// to one spends the base bucket (src/chain-detail-sync-limits.ts). This
// process does not hold that secret. Shared with every other lane of the same
// poller, the internal-sync bucket answered the backfill 429 every two minutes
// (2026-12-01: 7-10 an hour, about a seventh of the fill).
async function handleChainDetailSyncProxy(request: Request, env: Env) {
  return proxyToDataApi(request, env, {
    code: "chain_detail_sync_unavailable",
    notBoundMessage:
      "The chain-detail sync tier is not bound to this deployment.",
    unreadableMessage:
      "The chain-detail sync tier returned an unreadable response.",
    rateLimited: false,
  });
}

// Proxies GET /api/v1/internal/chain-detail-sync/head -- the producer's resume
// point (#9208). A GET rather than a POST because it reads one integer and
// changes nothing; it carries the same token as the sync itself, so it is not a
// public read. Every chain lane reads it (the backfill before each pass, the
// re-post lane and the follower when they start), a few a minute between
// them, so it keeps a bucket of its own: shared with the backfill's POSTs, it
// refused the re-post lane's reads behind them.
const CHAIN_DETAIL_HEAD_BUCKET = "chain-detail-head";
async function handleChainDetailSyncHeadProxy(request: Request, env: Env) {
  return proxyToDataApi(request, env, {
    code: "chain_detail_sync_unavailable",
    notBoundMessage:
      "The chain-detail sync tier is not bound to this deployment.",
    unreadableMessage:
      "The chain-detail sync tier returned an unreadable response.",
    method: "GET",
    rateLimitBucket: CHAIN_DETAIL_HEAD_BUCKET,
  });
}

// Proxies GET and POST /api/v1/internal/chain-detail-sync/headers -- the
// chain core's header repair (migration 0067), the producer posting the parent
// hash and author of blocks stored before the core kept them -- and
// /api/v1/internal/chain-detail-sync/evm-receipts, its EVM receipt repair
// (migration 0150). Same binding and token as the sync itself.
async function handleChainDetailRepairProxy(request: Request, env: Env) {
  return proxyToDataApi(request, env, {
    code: "chain_detail_sync_unavailable",
    notBoundMessage:
      "The chain-detail sync tier is not bound to this deployment.",
    unreadableMessage:
      "The chain-detail sync tier returned an unreadable response.",
    ...(request.method === "GET" ? { method: "GET" as const } : {}),
  });
}

// Proxies POST /api/v1/internal/backfill-neuron-daily -- deep-history ingest
// for scripts/backfill-neuron-history.py and scripts/backfill-stake-monthly.py
// into neuron_daily/account_position_daily (see handleNeuronDailyBackfill's
// own header for why this is NOT the same route/semantics as neurons-sync).
// Same DATA_API service binding as neurons-sync above.
async function handleNeuronDailyBackfillProxy(request: Request, env: Env) {
  return proxyToDataApi(request, env, {
    code: "neuron_daily_backfill_unavailable",
    notBoundMessage:
      "The neuron-daily backfill tier is not bound to this deployment.",
    unreadableMessage:
      "The neuron-daily backfill tier returned an unreadable response.",
  });
}

// Proxies POST /api/v1/internal/subnet-hyperparams-sync -- the write path
// into subnet_hyperparams/subnet_hyperparams_history (#4832 gap-closure).
// Same DATA_API service binding as neurons-sync/rollup above.
async function handleSubnetHyperparamsSyncProxy(request: Request, env: Env) {
  return proxyToDataApi(request, env, {
    code: "subnet_hyperparams_sync_unavailable",
    notBoundMessage:
      "The subnet-hyperparams sync tier is not bound to this deployment.",
    unreadableMessage:
      "The subnet-hyperparams sync tier returned an unreadable response.",
  });
}

// Proxies POST /api/v1/internal/subnet-hyperparams-backfill -- the HISTORICAL
// write path into subnet_hyperparams_history (#5597). Same DATA_API service
// binding and same secret as the sync route above; what differs is that the
// producer supplies the block's own observed_at and no diff is performed.
async function handleSubnetHyperparamsBackfillProxy(
  request: Request,
  env: Env,
) {
  return proxyToDataApi(request, env, {
    code: "subnet_hyperparams_backfill_unavailable",
    notBoundMessage:
      "The subnet-hyperparams backfill tier is not bound to this deployment.",
    unreadableMessage:
      "The subnet-hyperparams backfill tier returned an unreadable response.",
  });
}

// Proxies POST /api/v1/internal/account-identity-sync -- the write path into
// account_identity/account_identity_history (#4832 gap-closure). Same
// DATA_API service binding as the other internal sync routes above.
async function handleAccountIdentitySyncProxy(request: Request, env: Env) {
  return proxyToDataApi(request, env, {
    code: "account_identity_sync_unavailable",
    notBoundMessage:
      "The account-identity sync tier is not bound to this deployment.",
    unreadableMessage:
      "The account-identity sync tier returned an unreadable response.",
  });
}

// Proxies POST /api/v1/internal/subnet-identity-sync -- the write path into
// subnet_identity + subnet_identity_history (#10710). The producer is
// metagraphed-infra's chain-direct `subnet-identity` poller lane, which has
// been POSTing here and receiving a 404 since it shipped, because this route
// never existed.
async function handleSubnetIdentitySyncProxy(request: Request, env: Env) {
  return proxyToDataApi(request, env, {
    code: "subnet_identity_sync_unavailable",
    notBoundMessage:
      "The subnet-identity sync tier is not bound to this deployment.",
    unreadableMessage:
      "The subnet-identity sync tier returned an unreadable response.",
  });
}

// Proxies POST /api/v1/internal/subnet-ownership-sync -- the write path into
// subnet_ownership + subnet_ownership_history (#10836).
//
// THE PRODUCER POSTS TO api.metagraph.sh, not to data-api directly, because
// the container only knows the public host. So the route existing on data-api
// is necessary and not sufficient: without this proxy the POST 404s at the
// edge, which is the same shape of failure subnet-identity spent its whole
// life in above -- a lane faithfully posting to a URL nothing served.
async function handleSubnetOwnershipSyncProxy(request: Request, env: Env) {
  return proxyToDataApi(request, env, {
    code: "subnet_ownership_sync_unavailable",
    notBoundMessage:
      "The subnet-ownership sync tier is not bound to this deployment.",
    unreadableMessage:
      "The subnet-ownership sync tier returned an unreadable response.",
  });
}

// Proxies POST /api/v1/internal/poller-lane-health-sync -- the poller's own
// tick outcomes (#9599). NOT a data lane: this is the DIAGNOSTIC channel, and
// it exists because hotkey_alpha failed 95 seconds into every run for ten hours
// with nothing anywhere able to say so.
//
// THIS FILE IS THE FOURTH PLACE A SYNC ROUTE MUST BE REGISTERED, and the one
// that is easiest to miss: the route can be complete and deployed in data-api
// and still 404, because api.metagraph.sh is fronted by THIS Worker and it
// forwards only the paths it names. That is exactly how #9600 shipped a route
// nothing could reach.
async function handlePollerLaneHealthSyncProxy(request: Request, env: Env) {
  return proxyToDataApi(request, env, {
    code: "poller_lane_health_sync_unavailable",
    notBoundMessage:
      "The poller lane-health sink is not bound to this deployment.",
    unreadableMessage:
      "The poller lane-health sink returned an unreadable response.",
  });
}

// --- POST /api/v1/internal/emission-gate-sync (#8748/#8750 restored) --------
// scripts/sample-emission-gate.ts posts one chain observation here. The handler
// loads the latest state per key from the native PostgreSQL store and writes
// the changes returned by src/emission-gate-history.ts and
// src/emission-flow-monitor.ts. Reposting an unchanged observation writes nothing.
//
// Auth mirrors handleNeuronsSync (workers/data-api.ts): a single shared-secret
// header compared timing-safely, 503 when unprovisioned, 401 on mismatch --
// with api.ts's own errorResponse envelope, like the other secret-gated route
// that lives in this Worker (handleChainFirehoseIngest).
const EMISSION_GATE_SYNC_TOKEN_HEADER = "x-emission-gate-sync-token";
// One observation is ~130 [netuid, boolean] pairs + ~130 EMA entries + four
// scalar params -- a few KB. 1 MB is generous headroom without inviting a
// pathological body, same posture as NEURONS_SYNC_MAX_BODY_BYTES.
const EMISSION_GATE_SYNC_MAX_BODY_BYTES = 1_000_000;
const EMISSION_GATE_SYNC_MAX_ENTRIES = 10_000;
const EMISSION_GATE_SYNC_MAX_NETUID = 65_535;
// Raw storage values are 0x-hex; the largest tracked item decodes from 24
// bytes. 256 chars bounds any future shape without accepting arbitrary blobs.
const EMISSION_GATE_SYNC_MAX_RAW_CHARS = 256;

// Latest row per key via ROW_NUMBER() -- the SQLite-era translation of the
// box sampler's postgres `SELECT DISTINCT ON (key) ... ORDER BY key,
// observed_at DESC` reads (DISTINCT ON is postgres-only; SQLite has window
// functions). `id DESC` tiebreaks two rows sharing an observed_at
// deterministically -- the differs write at most one row per key per run, so
// it only matters for hand-migrated or hand-edited data.
const EMISSION_GATE_PREV_PARAMS_SQL = `
  SELECT param, value FROM (
    SELECT param, value, ROW_NUMBER() OVER (
      PARTITION BY param ORDER BY observed_at DESC, id DESC) AS rn
      FROM emission_gate_param_history)
   WHERE rn = 1`;
const EMISSION_GATE_PREV_ENABLED_SQL = `
  SELECT netuid, enabled FROM (
    SELECT netuid, enabled, ROW_NUMBER() OVER (
      PARTITION BY netuid ORDER BY observed_at DESC, id DESC) AS rn
      FROM subnet_emission_enabled_history)
   WHERE rn = 1`;
// The EMA rows share the table but not the keyspace: `previous` for the flow
// differ is per network-level ITEM, and subnet_ema_tao_flow rows are per
// netuid -- same WHERE the box sampler's read carried.
const EMISSION_GATE_PREV_FLOW_SQL = `
  SELECT item, is_set FROM (
    SELECT item, is_set, ROW_NUMBER() OVER (
      PARTITION BY item ORDER BY observed_at DESC, id DESC) AS rn
      FROM emission_flow_watch
     WHERE item <> 'subnet_ema_tao_flow')
   WHERE rn = 1`;

const EMISSION_GATE_INSERT_PARAM_SQL = `
  INSERT INTO emission_gate_param_history
    (param, value, previous_value, source, block_number, observed_at, predates_capture)
  VALUES (?, ?, ?, ?, ?, ?, ?)`;
const EMISSION_GATE_INSERT_ENABLED_SQL = `
  INSERT INTO subnet_emission_enabled_history
    (netuid, enabled, previous_enabled, block_number, observed_at, predates_capture)
  VALUES (?, ?, ?, ?, ?, ?)`;
const EMISSION_GATE_INSERT_FLOW_SQL = `
  INSERT INTO emission_flow_watch
    (item, netuid, is_set, ema_block, block_number, observed_at, predates_capture)
  VALUES (?, ?, ?, ?, ?, ?, ?)`;

// [netuid, X] pair arrays are how the script serializes its Maps (JSON has no
// Map). Bounds both the entry count and each netuid; the second element's
// shape is the caller's to check per array.
function validEmissionGateSyncPairs(
  value: unknown,
  validSecond: (second: unknown) => boolean,
): boolean {
  if (!Array.isArray(value) || value.length > EMISSION_GATE_SYNC_MAX_ENTRIES) {
    return false;
  }
  return value.every(
    (entry) =>
      Array.isArray(entry) &&
      entry.length === 2 &&
      Number.isInteger(entry[0]) &&
      entry[0] >= 0 &&
      entry[0] <= EMISSION_GATE_SYNC_MAX_NETUID &&
      validSecond(entry[1]),
  );
}

// Defensive shape check over the whole POST body -- returns the 400 message,
// or null when the body is well-formed. Everything downstream (the differs,
// the D1 binds) assumes these shapes, so malformed input must die here as a
// clean 400, never as an uncaught throw mid-write.
function emissionGateSyncBodyError(parsed: unknown): string | null {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return "body must be a JSON object";
  }
  const body = parsed as Row;
  const blockNumber = intOf(body.block_number);
  if (blockNumber === null || blockNumber < 0) {
    return "block_number must be a non-negative integer";
  }
  const observedAt = intOf(body.observed_at);
  if (observedAt === null || observedAt <= 0) {
    return "observed_at must be a positive epoch-ms integer";
  }
  if (
    !body.current ||
    typeof body.current !== "object" ||
    Array.isArray(body.current)
  ) {
    return "current must be an object of gate-parameter readings";
  }
  for (const [param, value] of Object.entries(body.current)) {
    if (!Object.hasOwn(GATE_PARAM_SOURCES, param)) {
      return `current.${param} is not a tracked gate parameter`;
    }
    if (value !== null && typeof value !== "number") {
      return `current.${param} must be a number or null`;
    }
    // A non-finite reading can only be a decode bug upstream; recording it
    // would poison every later diff against this key.
    if (typeof value === "number" && !Number.isFinite(value)) {
      return `current.${param} must be finite`;
    }
    if (value === null) continue;
    if (
      (param === "price_gate_enabled" || param === "flow_gate_enabled") &&
      value !== 0 &&
      value !== 1
    ) {
      return `current.${param} must be 0, 1 or null`;
    }
    if (
      param === "emission_bar_rank" &&
      (!Number.isInteger(value) || value < 0 || value > 65535)
    ) {
      return "current.emission_bar_rank must fit a u16";
    }
    if (
      param === "flow_price_maturity_lambda" &&
      (value < 0 || value > 2 ** 64)
    ) {
      return "current.flow_price_maturity_lambda must fit U64F64";
    }
  }
  if (
    !validEmissionGateSyncPairs(
      body.current_enabled,
      (second) => typeof second === "boolean",
    )
  ) {
    return "current_enabled must be an array of [netuid, boolean] pairs";
  }
  if (
    !Array.isArray(body.flow_observations) ||
    body.flow_observations.length > EMISSION_GATE_SYNC_MAX_ENTRIES
  ) {
    return "flow_observations must be an array of {item, raw} observations";
  }
  for (const entry of itemsOf(body.flow_observations)) {
    const observation = rowOf(entry);
    if (!observation) {
      return "flow_observations entries must be {item, raw} objects";
    }
    if (
      typeof observation.item !== "string" ||
      !(observation.item in FLOW_PARAM_ITEMS)
    ) {
      return "flow_observations items must be tracked flow parameters";
    }
    if (
      observation.raw !== null &&
      (typeof observation.raw !== "string" ||
        observation.raw.length > EMISSION_GATE_SYNC_MAX_RAW_CHARS)
    ) {
      return "flow_observations raw must be a bounded hex string or null";
    }
  }
  if (
    !validEmissionGateSyncPairs(body.current_ema, (second) => {
      if (second === null) return true;
      const block = intOf(rowOf(second)?.block);
      return block !== null && block >= 0;
    })
  ) {
    return "current_ema must be an array of [netuid, {block} | null] pairs";
  }
  return null;
}

/** The producer store's surface, as this lane uses it. */
type ProducerDb = Omit<ProducerStore, "close">;

async function emissionGateSyncRows(
  db: ProducerDb,
  sql: string,
): Promise<Row[]> {
  return await db.query<Row>(sql);
}

/** Every table this lane writes. All three or none: one sync derives all three
 * change sets from ONE observation and writes them in ONE batch, so a family
 * split across stores would put a param change and the enabled change it was
 * derived alongside into different databases.
 *
 * THE READER'S LIST, not a copy of it (#10987): loadEmissionChanges UNIONs
 * exactly these tables, and a table written here but missing there would sync
 * green and never be served. Deriving the write set from the read set makes
 * that drift unrepresentable. */
const EMISSION_GATE_TABLES = EMISSION_CHANGES_TABLES;

async function handleEmissionGateSync(
  request: Request,
  env: Env,
  ctx?: { waitUntil?: (promise: Promise<unknown>) => void },
) {
  if (request.method !== "POST") {
    return errorResponse("method_not_allowed", "Only POST is supported.", 405);
  }
  if (!env.EMISSION_GATE_SYNC_SECRET) {
    return errorResponse(
      "emission_gate_sync_unavailable",
      "The emission-gate sync tier is not provisioned on this deployment.",
      503,
    );
  }
  const provided = request.headers.get(EMISSION_GATE_SYNC_TOKEN_HEADER) || "";
  if (!provided || !timingSafeEqual(provided, env.EMISSION_GATE_SYNC_SECRET)) {
    return errorResponse(
      "emission_gate_sync_unauthorized",
      `Provide a valid ${EMISSION_GATE_SYNC_TOKEN_HEADER} header.`,
      401,
    );
  }
  // The same question `producerStore` below asks: the native producer store
  // owning every table this lane writes.
  if (!selectedNativeProducerStore(env, EMISSION_GATE_TABLES)) {
    return errorResponse(
      "emission_gate_sync_unavailable",
      "No store is bound to this deployment.",
      503,
    );
  }

  const raw = await request.text();
  if (
    new TextEncoder().encode(raw).length > EMISSION_GATE_SYNC_MAX_BODY_BYTES
  ) {
    return errorResponse(
      "emission_gate_sync_body_too_large",
      `Body exceeds ${EMISSION_GATE_SYNC_MAX_BODY_BYTES} bytes.`,
      413,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return errorResponse(
      "emission_gate_sync_invalid_body",
      "Body must be JSON.",
      400,
    );
  }
  const shapeError = emissionGateSyncBodyError(parsed);
  if (shapeError) {
    return errorResponse("emission_gate_sync_invalid_body", shapeError, 400);
  }
  const body = parsed as Row;
  const blockNumber = body.block_number as number;
  const observedAt = body.observed_at as number;

  // Opened HERE rather than at the top of the handler: every check above can
  // return, and a connection opened before them leaks on each one (#10112).
  const store = producerStore(env, ctx, EMISSION_GATE_TABLES);
  if (!store.db) {
    return errorResponse(
      "emission_gate_sync_unavailable",
      "No store is bound to this deployment.",
      503,
    );
  }
  // BOOLEANS ARE BOOLEANS ON NEON. `enabled`, `previous_enabled`, `is_set` and
  // `predates_capture` are all `boolean` there, so a bound 1/0 is `operator
  // does not exist: boolean = integer`. Null stays null -- previous_enabled
  // uses it to mean "no prior observation", which is not the same as false.
  const flag = (v: boolean | null) => storeBoolean(true, v);
  const db = store.db as ProducerDb;

  try {
    // Last known value per key, from the three history tables -- the same
    // three reads the box sampler did, feeding the differs' `previous`.
    const previous: GateParamReading = {};
    for (const row of await emissionGateSyncRows(
      db,
      EMISSION_GATE_PREV_PARAMS_SQL,
    )) {
      previous[row.param as GateParam] =
        row.value === null ? null : Number(row.value);
    }
    const previousEnabled = new Map<number, boolean>(
      (await emissionGateSyncRows(db, EMISSION_GATE_PREV_ENABLED_SQL)).map(
        (row) => [Number(row.netuid), Boolean(row.enabled)],
      ),
    );
    const previousFlow = new Map<FlowParamItem, boolean>(
      (await emissionGateSyncRows(db, EMISSION_GATE_PREV_FLOW_SQL)).map(
        (row) => [row.item as FlowParamItem, Boolean(row.is_set)],
      ),
    );

    const currentEnabled = new Map<number, boolean>(
      body.current_enabled as [number, boolean][],
    );
    const currentEma = new Map<number, { block: number } | null>(
      body.current_ema as [number, { block: number } | null][],
    );

    // The same four pure calls, in the same order, the box run made.
    const paramChanges = gateParamChanges({
      current: body.current as GateParamReading,
      previous,
      blockNumber,
      observedAt,
    });
    const enabledChanges = subnetEnabledChanges({
      current: currentEnabled,
      previous: previousEnabled,
      blockNumber,
      observedAt,
    });
    const flowEvents = [
      ...flowParamEvents({
        current: body.flow_observations as FlowParamObservation[],
        previous: previousFlow,
        blockNumber,
        observedAt,
      }),
      ...emaAdvancedEvents({
        current: currentEma,
        baselineBlock: EMA_FROZEN_BASELINE_BLOCK,
        blockNumber,
        observedAt,
      }),
    ];

    const statements = [
      ...paramChanges.map((change) => ({
        text: EMISSION_GATE_INSERT_PARAM_SQL,
        values: [
          change.param,
          change.value,
          change.previous_value,
          change.source,
          change.block_number,
          change.observed_at,
          flag(change.predates_capture),
        ],
      })),
      ...enabledChanges.map((change) => ({
        text: EMISSION_GATE_INSERT_ENABLED_SQL,
        values: [
          change.netuid,
          flag(change.enabled),
          flag(change.previous_enabled),
          change.block_number,
          change.observed_at,
          flag(change.predates_capture),
        ],
      })),
      ...flowEvents.map((event) => ({
        text: EMISSION_GATE_INSERT_FLOW_SQL,
        values: [
          event.item,
          event.netuid,
          flag(event.is_set),
          event.ema_block,
          event.block_number,
          event.observed_at,
          flag(event.predates_capture),
        ],
      })),
    ];
    // A no-change run (the common case, the whole reason the differs exist)
    // has nothing to write, so it opens no transaction at all.
    if (statements.length > 0) {
      await db.transaction(statements);
    }

    // The alertable list rides back to the script so its stderr ALERT line
    // (the #8750 stirred-path alarm) keeps working -- a predates_capture row
    // just states what was already true when capture began, so only genuine
    // events qualify.
    const alertable = flowEvents
      .filter((event) => !event.predates_capture)
      .map((event) => ({ item: event.item, netuid: event.netuid }));
    return new Response(
      JSON.stringify({
        ok: true,
        block_number: blockNumber,
        gate_param_rows: paramChanges.length,
        subnet_enabled_rows: enabledChanges.length,
        flow_watch_rows: flowEvents.length,
        flow_alertable: alertable.length,
        subnets_seen: currentEnabled.size,
        ema_entries_seen: currentEma.size,
        alertable,
      }),
      {
        status: 200,
        headers: { "content-type": "application/json; charset=utf-8" },
      },
    );
  } catch (err) {
    // Same containment as handleNeuronsSync's write path: a D1 fault is a
    // retryable upstream failure, not an unhandled Worker exception. The next
    // 10-minute run re-observes the same chain state, so nothing is lost.
    console.error("emission-gate-sync write failed:", err);
    return errorResponse(
      "emission_gate_sync_failed",
      "The emission-gate history write failed; retry.",
      502,
    );
  } finally {
    // Every exit, including the 502 above. close() is a no-op on the D1 handle
    // and parks the Postgres teardown on waitUntil, so this costs nothing on
    // the path that did not open a connection.
    store.close();
  }
}

// GET /api/v1/chain/stream (#4982, ADR 0015) -- the public realtime firehose
// transport. SSE by default; a WebSocket Upgrade header on this same path
// gets the WS transport instead. No auth: this is the same public read-only
// data /api/v1/chain-events already serves, just pushed instead of polled.
// ChainFirehoseHub itself decides SSE vs WS and applies the ?topics= filter
// -- this is only the forwarding boundary into the DO.
/**
 * The response a subscriber gets when a deploy takes the hub out from under it.
 *
 * SSE has exactly one reconnection control and it is NOT `Retry-After`:
 * `EventSource` ignores that header, and the spec makes it FAIL THE CONNECTION
 * -- permanently, no reconnect -- on any non-2xx status or wrong content-type.
 * So a 503 here would be worse than the 500 it replaces: every browser
 * subscriber would give up for good rather than come back after the deploy.
 *
 * The protocol-correct answer is a 200 event-stream that closes immediately,
 * carrying a `retry:` field. The client then reconnects on its own, after the
 * interval we name -- which is also the only lever that keeps a fleet-wide
 * reconnect from arriving as one burst (#6451's thundering herd was this hub).
 *
 * A WebSocket upgrade is the exception: there is no stream to close and no
 * `retry:` field, and WS clients implement their own backoff, so that branch
 * gets an honest 503 with `Retry-After`.
 */
function chainFirehoseReconnect(request: Request): Response {
  if (request.headers.get("upgrade")?.toLowerCase() === "websocket") {
    return errorResponse(
      "chain_firehose_reconnect",
      "The realtime chain firehose was restarted by a deploy; reconnect.",
      503,
      {},
      { "retry-after": String(Math.ceil(CHAIN_FIREHOSE_RECONNECT_MS / 1000)) },
    );
  }
  return new Response(
    `retry: ${CHAIN_FIREHOSE_RECONNECT_MS}\n` +
      `: hub restarted by a deploy; reconnecting\n\n`,
    {
      status: 200,
      headers: {
        "content-type": "text/event-stream; charset=utf-8",
        // A restart notice is never the stream, and must never be replayed as
        // one by an intermediary.
        "cache-control": "no-store",
        "access-control-allow-origin": "*",
      },
    },
  );
}

async function handleChainFirehoseStream(request: Request, env: Env, url: URL) {
  const service = chainFirehoseService(env);
  if (!service) {
    return errorResponse(
      "chain_firehose_unavailable",
      "The realtime chain firehose is not bound to this deployment.",
      503,
    );
  }
  const forwardUrl = new URL("https://chain-firehose-hub.internal/subscribe");
  forwardUrl.search = url.search;
  // #11021: a deploy evicts the hub, and every in-flight operation on it --
  // including this subscriber's -- rejects. Production served an HTTP 500 for
  // that, on `GET /api/v1/chain/stream?topics=blocks`. A 500 is the one answer
  // that says WE are broken, when what happened is that we shipped.
  //
  // Written as `.catch()` returning a sentinel rather than try/catch around an
  // assignment: TypeScript does not carry definite-assignment through a
  // try/catch whose catch returns, so `let response: Response` there widens
  // this function's inferred return to include `undefined` -- and that widening
  // propagates all the way out through dispatchRequest to the Worker's fetch
  // handler. Keeping `const` keeps the inference honest.
  //
  // `Promise.resolve().then(...)` rather than `stub.fetch(...).catch(...)`:
  // a stub is not required to return a real Promise (test doubles in this repo
  // return a bare Response, and `await` accepts both), so calling `.catch` on
  // the result is a TypeError against anything but the production binding.
  // This form also catches a SYNCHRONOUS throw from `.fetch`, which the
  // `.catch` form silently would not.
  const response = await Promise.resolve()
    .then(() => service.fetch(new Request(forwardUrl, request)))
    .catch((error: unknown) => {
      if (
        !isDurableObjectReset(error) &&
        !(error instanceof ChainFirehoseUnavailableError)
      )
        throw error;
      return null;
    });
  if (response === null) return chainFirehoseReconnect(request);
  // #10606: the DO names which cap refused, this records it, and the header is
  // DELETED before the response continues. Both halves matter: the Worker
  // needs the kind (a global cap and a per-IP cap are operationally opposite,
  // and for days nothing but a live tail could tell them apart), and the
  // caller must not have it (#10744 keeps every cap's response identical so a
  // scraper cannot learn whether rotating addresses would help).
  //
  // The single forwarding point for BOTH transports, which is why it is here:
  // withUsageTelemetry returns early on a WebSocket upgrade, so stripping
  // there would leave the header on every refused WS handshake.
  const cap = response.headers.get(CHAIN_FIREHOSE_CAP_HEADER);
  if (!cap) return response;
  markRequestErrorCode(
    request,
    `chain_firehose_cap_${cap.replace(/[:-]/g, "_")}`,
  );
  const headers = new Headers(response.headers);
  headers.delete(CHAIN_FIREHOSE_CAP_HEADER);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

// POST /api/v1/internal/chain-firehose-ingest -- the write path the #4981
// box-side relay calls with each #4980 NOTIFY payload it forwards. Auth
// happens HERE, not inside ChainFirehoseHub: a Durable Object is never
// internet-addressable on its own (only reachable through this Worker's
// binding), so this is the one place a forged request could be rejected --
// mirrors every other /api/v1/internal/*-sync route's shared-secret
// convention (see handleNeuronsSync in workers/data-api.ts).
async function handleChainFirehoseIngest(request: Request, env: Env) {
  if (request.method !== "POST") {
    return errorResponse("method_not_allowed", "Only POST is supported.", 405);
  }
  if (!env.CHAIN_FIREHOSE_SYNC_SECRET) {
    return errorResponse(
      "chain_firehose_ingest_unavailable",
      "The chain-firehose ingest tier is not provisioned on this deployment.",
      503,
    );
  }
  const provided =
    request.headers.get(CHAIN_FIREHOSE_INGEST_TOKEN_HEADER) || "";
  if (!provided || !timingSafeEqual(provided, env.CHAIN_FIREHOSE_SYNC_SECRET)) {
    return errorResponse(
      "chain_firehose_ingest_unauthorized",
      `Provide a valid ${CHAIN_FIREHOSE_INGEST_TOKEN_HEADER} header.`,
      401,
    );
  }
  // Rate-limit only authenticated callers (unauth/wrong-method are rejected
  // above without consuming limiter budget) so a leaked secret can't flood
  // every live firehose subscriber (#5550).
  const rateLimited = await chainFirehoseIngestRateLimited(request, env);
  if (rateLimited) return rateLimited;
  const service = chainFirehoseService(env);
  if (!service) {
    return errorResponse(
      "chain_firehose_unavailable",
      "The realtime chain firehose is not bound to this deployment.",
      503,
    );
  }
  const body = await request.text();
  let upstream;
  try {
    upstream = await service.fetch(
      "https://chain-firehose-hub.internal/ingest",
      {
        method: "POST",
        body,
        headers: { "content-type": "application/json" },
      },
    );
  } catch {
    // Sentry METAGRAPHED-1: a DO stub call throws "Durable Object reset
    // because its code was updated" when a deploy touching ChainFirehoseHub
    // (or a transitive dep) lands mid-request -- expected/occasional, not a
    // real fault. Left uncaught this was an unhandled Worker exception; a
    // clean, retryable 503 lets the relay's own retry/backoff (#6451) handle
    // it the same way it already handles a rate-limited or unavailable hub.
    return errorResponse(
      "chain_firehose_ingest_unavailable",
      "The realtime chain firehose was temporarily unavailable; retry.",
      503,
      {},
      { "retry-after": "1" },
    );
  }
  return new Response(await upstream.text(), {
    status: upstream.status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

// A cache miss can dispatch a normalized GET for a HEAD request. Carry the
// policy across that boundary without storing it on the shared response.
const restPolicy = new AsyncLocalStorage<{ policy?: RateLimitTierPolicy }>();

function recordRestPolicy(
  request: Request,
  env: Env,
  result: TieredRateLimitResult,
) {
  markRequestAuthTier(request, result.tier, result.accountId);
  const scope = restPolicy.getStore();
  if (
    scope &&
    result.allowed &&
    rateLimiterBinding(env, result.policy.envVar)
  ) {
    scope.policy = result.policy;
  }
}

async function dispatchWithPolicy(request: Request, env: Env, ctx: Ctx) {
  const scope: { policy?: RateLimitTierPolicy } = {};
  const response = await restPolicy.run(scope, () =>
    dispatchCached(request, env, ctx),
  );
  if (!scope.policy || !response.ok) return response;

  // Attach only known limits after cache storage. The minute limiter reports
  // a verdict, so it cannot tell the caller how many units remain.
  const { limit, windowSeconds } = scope.policy;
  const headers = new Headers(response.headers);
  headers.set("x-ratelimit-limit", String(limit));
  headers.set("x-ratelimit-policy", `${limit};w=${windowSeconds}`);
  headers.set("x-ratelimit-scope", "per-minute");
  headers.append("vary", `Authorization, ${X402_SIGNATURE_HEADER}`);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/**
 * THE ROUTER, plus the one thing every route must not be able to forget
 * (#10270).
 *
 * A data tier that declines mid-request leaves the handler holding a
 * schema-stable empty payload, and 71 of the tier-reading handlers in
 * `request-handlers/entities.ts` returned it with `ok: true` and no header --
 * `/accounts/{ss58}/counterparties` answering `counterparty_count: 0,
 * transfers_scanned: 0` for an account with 114, on roughly one request in
 * five, while the lakehouse was rate-limited. `transfers_scanned: 0` is the
 * tell: the route reported that it scanned nothing and concluded there was
 * nothing.
 *
 * #9110 solved this for the analytics family by labelling inside
 * `withEdgeCache` rather than in each handler, on the argument that a
 * per-handler flag is exactly what the next handler forgets. Not one of the 71
 * uses `withEdgeCache`, so none of them was ever covered. This is the same
 * argument at the only point that covers all of them: a handler cannot opt out
 * of being routed.
 *
 * The dispatch itself is `dispatchRequest` below, unchanged -- it has ~40
 * early returns, and wrapping it from outside is what makes the label
 * unforgettable rather than 40 more places to remember.
 */
export async function handleRequest(
  request: Request,
  env: Env,
  ctx: Ctx = {},
): Promise<Response> {
  env = withArchiveObjects(env);
  return withResponseTiming(async () => {
    const refused = await refuseUnverifiedApiKey(request, env);
    if (refused) return refused;
    try {
      return await dispatchWithPolicy(request, env, ctx);
    } catch (error) {
      // The data tier refused for capacity: a fast 503 the caller may retry,
      // never a degraded body or a second ask inside this request.
      if (error instanceof DataApiTierCapacityError)
        return errorResponse(
          "data_tier_at_capacity",
          error.message,
          503,
          {},
          {
            "retry-after": "1",
          },
        );
      if (!(error instanceof RetainedHistoryUnavailableError)) throw error;
      // A 503 that names no route and no cause left nothing to diagnose: the
      // 2026-12-03 core audit found four routes answering history_unavailable
      // and not one line in the API's log about any of them. Recorded like
      // every other caught fault, so the runtime with no PostHog project
      // writes one throttled stderr line per route and cause.
      scheduleExceptionEvent(env, ctx, recordExceptionEvent, {
        error,
        // Null outside the labelled API; the recorder logs it as "unknown".
        route: usageRouteLabel(new URL(request.url)),
        errorCode: "history_unavailable",
      });
      return errorResponse("history_unavailable", error.message, 503);
    }
  });
}

/**
 * A request that presents an `mg_` API key is served only once the key
 * verifies, on every route.
 *
 * HERE, AHEAD OF EVERYTHING, because most routes never ask who is calling:
 * only the limited families (chain detail, accounts, AI, webhooks, MCP, the
 * RPC proxies) read the key, and only for a rate. Without this, a revoked or
 * unknown key was served on every other route exactly as no key is -- a 200
 * that tells its holder the key works -- and on the limited families it was
 * metered as anonymous. Now a key that does not verify is refused, with its
 * reason (src/api-key-validation.ts), before the cache, the payment gate or
 * any handler runs; a request with no key, or with a session or OAuth bearer,
 * is untouched and costs nothing here.
 *
 * The verdict is the request's: the family limiter that asks again for the
 * key's identity reuses it rather than verifying twice.
 */
async function refuseUnverifiedApiKey(
  request: Request,
  env: Env,
): Promise<Response | null> {
  if (!presentsApiKey(request.headers.get("authorization"))) return null;
  const verdict = await validateRequestApiKey(request, env);
  if (verdict.ok) return null;
  const message = API_KEY_REFUSAL_MESSAGES[verdict.code];
  const headers = apiKeyChallengeHeaders(verdict.code);
  const { pathname } = new URL(request.url);
  // The MCP endpoint answers in its own JSON-RPC shape, as its limiter's
  // refusals do, so a client reads one error format from it.
  if (isMcpEndpointPath(pathname) || isMcpCorePath(pathname))
    return new Response(
      JSON.stringify({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32600, message },
      }),
      {
        status: 401,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "access-control-allow-origin": "*",
          "access-control-expose-headers": EXPOSED_RESPONSE_HEADERS_VALUE,
          "cache-control": "no-store",
          ...headers,
        },
      },
    );
  return errorResponse(verdict.code, message, 401, {}, headers);
}

/**
 * `dispatchRequest`, with the account family behind the edge cache (#11017's
 * own docstring names the gap: "lakehouse-backed and billed per byte scanned,
 * no edge cache").
 *
 * HERE, for the reason the two gates above it are here. The rate limiter and
 * the degraded label both sit at this dispatch point rather than at ~40 call
 * sites, and a cache placed per-handler is the version of this that the 42nd
 * handler forgets -- `request-handlers/entities.ts` has 41 cold-tier call sites
 * and reaches `withEdgeCache` from none of them.
 *
 * INSIDE the cache, not outside it. The limiter runs within `dispatchRequest`,
 * so a cache HIT skips it -- deliberately. The limiter exists to bound
 * lakehouse bytes, and a hit reads none; the enumeration traffic it was written
 * for walks distinct addresses, which miss by construction and still meet it.
 *
 * The stamp is the decode watermark rather than the health cron's `last_run_at`
 * that every analytics route uses, which is what `withEdgeCache`'s
 * `resolveCacheStamp` hook was declared for. These routes read the lakehouse,
 * which changes when decode publishes and
 * at no other time, so the health cron's clock would be a stamp for a different
 * producer entirely: it would evict answers that had not changed and, worse,
 * hold answers across a decode publish that had.
 */
async function dispatchCached(
  request: Request,
  env: Env,
  ctx: Ctx = {},
): Promise<Response> {
  const url = new URL(request.url);
  // The RESOLVED path, so `/api/v1/accounts/…` and `/finney/api/v1/accounts/…`
  // reach one entry instead of computing the same body under two keys.
  const { network, url: resolved } = resolveNetworkPrefix(url);
  // Let the canonical network dispatcher answer unavailable resources before
  // any payment or method decision. Testnet does not host mainnet-only routes,
  // and local hosts no data; neither can sell a call that will only return 404.
  if (
    !network.isDefault &&
    (network.id === "local" || isMainnetOnlyApiPath(resolved.pathname))
  ) {
    return dispatchRequest(request, env, ctx);
  }
  // x402 (infra#629) is applied HERE, for the reason the limiter, the degraded
  // label and the edge cache are: one dispatch point rather than a wrapper each
  // handler's author has to remember. Two things follow that per-route wrapping
  // got wrong, and both were caught by this file's own coverage:
  //
  //   - The RESOLVED pathname is what gets priced, so `/finney/api/v1/ask` is
  //     the same priced resource as `/api/v1/ask` rather than a free alias.
  //   - `/.well-known/x402` advertises the `ai` and `deep-history` families as
  //     payable. With two hand-wrapped routes that was a claim about two of
  //     them; here it is true of every route in both, and stays true when the
  //     next one is added.
  //
  // OUTSIDE the edge cache, unlike the limiter. A caller who presents payment
  // bought the ANSWER, and a hit is an answer; settling only on a miss would
  // make the charge depend on cache residency, which they cannot see.
  return withX402(request, env, resolved.pathname, async () => {
    const eligible = accountEdgeCacheEligible({
      method: request.method,
      isDefaultNetwork: network.isDefault,
      addressShaped: ACCOUNT_SS58_SEGMENT_PATH_PATTERN.test(resolved.pathname),
      storeBacked: isMainnetOnlyApiPath(resolved.pathname),
      search: resolved.searchParams,
    });
    if (!eligible) return dispatchRequest(request, env, ctx);
    return withEdgeCache(
      request,
      ctx,
      env,
      // A warm legacy portfolio can contain unqualified capital. Keep it out
      // of the corrected response path even when the decode stamp is unchanged.
      ACCOUNT_PORTFOLIO_PATH_PATTERN.test(resolved.pathname.replace(/\/$/, ""))
        ? "account-portfolio-principal-unavailable"
        : ACCOUNT_EDGE_CACHE_LABEL,
      // Takes the argument on purpose: `withEdgeCache` only folds HEAD into the
      // GET key when the builder accepts the normalized request, and a builder
      // closing over the original HEAD would seed the GET entry with an empty
      // body for every later caller.
      (cacheRequest) => {
        copyPaidCall(request, cacheRequest);
        return dispatchRequest(cacheRequest, env, ctx);
      },
      `${resolved.pathname}${resolved.search}`,
      accountCacheStamp,
    );
  });
}

async function dispatchRequest(
  request: Request,
  env: Env,
  ctx: Ctx = {},
): Promise<Response> {
  let url = new URL(request.url);

  if (request.method === "OPTIONS") {
    return corsPreflight(request);
  }

  // #8597: count EVERY API request, keyed or keyless, into the cost rollup.
  //
  // Placed here -- the one point every request passes -- rather than at the ~6
  // sites recordApiKeyUsage is called from, because those sites are by
  // definition only reached by requests that presented a key. Keyless traffic
  // is the majority by design, so counting it anywhere downstream would
  // reproduce exactly the blind spot this issue exists to remove.
  //
  // AFTER the OPTIONS early-return: a CORS preflight is browser bookkeeping,
  // not a request for data, and counting it would inflate every browser-facing
  // family by roughly 2x against the same family called from an agent.
  //
  // `keyed` is a cheap header SHAPE check, deliberately NOT a key validation --
  // validating here would put a KV/service-binding round trip in front of every
  // request including keyless ones, which is the opposite of this being free.
  // A malformed `mg_` bearer counts as keyed and is a rounding error against
  // the question being asked.
  if (
    !ctx.methodProbe &&
    (url.pathname === "/api/v1" || url.pathname.startsWith("/api/v1/"))
  ) {
    const authHeader = request.headers.get("authorization") || "";
    recordUsageRollup(
      env,
      ctx,
      url.pathname,
      authHeader.startsWith("Bearer mg_"),
    );
  }

  // THE query-parameter check, for every GET route, derived from the route's
  // own Zod schema (#10065 for the names, #10218 for the values).
  //
  // One parse here replaces 119 hand-written name arrays AND the five
  // hand-rolled value parsers the handlers called between them -- see
  // `workers/route-query.ts` for what those copies of the query contract had
  // drifted into. A handler downstream reads the already-parsed values through
  // `routeQuery(url)`; nothing re-derives them from the query string.
  //
  // Here rather than in the handlers because the question is answered from the
  // pathname alone: a handler does not need to know its own contract entry to
  // have its parameters checked, and one call site cannot be half-adopted the
  // way 119 could. GET only -- the contract's query_parameters are the GET
  // operation's, and a POST route reusing a GET path would otherwise be handed
  // the wrong list.
  if (
    (request.method === "GET" || request.method === "HEAD") &&
    (url.pathname === "/api/v1" || url.pathname.startsWith("/api/v1/"))
  ) {
    const parsedQuery = parseRouteQuery(url);
    if ("error" in parsedQuery) return analyticsQueryError(parsedQuery.error);
  }

  // Multi-network addressing: an explicit /{network}/ prefix (mainnet/testnet/
  // local + finney/test aliases) routes through the network-aware artifact
  // handler. Bare paths fall through to the full dispatch below unchanged, so
  // mainnet behaviour is byte-identical to before networks existed.
  const networkRoute = resolveNetworkPrefix(url);

  // #8699: the capability matrix, answered here — after the prefix is resolved
  // but BEFORE any network-scoped dispatch, the local gate, or the
  // mainnet-only gate. This is the one route that must never 404 on any
  // network, because it is how a caller learns what does 404; answering it
  // downstream of any of those gates would break exactly the cases it exists
  // for (/api/v1/local/networks, /api/v1/testnet/networks).
  //
  // Resolved from networkRoute.url, not `url`, so the prefixed and bare forms
  // reach it identically. The document is the same on every network: it
  // describes the whole matrix rather than one network's view, so an agent can
  // plan a cross-network task from a single request.
  if (networkRoute.url.pathname === "/api/v1/networks") {
    return envelopeResponse(
      request,
      {
        data: answerNetworks(),
        meta: { contract_version: contractVersion(env) },
      },
      "short",
    );
  }

  if (networkRoute.explicit) {
    if (networkRoute.network.isDefault) {
      url = networkRoute.url;
      const normalizedRequest = new Request(url.toString(), request);
      copyPaidCall(request, normalizedRequest);
      request = normalizedRequest;
    } else {
      return handleNetworkScopedRequest(
        request,
        env,
        networkRoute.url,
        networkRoute.network,
        ctx,
      );
    }
  }

  // Isolated, account-gated fullnode RPC gate (ADR 0021, #6835) -- checked
  // BEFORE the public /rpc/v1/{network} prefix below so "fullnode" is never
  // mistaken for a network name there (RPC_PROXY_POOLS has no such entry,
  // which would otherwise just 404 as rpc_network_unsupported instead of
  // reaching this dedicated, differently-authed handler).
  if (url.pathname === "/rpc/v1/fullnode") {
    return handleFullnodeRpcProxyRequest(request, env, url, ctx);
  }

  if (url.pathname.startsWith("/rpc/v1/")) {
    return handleRpcProxyRequest(request, env, url, ctx);
  }

  // The chain-events family (ADR 0013's all-events tier, now lakehouse-served).
  // The tiered rate limit and usage accounting live INSIDE the handler rather
  // than here, so the /{network}/-prefixed dispatch cannot reach the same
  // routes ungated -- see handleChainEventsFamily.
  if (
    url.pathname === "/api/v1/chain-events" ||
    // The export uses the same handler for rate limits, usage accounting and
    // network-prefix handling.
    url.pathname === "/api/v1/export/chain-events" ||
    url.pathname === "/api/v1/chain-events/stats" ||
    /^\/api\/v1\/blocks\/\d+\/chain-events$/.test(url.pathname) ||
    /^\/api\/v1\/subnets\/\d+\/ownership-history$/.test(url.pathname) ||
    /^\/api\/v1\/subnets\/\d+\/conviction$/.test(url.pathname) ||
    /^\/api\/v1\/subnets\/\d+\/lease\/history$/.test(url.pathname)
  ) {
    return handleChainEventsFamily(request, env, url, ctx);
  }

  // Change-feed webhooks: subscription management accepts POST/DELETE/GET, so it
  // must run before the read-only method gate below (like the RPC proxy).
  if (url.pathname.startsWith("/api/v1/webhooks/")) {
    return handleWebhookRequest(request, env, url, ctx);
  }

  // Chain alert triggers (#4984 Part 1): CRUD accepts POST/GET/PATCH/DELETE,
  // so it must run before the read-only method gate below, same as webhooks
  // above. All auth/routing/validation live in workers/data-api.ts's
  // handleAlertTriggersRoute -- this is only the DATA_API forwarding
  // boundary.
  // isPathUnder, not startsWith: an unbounded prefix also matched
  // `/api/v1/alerts/triggersanything`, forwarding a path that is not a route to
  // the CRUD proxy, where an absent id + POST created a real trigger row.
  if (
    isPathUnder(url.pathname, "/api/v1/alerts/triggers") ||
    // #8375: the Alert Center's address-scoped counterpart -- same generic
    // pass-through proxy (all auth/routing/validation live in
    // workers/data-api.ts's handleWatchTriggersRoute), same error-code
    // family as it's still an alert-trigger-family failure.
    isPathUnder(url.pathname, "/api/v1/watch/triggers") ||
    // #8808: same watch family, same generic pass-through proxy -- all
    // auth/routing/validation live in workers/data-api.ts's
    // handleWatchPushSubscriptions* handlers, this is only the DATA_API
    // forwarding boundary. CRUD accepts POST/GET/DELETE, so it must also
    // run ahead of the read-only method gate.
    isPathUnder(url.pathname, "/api/v1/watch/push-subscriptions")
  ) {
    return handleAlertTriggersProxy(request, env);
  }

  // Wallet-signature login + account-gated fullnode API keys (ADR 0021,
  // #6835): both accept POST (challenge/verify/create), plus GET (list) and
  // DELETE (revoke) for /api/v1/keys, so both must run before the read-only
  // method gate below, same as webhooks/alert-triggers above.
  if (
    url.pathname === "/api/v1/auth/wallet/challenge" ||
    url.pathname === "/api/v1/auth/wallet/verify"
  ) {
    return handleWalletAuthProxy(request, env);
  }
  // #8374: self-serve wallet-verified alert-trigger issuance -- POST-only,
  // same "must run before the read-only method gate" reasoning as the
  // wallet-login pair immediately above.
  if (
    url.pathname === "/api/v1/watch/challenges" ||
    url.pathname === "/api/v1/watch/tokens"
  ) {
    return handleWatchAuthProxy(request, env);
  }
  if (url.pathname.startsWith("/api/v1/keys")) {
    return handleAccountKeysProxy(request, env);
  }

  // GitHub OAuth (metagraphed#7151): the routes @cloudflare/workers-
  // oauth-provider's own authorizeEndpoint deliberately leaves to
  // application code (see src/github-oauth.ts's header). Browser-redirect
  // targets, never called by a client library directly.
  //
  // #11569 made /authorize a two-step: GET renders the consent screen, POST is
  // the approval. The split is what stops ARRIVING at the URL from starting a
  // grant -- a link, a prefetch or an <img> pointed here now renders a page.
  if (request.method === "GET" && url.pathname === "/authorize") {
    return handleAuthorizeRequest(request, env);
  }
  if (request.method === "POST" && url.pathname === "/authorize") {
    return handleAuthorizeConsent(request, env);
  }
  // The consent screen's second answer: a Bittensor wallet instead of GitHub
  // (src/wallet-oauth.ts). POST only, for the same reason as /authorize above.
  if (request.method === "POST" && url.pathname === "/authorize/wallet") {
    return handleWalletAuthorize(request, env);
  }
  if (request.method === "GET" && url.pathname === "/oauth/callback/github") {
    return handleGithubOAuthCallback(request, env);
  }

  // Remote MCP server, for AI agents: stateless JSON-RPC over POST, plus GET
  // (the SSE resource-subscription push stream, #4983) and DELETE (explicit
  // session termination) -- all three handled inside handleMcpRequest itself.
  // Runs before the read-only method gate (POST/DELETE would otherwise be
  // rejected there) like the RPC proxy. Artifact/KV readers are injected so
  // the MCP tools reuse the exact R2/ASSETS resolution.
  // `/mcp` and `/mcp/` are the same endpoint. A trailing slash is what a client gets
  // from joining a base URL, and rejecting it bought nothing: OAuthProvider already
  // treats the two as one route, and the app answering only the bare form is what put
  // an otherwise-correct client on the 405 path.
  if (isMcpEndpointPath(url.pathname) || isMcpCorePath(url.pathname)) {
    // IMPORTED HERE, NOT AT MODULE SCOPE (#10424). src/mcp-server.ts is ~12.5k
    // lines and this is the ONLY thing api.ts uses from it, so a static import
    // made every consumer of api.ts pay for the whole MCP server: 23 of the 39
    // module-mocking tests that reach a heavy module reached it through this
    // one edge, at ~1.8s of import each because those tests cannot share a
    // module registry (#8922). Deferring it also takes the parse and evaluate
    // off the Worker's startup path, where #10238 already showed that what runs
    // at import is what exceeds the 400ms ceiling -- an MCP request pays for
    // the module it actually uses, and nothing else does.
    const { handleMcpRequest } = await import("../src/mcp-server.ts");
    // executionCtx is what lets tool-dispatch telemetry (#6031) drain its
    // capture through waitUntil instead of stranding it on isolate exit.
    return handleMcpRequest(request, env, {
      requireAuthentication: true,
      readArtifact,
      // `economics:current` reads go through the SAME memo the REST routes use
      // (readEconomicsCurrentKv), not a second, independently-timed read of the same
      // key. Two paths reading one blob on two schedules is how an agent ends up
      // holding two different snapshots of one resource with no way to tell which is
      // current — and MCP is the surface with no second path to check against.
      readHealthKv: (e: Env, key: string) =>
        key === KV_ECONOMICS_CURRENT
          ? readEconomicsCurrentKv(e)
          : key === KV_HEALTH_META
            ? readHealthMetaKv(e)
            : readHealthKv(e, key),
      executionCtx: ctx,
    });
  }

  // Grounded RAG answer endpoint (POST). Runs before the read-only method gate
  // and degrades to 503 when the AI bindings/kill-switch are absent.
  if (url.pathname === "/api/v1/ask") {
    return handleAskRequest(request, env, ctx);
  }

  // The only write path into the registry Postgres instance (a dedicated,
  // separate database from the chain-indexer's) -- GitHub Actions calls this
  // over HTTPS from the registry-sync workflows, never touches Postgres
  // directly. Proxies to the dedicated registry-sync Worker (wrangler.registry.jsonc),
  // which owns the postgres.js driver + this database's own Hyperdrive
  // binding, keeping this Worker's bundle lean the same way DATA_API does
  // for the chain-data tier.
  // Webhook fan-out (metagraphed-infra#354): turn ONE published change event
  // into one queue message per matching subscriber. The publish lane calls this
  // instead of delivering inline, so delivery gets the queue's retry, backoff
  // and dead-lettering instead of a hand-rolled copy of them.
  if (url.pathname === "/api/v1/internal/webhook-dispatch") {
    return handleWebhookDispatch(request, env);
  }

  if (url.pathname === "/api/v1/internal/registry-sync") {
    return handleRegistrySyncProxy(request, env);
  }
  // The write path into the chain-indexer Postgres's neurons/neuron_daily
  // tables (#4771) -- refresh-metagraph.yml's sign-and-stage job calls this
  // over HTTPS alongside its existing R2-stage-to-D1 step. Proxies to
  // workers/data-api.ts's handleNeuronsSync via the SAME DATA_API service
  // binding the chain_events proxy above uses (not a separate Worker -- see
  // handleNeuronsSyncProxy's comment for why).
  if (url.pathname === "/api/v1/internal/neurons-sync") {
    return handleNeuronsSyncProxy(request, env);
  }
  // Deep-history backfill ingest for scripts/backfill-neuron-history.py and
  // scripts/backfill-stake-monthly.py, into neuron_daily/account_position_daily
  // ONLY (never the latest-only `neurons` table) -- see
  // handleNeuronDailyBackfillProxy's comment for why this is a separate route
  // from neurons-sync. Same DATA_API service binding.
  if (url.pathname === "/api/v1/internal/backfill-neuron-daily") {
    return handleNeuronDailyBackfillProxy(request, env);
  }
  // The write path into the chain-detail hot tier (#9208) and the producer's
  // resume read. Both go to the SAME DATA_API service binding as the sync
  // routes above; the head route is the family's first GET.
  if (url.pathname === "/api/v1/internal/chain-detail-sync") {
    return handleChainDetailSyncProxy(request, env);
  }
  if (url.pathname === "/api/v1/internal/chain-detail-sync/head") {
    return handleChainDetailSyncHeadProxy(request, env);
  }
  // The chain core's header repair (migration 0067): a GET page of blocks
  // without an author and the POST that fills them, under the same token.
  if (url.pathname === "/api/v1/internal/chain-detail-sync/headers") {
    return handleChainDetailRepairProxy(request, env);
  }
  // The chain core's EVM receipt repair (migration 0150), on the same terms.
  if (url.pathname === "/api/v1/internal/chain-detail-sync/evm-receipts") {
    return handleChainDetailRepairProxy(request, env);
  }
  // The write path into subnet_hyperparams/subnet_hyperparams_history
  // (#4832 gap-closure) -- refresh-subnet-hyperparams.yml's sign-and-stage
  // job calls this the same way refresh-metagraph.yml calls neurons-sync
  // above. Same DATA_API service binding.
  if (url.pathname === "/api/v1/internal/subnet-hyperparams-sync") {
    return handleSubnetHyperparamsSyncProxy(request, env);
  }
  // The write path into account_identity/account_identity_history (#4832
  // gap-closure) -- refresh-account-identity.yml's sign-and-stage job calls
  // this the same way. Same DATA_API service binding.
  if (url.pathname === "/api/v1/internal/subnet-hyperparams-backfill") {
    return handleSubnetHyperparamsBackfillProxy(request, env);
  }
  if (url.pathname === "/api/v1/internal/account-identity-sync") {
    return handleAccountIdentitySyncProxy(request, env);
  }
  if (url.pathname === "/api/v1/internal/subnet-identity-sync") {
    return handleSubnetIdentitySyncProxy(request, env);
  }
  if (url.pathname === "/api/v1/internal/subnet-ownership-sync") {
    return handleSubnetOwnershipSyncProxy(request, env);
  }
  // The write path for the producer's state-family snapshots
  // (src/state-snapshot-sync.ts): one path per family, every one a POST the
  // data role validates and writes.
  if (url.pathname.startsWith("/api/v1/internal/state-snapshot-sync/")) {
    return proxyToDataApi(request, env, {
      code: "state_snapshot_sync_unavailable",
      notBoundMessage: "The state snapshot writer is not bound.",
      unreadableMessage:
        "The state snapshot writer returned an unreadable response.",
    });
  }
  // The producer's market samples at past blocks (src/market-sync.ts): a
  // POST per sample, a GET for the range already sampled, authenticated by
  // the state-snapshot token.
  if (url.pathname.startsWith("/api/v1/internal/market-sync/")) {
    return proxyToDataApi(request, env, {
      code: "market_sync_unavailable",
      notBoundMessage: "The market writer is not bound.",
      unreadableMessage: "The market writer returned an unreadable response.",
      method: request.method === "GET" ? "GET" : "POST",
    });
  }
  // Each runtime's metadata, from the same producer: a GET for the versions
  // still missing, a POST for one (src/runtime-metadata-sync.ts).
  if (url.pathname === RUNTIME_METADATA_SYNC_PATH) {
    return proxyToDataApi(request, env, {
      code: "runtime_metadata_sync_unavailable",
      notBoundMessage: "The runtime metadata writer is not bound.",
      unreadableMessage:
        "The runtime metadata writer returned an unreadable response.",
      method: request.method === "GET" ? "GET" : "POST",
    });
  }
  // Call arguments too long for their row, the same way: a GET for the ones
  // still missing, a POST for one (src/chain-blobs-sync.ts).
  if (url.pathname === CHAIN_BLOBS_SYNC_PATH) {
    return proxyToDataApi(request, env, {
      code: "chain_blobs_sync_unavailable",
      notBoundMessage: "The chain blob writer is not bound.",
      unreadableMessage:
        "The chain blob writer returned an unreadable response.",
      method: request.method === "GET" ? "GET" : "POST",
      // The walk through all history is thousands of requests, and would spend
      // the other lanes' shared budget.
      rateLimitBucket: "chain-blobs",
    });
  }
  // State passes share the snapshot route's token. Every request spends one
  // per-client total here, before its body is read or forwarded; the data
  // role then takes the live or the history bucket after the token, because
  // only an authenticated body says which it is (src/state-history.ts). The
  // subnets family reads its next covered change blocks, and each history
  // family what its walk has landed.
  if (url.pathname.startsWith("/api/v1/internal/state-sync/")) {
    const plan = request.method === "GET";
    const limited = await internalSyncRateLimited(
      request,
      env,
      STATE_SYNC_TOTAL_BUCKET,
      env.STATE_SYNC_RATE_LIMITER,
      STATE_SYNC_TOTAL_RATE_LIMIT,
    );
    if (limited) return limited;
    return proxyToDataApi(request, env, {
      method: plan ? "GET" : "POST",
      preserveResponse: plan,
      rateLimited: false,
      code: "state_sync_unavailable",
      notBoundMessage: "The state sync writer is not bound.",
      unreadableMessage:
        "The state sync writer returned an unreadable response.",
    });
  }
  if (url.pathname === "/api/v1/internal/native-store-export") {
    return (
      (await internalSyncRateLimited(request, env)) ??
      handleNativeStoreExportRequest(request, env)
    );
  }
  if (url.pathname === "/api/v1/internal/state-export") {
    return proxyToDataApi(request, env, {
      code: "state_export_unavailable",
      notBoundMessage: "The state export tier is not bound.",
      unreadableMessage:
        "The state export tier returned an unreadable response.",
      preserveResponse: true,
    });
  }
  // The poller's own tick outcomes (#9599) -- the diagnostic channel, not a
  // data lane. Same DATA_API service binding.
  if (url.pathname === "/api/v1/internal/poller-lane-health-sync") {
    return handlePollerLaneHealthSyncProxy(request, env);
  }
  // The write path into the emission-gate history tables on D1 (#8748/#8750,
  // box decommission) -- sample-emission-gate.yml's 10-minute schedule POSTs
  // the sampler's chain readings here, and this Worker owns the
  // previous-state reads, the pure differs, and the batch insert. Direct D1
  // (METAGRAPH_HEALTH_DB), not the DATA_API service binding: these tables
  // live in the same D1 database as the observation tables, not in the
  // chain-indexer Postgres. POST-only, so it runs before the read-only
  // method gate below, like the other internal sync routes above.
  if (url.pathname === "/api/v1/internal/emission-gate-sync") {
    return handleEmissionGateSync(request, env, ctx);
  }
  // The write path the #4981 box-side relay POSTs #4980's NOTIFY payloads to
  // (#4982, ADR 0015) -- forwards into ChainFirehoseHub after its own
  // shared-secret check. POST-only, so it must run before the read-only
  // method gate below, like the other internal sync routes above.
  if (url.pathname === "/api/v1/internal/chain-firehose-ingest") {
    return handleChainFirehoseIngest(request, env);
  }
  // The public realtime firehose transport (#4982, ADR 0015) -- SSE by
  // default, WebSocket on an Upgrade header, same path either way. Runs
  // early (like /rpc/v1/ and the chain-events family above) since a WebSocket
  // upgrade request must never be routed through JSON-response machinery.
  if (url.pathname === "/api/v1/chain/stream") {
    return handleChainFirehoseStream(request, env, url);
  }

  // GraphQL read-only query layer over existing artifacts (issue #751). Runs
  // before the read-only method gate because GraphQL accepts POST requests.
  // Rate-limited up front (same binding/strategy/429 as the RPC proxy) so a
  // single client can't fan out into unbounded artifact reads + query execution.
  if (url.pathname === "/api/v1/graphql") {
    // GraphQL subscriptions (#4983, ADR 0015) reuse this SAME path over a
    // WebSocket upgrade (Sec-WebSocket-Protocol: graphql-transport-ws) --
    // handleChainFirehoseStream already forwards the request as-is (headers
    // included) to ChainFirehoseHub's /subscribe, which inspects that same
    // header to pick graphql-ws vs plain-firehose mode; reused unchanged
    // rather than duplicating the DO-forwarding boilerplate. Checked before
    // the rate limiter: a long-lived WS connection isn't the same shape of
    // load a per-request POST limiter is meant for.
    if (request.headers.get("upgrade") === "websocket") {
      return handleChainFirehoseStream(request, env, url);
    }
    const limited = await graphqlRateLimited(request, env);
    if (limited) return limited;
    // Deferred for the same reason as the MCP handler above (#10424):
    // src/graphql.ts is ~10k lines, this is the only thing api.ts uses from
    // it, and a static import made every consumer of api.ts load the whole
    // GraphQL surface. Loaded after the rate limiter deliberately -- a
    // throttled request should not pay to parse a schema it is not going to
    // execute against.
    const { handleGraphQLRequest } = await import("../src/graphql.ts");
    return handleGraphQLRequest(request, env, ctx, feedSources(ctx));
  }

  // A2A endpoint (#11175): a POST surface, so it must dispatch before the
  // write-method gate below -- which 405s any method a matched read route
  // does not take -- exactly as /mcp and /graphql do above. Deferred import
  // for the same reason as both of those (#10424): the handler pulls in the
  // AI stack, and the router stays cheap for requests that never touch it.
  if (url.pathname === A2A_ENDPOINT_PATH) {
    const { handleA2ARequest } = await import("./request-handlers/a2a.ts");
    return handleA2ARequest(request, env);
  }

  if (!["GET", "HEAD"].includes(request.method)) {
    // 405 says "this resource exists, but not with that method", so it is only true of
    // a path that exists. Every write route has already returned by here, so anything
    // still in flight is either a read surface being called wrongly (405) or a path
    // that is not a surface at all (404) -- and answering 404 with 405 sent an MCP
    // client hunting for a method that would work on a route that was never there.
    //
    // Resolved by ASKING THE ROUTER, not by mirroring it. A list of "paths that exist"
    // maintained beside the dispatch is a second copy of the routing table, and the
    // 401 this whole thread began with was two copies of one route disagreeing by a
    // single character. The probe re-enters as HEAD -- read-only by definition, no
    // body to serialise, and it passes this gate on the first check, so it cannot
    // recurse -- with `methodProbe` set so it charges nobody's rate limit and counts
    // as nobody's usage.
    const probe = await handleRequest(
      new Request(url.toString(), {
        method: "HEAD",
        headers: request.headers,
      }),
      env,
      { ...ctx, methodProbe: true },
    );
    if (probe.status === 404) {
      // No `allow` here on purpose: it names the methods a resource accepts, and this
      // one does not exist to accept any.
      return errorResponse("not_found", "No route matched this path.", 404);
    }
    return errorResponse(
      "method_not_allowed",
      "Only GET, HEAD, and OPTIONS are supported.",
      405,
      {},
      { allow: allowedMethodsForPath(url.pathname) },
    );
  }

  // Public content feeds (#741) — RSS 2.0 / Atom 1.0 / JSON Feed 1.1 over the
  // changelog + incident data we already compute. GET-only (runs after the
  // method gate); `/api/*` is run_worker_first so these never fall through to
  // the static assets. Read-only, content-negotiated, edge-cached.
  if (url.pathname.startsWith("/api/v1/feeds/")) {
    const feedCacheParams = [
      `format=${encodeURIComponent(
        resolveFeedFormat(url.pathname, request.headers.get("accept")),
      )}`,
    ];
    // The PARSED values, not the raw strings: the router has already checked
    // them against the feed schema, and `?limit=020` and `?limit=20` are one
    // request that must not become two cache entries (#10060).
    const feed = routeQuery(url);
    for (const name of ["tag", "since", "until", "limit"] as const) {
      const value = feed[name];
      if (value !== undefined) {
        feedCacheParams.push(`${name}=${encodeURIComponent(String(value))}`);
      }
    }
    // #8376: the watch feed's entire identity is its `ids` set -- omitting
    // this would let two different watchlists share one cached response
    // (the edge cache key is this composed query string, not the raw request
    // URL), silently serving one visitor's watched entities to another.
    const ids = routeText(url, "ids");
    if (ids != null) feedCacheParams.push(`ids=${encodeURIComponent(ids)}`);
    const feedCachePath = `${url.pathname}?${feedCacheParams.join("&")}`;
    const feedRequest =
      request.method === "HEAD"
        ? new Request(request.url, { method: "GET", headers: request.headers })
        : request;
    const response = await withEdgeCache(
      feedRequest,
      ctx,
      env,
      "feeds",
      () =>
        handleFeedRequest(feedRequest, env, url, {
          readArtifact,
          errorResponse,
          // Must go through resolveGlobalIncidentsForFeed, not the ledger
          // stub directly (#8242) and not resolveGlobalIncidents(feedRequest,
          // ...) either (metagraphed#8353 -- that still forwarded THIS
          // route's own request, a path DATA_API has no route for, which
          // silently degraded to the empty stub the same way #8242's bug
          // did). See that function's own doc comment for the full mechanism.
          loadLiveIncidents: resolveGlobalIncidentsForFeed,
          ...feedSources(ctx),
        }),
      feedCachePath,
    );
    return request.method === "HEAD"
      ? new Response(null, {
          status: response.status,
          headers: response.headers,
        })
      : response;
  }

  // Curated parameterized query library (#6755/#6757): GET /api/v1/queries/{id}
  // runs one maintainer-curated saved-query template (src/saved-queries.ts),
  // the REST mirror of the run_saved_query MCP tool. Live per-request result
  // with no fixed response shape across templates -- same reason /api/v1/graphql
  // above sits outside the API_ROUTES/contracts.ts registry rather than a
  // route()+artifact() pair.
  if (url.pathname.startsWith(SAVED_QUERIES_PATH_PREFIX)) {
    return handleSavedQueryRequest(request, env, url);
  }

  // Embeddable SVG badges at /api/v1/{subnets/{netuid}|providers/{slug}}/
  // badge.svg. Worker-computed image, caught before the generic entity routing so
  // `badge.svg` isn't resolved as an entity sub-resource. `?metric=uptime` reads
  // the live reliability rollup (health DB); `?metric=completeness` reads profiles.
  if (
    /^\/api\/v1\/(?:subnets|providers)\/[^/]+\/badge\.svg$/.test(url.pathname)
  ) {
    return handleBadgeRequest(request, env, url, {
      readArtifact,
    });
  }

  // Dynamic Open Graph card (/og.png, alias /og) for the landing page's
  // link-unfurl. Rendered at publish time (scripts/refresh-og-image.ts,
  // Node context) and stored in R2 like every other artifact -- the live
  // route here is just a binary R2 read, never a satori/resvg render (#6502:
  // the workers-og wasm cost ~545 KiB gzipped and pushed this Worker's own
  // bundle over Cloudflare's deploy ceiling once @sentry/cloudflare was
  // added; the fix was to stop shipping workers-og in any live Worker at
  // all, not to relocate the render into a second Worker). See
  // src/og-image.ts's own header for the full rationale.
  {
    const ogImage = await handleOgImage(request, env, url, { readR2Object });
    if (ogImage) return ogImage;
  }

  // Per-entity cards (#11075): /og/subnets/{netuid}.png, /og/accounts/{ss58}.png.
  // Unlike the landing card above these ARE rendered here, because the argument
  // that moved that one out does not apply: its key was constant so it
  // re-rendered an unchanged image, where an entity card differs by
  // construction and is cached under a digest of its own facts. The wasm is
  // imported inside the handler and its startup cost was measured -- see
  // src/og-entity-card.ts's header.
  {
    const entityCard = await handleEntityOgImage(request, env, url, {
      readArtifact,
      ...edgeCardCache(),
    });
    if (entityCard) return entityCard;
  }

  // Brand-icon favicon proxy (binary, not a JSON contract route). Implements the
  // icon-proxy contract consumed by metagraphed-ui <BrandIcon>; SSRF-safe (fetches
  // only fixed favicon services) + D1-cached. See src/icon-proxy.ts.
  if (url.pathname === "/api/v1/icon") {
    return handleIconProxy(request, env, url, { readArtifact });
  }

  // Agent/AI discovery surfaces. The homepage advertises the machine resources
  // via RFC 8288 Link headers; /.well-known/api-catalog is the RFC 9727 linkset.
  // Both are worker-owned (see wrangler `run_worker_first`) so they carry the
  // right headers/content-type instead of 404-ing through to the static assets.
  if (url.pathname === "/" || url.pathname === "") {
    return await homepageResponse(request);
  }

  // infra#629: the x402 discovery manifest. The EXTENSIONLESS path, which is
  // what crawlers actually fetch -- over 14 days AgenstryBot and
  // agent-tools.cloud asked for `/.well-known/x402` 41 times and
  // `/.well-known/x402.json` 18, and both try this form first.
  //
  // 404s when unconfigured rather than serving an empty manifest: advertising
  // payability a deployment cannot honour is the same dishonesty #11175
  // refused for an A2A card with no endpoint behind it.
  if (url.pathname === "/.well-known/x402") {
    const configured = resolveX402Config(env);
    if (!configured) {
      return errorResponse(
        "not_found",
        "This deployment does not accept x402 payments.",
        404,
      );
    }
    if (!(await x402AttemptStoreReady(selectedX402AttemptStore(env))))
      return x402UnavailableResponse();
    const supported = await resolveX402SupportedConfig(configured);
    if (!supported) return x402UnavailableResponse();
    const manifest = x402Manifest(supported, url.origin);
    return new Response(JSON.stringify(manifest), {
      status: 200,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "public, max-age=300",
        "access-control-allow-origin": "*",
      },
    });
  }
  if (url.pathname === "/.well-known/api-catalog") {
    return await apiCatalogResponse(request);
  }

  if (url.pathname === "/.well-known/mcp/server-card.json") {
    return mcpServerCardResponse(request, env);
  }

  // A2A card (#11175): the card and the endpoint ship together, because a
  // card advertising a capability with nothing behind it is the
  // discovery-document version of a dead link. The card names one skill
  // (ask); the ENDPOINT route lives above the write-method gate with the
  // other POST surfaces.
  if (url.pathname === A2A_CARD_PATH) {
    const { agentCardResponse } = await import("./request-handlers/a2a.ts");
    return agentCardResponse(request);
  }

  // Web Bot Auth key directory (metagraphed-infra#562): the JWKS origins use
  // to verify the prober fleet's signed requests. 404 when no signing key is
  // configured -- absence is the truthful shape for an unsigned deployment.
  if (url.pathname === BOT_KEY_DIRECTORY_PATH) {
    const { botKeyDirectoryResponse } = await import("../src/web-bot-auth.ts");
    return botKeyDirectoryResponse(request, env);
  }

  // Agent tool specs for non-MCP runtimes (OpenAI function calling / Anthropic
  // tool use), projected at request time from the same listToolDefinitions() the
  // MCP server advertises — so they can't drift. Worker-owned (run_worker_first).
  if (url.pathname === "/.well-known/agent-tools/index.json") {
    return agentToolsResponse(request, env, "index");
  }
  if (url.pathname === "/.well-known/agent-tools/openai.json") {
    return agentToolsResponse(request, env, "openai");
  }
  if (url.pathname === "/.well-known/agent-tools/anthropic.json") {
    return agentToolsResponse(request, env, "anthropic");
  }

  if (url.pathname === "/health") {
    return handleHealthRequest(request, env);
  }

  if (url.pathname === "/api/v1/events") {
    return handleEventsRequest(request, env);
  }

  // Semantic (vector) search over the registry. Special-handled (dynamic, not
  // artifact-backed) like /api/v1/events; degrades to 503 when AI is off.
  if (url.pathname === "/api/v1/search/semantic") {
    return handleSemanticSearchRequest(request, env, url, ctx);
  }

  // Registry leaderboards (registry projections; D1 fully eliminated
  // 2026-07-17 -- the health/rpc/growth/reliability boards are unconditionally
  // empty now, see composeLeaderboardsData/handleLeaderboards).
  if (url.pathname === "/api/v1/registry/leaderboards") {
    // Edge-cache keyed on the health snapshot's last_run_at (auto-busts on the
    // next probe) like the sibling analytics routes, so a polling/cross-colo
    // burst doesn't re-run the composition.
    return withEdgeCache(
      request,
      ctx,
      env,
      "leaderboards",
      () => handleLeaderboards(request, env, url),
      canonicalLeaderboardsCachePath(url),
    );
  }

  // Cross-subnet compare (registry structure + economics + live health composed
  // side by side; the same fileless-D1 pattern as the leaderboards route).
  // Edge-cached on the cron snapshot's last_run_at so a polling/cross-colo burst
  // doesn't re-run the economics + store reads.
  if (url.pathname === "/api/v1/compare") {
    return withEdgeCache(
      request,
      ctx,
      env,
      "compare",
      () => handleCompare(request, env, url),
      canonicalCompareCachePath(url),
    );
  }

  // Validator-side compare (#6325): places several validators side by side,
  // the same live neurons-tier read handleValidatorDetail does, fanned out
  // per hotkey -- no registry/economics/health composition, so unlike
  // /api/v1/compare above this isn't edge-cached on the cron snapshot's
  // last_run_at, matching handleValidatorDetail's own uncached dispatch.
  if (url.pathname === "/api/v1/compare/validators") {
    return handleCompareValidators(request, env, url);
  }

  // Per-domain rollup overview (#6749/#6750): every domain/capability tag's
  // stake/emission-share/concentration rollup in one call, composed live from
  // the subnets index + economics tier -- same registry+economics shape as
  // /api/v1/compare above, but uncached (like handleCompareValidators) since
  // this is a first cut and the underlying tiers already have their own
  // ~3h/cron-refresh cadence.
  if (url.pathname === "/api/v1/domains") {
    return handleDomains(request, env);
  }

  // Per-domain rollup for one tag. Dispatched before subnet routing (like the
  // global /api/v1/validators leaderboard above) so this top-level collection
  // never collides with a subnet-scoped path.
  const domainSummaryMatch = DOMAIN_SUMMARY_PATH_PATTERN.exec(url.pathname);
  if (domainSummaryMatch) {
    return handleDomainSummary(request, env, domainSummaryMatch[1]);
  }

  // Website-sized validator operator directory. It has its own route so the
  // rich per-hotkey REST/MCP response remains unchanged for existing callers.
  // Its cache key follows the newest COMPLETE neuron pass rather than the
  // health cron, so a probe-only tick never forces this aggregation to rerun.
  if (url.pathname === "/api/v1/validators/operators") {
    return withEdgeCache(
      request,
      ctx,
      env,
      VALIDATOR_OPERATOR_DIRECTORY_CACHE_LABEL,
      (cacheRequest) => handleValidatorOperatorDirectory(cacheRequest, env),
      url.pathname,
      readExplorerDirectoryCacheStamp,
    );
  }

  // Global validator/operator leaderboard from the current neurons snapshot. Exact path,
  // dispatched before subnet routing so the top-level collection stays unambiguous.
  // Busts on the shared health-cron last_run_at stamp like every other Postgres-tier
  // analytics route (the neurons snapshot itself is Postgres-backed; the D1-era
  // captured_at-based stamp this once busted on was removed in #5358, since #4772
  // dropped the D1 neurons table it read).
  if (url.pathname === "/api/v1/validators") {
    const validatorsCache = canonicalGlobalValidatorsCachePath(url, request);
    if (validatorsCache.response) return validatorsCache.response;
    return withEdgeCache(
      request,
      ctx,
      env,
      "global-validators-principal-unavailable",
      (cacheRequest) => handleGlobalValidators(cacheRequest, env, url),
      validatorsCache.cachePathAndSearch,
    );
  }

  // Site-wide accounts leaderboard (#4324/5.3): every currently-registered
  // hotkey, not just validator_permit=1 ones — the collection-level
  // counterpart to /api/v1/validators above, same shared health-cron cache stamp.
  if (url.pathname === "/api/v1/accounts") {
    const accountsCache = canonicalAccountsListCachePath(url, request);
    if (accountsCache.response) return accountsCache.response;
    return withEdgeCache(
      request,
      ctx,
      env,
      "accounts-list-principal-unavailable",
      () => handleAccountsList(request, env, url),
      accountsCache.cachePathAndSearch,
    );
  }

  // Canonical website-sized registered-hotkey directory. The separate
  // namespace prevents a legacy financial ranking from bypassing its guard.
  if (url.pathname === "/api/v1/accounts/directory") {
    return withEdgeCache(
      request,
      ctx,
      env,
      ACCOUNT_HOLDER_DIRECTORY_CACHE_LABEL,
      (cacheRequest) => handleAccountHolderDirectory(cacheRequest, env),
      url.pathname,
      readExplorerDirectoryCacheStamp,
    );
  }

  // Balance-based top-holder leaderboard (#6741/#6743): the coldkey/balance-
  // centric counterpart to /api/v1/accounts above -- checked here (before the
  // generic /api/v1/accounts/{ss58} pattern further below) so "top-holders"
  // is never mistaken for an ss58 path parameter.
  if (url.pathname === "/api/v1/accounts/top-holders") {
    const topHoldersCache = canonicalTopHoldersCachePath(url, request);
    if (topHoldersCache.response) return topHoldersCache.response;
    return withEdgeCache(
      request,
      ctx,
      env,
      "top-holders",
      () => handleTopHoldersList(request, env, url),
      topHoldersCache.cachePathAndSearch,
    );
  }

  // Several accounts' balances at one block. Checked before the generic
  // /api/v1/accounts/{ss58} pattern, as top-holders is. No cache stands in
  // front of its statement, so a well-formed request draws on the same
  // per-client data budget as the address-shaped account routes.
  if (url.pathname === "/api/v1/accounts/balances") {
    return handleAccountBalances(request, env, url, () =>
      dataRouteRateLimit(request, env, ctx, "account"),
    );
  }

  // Cross-subnet validator detail (#4334/7.1): single-entity drill-in of the
  // leaderboard above, keyed by hotkey. Direct dispatch (no edge cache), same
  // as the other single-entity-by-key routes (handleAccount, handleNeuron).
  const validatorDetailMatch = VALIDATOR_DETAIL_PATH_PATTERN.exec(url.pathname);
  if (validatorDetailMatch) {
    return handleValidatorDetail(request, env, validatorDetailMatch[1]);
  }

  // Nominator list for one validator (#4334/7.2): account_events-derived, so
  // dispatched like the sibling account routes (no edge cache — live/paginated).
  const validatorNominatorsMatch = VALIDATOR_NOMINATORS_PATH_PATTERN.exec(
    url.pathname,
  );
  if (validatorNominatorsMatch) {
    return handleValidatorNominators(
      request,
      env,
      validatorNominatorsMatch[1],
      url,
    );
  }

  // Cross-subnet staked-over-time + rewards history for one validator
  // (#4334/7.3): GROUP BY daily aggregation, deterministic per cron snapshot
  // — edge-cache like the sibling subnet-history route below.
  const validatorHistoryMatch = VALIDATOR_HISTORY_PATH_PATTERN.exec(
    url.pathname,
  );
  if (validatorHistoryMatch) {
    return withEdgeCache(
      request,
      ctx,
      env,
      "validator-history-principal-unavailable",
      () => handleValidatorHistory(request, env, validatorHistoryMatch[1], url),
      canonicalValidatorHistoryCachePath(url),
    );
  }

  // Cross-subnet movers leaderboard (exact path, dispatched before subnet-slug
  // resolution so "movers" is never treated as a slug): every subnet ranked by its
  // stake/emission/validator change over the window, from the neuron_daily rollup.
  if (url.pathname === "/api/v1/subnets/movers") {
    return withEdgeCache(
      request,
      ctx,
      env,
      "subnet-movers",
      () => handleSubnetMovers(request, env, url),
      canonicalSubnetMoversCachePath(url, request),
    );
  }

  // RPC reverse-proxy usage analytics (D1 telemetry; fileless-D1 pattern, B3).
  if (url.pathname === "/api/v1/rpc/usage") {
    return handleRpcUsage(request, env, url);
  }

  // #358: live "verify-now" for one catalogued surface — an action endpoint
  // (modeled on the RPC proxy), so it lives outside the artifact-route contract.
  const verifyMatch =
    /^\/api\/v1\/surfaces\/([A-Za-z0-9][A-Za-z0-9:._-]*)\/verify$/.exec(
      url.pathname,
    );
  if (verifyMatch) {
    return handleSurfaceVerify(
      request,
      env,
      decodeURIComponent(verifyMatch[1]),
      ctx,
    );
  }

  if (url.pathname === "/api/v1" || url.pathname.startsWith("/api/v1/")) {
    const resolved = await resolveSubnetSlugRoute(env, url);
    if (resolved.notFound) {
      return errorResponse(
        "subnet_not_found",
        `No subnet matches the slug "${resolved.slug}".`,
        404,
        { slug: resolved.slug },
      );
    }
    // store-backed health trends (slug-aware after resolution). Special-handled
    // rather than artifact-backed, like /api/v1/events.
    const bulkTrendsMatch = BULK_TRENDS_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (bulkTrendsMatch) {
      return handleBulkHealthTrends(request, env, resolved.url, ctx);
    }
    const trendsMatch = TRENDS_PATH_PATTERN.exec(resolved.url.pathname);
    if (trendsMatch) {
      return handleHealthTrends(
        request,
        env,
        Number(trendsMatch[1]),
        resolved.url,
        ctx,
      );
    }
    const percentilesMatch = PERCENTILES_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (percentilesMatch) {
      return handleHealthPercentiles(
        request,
        env,
        Number(percentilesMatch[1]),
        resolved.url,
        ctx,
      );
    }
    const incidentsMatch = INCIDENTS_PATH_PATTERN.exec(resolved.url.pathname);
    if (incidentsMatch) {
      return handleHealthIncidents(
        request,
        env,
        Number(incidentsMatch[1]),
        resolved.url,
        ctx,
      );
    }
    const trajectoryMatch = TRAJECTORY_PATH_PATTERN.exec(resolved.url.pathname);
    if (trajectoryMatch) {
      return withEdgeCache(
        request,
        ctx,
        env,
        "trajectory",
        () =>
          // ctx forwarded, not just handed to withEdgeCache: observationsReadDb
          // parks the pooled connection's teardown on waitUntil and answers
          // `undefined` without one (#10086), which `storeAll` reads as zero rows
          // -- a confident empty trajectory that nothing marks as a fallback.
          handleTrajectory(
            request,
            env,
            Number(trajectoryMatch[1]),
            resolved.url,
            ctx,
          ),
        canonicalTrajectoryCachePath(resolved.url, request),
      );
    }
    const uptimeMatch = UPTIME_PATH_PATTERN.exec(resolved.url.pathname);
    if (uptimeMatch) {
      return withEdgeCache(
        request,
        ctx,
        env,
        "uptime",
        // ctx forwarded for the same reason as the trajectory route above.
        () =>
          handleUptime(request, env, Number(uptimeMatch[1]), resolved.url, ctx),
        canonicalUptimeCachePath(resolved.url, request),
      );
    }
    const concentrationHistoryMatch =
      SUBNET_CONCENTRATION_HISTORY_PATH_PATTERN.exec(resolved.url.pathname);
    if (concentrationHistoryMatch) {
      // Per-day concentration trend over the neuron_daily rollup, deterministic per
      // cron snapshot — edge-cache like the sibling history routes.
      return withEdgeCache(
        request,
        ctx,
        env,
        "subnet-concentration-history",
        () =>
          handleSubnetConcentrationHistory(
            request,
            env,
            Number(concentrationHistoryMatch[1]),
            resolved.url,
          ),
        canonicalSubnetConcentrationHistoryCachePath(resolved.url, request),
      );
    }
    const performanceHistoryMatch =
      SUBNET_PERFORMANCE_HISTORY_PATH_PATTERN.exec(resolved.url.pathname);
    if (performanceHistoryMatch) {
      // Per-day reward-flow & trust trend over the neuron_daily rollup, deterministic
      // per cron snapshot — edge-cache like the sibling concentration/history route.
      return withEdgeCache(
        request,
        ctx,
        env,
        "subnet-performance-history",
        () =>
          handleSubnetPerformanceHistory(
            request,
            env,
            Number(performanceHistoryMatch[1]),
            resolved.url,
          ),
        canonicalSubnetPerformanceHistoryCachePath(resolved.url, request),
      );
    }
    const emissionSplitHistoryMatch =
      SUBNET_EMISSION_SPLIT_HISTORY_PATH_PATTERN.exec(resolved.url.pathname);
    if (emissionSplitHistoryMatch) {
      // Per-day recipient split over the neuron_daily rollup, deterministic per
      // cron snapshot -- edge-cache like its yield/concentration siblings.
      return withEdgeCache(
        request,
        ctx,
        env,
        "subnet-emission-split-history",
        () =>
          handleSubnetEmissionSplitHistory(
            request,
            env,
            Number(emissionSplitHistoryMatch[1]),
            resolved.url,
          ),
        canonicalSubnetEmissionSplitHistoryCachePath(resolved.url, request),
      );
    }

    const minerFairnessMatch = SUBNET_MINER_FAIRNESS_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (minerFairnessMatch) {
      // Same rollup, same cron cadence, same edge-cache treatment as its
      // emission-split sibling.
      return withEdgeCache(
        request,
        ctx,
        env,
        "subnet-miner-fairness",
        () =>
          handleSubnetMinerFairness(
            request,
            env,
            Number(minerFairnessMatch[1]),
            resolved.url,
          ),
        canonicalSubnetMinerFairnessCachePath(resolved.url),
      );
    }

    const costToParticipateMatch = SUBNET_COST_TO_PARTICIPATE_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (costToParticipateMatch) {
      // No query parameters, so the path IS the cache key.
      return withEdgeCache(
        request,
        ctx,
        env,
        "subnet-cost-to-participate",
        () =>
          handleSubnetCostToParticipate(
            request,
            env,
            Number(costToParticipateMatch[1]),
          ),
        resolved.url.pathname,
      );
    }

    const treasuryMatch = SUBNET_TREASURY_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (treasuryMatch) {
      // No query parameters, so the path IS the cache key.
      return withEdgeCache(
        request,
        ctx,
        env,
        "subnet-treasury",
        () => handleSubnetTreasury(request, env, Number(treasuryMatch[1])),
        resolved.url.pathname,
      );
    }

    const ownerCaptureMatch = SUBNET_OWNER_CAPTURE_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (ownerCaptureMatch) {
      // Same rollup, same cron cadence, same edge-cache treatment as its
      // emission-split sibling.
      return withEdgeCache(
        request,
        ctx,
        env,
        "subnet-owner-capture",
        () =>
          handleSubnetOwnerCapture(
            request,
            env,
            Number(ownerCaptureMatch[1]),
            resolved.url,
          ),
        canonicalSubnetOwnerCaptureCachePath(resolved.url),
      );
    }

    const yieldHistoryMatch = SUBNET_YIELD_HISTORY_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (yieldHistoryMatch) {
      // Per-day yield-distribution trend over the neuron_daily rollup, deterministic
      // per cron snapshot — edge-cache like the sibling concentration/history route.
      return withEdgeCache(
        request,
        ctx,
        env,
        "subnet-yield-history",
        () =>
          handleSubnetYieldHistory(
            request,
            env,
            Number(yieldHistoryMatch[1]),
            resolved.url,
          ),
        canonicalSubnetYieldHistoryCachePath(resolved.url, request),
      );
    }
    const concentrationMatch = SUBNET_CONCENTRATION_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (concentrationMatch) {
      // Per-UID range read over the neurons tier — edge-cache busts on the
      // shared health-cron stamp like every sibling Postgres-tier route.
      return withEdgeCache(request, ctx, env, "subnet-concentration", () =>
        handleSubnetConcentration(request, env, Number(concentrationMatch[1])),
      );
    }
    const turnoverMatch = SUBNET_TURNOVER_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (turnoverMatch) {
      // Boundary-snapshot diff over the neuron_daily rollup, deterministic per
      // cron snapshot — edge-cache like the sibling history routes.
      return withEdgeCache(
        request,
        ctx,
        env,
        "subnet-turnover",
        () =>
          handleSubnetTurnover(
            request,
            env,
            Number(turnoverMatch[1]),
            resolved.url,
          ),
        canonicalSubnetTurnoverCachePath(resolved.url),
      );
    }
    const stakeFlowMatch = SUBNET_STAKE_FLOW_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (stakeFlowMatch) {
      // Net stake flow summed live from account_events over the window —
      // deterministic per request, edge-cache like the sibling analytics routes.
      // The builder takes the cache's request, so a HEAD reuses the GET entry.
      return withEdgeCache(
        request,
        ctx,
        env,
        "subnet-stake-flow",
        (cacheRequest) =>
          handleSubnetStakeFlow(
            cacheRequest,
            env,
            Number(stakeFlowMatch[1]),
            resolved.url,
          ),
        canonicalSubnetStakeFlowCachePath(resolved.url),
      );
    }
    const alphaVolumeMatch = SUBNET_ALPHA_VOLUME_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (alphaVolumeMatch) {
      // Rolling 24h buy/sell alpha volume summed live from account_events —
      // deterministic per request (no query params), edge-cache like the
      // sibling analytics routes.
      return withEdgeCache(request, ctx, env, "subnet-alpha-volume", () =>
        handleSubnetAlphaVolume(request, env, Number(alphaVolumeMatch[1])),
      );
    }
    const ohlcMatch = SUBNET_OHLC_PATH_PATTERN.exec(resolved.url.pathname);
    if (ohlcMatch) {
      // OHLC candles summed live from account_events — deterministic per
      // request (varies only on ?interval=/?days=, both carried in the raw
      // path+search default cache key), edge-cache like the sibling
      // analytics routes.
      return withEdgeCache(request, ctx, env, "subnet-ohlc", () =>
        handleSubnetOhlc(request, env, Number(ohlcMatch[1]), resolved.url),
      );
    }
    const stakeQuoteMatch = SUBNET_STAKE_QUOTE_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (stakeQuoteMatch) {
      // Read-only constant-product quote (#5235). The result varies with the
      // ?amount=/?direction= query, so it's computed per request rather than
      // path-edge-cached like the deterministic sibling analytics routes.
      return handleSubnetStakeQuote(
        request,
        env,
        Number(stakeQuoteMatch[1]),
        resolved.url,
        ctx,
      );
    }
    if (resolved.url.pathname === VALIDATOR_ECONOMICS_RANKING_PATH) {
      // Edge-cached: the answer depends only on the query, and the underlying
      // scan is the most expensive read in this family.
      return withEdgeCache(
        request,
        ctx,
        env,
        "validator-economics-ranking",
        () => handleValidatorEconomicsRanking(request, env, resolved.url),
      );
    }
    // Checked before the plain per-subnet pattern: /validator-economics/history
    // would otherwise fall through to a 404, since that pattern is anchored.
    const validatorEconomicsHistoryMatch =
      SUBNET_VALIDATOR_ECONOMICS_HISTORY_PATH_PATTERN.exec(
        resolved.url.pathname,
      );
    if (validatorEconomicsHistoryMatch) {
      return withEdgeCache(
        request,
        ctx,
        env,
        "subnet-validator-economics-history",
        () =>
          handleSubnetValidatorEconomicsHistory(
            request,
            env,
            Number(validatorEconomicsHistoryMatch[1]),
            resolved.url,
          ),
      );
    }
    const validatorEconomicsMatch =
      SUBNET_VALIDATOR_ECONOMICS_PATH_PATTERN.exec(resolved.url.pathname);
    if (validatorEconomicsMatch) {
      // Edge-cached like the deterministic sibling analytics routes: the answer
      // depends only on the netuid, not on any query param.
      return withEdgeCache(
        request,
        ctx,
        env,
        "subnet-validator-economics",
        () =>
          handleSubnetValidatorEconomics(
            request,
            env,
            Number(validatorEconomicsMatch[1]),
          ),
      );
    }
    // Live chain-storage routes (#8700), dispatched from the single table
    // shared with the /{network}/-prefixed path so the two cannot drift. On
    // the bare path this resolves to mainnet, exactly as before.
    const liveChainResponse = await dispatchLiveChainRoute(
      request,
      env,
      resolved.url,
      ctx,
    );
    if (liveChainResponse) return liveChainResponse;
    const weightSettersMatch = SUBNET_WEIGHT_SETTERS_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (weightSettersMatch) {
      // Per-subnet weight-setter leaderboard — the individual validators behind /weights,
      // computed live from account_events over the window; edge-cache like the sibling routes.
      return withEdgeCache(
        request,
        ctx,
        env,
        "subnet-weight-setters",
        () =>
          handleSubnetWeightSetters(
            request,
            env,
            Number(weightSettersMatch[1]),
            resolved.url,
          ),
        canonicalSubnetWeightSettersCachePath(resolved.url),
      );
    }
    const weightsMatch = SUBNET_WEIGHTS_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (weightsMatch) {
      // Validator weight-setting activity summed live from account_events over the window —
      // deterministic per request, edge-cache like the sibling stake-flow route.
      return withEdgeCache(
        request,
        ctx,
        env,
        "subnet-weights",
        () =>
          handleSubnetWeights(
            request,
            env,
            Number(weightsMatch[1]),
            resolved.url,
          ),
        canonicalSubnetWeightsCachePath(resolved.url),
      );
    }
    const mechanismsMatch = SUBNET_MECHANISMS_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (mechanismsMatch) {
      // #13162: one subnet's mechanism registry -- a handful of rows per
      // subnet through the native store seam, dispatched directly like the
      // sibling hyperparameters card (no edge-cache wrapper).
      return handleSubnetMechanisms(request, env, Number(mechanismsMatch[1]));
    }
    const alphaDividendsMatch = SUBNET_ALPHA_DIVIDENDS_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (alphaDividendsMatch) {
      // #13163: one subnet's pending dividend accrual -- one bounded read
      // through the native store seam, dispatched directly like the sibling
      // mechanisms card (no edge-cache wrapper).
      return handleSubnetAlphaDividends(
        request,
        env,
        Number(alphaDividendsMatch[1]),
      );
    }
    const weightSimilarityMatch = SUBNET_WEIGHT_SIMILARITY_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (weightSimilarityMatch) {
      // #9391: one subnet's weight-vector similarity -- one bounded read of
      // state.weights and a bounded pairwise pass, dispatched directly like
      // the sibling dividends card (no edge-cache wrapper).
      return handleSubnetWeightSimilarity(
        request,
        env,
        Number(weightSimilarityMatch[1]),
      );
    }
    const weightMatrixMatch = SUBNET_WEIGHT_MATRIX_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (weightMatrixMatch) {
      // One subnet's weight matrix -- the same bounded read of state.weights
      // as the similarity card, dispatched directly like it (no edge-cache
      // wrapper).
      return handleSubnetWeightMatrix(
        request,
        env,
        Number(weightMatrixMatch[1]),
        resolved.url,
      );
    }
    const accountLocksMatch = ACCOUNT_LOCKS_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (accountLocksMatch) {
      // #13163: one account's conviction-lock state -- a handful of rows per
      // account through the native store seam, dispatched directly like the
      // sibling subnet cards above (no edge-cache wrapper).
      return handleAccountLocks(request, env, accountLocksMatch[1]);
    }
    if (resolved.url.pathname === PENDING_COLDKEY_SWAPS_PATH) {
      // #13166: every in-flight v2 coldkey-swap announcement -- one bounded
      // read through the native coldkey-swaps store seam. An exact path,
      // checked BEFORE ACCOUNT_PATH_PATTERN below so the literal segment is
      // never read as an ss58. Its read joins every announcement's newest
      // event, so it spends the caller's data budget first.
      const limited = await dataRouteRateLimit(
        request,
        env,
        ctx,
        "pending-coldkey-swaps",
      );
      if (limited) return limited;
      return handlePendingColdkeySwaps(request, env);
    }
    const accountColdkeySwapMatch = ACCOUNT_COLDKEY_SWAP_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (accountColdkeySwapMatch) {
      // #13166: one account's v2 swap state and key successor lineage,
      // through the same seam, behind the caller's data budget once the
      // address is known to be one.
      if (isFinneySs58Address(accountColdkeySwapMatch[1])) {
        const limited = await dataRouteRateLimit(
          request,
          env,
          ctx,
          "account-coldkey-swap",
        );
        if (limited) return limited;
      }
      return handleAccountColdkeySwap(request, env, accountColdkeySwapMatch[1]);
    }
    const accountProxiesMatch = ACCOUNT_PROXIES_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (accountProxiesMatch) {
      // #13166: one account's Proxy-pallet delegation state -- a handful of
      // rows per account through the native proxies store seam, behind the
      // caller's data budget once the address is known to be one.
      if (isFinneySs58Address(accountProxiesMatch[1])) {
        const limited = await dataRouteRateLimit(
          request,
          env,
          ctx,
          "account-proxies",
        );
        if (limited) return limited;
      }
      return handleAccountProxies(request, env, accountProxiesMatch[1]);
    }
    const accountMultisigsMatch = ACCOUNT_MULTISIGS_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (accountMultisigsMatch) {
      // #13166: every multisig the account belongs to, through the native
      // multisigs store seam. Its read groups the account's Multisig events,
      // so it spends the caller's data budget as the relation routes below
      // do, once the address is known to be one (a malformed address is
      // refused without charging it).
      if (isFinneySs58Address(accountMultisigsMatch[1])) {
        const limited = await dataRouteRateLimit(
          request,
          env,
          ctx,
          "account-multisigs",
        );
        if (limited) return limited;
      }
      return handleAccountMultisigs(request, env, accountMultisigsMatch[1]);
    }
    const accountRelationsMatch = ACCOUNT_RELATIONS_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (accountRelationsMatch) {
      // ADR 0029 phase 5: an account's relations over time, through the
      // native relations store seam. Dispatched here, beside its store-seam
      // siblings, so it never reaches the account guard below: a shaped
      // address with a bad checksum is a malformed parameter, not an account
      // with no relations (#10036), and is refused here instead.
      if (!isFinneySs58Address(accountRelationsMatch[1]))
        return errorResponse(
          "invalid_ss58",
          "ss58 address must be a valid finney SS58 account address.",
          400,
        );
      // Both relation routes page an unbounded history, so each spends the
      // caller's data budget as the address-shaped account routes below do
      // (a malformed address above is refused without charging it).
      const limited = await dataRouteRateLimit(
        request,
        env,
        ctx,
        "account-relations",
      );
      if (limited) return limited;
      return handleAccountRelations(
        request,
        env,
        accountRelationsMatch[1],
        resolved.url,
      );
    }
    if (resolved.url.pathname === ADMIN_ACTIONS_PATH) {
      // ADR 0029 phase 5: every AdminUtils and Sudo call, through the same
      // seam, and behind the same data budget.
      const limited = await dataRouteRateLimit(
        request,
        env,
        ctx,
        "admin-actions",
      );
      if (limited) return limited;
      return handleAdminActions(request, env, resolved.url);
    }
    const accountGammaMatch = ACCOUNT_GAMMA_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (accountGammaMatch) {
      // One account's gamma deposits and spend totals, through the native
      // gamma ledger store seam.
      return handleAccountGamma(request, env, accountGammaMatch[1]);
    }
    const subnetBasketsMatch = SUBNET_BASKETS_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (subnetBasketsMatch) {
      // #12021: the funds holding and targeting one subnet, through the
      // market store seam. Every request reads Postgres, so it spends the
      // caller's data budget before the store is touched.
      const limited = await dataRouteRateLimit(
        request,
        env,
        ctx,
        "subnet-baskets",
      );
      if (limited) return limited;
      return handleSubnetBaskets(request, env, Number(subnetBasketsMatch[1]));
    }
    if (resolved.url.pathname === CHAIN_BASKET_RETURNS_PATH) {
      // #12020: every fund's return over one shared period. Both shared
      // blocks' rows come from Postgres, so the request spends the caller's
      // data budget before the store is touched.
      const limited = await dataRouteRateLimit(
        request,
        env,
        ctx,
        "chain-basket-returns",
      );
      if (limited) return limited;
      return handleBasketReturns(request, env);
    }
    if (resolved.url.pathname === CHAIN_BASKET_COVERAGE_PATH) {
      // #12020: the basket store's backfill report, walked off Postgres's
      // indexes -- also a data-budget read.
      const limited = await dataRouteRateLimit(
        request,
        env,
        ctx,
        "chain-basket-coverage",
      );
      if (limited) return limited;
      return handleBasketCoverage(request, env);
    }
    if (resolved.url.pathname === CHAIN_BASKETS_PATH) {
      // #13163: every validator's Root basket fund at the newest completed
      // capture -- one bounded read through the capture store seam,
      // dispatched directly like the sibling cards above.
      return handleChainBaskets(request, env);
    }
    const validatorBasketHistoryMatch =
      VALIDATOR_BASKET_HISTORY_PATH_PATTERN.exec(resolved.url.pathname);
    if (validatorBasketHistoryMatch) {
      // #12020: one validator's basket samples and comparable returns,
      // through the market store seam. Every request reads Postgres, so it
      // spends the caller's data budget before the store is touched.
      const limited = await dataRouteRateLimit(
        request,
        env,
        ctx,
        "validator-basket-history",
      );
      if (limited) return limited;
      return handleValidatorBasketHistory(
        request,
        env,
        validatorBasketHistoryMatch[1],
      );
    }
    const validatorBasketMatch = VALIDATOR_BASKET_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (validatorBasketMatch) {
      // #13163: one validator's Root basket fund with holdings/targets,
      // through the same capture store seam.
      return handleValidatorBasket(request, env, validatorBasketMatch[1]);
    }
    // #13164: the Gamma capture series BEFORE its bare card -- same ordering
    // convention as SUBNET_WEIGHT_SETTERS before SUBNET_WEIGHTS.
    const gammaHistoryMatch = SUBNET_GAMMA_HISTORY_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (gammaHistoryMatch) {
      // Every request reads the capture series and up to two capped reads of
      // the subnet's Gamma ledger events (65,537 rows each), so it spends the
      // caller's data budget before any store is touched, as the basket
      // history does.
      const limited = await dataRouteRateLimit(
        request,
        env,
        ctx,
        "subnet-gamma-history",
      );
      if (limited) return limited;
      return handleSubnetGammaHistory(
        request,
        env,
        Number(gammaHistoryMatch[1]),
      );
    }
    const gammaMatch = SUBNET_GAMMA_PATH_PATTERN.exec(resolved.url.pathname);
    if (gammaMatch) {
      // #13164: one subnet's current Gamma state -- one bounded read through
      // the native Gamma store seam, dispatched directly like the sibling
      // mechanisms card (no edge-cache wrapper).
      return handleSubnetGamma(request, env, Number(gammaMatch[1]));
    }
    if (resolved.url.pathname === CHAIN_GAMMA_PATH) {
      // #13164: the chain-wide Gamma state, through the same seam.
      return handleChainGamma(request, env);
    }
    if (resolved.url.pathname === GAMMA_DEPOSITS_PATH) {
      // Share the two network-wide ledger reads for their short HTTP
      // lifetime. The handlers mark unavailable stores as non-cacheable.
      return withEdgeCache(request, ctx, env, "gamma-deposits", (get) =>
        handleGammaDeposits(get, env),
      );
    }
    if (resolved.url.pathname === GAMMA_SPENDS_PATH) {
      return withEdgeCache(request, ctx, env, "gamma-spends", (get) =>
        handleGammaSpends(get, env),
      );
    }
    const emissionSplitMatch = SUBNET_EMISSION_SPLIT_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (emissionSplitMatch) {
      // MET-7365: one subnet's emission split and lifecycle state, through
      // the native state store seam.
      return handleSubnetEmissionSplit(
        request,
        env,
        Number(emissionSplitMatch[1]),
      );
    }
    const recipientsMatch = SUBNET_EMISSION_RECIPIENTS_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (recipientsMatch) {
      // Every epoch of the window and the owner's links: bounded reads that
      // spend the caller's data budget before any store is touched.
      const limited = await dataRouteRateLimit(
        request,
        env,
        ctx,
        "subnet-emission-recipients",
      );
      if (limited) return limited;
      return handleSubnetEmissionRecipients(
        request,
        env,
        Number(recipientsMatch[1]),
        resolved.url,
        ctx,
      );
    }
    if (resolved.url.pathname === CHAIN_EMISSION_SPLITS_PATH) {
      // MET-7365: every subnet's emission split, through the same seam.
      return handleChainEmissionSplits(request, env);
    }
    const poolMatch = SUBNET_POOL_PATH_PATTERN.exec(resolved.url.pathname);
    if (poolMatch) {
      // One subnet's sampled pool and emission storage, through the native
      // market economics store seam.
      return handleSubnetPool(request, env, Number(poolMatch[1]));
    }
    if (resolved.url.pathname === CHAIN_ECONOMICS_PATH) {
      // The chain's sampled economics, through the same seam.
      return handleChainEconomics(request, env);
    }
    // The runtime's own answers at the finalized head, live from the chain
    // endpoint (src/runtime-api-reads.ts).
    const swapQuoteMatch = SUBNET_SWAP_QUOTE_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (swapQuoteMatch) {
      return handleSwapQuote(
        request,
        env,
        Number(swapQuoteMatch[1]),
        resolved.url,
      );
    }
    if (resolved.url.pathname === CHAIN_STAKE_FEE_PATH) {
      return handleStakeFee(request, env, resolved.url);
    }
    const accountBasketsMatch = ACCOUNT_BASKETS_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (accountBasketsMatch) {
      return handleAccountBaskets(request, env, accountBasketsMatch[1]);
    }
    const subnetLendingMatch = SUBNET_LENDING_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (subnetLendingMatch) {
      return handleSubnetLending(request, env, Number(subnetLendingMatch[1]));
    }
    const accountLendingMatch = ACCOUNT_LENDING_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (accountLendingMatch) {
      return handleAccountLending(request, env, accountLendingMatch[1]);
    }
    const validatorBasketLiveMatch = VALIDATOR_BASKET_LIVE_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (validatorBasketLiveMatch) {
      return handleValidatorBasketLive(
        request,
        env,
        validatorBasketLiveMatch[1],
      );
    }
    const delegatesMatch = SUBNET_WEIGHT_DELEGATES_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (delegatesMatch) {
      // One subnet's mechanism weight delegates, through the same seam.
      return handleSubnetWeightDelegates(
        request,
        env,
        Number(delegatesMatch[1]),
      );
    }
    const commitmentsMatch = SUBNET_COMMITMENTS_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (commitmentsMatch) {
      // MET-7365: a subnet's on-chain commitments, through the state store.
      return handleSubnetCommitments(
        request,
        env,
        Number(commitmentsMatch[1]),
        resolved.url,
      );
    }
    const hotkeyCommitmentMatch = SUBNET_HOTKEY_COMMITMENT_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (hotkeyCommitmentMatch) {
      // A shaped address with a bad checksum is a malformed parameter, not a
      // hotkey that committed nothing (#10036).
      if (!isFinneySs58Address(hotkeyCommitmentMatch[2]))
        return errorResponse(
          "invalid_ss58",
          "hotkey must be a valid finney SS58 account address.",
          400,
        );
      return handleSubnetHotkeyCommitment(
        request,
        env,
        Number(hotkeyCommitmentMatch[1]),
        hotkeyCommitmentMatch[2],
      );
    }
    const alphaPoolsMatch = SUBNET_ALPHA_POOLS_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (alphaPoolsMatch) {
      // A subnet's hotkey alpha pools: one bounded read of its newest epoch
      // row, dispatched directly like the sibling commitments card.
      return handleSubnetAlphaPools(request, env, Number(alphaPoolsMatch[1]));
    }
    const alphaPoolMatch =
      ALPHA_POOL_HOLDERS_PATH_PATTERN.exec(resolved.url.pathname) ??
      ALPHA_POOL_HISTORY_PATH_PATTERN.exec(resolved.url.pathname);
    if (alphaPoolMatch) {
      // A shaped address with a bad checksum is a malformed parameter, not a
      // hotkey that holds no pool (#10036).
      if (!isFinneySs58Address(alphaPoolMatch[2]))
        return errorResponse(
          "invalid_ss58",
          "hotkey must be a valid finney SS58 account address.",
          400,
        );
      if (resolved.url.pathname.endsWith("/history")) {
        const limited = await dataRouteRateLimit(
          request,
          env,
          ctx,
          "alpha-pool-history",
        );
        if (limited) return limited;
        return handleAlphaPoolHistory(
          request,
          env,
          Number(alphaPoolMatch[1]),
          alphaPoolMatch[2],
        );
      }
      return handleAlphaPoolHolders(
        request,
        env,
        Number(alphaPoolMatch[1]),
        alphaPoolMatch[2],
      );
    }
    const ownerLinksMatch = SUBNET_OWNER_LINKS_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (ownerLinksMatch) {
      // A subnet owner's keys and linked accounts: bounded reads of the
      // state schema and the chain core, so the request spends the caller's
      // data budget before any store is touched.
      const limited = await dataRouteRateLimit(
        request,
        env,
        ctx,
        "subnet-owner-links",
      );
      if (limited) return limited;
      return handleSubnetOwnerLinks(request, env, Number(ownerLinksMatch[1]));
    }
    const timelineMatch = SUBNET_TIMELINE_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (timelineMatch) {
      // A subnet's whole record: bounded reads of the state schema, so the
      // request spends the caller's data budget before the store is touched.
      const limited = await dataRouteRateLimit(
        request,
        env,
        ctx,
        "subnet-timeline",
      );
      if (limited) return limited;
      return handleSubnetTimeline(request, env, Number(timelineMatch[1]));
    }
    const insiderScoreMatch = SUBNET_INSIDER_SCORE_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (insiderScoreMatch) {
      // A subnet's insider score: the insider-signals reads, scored, so the
      // request spends the caller's data budget before any store is touched.
      const limited = await dataRouteRateLimit(
        request,
        env,
        ctx,
        "subnet-insider-score",
      );
      if (limited) return limited;
      return handleSubnetInsiderScore(
        request,
        env,
        Number(insiderScoreMatch[1]),
      );
    }
    const insiderScoreHistoryMatch =
      SUBNET_INSIDER_SCORE_HISTORY_PATH_PATTERN.exec(resolved.url.pathname);
    if (insiderScoreHistoryMatch) {
      // A subnet's insider score by day: the daily lane's rows, replayed. A
      // read of the app schema, so it spends the caller's data budget first.
      const limited = await dataRouteRateLimit(
        request,
        env,
        ctx,
        "subnet-insider-score-history",
      );
      if (limited) return limited;
      return handleSubnetInsiderScoreHistory(
        request,
        env,
        Number(insiderScoreHistoryMatch[1]),
        resolved.url,
      );
    }
    const insiderSignalsMatch = SUBNET_INSIDER_SIGNALS_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (insiderSignalsMatch) {
      // A subnet's insider signals: bounded reads of the state schema and
      // the chain core, so the request spends the caller's data budget
      // before any store is touched.
      const limited = await dataRouteRateLimit(
        request,
        env,
        ctx,
        "subnet-insider-signals",
      );
      if (limited) return limited;
      return handleSubnetInsiderSignals(
        request,
        env,
        Number(insiderSignalsMatch[1]),
      );
    }
    const servicesMatch = SUBNET_SERVICES_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (servicesMatch) {
      // #13164: one subnet's on-chain service-URL registry, through the
      // native services store seam.
      return handleSubnetServices(request, env, Number(servicesMatch[1]));
    }
    const swapMatch = SUBNET_SWAP_PATH_PATTERN.exec(resolved.url.pathname);
    if (swapMatch) {
      // #13165: one subnet's current balancer-based Swap state -- one bounded
      // read through the native swap store seam, dispatched directly like the
      // sibling gamma card (no edge-cache wrapper).
      return handleSubnetSwap(request, env, Number(swapMatch[1]));
    }
    const alphaAssetsMatch = SUBNET_ALPHA_ASSETS_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (alphaAssetsMatch) {
      // #13165: one subnet's current AlphaAssets accounting, through the
      // native alpha-assets store seam.
      return handleSubnetAlphaAssets(request, env, Number(alphaAssetsMatch[1]));
    }
    const subnetCollateralMatch = SUBNET_COLLATERAL_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (subnetCollateralMatch) {
      // Every lock on the subnet is counted and summed for each request,
      // so the caller's data budget is spent first.
      const limited = await dataRouteRateLimit(
        request,
        env,
        ctx,
        "subnet-collateral",
      );
      if (limited) return limited;
      return handleSubnetCollateral(
        request,
        env,
        Number(subnetCollateralMatch[1]),
      );
    }
    const subnetWeightCommitsMatch = SUBNET_WEIGHT_COMMITS_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (subnetWeightCommitsMatch) {
      // Every commit the subnet holds is opened and counted for each request,
      // so the caller's data budget is spent first.
      const limited = await dataRouteRateLimit(
        request,
        env,
        ctx,
        "subnet-weight-commits",
      );
      if (limited) return limited;
      return handleSubnetWeightCommits(
        request,
        env,
        Number(subnetWeightCommitsMatch[1]),
      );
    }
    const limitOrdersMatch = SUBNET_LIMIT_ORDERS_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (limitOrdersMatch) {
      // #13165: one subnet's LimitOrders order book, through the native
      // limit-orders store seam. Its read walks the subnet's executions, so
      // it spends the caller's data budget first, as the account routes do.
      const limited = await dataRouteRateLimit(
        request,
        env,
        ctx,
        "subnet-limit-orders",
      );
      if (limited) return limited;
      return handleSubnetLimitOrders(request, env, Number(limitOrdersMatch[1]));
    }
    const servingMatch = SUBNET_SERVING_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (servingMatch) {
      // Axon-serving announcement activity summed live from account_events over the window —
      // deterministic per request, edge-cache like the sibling stake-flow route.
      return withEdgeCache(
        request,
        ctx,
        env,
        "subnet-serving",
        () =>
          handleSubnetServing(
            request,
            env,
            Number(servingMatch[1]),
            resolved.url,
          ),
        canonicalSubnetServingCachePath(resolved.url),
      );
    }
    const prometheusMatch = SUBNET_PROMETHEUS_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (prometheusMatch) {
      // Prometheus-endpoint serving activity summed live from account_events over the window —
      // deterministic per request, edge-cache like the sibling serving route.
      return withEdgeCache(
        request,
        ctx,
        env,
        "subnet-prometheus",
        () =>
          handleSubnetPrometheus(
            request,
            env,
            Number(prometheusMatch[1]),
            resolved.url,
          ),
        canonicalSubnetPrometheusCachePath(resolved.url),
      );
    }
    const stakeMovesMatch = SUBNET_STAKE_MOVES_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (stakeMovesMatch) {
      // Stake-movement activity summed live from account_events over the window —
      // deterministic per request, edge-cache like the sibling stake-flow route.
      return withEdgeCache(
        request,
        ctx,
        env,
        "subnet-stake-moves",
        () =>
          handleSubnetStakeMoves(
            request,
            env,
            Number(stakeMovesMatch[1]),
            resolved.url,
          ),
        canonicalSubnetStakeMovesCachePath(resolved.url),
      );
    }
    const stakeTransfersMatch = SUBNET_STAKE_TRANSFERS_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (stakeTransfersMatch) {
      // Stake-transfer activity summed live from account_events over the window —
      // deterministic per request, edge-cache like the sibling stake-moves route.
      return withEdgeCache(
        request,
        ctx,
        env,
        "subnet-stake-transfers",
        () =>
          handleSubnetStakeTransfers(
            request,
            env,
            Number(stakeTransfersMatch[1]),
            resolved.url,
          ),
        canonicalSubnetStakeTransfersCachePath(resolved.url),
      );
    }
    const registrationsMatch = SUBNET_REGISTRATIONS_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (registrationsMatch) {
      // Neuron-registration activity summed live from account_events over the window —
      // deterministic per request, edge-cache like the sibling stake-flow route.
      return withEdgeCache(
        request,
        ctx,
        env,
        "subnet-registrations",
        () =>
          handleSubnetRegistrations(
            request,
            env,
            Number(registrationsMatch[1]),
            resolved.url,
          ),
        canonicalSubnetRegistrationsCachePath(resolved.url),
      );
    }
    const axonRemovalsMatch = SUBNET_AXON_REMOVALS_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (axonRemovalsMatch) {
      // Axon-removal activity summed live from account_events over the window —
      // deterministic per request, edge-cache like the sibling stake-flow route.
      return withEdgeCache(
        request,
        ctx,
        env,
        "subnet-axon-removals",
        () =>
          handleSubnetAxonRemovals(
            request,
            env,
            Number(axonRemovalsMatch[1]),
            resolved.url,
          ),
        canonicalSubnetAxonRemovalsCachePath(resolved.url),
      );
    }
    const deregistrationsMatch = SUBNET_DEREGISTRATIONS_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (deregistrationsMatch) {
      // Neuron-deregistration activity summed live from account_events over the window —
      // deterministic per request, edge-cache like the sibling stake-flow route.
      return withEdgeCache(
        request,
        ctx,
        env,
        "subnet-deregistrations",
        () =>
          handleSubnetDeregistrations(
            request,
            env,
            Number(deregistrationsMatch[1]),
            resolved.url,
          ),
        canonicalSubnetDeregistrationsCachePath(resolved.url),
      );
    }
    // Per-UID emission yield distribution over the current neurons snapshot — computed
    // live from the neurons store, like the sibling metagraph route. Edge-cache
    // busts on the shared health-cron stamp like every sibling Postgres-tier route.
    const yieldMatch = SUBNET_YIELD_PATH_PATTERN.exec(resolved.url.pathname);
    if (yieldMatch) {
      return withEdgeCache(
        request,
        ctx,
        env,
        "subnet-yield",
        () =>
          handleSubnetYield(request, env, Number(yieldMatch[1]), resolved.url),
        canonicalSubnetYieldCachePath(resolved.url, request),
      );
    }
    // Reward-distribution + score-spread over the current neurons snapshot —
    // per-UID read of the neurons tier, edge-cache busts on the shared health-cron
    // stamp like every sibling Postgres-tier route (like /concentration above).
    const performanceMatch = SUBNET_PERFORMANCE_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (performanceMatch) {
      return withEdgeCache(request, ctx, env, "subnet-performance", () =>
        handleSubnetPerformance(request, env, Number(performanceMatch[1])),
      );
    }
    // Stake sitting on a currently-zero-dividends hotkey (#6789) — per-UID
    // read of the neurons tier, edge-cache busts on the shared health-cron
    // stamp like every sibling Postgres-tier route (like /concentration
    // and /performance above).
    const idleStakeMatch = SUBNET_IDLE_STAKE_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (idleStakeMatch) {
      return withEdgeCache(request, ctx, env, "subnet-idle-stake", () =>
        handleSubnetIdleStake(request, env, Number(idleStakeMatch[1])),
      );
    }
    // Per-UID metagraph (#1304/#1305): computed live from the neurons store.
    const neuronHistoryMatch = SUBNET_NEURON_HISTORY_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (neuronHistoryMatch) {
      return handleNeuronHistory(
        request,
        env,
        Number(neuronHistoryMatch[1]),
        Number(neuronHistoryMatch[2]),
        resolved.url,
      );
    }
    // #9402: the registration-cost series. Deliberately NOT in
    // dispatchLiveChainRoute despite being burn-related -- that dispatcher serves
    // the network-prefixed forms, and subnet_burn_history has no network column, so
    // a testnet-prefixed request there would serve MAINNET prices as testnet's. It
    // is declared mainnet-only instead, which is the mechanism for exactly this.
    const burnHistoryMatch = SUBNET_BURN_HISTORY_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (burnHistoryMatch) {
      const limited = await dataRouteRateLimit(
        request,
        env,
        ctx,
        "subnet-burn-history",
      );
      if (limited) return limited;
      return withEdgeCache(
        request,
        ctx,
        env,
        "subnet-burn-history",
        (cacheRequest) =>
          handleSubnetBurnHistory(
            cacheRequest,
            env,
            Number(burnHistoryMatch[1]),
            resolved.url,
          ),
      );
    }
    // #9557: the per-subnet holder leaderboard. Mainnet-only for the same reason
    // as the burn series above -- neither source table has a network column --
    // so it is dispatched here rather than through dispatchLiveChainRoute.
    const holdersMatch = SUBNET_HOLDERS_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (holdersMatch) {
      return handleSubnetHolders(
        request,
        env,
        Number(holdersMatch[1]),
        resolved.url,
      );
    }
    // #9612: the surface audit trail. Mainnet-only for the registry's own
    // reason -- surface_history is written by the registry sync, which is
    // mainnet's.
    const surfaceHistoryMatch = SUBNET_SURFACE_HISTORY_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (surfaceHistoryMatch) {
      return handleSubnetSurfaceHistory(
        request,
        env,
        Number(surfaceHistoryMatch[1]),
        resolved.url,
      );
    }
    // #9625: the pipeline series. Mainnet-only because subnet_snapshots carries
    // no network dimension -- see MAINNET_ONLY_ROUTE_PATHS.
    const pipelineHistoryMatch = SUBNET_PIPELINE_HISTORY_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (pipelineHistoryMatch) {
      return handleSubnetPipelineHistory(
        request,
        env,
        Number(pipelineHistoryMatch[1]),
        resolved.url,
      );
    }
    // #10296: the deregistration-rank series. Mainnet-only for the same reason
    // -- subnet_deregistration_daily carries no network dimension.
    const deregistrationHistoryMatch =
      SUBNET_DEREGISTRATION_HISTORY_PATH_PATTERN.exec(resolved.url.pathname);
    if (deregistrationHistoryMatch) {
      return handleSubnetDeregistrationHistory(
        request,
        env,
        Number(deregistrationHistoryMatch[1]),
        resolved.url,
      );
    }
    const subnetHistoryMatch = SUBNET_HISTORY_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (subnetHistoryMatch) {
      // GROUP BY daily aggregation, deterministic per cron snapshot — edge-cache
      // on last_run_at like the sibling analytics routes (pathname carries the
      // netuid, search carries ?window). Cheap single-row lookups stay uncached.
      return withEdgeCache(
        request,
        ctx,
        env,
        "subnet-history",
        () =>
          handleSubnetHistory(
            request,
            env,
            Number(subnetHistoryMatch[1]),
            resolved.url,
          ),
        canonicalSubnetHistoryCachePath(resolved.url),
      );
    }
    const subnetIdentityHistoryMatch =
      SUBNET_IDENTITY_HISTORY_PATH_PATTERN.exec(resolved.url.pathname);
    if (subnetIdentityHistoryMatch) {
      return handleSubnetIdentityHistory(
        request,
        env,
        Number(subnetIdentityHistoryMatch[1]),
        resolved.url,
      );
    }
    const metagraphMatch = SUBNET_METAGRAPH_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (metagraphMatch) {
      // Full per-subnet metagraph (range read over the neurons tier) — edge-cache
      // busts on the shared health-cron stamp like every sibling Postgres-tier
      // route; ?validator_permit rides the search into the key.
      return withEdgeCache(
        request,
        ctx,
        env,
        "subnet-metagraph",
        (cacheRequest) =>
          handleSubnetMetagraph(
            cacheRequest,
            env,
            Number(metagraphMatch[1]),
            resolved.url,
          ),
        canonicalSubnetMetagraphCachePath(resolved.url, request),
      );
    }
    const neuronMatch = SUBNET_NEURON_PATH_PATTERN.exec(resolved.url.pathname);
    if (neuronMatch) {
      return handleNeuron(
        request,
        env,
        Number(neuronMatch[1]),
        Number(neuronMatch[2]),
        resolved.url,
      );
    }
    const hyperparamsHistoryMatch =
      SUBNET_HYPERPARAMS_HISTORY_PATH_PATTERN.exec(resolved.url.pathname);
    if (hyperparamsHistoryMatch) {
      // Append-only timeline, same cost class as handleSubnetIdentityHistory —
      // dispatch directly, no edge-cache wrapper.
      return handleSubnetHyperparamsHistory(
        request,
        env,
        Number(hyperparamsHistoryMatch[1]),
        resolved.url,
      );
    }
    const lifecycleMatch = SUBNET_LIFECYCLE_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (lifecycleMatch) {
      // A handful of rows per subnet per lifetime -- the cheapest read in this
      // family. Dispatch directly, no edge-cache wrapper, like the histories.
      return handleSubnetLifecycle(
        request,
        env,
        Number(lifecycleMatch[1]),
        resolved.url,
      );
    }
    const hyperparamsMatch = SUBNET_HYPERPARAMS_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (hyperparamsMatch) {
      // Single PK-by-netuid D1 lookup, same cost class as handleNeuron —
      // dispatch directly, no edge-cache wrapper.
      return handleSubnetHyperparams(request, env, Number(hyperparamsMatch[1]));
    }
    const validatorsMatch = SUBNET_VALIDATORS_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (validatorsMatch) {
      // Validator slice of the metagraph — edge-cache busts on the shared
      // health-cron stamp like every sibling Postgres-tier route.
      return withEdgeCache(
        request,
        ctx,
        env,
        "subnet-validators",
        () =>
          handleSubnetValidators(
            request,
            env,
            Number(validatorsMatch[1]),
            resolved.url,
          ),
        canonicalSubnetValidatorsCachePath(resolved.url, request),
      );
    }
    // Per-subnet event summary: compact windowed account_events aggregates with
    // a small evidence slice, sibling to the raw /events feed.
    const subnetEventSummaryMatch = SUBNET_EVENT_SUMMARY_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (subnetEventSummaryMatch) {
      return withEdgeCache(request, ctx, env, "subnet-event-summary", () =>
        handleSubnetEventSummary(
          request,
          env,
          Number(subnetEventSummaryMatch[1]),
          resolved.url,
        ),
      );
    }
    // Per-subnet chain-event stream (#1345): account_events filtered by netuid.
    // Live + continuously appended, so served direct (no edge cache) like the
    // account-events route — envelopeResponse's ETag + "short" cache govern it.
    const subnetEventsMatch = SUBNET_EVENTS_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (subnetEventsMatch) {
      return handleSubnetEvents(
        request,
        env,
        Number(subnetEventsMatch[1]),
        resolved.url,
      );
    }
    // One checksum guard for every stored-data account route below (#10036).
    // The four live-chain ones (balance/root-claim/children/parents) already
    // reject a bad address in their handlers before spending an RPC call, and
    // dispatchLiveChainRoute runs above, so they never reach this. Everything
    // below reads a STORED address and used to answer a bad-checksum address
    // with a confident empty result — the exact output a one-character typo
    // produces, and indistinguishable from "this account holds nothing". The
    // guard sits here, once, rather than in 21 handlers: an account route
    // added tomorrow inherits it instead of having to remember it.
    //
    // Only ADDRESS-SHAPED segments reach this. An unshaped one matches no
    // account route and keeps 404ing at the router, which is the honest answer
    // for a path that identifies nothing.
    const accountSs58Match = ACCOUNT_SS58_SEGMENT_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (accountSs58Match && !isFinneySs58Address(accountSs58Match[1])) {
      return errorResponse(
        "invalid_ss58",
        "ss58 address must be a valid finney SS58 account address.",
        400,
      );
    }
    // ...and one rate-limit gate for the same 25 routes (#11017), placed here
    // for the reason stated above: the family is dispatched from this one
    // function, so a single call covers every member and an account route added
    // tomorrow inherits the ceiling instead of having to remember it.
    //
    // AFTER the checksum guard on purpose. A malformed address is a 400 that
    // costs nothing to determine, and spending a caller's budget to tell them
    // they typed their own address wrong would make the limiter punish the one
    // mistake it has no reason to.
    //
    // Deliberately scoped to the ADDRESS-SHAPED routes. The collection routes
    // (`/api/v1/accounts`, `/api/v1/accounts/top-holders`) are bounded list
    // reads over a fixed key space -- the same reasoning that leaves `/blocks`
    // and `/extrinsics` ungated above -- and gating them would spend the
    // limiter's budget on the part of the family that behaves.
    if (accountSs58Match) {
      const limited = await dataRouteRateLimit(request, env, ctx, "account");
      if (limited) return limited;
    }
    const accountAutostakeMatch = ACCOUNT_AUTOSTAKE_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (accountAutostakeMatch) {
      // One account's autostake card: its state.storage_values entries
      // through the native store seam and at most 100 events. Dispatched
      // BELOW the checksum guard and the account gate above, so a malformed
      // address is a free 400 and a spent budget is a 429 before any read.
      return handleAccountAutostake(request, env, accountAutostakeMatch[1]);
    }
    const accountBalanceHistoryMatch =
      ACCOUNT_BALANCE_HISTORY_PATH_PATTERN.exec(resolved.url.pathname);
    if (accountBalanceHistoryMatch) {
      // One account's balance by UTC day from the state schema's balance
      // days. Dispatched BELOW the checksum guard and the account gate above,
      // so a malformed address is a free 400 and a spent budget is a 429
      // before any read.
      return handleAccountBalanceHistory(
        request,
        env,
        accountBalanceHistoryMatch[1],
        resolved.url,
      );
    }
    const accountPerformanceMatch = ACCOUNT_PERFORMANCE_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (accountPerformanceMatch) {
      // Below the checksum guard and the account gate, as the balance history.
      return handleAccountPerformance(
        request,
        env,
        accountPerformanceMatch[1],
        resolved.url,
      );
    }
    // Account entity routes (#1347): computed live from the account_events +
    // neurons store tiers. More-specific paths first (each pattern is anchored).
    const accountHistoryMatch = ACCOUNT_HISTORY_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (accountHistoryMatch) {
      return handleAccountHistory(
        request,
        env,
        accountHistoryMatch[1],
        resolved.url,
      );
    }
    const accountEntitiesMatch = ACCOUNT_ENTITIES_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (accountEntitiesMatch) {
      return handleAccountEntities(request, env, accountEntitiesMatch[1]);
    }
    const accountEventsMatch = ACCOUNT_EVENTS_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (accountEventsMatch) {
      return handleAccountEvents(
        request,
        env,
        accountEventsMatch[1],
        resolved.url,
      );
    }
    const accountSubnetsMatch = ACCOUNT_SUBNETS_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (accountSubnetsMatch) {
      return handleAccountSubnets(request, env, accountSubnetsMatch[1]);
    }
    const accountPortfolioMatch = ACCOUNT_PORTFOLIO_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (accountPortfolioMatch) {
      return handleAccountPortfolio(request, env, accountPortfolioMatch[1]);
    }
    // Nominator-side (coldkey) position reconstruction (#5233): the
    // counterpart to /portfolio above -- what this account holds delegated
    // across every hotkey/subnet, computed live from nominator_positions.
    const accountPositionsMatch = ACCOUNT_POSITIONS_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (accountPositionsMatch) {
      return handleAccountPositions(request, env, accountPositionsMatch[1]);
    }
    // Per-account, per-subnet position history (#4329/6.2): computed live from
    // the account_position_daily rollup tier.
    const accountPositionHistoryMatch =
      ACCOUNT_SUBNET_POSITION_HISTORY_PATH_PATTERN.exec(resolved.url.pathname);
    if (accountPositionHistoryMatch) {
      return handleAccountPositionHistory(
        request,
        env,
        accountPositionHistoryMatch[1],
        Number(accountPositionHistoryMatch[2]),
        resolved.url,
      );
    }
    // Personal chain identity (epic #4301/5.4): latest-only + diff-tracking
    // history, mirroring the subnet identity/identity-history route shape.
    const accountIdentityHistoryMatch =
      ACCOUNT_IDENTITY_HISTORY_PATH_PATTERN.exec(resolved.url.pathname);
    if (accountIdentityHistoryMatch) {
      return handleAccountIdentityHistory(
        request,
        env,
        accountIdentityHistoryMatch[1],
        resolved.url,
      );
    }
    const accountIdentityMatch = ACCOUNT_IDENTITY_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (accountIdentityMatch) {
      return handleAccountIdentity(request, env, accountIdentityMatch[1]);
    }
    const accountExtrinsicsMatch = ACCOUNT_EXTRINSICS_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (accountExtrinsicsMatch) {
      return handleAccountExtrinsics(
        request,
        env,
        accountExtrinsicsMatch[1],
        resolved.url,
      );
    }
    const accountTransfersMatch = ACCOUNT_TRANSFERS_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (accountTransfersMatch) {
      return handleAccountTransfers(
        request,
        env,
        accountTransfersMatch[1],
        resolved.url,
      );
    }
    const accountCounterpartiesMatch = ACCOUNT_COUNTERPARTIES_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (accountCounterpartiesMatch) {
      return handleAccountCounterparties(
        request,
        env,
        accountCounterpartiesMatch[1],
        resolved.url,
      );
    }
    const accountFundingMatch = ACCOUNT_FUNDING_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (accountFundingMatch) {
      // The checksum guard and the account gate above have already refused a
      // malformed address and spent the caller's data budget.
      return handleAccountFunding(request, env, accountFundingMatch[1]);
    }
    const accountStakeFlowMatch = ACCOUNT_STAKE_FLOW_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (accountStakeFlowMatch) {
      return handleAccountStakeFlow(
        request,
        env,
        accountStakeFlowMatch[1],
        resolved.url,
      );
    }
    const accountStakeMovesMatch = ACCOUNT_STAKE_MOVES_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (accountStakeMovesMatch) {
      return handleAccountStakeMoves(
        request,
        env,
        accountStakeMovesMatch[1],
        resolved.url,
      );
    }
    const accountWeightSettersMatch = ACCOUNT_WEIGHT_SETTERS_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (accountWeightSettersMatch) {
      return handleAccountWeightSetters(
        request,
        env,
        accountWeightSettersMatch[1],
        resolved.url,
      );
    }
    const accountRegistrationsMatch = ACCOUNT_REGISTRATIONS_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (accountRegistrationsMatch) {
      return handleAccountRegistrations(
        request,
        env,
        accountRegistrationsMatch[1],
        resolved.url,
      );
    }
    const accountServingMatch = ACCOUNT_SERVING_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (accountServingMatch) {
      return handleAccountServing(
        request,
        env,
        accountServingMatch[1],
        resolved.url,
      );
    }
    const accountDeregistrationsMatch =
      ACCOUNT_DEREGISTRATIONS_PATH_PATTERN.exec(resolved.url.pathname);
    if (accountDeregistrationsMatch) {
      return handleAccountDeregistrations(
        request,
        env,
        accountDeregistrationsMatch[1],
        resolved.url,
      );
    }
    const accountPrometheusMatch = ACCOUNT_PROMETHEUS_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (accountPrometheusMatch) {
      return handleAccountPrometheus(
        request,
        env,
        accountPrometheusMatch[1],
        resolved.url,
      );
    }
    const accountAxonRemovalsMatch = ACCOUNT_AXON_REMOVALS_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (accountAxonRemovalsMatch) {
      return handleAccountAxonRemovals(
        request,
        env,
        accountAxonRemovalsMatch[1],
        resolved.url,
      );
    }
    const accountMatch = ACCOUNT_PATH_PATTERN.exec(resolved.url.pathname);
    if (accountMatch) {
      return handleAccount(request, env, accountMatch[1]);
    }
    // Block-explorer routes (#1345), dispatched from the table shared with the
    // /{network}/-prefixed path (#8700) so the two cannot drift. On the bare
    // path this resolves to mainnet, exactly as before.
    const chainHistoryResponse = await dispatchChainHistoryRoute(
      request,
      env,
      resolved.url,
      ctx,
    );
    if (chainHistoryResponse) return chainHistoryResponse;
    if (SUDO_CALLS_PATH_PATTERN.test(resolved.url.pathname)) {
      return handleSudo(request, env, resolved.url);
    }
    if (GOVERNANCE_CONFIG_CHANGES_PATH_PATTERN.test(resolved.url.pathname)) {
      return handleGovernanceConfigChanges(request, env, resolved.url);
    }
    if (RUNTIME_VERSIONS_PATH_PATTERN.test(resolved.url.pathname)) {
      const cacheRequest =
        request.method === "HEAD"
          ? new Request(request, { method: "GET" })
          : request;
      const response = await withEdgeCache(
        cacheRequest,
        ctx,
        env,
        "runtime-versions",
        () => handleRuntime(cacheRequest, env, resolved.url),
      );
      return request.method === "HEAD"
        ? new Response(null, {
            status: response.status,
            headers: response.headers,
          })
        : response;
    }
    const runtimeVersionMatch = RUNTIME_VERSION_PATH_PATTERN.exec(
      resolved.url.pathname,
    );
    if (runtimeVersionMatch) {
      // Each answer reads the whole timeline, and the caller picks the number:
      // the cache alone would let a walk of unused numbers read it every time.
      const limited = await dataRouteRateLimit(
        request,
        env,
        ctx,
        "runtime-version",
      );
      if (limited) return limited;
      const specVersion = Number(runtimeVersionMatch[1]);
      return withEdgeCache(
        request,
        ctx,
        env,
        "runtime-version",
        (cacheRequest) => handleRuntimeVersion(cacheRequest, env, specVersion),
        // One entry for a version however it was zero-padded.
        `/api/v1/runtime/${specVersion}`,
      );
    }
    if (resolved.url.pathname === "/api/v1/incidents") {
      return withEdgeCache(request, ctx, env, "global-incidents", () =>
        handleGlobalIncidents(request, env, resolved.url),
      );
    }
    // The projection-backed chain routes (#9412), dispatched from the table
    // shared with the /{network}/-prefixed path so the two cannot drift. On the
    // bare path this resolves to mainnet, exactly as before.
    const projectionResponse = await dispatchProjectionRoute(
      request,
      env,
      resolved.url,
      ctx,
    );
    if (projectionResponse) return projectionResponse;
    if (resolved.url.pathname === "/api/v1/chain/axon-removals") {
      return handleChainAxonRemovals(request, env, resolved.url, ctx);
    }
    // GET /api/v1/chain/concentration: network-wide neurons aggregate — edge-cache
    // busts on the shared health-cron stamp like every sibling Postgres-tier route
    // (like the per-subnet concentration route, but network-scoped).
    if (resolved.url.pathname === "/api/v1/chain/concentration") {
      return withEdgeCache(request, ctx, env, "chain-concentration", () =>
        handleChainConcentration(request, env),
      );
    }
    // GET /api/v1/chain/concentration/subnets (#9717): the same neurons read as
    // the aggregate above, kept grouped by netuid so every subnet is ranked by
    // how widely one lens of its distribution is spread. Query-varying, so the
    // edge-cache key carries the parameters — a lens=stake response must not be
    // served to a caller who asked for lens=emission.
    if (resolved.url.pathname === "/api/v1/chain/concentration/subnets") {
      return withEdgeCache(
        request,
        ctx,
        env,
        [
          "chain-concentration-subnets",
          routeText(resolved.url, "lens") ?? "",
          routeText(resolved.url, "sort") ?? "",
          routeText(resolved.url, "order") ?? "",
          routeQuery(resolved.url).limit ?? "",
        ].join(":"),
        () => handleChainConcentrationSubnets(request, env, resolved.url),
      );
    }
    // GET /api/v1/chain/performance: network-wide reward-distribution & score-spread
    // aggregate — edge-cache busts on the shared health-cron stamp like every
    // sibling Postgres-tier route (like chain/concentration, but the reward-flow lens).
    if (resolved.url.pathname === "/api/v1/chain/performance") {
      return withEdgeCache(request, ctx, env, "chain-performance", () =>
        handleChainPerformance(request, env),
      );
    }
    // GET /api/v1/chain/idle-stake (#6789): network-wide idle-stake rollup —
    // edge-cache busts on the shared health-cron stamp like every sibling
    // Postgres-tier route (like chain/performance, but the idle-delegation lens).
    if (resolved.url.pathname === "/api/v1/chain/idle-stake") {
      return withEdgeCache(request, ctx, env, "chain-idle-stake", () =>
        handleChainIdleStake(request, env),
      );
    }
    // GET /api/v1/chain/identity-history: network-wide recent subnet-identity-change
    // feed across ALL subnets (newest first); ?limit rides the canonical cache
    // path so a bare request and an explicit-default request share one slot
    // (like chain/performance but a capped feed, not a per-subnet aggregate).
    // Edge-cache busts on the shared health-cron stamp like every sibling
    // Postgres-tier route — its own bespoke observed_at stamp was retired
    // alongside the store read it existed to bust on (D1 fully eliminated,
    // 2026-07-16).
    if (resolved.url.pathname === "/api/v1/chain/identity-history") {
      return withEdgeCache(
        request,
        ctx,
        env,
        "chain-identity-history",
        () => handleChainIdentityHistory(request, env, resolved.url),
        canonicalChainIdentityHistoryCachePath(resolved.url),
      );
    }
    // GET /api/v1/self-health (#8318): our OWN uptime. Edge-cached like every
    // sibling Postgres-tier route; the 60s poller cadence is far tighter than
    // the cache window, so a reader always sees a recent-but-cheap answer.
    if (resolved.url.pathname === "/api/v1/self-health") {
      return withEdgeCache(request, ctx, env, "self-health", () =>
        handleSelfHealth(request, env, ctx),
      );
    }
    // GET /api/v1/chain/yield: network-wide emission-yield (return rate) aggregate
    // — edge-cache busts on the shared health-cron stamp like every sibling
    // Postgres-tier route (like chain/performance, but the emission/stake return-rate lens).
    if (resolved.url.pathname === "/api/v1/chain/yield") {
      return withEdgeCache(request, ctx, env, "chain-yield", () =>
        handleChainYield(request, env),
      );
    }
    // GET /api/v1/chain/turnover: network-wide validator-set churn across all subnets,
    // neuron_daily-derived — edge-cache keyed on the resolved window/limit and busted on
    // the shared health-cron stamp like every sibling Postgres-tier route (like
    // chain/concentration + chain/performance).
    if (resolved.url.pathname === "/api/v1/chain/turnover") {
      return withEdgeCache(
        request,
        ctx,
        env,
        "chain-turnover",
        () => handleChainTurnover(request, env, resolved.url),
        canonicalChainTurnoverCachePath(resolved.url, request),
      );
    }
    // Network-wide economics time series (#1307): deterministic per cron snapshot
    // (GROUP-BY-day over subnet_snapshots) — edge-cache on last_run_at like the
    // sibling history/trajectory routes; ?window rides the search into the key.
    // #8744. Short-cached like its economics-tier sibling; the body is a pure
    // function of (economics blob, contract version), and the blob's own
    // chain_state block is what makes a stale response detectable.
    if (resolved.url.pathname === "/api/v1/chain/emission-pipeline") {
      return handleEmissionPipeline(request, env, resolved.url);
    }
    // #10285. Same economics blob, same short cache, same reason: the body is
    // a pure function of (blob, contract version) and the blob's own
    // chain_state block makes a stale response detectable.
    if (resolved.url.pathname === "/api/v1/chain/deregistration-ranking") {
      return handleDeregistrationRanking(request, env, resolved.url);
    }
    // Same economics blob, same short cache: the body is a pure function of
    // the capture, whose own block makes a stale response detectable.
    if (resolved.url.pathname === "/api/v1/chain/tokenomics") {
      return handleChainTokenomics(request, env);
    }
    if (resolved.url.pathname === "/api/v1/economics/trends") {
      return withEdgeCache(
        request,
        ctx,
        env,
        "economics-trends",
        // ctx forwarded for the same reason as the trajectory route above.
        () => handleEconomicsTrends(request, env, resolved.url, ctx),
        canonicalEconomicsTrendsCachePath(resolved.url, request),
      );
    }
    return handleApiRequest(request, env, resolved.url, DEFAULT_NETWORK, ctx);
  }

  if (BADGE_SVG_PATTERN.test(url.pathname)) {
    return handleBadgeSvgRequest(request, env, url);
  }

  if (
    url.pathname.startsWith("/metagraph/") &&
    url.pathname.endsWith(".json")
  ) {
    return handleRawArtifactRequest(request, env, url);
  }

  if (env.ASSETS?.fetch) {
    return env.ASSETS.fetch(request);
  }

  return errorResponse(
    "not_found",
    "No static asset binding is configured for this route.",
    404,
  );
}

// Dynamic routes backed by mainnet-only D1/AI/curated data — not partitioned per
// network, so they 404 under a /{network}/ prefix rather than silently serving
// mainnet data. Mirrors the special-cased branches in handleRequest.
// Exported (#8698) so the contract's `mainnet_only` annotation can be PROVEN
// against the router's real behaviour instead of restated. tests/
// network-addressing.test.ts asserts every API_ROUTES entry's flag equals this
// predicate's verdict, so adding a route here without annotating it fails CI.
//
// What is NOT here any more (#8700): the live chain-storage routes. They were
// listed as "mainnet-only by construction" because each module hardcoded the
// finney URL — construction we controlled, and changed. Their storage keys are
// twox128 hashes of pallet+item names, so they are chain-agnostic, and testnet
// runs the same runtime (spec 441, same 28 pallets, same declared defaults).
// They now resolve their endpoint through rpcUrlForNetwork() and are served on
// every network with chain state. The remaining entries are mainnet-only
// because of the DATA behind them (store tiers, curated registry, AI indexes),
// which is a real constraint rather than a hardcoded constant.
/**
 * Routes whose data is the CURATED REGISTRY or metagraphed's own build, both of
 * which exist for mainnet and have no testnet counterpart (#9754).
 *
 * These already 404 on every non-default network. What changes here is WHY.
 * Before this they fell through to an artifact read and the absent testnet
 * artifact produced `artifact_not_found` -- an incident code, meaning "something
 * that should exist is missing". The right answer is the same 404 the rest of
 * this predicate produces: `not_found`, naming mainnet, because nothing is
 * missing. There is no testnet curation and there never was.
 *
 * Measured 2026-08-07 before declaring any of them: all 65 templates return 404
 * on `/api/v1/testnet/...`, including the parameterised ones probed with real
 * ids rather than placeholders. Declaring a route that served would break it,
 * so the list is proven rather than reasoned.
 *
 * THE POINT IS THE SIGNAL. With 65 routes returning `artifact_not_found` by
 * design, that code meant nothing on testnet and a real missing artifact was
 * indistinguishable from a contract decision. Emptied of these, it means what
 * it says again -- and tests/network-addressing.test.ts fails any future route
 * that is neither declared here nor actually served, so it stays empty.
 */
const REGISTRY_ONLY_API_PATHS = new Set([
  // The API index and the contract documents. They describe the mainnet
  // registry's shape and its build, not a chain. `/api/v1/networks` is
  // deliberately NOT here -- it is the one route that must answer on every
  // network, because it is how a caller learns what the rest of this set does.
  "/api/v1",
  "/api/v1/openapi.json",
  "/api/v1/build",
  "/api/v1/changelog",
  "/api/v1/contracts",
  "/api/v1/schemas",
  "/api/v1/freshness",
  "/api/v1/lineage",
  "/api/v1/coverage-depth",
  "/api/v1/registry/summary",
  // The curated registry itself: surfaces, the profiles written over them, and
  // the operational records probed from them. Every one is built from curation
  // work done against mainnet subnets.
  "/api/v1/surfaces",
  "/api/v1/profiles",
  "/api/v1/endpoints",
  "/api/v1/endpoint-pools",
  "/api/v1/endpoint-incidents",
  "/api/v1/providers",
  "/api/v1/evidence",
  "/api/v1/gaps",
  "/api/v1/curation",
  "/api/v1/candidates",
  "/api/v1/fixtures",
  "/api/v1/source-snapshots",
  "/api/v1/source-health",
  "/api/v1/rpc/endpoints",
  "/api/v1/rpc/pools",
  // The review queues over that curation.
  "/api/v1/review/adapter-candidates",
  "/api/v1/review/enrichment-evidence",
  "/api/v1/review/enrichment-queue",
  "/api/v1/review/enrichment-targets",
  // #11227: the sweep reads REGISTRY surfaces, and the registry is mainnet's.
  "/api/v1/review/attribution-candidates",
  "/api/v1/review/gaps",
  "/api/v1/review/profile-completeness",
  // The indexes and agent-facing views built over the registry. Same reason as
  // /api/v1/ask and /api/v1/search/semantic, which were already declared.
  "/api/v1/search",
  "/api/v1/search-index",
  "/api/v1/agent-catalog",
  "/api/v1/agent-resources",
  // D1 hot-tier reads with no network column, so a testnet-addressed request
  // would be served MAINNET rows. Same posture as /api/v1/chain/holders.
  "/api/v1/accounts/top-holders",
  // state.balances is finney's, and carries no network dimension.
  "/api/v1/accounts/balances",
  "/api/v1/chain/emission-pipeline",
  "/api/v1/chain/deregistration-ranking",
  "/api/v1/chain/tokenomics",
  // #10447: composed from the curated per-subnet revenue SURFACES against
  // mainnet emission. The surfaces are registry records, which testnet has
  // none of, so a testnet-addressed request has no numerator to read.
  "/api/v1/chain/revenue-coverage",
]);

/** Per-subnet leaves with the same two reasons, matched under any netuid. */
const REGISTRY_ONLY_SUBNET_LEAVES = new Set([
  // Curated-registry leaves.
  "surfaces",
  "profile",
  "endpoints",
  "evidence",
  "gaps",
  "candidates",
  "overview",
  // D1/analytics leaves whose cross-subnet twins are already declared above:
  // /api/v1/chain/weights, /chain/weights/setters, /chain/serving,
  // /chain/prometheus and /chain/axon-removals all sit in this predicate
  // already, and these read the same network-less tables one netuid at a time.
  "weights",
  "weights/setters",
  "serving",
  "prometheus",
  "axon-removals",
  "registrations",
  "deregistrations",
  "conviction",
  "event-summary",
  "ownership-history",
  "hyperparameters/history",
  "lifecycle",
  "lease/history",
  "stake-moves",
  "stake-transfers",
  // The per-subnet half of /api/v1/chain/revenue-coverage, declared above for
  // the same reason: the numerator comes from registry surface records.
  "revenue",
  // #10488: the money map. Both read the ENTITY registry plus SubnetOwner --
  // registry-derived exactly like `revenue`, and testnet has no entity records
  // to attribute against, so an undeclared route would answer
  // artifact_not_found there for what is really a contract decision.
  "wallets",
  "owner-cut",
]);

/** Prefixes covering the registry's parameterised singletons. */
const REGISTRY_ONLY_PATH_PREFIXES = [
  "/api/v1/providers/",
  "/api/v1/adapters/",
  "/api/v1/fixtures/",
  "/api/v1/agent-catalog/",
  // The per-day uptime record, aggregated from probes of registry surfaces.
  "/api/v1/health/history/",
];

function isRegistryOnlyApiPath(pathname: string): boolean {
  if (REGISTRY_ONLY_API_PATHS.has(pathname)) return true;
  if (REGISTRY_ONLY_PATH_PREFIXES.some((p) => pathname.startsWith(p))) {
    return true;
  }
  // `/api/v1/surfaces/{id}/verify` reaches here rather than sitting in the
  // prefix list, because it was previously and explicitly declared NOT
  // mainnet-only on the grounds that it "probes a URL off the surface record,
  // which testnet has too". Measured, it does not: with a real surface id
  // (`bittensor-networks-docs`) it 404s on testnet, because there is no testnet
  // surface record to read the URL from.
  if (/^\/api\/v1\/surfaces\/[^/]+\/verify$/.test(pathname)) return true;
  const subnet = /^\/api\/v1\/subnets\/\d+\/(.+)$/.exec(pathname);
  return subnet !== null && REGISTRY_ONLY_SUBNET_LEAVES.has(subnet[1]);
}

export function isMainnetOnlyApiPath(pathname: string) {
  return (
    isRegistryOnlyApiPath(pathname) ||
    pathname === "/api/v1/events" ||
    pathname === "/api/v1/ask" ||
    pathname === "/api/v1/graphql" ||
    pathname === "/api/v1/search/semantic" ||
    pathname === "/api/v1/validators" ||
    pathname === "/api/v1/validators/operators" ||
    pathname === "/api/v1/accounts" ||
    pathname === "/api/v1/accounts/directory" ||
    VALIDATOR_DETAIL_PATH_PATTERN.test(pathname) ||
    VALIDATOR_NOMINATORS_PATH_PATTERN.test(pathname) ||
    VALIDATOR_HISTORY_PATH_PATTERN.test(pathname) ||
    // #13162: app.subnet_mechanisms carries no network dimension.
    SUBNET_MECHANISMS_PATH_PATTERN.test(pathname) ||
    // #13163: app.subnet_alpha_dividends / state.stake_locks carry no network
    // dimension.
    SUBNET_ALPHA_DIVIDENDS_PATH_PATTERN.test(pathname) ||
    // #9391: state.weights carries no network dimension.
    SUBNET_WEIGHT_SIMILARITY_PATH_PATTERN.test(pathname) ||
    // state.weights carries no network dimension.
    SUBNET_WEIGHT_MATRIX_PATH_PATTERN.test(pathname) ||
    ACCOUNT_LOCKS_PATH_PATTERN.test(pathname) ||
    // state.storage_values and the chain-detail event stream carry no network
    // dimension.
    ACCOUNT_AUTOSTAKE_PATH_PATTERN.test(pathname) ||
    // state.balance_days carries no network dimension.
    ACCOUNT_BALANCE_HISTORY_PATH_PATTERN.test(pathname) ||
    // state.stake_shares carries no network dimension either.
    ACCOUNT_PERFORMANCE_PATH_PATTERN.test(pathname) ||
    // The chain core holds finney's chain alone.
    pathname === EVM_TRANSACTIONS_PATH ||
    EVM_TRANSACTION_PATH_PATTERN.test(pathname) ||
    pathname === CHAIN_TRANSFERS_DAILY_PATH ||
    // #13166: app.coldkey_swap_announcements / app.coldkey_swap_policy /
    // app.key_successors carry no network dimension.
    pathname === PENDING_COLDKEY_SWAPS_PATH ||
    ACCOUNT_COLDKEY_SWAP_PATH_PATTERN.test(pathname) ||
    // #13166: the proxies and multisig relations carry no network dimension.
    ACCOUNT_PROXIES_PATH_PATTERN.test(pathname) ||
    ACCOUNT_MULTISIGS_PATH_PATTERN.test(pathname) ||
    // ADR 0029 phase 5: the relation reads pin network 'finney' by
    // construction (src/pg-relations.ts).
    ACCOUNT_RELATIONS_PATH_PATTERN.test(pathname) ||
    pathname === ADMIN_ACTIONS_PATH ||
    // #13163: the basket loaders pin network='finney' by construction.
    SUBNET_BASKETS_PATH_PATTERN.test(pathname) ||
    pathname === CHAIN_BASKETS_PATH ||
    pathname === CHAIN_BASKET_RETURNS_PATH ||
    pathname === CHAIN_BASKET_COVERAGE_PATH ||
    VALIDATOR_BASKET_PATH_PATTERN.test(pathname) ||
    VALIDATOR_BASKET_HISTORY_PATH_PATTERN.test(pathname) ||
    // #13164: market.pool_samples / state.gamma_network /
    // state.gamma_deposits / state.subnet_services carry no network dimension.
    SUBNET_GAMMA_HISTORY_PATH_PATTERN.test(pathname) ||
    SUBNET_GAMMA_PATH_PATTERN.test(pathname) ||
    pathname === CHAIN_GAMMA_PATH ||
    pathname === GAMMA_DEPOSITS_PATH ||
    SUBNET_SERVICES_PATH_PATTERN.test(pathname) ||
    // state.gamma_spent / state.gamma_deposits carry no network dimension.
    pathname === GAMMA_SPENDS_PATH ||
    ACCOUNT_GAMMA_PATH_PATTERN.test(pathname) ||
    // MET-7365: state.subnet_emission_splits / state.subnet_lifecycle_states
    // carry no network dimension.
    SUBNET_EMISSION_SPLIT_PATH_PATTERN.test(pathname) ||
    SUBNET_EMISSION_RECIPIENTS_PATH_PATTERN.test(pathname) ||
    pathname === CHAIN_EMISSION_SPLITS_PATH ||
    // market.pool_samples / market.chain_samples / state.mech_weight_delegates
    // carry no network dimension.
    SUBNET_POOL_PATH_PATTERN.test(pathname) ||
    pathname === CHAIN_ECONOMICS_PATH ||
    SUBNET_WEIGHT_DELEGATES_PATH_PATTERN.test(pathname) ||
    // The runtime-API reads ask the deployment's mainnet endpoint
    // (CHAIN_HEAD_RPC_URL) only.
    SUBNET_SWAP_QUOTE_PATH_PATTERN.test(pathname) ||
    pathname === CHAIN_STAKE_FEE_PATH ||
    ACCOUNT_BASKETS_PATH_PATTERN.test(pathname) ||
    VALIDATOR_BASKET_LIVE_PATH_PATTERN.test(pathname) ||
    SUBNET_LENDING_PATH_PATTERN.test(pathname) ||
    ACCOUNT_LENDING_PATH_PATTERN.test(pathname) ||
    // MET-7365: state.commitments carries no network dimension either.
    SUBNET_COMMITMENTS_PATH_PATTERN.test(pathname) ||
    SUBNET_HOTKEY_COMMITMENT_PATH_PATTERN.test(pathname) ||
    // state.hotkey_alpha_epochs / state.stake_shares carry no network
    // dimension.
    SUBNET_ALPHA_POOLS_PATH_PATTERN.test(pathname) ||
    ALPHA_POOL_HOLDERS_PATH_PATTERN.test(pathname) ||
    ALPHA_POOL_HISTORY_PATH_PATTERN.test(pathname) ||
    // state.subnets / state.relation_events carry no network dimension.
    SUBNET_OWNER_LINKS_PATH_PATTERN.test(pathname) ||
    // state.subnets / state.subnet_identities carry no network dimension.
    SUBNET_TIMELINE_PATH_PATTERN.test(pathname) ||
    // The insider score rests on the insider signals, mainnet only.
    SUBNET_INSIDER_SCORE_PATH_PATTERN.test(pathname) ||
    // The insider daily lane reads mainnet's signals, and its table carries
    // no network dimension.
    SUBNET_INSIDER_SCORE_HISTORY_PATH_PATTERN.test(pathname) ||
    pathname === "/api/v1/chain/insider-scores" ||
    // state.metagraph_epochs and state.weights carry no network dimension,
    // and the funder read is finney's.
    SUBNET_INSIDER_SIGNALS_PATH_PATTERN.test(pathname) ||
    // #13165: market.pool_samples carries no network dimension.
    SUBNET_SWAP_PATH_PATTERN.test(pathname) ||
    SUBNET_ALPHA_ASSETS_PATH_PATTERN.test(pathname) ||
    // state.storage_values carries no network dimension.
    SUBNET_COLLATERAL_PATH_PATTERN.test(pathname) ||
    // state.weight_commits carries no network dimension.
    SUBNET_WEIGHT_COMMITS_PATH_PATTERN.test(pathname) ||
    SUBNET_LIMIT_ORDERS_PATH_PATTERN.test(pathname) ||
    // Chain history is served off mainnet only while another network is
    // ingested (src/chain-history-routes.ts); none is, so a testnet block or
    // extrinsic read could only answer 503 for data no lane writes.
    (!CHAIN_HISTORY_SERVED_OFF_MAINNET && isChainHistoryApiPath(pathname)) ||
    pathname === "/api/v1/registry/leaderboards" ||
    pathname === "/api/v1/compare" ||
    pathname === "/api/v1/compare/validators" ||
    pathname === "/api/v1/domains" ||
    DOMAIN_SUMMARY_PATH_PATTERN.test(pathname) ||
    pathname === "/api/v1/subnets/movers" ||
    pathname === "/api/v1/health" ||
    pathname === "/api/v1/incidents" ||
    pathname === "/api/v1/rpc/usage" ||
    // /chain/weights and /chain/weights/setters left in #11418, and
    // /chain/serving and /chain/prometheus in #11419: all four
    // now answer from a per-network projection card, so every chain with a
    // decode lane has its own. A route stays in this list only as long as it
    // has no lane -- which is exactly what tests/projection-networks.test.ts
    // holds, in both directions.
    pathname === "/api/v1/chain/axon-removals" ||
    pathname === "/api/v1/chain/concentration" ||
    pathname === "/api/v1/chain/concentration/subnets" ||
    pathname === "/api/v1/chain/performance" ||
    pathname === "/api/v1/chain/idle-stake" ||
    pathname === "/api/v1/chain/identity-history" ||
    pathname === "/api/v1/chain/delegation-returns" ||
    pathname === "/api/v1/chain/subnet-screener" ||
    pathname === "/api/v1/chain/subnet-changes" ||
    pathname === "/api/v1/chain/watchlist-changes" ||
    pathname === "/api/v1/chain/subnet-lifecycle" ||
    pathname === "/api/v1/self-health" ||
    pathname === "/api/v1/chain/yield" ||
    pathname === "/api/v1/chain/turnover" ||
    pathname === "/api/v1/economics/trends" ||
    pathname.startsWith("/api/v1/webhooks/") ||
    pathname.startsWith("/api/v1/alerts/triggers") ||
    pathname === "/api/v1/auth/wallet/challenge" ||
    pathname === "/api/v1/auth/wallet/verify" ||
    pathname === "/api/v1/watch/challenges" ||
    pathname === "/api/v1/watch/tokens" ||
    pathname.startsWith("/api/v1/watch/triggers") ||
    pathname.startsWith("/api/v1/watch/push-subscriptions") ||
    pathname.startsWith("/api/v1/keys") ||
    BULK_TRENDS_PATH_PATTERN.test(pathname) ||
    TRENDS_PATH_PATTERN.test(pathname) ||
    PERCENTILES_PATH_PATTERN.test(pathname) ||
    INCIDENTS_PATH_PATTERN.test(pathname) ||
    TRAJECTORY_PATH_PATTERN.test(pathname) ||
    UPTIME_PATH_PATTERN.test(pathname) ||
    /^\/api\/v1\/subnets\/(\d+)\/health$/.test(pathname) ||
    SUBNET_METAGRAPH_PATH_PATTERN.test(pathname) ||
    SUBNET_NEURON_PATH_PATTERN.test(pathname) ||
    SUBNET_HYPERPARAMS_PATH_PATTERN.test(pathname) ||
    SUBNET_NEURON_HISTORY_PATH_PATTERN.test(pathname) ||
    SUBNET_VALIDATORS_PATH_PATTERN.test(pathname) ||
    SUBNET_EVENTS_PATH_PATTERN.test(pathname) ||
    // #9402: subnet_burn_history has no network column, so a testnet-addressed
    // request would be served MAINNET prices. Declared in MAINNET_ONLY_ROUTE_PATHS
    // too -- this function and that list are asserted equal, in both directions.
    SUBNET_BURN_HISTORY_PATH_PATTERN.test(pathname) ||
    // #9557: both source tables (nominator_positions, hotkey_alpha) are written
    // by mainnet-only lanes and carry no network column, so a testnet-addressed
    // request would serve MAINNET holders as testnet's. Same posture as
    // /accounts/{ss58}/positions, which reads the first of those two.
    SUBNET_HOLDERS_PATH_PATTERN.test(pathname) ||
    SUBNET_SURFACE_HISTORY_PATH_PATTERN.test(pathname) ||
    // #9607: the cross-subnet twin of the route above, same two tables.
    pathname === "/api/v1/chain/holders" ||
    pathname === "/api/v1/chain/governance/emission-changes" ||
    pathname === "/api/v1/network/tao-usd" ||
    // #9622: the rollup is aggregated from probes of REGISTRY surfaces, and
    // the registry is mainnet's.
    pathname === "/api/v1/health/failure-reasons" ||
    // #9620: chain_detail_blocks is the mainnet firehose poller's own hot tier
    // and carries no network column.
    pathname === "/api/v1/chain/indexer-lag" ||
    // #9628: neuron_daily carries no network dimension.
    pathname === "/api/v1/chain/concentration/history" ||
    pathname === "/api/v1/chain/subnet-price-share-composition" ||
    // #9625: subnet_snapshots carries no network dimension, so a testnet-
    // addressed request would be served MAINNET pipeline captures.
    SUBNET_PIPELINE_HISTORY_PATH_PATTERN.test(pathname) ||
    // #10296: subnet_deregistration_daily carries no network dimension either.
    SUBNET_DEREGISTRATION_HISTORY_PATH_PATTERN.test(pathname) ||
    SUBNET_HISTORY_PATH_PATTERN.test(pathname) ||
    SUBNET_IDENTITY_HISTORY_PATH_PATTERN.test(pathname) ||
    SUBNET_CONCENTRATION_PATH_PATTERN.test(pathname) ||
    SUBNET_CONCENTRATION_HISTORY_PATH_PATTERN.test(pathname) ||
    SUBNET_PERFORMANCE_HISTORY_PATH_PATTERN.test(pathname) ||
    SUBNET_YIELD_HISTORY_PATH_PATTERN.test(pathname) ||
    // neuron_daily carries no network dimension, same as its yield twin.
    SUBNET_EMISSION_SPLIT_HISTORY_PATH_PATTERN.test(pathname) ||
    // Same rollup, plus subnet_ownership -- which has no network column
    // either, so a testnet-addressed request would be answered with the
    // mainnet owner.
    SUBNET_OWNER_CAPTURE_PATH_PATTERN.test(pathname) ||
    SUBNET_TREASURY_PATH_PATTERN.test(pathname) ||
    SUBNET_COST_TO_PARTICIPATE_PATH_PATTERN.test(pathname) ||
    SUBNET_MINER_FAIRNESS_PATH_PATTERN.test(pathname) ||
    SUBNET_TURNOVER_PATH_PATTERN.test(pathname) ||
    SUBNET_STAKE_FLOW_PATH_PATTERN.test(pathname) ||
    SUBNET_ALPHA_VOLUME_PATH_PATTERN.test(pathname) ||
    SUBNET_OHLC_PATH_PATTERN.test(pathname) ||
    SUBNET_STAKE_QUOTE_PATH_PATTERN.test(pathname) ||
    // Mainnet-only because it joins the `neurons` tier, which is indexed
    // for finney only. Its live half (StakeThreshold/TaoWeight/Burn) became
    // network-aware in #8700 -- the storage reads are no longer what pins this
    // route to mainnet, the per-UID data behind them is.
    SUBNET_VALIDATOR_ECONOMICS_PATH_PATTERN.test(pathname) ||
    pathname === VALIDATOR_ECONOMICS_RANKING_PATH ||
    SUBNET_VALIDATOR_ECONOMICS_HISTORY_PATH_PATTERN.test(pathname) ||
    SUBNET_YIELD_PATH_PATTERN.test(pathname) ||
    SUBNET_PERFORMANCE_PATH_PATTERN.test(pathname) ||
    SUBNET_IDLE_STAKE_PATH_PATTERN.test(pathname) ||
    ACCOUNT_PATH_PATTERN.test(pathname) ||
    ACCOUNT_ENTITIES_PATH_PATTERN.test(pathname) ||
    ACCOUNT_EVENTS_PATH_PATTERN.test(pathname) ||
    ACCOUNT_HISTORY_PATH_PATTERN.test(pathname) ||
    ACCOUNT_SUBNETS_PATH_PATTERN.test(pathname) ||
    ACCOUNT_PORTFOLIO_PATH_PATTERN.test(pathname) ||
    ACCOUNT_POSITIONS_PATH_PATTERN.test(pathname) ||
    ACCOUNT_SUBNET_POSITION_HISTORY_PATH_PATTERN.test(pathname) ||
    ACCOUNT_IDENTITY_PATH_PATTERN.test(pathname) ||
    ACCOUNT_IDENTITY_HISTORY_PATH_PATTERN.test(pathname) ||
    ACCOUNT_EXTRINSICS_PATH_PATTERN.test(pathname) ||
    ACCOUNT_TRANSFERS_PATH_PATTERN.test(pathname) ||
    ACCOUNT_COUNTERPARTIES_PATH_PATTERN.test(pathname) ||
    ACCOUNT_FUNDING_PATH_PATTERN.test(pathname) ||
    ACCOUNT_STAKE_FLOW_PATH_PATTERN.test(pathname) ||
    ACCOUNT_STAKE_MOVES_PATH_PATTERN.test(pathname) ||
    ACCOUNT_WEIGHT_SETTERS_PATH_PATTERN.test(pathname) ||
    ACCOUNT_REGISTRATIONS_PATH_PATTERN.test(pathname) ||
    ACCOUNT_SERVING_PATH_PATTERN.test(pathname) ||
    ACCOUNT_DEREGISTRATIONS_PATH_PATTERN.test(pathname) ||
    ACCOUNT_PROMETHEUS_PATH_PATTERN.test(pathname) ||
    ACCOUNT_AXON_REMOVALS_PATH_PATTERN.test(pathname) ||
    SUDO_CALLS_PATH_PATTERN.test(pathname) ||
    GOVERNANCE_CONFIG_CHANGES_PATH_PATTERN.test(pathname) ||
    RUNTIME_VERSIONS_PATH_PATTERN.test(pathname) ||
    RUNTIME_VERSION_PATH_PATTERN.test(pathname)
  );
}

/**
 * The live chain-storage routes (#8700), as ONE table both dispatch paths use.
 *
 * Every route here answers from `state_getStorage` (or the EVM precompile) at
 * request time rather than from an artifact or a store tier, which is what makes
 * them servable on any network with chain state: the storage keys are twox128
 * hashes of pallet+item names, identical across chains running the same
 * runtime.
 *
 * This is a single table rather than two dispatch blocks specifically so the
 * bare mainnet path and the /{network}/-prefixed path cannot diverge. Before
 * #8700 the network path had no live routes at all; adding a second copy of
 * these eleven branches would have created exactly the kind of drift the
 * mainnet-only annotation test exists to catch, one layer lower where nothing
 * would have caught it.
 *
 * Returns `null` when nothing matched, so the caller continues its own
 * dispatch. Every pattern is anchored and mutually disjoint, so the order
 * within this table is not load-bearing.
 */
async function dispatchLiveChainRoute(
  request: Request,
  env: Env,
  url: URL,
  ctx: Ctx = {},
  network: typeof DEFAULT_NETWORK = DEFAULT_NETWORK,
): Promise<Response | null> {
  const chain = chainNetworkId(network.id);
  const { pathname } = url;

  const walletsMatch = SUBNET_WALLETS_PATH_PATTERN.exec(pathname);
  if (walletsMatch) {
    return handleSubnetWallets(request, env, Number(walletsMatch[1]));
  }
  const ownerCutMatch = SUBNET_OWNER_CUT_PATH_PATTERN.exec(pathname);
  if (ownerCutMatch) {
    // The owner accrual and its disposition, the second summed live from
    // account_events over a 30-day window -- the same read shape as the
    // sibling /stake-flow route, and until now the only one of them serving it
    // uncached. Measured 2026-08-18 against production: /subnets/64/stake-flow
    // answered in 0.28s on every request while /subnets/64/owner-cut paid
    // 2.4-7.9s of R2 SQL on every one, because it alone skipped this wrapper.
    //
    // The response is a pure function of the netuid and the backing stores --
    // the handler reads no query parameters at all -- so the canonical key is
    // the pathname, and a caller appending `?anything` shares the one entry
    // rather than minting a fresh 8-second miss.
    return withEdgeCache(
      request,
      ctx,
      env,
      edgeCacheScope("subnet-owner-cut", chain),
      () => handleSubnetOwnerCut(request, env, Number(ownerCutMatch[1])),
      url.pathname,
    );
  }

  const revenueMatch = SUBNET_REVENUE_PATH_PATTERN.exec(pathname);
  if (revenueMatch) {
    return handleSubnetRevenue(request, env, Number(revenueMatch[1]), url);
  }
  if (pathname === CHAIN_REVENUE_COVERAGE_PATH) {
    // 129 subnets folded together from the economics blob, the observation
    // table and the surfaces artifact -- a whole-network recomputation that
    // was running on EVERY request. #11480 removed the per-request artifact
    // read (1.72s -> 0.69s); the rest is the fold itself, and the fold is the
    // same answer for every caller until the health cron stamps a new one.
    return withEdgeCache(
      request,
      ctx,
      env,
      edgeCacheScope("chain-revenue-coverage", chain),
      () => handleChainRevenueCoverage(request, env, url),
      canonicalChainRevenueCoverageCachePath(url),
    );
  }
  const recycledMatch = SUBNET_RECYCLED_PATH_PATTERN.exec(pathname);
  if (recycledMatch) {
    return handleSubnetRecycled(request, env, Number(recycledMatch[1]), chain);
  }
  const burnMatch = SUBNET_BURN_PATH_PATTERN.exec(pathname);
  if (burnMatch) {
    return handleSubnetBurn(request, env, Number(burnMatch[1]), chain);
  }
  // #9615: the emission-gate change log. Exact-path, and placed with the other
  // /chain/* exact matches so the router's ordering stays readable.
  if (pathname === "/api/v1/chain/governance/emission-changes") {
    return handleEmissionChanges(request, env, new URL(request.url));
  }
  // #9607: the cross-subnet alpha-ownership ranking. Matched on an exact path so
  // it can never shadow the {netuid} patterns above, and mainnet-only because
  // both source tables are -- see MAINNET_ONLY_ROUTE_PATHS.
  if (pathname === "/api/v1/chain/holders") {
    return handleChainHolders(request, env, new URL(request.url));
  }
  // #11227: the attribution sweep's review queue. Exact-path for the same
  // reason as the two above, and dispatched HERE rather than served as a baked
  // artifact because the table it reads is written by a Worker lane — a
  // build-time copy would freeze the queue and, worse, bake the listing rule's
  // OUTPUT instead of the rule.
  if (pathname === "/api/v1/review/attribution-candidates") {
    return handleAttributionCandidatesReview(
      request,
      env,
      new URL(request.url),
    );
  }
  // #9622: the probe failure-reason mix, read from the daily rollup. Exact-path
  // match for the same reason as the line above.
  if (pathname === "/api/v1/health/failure-reasons") {
    return handleFailureReasons(request, env, new URL(request.url));
  }
  // metagraphed-infra#362: identifier resolution. Dispatched HERE rather than in
  // the main router so the bare and /{network}/-prefixed forms reach it through
  // one path -- shape parsing is network-agnostic (a checksum and a 32-byte hash
  // mean the same thing on every chain), and a main-router match would have
  // answered 200 on mainnet and 404 on testnet.
  //
  // First among the exact matches deliberately: this is the fast, deterministic
  // path an explorer's most common search takes, and it must never queue behind
  // -- or pay for -- anything that reads a database or a model.
  if (pathname === "/api/v1/search/resolve") {
    return envelopeResponse(
      request,
      {
        data: buildSearchResolve(routeText(url, "q")),
        meta: { contract_version: contractVersion(env) },
      },
      "short",
    );
  }
  // #9620: block-indexing latency, read from the mainnet firehose poller's own
  // hot tier. Exact-path match for the same reason as the line above.
  if (pathname === "/api/v1/chain/indexer-lag") {
    return handleIndexerLag(request, env, new URL(request.url));
  }
  // Every subnet's insider score on the newest day the daily lane wrote: a
  // read of the app schema, so it spends the caller's data budget first.
  if (pathname === "/api/v1/chain/insider-scores") {
    const limited = await dataRouteRateLimit(
      request,
      env,
      ctx,
      "chain-insider-scores",
    );
    if (limited) return limited;
    return handleChainInsiderScores(request, env, new URL(request.url));
  }
  // #11550: bounded observed price shares, using the existing short cache.
  if (pathname === "/api/v1/chain/subnet-price-share-composition") {
    return withEdgeCache(
      request,
      ctx,
      env,
      "subnet-price-share-composition",
      (cacheRequest) =>
        handleSubnetPriceShareComposition(
          cacheRequest,
          env,
          new URL(cacheRequest.url),
        ),
    );
  }
  // #9628: the network-wide concentration series, before its bare route.
  if (pathname === "/api/v1/chain/concentration/history") {
    return handleChainConcentrationHistory(request, env, new URL(request.url));
  }
  // #9609: the TAO/USD index, read from the D1 series the minute tick writes.
  // Mainnet-only: wrapped TAO on Ethereum has no testnet counterpart.
  if (pathname === "/api/v1/network/tao-usd") {
    return handleTaoUsd(request, env, new URL(request.url));
  }
  // #9399: the cross-subnet ranking. Beside its per-subnet sibling so the two live
  // burn reads stay visibly related, and matched on an exact path so it can never
  // shadow the {netuid} pattern above.
  if (pathname === "/api/v1/chain/burn") {
    return handleChainBurn(request, env, chain);
  }
  // Tested before the DATA_API forwarding gate, which only matches the longer
  // .../lease/history suffix — disjoint regexes, but the more specific one
  // first matches the ordering convention the rest of this router uses.
  const leaseMatch = SUBNET_LEASE_PATH_PATTERN.exec(pathname);
  if (leaseMatch) {
    return handleSubnetLease(request, env, Number(leaseMatch[1]), chain);
  }
  const crowdloanDetailMatch = CROWDLOAN_DETAIL_PATH_PATTERN.exec(pathname);
  if (crowdloanDetailMatch) {
    return handleCrowdloan(
      request,
      env,
      Number(crowdloanDetailMatch[1]),
      url,
      chain,
    );
  }
  if (CROWDLOANS_PATH_PATTERN.test(pathname)) {
    return handleCrowdloans(request, env, url, chain);
  }
  const accountBalanceMatch = ACCOUNT_BALANCE_PATH_PATTERN.exec(pathname);
  if (accountBalanceMatch) {
    return handleAccountBalance(request, env, accountBalanceMatch[1], chain);
  }
  const accountRootClaimMatch = ACCOUNT_ROOT_CLAIM_PATH_PATTERN.exec(pathname);
  if (accountRootClaimMatch) {
    return handleAccountRootClaim(
      request,
      env,
      accountRootClaimMatch[1],
      chain,
    );
  }
  const accountChildrenMatch = ACCOUNT_CHILDREN_PATH_PATTERN.exec(pathname);
  if (accountChildrenMatch) {
    return handleAccountChildren(request, env, accountChildrenMatch[1], chain);
  }
  const accountParentsMatch = ACCOUNT_PARENTS_PATH_PATTERN.exec(pathname);
  if (accountParentsMatch) {
    return handleAccountParents(request, env, accountParentsMatch[1], chain);
  }
  if (SUDO_KEY_PATH_PATTERN.test(pathname)) {
    return handleSudoKey(request, env, chain);
  }
  const evmAddressMappingMatch =
    EVM_ADDRESS_MAPPING_PATH_PATTERN.exec(pathname);
  if (evmAddressMappingMatch) {
    // The mapping reads the state schema's EVM associations, so it spends
    // the caller's data budget before the store read, as the account routes
    // that read the relation tables do.
    const limited = await dataRouteRateLimit(
      request,
      env,
      ctx,
      "evm-address-mapping",
    );
    if (limited) return limited;
    return handleEvmAddressMapping(
      request,
      env,
      evmAddressMappingMatch[1],
      chain,
    );
  }
  // The EVM transaction explorer reads the chain core, so it spends the
  // caller's data budget before the read, as the mapping above does.
  if (pathname === EVM_TRANSACTIONS_PATH) {
    const limited = await dataRouteRateLimit(
      request,
      env,
      ctx,
      "evm-transactions",
    );
    if (limited) return limited;
    return handleEvmTransactions(request, env);
  }
  const evmTransactionMatch = EVM_TRANSACTION_PATH_PATTERN.exec(pathname);
  if (evmTransactionMatch) {
    const limited = await dataRouteRateLimit(
      request,
      env,
      ctx,
      "evm-transaction",
    );
    if (limited) return limited;
    return handleEvmTransaction(request, env, evmTransactionMatch[1]);
  }
  // Transfers per UTC day read the chain core's spans and its account index
  // at each midnight, so they spend the caller's data budget before the read,
  // as the EVM transaction route above does.
  if (pathname === CHAIN_TRANSFERS_DAILY_PATH) {
    const limited = await dataRouteRateLimit(
      request,
      env,
      ctx,
      "chain-transfers-daily",
    );
    if (limited) return limited;
    return handleChainTransfersDaily(request, env, url);
  }
  if (NETWORK_PARAMETERS_PATH_PATTERN.test(pathname)) {
    return handleNetworkParameters(request, env, chain);
  }
  if (RANDOMNESS_PATH_PATTERN.test(pathname)) {
    return handleRandomnessStatus(request, env, chain);
  }
  return null;
}

/**
 * The PROJECTION-backed chain routes (#9412), as one table both dispatch paths
 * use.
 *
 * These answer from an artifact a cron precomputes out of the lakehouse -- not
 * from chain state and not from a request-time scan. That is why they are a
 * third table rather than rows in dispatchChainHistoryRoute: what decides
 * whether a network can serve them is whether its LANE has run, and the lane
 * is what #9412 gave a network dimension.
 *
 * A single table rather than two copies of these thirteen branches, for the
 * reason the sibling tables give: the bare `/api/v1/chain/transfers` and
 * `/api/v1/testnet/chain/transfers` must resolve to the same handler with a
 * different network and nothing else.
 */
async function dispatchProjectionRoute(
  request: Request,
  env: Env,
  url: URL,
  ctx: Ctx = {},
  network: typeof DEFAULT_NETWORK = DEFAULT_NETWORK,
): Promise<Response | null> {
  const chain = chainNetworkId(network.id);
  const { pathname } = url;
  if (pathname === "/api/v1/blocks/summary") {
    return withEdgeCache(
      request,
      ctx,
      env,
      edgeCacheScope("blocks-summary", chain),
      () => handleBlocksSummary(request, env, url, chain),
    );
  }
  if (METERED_PROJECTION_ROUTES.has(pathname)) {
    const limited = await dataRouteRateLimit(
      request,
      env,
      ctx,
      pathname.slice(pathname.lastIndexOf("/") + 1),
    );
    if (limited) return limited;
  }
  const handler = PROJECTION_ROUTE_HANDLERS[pathname];
  return handler ? handler(request, env, url, ctx, chain) : null;
}

/** The live reads among them whose answer depends on what the caller names, so
 * the edge cache alone does not bound them. */
const METERED_PROJECTION_ROUTES: ReadonlySet<string> = new Set([
  "/api/v1/chain/delegation-returns",
  "/api/v1/chain/watchlist-changes",
  "/api/v1/chain/subnet-screener",
]);

/**
 * Path -> handler for the twelve `/chain/*` projection routes.
 *
 * A map rather than a branch ladder because every entry has the identical
 * shape; the one route that does not (`/blocks/summary`, which wraps its own
 * edge cache) is handled above rather than bent to fit.
 */
const PROJECTION_ROUTE_HANDLERS: Record<
  string,
  (
    request: Request,
    env: Env,
    url: URL,
    ctx: Ctx,
    chain: ChainNetworkId,
  ) => Promise<Response>
> = {
  "/api/v1/chain/activity": handleChainActivity,
  "/api/v1/chain/calls": handleChainCalls,
  "/api/v1/chain/signers": handleChainSigners,
  "/api/v1/chain/fees": handleChainFees,
  "/api/v1/chain/transfers": handleChainTransfers,
  "/api/v1/chain/transfer-pairs": handleChainTransferPairs,
  "/api/v1/chain/stake-flow": handleChainStakeFlow,
  "/api/v1/chain/alpha-volume": handleChainAlphaVolume,
  "/api/v1/chain/registrations": handleChainRegistrations,
  "/api/v1/chain/deregistrations": handleChainDeregistrations,
  "/api/v1/chain/delegation-returns": handleDelegationReturns,
  "/api/v1/chain/subnet-screener": handleSubnetScreener,
  "/api/v1/chain/subnet-changes": handleChainSubnetChanges,
  "/api/v1/chain/watchlist-changes": handleWatchlistChanges,
  "/api/v1/chain/subnet-lifecycle": handleChainSubnetLifecycle,
  "/api/v1/chain/stake-moves": handleChainStakeMoves,
  "/api/v1/chain/stake-transfers": handleChainStakeTransfers,
  // #11419: both were request-time lakehouse reads dispatched below this table
  // and gated to mainnet. They are network-wide aggregates -- the shape
  // projection-lanes.ts exists for -- so they now answer from a per-network
  // card like their twelve siblings.
  "/api/v1/chain/serving": handleChainServing,
  "/api/v1/chain/prometheus": handleChainPrometheus,
  "/api/v1/chain/weights": handleChainWeights,
  "/api/v1/chain/weights/setters": handleChainWeightSetters,
};

/**
 * The chain-HISTORY routes (#8700), as one table both dispatch paths use.
 *
 * These answer from the R2 lakehouse (and, on mainnet only, the hot tier
 * above the seam) rather than from live chain state, so unlike
 * dispatchLiveChainRoute they depend on a decode lane having run for that
 * network. `chain_testnet` is populated by the same decode-r2 container that
 * fills `chain`, mainnet-first and isolated.
 *
 * Same reason for being a table rather than a second copy of these branches:
 * bare `/api/v1/blocks` and `/api/v1/testnet/blocks` must resolve to the same
 * handler with a different network, and nothing else.
 *
 * Returns `null` when nothing matched, so the caller continues its own
 * dispatch. Ordering within the table IS load-bearing here, unlike the live
 * table: `/blocks/summary` must be matched before the `{ref}` detail pattern,
 * or "summary" parses as a block reference.
 */
/**
 * The tiered gate on the per-entity LOOKUP routes: the four chain-detail ones,
 * and the account family (#11017).
 *
 * Named for the POLICY it applies (`DATA_TIERED_RATE_LIMIT`), not for one
 * caller — it was `chainDetailRateLimit` until the account routes were found to
 * be reaching production with no ceiling at all, and a name that claims a
 * narrower scope than the function has is how the next unmetered family gets
 * missed.
 *
 * WHY THE ACCOUNTS. The 25 `/api/v1/accounts/{ss58}/*` routes are the same cost
 * shape as the chain-detail four and had none of the protection: unbounded key
 * space (every ss58 that has ever touched the chain), lakehouse-backed and
 * billed per byte scanned, no edge cache, and — until this — no limiter, because
 * `applyTieredRateLimit` was only ever called per-family and `handleRequest`
 * dispatches straight into `dispatchRequest` with nothing in front of it. One of
 * them OOMed an isolate at `limit=25` (#11019), which is what a route with no
 * ceiling in front of an uncapped read eventually does.
 *
 * WHY THESE FOUR (the original set). `/blocks/{ref}`, its `/events` and
 * `/extrinsics` sub-resources, and `/extrinsics/{hash}` were the only
 * Postgres-backed routes on this Worker carrying no limiter at all. Their
 * sibling `/chain-events`
 * family has gated itself since #8386 (handleChainEventsFamily above), so this
 * closes a gap in an existing policy rather than inventing a second one: the
 * same DATA_TIERED_RATE_LIMIT, the same rejection shape, the same
 * `data_rate_limited` code. A caller meets one contract across the whole family
 * instead of four ungated routes beside one gated one.
 *
 * WHY IT IS WORTH A GATE. Measured against production on 2026-08-10: these four
 * served ~2.1M requests over 3.4 days with `keyed_count` = 0 on every
 * api_usage_rollup row -- not "mostly anonymous", entirely anonymous -- while
 * `chain_detail_blocks` retains ~1800 blocks (chainDetailPruneWindow's floor).
 * A ref outside that window still costs a Neon round-trip to discover it is
 * cold, because resolveHotRef (src/chain-core-detail.ts:177) IS the check.
 * Enumerating refs therefore converts directly into database wakeups, and the
 * edge cache cannot absorb it: every distinct ref is its own cache key, so a
 * walk of the chain is a 100% miss workload by construction. The gate has to
 * sit ahead of the tier ladder, which is what this placement buys.
 *
 * WHY IN THE DISPATCHER. Each of the four is reached from exactly one call site
 * -- here -- and both the bare and `/{network}/`-prefixed entry points funnel
 * through this one function, so a single gate covers both without the
 * double-count that gating at those two call sites would cause. The
 * chain-events branch below is deliberately NOT routed through this helper: it
 * applies the identical policy itself, and a second call would consume two
 * units per request and halve its effective ceiling.
 *
 * The two FEEDS (`/blocks`, `/extrinsics`) are deliberately left alone. They
 * are bounded list reads whose cache key is the query string rather than an
 * unbounded ref space, they are the block explorer's primary view, and they are
 * not what the enumeration traffic targets -- gating them would spend the
 * limiter's budget on the one part of the family that behaves.
 *
 * Returns the rejection to serve, or null when the caller may proceed.
 */
/**
 * Validate and settle a payment before `work`, then attach its receipt.
 *
 * Unpaid calls retain anonymous access. Explicit payment attempts fail
 * closed when settlement is unavailable. A pending attempt must resolve
 * before any paid work can run or a new payment
 * can be offered. OPTIONS only negotiates access and reaches the CORS handler.
 * `PAYMENT-RESPONSE` lets the payer reconcile a settled charge with the answer.
 */
async function withX402(
  request: Request,
  env: Env,
  pathname: string,
  work: () => Promise<Response>,
): Promise<Response> {
  // A preflight asks permission to send a payment header; it does not buy the
  // resource. Reach the CORS handler without verifying or settling anything.
  if (request.method === "OPTIONS") return work();
  const gate = await enforceX402(request, env, pathname);
  if (gate && "reject" in gate) return gate.reject;
  const response = await work();
  if (!gate) return response;
  const headers = new Headers(response.headers);
  headers.set(X402_RESPONSE_HEADER, gate.settlementHeader);
  exposeCustomResponseHeaders(headers);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function enforceX402(
  request: Request,
  env: Env,
  pathname: string,
): Promise<{ reject: Response } | { settlementHeader: string } | null> {
  const price = x402PriceFor(pathname);
  if (!price) return null;
  // Family prices cover whole prefixes, including paths that do not exist.
  // Use the router's canonical contract matcher before quoting or charging.
  // Live priced handlers use canonical paths, without a trailing slash.
  const routePath =
    contractPathForPathname(pathname) ??
    contractPathForPathname(pathname, request.method);
  if (!routePath) return null;
  if (pathname.endsWith("/")) {
    return {
      reject: errorResponse(
        "not_found",
        "Use the canonical API path without a trailing slash.",
        404,
      ),
    };
  }
  // The same declaration serves CORS and the dispatcher's method rejection.
  // Check it before settlement: some read families dispatch before the generic
  // method guard, and a wrong method must never buy an error or a free export.
  const allowedMethods = allowedMethodsForPath(pathname);
  if (!allowedMethods.split(", ").includes(request.method)) {
    return {
      reject: errorResponse(
        "method_not_allowed",
        "This resource does not support the requested method.",
        405,
        {},
        { allow: allowedMethods },
      ),
    };
  }
  if (
    !request.headers.get("payment-signature") &&
    !x402RequiresPayment(pathname)
  )
    return null;
  // Use the same value validators as the readers, after the canonical matcher
  // has identified the parameter slots. A payment cannot buy an unusable key.
  const params = compileRoutePattern(routePath).exec(pathname)!.groups;
  if (params?.ss58 && !isFinneySs58Address(params.ss58)) {
    return {
      reject: errorResponse(
        "invalid_ss58",
        "ss58 address must be a valid finney SS58 account address.",
        400,
      ),
    };
  }
  if (params?.netuid && !isU16Netuid(Number(params.netuid))) {
    return {
      reject: errorResponse(
        "invalid_netuid",
        "netuid must be an integer in the u16 range 0..65535.",
        400,
      ),
    };
  }
  if (
    params?.ref &&
    !params.ref.startsWith("0x") &&
    safeBlockNumber(params.ref) === null
  ) {
    return {
      reject: errorResponse(
        "invalid_block_ref",
        "Block number must be a non-negative safe integer.",
        400,
      ),
    };
  }
  if (params?.hash && !params.hash.startsWith("0x")) {
    const [block, index] = params.hash.split("-");
    if (safeBlockNumber(block) === null || safeBlockNumber(index) === null) {
      return {
        reject: errorResponse(
          "invalid_extrinsic_ref",
          "Extrinsic block and index must be non-negative safe integers.",
          400,
        ),
      };
    }
  }
  // Reject invalid GET/HEAD parameters before either asking for a payment or
  // submitting settlement. Use the same canonical parser as dispatchRequest.
  if (request.method === "GET" || request.method === "HEAD") {
    const url = new URL(request.url);
    url.pathname = pathname;
    const query = parseRouteQuery(url);
    if ("error" in query) return { reject: analyticsQueryError(query.error) };
    if (routePath === "/api/v1/chain-events") {
      const badValue = chainEventsQueryError(chainEventsQueryFromUrl(url));
      if (badValue)
        return {
          reject: analyticsQueryError({
            parameter: badValue,
            message: `${badValue} is not a usable value for this feed.`,
          }),
        };
    }
    if (routePath === "/api/v1/search/semantic") {
      try {
        normalizeSemanticInput(query.query.q, {
          limit: query.query.limit,
          type: url.searchParams.getAll("type"),
        });
      } catch (error) {
        return {
          reject: errorResponse("invalid_query", errorMessage(error), 400),
        };
      }
    }
  }
  const config = resolveX402Config(env);
  if (!config) return { reject: x402UnavailableResponse() };
  if (price.family === "ai") {
    if (!aiEnabled(env)) return { reject: aiUnavailableResponse() };
    if (routePath === "/api/v1/ask") {
      // Preserve original bytes for the payment fingerprint and handler.
      const parsed = await parseAskRequest(request.clone());
      if ("reject" in parsed) return parsed;
    }
  }
  const store = selectedX402AttemptStore(env);
  // A presented payment is admitted per client address before the journal is
  // read or the facilitator is asked to verify it. Its identity is derived from
  // a payload nobody has verified yet, so without this ceiling every forged
  // header would cost a transaction and an outbound verification.
  if (request.headers.get(X402_SIGNATURE_HEADER)) {
    const limited = await x402PaymentRateLimited(request, env);
    if (limited) return { reject: limited };
  }
  let supported: Promise<ReturnType<typeof resolveX402Config>> | undefined;
  const supportedConfig = () =>
    (supported ??= resolveX402SupportedConfig(config));
  const quote = async (reason = "") => {
    const current = await supportedConfig();
    return current
      ? paymentRequiredResponse(
          current,
          request,
          price.atomicAmount,
          `metagraphed ${price.family} call${reason ? ` -- ${reason}` : ""}`,
        )
      : x402UnavailableResponse();
  };
  const verdict = await verifyAndSettle(
    config,
    request,
    async () => {
      const current = await supportedConfig();
      return current ? paymentRequirements(current, price.atomicAmount) : null;
    },
    fetch,
    store,
  );
  switch (verdict.outcome) {
    case "settled":
      markPaidCall(request, verdict.payer, "paid");
      return { settlementHeader: verdict.responseHeader };
    case "unpaid":
      // Do not quote until the durable owner and migration are available.
      if (!(await x402AttemptStoreReady(store)))
        return { reject: x402UnavailableResponse() };
      return { reject: await quote() };
    case "malformed":
      return {
        reject: errorResponse("x402_malformed_payment", verdict.reason, 400),
      };
    case "unavailable":
      return { reject: x402UnavailableResponse() };
    case "pending":
      return {
        reject: errorResponse(
          "x402_settlement_pending",
          "Settlement is pending. Retry the identical request with the same PAYMENT-SIGNATURE; do not create a new payment.",
          503,
          { payment_status: "pending", retry: "same_payment_payload" },
          {
            "retry-after": "5",
            ...(verdict.responseHeader
              ? { [X402_RESPONSE_HEADER]: verdict.responseHeader }
              : {}),
          },
        ),
      };
    case "conflict":
      return {
        reject: errorResponse(
          "x402_payment_conflict",
          "This signed payment is already bound to a different request.",
          409,
        ),
      };
    case "consumed":
      return {
        reject: errorResponse(
          "x402_payment_consumed",
          "This payment has already authorized one request.",
          409,
          {},
          { [X402_RESPONSE_HEADER]: verdict.responseHeader },
        ),
      };
    case "rejected":
      return { reject: await quote(verdict.reason) };
  }
}

// Payment attempts per client address and minute. A paying agent sends one
// header per call and retries a pending one every five seconds; this bounds
// what unverified headers can make the journal and the facilitator do.
export const X402_PAYMENT_RATE_LIMIT = { limit: 30, windowSeconds: 60 };

async function x402PaymentRateLimited(
  request: Request,
  env: Env,
): Promise<Response | null> {
  if (!env.X402_PAYMENT_RATE_LIMITER?.limit) return null;
  const { success } = await env.X402_PAYMENT_RATE_LIMITER.limit({
    key: `x402-payment:${resolveClientIp(request)}`,
  });
  if (success) return null;
  return errorResponse(
    "x402_payment_rate_limited",
    "Too many payment attempts from this client; slow down and retry the identical request and payment payload.",
    429,
    {},
    {
      "retry-after": String(X402_PAYMENT_RATE_LIMIT.windowSeconds),
      "x-ratelimit-limit": String(X402_PAYMENT_RATE_LIMIT.limit),
      "x-ratelimit-policy": `${X402_PAYMENT_RATE_LIMIT.limit};w=${X402_PAYMENT_RATE_LIMIT.windowSeconds}`,
      "x-ratelimit-remaining": "0",
    },
  );
}

function x402UnavailableResponse(): Response {
  return errorResponse(
    "x402_unavailable",
    "Payment processing is temporarily unavailable. Retry the identical request and payment payload.",
    503,
    {},
    { "retry-after": "5" },
  );
}

async function dataRouteRateLimit(
  request: Request,
  env: Env,
  ctx: Ctx,
  route: string,
): Promise<Response | null> {
  const rateLimit = await applyTieredRateLimit(
    request,
    env,
    DATA_TIERED_RATE_LIMIT,
  );
  recordRestPolicy(request, env, rateLimit);
  // Both outcomes, BEFORE the rejection return -- the ordering #8609 established
  // for chain-events, so a 429 lands in rejected_count rather than going
  // uncounted entirely.
  if (rateLimit.accountId) {
    recordApiKeyUsage(env, ctx, rateLimit.accountId, route, !rateLimit.allowed);
  }
  if (rateLimit.allowed) return null;
  // #8611: a blocked account gets 403 + reason code, not a 429 that invites the
  // retry storm a block exists to stop. tieredRejectionResponse owns that
  // distinction; this call site only forwards it.
  const rejection = tieredRejectionResponse(rateLimit, {
    code: "data_rate_limited",
    message: "Too many data API requests from this client; slow down.",
  })!;
  return errorResponse(
    rejection.code,
    rejection.message,
    rejection.status,
    {},
    rejection.headers,
  );
}

/** Whether a concrete path is one of the chain-history routes
 * `dispatchChainHistoryRoute` answers (CHAIN_HISTORY_ROUTE_PATHS), matched by
 * the same anchored patterns it dispatches on. */
function isChainHistoryApiPath(pathname: string): boolean {
  return (
    BLOCKS_FEED_PATH_PATTERN.test(pathname) ||
    BLOCK_DETAIL_PATH_PATTERN.test(pathname) ||
    BLOCK_EXTRINSICS_PATH_PATTERN.test(pathname) ||
    BLOCK_EVENTS_PATH_PATTERN.test(pathname) ||
    BLOCK_CHAIN_EVENTS_PATH_PATTERN.test(pathname) ||
    EXTRINSICS_FEED_PATH_PATTERN.test(pathname) ||
    EXTRINSIC_DETAIL_PATH_PATTERN.test(pathname) ||
    pathname === "/api/v1/chain-events" ||
    pathname === "/api/v1/chain-events/stats" ||
    pathname === "/api/v1/export/chain-events"
  );
}

async function dispatchChainHistoryRoute(
  request: Request,
  env: Env,
  url: URL,
  ctx: Ctx = {},
  network: typeof DEFAULT_NETWORK = DEFAULT_NETWORK,
): Promise<Response | null> {
  const chain = chainNetworkId(network.id);
  const { pathname } = url;

  // Sub-resource (#1845) before detail before the feed; each pattern is anchored.
  const blockExtrinsicsMatch = BLOCK_EXTRINSICS_PATH_PATTERN.exec(pathname);
  if (blockExtrinsicsMatch) {
    const limited = await dataRouteRateLimit(
      request,
      env,
      ctx,
      "block-extrinsics",
    );
    if (limited) return limited;
    return withChainDetailEdgeCache(request, env, url, chain, ctx, () =>
      handleBlockExtrinsics(request, env, blockExtrinsicsMatch[1], url, chain),
    );
  }
  const blockEventsMatch = BLOCK_EVENTS_PATH_PATTERN.exec(pathname);
  if (blockEventsMatch) {
    const limited = await dataRouteRateLimit(request, env, ctx, "block-events");
    if (limited) return limited;
    return withChainDetailEdgeCache(request, env, url, chain, ctx, () =>
      handleBlockEvents(request, env, blockEventsMatch[1], url, chain),
    );
  }
  const blockDetailMatch = BLOCK_DETAIL_PATH_PATTERN.exec(pathname);
  if (blockDetailMatch) {
    const limited = await dataRouteRateLimit(request, env, ctx, "block");
    if (limited) return limited;
    return withChainDetailEdgeCache(request, env, url, chain, ctx, () =>
      handleBlock(request, env, blockDetailMatch[1], chain),
    );
  }
  if (BLOCKS_FEED_PATH_PATTERN.test(pathname)) {
    return handleBlocks(request, env, url, chain);
  }
  // Detail (more specific) before the feed; each pattern is anchored.
  const extrinsicDetailMatch = EXTRINSIC_DETAIL_PATH_PATTERN.exec(pathname);
  if (extrinsicDetailMatch) {
    const limited = await dataRouteRateLimit(request, env, ctx, "extrinsic");
    if (limited) return limited;
    return withChainDetailEdgeCache(request, env, url, chain, ctx, () =>
      handleExtrinsic(request, env, extrinsicDetailMatch[1], chain),
    );
  }
  if (EXTRINSICS_FEED_PATH_PATTERN.test(pathname)) {
    return handleExtrinsics(request, env, url, chain);
  }
  // The chain-events family (#8700). Routed through the same handler the bare
  // path uses, so parameter validation, cache key and tier labelling are
  // identical on both -- only the chain differs.
  if (
    pathname === "/api/v1/chain-events" ||
    // The bulk export (#11600). Listed HERE as well as in the unprefixed
    // dispatch because this function is what the capability matrix measures:
    // a path served on the bare route and absent here is reported as served on
    // testnet and 404s there, which is the failure
    // tests/network-capabilities.test.ts caught when it was missing.
    pathname === "/api/v1/export/chain-events" ||
    pathname === "/api/v1/chain-events/stats" ||
    BLOCK_CHAIN_EVENTS_PATH_PATTERN.test(pathname)
  ) {
    return handleChainEventsFamily(request, env, url, ctx, network);
  }
  return null;
}

// Handles an explicit /{network}/-prefixed request (URL already prefix-stripped).
// Only the registry artifact surfaces are network-partitioned; dynamic/AI/live
// features stay mainnet-only. testnet/local data is R2-only and may not exist yet
// — readArtifact then returns a clean 404 carrying the requested network.
async function handleNetworkScopedRequest(
  request: Request,
  env: Env,
  url: URL,
  network: typeof DEFAULT_NETWORK,
  ctx: Ctx = {},
): Promise<Response> {
  const isApiPath =
    url.pathname === "/api/v1" || url.pathname.startsWith("/api/v1/");

  // Mainnet-only live/D1 routes 404 under a network prefix regardless of HTTP
  // method — before the read-only gate so POST does not masquerade as 405.
  if (
    isApiPath &&
    network.id !== "local" &&
    isMainnetOnlyApiPath(url.pathname)
  ) {
    return errorResponse(
      "not_found",
      `${url.pathname} is only available on mainnet, not the ${network.id} network.`,
      404,
      { network: network.id },
    );
  }

  if (!["GET", "HEAD"].includes(request.method)) {
    return errorResponse(
      "method_not_allowed",
      "Only GET, HEAD, and OPTIONS are supported.",
      405,
      {},
      { allow: "GET, HEAD, OPTIONS" },
    );
  }

  // Local dev-mode: /api/v1/local returns the setup pointer (url is stripped, so
  // the network root is "/api/v1"); any data route under local is a clear no-data
  // 404 since metagraphed hosts nothing for a developer's local chain.
  if (network.id === "local") {
    if (url.pathname === "/api/v1") {
      return envelopeResponse(
        request,
        {
          data: LOCAL_NETWORK_INFO,
          meta: {
            network: "local",
            contract_version: contractVersion(env),
            source: "static",
          },
        },
        "short",
      );
    }
    return errorResponse(
      "not_found",
      "The local network is a client-side developer chain — metagraphed hosts no data for it. GET /api/v1/local for setup guidance before pointing your SDK/RPC at your own local node.",
      404,
      { network: "local" },
    );
  }

  if (isApiPath) {
    if (isMainnetOnlyApiPath(url.pathname)) {
      return errorResponse(
        "not_found",
        `${url.pathname} is only available on mainnet, not the ${network.id} network.`,
        404,
        { network: network.id },
      );
    }
    const resolved = await resolveSubnetSlugRoute(
      env,
      url,
      Date.now(),
      network,
    );
    if (resolved.notFound) {
      return errorResponse(
        "subnet_not_found",
        `No subnet matches the slug "${resolved.slug}" on the ${network.id} network.`,
        404,
        { slug: resolved.slug, network: network.id },
      );
    }
    // Re-check after slug→netuid resolution: a slug-form per-subnet route (e.g.
    // /subnets/<slug>/health/trends) only reveals itself as a mainnet-only
    // dynamic route once the numeric netuid is filled in. Gate it explicitly
    // rather than relying on a downstream R2 miss.
    if (isMainnetOnlyApiPath(resolved.url.pathname)) {
      return errorResponse(
        "not_found",
        `${resolved.url.pathname} is only available on mainnet, not the ${network.id} network.`,
        404,
        { network: network.id },
      );
    }
    // Live chain-storage routes (#8700). These are answered from the network's
    // own RPC rather than from an R2 artifact, so they are dispatched here
    // instead of falling through to handleApiRequest, which only knows how to
    // read artifacts. Everything below reaches the SAME handler the bare
    // mainnet path uses — the only difference is the network argument, so the
    // two paths cannot drift in shape, only in which chain they read.
    const liveChainResponse = await dispatchLiveChainRoute(
      request,
      env,
      resolved.url,
      ctx,
      network,
    );
    if (liveChainResponse) return liveChainResponse;

    // Projection-backed routes first: /blocks/summary is an exact match here
    // and a `{ref}` block detail to the history table below, so the order is
    // load-bearing exactly as it is inside that table.
    const projectionResponse = await dispatchProjectionRoute(
      request,
      env,
      resolved.url,
      ctx,
      network,
    );
    if (projectionResponse) return projectionResponse;

    const chainHistoryResponse = await dispatchChainHistoryRoute(
      request,
      env,
      resolved.url,
      ctx,
      network,
    );
    if (chainHistoryResponse) return chainHistoryResponse;

    return handleApiRequest(request, env, resolved.url, network, ctx);
  }

  if (
    url.pathname.startsWith("/metagraph/") &&
    url.pathname.endsWith(".json")
  ) {
    return handleRawArtifactRequest(request, env, url, network);
  }

  return errorResponse(
    "not_found",
    `No network-scoped route matched this path on the ${network.id} network.`,
    404,
    { network: network.id },
  );
}

async function handleRawArtifactRequest(
  request: Request,
  env: Env,
  url: URL,
  network: typeof DEFAULT_NETWORK = DEFAULT_NETWORK,
) {
  const matched = matchRawArtifact(url.pathname);
  if (!matched) {
    return errorResponse(
      "not_found",
      "No public artifact contract matched this path.",
      404,
      {
        artifact_path: url.pathname,
      },
    );
  }

  const networkPath = artifactPathForNetwork(url.pathname, network);
  // Current-state health artifacts are retired on every network prefix — the
  // live-only policy (#490/#498) is not mainnet-specific. Match the canonical
  // path (prefix already stripped by resolveNetworkPrefix); networkPath is only
  // the partitioned R2 key used in the error payload.
  if (RETIRED_CURRENT_HEALTH_ARTIFACT_PATTERN.test(url.pathname)) {
    return errorResponse(
      "retired_artifact",
      "Current-state health artifacts are retired; use the live API health endpoints instead.",
      410,
      { artifact_path: networkPath },
    );
  }
  // Computed-live artifacts with UNBOUNDED parameters have no file at any key
  // and never will -- {ref}/{ss58}/{hash} span every block, account and
  // extrinsic that has ever existed, so the build cannot enumerate them and
  // scripts/bake-computed-artifacts.ts explicitly does not try.
  //
  // Reading R2 to discover that cost a GetObject miss per request (two when the
  // KV pointer names a run prefix, via readR2Object's `latest/` recovery read)
  // and answered a 404 that was knowable from the contract without asking.
  // /metagraph/blocks/{ref}.json is the one that showed up: the site's own block
  // pages render it as a real link, so crawlers walk it continuously, and it was
  // the single largest source of R2 errors in the Worker log (#9485).
  //
  // Same posture as the retired-health branch above -- decide from the contract,
  // before any store is touched -- but a 404 rather than a 410: the resource is
  // not gone, it is served live at the route named in the payload.
  const liveRoute = liveOnlyArtifactRoute(matched.path);
  if (liveRoute) {
    return errorResponse(
      "artifact_computed_live",
      `This artifact is computed live and is never written as a file. Fetch ${liveRoute} instead.`,
      404,
      { artifact_path: networkPath, live_route: liveRoute },
    );
  }
  const artifact = await readArtifact(env, networkPath);
  if (!artifact.ok) {
    return errorResponse(artifact.code, artifact.message, artifact.status, {
      artifact_path: networkPath,
    });
  }
  // Bounded computed routes can still have older stored objects. Apply the
  // same provenance policy as service responses before publish stamping.
  const route = API_ROUTES.find((entry) => entry.id === matched.id);
  const routePath = route?.path ?? "";
  const capitalPolicy = hasNeuronCapitalPolicy(routePath);
  const normalized = capitalPolicy
    ? rowOf(artifact.data) === null
      ? null
      : normalizeNeuronCapitalForRoute(routePath, artifact.data as Row)
    : (artifact.data as Row);
  if (capitalPolicy && normalized === null) {
    return errorResponse(
      "artifact_principal_unavailable",
      "Stored rankings do not establish holdings or principal; use the live API endpoints.",
      503,
      { artifact_path: networkPath },
    );
  }
  // Live per-endpoint health overlay: raw artifacts that embed the shared
  // EndpointResource list (endpoints.json, subnets/{n}.json, profiles/{n}.json,
  // provider endpoints) must not serve build-time operational health as fresh.
  // Overlay the 15-minute cron snapshot so direct /metagraph/*.json fetchers see
  // the same live status the /api/v1 routes do; surfaces with no live reading
  // read `unknown`. Mainnet-only (live store is mainnet) and gated to artifacts
  // that actually carry probed endpoints.
  let data = normalized as Row;
  if (
    network.isDefault &&
    Array.isArray(data?.endpoints) &&
    data.endpoints.some((endpoint: Row) => endpoint?.surface_id)
  ) {
    const liveSnapshot = await resolveLiveHealth({
      readHealthKv: readHealthKv,
      env,
    });
    data = overlayArtifactEndpoints(data, liveSnapshot) ?? data;
  }
  // The raw artifact path has no envelope. Artifacts bake a deterministic epoch
  // `generated_at` marker (issue #349) so their bytes don't churn; stamp the real
  // publish time onto the served body's generated_at (and a header) so direct
  // fetchers of /metagraph/*.json see the true date. Operational-health fields are
  // overlaid live (above).
  const pub = await publishedAt(env);
  if (
    pub &&
    data &&
    typeof data === "object" &&
    !Array.isArray(data) &&
    "generated_at" in data
  ) {
    data = { ...data, generated_at: pub };
  }
  const body = JSON.stringify(data);
  const headers = apiHeaders("standard");
  headers.set("content-type", JSON_CONTENT_TYPE);
  headers.set(X_METAGRAPH_ARTIFACT_SOURCE_HEADER, artifact.source);
  // #8287: expose HOW the key resolved, so a scheduled public probe can tell a
  // healthy manifest read from one limping on the pointer-miss fallback without
  // needing log access or credentials.
  if (artifact.resolution) {
    headers.set(X_METAGRAPH_ARTIFACT_RESOLUTION_HEADER, artifact.resolution);
  }
  headers.set("x-metagraph-storage-tier", artifact.storage_tier);
  if (pub) {
    headers.set("x-metagraph-published-at", pub);
  }
  headers.set("etag", await weakEtag(body));
  if (ifNoneMatchSatisfied(request, headers.get("etag") ?? "")) {
    return new Response(null, { status: 304, headers });
  }
  return new Response(request.method === "HEAD" ? null : body, {
    status: 200,
    headers,
  });
}

const DEFAULT_NETWORK = NETWORKS.mainnet;

// `local` is a per-developer subtensor metagraphed cannot enumerate or host, so
// instead of registry data /api/v1/local returns the setup pointer: point your
// SDK/RPC at the local node and use mainnet/testnet here as the reference
// registry. (cosmos.directory similarly can't host a developer's local chain.)
const LOCAL_NETWORK_INFO = {
  network: "local",
  mode: "client-side",
  note: "Local is a per-developer subtensor you run yourself — metagraphed hosts no subnet data for it. Point your Bittensor SDK / RPC at your local node; use the mainnet and testnet registries here as the reference.",
  rpc: { network_arg: "local" },
  // The full develop-before-mainnet path (issue #354): stand up a local chain,
  // create a subnet on it, point your code at it, then graduate to testnet and
  // mainnet. Uses the official opentensor/subtensor localnet (it generates the
  // chain-spec + funded keys correctly) rather than a bespoke spec.
  quickstart: {
    summary:
      "Stand up a local Bittensor chain, create a subnet on it, and point your SDK at it — develop and test everything before you touch testnet or mainnet.",
    steps: [
      {
        step: 1,
        title: "Run a local chain",
        run: "git clone https://github.com/opentensor/subtensor && cd subtensor && ./scripts/localnet.sh --no-purge",
        detail:
          "Starts a local subtensor WebSocket endpoint with sudo, fast blocks, and pre-funded Alice/Bob keys (free TAO). First run compiles the node (needs the Rust toolchain + build deps).",
      },
      {
        step: 2,
        title: "Install the CLI + SDK",
        run: "pip install bittensor bittensor-cli",
        detail:
          "btcli drives chain operations; the bittensor SDK is what your miner/validator/app imports.",
      },
      {
        step: 3,
        title: "Fund a wallet + create a subnet on the local chain",
        run: "btcli wallet faucet --network local && btcli subnet create --network local",
        detail:
          "The faucet tops up free local TAO; subnet create registers a new netuid on your local chain (instant, free to iterate on).",
      },
      {
        step: 4,
        title: "Register + point your code at it",
        run: "btcli subnet register --netuid <N> --network local",
        detail:
          "Then in code: bt.SubtensorApi(network='local') (or bt.subtensor(network='local')). Everything you'd do on mainnet works here first.",
      },
      {
        step: 5,
        title: "Graduate to testnet, then mainnet",
        run: "Re-run with --network test, then --network finney.",
        detail:
          "Use /api/v1/testnet/subnets as the testnet reference and the mainnet registry here as production; /api/v1/lineage tracks which testnet subnets have graduated to mainnet.",
      },
    ],
  },
  reference: {
    testnet_subnets: "/api/v1/testnet/subnets",
    mainnet_subnets: "/api/v1/subnets",
    lineage: "/api/v1/lineage",
  },
  setup: {
    sdk: "Python bittensor SDK: bt.SubtensorApi(network='local') (or bt.subtensor(network='local')).",
    run_local_chain:
      "Run a local subtensor node (the Subtensor repo's localnet script) to expose your own local WebSocket endpoint with sudo + fast blocks and free TAO.",
  },
  guide: "/skills/bittensor/SKILL.md",
};
// Only an /api/v1/ or /metagraph/ path whose first segment is a known network
// alias is treated as network-scoped; real routes (subnets, providers, …) never
// collide with the alias set, so this never shadows an existing path.
const NETWORK_PREFIX_PATTERN =
  /^\/(api\/v1|metagraph)\/(mainnet|finney|testnet|test|local)(\/.*|$)/;

// Splits explicit /{network}/ prefixes off the path. Default-network aliases
// (mainnet/finney) are canonicalized iteratively so repeated aliases preserve
// the old bare-route dispatch without recursively re-entering handleRequest. If
// a non-default prefix remains after default alias normalization, it is returned
// for the network-scoped artifact handler. Bare paths resolve to mainnet with
// the URL unchanged (explicit:false) — the zero-regression default.
function resolveNetworkPrefix(url: URL) {
  let rewritten = url;
  let explicit = false;

  while (true) {
    const match = NETWORK_PREFIX_PATTERN.exec(rewritten.pathname);
    if (!match) {
      return { network: DEFAULT_NETWORK, url: rewritten, explicit };
    }

    const network = (NETWORKS as Record<string, typeof DEFAULT_NETWORK>)[
      match[2]
    ];
    const nextUrl = new URL(rewritten);
    nextUrl.pathname = `/${match[1]}${match[3] && match[3] !== "/" ? match[3] : ""}`;
    explicit = true;

    if (!network.isDefault) {
      return { network, url: nextUrl, explicit };
    }

    rewritten = nextUrl;
  }
}

// Inserts the network key segment for non-default networks, so the artifact read
// targets metagraph/{prefix}/...  (/metagraph/subnets.json + testnet ->
// /metagraph/testnet/subnets.json). Mainnet (prefix "") is a no-op.
function artifactPathForNetwork(
  artifactPath: string,
  network: typeof DEFAULT_NETWORK = DEFAULT_NETWORK,
) {
  if (!network || !network.prefix) {
    return artifactPath;
  }
  return artifactPath.replace(
    /^\/metagraph\//,
    `/metagraph/${network.prefix}/`,
  );
}

// Re-inserts the /{network}/ segment that resolveNetworkPrefix strips before
// dispatch, so a self-referential link (e.g. the pagination Link header) stays
// on the network the client asked for. Mainnet (prefix "") is a no-op.
function networkPublicUrl(url: URL, network: typeof DEFAULT_NETWORK) {
  if (!network.prefix) {
    return url;
  }
  const publicUrl = new URL(url);
  publicUrl.pathname = publicUrl.pathname.replace(
    /^\/(api\/v1|metagraph)(\/|$)/,
    `/$1/${network.prefix}$2`,
  );
  return publicUrl;
}

// Friendly per-subnet routes: /api/v1/subnets/<slug>/... resolves to the netuid
// (e.g. /api/v1/subnets/allways → /api/v1/subnets/7). Worker-only — the slug→
// netuid map is read from the served subnets.json and cached per isolate; no new
// committed artifact or route contract.
const SUBNET_SLUG_ROUTE_PATTERN = /^\/api\/v1\/subnets\/([^/]+)(\/.*)?$/;
const SUBNET_SLUG_INDEX_TTL_MS = 300_000;
// Per-network slug→netuid index, keyed by network.id (slugs/netuids differ across
// chains — testnet SN-N is unrelated to mainnet SN-N).
const subnetSlugIndexByNetwork = new Map(); // network.id -> { map, builtAt }

// Leaderboards/compare profiles projection cache lives in analytics-routes.ts.

// KV_HEALTH_META is written by the health cron (~15 min cadence) and read by
// every analytics handler (percentiles, incidents, trends, uptime, trajectory,
// leaderboards). Each handler reads it independently; this in-isolate memo
// collapses repeated per-request KV reads on warm isolates — same pattern as
// latestPointer (#367) and readRpcPoolArtifact (#1309). Null results are not
// cached so a transient cold KV does not stay sticky.
export const HEALTH_META_KV_TTL_MS = 60_000;
const healthMetaKvMemo = coalescedReadMemo(
  (env: Env) => readHealthKv(env, KV_HEALTH_META),
  HEALTH_META_KV_TTL_MS,
);

export async function readHealthMetaKv(
  env: Env,
  now: number = Date.now(),
): Promise<Row | null> {
  return (await healthMetaKvMemo.read(env, now)) as Row | null;
}

// Wire the api.ts-local snapshot-meta reader into the extracted analytics module
// (workers/request-handlers/analytics.ts, #1763). The analytics handlers + their
// edge-cache guard own the store-fallback state; they only need this one in-isolate
// memoized KV read, which stays here because the deferred handler clusters and a
// test import it from api.ts. Injecting the stable reference (rather than having
// analytics.ts import it back) keeps the two modules from importing each other.
configureAnalytics({ readHealthMetaKv, readEconomicsCurrentKv });

// Same wiring for the extracted RPC-proxy module (workers/request-handlers/
// rpc-proxy.ts, #1763): handleRpcUsage needs the in-isolate snapshot-meta read
// for its observed_at stamp. Injecting the stable reference keeps rpc-proxy.ts
// from importing api.ts back (it owns the RPC_HEALTH breaker + pool-artifact memo
// itself). #8522: recordApiKeyUsage is injected the same way so the state-query
// tiered checkpoint can record keyed usage without an import cycle.
configureRpcProxy({ readHealthMetaKv, recordApiKeyUsage });

// economics:current is a large blob (one row per subnet) that resolveLiveEconomics
// reads on every /api/v1/economics request AND every /api/v1/subnets/{netuid}
// request (the per-subnet economics overlay, #1308). Neither route is edge-cached
// for the live overlay, so a warm isolate re-fetches + re-parses the same blob per
// request. Memoize the read in-isolate — same pattern as readHealthMetaKv (#1375),
// readRpcPoolArtifact (#1309), latestPointer (#367). Safe: resolveLiveEconomics
// re-validates the blob's captured_at freshness against the live clock on every
// call, so the 60 s memo (≪ the 8 h freshness window) never extends how long a
// stale blob can serve. Null results are not cached so a transient cold KV does
// not stay sticky; keyed on env so tests / multi-binding callers never cross-read.
export const ECONOMICS_CURRENT_KV_TTL_MS = 60_000;
const economicsCurrentKvMemo = coalescedReadMemo(
  (env: Env) => readHealthKv(env, KV_ECONOMICS_CURRENT),
  ECONOMICS_CURRENT_KV_TTL_MS,
);

export async function readEconomicsCurrentKv(
  env: Env,
  now: number = Date.now(),
): Promise<Row | null> {
  return (await economicsCurrentKvMemo.read(env, now)) as Row | null;
}

// Chain-event index heartbeat. Memoized per-isolate at a short TTL so repeated
// /health probes on a warm isolate do not re-query per request; a null result
// is NOT memoized, so a cold or unbound store stays re-queried.
//
// READS D1, NOT DATA_API (#8700). This asked the DATA_API binding for
// `/api/v1/chain-events?limit=1` and took the newest row's block+timestamp. That
// binding's Postgres store was destroyed (#9186/#9193), so the call could only
// 503 and the health payload published `chain_events: {null, null, null}` --
// "the index has no heartbeat at all" -- every time, verified live 2026-08-04.
//
// the store's `chain_detail_blocks` is the right source rather than merely a working
// one: this field documents itself as the LIVE-FOLLOW streamer's heartbeat
// (~12-30s while it runs), and that lane is exactly what fills this table. The
// lakehouse feed would answer too, but it is the wrong clock -- an hourly decode
// lane -- and every probe would pay a bounded-window R2 SQL scan for it.
// tests/health-chain-events-cache.test.ts holds the memo behaviour.
export const CHAIN_EVENTS_DB_TTL_MS = 30_000;
let chainEventsDbMemo: { env: Env | null; value: unknown; expiresAt: number } =
  { env: null, value: null, expiresAt: 0 };

registerModuleStateReset("workers/api.ts:chainEventsDbMemo", () => {
  chainEventsDbMemo = { env: null, value: null, expiresAt: 0 };
});

export async function readChainEventsDb(
  env: Env,
  now: number = Date.now(),
): Promise<Row | null> {
  if (chainEventsDbMemo.env === env && now < chainEventsDbMemo.expiresAt) {
    return chainEventsDbMemo.value as Row | null;
  }
  let value = null;
  try {
    // THROUGH THE WATCHDOG'S OWN READER, not a second copy of its SQL: this
    // endpoint publishes the number and the watchdog alerts on it, and two
    // queries would drift apart silently, each looking correct alone.
    const head = await readChainDetailHead(env);
    // A blank or zero timestamp is ABSENT, not the epoch: Number(null) is 0,
    // which would publish an age of 56 years instead of "no heartbeat".
    if (head.latestObservedAtMs && head.latestObservedAtMs > 0) {
      value = { block: head.headBlock, at: head.latestObservedAtMs };
    }
  } catch {
    value = null;
  }
  if (value !== null) {
    chainEventsDbMemo = { env, value, expiresAt: now + CHAIN_EVENTS_DB_TTL_MS };
  }
  return value;
}

configureAnalyticsRoutes({ readHealthMetaKv, readEconomicsCurrentKv });

// See src/module-state-registry.ts. This module owns both the env-keyed
// in-isolate memos and the production wiring for the three handler modules
// above. Resets run in module-evaluation order and api.ts evaluates LAST (it
// imports all three), so this reset re-wires production immediately after each
// handler module has dropped back to its unwired placeholders — leaving the
// process in exactly the state a fresh import would produce.
registerModuleStateReset("workers/api.ts", () => {
  reportAccountIdentitySyncFailure.reset();
  healthMetaKvMemo.reset();
  economicsCurrentKvMemo.reset();
  chainEventsDbMemo = { env: null, value: null, expiresAt: 0 };
  subnetSlugIndexByNetwork.clear();
  configureAnalytics({ readHealthMetaKv, readEconomicsCurrentKv });
  configureRpcProxy({ readHealthMetaKv, recordApiKeyUsage });
  configureAnalyticsRoutes({ readHealthMetaKv, readEconomicsCurrentKv });
});

async function resolveSubnetSlugRoute(
  env: Env,
  url: URL,
  now: number = Date.now(),
  network: typeof DEFAULT_NETWORK = DEFAULT_NETWORK,
): Promise<
  | { url: URL; notFound?: undefined; slug?: undefined }
  | { url?: undefined; notFound: true; slug: string }
> {
  const match = SUBNET_SLUG_ROUTE_PATTERN.exec(url.pathname);
  // Not a per-subnet route, or already a numeric netuid → pass through.
  if (!match || /^\d+$/.test(match[1])) {
    return { url };
  }
  const slug = decodeSlugPathSegment(match[1]);
  if (slug === null) {
    return { notFound: true, slug: match[1] };
  }
  const netuid = await lookupSubnetNetuid(env, slug, now, network);
  if (netuid === null) {
    return { notFound: true, slug };
  }
  const rewritten = new URL(url);
  rewritten.pathname = `/api/v1/subnets/${netuid}${match[2] || ""}`;
  return { url: rewritten };
}

function decodeSlugPathSegment(segment: string) {
  try {
    return decodeURIComponent(segment);
  } catch (error) {
    if (error instanceof URIError) {
      return null;
    }
    throw error;
  }
}

async function lookupSubnetNetuid(
  env: Env,
  slug: string,
  now: number = Date.now(),
  network: typeof DEFAULT_NETWORK = DEFAULT_NETWORK,
) {
  const cached = subnetSlugIndexByNetwork.get(network.id);
  if (!cached || now - cached.builtAt > SUBNET_SLUG_INDEX_TTL_MS) {
    const artifact = await readArtifact(
      env,
      artifactPathForNetwork("/metagraph/subnets.json", network),
    );
    const artifactData = artifact.ok ? (artifact.data as Row) : null;
    if (artifact.ok && Array.isArray(artifactData?.subnets)) {
      const map = new Map();
      // Curated slug is canonical — map it first for every subnet.
      for (const subnet of artifactData!.subnets) {
        if (
          typeof subnet.slug === "string" &&
          Number.isInteger(subnet.netuid)
        ) {
          map.set(subnet.slug.toLowerCase(), subnet.netuid);
        }
      }
      // Then the chain-name native_slug (e.g. "apex") fills any key it doesn't
      // already own, so subnets resolve by the name agents discover them by —
      // essential on testnet, where there are no curated overlay slugs. A
      // curated slug always wins a collision, and duplicate native slugs are
      // suppressed so ambiguous aliases cannot resolve by artifact order.
      const nativeSlugCounts = new Map();
      for (const subnet of artifactData!.subnets) {
        if (
          typeof subnet.native_slug === "string" &&
          Number.isInteger(subnet.netuid)
        ) {
          const key = subnet.native_slug.toLowerCase();
          nativeSlugCounts.set(key, (nativeSlugCounts.get(key) || 0) + 1);
        }
      }
      for (const subnet of artifactData!.subnets) {
        if (
          typeof subnet.native_slug === "string" &&
          Number.isInteger(subnet.netuid)
        ) {
          const key = subnet.native_slug.toLowerCase();
          if (!map.has(key) && nativeSlugCounts.get(key) === 1) {
            map.set(key, subnet.netuid);
          }
        }
      }
      subnetSlugIndexByNetwork.set(network.id, { map, builtAt: now });
    } else if (!cached) {
      // Could not load the index and have no prior copy — leave unresolved.
      return null;
    }
  }
  const netuid = subnetSlugIndexByNetwork
    .get(network.id)
    ?.map.get(slug.toLowerCase());
  return Number.isInteger(netuid) ? netuid : null;
}

// THE ALIAS OVERLAY HAS NO SOURCE (#10190), and these two wrappers now say so.
//
// They synthesised an internal /api/v1/internal/subnet-identity-aliases request
// and forwarded it under METAGRAPH_SUBNET_IDENTITY_SOURCE. That flag reads
// "retired" in every deployed config and is absent from FORWARDABLE_TIER_FLAGS,
// so the request was built, the tier declined, and `?? []` supplied the answer --
// every time. The URL construction goes with the read: building a request nobody
// sends is the part that made this look like a live tier.
//
// The alias list is therefore empty, which is exactly what it has published since
// the flag was retired. The derive helpers stay because they own the shape, and
// because a real source (a direct read of subnet_identity_history's earlier
// names) drops straight into them.
function loadPreviouslyKnownAsTiered(
  netuid: number,
  // The name comes off an artifact row, so it is whatever that row carried.
  // `derivePreviouslyKnownAs` compares it as a string and tolerates the rest.
  currentName: unknown,
) {
  return derivePreviouslyKnownAs([], currentName);
}

function loadPreviouslyKnownAsForNetuidsTiered(entries: Row[]) {
  return deriveNetuidGroupedAliases([], entries);
}

async function handleApiRequest(
  request: Request,
  env: Env,
  url: URL,
  network: typeof DEFAULT_NETWORK = DEFAULT_NETWORK,
  ctx: Ctx = {},
) {
  const matched = matchRoute(url.pathname);
  if (!matched) {
    const malformed = malformedPathParameter(url.pathname);
    if (!malformed) {
      return errorResponse("not_found", "No API route matched this path.", 404);
    }
    const { route, parameter, expected } = malformed;
    return errorResponse(
      "not_found",
      `The ${parameter} in this path is malformed: ${route} takes ${expected}.`,
      404,
      { route, parameter },
    );
  }
  const artifactPath = artifactPathForNetwork(matched.artifactPath, network);
  const wantsCsv = matched.csvResponse === true && csvRequested(url, request);
  const checkedCatalog = url.searchParams.has("page_snapshot");
  // Generic stored bodies cannot establish requested identities or history
  // scope. Variants must reach the live handler before any cache or read.
  // A matched route comes from the same published contract table.
  if (hasNeuronCapitalPolicy(contractPathForPathname(url.pathname)!)) {
    return errorResponse(
      "artifact_computed_live",
      "This route is served by its live handler; use the canonical API path without a trailing slash.",
      404,
      { artifact_path: artifactPath },
    );
  }
  // Edge-cache idempotent GETs for pure static-artifact routes (mirrors the
  // RPC-proxy Cache API pattern). Live-overlay routes are excluded by route id,
  // not by whether live data happened to be available for this request, so cold
  // KV/store fallback responses cannot seed stale operational metadata.
  // The key namespaces by network + contract version so a deploy or a network
  // switch can never serve a cross-version body; the response's own
  // cache-control max-age bounds staleness.
  const edgeCacheable =
    request.method === "GET" &&
    !wantsCsv &&
    !checkedCatalog &&
    isStaticEdgeCacheEligible(matched, network)
      ? cacheableWith(
          new Request(
            `https://edge-cache.metagraph.sh/${network.id}/${encodeURIComponent(
              contractVersion(env),
            )}${url.pathname}${canonicalCacheSearch(url, matched)}`,
          ),
        )
      : null;
  // Live-overlay collection cache (the large /api/v1/endpoints index). Excluded
  // from the static edge cache above, but its overlay only changes when the
  // 2-min cron writes a new health snapshot, so cache it keyed on last_run_at —
  // turning a per-request R2-GET + parse + 3-pass overlay + 1.43 MB re-stringify
  // + SHA-256 into at-most-once-per-cron-tick, staleness bounded to one interval.
  const overlayCacheStore =
    request.method === "GET" &&
    !wantsCsv &&
    !checkedCatalog &&
    network.isDefault &&
    CACHEABLE_OVERLAY_ROUTE_IDS.has(matched.id)
      ? edgeCacheStore()
      : null;
  /** Set only once a real `last_run_at` gives it a key -- see below. */
  let overlayCacheable: { store: Cache; key: Request } | null = null;
  if (overlayCacheStore) {
    // Cheap KV read of just the snapshot time; on a hit this + the cache match
    // is the whole request (no R2 GET / overlay / re-stringify).
    const opMeta = await readHealthMetaKv(env);
    const lastRunAt = stringOf(opMeta?.last_run_at);
    if (lastRunAt) {
      overlayCacheable = {
        store: overlayCacheStore,
        key: new Request(
          `https://edge-cache.metagraph.sh/overlay/${network.id}/${encodeURIComponent(
            contractVersion(env),
          )}/${encodeURIComponent(lastRunAt)}${url.pathname}${canonicalCacheSearch(url, matched)}`,
        ),
      };
      const overlayHit = await cacheRead(overlayCacheable);
      if (overlayHit) {
        if (ifNoneMatchSatisfied(request, overlayHit.headers.get("etag"))) {
          return withCacheStatus(
            new Response(null, { status: 304, headers: overlayHit.headers }),
            "hit",
          );
        }
        return withCacheStatus(overlayHit, "hit");
      }
    }
  }
  if (edgeCacheable) {
    const hit = await cacheRead(edgeCacheable);
    if (hit) {
      // Honour conditional requests against the cached body's weak ETag so
      // polling agents still get a 304 on a warm cache (mirrors envelopeResponse).
      if (ifNoneMatchSatisfied(request, hit.headers.get("etag"))) {
        return withCacheStatus(
          new Response(null, { status: 304, headers: hit.headers }),
          "hit",
        );
      }
      return withCacheStatus(hit, "hit");
    }
  }
  // Mainnet (default) reads the unprefixed artifact (no-op); non-default networks
  // read metagraph/{prefix}/… — see artifactPathForNetwork.

  // Live operational-health overlay (Phase 3): current health is live-only.
  // Static current-health artifacts are not read for mainnet health routes, so
  // stale R2 objects left behind by earlier publishes cannot affect responses.
  let artifact: StorageReadResult;
  let live: Row | null = null;
  // A route with no live overlay only projects its artifact (filters, pages,
  // `?fields=`, `?sections=` and the endpoint overlay all copy), so it reads
  // the parsed object the process shares by sha256 instead of moving and
  // parsing the whole body per request (#13565). The overlay routes keep
  // their own copy.
  const sharedRead = { shared: isStaticEdgeCacheEligible(matched, network) };
  if (!network.isDefault) {
    // Non-default networks serve only the static partitioned artifact; the live
    // KV/D1 health overlay is mainnet-only.
    artifact = await readArtifact(env, artifactPath, sharedRead);
  } else if (matched.id === "health") {
    // Live-only global operational health: KV health:current → Postgres tier
    // (D1 fully eliminated, 2026-07-17), and an explicit `unknown` global when
    // the live store is cold. There is no stored health summary to fall back
    // to (live-only).
    live = {
      data: await loadGlobalOperationalHealth(
        {
          env,
          readHealthKv,
        },
        { contractVersion: (e: Env) => contractVersion(e) },
      ),
    };
    artifact = NO_STORED_ARTIFACT;
  } else if (matched.id === "subnet-health") {
    artifact = NO_STORED_ARTIFACT;
    live = await liveHealthOverlay(env, matched, null);
    // Per-subnet health is live-only too: never 404 on a cold store — serve an
    // explicit `unknown` payload instead of the (now absent) static artifact.
    if (!live) {
      live = { data: unknownSubnetHealth(Number(matched.params.netuid)) };
    }
  } else if (matched.id === "economics") {
    // Economics: prefer the live KV 'economics:current' blob (fresh, on-contract,
    // integrity-checked); fall back to the committed R2 economics.json when KV is
    // cold/stale/invalid. Unlike health this keeps the R2 artifact as a real
    // fallback, so it can never 404.
    live = await resolveLiveEconomics({
      readHealthKv: (e) => readEconomicsCurrentKv(e),
      env,
      contractVersion: contractVersion(env),
    });
    artifact = live
      ? NO_STORED_ARTIFACT
      : await readArtifact(env, artifactPath);
  } else {
    artifact = await withRegistryState(
      env,
      artifactPath,
      await readArtifact(env, artifactPath, sharedRead),
      () => readArtifact(env, "/metagraph/subnets.json", { shared: true }),
    );
    live = await liveHealthOverlay(
      env,
      matched,
      artifact.ok ? rowOf(artifact.data) : null,
    );
  }

  if (!artifact.ok && !live) {
    return errorResponse(artifact.code, artifact.message, artifact.status);
  }

  /**
   * The STORED body, or null when this response has no artifact behind it.
   *
   * Narrowed once. `artifact.data` only exists on the success arm, and three
   * separate places downstream re-derived that -- the base body, the
   * contract-staleness read, and (through `.source`) the envelope's `meta`.
   * Each of those was its own `artifact.ok ?` while the read answered `any`,
   * so each was free to disagree with the others about what an absent
   * artifact means (#10782).
   */
  const storedData: Row | null = artifact.ok ? rowOf(artifact.data) : null;

  // The response body being shaped: an object or null. Every use below either
  // spreads it or reads a field off it, which is what `Row` says and
  // `unknown` does not.
  let baseData: Row | null = live ? rowOf(live.data) : storedData;
  let economicsOverlaid = false;
  // Spot on every economics row (#9408 completion): the detail card and the
  // leaderboards already derive spot_price_tao at serve time; the full blob was
  // the one surface still without it. Both tiers pass through this point.
  if (matched.id === "economics") {
    baseData = withSpotPricedEconomics(baseData as Row) as typeof baseData;
    // USD twins at the SAME seam (#10381): both tiers have converged by here,
    // so this reaches the live KV blob and the R2 fallback without either
    // producer changing. The reading comes from KV rather than Neon because
    // this route otherwise touches no database -- see KV_TAO_USD_CURRENT.
    baseData = withAlphaUsdEconomics(
      baseData as Row,
      await readTaoUsdCurrentKv(env),
      Date.now(),
    ) as typeof baseData;
  }
  // Per-subnet economics overlay (#1308): attach the live economics row so
  // /api/v1/subnets/{netuid} carries validator/miner counts, registration, stake
  // and alpha price in one call. Null-safe — a cold/stale economics tier leaves
  // the detail unchanged. Served live (not baked) so it never churns the artifact.
  if (
    network.isDefault &&
    matched.id === "subnet-detail" &&
    baseData &&
    typeof baseData === "object"
  ) {
    const liveEconomics = await resolveLiveEconomics({
      readHealthKv: (e) => readEconomicsCurrentKv(e),
      env,
      contractVersion: contractVersion(env),
    });
    // `overlaySubnetEconomics` returns its input unchanged when there is
    // nothing to overlay, so falling back to `baseData` keeps that path; what
    // it does NOT do is return null for a row it was handed, which is why the
    // reads below were safe and said so nowhere.
    const overlaid =
      rowOf(
        overlaySubnetEconomics(
          baseData,
          liveEconomics?.data,
          Number(matched.params.netuid),
        ),
      ) ?? baseData;
    economicsOverlaid = overlaid !== baseData;
    const nested = rowOf(overlaid.subnet);
    const aliasTarget = nested ?? overlaid;
    const aliasNames = loadPreviouslyKnownAsTiered(
      Number(matched.params.netuid),
      aliasTarget.native_name ?? aliasTarget.name,
    );
    baseData = nested
      ? { ...overlaid, subnet: overlayPreviouslyKnownAs(nested, aliasNames) }
      : rowOf(overlayPreviouslyKnownAs(overlaid, aliasNames));
  }
  // Identity-history aliases are store-backed and independent of the live health KV
  // overlay — apply them whenever the catalog artifact is served (static or live).
  if (
    network.isDefault &&
    matched.id === "agent-catalog-subnet" &&
    baseData &&
    typeof baseData === "object"
  ) {
    const aliasNames = loadPreviouslyKnownAsTiered(
      Number(matched.params.netuid),
      baseData.name,
    );
    baseData = rowOf(overlayPreviouslyKnownAs(baseData, aliasNames));
  }
  if (
    network.isDefault &&
    matched.id === "agent-catalog" &&
    baseData &&
    rowsOf(baseData.subnets).length
  ) {
    const catalogSubnets = rowsOf(baseData.subnets);
    const aliasMap = loadPreviouslyKnownAsForNetuidsTiered(catalogSubnets);
    baseData = {
      ...baseData,
      // `aliasMap` is keyed by INTEGER netuid -- deriveNetuidGroupedAliases
      // filters on `Number.isInteger` -- so an entry without one has no
      // aliases by construction, and this says that instead of indexing the
      // map with whatever the artifact held.
      subnets: catalogSubnets.map((entry) => {
        const netuid = intOf(entry.netuid);
        return overlayPreviouslyKnownAs(
          entry,
          (netuid === null ? undefined : aliasMap.get(netuid)) ?? [],
        );
      }),
    };
  }
  // The live tier names its own source; the two fallbacks below it are the
  // artifact's. Read `live` first because an artifact that FAILED to read
  // implies a live overlay (the guard above returned otherwise) -- but the
  // reads stay null-safe rather than asserting that, so a future edit to the
  // guard shows up as a wrong-looking source rather than a thrown request.
  const liveSource =
    stringOf(live?.source) ??
    stringOf(baseData?.health_source) ??
    LIVE_CRON_PROBER;
  const baseSource = !artifact.ok
    ? liveSource
    : live
      ? liveSource !== LIVE_CRON_PROBER || PROBE_ROUTE_IDS.has(matched.id)
        ? liveSource
        : [
            SOURCES.registry,
            ...(economicsOverlaid ? [SOURCES.economics] : []),
            liveSource,
          ].join("+")
      : matched.id === "economics"
        ? "r2-fallback"
        : artifact.source;

  // Serve-time contract drift (#1001): when serving a STORED artifact (not a
  // live overlay) that was built under an older contract than the live one, the
  // body may predate a schema change. Surface it on meta + the
  // x-metagraph-stale-contract header (in envelopeResponse) + a warn log so the
  // otherwise-silent drift is observable.
  const staleContract = live
    ? null
    : contractStaleness(env, stringOf(storedData?.contract_version));
  if (staleContract) {
    logEvent(env, "warn", "stale_contract_served", {
      artifact_path: artifactPath,
      built_under: staleContract.built_under,
      live: staleContract.live,
    });
  }

  // `?sections=` on the two composite subnet documents (#10600). AFTER every
  // overlay above and BEFORE the envelope below: the live economics overlay,
  // the USD twins and the alias overlay all write INTO `subnet`/`economics`, so
  // projecting earlier would return a section the overlays had not reached yet
  // -- a smaller answer that is also a staler one.
  //
  // `routeText`, not `url.searchParams.get` (#10060): the value has already
  // been parsed against this route's published schema, so an unknown section
  // never arrives here -- the router answered it 400 before dispatch, quoting
  // the vocabulary out of the pattern. Reading the raw string would re-read a
  // value the contract had already checked, and would make this the second
  // place that decides what a section name is.
  const sectionVocabulary = SECTION_VOCABULARIES[matched.id];
  // Held for the response tripwire below: a `?sections=` document is SHORTER
  // than its component on purpose, exactly as a `?fields=` row is, so it needs
  // the same "absence is not drift" signal (#10960). Load-bearing the moment
  // the tripwire could resolve this route's templated artifact path (#10965):
  // without it, `?sections=economics` is a 500 on a documented request --
  // which is why the signal and that lookup fix ship in the same change.
  let sectionsProjected = false;
  if (sectionVocabulary && baseData && typeof baseData === "object") {
    const requested = parseSectionsParam(
      routeText(url, "sections"),
      sectionVocabulary,
    );
    if (requested) {
      baseData = projectSections(
        baseData as Record<string, unknown>,
        requested.sections,
      ) as typeof baseData;
      sectionsProjected = true;
    }
  }
  const transformed = applyQueryFilters(
    baseData,
    url,
    matched.queryCollection,
    matched.queryFilterNames,
    {
      csvResponse: matched.csvResponse === true,
      defaultLimit: wantsCsv ? undefined : matched.catalogLimit,
      snapshotUrl: networkPublicUrl(url, network),
    },
  );
  if (transformed.error) {
    return errorResponse("invalid_query", transformed.error.message, 400, {
      artifact_path: artifactPath,
      parameter: transformed.error.parameter,
      ...(transformed.error.reason
        ? { catalog_paging: { reason: transformed.error.reason } }
        : {}),
    });
  }
  // Advertise the page chain via an RFC 8288 Link header on paginated list
  // responses. networkPublicUrl restores the prefix stripped before dispatch;
  // paginationLinkHeader returns null (no header) for non-list/single-page data.
  const formatOverride = url.searchParams.get("format")?.toLowerCase();
  const linkSearchParams: Record<string, string> = {};
  if (formatOverride === "json") {
    linkSearchParams.format = "json";
  } else if (wantsCsv) {
    linkSearchParams.format = "csv";
  }
  const linkValue = paginationLinkHeader(
    networkPublicUrl(url, network),
    transformed.meta.pagination,
    {
      queryCollection: matched.queryCollection ?? undefined,
      queryFilterNames: matched.queryFilterNames || [],
      searchParams: linkSearchParams,
    },
  );
  if (wantsCsv) {
    // The windowed collection names itself; the route's declared config is the
    // fallback for an unwindowed body. `?? ""` covers the route that declares
    // no collection at all -- unreachable while only list routes answer CSV,
    // and previously an unguarded `.data_key` on an `undefined` config.
    const collectionKey =
      transformed.meta.pagination?.collection ??
      queryCollectionConfig(matched.queryCollection)?.data_key ??
      "";
    const rows = rowOf(transformed.data)?.[collectionKey];
    if (!Array.isArray(rows)) {
      return errorResponse(
        "invalid_artifact",
        "Artifact did not contain the expected list collection.",
        500,
        {
          artifact_path: artifactPath,
          collection: collectionKey,
        },
      );
    }
    return csvResponse(
      rows,
      matched.id,
      matched.cache as CacheProfile,
      request,
      transformed.meta.projection?.fields,
      {
        ...(linkValue ? { link: linkValue } : {}),
        ...(checkedCatalog
          ? {
              "cache-control": "no-store",
              "x-metagraph-cache-profile": "no-store",
            }
          : {}),
      },
      {
        stream: matched.id === "endpoints" || matched.id === "subnet-endpoints",
      },
    );
  }
  // Real publish time from the KV latest pointer (null until a publish has
  // populated it). Unlike generated_at — a deterministic content marker that is
  // intentionally the 1970 epoch in committed/local builds (issue #349) — this
  // is the genuine "last updated" timestamp.
  const pub = await publishedAt(env);
  // A live tier whose blob carries its OWN freshness (economics' captured_at,
  // refreshed on its own 3h schedule) should report that as published_at, not the
  // unrelated data publish pointer — otherwise a fresh live-kv economics blob looks
  // as stale as the last full publish.
  const effectivePublishedAt =
    matched.id === "economics" &&
    live?.source === "live-kv" &&
    baseData?.captured_at
      ? baseData.captured_at
      : pub;
  // Freshness is served LIVE, never baked. Artifacts carry a deterministic epoch
  // `generated_at` marker (issue #349) so their bytes change only when the data
  // does (git-committable, no churn). The Worker stamps the real publish time onto
  // the response here — the envelope meta (below) AND the body, so a consumer
  // reading the raw body sees the true date instead of the 1970 marker. Same source
  // that feeds meta.published_at; storage stays deterministic, serving stays honest.
  let responseData = transformed.data;
  if (
    responseData &&
    typeof responseData === "object" &&
    !Array.isArray(responseData)
  ) {
    const patch: Row = {};
    // #9106: economics is the one response whose fields do NOT share a read
    // instant -- some come off the bulk runtime call at its own height, some
    // from storage pinned to chain_state.block, and two are the SAME chain item
    // read at both. Attached here rather than baked into the artifact: the blob
    // is written by a Python producer and mirrored into KV and R2, so baking it
    // would put one declaration in three writers.
    //
    // #9220: and it is per TIER, not one map for both. Since #9197 the live KV
    // blob is built by a Worker cron that has no bittensor SDK -- every field is
    // a named storage map pinned to one block, with the per-UID aggregates from
    // D1 -- so the bulk-call provenance the R2 artifact carries is simply not
    // how the served row was read. Keyed off the same `live.source` the
    // effectivePublishedAt branch above already trusts.
    if (matched.id === "economics") {
      patch.field_sources = economicsFieldSources(stringOf(live?.source));
    }
    if (effectivePublishedAt && "generated_at" in responseData) {
      patch.generated_at = effectivePublishedAt;
    }
    if (pub && "published_at" in responseData && !responseData.published_at) {
      patch.published_at = pub;
    }
    if (Object.keys(patch).length) {
      responseData = { ...responseData, ...patch };
    }
  }
  const envelopePayload = {
    data: responseData,
    meta: {
      artifact_path: artifactPath,
      cache: matched.cache as CacheProfile,
      contract_version: contractVersion(env),
      generated_at: effectivePublishedAt || baseData?.generated_at || null,
      published_at: effectivePublishedAt,
      source: baseSource,
      ...(staleContract ? { stale_contract: staleContract } : {}),
      ...(baseData?.operational_observed_at
        ? { operational_observed_at: baseData.operational_observed_at }
        : {}),
      ...transformed.meta,
    },
  };
  // Staging drift tripwire (types-epic B, #7860 requirement 6): OFF by
  // default (METAGRAPH_VALIDATE_RESPONSES unset/"false") -- the flag check
  // is the ONLY cost paid on every request; the schema import + parse only
  // happen once it's flipped on, and via waitUntil so it never adds latency
  // to the real response. See src/response-validation-tripwire.ts.
  // `as string`: wrangler types a var as the LITERAL its wrangler.jsonc sets,
  // not `string`, so the static type is narrower than the runtime value an
  // environment override can carry. The cast is what lets this read the real
  // value rather than the committed default.
  if ((env.METAGRAPH_VALIDATE_RESPONSES as string) === "true") {
    // AWAITED, not `waitUntil`. The tripwire throws on drift, and a throw from
    // a background task is an unhandled rejection that ships the bad body
    // anyway -- the whole point is that a response the published contract does
    // not describe never reaches a caller. Costs one parse per request while
    // the flag is on; that is the trade the flag exists to make.
    try {
      await validateResponseTripwire(
        matched.id,
        { ok: true, schema_version: 1, ...envelopePayload },
        matched.artifactTemplate,
        // #10975: a `?fields=` response is SHORTER than its component on
        // purpose, so absence is not drift here. The projection metadata the
        // CSV branch already reads is the same signal; `?sections=` narrows
        // the document the same way and carries the same meaning (#10960).
        Boolean(transformed.meta?.projection) || sectionsProjected,
      );
    } catch (err) {
      if (err instanceof ResponseSchemaDriftError) {
        console.error(
          `[METAGRAPH_VALIDATE_RESPONSES] ${matched.id} refused:`,
          err.detail,
        );
        // A published route refusing every request is a DOWN route, not a
        // routine decline (#10897): three routes 500'd for 26 hours and error
        // tracking showed nothing, because this branch filed no fault — the
        // refusals were visible only as usage_event ok:false, and a latency
        // sweep found them before any alarm did. The fingerprint keys on
        // route+message, so each drifted route surfaces as its own issue
        // rather than cross-throttling another's. The drift detail rides in
        // the message: the unrecognized keys ARE the diagnosis, and the
        // console.error above is unreachable without a tail.
        scheduleExceptionEvent(env, ctx, recordExceptionEvent, {
          error: new Error(
            `response_schema_drift: ${matched.id} refused: ` +
              String(JSON.stringify(err.detail)).slice(0, 400),
          ),
          route: matched.id,
          errorCode: "response_schema_drift",
        });
        return errorResponse(
          "response_schema_drift",
          `The ${matched.id} response did not match its published schema and was not served.`,
          500,
        );
      }
      throw err;
    }
  }
  const response = await envelopeResponse(
    request,
    envelopePayload,
    matched.cache as CacheProfile,
    {
      ...(linkValue ? { link: linkValue } : {}),
      // #8301: the artifact diagnostics were set by the RAW /metagraph/*.json
      // builder only, so an /api/v1 consumer could not tell a fresh R2 read
      // from a committed-asset fallback or a pointer-miss fallback -- the exact
      // distinctions that mattered during the 2026-07-26 outage (#8276). All
      // three are already in the CORS expose list; the envelope path just never
      // set them, which is also what silently blinded the resolution alarm
      // (#8287) until #8299 repointed it. envelopeResponse drops null/undefined
      // entries, so a live-overlay response with no artifact behind it simply
      // omits them rather than asserting a tier it did not read.
      ...artifactDiagnosticHeaders(artifact),
      ...(checkedCatalog
        ? {
            "cache-control": "no-store",
            "x-metagraph-cache-profile": "no-store",
          }
        : {}),
    },
  );
  // Cache only route-declared pure static-artifact 200s. Live-overlay routes
  // are skipped even when their live store is cold and the response falls back
  // to the static artifact. 304/HEAD/non-200 are skipped. The edge entry
  // expires per the response's cache-control max-age.
  if (edgeCacheable && live === null && response.status === 200) {
    cacheWrite(ctx, () =>
      edgeCacheable.store.put(edgeCacheable.key, response.clone()),
    );
  }
  // Cache the live-overlay collection only when the overlay actually applied
  // (live !== null) and we keyed on a real last_run_at (overlayCacheKey set) —
  // never cache a cold-KV fallback, which would pin build-time health under a
  // stable key. The entry busts on the next cron snapshot (key) + max-age.
  if (overlayCacheable && live !== null && response.status === 200) {
    cacheWrite(ctx, () =>
      overlayCacheable.store.put(overlayCacheable.key, response.clone()),
    );
  }
  // Labelled after both writes, so a stored copy never says how it was served.
  return edgeCacheable || overlayCacheable
    ? withCacheStatus(response, "miss")
    : response;
}

/** The matched artifact entry, so a caller can consult its contract (is it
 * computed live?) and not just whether the path is shaped like one. */
function matchRawArtifact(pathname: string) {
  return RAW_ARTIFACT_ROUTES.find((candidate) =>
    candidate.pattern.test(pathname),
  );
}

/** What `matchRoute` returns, named so the handlers that take it can say so. */
export type MatchedRoute = NonNullable<ReturnType<typeof matchRoute>>;

function matchRoute(pathname: string) {
  for (const candidate of ROUTES) {
    const match = candidate.pattern.exec(pathname);
    if (!match) {
      continue;
    }
    const params = match.groups || {};
    return {
      id: candidate.id,
      artifactPath: candidate.artifactPath(params),
      // The TEMPLATE the concrete path above was filled from. The response
      // tripwire resolves its component through `schemaRefForArtifactPath`,
      // which compares path templates for equality -- a concrete instance
      // (`/metagraph/subnets/1.json`) never equals one, so passing the
      // instance left the tripwire silently inert on every parameterised
      // route, 109 of 225 contracts (#10965). The other tripwire call site
      // (workers/request-handlers/entities.ts) already passes its template
      // as a literal; this is the same convention, from the route table.
      artifactTemplate: candidate.artifact_path,
      cache: candidate.cache,
      params,
      queryCollection: candidate.query_collection,
      catalogLimit: candidate.catalogLimit,
      queryFilterNames: candidate.query_filter_names,
      csvResponse: candidate.csv_response === true,
    };
  }
  return null;
}

// Lightweight readiness probe for uptime checks and load balancers. Reports
// which bindings are wired; KV reads are in-isolate memoized.
async function handleHealthRequest(request: Request, env: Env) {
  if (request.method !== "GET" && request.method !== "HEAD") {
    return errorResponse(
      "method_not_allowed",
      "The health route only accepts GET and HEAD.",
      405,
      {},
      { allow: "GET, HEAD, OPTIONS" },
    );
  }

  const bindings = {
    assets: Boolean(env.ASSETS?.fetch),
    archive: Boolean(env.METAGRAPH_ARCHIVE?.get),
    // The logical archive port also exists after the physical R2 binding retires.
    r2:
      env.ARCHIVE_OBJECT_STORAGE !== "native" &&
      Boolean(env.METAGRAPH_ARCHIVE?.get),
    kv: Boolean(env.METAGRAPH_CONTROL?.get),
    data_api: Boolean(env.DATA_API?.fetch),
    // The native chain read store, whose newest block is the chain-event
    // heartbeat below. The key keeps its name for the response's readers.
    health_db: Boolean(chainViewsStore(env)),
  };

  // Data freshness — the event-driven data publish (ADR 0007) advances the KV
  // `latest` pointer's published_at on each human-input registry merge and at
  // least once daily (the 07:17 UTC floor). If that pipeline silently stops, the
  // pointer goes stale; report `degraded` + HTTP 503 so an uptime monitor pointed
  // at /health catches a broken data-refresh. Only a *present* stale pointer trips
  // it, so local/dev and the worker-test harness (no published pointer) stay
  // healthy.
  // Default 48h = two missed daily floors. (The old 12h default — "two missed 6h
  // crons" — would false-degrade on a quiet day now that the floor is daily, not
  // 6-hourly.)
  const maxAgeHours = Number(env.METAGRAPH_HEALTH_MAX_AGE_HOURS) || 48;
  // Read the publish pointer + the operational-health meta concurrently (one
  // round-trip instead of two) — both are independent KV gets.
  const [pointer, meta] = bindings.kv
    ? await Promise.all([latestPointer(env), readHealthMetaKv(env)])
    : [null, null];
  const publishedAtIso =
    pointer && typeof pointer.published_at === "string"
      ? pointer.published_at
      : null;
  const publishedMs = publishedAtIso ? Date.parse(publishedAtIso) : NaN;
  const ageHours = Number.isFinite(publishedMs)
    ? (Date.now() - publishedMs) / 3_600_000
    : null;
  const stale = ageHours !== null && ageHours > maxAgeHours;

  // Operational-health freshness — the 15-minute cron prober's last run. Reported
  // for observability (a stuck prober shows a growing age); does not gate the
  // HTTP status here (Phase 4 wires alerting). Null until the first cron run.
  const opLastRunAt = stringOf(meta?.last_run_at);
  const opRunAtMs = opLastRunAt ? Date.parse(opLastRunAt) : NaN;
  const opAgeMinutes = Number.isFinite(opRunAtMs)
    ? (Date.now() - opRunAtMs) / 60_000
    : null;

  // Chain-event index freshness (#1346/#1361) — the realtime streamer's heartbeat.
  // The newest observed_at row is an index-friendly heartbeat for the latest
  // indexed chain event; age_seconds is ~12-30s while the streamer is live,
  // growing toward the ~5-min poller backstop if it's down. Best-effort + null
  // on a cold/unbound store.
  //
  // A PRESENT stale heartbeat now GATES the status. The head froze at block
  // 9,420,866 on 2026-11-02 and /health kept answering 200 "ok" for weeks —
  // served chain data was wrong output presented as healthy, and every uptime
  // monitor pointed here agreed. Same posture as the publish pointer above:
  // only a present heartbeat can trip it (an unbound or cold store stays
  // reported-null and does not gate), so local/dev and the worker-test harness
  // stay healthy. Default 1800s = 6 missed 5-minute poller backstops: a
  // restarting streamer rides through, a dead one is degraded within the hour.
  const chainMaxAgeSeconds =
    Number(env.METAGRAPH_HEALTH_CHAIN_MAX_AGE_SECONDS) || 1800;
  let chainEvents = null;
  let chainStale = false;
  if (bindings.health_db) {
    const chainEventsRow = await readChainEventsDb(env);
    const chainEventsAtMs = chainEventsRow ? Number(chainEventsRow.at) : NaN;
    // Blank/zero observed_at cells coerce via Number("") → 0; treat as absent
    // (mirrors toIso in src/blocks.ts and captured_at guards elsewhere).
    const chainEventsFresh =
      Number.isFinite(chainEventsAtMs) && chainEventsAtMs > 0;
    const chainAgeSeconds = chainEventsFresh
      ? Math.round((Date.now() - chainEventsAtMs) / 1000)
      : null;
    chainStale =
      chainAgeSeconds !== null && chainAgeSeconds > chainMaxAgeSeconds;
    chainEvents = {
      latest_indexed_block: chainEventsRow?.block ?? null,
      latest_event_at: chainEventsFresh
        ? new Date(chainEventsAtMs).toISOString()
        : null,
      age_seconds: chainAgeSeconds,
      max_age_seconds: chainMaxAgeSeconds,
      stale: chainStale,
    };
  }
  const degraded = stale || chainStale;

  const body = JSON.stringify({
    status: degraded ? "degraded" : "ok",
    service: "metagraphed",
    contract_version: contractVersion(env),
    rpc_proxy_enabled: env.METAGRAPH_ENABLE_RPC_PROXY === "true",
    bindings,
    freshness: {
      published_at: publishedAtIso,
      age_hours: ageHours === null ? null : Math.round(ageHours * 100) / 100,
      max_age_hours: maxAgeHours,
      stale,
    },
    operational_health: {
      last_run_at: meta?.last_run_at || null,
      age_minutes:
        opAgeMinutes === null ? null : Math.round(opAgeMinutes * 100) / 100,
      probed_count: meta?.probed_count ?? null,
      status_counts: meta?.status_counts ?? null,
    },
    chain_events: chainEvents,
  });

  const headers = apiHeaders("short");
  headers.set("x-metagraph-health", degraded ? "degraded" : "ok");
  if (degraded) {
    // The degraded branch is a transient 503; a 503 carrying explicit freshness
    // (public, max-age=60, stale-while-revalidate=300) is cacheable per RFC 7234,
    // so a shared/edge cache could keep serving "degraded" for up to ~6 min after
    // the data recovers. Never cache it — mirror errorResponse in workers/http.ts.
    headers.set("cache-control", "no-store");
    headers.set("x-metagraph-cache-profile", "no-store");
  }
  return new Response(request.method === "HEAD" ? null : body, {
    status: degraded ? 503 : 200,
    headers,
  });
}

// --- Change-feed webhooks -----------------------------------------------------
// Subscription management for the data publish change feed. Subscriptions live in
// the webhook store (src/webhook-store.ts): typed tables where the native
// application binds them, else the METAGRAPH_CONTROL KV namespace under the
// `webhooks:sub:<id>` prefix. The dispatch cron reads them and enqueues one
// HMAC-signed delivery each. Routes degrade to 503 when no store can write
// (local dev).
async function handleWebhookRequest(
  request: Request,
  env: Env,
  url: URL,
  ctx?: Ctx,
) {
  const store = selectedWebhookStore(env);
  if (!store?.create) {
    return errorResponse(
      "webhooks_unavailable",
      "The webhook subscription store is not configured.",
      503,
    );
  }

  const segments = url.pathname.split("/").filter(Boolean);
  // ["api", "v1", "webhooks", "subscriptions", <id?>]
  if (segments[3] !== "subscriptions") {
    return errorResponse("not_found", "Unknown webhook route.", 404, {
      path: url.pathname,
    });
  }
  const id = segments[4];

  if (!id && request.method === "POST") {
    return createWebhookSubscription(request, env, store, ctx);
  }
  if (id && request.method === "GET") {
    return getWebhookSubscription(env, store, id);
  }
  if (id && request.method === "DELETE") {
    return deleteWebhookSubscription(request, env, store, id, ctx);
  }
  return errorResponse(
    "method_not_allowed",
    "Use POST /api/v1/webhooks/subscriptions, or GET/DELETE /api/v1/webhooks/subscriptions/{id}.",
    405,
    {},
    { allow: "POST, GET, DELETE, OPTIONS" },
  );
}

// Per-client abuse control for the two webhook-subscription MUTATION routes
// (POST create, DELETE remove). Both authenticate with a SHARED static secret
// -- the create token, or a subscription's own secret for delete -- rather than
// a per-user credential, and each successful POST persists a subscription
// (lapsing after WEBHOOK_TTL_SECONDS), so a token-holding caller could otherwise
// script unbounded create/delete churn. 10 requests / 60s per client IP, keyed
// on a single shared bucket so create+delete together are bounded -- the same
// posture handleAlertTriggerCreate applies to its structurally identical
// shared-secret route. Optional-chained so it's a no-op when the binding is
// absent (local dev/CI), matching every other rate-limiter in this codebase.
const WEBHOOK_SUBSCRIPTION_RATE_LIMIT = { limit: 10, windowSeconds: 60 };

// #8523: tiered rate limiting for webhook subscription create/delete/list,
// mirroring DATA_TIERED_RATE_LIMIT. Anonymous callers keep the existing 10/60s
// IP-keyed ceiling (WEBHOOK_SUBSCRIPTION_RATE_LIMITER); a valid mg_... key rides
// the 5x account-keyed tier (WEBHOOK_SUBSCRIPTION_RATE_LIMITER_KEYED). The
// "webhook" prefix namespaces the bucket so it never collides with another
// surface sharing a binding. Fails open when a binding is absent, like every
// limiter here.
export const WEBHOOK_SUBSCRIPTION_TIERED_RATE_LIMIT: TieredRateLimitConfig = {
  anonymous: {
    envVar: "WEBHOOK_SUBSCRIPTION_RATE_LIMITER",
    limit: WEBHOOK_SUBSCRIPTION_RATE_LIMIT.limit,
    windowSeconds: WEBHOOK_SUBSCRIPTION_RATE_LIMIT.windowSeconds,
  },
  keyed: {
    envVar: "WEBHOOK_SUBSCRIPTION_RATE_LIMITER_KEYED",
    limit: 50,
    windowSeconds: 60,
  },
  // #8608: per-tier ceilings (src/api-tiers.ts).
  tiers: buildTierPolicies("WEBHOOK_SUBSCRIPTION_RATE_LIMITER", 50),
  keyPrefix: "webhook",
};

async function webhookSubscriptionRateLimited(
  request: Request,
  env: Env,
  ctx?: Ctx,
) {
  const rateLimit = await applyTieredRateLimit(
    request,
    env,
    WEBHOOK_SUBSCRIPTION_TIERED_RATE_LIMIT,
  );
  recordRestPolicy(request, env, rateLimit);
  // #8609: recorded before the rejection return so a throttled request is
  // counted as a rejection rather than not counted at all.
  if (rateLimit.accountId) {
    recordApiKeyUsage(
      env,
      ctx,
      rateLimit.accountId,
      "webhook-subscription",
      !rateLimit.allowed,
    );
  }
  if (!rateLimit.allowed) {
    const rejection = tieredRejectionResponse(rateLimit, {
      code: "webhook_subscription_rate_limited",
      message:
        "Too many webhook subscription requests from this client; slow down.",
    })!;
    return errorResponse(
      rejection.code,
      rejection.message,
      rejection.status,
      {},
      rejection.headers,
    );
  }
  return null;
}

async function createWebhookSubscription(
  request: Request,
  env: Env,
  store: WebhookStore,
  ctx?: Ctx,
) {
  // Authenticate BEFORE touching the request body. An unauthenticated or
  // wrong-token caller must be rejected (503 when disabled, else 401) before we
  // read, JSON-parse, or validate any attacker-controlled payload — this avoids
  // doing parsing/validation work for unauthenticated callers and avoids leaking
  // body-validation behavior (which error fires for which input) to them. The
  // token compare itself is constant-time (see validateWebhookSubscriptionToken).
  const authorized = validateWebhookSubscriptionToken(request, env);
  if (!authorized.ok) {
    return authorized.response;
  }

  // Abuse control sits right after auth and before we read/parse the body, so a
  // token-holding caller can't script unbounded subscription creation -- while
  // still rejecting unauthenticated callers first (they never reach the limiter).
  const rateLimited = await webhookSubscriptionRateLimited(request, env, ctx);
  if (rateLimited) return rateLimited;

  if (
    Number(request.headers.get("content-length") || 0) > MAX_WEBHOOK_BODY_BYTES
  ) {
    return errorResponse(
      "payload_too_large",
      "Subscription body exceeds the size limit.",
      413,
    );
  }
  let body;
  try {
    const text = await request.text();
    if (new TextEncoder().encode(text).length > MAX_WEBHOOK_BODY_BYTES) {
      return errorResponse(
        "payload_too_large",
        "Subscription body exceeds the size limit.",
        413,
      );
    }
    body = text ? JSON.parse(text) : null;
  } catch {
    return errorResponse(
      "invalid_json",
      "Request body must be valid JSON.",
      400,
    );
  }

  const validated = validateSubscriptionInput(body);
  if (!validated.ok) {
    return errorResponse("invalid_subscription", validated.error, 400);
  }

  const id = generateSubscriptionId();
  // Short local name (`hookSecret`) keeps the public-safety scanner's
  // hardcoded-credential heuristic from false-positiving on `secret = <expr>`.
  const hookSecret = validated.value.secret || generateSecret();
  const record = {
    id,
    url: validated.value.url,
    filters: validated.value.filters,
    secret: hookSecret,
    created_at: new Date().toISOString(),
    active: true,
  };
  try {
    await store.create!(record, WEBHOOK_TTL_SECONDS);
  } catch (error) {
    if (error instanceof WebhookCapacityError)
      return errorResponse(
        "webhooks_at_capacity",
        "No further webhook subscriptions can be created until existing ones lapse or are deleted.",
        409,
      );
    return errorResponse(
      "webhooks_unavailable",
      "Failed to persist the subscription.",
      503,
    );
  }

  return dataResponse(
    env,
    {
      id,
      url: record.url,
      filters: record.filters,
      // Returned ONCE at creation; store it to verify delivery signatures and to
      // delete the subscription. It is never echoed back on GET.
      secret: hookSecret,
      active: true,
      created_at: record.created_at,
      delivery: {
        method: "POST",
        content_type: JSON_CONTENT_TYPE,
        signature_header: WEBHOOK_SIGNATURE_HEADER,
        signature_algorithm: "hmac-sha256-hex",
        event_id_header: WEBHOOK_EVENT_ID_HEADER,
        idempotency_header: WEBHOOK_IDEMPOTENCY_HEADER,
        note: "HMAC-SHA256 of the raw request body, hex-encoded, keyed by your secret. Delivery is at-least-once: dedupe retries on the idempotency header.",
      },
    },
    201,
  );
}

function validateWebhookSubscriptionToken(
  request: Request,
  env: Env,
): { ok: true } | { ok: false; response: Response } {
  const configured = env.METAGRAPH_WEBHOOK_SUBSCRIPTION_TOKEN;
  if (typeof configured !== "string" || configured.length === 0) {
    return {
      ok: false,
      response: errorResponse(
        "webhook_subscriptions_disabled",
        "Webhook subscription creation requires METAGRAPH_WEBHOOK_SUBSCRIPTION_TOKEN to be configured.",
        503,
      ),
    };
  }

  const provided = request.headers.get(WEBHOOK_SUBSCRIPTION_TOKEN_HEADER) || "";
  if (!provided || !timingSafeEqual(provided, configured)) {
    return {
      ok: false,
      response: errorResponse(
        "unauthorized",
        `Provide a valid ${WEBHOOK_SUBSCRIPTION_TOKEN_HEADER} header to create webhook subscriptions.`,
        401,
      ),
    };
  }

  return { ok: true };
}

async function getWebhookSubscription(
  env: Env,
  store: WebhookStore,
  id: string,
) {
  if (!isValidSubscriptionId(id)) {
    return errorResponse(
      "invalid_subscription_id",
      "Malformed subscription id.",
      400,
    );
  }
  const record = await readWebhookSubscription(store, id);
  if (!record) {
    return errorResponse(
      "subscription_not_found",
      "No such subscription.",
      404,
      {
        id,
      },
    );
  }
  return dataResponse(env, {
    ...publicSubscriptionView(record),
    delivery: await readDeliveryStatus(store, id),
  });
}

// Delivery health for the public GET, summarized from the recent delivery
// records. Best-effort -- a store hiccup, or a KV mock without `list`,
// degrades to "ok".
async function readDeliveryStatus(store: WebhookStore, id: string) {
  try {
    return summarizeDeliveryRecords(
      await store.deliveries(id, WEBHOOK_REDELIVERY_LIST_LIMIT),
    );
  } catch {
    return summarizeDeliveryRecords([]); // best-effort: never break the read
  }
}

async function deleteWebhookSubscription(
  request: Request,
  env: Env,
  store: WebhookStore,
  id: string,
  ctx?: Ctx,
) {
  if (!isValidSubscriptionId(id)) {
    return errorResponse(
      "invalid_subscription_id",
      "Malformed subscription id.",
      400,
    );
  }
  // Share create's per-IP budget: gated before the KV lookup so a flood of
  // delete attempts can't drive unbounded reads. Delete authenticates with the
  // subscription's own secret (checked below), so the limiter is the only
  // volume bound on unauthenticated attempts.
  const rateLimited = await webhookSubscriptionRateLimited(request, env, ctx);
  if (rateLimited) return rateLimited;

  const record = await readWebhookSubscription(store, id);
  if (!record) {
    return errorResponse(
      "subscription_not_found",
      "No such subscription.",
      404,
      {
        id,
      },
    );
  }
  const provided = request.headers.get(WEBHOOK_SECRET_HEADER) || "";
  if (!record.secret || !timingSafeEqual(provided, record.secret)) {
    return errorResponse(
      "forbidden",
      `Provide the subscription secret in the ${WEBHOOK_SECRET_HEADER} header to delete it.`,
      403,
    );
  }
  try {
    await store.delete!(id);
  } catch {
    return errorResponse(
      "webhooks_unavailable",
      "Failed to delete the subscription.",
      503,
    );
  }
  return dataResponse(env, { id, deleted: true });
}

async function readWebhookSubscription(
  store: WebhookStore,
  id: string,
): Promise<Row | null> {
  try {
    return await store.get(id);
  } catch {
    return null;
  }
}

// Thin SSE change feed. Given the publish cadence there is no value in holding a
// long-lived connection, so we emit the current change snapshot as one SSE event
// and advise a 5-minute reconnect via `retry:`. EventSource clients reconnect on
// that interval and re-read; `id:` is the publish timestamp for dedupe.
async function handleEventsRequest(request: Request, env: Env) {
  const [pointer, changelogArtifact] = await Promise.all([
    latestPointer(env),
    readArtifact(env, "/metagraph/changelog.json"),
  ]);
  const changelog = changelogArtifact.ok ? changelogArtifact.data : null;
  const event = buildChangeEvent({
    changelog: changelog as Row,
    pointer,
  });
  const eventId = event.published_at || event.generated_at || "0";
  // Reconnect replays the last id; if the snapshot hasn't moved, answer with a
  // bare keepalive instead of re-sending it (a 304 analogue for SSE).
  const unchanged = request.headers.get("last-event-id") === eventId;
  const frame = unchanged
    ? `retry: 300000\n: no new snapshot since ${eventId}\n\n`
    : [
        "retry: 300000",
        `id: ${eventId}`,
        "event: snapshot",
        `data: ${JSON.stringify(event)}`,
      ].join("\n") + "\n\n";

  const headers = new Headers();
  headers.set("content-type", "text/event-stream; charset=utf-8");
  headers.set("cache-control", "no-store");
  headers.set("access-control-allow-origin", "*");
  exposeCustomResponseHeaders(headers);
  headers.set("x-content-type-options", "nosniff");
  headers.set("x-metagraph-contract-version", contractVersion(env));
  headers.set("x-metagraph-events", unchanged ? "unchanged" : "snapshot");
  return new Response(frame, { status: 200, headers });
}

// --- AI search / ask (semantic + RAG) --------------------------------------

// metagraphed#7731: this Worker's own equivalent of data-api.ts's
// captureDataApiError (#6769) -- a caught error converted to a clean
// errorResponse() here never reaches PostHog's own top-level catch, since
// that only ever sees a genuinely UNCAUGHT exception. The AI routes below
// are the only two places in this file that catch a real (non-caller-input)
// failure and swallow it into a clean 502; every other catch block either
// handles an expected condition inline or re-throws to the top-level wrap.
// The request context keeps error capture alive after a 502 response too.
async function captureAiRouteError(
  error: unknown,
  route: string,
  env: Env,
  ctx?: Ctx,
) {
  const pending = recordExceptionEvent(env, {
    error,
    route,
    errorCode: "ai_error",
  });
  if (ctx?.waitUntil) ctx.waitUntil(pending);
  else await pending;
}

function aiUnavailableResponse() {
  return errorResponse(
    "ai_unavailable",
    "AI features are not enabled on this deployment.",
    503,
  );
}

function aiRateLimitedResponse(rateLimit: TieredRateLimitResult) {
  // Same standard rate-limit header set the webhook / alert-trigger 429s expose
  // (#6572), so an AI client can discover its quota, not just the retry delay.
  // #8521: headers now come from the tiered policy that actually rejected the
  // caller (anonymous 20/60s here), via the shared tieredRateLimitHeaders.
  // #8608: takes the whole result, not just the policy, so a caller rejected
  // by the DAILY quota is told the day's ceiling and its exact UTC-midnight
  // reset -- and which tier it was measured against. /ask is the dearest
  // family in src/route-cost-weights.ts (25 units a call), so it is the route
  // most likely to exhaust a quota long before any per-minute limit.
  const rejection = tieredRejectionResponse(rateLimit, {
    code: "rate_limited",
    message: "Too many AI requests. Please retry shortly.",
  })!;
  return errorResponse(
    rejection.code,
    rejection.message,
    rejection.status,
    {},
    rejection.headers,
  );
}

async function handleSemanticSearchRequest(
  request: Request,
  env: Env,
  url: URL,
  ctx?: Ctx,
) {
  if (!aiEnabled(env)) {
    return aiUnavailableResponse();
  }
  if (request.method === "HEAD") {
    // A HEAD probe must not run AI inference or consume the per-client rate
    // limiter (the body is stripped for HEAD regardless). Mirror availability
    // with a headers-only 200.
    const headers = apiHeaders("short");
    headers.set("cache-control", "no-store");
    return new Response(null, { status: 200, headers });
  }
  // #8521: tiered -- a valid mg_... key rides AI_RATE_LIMITER_KEYED (100/60s,
  // account-keyed); everyone else keeps the anonymous AI_RATE_LIMITER (20/60s,
  // IP-keyed). Mirrors the DATA checkpoint above.
  const rateLimit = await applyTieredRateLimit(
    request,
    env,
    AI_TIERED_RATE_LIMIT,
  );
  recordRestPolicy(request, env, rateLimit);
  if (!rateLimit.allowed) {
    return aiRateLimitedResponse(rateLimit);
  }
  if (rateLimit.accountId) {
    recordApiKeyUsage(env, ctx, rateLimit.accountId, "semantic-search");
  }
  try {
    // `?type=subnet&type=provider` (repeatable) scopes results; absent → all
    // kinds. getAll returns [] when absent, which normalizeSemanticTypes reads as
    // "no scope", so an empty list is equivalent to omitting the param.
    const types = url.searchParams.getAll("type");
    const data = await semanticSearch(
      env,
      routeText(url, "q"),
      {
        limit: routeQuery(url).limit,
        type: types.length ? types : undefined,
      },
      { executionCtx: ctx },
    );
    return dataResponse(env, data, 200, { source: "ai-live" });
  } catch (error) {
    if (rowOf(error)?.aiInput) {
      return errorResponse("invalid_query", errorMessage(error), 400);
    }
    logEvent(env, "error", "semantic_search_failed", {
      message: errorMessage(error),
    });
    await captureAiRouteError(error, "semantic_search", env, ctx);
    return errorResponse(
      "ai_error",
      "Semantic search failed. Please retry shortly.",
      502,
    );
  }
}

async function parseAskRequest(
  request: Request,
): Promise<{ body: Row } | { reject: Response }> {
  let body: Row | null;
  try {
    const bounded = await readBoundedRequestText(request, MAX_ASK_BODY_BYTES);
    if (!bounded.ok)
      return {
        reject: errorResponse(
          "payload_too_large",
          "Ask request body exceeds the size limit.",
          413,
        ),
      };
    body = rowOf(JSON.parse(bounded.text));
  } catch {
    return {
      reject: errorResponse(
        "invalid_json",
        "Request body must be valid JSON.",
        400,
      ),
    };
  }
  try {
    normalizeAskInput(body?.question, { topK: body?.topK, type: body?.type });
  } catch (error) {
    return {
      reject: errorResponse("invalid_request", errorMessage(error), 400),
    };
  }
  return { body: body! };
}

async function handleAskRequest(request: Request, env: Env, ctx?: Ctx) {
  if (request.method !== "POST") {
    return errorResponse(
      "method_not_allowed",
      "POST a JSON body { question } to /api/v1/ask.",
      405,
      {},
      { allow: "POST, OPTIONS" },
    );
  }
  if (!aiEnabled(env)) {
    return aiUnavailableResponse();
  }
  // #8521: tiered, same as semantic search above.
  const rateLimit = await applyTieredRateLimit(
    request,
    env,
    AI_TIERED_RATE_LIMIT,
  );
  recordRestPolicy(request, env, rateLimit);
  if (!rateLimit.allowed) {
    return aiRateLimitedResponse(rateLimit);
  }
  if (rateLimit.accountId) {
    recordApiKeyUsage(env, ctx, rateLimit.accountId, "ask");
  }
  const parsed = await parseAskRequest(request);
  if ("reject" in parsed) return parsed.reject;
  const { body } = parsed;
  try {
    // Resolve live probe health once and inject it so /ask context reflects the
    // current operational status of each subnet's surfaces, not the build-time
    // "unknown" stub baked into the agent-catalog artifact.
    const liveHealth = await resolveLiveHealth({
      readHealthKv: readHealthKv,
      env,
    });
    const data = await askQuestion(
      env,
      body?.question,
      { topK: body?.topK, type: body?.type },
      {
        readArtifact,
        liveHealth,
        overlayCatalogIndex,
        executionCtx: ctx,
      },
    );
    return dataResponse(env, data, 200, { source: "ai-live" });
  } catch (error) {
    if (rowOf(error)?.aiInput) {
      return errorResponse("invalid_request", errorMessage(error), 400);
    }
    logEvent(env, "error", "ask_failed", { message: errorMessage(error) });
    await captureAiRouteError(error, "ask", env, ctx);
    return errorResponse(
      "ai_error",
      "The answer service failed. Please retry shortly.",
      502,
    );
  }
}

function unknownSubnetHealth(netuid: number) {
  return {
    schema_version: 1,
    netuid,
    summary: {
      status: "unknown",
      surface_count: 0,
      ok_count: 0,
      degraded_count: 0,
      failed_count: 0,
      unknown_count: 0,
      last_checked: null,
      last_ok: null,
      avg_latency_ms: null,
    },
    operational_observed_at: null,
    health_source: "unavailable",
    surfaces: [],
  };
}

// Overlay the 15-minute cron snapshot onto a static health/rpc artifact. Returns
// { data } when a live snapshot is available, else null (caller serves static).
// Health-overlay routes whose live composition is keyed on surfaces/services
// (not the shared EndpointResource list) — excluded from the generic per-endpoint
// overlay below so it does not double-process them.
const ENDPOINT_OVERLAY_EXCLUDED_IDS = new Set([
  "subnet-health",
  "rpc-endpoints",
  "rpc-pools",
  "freshness",
  "agent-catalog",
  "agent-catalog-subnet",
]);

async function liveHealthOverlay(
  env: Env,
  matched: MatchedRoute,
  staticData: Row | null,
) {
  let resolved: Row | null | undefined;
  const getLive = async () => {
    if (resolved === undefined) {
      resolved =
        (await resolveLiveHealth({
          readHealthKv: readHealthKv,
          env,
        })) || null;
    }
    return resolved;
  };

  let data;
  switch (matched.id) {
    case "subnet-health": {
      data = overlaySubnetHealth(
        staticData,
        await getLive(),
        Number(matched.params.netuid),
      );
      break;
    }
    case "rpc-endpoints": {
      const pool = (await readHealthKv(env, KV_HEALTH_RPC_POOL)) as Row | null;
      data = mergeRpcEndpoints(staticData, pool);
      break;
    }
    case "rpc-pools": {
      // The served pool scores feed the public RPC load-balancer (workers/wss-lb.ts)
      // and the proxy's pool selection. Overlay the same 15-minute cron health the
      // HTTP proxy applies (overlayRpcPoolEligibility) so a sustained-down/wrong-chain
      // upstream baked into the static artifact is marked ineligible instead of being
      // routed to. Each pool in pools[] shares the per-endpoint shape the overlay
      // expects; without a live snapshot the pools pass through unchanged.
      const livePool = (await readHealthKv(
        env,
        KV_HEALTH_RPC_POOL,
      )) as Row | null;
      if (
        livePool &&
        Array.isArray(livePool.endpoints) &&
        Array.isArray(staticData?.pools)
      ) {
        data = {
          ...staticData,
          source: LIVE_CRON_PROBER,
          operational_observed_at: livePool.last_run_at || null,
          pools: staticData.pools.map((pool) =>
            overlayRpcPoolEligibility(pool, livePool),
          ),
        };
      } else {
        data = null;
      }
      break;
    }
    case "freshness": {
      // The economics tier and the live-RPC tier both move independently of the
      // publish, so their timestamps exist only at serve time. Both reads are
      // the SAME ones the data routes make — the memoized economics blob and the
      // cached parameters snapshot — so `/freshness` can never report an `as_of` that
      // disagrees with what `/economics` or `/network/parameters` just returned.
      const [meta, economicsBlob, parameters] = await Promise.all([
        readHealthMetaKv(env),
        readEconomicsCurrentKv(env),
        readCachedNetworkParametersSnapshot(env),
      ]);
      data = mergeFreshness(staticData, meta, {
        economicsCapturedAt: economicsBlob?.captured_at,
        parametersQueriedAt: parameters?.queried_at,
      });
      break;
    }
    case "subnet-overview": {
      if (!staticData) {
        data = null;
        break;
      }
      data = overlayOverviewHealth(
        staticData,
        await getLive(),
        Number(matched.params.netuid),
      );
      break;
    }
    case "agent-catalog-subnet": {
      if (!staticData) {
        data = null;
        break;
      }
      data = overlayCatalogDetail(
        staticData,
        await getLive(),
        Number(matched.params.netuid),
      );
      break;
    }
    case "agent-catalog": {
      data = overlayCatalogIndex(staticData, await getLive());
      break;
    }
    default:
      data = null;
  }

  // Generic live overlay for any artifact embedding the shared EndpointResource
  // list (subnet detail, profile, endpoints collection, provider endpoints, and
  // the composed overview's endpoints[]). Each endpoint's operational health is
  // replaced from the 15-minute cron snapshot; surfaces with no live reading
  // become `unknown` — so per-endpoint health is never the baked build value.
  const base = data ?? staticData;
  if (
    !ENDPOINT_OVERLAY_EXCLUDED_IDS.has(matched.id) &&
    Array.isArray(base?.endpoints) &&
    base.endpoints.some((endpoint) => endpoint?.surface_id)
  ) {
    const overlaid = overlayArtifactEndpoints(base, await getLive());
    if (overlaid) data = overlaid;
  }

  return data ? { data } : null;
}

/**
 * Which methods a path accepts.
 *
 * Shared by CORS, the read-only method gate and the payment preflight. These
 * boundaries must agree on which requests can reach a handler before a caller
 * pays for one.
 */
function allowedMethodsForPath(pathname: string): string {
  const url = { pathname };
  let methods = "GET, HEAD, OPTIONS";
  if (url.pathname === A2A_ENDPOINT_PATH) {
    methods = "POST, OPTIONS";
  } else if (url.pathname.startsWith("/rpc/")) {
    methods = "POST, OPTIONS";
  } else if (url.pathname.startsWith("/api/v1/webhooks/")) {
    methods = "POST, GET, DELETE, OPTIONS";
  } else if (url.pathname.startsWith("/api/v1/alerts/triggers")) {
    methods = "POST, GET, PATCH, DELETE, OPTIONS";
  } else if (url.pathname.startsWith("/api/v1/watch/triggers")) {
    methods = "GET, PATCH, DELETE, OPTIONS";
  } else if (url.pathname.startsWith("/api/v1/watch/push-subscriptions")) {
    methods = "GET, POST, DELETE, OPTIONS";
  } else if (url.pathname === "/api/v1/graphql") {
    // POST executes queries; GET serves the published SDL document.
    methods = "GET, POST, OPTIONS";
  } else if (isMcpEndpointPath(url.pathname)) {
    // GET opens the bounded SSE push stream (#4983 MCP half); DELETE
    // terminates a session explicitly; POST is the stateless JSON-RPC path.
    methods = "GET, POST, DELETE, OPTIONS";
  } else if (url.pathname === "/api/v1/ask") {
    methods = "POST, OPTIONS";
  } else if (url.pathname.startsWith("/api/v1/keys")) {
    // Create (POST), list (GET), revoke (DELETE) — matches handleAccountKeysProxy.
    methods = "POST, GET, DELETE, OPTIONS";
  } else if (url.pathname === "/api/v1/auth/wallet/challenge") {
    methods = "POST, OPTIONS";
  } else if (url.pathname === "/api/v1/auth/wallet/verify") {
    methods = "POST, OPTIONS";
  } else if (url.pathname === "/api/v1/watch/challenges") {
    methods = "POST, OPTIONS";
  } else if (url.pathname === "/api/v1/watch/tokens") {
    methods = "POST, OPTIONS";
  }
  return methods;
}

function corsPreflight(request: Request) {
  const url = new URL(request.url);
  const headers = apiHeaders("short");
  headers.set(
    "access-control-allow-methods",
    allowedMethodsForPath(url.pathname),
  );
  // Signed agent browsers attach RFC 9421 / Web Bot Auth headers to reads too.
  headers.set(
    "access-control-allow-headers",
    `content-type, if-none-match, authorization, mcp-session-id, mcp-protocol-version, ` +
      `signature, signature-input, signature-agent, ` +
      `payment-signature, ` +
      `${WEBHOOK_SECRET_HEADER}, ${WEBHOOK_SUBSCRIPTION_TOKEN_HEADER}, ` +
      `${ALERT_TRIGGER_CREATE_TOKEN_HEADER}, ${ALERT_TRIGGER_OWNER_TOKEN_HEADER}`,
  );
  headers.set("access-control-max-age", "86400");
  return new Response(null, { status: 204, headers });
}

export function withUsageTelemetry(
  request: Request,
  env: Env,
  ctx: Ctx,
  handle: () => Promise<Response>,
  deps: {
    recordUsageEvent?: typeof recordUsageEvent;
    recordExceptionEvent?: typeof recordExceptionEvent;
  } = {},
) {
  return withRequestUsageTelemetry(
    request,
    env,
    ctx,
    handle,
    usageRouteLabel,
    deps,
  );
}
export function auditResponse(
  request: Request,
  env: Env,
  ctx: Ctx,
  response: Response,
): Promise<Response> {
  return auditRouteResponse(request, env, ctx, response, matchRoute);
}

export function recordUsageRollup(
  env: Env,
  ctx: Ctx | undefined,
  pathname: string,
  keyed: boolean,
): void {
  recordMatchedUsageRollup(env, ctx, pathname, keyed, USAGE_ROLLUP_MATCHERS);
}
