import type { NativeSource } from "./native-api-process.ts";
import { nativeSource } from "./native-source-manifest.ts";
import type { createSqliteDocumentDecoder } from "./sqlite-document-decoder.ts";
import { createNativeAccountState } from "./native-account-state.ts";
import { createPgNeuronSnapshotStore } from "./pg-neuron-snapshot.ts";
import { createPgNeuronLiveStore } from "./pg-neuron-live.ts";
import { createPgNeuronHistoryStore } from "./pg-neuron-history.ts";
import { createPgNeuronMetricStore } from "./pg-neuron-metrics.ts";
import { createPgNeuronSummaryStore } from "./pg-neuron-summaries.ts";
import { createPgNeuronAggregateStore } from "./pg-neuron-aggregates.ts";
import { createPgNeuronViewStore } from "./pg-neuron-view.ts";
import { createPgNeuronDailyViewStore } from "./pg-neuron-daily-view.ts";
import { createPgValidatorEnrichmentStore } from "./pg-validator-enrichment.ts";
import {
  createPgValidatorHistoryStore,
  type ValidatorHistoryLimits,
} from "./pg-validator-history.ts";
import { createPgSubnetEnrichmentStore } from "./pg-subnet-enrichment.ts";
import { createPgSubnetMechanismsStore } from "./pg-subnet-mechanisms.ts";
import { createPgSubnetAlphaDividendsStore } from "./pg-subnet-alpha-dividends.ts";
import { createPgColdkeySwapsStore } from "./pg-coldkey-swaps.ts";
import { createPgAccountProxiesStore } from "./pg-proxies.ts";
import { createPgAccountMultisigsStore } from "./pg-multisigs.ts";
import { createPgSubnetEmissionStore } from "./pg-subnet-emission.ts";
import { createPgMarketStore } from "./pg-market.ts";
import { createPgMarketEconomicsStore } from "./pg-market-economics.ts";
import { createPgGammaStateStore } from "./pg-gamma-state.ts";
import { createPgGammaLedgerStore } from "./pg-gamma-ledger.ts";
import { createTypedEconomicsStores } from "./typed-economics-stores.ts";
import { createPgCommitmentsStore } from "./pg-commitments.ts";
import { createPgStateSyncStore } from "./db/state-sync.ts";
import { createPgRelationsStore } from "./pg-relations.ts";
import { createPgAccountIdentityStateStore } from "./pg-account-identity.ts";
import { createStateChildKeysStore } from "./db/state-child-keys.ts";
import { createStateWeightVectorsStore } from "./db/state-weight-vectors.ts";
import { createStateAlphaPoolsStore } from "./db/state-alpha-pools.ts";
import { createSubnetScreenStore } from "./db/subnet-screen.ts";
import { createStateOwnerLinksStore } from "./db/state-owner-links.ts";
import { createStateEmissionRecipientsStore } from "./db/state-emission-recipients.ts";
import { createStateInsiderSignalsStore } from "./db/state-insider-signals.ts";
import { createStateUidHotkeysStore } from "./db/state-uid-hotkeys.ts";
import { createStateAccountPerformance } from "./db/state-account-performance.ts";
import { createStateStakeCapital } from "./db/state-stake-capital.ts";
import { createStateWatchChanges } from "./db/state-watch-changes.ts";
import { createStateAlertEvents } from "./db/state-alert-events.ts";
import {
  createStateStakeReads,
  withStateNominatorCounts,
  withStateOwnerPositions,
} from "./db/state-stake-reads.ts";
import {
  createStateChainConcentrationStore,
  createStateNeuronAggregateStore,
  createStateNeuronDailyViewStore,
  createStateNeuronHistoryStore,
  createStateNeuronLiveStore,
  createStateNeuronMetricStore,
  createStateNeuronSnapshotStore,
  createStateNeuronSummaryStore,
  createStateNeuronViewStore,
  createStateValidatorEnrichmentStore,
  createStateValidatorHistoryStore,
} from "./db/state-neuron-stores.ts";
import { createStateAccountLendingStore } from "./db/state-account-lending.ts";
import { createStateAccountStorageStore } from "./db/state-account-storage.ts";
import { createStateAutostakeStore } from "./db/state-autostake.ts";
import { createStateChainSettingsStore } from "./db/state-chain-settings.ts";
import { createStateSubnetWeightCommitsStore } from "./db/state-subnet-weight-commits.ts";
import { createStateSubnetCollateralStore } from "./db/state-subnet-collateral.ts";
import {
  createStateBalanceDaysStore,
  createStateBalancesStore,
} from "./db/state-balance-days.ts";
import { createStateSlotHoldersStore } from "./db/state-slot-holders.ts";
import {
  createStateAccountLocksStore,
  createStateEmissionChangesStore,
  createStateSubnetAlphaDividendsStore,
  createStateSubnetMechanismsStore,
} from "./db/state-census-reads.ts";
import {
  createPgSubnetStateStore,
  withStateBurnOwner,
  withStateOwnerColdkey,
  withStateTempos,
} from "./db/subnet-state.ts";
import { createPgSubnetLimitOrdersStore } from "./pg-subnet-limit-orders.ts";
import { createPgEvmAssociationsStore } from "./pg-evm-associations.ts";
import {
  createPgNeuronCaptureStore,
  type PgNeuronCaptureOptions,
} from "./pg-neuron-capture.ts";
import { createPgStateSnapshotStore } from "./pg-state-snapshot.ts";
import {
  createPgRelationRanges,
  withRelationRanges,
} from "./pg-relation-ranges.ts";
import { createPgObservations } from "./observations-pg.ts";
import { createPgSurfaceHealthReads } from "./surface-health-pg.ts";
import { createPgAxonTransition } from "./axon-transition-pg.ts";
import { createPgLaneHealth } from "./lane-health-pg.ts";
import { createPgRegistrySyncStore } from "./pg-registry-sync.ts";
import { createPgGeneratedArtifactStore } from "./pg-generated-artifacts.ts";
import { createPgSelfHealthStore } from "./pg-self-health.ts";
import { createPgChainConcentrationStore } from "./pg-chain-concentration.ts";
import { createPgChainCore } from "./chain-core-pg.ts";
import { createPgRawCapture } from "./pg-raw-capture.ts";
import { createPgRuntimeMetadataStore } from "./chain-core-runtime-metadata.ts";
import { runtimeMetadataReceiver } from "./runtime-metadata-sync.ts";
import { chainBlobReceiver } from "./chain-blobs-sync.ts";
import { createPgChainBlobStore } from "./chain-core-blobs.ts";
import { createPgRetentionStore } from "./pg-retention.ts";
import { createPgArchiveCatalog } from "./archive-catalog-pg.ts";
import { createPgWebhookStore } from "./webhook-store-pg.ts";
import { createPgAgentAuthStore } from "./agent-auth-store-pg.ts";
import { createPgX402AttemptStore } from "./x402-attempt-store-pg.ts";
import {
  createPgRpcUsageStore,
  type PgRpcUsageOptions,
} from "./pg-rpc-usage.ts";
import {
  createPgProducerBindings,
  NATIVE_PRODUCER_LANES,
} from "./pg-producer-store.ts";

export interface NativeStateLimits {
  capture: PgNeuronCaptureOptions;
  rpcUsage: PgRpcUsageOptions;
  validatorHistory: Required<ValidatorHistoryLimits>;
}

/** Build the complete application-state family from verified sources. The
 * enclosing application retains pool and adapter lifecycle ownership. */
export function createNativeStateBindings(
  sources: ReadonlyMap<string, NativeSource>,
  decoder: ReturnType<typeof createSqliteDocumentDecoder>,
  limits: NativeStateLimits,
  onStartupCleanup: (cleanup: () => Promise<void>) => void,
) {
  const app = nativeSource(sources, "app");
  const chain = nativeSource(sources, "chain");
  const chainViews = nativeSource(sources, "chain_views");
  const state = nativeSource(sources, "state");
  const market = nativeSource(sources, "market");
  const marketViews = nativeSource(sources, "market_views");
  const appViews = nativeSource(sources, "app_views");
  // Phase 2's subnet reads answer from the state schema once the producer
  // has observed each family (src/db/subnet-state.ts).
  const subnets = createPgSubnetStateStore(state.read, chain.read);
  // Phase 4's store contracts read the typed tables
  // (src/typed-economics-stores.ts).
  const economics = createTypedEconomicsStores(market);
  const stateViews = nativeSource(sources, "state_views");
  const identityState = createPgAccountIdentityStateStore({
    state,
    views: stateViews,
  });
  const ops = nativeSource(sources, "ops");
  const opsViews = nativeSource(sources, "ops_views");
  const capture = createPgNeuronCaptureStore(app, decoder, limits.capture);
  onStartupCleanup(() => capture.close());
  const rpcUsage = createPgRpcUsageStore(app, limits.rpcUsage);
  onStartupCleanup(() => rpcUsage.close());
  // Phase 3's stake reads answer from the state tables once the producer has
  // observed stake, the top holders pricing it at the market schema's daily
  // price (src/db/state-stake-reads.ts).
  const stake = createStateStakeReads(state.read, market.read);
  const balanceDays = createStateBalanceDaysStore(state.read);
  const bindings = Object.freeze({
    ACCOUNT_STATE_STORE: createNativeAccountState(app),
    // The metagraph's neurons read the state schema once the producer has
    // observed it whole, and the documents until then.
    NEURON_SNAPSHOT_STORE: createStateNeuronSnapshotStore(
      state.read,
      withStateBurnOwner(createPgNeuronSnapshotStore(app, decoder), subnets),
    ),
    NEURON_LIVE_STORE: createStateNeuronLiveStore(
      state.read,
      createPgNeuronLiveStore(app, decoder),
    ),
    NEURON_HISTORY_STORE: createStateNeuronHistoryStore(
      state.read,
      createPgNeuronHistoryStore(app, decoder),
    ),
    NEURON_METRIC_STORE: createStateNeuronMetricStore(
      state.read,
      createPgNeuronMetricStore(app, decoder),
    ),
    NEURON_SUMMARY_STORE: withStateNominatorCounts(
      stake,
      createStateNeuronSummaryStore(
        state.read,
        createPgNeuronSummaryStore(app, decoder),
      ),
    ),
    NEURON_AGGREGATE_STORE: createStateNeuronAggregateStore(
      state.read,
      createPgNeuronAggregateStore(app, decoder),
    ),
    NEURON_VIEW_STORE: createStateNeuronViewStore(
      state.read,
      createPgNeuronViewStore(app, decoder),
    ),
    NEURON_DAILY_VIEW_STORE: createStateNeuronDailyViewStore(
      state.read,
      createPgNeuronDailyViewStore(app, decoder),
    ),
    VALIDATOR_ENRICHMENT_STORE: createStateValidatorEnrichmentStore(
      state.read,
      withStateTempos(
        createPgValidatorEnrichmentStore(app, identityState),
        subnets,
      ),
    ),
    VALIDATOR_HISTORY_STORE: createStateValidatorHistoryStore(
      state.read,
      app.read,
      createPgValidatorHistoryStore(app, decoder, limits.validatorHistory),
      limits.validatorHistory,
    ),
    SUBNET_ENRICHMENT_STORE: withStateOwnerColdkey(
      withStateOwnerPositions(
        stake,
        createPgSubnetEnrichmentStore(app, decoder),
      ),
      subnets,
    ),
    SUBNET_MECHANISMS_STORE: createStateSubnetMechanismsStore(
      state.read,
      createPgSubnetMechanismsStore(app),
    ),
    SUBNET_ALPHA_DIVIDENDS_STORE: createStateSubnetAlphaDividendsStore(
      state.read,
      createPgSubnetAlphaDividendsStore(app),
    ),
    ACCOUNT_LENDING_STORE: createStateAccountLendingStore(state.read),
    ACCOUNT_LOCKS_STORE: createStateAccountLocksStore(state.read),
    // Balance holds and freezes, and pending proxy announcements
    // (src/db/state-account-storage.ts).
    ACCOUNT_STORAGE_STORE: createStateAccountStorageStore(state.read),
    AUTOSTAKE_STORE: createStateAutostakeStore(state.read),
    // SubtensorModule settings, a subnet's and the network's
    // (src/db/state-chain-settings.ts).
    CHAIN_SETTINGS_STORE: createStateChainSettingsStore(state.read),
    // The weight commits the chain holds for a subnet
    // (src/db/state-subnet-weight-commits.ts).
    SUBNET_WEIGHT_COMMITS_STORE: createStateSubnetWeightCommitsStore(
      state.read,
    ),
    // The collateral miners hold on a subnet
    // (src/db/state-subnet-collateral.ts).
    SUBNET_COLLATERAL_STORE: createStateSubnetCollateralStore(state.read),
    // One account's balance by UTC day (src/db/state-balance-days.ts).
    BALANCE_HISTORY_STORE: Object.freeze({ read: balanceDays.read }),
    // One account's current balance (state.balances), what
    // /accounts/{ss58}/balance serves on mainnet.
    BALANCE_STORE: createStateBalancesStore(state.read),
    // Each slot's holder before a block, the deregistration lane's
    // predecessor for a slot the stream starts on (src/db/state-slot-holders.ts).
    SLOT_HOLDER_STORE: createStateSlotHoldersStore(state.read),
    SUBNET_WEIGHT_VECTORS_STORE: createStateWeightVectorsStore(state.read),
    ALPHA_POOLS_STORE: createStateAlphaPoolsStore(state.read, market.read),
    // Every active subnet's measured figures (src/db/subnet-screen.ts).
    SUBNET_SCREEN_STORE: createSubnetScreenStore(state.read, market.read),
    // A subnet owner's keys and the accounts one on-chain step from the
    // owner coldkey (src/db/state-owner-links.ts).
    OWNER_LINKS_STORE: createStateOwnerLinksStore(
      state.read,
      stateViews.read,
      chain.read,
    ),
    // A subnet's insider-signal inputs: daily epochs, weights, registrants
    // and their first funders, and the owner-linked set's stake, locks,
    // admin calls and outflows (src/db/state-insider-signals.ts).
    INSIDER_SIGNALS_STORE: createStateInsiderSignalsStore(
      state.read,
      stateViews.read,
      chain.read,
    ),
    // Who each epoch's emission was paid to (src/db/state-emission-recipients.ts).
    EMISSION_RECIPIENTS_STORE: createStateEmissionRecipientsStore(
      state.read,
      market.read,
    ),
    // Each weight setter's hotkey at its last set (src/db/state-uid-hotkeys.ts).
    UID_HOTKEYS_STORE: createStateUidHotkeysStore(state.read),
    STAKE_CAPITAL_STORE: createStateStakeCapital(state.read, market.read),
    // One account's stake, balance and prices at a list of blocks
    // (src/db/state-account-performance.ts).
    ACCOUNT_PERFORMANCE_STORE: createStateAccountPerformance(
      state.read,
      market.read,
    ),
    // Movements, takes, flows and daily pools of a set of subnets over a range
    // (src/db/state-watch-changes.ts).
    WATCH_CHANGE_STORE: createStateWatchChanges(
      state.read,
      market.read,
      chain.read,
    ),
    // The new account events the active alerts ask for
    // (src/db/state-alert-events.ts).
    ALERT_EVENT_STORE: createStateAlertEvents(chain.read),
    COLDKEY_SWAPS_STORE: createPgColdkeySwapsStore({
      state,
      views: stateViews,
    }),
    CHILD_KEYS_STORE: createStateChildKeysStore(state.read, chain.read),
    ACCOUNT_PROXIES_STORE: createPgAccountProxiesStore(state),
    ACCOUNT_MULTISIGS_STORE: createPgAccountMultisigsStore(stateViews),
    SUBNET_GAMMA_STORE: economics.gamma,
    GAMMA_DEPOSITS_STORE: economics.deposits,
    SUBNET_SERVICES_STORE: economics.services,
    SUBNET_EMISSION_STORE: createPgSubnetEmissionStore(state),
    GAMMA_STATE_STORE: createPgGammaStateStore(state),
    GAMMA_LEDGER_STORE: createPgGammaLedgerStore(state, stateViews),
    MARKET_STORE: createPgMarketStore(market),
    MARKET_ECONOMICS_STORE: createPgMarketEconomicsStore(market, state),
    COMMITMENTS_STORE: createPgCommitmentsStore(state),
    EMISSION_CHANGES_STATE_STORE: createStateEmissionChangesStore(
      state.read,
      chain.read,
    ),
    STATE_SYNC_STORE: createPgStateSyncStore(
      state,
      chain.read,
      balanceDays.noteClose,
    ),
    STAKE_STATE_STORE: stake,
    SUBNET_STATE_STORE: subnets,
    SUBNET_SWAP_STORE: economics.swap,
    SUBNET_ALPHA_ASSETS_STORE: economics.alphaAssets,
    RELATIONS_STORE: createPgRelationsStore(stateViews),
    ACCOUNT_IDENTITY_STATE_STORE: identityState,
    SUBNET_LIMIT_ORDERS_STORE: createPgSubnetLimitOrdersStore({
      state,
      views: stateViews,
    }),
    EVM_ASSOCIATIONS_STORE: createPgEvmAssociationsStore(stateViews),
    TAO_USD_ORACLE_STORE: economics.oracle,
    NEURON_CAPTURE_STORE: capture,
    STATE_SNAPSHOT_STORE: withRelationRanges(
      createPgStateSnapshotStore(app),
      createPgRelationRanges(state),
    ),
    OBSERVATIONS_STORE: createPgObservations(app),
    LANE_HEALTH_STORE: createPgLaneHealth(ops),
    REGISTRY_SYNC_STORE: createPgRegistrySyncStore(app),
    GENERATED_ARTIFACT_STORE: createPgGeneratedArtifactStore(ops),
    SELF_HEALTH_STORE: createPgSelfHealthStore(app),
    CHAIN_CONCENTRATION_STORE: createStateChainConcentrationStore(
      state.read,
      app.read,
      createPgChainConcentrationStore(app, decoder),
    ),
    AXON_TRANSITION_STORE: createPgAxonTransition(app),
    CHAIN_CORE_STORE: createPgChainCore(chain),
    // Each runtime's stored metadata and its comparison (migration 0149).
    RUNTIME_METADATA_STORE: createPgRuntimeMetadataStore(chain),
    // What decodes and compares a posted runtime, for the data role's route.
    RUNTIME_METADATA_RECEIVER: runtimeMetadataReceiver,
    // Call arguments too long for their row (migration 0152), and what takes
    // them in for the data role's route.
    CHAIN_BLOB_STORE: createPgChainBlobStore(chain),
    CHAIN_BLOB_RECEIVER: chainBlobReceiver,
    NATIVE_CHAIN_READ_STORE: Object.freeze({
      tables: chainViews.relations,
      store: chainViews.read,
    }),
    NATIVE_RAW_CAPTURE: createPgRawCapture(app),
    RAW_CAPTURE_STORAGE: "postgresql",
    NATIVE_RETENTION_STORE: createPgRetentionStore(app, ops),
    ARCHIVE_CATALOG_STORE: createPgArchiveCatalog(ops),
    RPC_USAGE_STORE: rpcUsage,
    WEBHOOK_STORE: createPgWebhookStore(app),
    // Owner-approved Auth.md registration (migration 0097): without it the
    // flow answers 503 and discovery does not advertise it.
    AGENT_AUTH_STORE: createPgAgentAuthStore(app),
    // The x402 payment-attempt journal (migration 0096): no payment is
    // verified, settled or quoted without it.
    X402_ATTEMPT_STORE: createPgX402AttemptStore(app),
    // The app schema's views are read through the app store, by the same
    // search path (migration 0087's daily subnet snapshot and 0090's TAO/USD
    // index).
    NATIVE_READ_STORE: Object.freeze({
      tables: Object.freeze([...app.relations, ...appViews.relations]),
      store: app.read,
    }),
    // The market schema's read-only views, asked for by name like the app's
    // tables: a read of relations it owns goes here first (migration 0079's
    // TAO/USD index).
    NATIVE_MARKET_READ_STORE: Object.freeze({
      tables: marketViews.relations,
      store: marketViews.read,
    }),
    // The probe history's views under the app tables' names (migration
    // 0098): a read naming one goes here, and resolves the app relations it
    // joins beside them -- every one but a name an ops relation shadows.
    NATIVE_OPS_READ_STORE: Object.freeze({
      tables: opsViews.relations,
      beside: Object.freeze(
        [...app.relations, ...appViews.relations].filter(
          (relation) =>
            !ops.relations.includes(relation) &&
            !opsViews.relations.includes(relation),
        ),
      ),
      store: createPgSurfaceHealthReads(opsViews),
    }),
    ...createPgProducerBindings(app, NATIVE_PRODUCER_LANES),
  });
  return { bindings, rpcUsage, capture };
}
