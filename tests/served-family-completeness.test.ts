// The served-family completeness gate (infra#873 follow-on, 2026-11-16).
//
// "Is every serving-schema family covered by a contract?" was a grep until a
// stale answer to exactly that question was asserted on the record (the
// evm_associations rows were called contract-less a day after #13165 shipped
// their DTO, route, GraphQL mirror and MCP tool). This test turns the
// question into a refusing check:
//
//   - EVERY migration file in migrations/postgres must be declared below --
//     either with its contract anchors (each verified to exist on disk, with
//     the named symbol present) or in the pinned pre-gate backlog.
//   - EVERY table a declared file creates must be enumerated in its entry, so
//     a new table slipped into an existing family fails too.
//   - The backlog is a ratchet: it lists the exact legacy-port files that
//     predate the gate. It can only shrink -- a new file landing without
//     anchors fails; adding to the backlog fails by construction because the
//     list is pinned here and reviewed.
//
// A new engine row that lands a table without a surface therefore fails CI in
// the PR that lands it, with this file naming what it must declare.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "vitest";
import { stripTsComments } from "../scripts/lib/source-text.ts";

const MIGRATIONS_DIR = "migrations/postgres";

/** One contract anchor: the file must exist and contain the symbol. */
interface Anchor {
  file: string;
  symbol: string;
}

/** A served family: its tables (exactly the CREATE TABLEs in the file) and
 * the contract anchors that serve them. `tables` may be empty for ALTER-only
 * migrations, which then need no anchors. */
interface Family {
  tables: readonly string[];
  anchors: readonly Anchor[];
}

const FAMILY_ANCHORS: Readonly<Record<string, Family>> = {
  "0037_alerter_owner.sql": {
    // Single-writer ownership row for the native alerter actor -- internal
    // coordination state, no public contract; the owning module is the anchor.
    tables: ["realtime.alerter_owner"],
    anchors: [{ file: "src/pg-alerter-owner.ts", symbol: "alerter_owner" }],
  },
  "0038_rpc_usage.sql": {
    tables: ["app.rpc_usage_events"],
    anchors: [
      { file: "src/pg-rpc-usage-reader.ts", symbol: "createPgRpcUsageReader" },
      { file: "schemas-src/route-queries.ts", symbol: "/api/v1/rpc/usage" },
    ],
  },
  "0039_restore_stable_constraints.sql": { tables: [], anchors: [] },
  "0040_native_export_revisions.sql": {
    tables: ["app.native_export_revisions"],
    anchors: [{ file: "src/native-state-export.ts", symbol: "export" }],
  },
  "0041_native_export_revisions_activate.sql": { tables: [], anchors: [] },
  "0042_rpc_usage_archive.sql": {
    // Archive receipts for the public pool's days. Retired from the serving
    // path by 0082 (nothing exports a day); declared, and granted, until the
    // change that drops the old RPC usage tables.
    tables: ["app.rpc_usage_archive_days"],
    anchors: [
      {
        file: "src/native-source-manifest.ts",
        symbol: '"rpc_usage_archive_days"',
      },
    ],
  },
  "0043_rpc_usage_archive_prune.sql": {
    // The archive-gated prune's cursor, retired with 0042's receipts.
    tables: ["app.rpc_usage_prune_state"],
    anchors: [
      {
        file: "src/native-source-manifest.ts",
        symbol: '"rpc_usage_prune_state"',
      },
    ],
  },
  "0044_mechanisms.sql": {
    tables: ["app.subnet_mechanisms"],
    anchors: [
      {
        file: "schemas-src/routes/subnet-mechanisms.ts",
        symbol: "SubnetMechanisms",
      },
    ],
  },
  "0045_stake_v2.sql": {
    tables: ["app.subnet_alpha_dividends", "app.stake_locks"],
    anchors: [
      {
        file: "schemas-src/routes/subnet-alpha-dividends.ts",
        symbol: "AlphaDividends",
      },
      { file: "schemas-src/routes/account-locks.ts", symbol: "Locks" },
    ],
  },
  "0046_root_basket_v490.sql": { tables: [], anchors: [] },
  "0047_gamma.sql": {
    tables: [
      "app.chain_gamma",
      "app.subnet_gamma",
      "app.gamma_deposits",
      "app.gamma_events",
      "app.subnet_services",
    ],
    anchors: [
      { file: "schemas-src/routes/chain-gamma.ts", symbol: "Gamma" },
      { file: "schemas-src/routes/gamma-deposits.ts", symbol: "GammaDeposit" },
      {
        file: "schemas-src/routes/subnet-services.ts",
        symbol: "SubnetServices",
      },
      // app.gamma_events never had a reader, and this entry used to claim
      // one. It was never written either, and 0094 drops it: the Gamma
      // events land in the chain core's events, and src/account-events.ts
      // names their kinds so `?kind=` accepts them. So the anchor is one of
      // those kind constants -- real code, and an honest description of the
      // surface that is actually in place.
      { file: "src/account-events.ts", symbol: '"GammaMinted"' },
    ],
  },
  "0048_tao_usd_oracle.sql": {
    tables: ["app.tao_usd_oracle"],
    anchors: [
      // Dropped by 0131: the oracle answers from market.tao_usd_feeds, and
      // this is the surface it serves.
      { file: "schemas-src/routes/tao-usd.ts", symbol: "TaoUsdOracleSchema" },
    ],
  },
  "0049_swap_liquidity.sql": {
    tables: ["app.swap_balancer", "app.alpha_assets"],
    anchors: [
      { file: "schemas-src/routes/subnet-swap.ts", symbol: "Swap" },
      {
        file: "schemas-src/routes/subnet-alpha-assets.ts",
        symbol: "AlphaAssets",
      },
    ],
  },
  "0050_limit_orders.sql": {
    tables: ["app.limit_orders", "app.limit_order_events"],
    anchors: [
      {
        file: "schemas-src/routes/subnet-limit-orders.ts",
        symbol: "LimitOrders",
      },
      // Same as 0047's gamma_events: app.limit_order_events never had a
      // reader, and 0107 drops it. OrderExecuted is named for `?kind=`
      // forward compatibility (it has 8.4M blocks of live raw history).
      { file: "src/account-events.ts", symbol: '"OrderExecuted"' },
    ],
  },
  "0051_evm_associations.sql": {
    tables: ["app.evm_associations"],
    anchors: [
      {
        file: "schemas-src/routes/network-singletons.ts",
        symbol: "EvmAssociationSchema",
      },
      // A real exported schema, not the bare token "evm": that matched only
      // this file's own header comment, even though the MCP surface is
      // genuinely here.
      {
        file: "schemas-src/mcp-tools/evm.ts",
        symbol: "GetEvmAddressMappingInputSchema",
      },
      // The route's store reads the state schema's validity ranges now
      // (0070's entry anchors it); this table keeps its contract until it
      // retires.
    ],
  },
  "0052_identity_v2.sql": { tables: [], anchors: [] },
  "0053_coldkey_swaps.sql": {
    tables: [
      "app.coldkey_swap_announcements",
      "app.coldkey_swap_policy",
      "app.key_successors",
    ],
    anchors: [
      { file: "schemas-src/routes/coldkey-swaps.ts", symbol: "ColdkeySwap" },
    ],
  },
  "0054_child_keys.sql": {
    tables: [
      "app.childkey_takes",
      "app.pending_child_keys",
      "app.childkey_thresholds",
      "app.child_keys_history",
    ],
    anchors: [
      {
        file: "schemas-src/routes/account-child-delegation.ts",
        symbol: "Child",
      },
      { file: "src/db/state-child-keys.ts", symbol: "child" },
    ],
  },
  "0055_proxies_multisigs.sql": {
    tables: ["app.proxies", "app.multisigs"],
    anchors: [
      { file: "schemas-src/route-queries.ts", symbol: "proxies" },
      { file: "schemas-src/openapi-registry.ts", symbol: "Multisig" },
    ],
  },
  // Drop-only: retires the 0010 identity staging twins per infra#820 -- the
  // producer tree owns the identity plane. Creates nothing, so no anchors.
  "0056_identity_plane_handoff.sql": { tables: [], anchors: [] },
  // The chain core (ADR 0029 phase 1a): the writer is its surface until the
  // chain-history routes read it (phase 1b), and the native source declares
  // every relation the process verifies at start.
  "0057_chain_core.sql": {
    tables: [
      "chain.networks",
      "chain.accounts",
      "chain.calls",
      "chain.event_kinds",
      "chain.blocks",
      "chain.extrinsics",
      "chain.events",
      "chain.account_events",
      "chain.coverage",
    ],
    anchors: [
      { file: "src/chain-core-pg.ts", symbol: "chain.account_events" },
      { file: "src/chain-core-pg.ts", symbol: "chain.coverage" },
      { file: "src/native-source-manifest.ts", symbol: '"event_kinds"' },
    ],
  },
  // ALTER and views only: block economics on chain.blocks and the views the
  // chain_views source reads (ADR 0029 phase 1b). Creates no table.
  "0058_chain_core_reads.sql": { tables: [], anchors: [] },
  // Views only: the chain core's views tell time by the block (ADR 0029
  // phase 1b). Creates no table.
  "0059_chain_core_block_time.sql": { tables: [], anchors: [] },
  // The first `state` tables (ADR 0029 phase 2, MET-7365): each subnet's
  // emission split and lifecycle state as validity ranges, and the
  // watermark both families share, read by the emission split routes.
  "0060_subnet_emission_state.sql": {
    tables: [
      "state.subnet_emission_splits",
      "state.subnet_lifecycle_states",
      "state.observations",
    ],
    anchors: [
      {
        file: "schemas-src/routes/subnet-emission-split.ts",
        symbol: "SubnetEmissionSplitArtifactSchema",
      },
      {
        file: "schemas-src/routes/chain-emission-splits.ts",
        symbol: "ChainEmissionSplitsArtifactSchema",
      },
      { file: "src/pg-subnet-emission.ts", symbol: "FROM observations" },
    ],
  },
  // The queue's table admits what its transport does (src/pg-queue.ts):
  // ALTER-only, no table and no surface of its own.
  "0062_jobs_message_body_cap.sql": {
    tables: [],
    anchors: [
      { file: "src/pg-queue.ts", symbol: "NATIVE_QUEUE_MESSAGE_MAX_BYTES" },
    ],
  },
  // The chain core's fact tables as TimescaleDB hypertables, compressed in
  // place (ADR 0033): the same tables, columns and views 0057-0059 served,
  // recreated, so their contracts are the chain core's own.
  "0063_chain_core_columnstore.sql": {
    tables: ["chain.extrinsics", "chain.events", "chain.account_events"],
    anchors: [
      { file: "src/chain-core-pg.ts", symbol: "INSERT INTO chain.events" },
      { file: "src/chain-core-pg.ts", symbol: "INSERT INTO chain.extrinsics" },
      {
        file: "src/chain-core-pg.ts",
        symbol: "INSERT INTO chain.account_events",
      },
    ],
  },
  // The chain core's extrinsics by signer, hash and call, beside the
  // columnstore (ADR 0033): each table is the key a feed or a lookup reads
  // first, written by 0064's trigger.
  "0064_chain_core_extrinsic_keys.sql": {
    tables: [
      "chain.extrinsic_signers",
      "chain.extrinsic_hashes",
      "chain.extrinsic_call_spans",
    ],
    anchors: [
      {
        file: "src/chain-core-read.ts",
        symbol: "FROM chain.extrinsic_signers",
      },
      {
        file: "src/chain-core-read.ts",
        symbol: "FROM chain.extrinsic_hashes",
      },
      {
        file: "src/chain-core-read.ts",
        symbol: "FROM chain.extrinsic_call_spans",
      },
    ],
  },
  // Fills 0064's tables from the rows held before its trigger: data only,
  // no table and no surface of its own.
  "0065_chain_core_extrinsic_keys_fill.sql": { tables: [], anchors: [] },
  // Drops the chain-detail lane's D1-era hot tier; creates nothing.
  "0071_drop_chain_detail_hot_tier.sql": { tables: [], anchors: [] },
  // API keys in the application's own database (ADR 0029 phase 6): the
  // dashboard's /api/v1/keys routes mint, list and revoke through the store,
  // and the router verifies every presented key against it.
  "0066_account_api_keys.sql": {
    tables: ["app.account_api_keys"],
    anchors: [
      {
        file: "src/account-api-keys-pg.ts",
        symbol: "INSERT INTO app.account_api_keys",
      },
      { file: "src/api-key-validation.ts", symbol: "keys.authenticate" },
    ],
  },
  // Users, their usage, quotas and blocks on typed tables (ADR 0029 phase 6):
  // sign-in, the tier lookups, the gate's usage, quota and block, the
  // dashboard and the usage rollup read and write them through the account
  // store.
  "0083_users_and_usage.sql": {
    tables: [
      "app.users",
      "app.user_blocks",
      "app.usage_daily",
      "app.quota_daily",
      "app.route_usage_daily",
      "app.route_usage_receipts",
    ],
    anchors: [
      { file: "src/account-users-pg.ts", symbol: "INSERT INTO app.users" },
      {
        file: "src/account-block-pg.ts",
        symbol: "INSERT INTO app.user_blocks",
      },
      {
        file: "src/account-usage-pg.ts",
        symbol: "INSERT INTO app.usage_daily",
      },
      { file: "src/pg-daily-quota.ts", symbol: "INSERT INTO app.quota_daily" },
      {
        file: "src/account-usage-pg.ts",
        symbol: "INSERT INTO app.route_usage_daily",
      },
      {
        file: "src/account-usage-pg.ts",
        symbol: "INSERT INTO app.route_usage_receipts",
      },
      {
        file: "workers/data-api.ts",
        symbol: "target.store.users.signInWallet",
      },
    ],
  },
  // An account's event spans and each hotkey's day rollup beside the
  // columnstore, kept by 0068's trigger, and the record of the writer's fill
  // of the rows held before it: the account feeds and the history route read
  // them first.
  "0068_chain_core_account_keys.sql": {
    tables: [
      "chain.account_event_spans",
      "chain.account_event_days",
      "chain.account_event_fill",
    ],
    anchors: [
      {
        file: "src/chain-core-account-spans.ts",
        symbol: "FROM chain.account_event_spans",
      },
      {
        file: "src/chain-core-account-days.ts",
        symbol: "FROM chain.account_event_days",
      },
      {
        file: "src/chain-core-read.ts",
        symbol: "FROM chain.account_event_fill",
      },
    ],
  },
  // Each account's (side, UTC day, kind, subnet) totals beside the
  // columnstore, kept by 0093's trigger, and the record of the writer's fill
  // of the rows held before it: the account summary and the windowed account
  // aggregates sum their whole days from it.
  "0093_chain_core_account_rollups.sql": {
    tables: ["chain.account_event_rollups", "chain.account_event_rollup_fill"],
    anchors: [
      {
        file: "src/chain-core-account-rollups.ts",
        symbol: "FROM chain.account_event_rollups",
      },
      {
        file: "src/chain-core-account-rollups.ts",
        symbol: "FROM chain.account_event_rollup_fill",
      },
      {
        file: "src/chain-core-account-feed.ts",
        symbol: "loadChainCoreAccountGroups",
      },
    ],
  },
  // The x402 payment-attempt journal: the REST payment gate binds a verified
  // payment before settlement and claims the paid work once through it.
  "0096_x402_payment_attempts.sql": {
    tables: ["app.x402_payment_attempts"],
    anchors: [
      {
        file: "src/x402-attempt-store-pg.ts",
        symbol: "INSERT INTO app.x402_payment_attempts",
      },
      { file: "src/x402.ts", symbol: "attemptStore.bind" },
    ],
  },
  // Change-feed webhooks and the OAuth provider's state on typed tables (ADR
  // 0029 phase 6): the webhook routes, MCP tool, consumer and cron go through
  // the webhook store, and the OAuth provider through its typed KV.
  "0084_webhook_and_oauth_provider_tables.sql": {
    tables: [
      "app.webhook_subscriptions",
      "app.webhook_deliveries",
      "app.oauth_provider_clients",
      "app.oauth_provider_grants",
      "app.oauth_provider_tokens",
    ],
    anchors: [
      {
        file: "src/webhook-store-pg.ts",
        symbol: "INSERT INTO app.webhook_subscriptions",
      },
      {
        file: "src/webhook-store-pg.ts",
        symbol: "INSERT INTO app.webhook_deliveries",
      },
      {
        file: "schemas-src/routes/webhooks.ts",
        symbol: "WebhookSubscriptionArtifactSchema",
      },
      { file: "src/pg-oauth-kv.ts", symbol: "app.oauth_provider_clients" },
      { file: "src/pg-oauth-kv.ts", symbol: "app.oauth_provider_grants" },
      { file: "src/pg-oauth-kv.ts", symbol: "app.oauth_provider_tokens" },
    ],
  },
  // The runtime's own operational state in ops (ADR 0029 phase 7): lane
  // verdicts behind self-health and the lane alarm, generated artifacts, the
  // state export's revision ledger and the retention windows the prune lane
  // reads and records.
  "0086_ops_schema.sql": {
    tables: [
      "ops.lanes",
      "ops.lane_verdicts",
      "ops.generated_artifacts",
      "ops.export_revisions",
      "ops.export_day_revisions",
      "ops.retention_windows",
      "ops.retention_state",
    ],
    anchors: [
      {
        file: "src/lane-health-pg.ts",
        symbol: "INSERT INTO ops.lane_verdicts",
      },
      {
        file: "src/pg-generated-artifacts.ts",
        symbol: "FROM ops.generated_artifacts",
      },
      { file: "src/pg-state-export.ts", symbol: "FROM ops.export_revisions" },
      { file: "src/pg-retention.ts", symbol: "FROM ops.retention_windows" },
    ],
  },
  // A block's parent hash and author on the chain core's blocks (columns, no
  // table): served by the block routes, and repaired for blocks stored before
  // them through the sync route's header repair.
  "0067_chain_core_block_headers.sql": {
    tables: [],
    anchors: [
      {
        file: "src/chain-core-read.ts",
        symbol: "parent_hash, extrinsic_count",
      },
      { file: "src/chain-core-headers.ts", symbol: "answerHeadersRepair" },
    ],
  },
  // Alert triggers, their delivery log, push subscriptions and RPC usage on
  // typed tables (ADR 0029 phase 6): the alert, watch and push routes run
  // every statement through src/alert-state-pg.ts, and /api/v1/rpc/usage
  // reads the requests its proxies record.
  "0082_alerts_push_rpc_usage.sql": {
    tables: [
      "app.alert_triggers",
      "app.alert_deliveries",
      "app.push_subscriptions",
      "app.rpc_requests",
    ],
    anchors: [
      {
        file: "src/alert-state-pg.ts",
        symbol: "INSERT INTO app.alert_triggers",
      },
      {
        file: "src/alert-state-pg.ts",
        symbol: "FROM app.alert_deliveries",
      },
      {
        file: "src/alert-state-pg.ts",
        symbol: "INSERT INTO app.push_subscriptions",
      },
      { file: "src/pg-rpc-usage.ts", symbol: "INSERT INTO app.rpc_requests" },
      { file: "src/pg-rpc-usage-reader.ts", symbol: "FROM app.rpc_requests" },
    ],
  },
  // Every hotkey's commitment on every subnet (ADR 0029 phase 2, MET-7365),
  // as validity ranges, read by the commitment routes.
  "0061_subnet_commitments.sql": {
    tables: ["state.commitments"],
    anchors: [
      {
        file: "schemas-src/routes/subnet-commitments.ts",
        symbol: "SubnetCommitmentsArtifactSchema",
      },
      {
        file: "schemas-src/routes/subnet-commitments.ts",
        symbol: "HotkeyCommitmentArtifactSchema",
      },
      { file: "src/pg-commitments.ts", symbol: "FROM commitments" },
    ],
  },
  // The WeightsSet events by (span, subnet, uid) beside the columnstore, kept
  // by 0092's trigger, and the record of the writer's fill of the rows held
  // before it: the weights projections read them first.
  "0092_chain_core_weight_spans.sql": {
    tables: ["chain.weight_set_spans", "chain.weight_set_fill"],
    anchors: [
      {
        file: "src/chain-core-weight-sets.ts",
        symbol: "FROM chain.weight_set_spans",
      },
      {
        file: "src/chain-core-weight-sets.ts",
        symbol: "FROM chain.weight_set_fill",
      },
    ],
  },
  // The semantic index's vectors as pgvector's type (0029's tables, ALTERed):
  // ranked by the reader behind semantic search and /ask.
  "0069_search_pgvector.sql": {
    tables: [],
    anchors: [
      { file: "src/semantic-index-pg.ts", symbol: "public.cosine_distance" },
      {
        file: "schemas-src/route-queries.ts",
        symbol: "/api/v1/search/semantic",
      },
    ],
  },
  // Data only: marks the embedding sync's schedule pending once, so an empty
  // semantic index fills at the next cron tick. No table of its own.
  "0076_search_first_fill.sql": {
    tables: [],
    anchors: [{ file: "workers/config.ts", symbol: "EMBEDDING_SYNC_CRON" }],
  },
  // Subnets, the metagraph, stake and balances as decoded state over time
  // (ADR 0029 phases 2 and 3): the producer's state lanes write them through
  // the state-sync route, one pass of chunks at a time.
  "0070_state_subnets_and_stake.sql": {
    tables: [
      "state.walks",
      "state.subnets",
      "state.subnet_identities",
      "state.hyperparams",
      "state.subnet_hyperparams",
      "state.chain_params",
      "state.neuron_registrations",
      "state.axons",
      "state.metagraph_epochs",
      "state.metagraph_current",
      "state.stake_shares",
      "state.hotkey_alpha_epochs",
      "state.balances",
      "state.balance_days",
      "state.child_keys",
      "state.pending_child_keys",
      "state.delegate_takes",
      "state.childkey_takes",
    ],
    anchors: [
      { file: "src/db/state-sync.ts", symbol: "createPgStateSyncStore" },
      { file: "src/state-sync-route.ts", symbol: "handleStateSync" },
      { file: "schemas-src/state-sync.ts", symbol: "StateSyncSchema" },
      // /subnets/{netuid}/alpha-pools and its holders and history read
      // state.hotkey_alpha_epochs and state.stake_shares.
      {
        file: "src/db/state-alpha-pools.ts",
        symbol: "createStateAlphaPoolsStore",
      },
      // /subnets/{netuid}/owner-links reads state.subnets,
      // state.neuron_registrations, state.child_keys and state.stake_shares.
      {
        file: "src/db/state-owner-links.ts",
        symbol: "createStateOwnerLinksStore",
      },
      // /subnets/{netuid}/insider-signals reads state.metagraph_epochs,
      // state.neuron_registrations and state.subnets.
      {
        file: "src/db/state-insider-signals.ts",
        symbol: "createStateInsiderSignalsStore",
      },
      // /accounts/{ss58}/balance/history reads state.balance_days.
      {
        file: "src/db/state-balance-days.ts",
        symbol: "createStateBalanceDaysStore",
      },
      // /accounts/{ss58}/performance reads state.stake_shares and
      // state.hotkey_alpha_epochs at each mark.
      {
        file: "src/db/state-account-performance.ts",
        symbol: "createStateAccountPerformance",
      },
      // /chain/watchlist-changes reads state.delegate_takes with the
      // permits of state.neuron_registrations.
      {
        file: "src/db/state-watch-changes.ts",
        symbol: "createStateWatchChanges",
      },
      // /accounts/{ss58}/balance reads state.balances.
      {
        file: "src/db/state-balance-days.ts",
        symbol: "createStateBalancesStore",
      },
    ],
  },
  // Two app tables no reader or writer named, dropped while empty (ADR 0029
  // phase 8): no table and nothing served, so no surface to anchor.
  "0072_app_unused_tables_dropped.sql": { tables: [], anchors: [] },
  // ALTER-only: state.hyperparams' names become unique per scope, so a
  // hyperparameter and a storage item spelled alike are two parameters.
  "0089_state_param_scopes.sql": { tables: [], anchors: [] },
  // The rest of SubtensorModule's storage as decoded state (ADR 0029 phases
  // 2 and 3): the producer's state lanes write it through the state-sync
  // route; the locks, alpha-dividends, mechanisms and emission-changes
  // routes read it.
  "0073_state_chain_census.sql": {
    tables: [
      "state.subnet_values_current",
      "state.subnet_value_epochs",
      "state.chain_values",
      "state.subnet_account_epochs",
      "state.stake_locks",
      "state.hotkey_locks",
      "state.decaying_locks",
      "state.weights",
      "state.bond_epochs",
      "state.prometheus",
      "state.neuron_certificates",
      "state.weight_commits",
      "state.epoch_weight_commits",
      "state.childkey_thresholds",
      "state.hotkey_owners",
    ],
    anchors: [
      { file: "src/db/state-sync-census.ts", symbol: "writeSubnetValues" },
      { file: "src/db/state-sync-census.ts", symbol: "writeStakeLocks" },
      // #9391: /subnets/{netuid}/weights/similarity reads state.weights.
      // /subnets/{netuid}/weight-matrix reads it through the same store.
      {
        file: "src/db/state-weight-vectors.ts",
        symbol: "createStateWeightVectorsStore",
      },
      { file: "schemas-src/state-sync.ts", symbol: "SubnetValuesSyncSchema" },
    ],
  },
  // Markets and economics (ADR 0029 phase 4): candles, pool samples, the
  // TAO/USD index and the chain's oracle in `market`, and gamma's switch,
  // deposits, spends and the service registry as `state` validity ranges,
  // read by the OHLC, stake-flow, gamma, swap, alpha-asset, service and
  // TAO/USD routes through their stores.
  "0074_market.sql": {
    tables: [
      "market.candles",
      "market.coverage",
      "market.pool_samples",
      "market.tao_usd",
      "market.tao_usd_feeds",
      "state.gamma_network",
      "state.gamma_deposits",
      "state.gamma_spent",
      "state.subnet_services",
    ],
    anchors: [
      { file: "src/subnet-ohlc-market.ts", symbol: "market.candles" },
      { file: "src/pg-market.ts", symbol: "FROM candles" },
      { file: "src/typed-economics-stores.ts", symbol: "FROM pool_samples" },
      {
        file: "src/typed-economics-stores.ts",
        symbol: "FROM state.gamma_deposits",
      },
      {
        file: "src/typed-economics-stores.ts",
        symbol: "FROM state.subnet_services",
      },
      { file: "src/typed-economics-stores.ts", symbol: "FROM tao_usd_feeds" },
      { file: "src/pg-gamma-state.ts", symbol: "gamma_spent" },
      {
        file: "schemas-src/routes/subnet-gamma.ts",
        symbol: "SubnetGammaArtifactSchema",
      },
    ],
  },
  // The lakehouse's Iceberg catalog tables, dropped while empty (ADR 0029
  // phase 8): no table and nothing served, so no surface to anchor.
  "0075_iceberg_catalog_dropped.sql": { tables: [], anchors: [] },
  // An account's relations and the chain's admin actions (ADR 0029 phase 5),
  // derived from the chain core's events and extrinsics as they land, with
  // the relation state kept as validity ranges: read by the account
  // relations and admin actions routes and by the account and subnet routes
  // switched onto them, and written through the relation ranges store.
  "0095_state_relations.sql": {
    tables: [
      "state.relation_event_kinds",
      "state.relation_events",
      "state.admin_actions",
      "state.relation_fill",
      "state.relation_misses",
      "state.identities",
      "state.proxies",
      "state.coldkey_swap_announcements",
      "state.coldkey_swap_policy",
      "state.coldkey_successors",
      "state.hotkey_successors",
      "state.evm_associations",
      "state.storage_entries",
      "state.storage_observations",
    ],
    anchors: [
      {
        file: "schemas-src/routes/account-relations.ts",
        symbol: "AccountRelationsArtifactSchema",
      },
      {
        file: "schemas-src/routes/account-relations.ts",
        symbol: "AdminActionsArtifactSchema",
      },
      { file: "src/pg-relations.ts", symbol: "FROM relation_event_rows" },
      { file: "src/pg-relations.ts", symbol: "FROM admin_action_rows" },
      { file: "src/pg-relation-ranges.ts", symbol: "writeValidityRanges" },
      { file: "src/pg-relation-ranges.ts", symbol: "FROM storage_entries" },
      // The account and subnet routes that read the app tables before:
      // proxies, coldkey swaps, EVM associations and identity from the
      // validity ranges, multisigs and limit orders from the relation events.
      { file: "src/pg-proxies.ts", symbol: "FROM proxies p" },
      {
        file: "src/pg-coldkey-swaps.ts",
        symbol: "FROM coldkey_swap_announcements a",
      },
      { file: "src/pg-coldkey-swaps.ts", symbol: "FROM coldkey_swap_policy p" },
      { file: "src/pg-coldkey-swaps.ts", symbol: "FROM coldkey_successors c" },
      { file: "src/pg-coldkey-swaps.ts", symbol: "FROM hotkey_successors h" },
      {
        file: "src/pg-evm-associations.ts",
        symbol: "FROM evm_association_rows",
      },
      { file: "src/pg-account-identity.ts", symbol: "FROM identities i" },
      { file: "src/pg-multisigs.ts", symbol: "FROM relation_event_rows" },
      {
        file: "src/pg-subnet-limit-orders.ts",
        symbol: "FROM relation_event_rows",
      },
    ],
  },
  // Every storage item no other family holds, and System.Account's nonce,
  // reference counts and flags (ADR 0029 phases 2 and 3): the producer's
  // storage pass writes them through the state-sync route.
  "0077_state_storage_values.sql": {
    tables: [
      "state.storage_items",
      "state.storage_values",
      "state.account_info",
    ],
    anchors: [
      { file: "src/db/state-sync-storage.ts", symbol: "writeStorageValues" },
      { file: "src/db/state-sync-storage.ts", symbol: "writeAccountInfo" },
      { file: "schemas-src/state-sync.ts", symbol: "StorageValuesSyncSchema" },
      // /accounts/{ss58}/autostake reads AutoStakeDestination and
      // AutoStakeDestinationColdkeys from state.storage_values.
      {
        file: "src/db/state-autostake.ts",
        symbol: "createStateAutostakeStore",
      },
    ],
  },
  // The rest of each subnet's economics, chain-wide economics, v497's beta
  // baskets and mechanism weight delegates (ADR 0029 phase 4): the gamma
  // capture fills them, the producer's archive walk posts past samples, and
  // the basket routes read the baskets.
  "0078_market_economics.sql": {
    tables: [
      "market.chain_samples",
      "market.basket_samples",
      "state.basket_holdings",
      "market.basket_holdings_latest",
      "state.mech_weight_delegates",
    ],
    anchors: [
      { file: "src/pg-market.ts", symbol: "FROM basket_samples" },
      { file: "src/pg-market.ts", symbol: "FROM basket_holdings_latest" },
      { file: "src/pg-market.ts", symbol: "FROM chain_samples" },
      { file: "src/pg-gamma-state.ts", symbol: "basket_holdings" },
      { file: "src/pg-gamma-state.ts", symbol: "mech_weight_delegates" },
      { file: "schemas-src/market-sync.ts", symbol: "ChainSampleSyncSchema" },
      { file: "schemas-src/market-sync.ts", symbol: "BasketSamplesSyncSchema" },
      {
        file: "schemas-src/routes/validator-baskets.ts",
        symbol: "ValidatorBasketsArtifactSchema",
      },
    ],
  },
  // The TAO/USD index's readers move to market.tao_usd (ADR 0029 phase 4):
  // the app table's readings copied in, and a view in the row shape the
  // series, current-price and USD-day readers query, routed to the market
  // store by name.
  "0079_tao_usd_typed_reads.sql": {
    tables: [],
    anchors: [
      {
        file: "src/pg-subnet-enrichment.ts",
        symbol: "FROM market.tao_usd_index",
      },
      { file: "src/read-store.ts", symbol: "NATIVE_MARKET_READ_STORE" },
      { file: "src/native-source-manifest.ts", symbol: "market_views" },
      { file: "src/tao-usd-series.ts", symbol: "TAO_USD_TABLE" },
    ],
  },
  // The pool and price half of app.subnet_snapshots as a typed daily series
  // (ADR 0029 phase 4): copied from the app table, then kept by the pool
  // sample write's rollup.
  "0080_market_pool_days.sql": {
    tables: ["market.pool_days"],
    anchors: [
      { file: "src/pg-market.ts", symbol: "INSERT INTO pool_days" },
      { file: "src/native-source-manifest.ts", symbol: '"pool_days"' },
    ],
  },
  // What registering a subnet costs, on the chain-wide economics sample (ADR
  // 0029 phase 4): columns of market.chain_samples, served by
  // /api/v1/chain/economics.
  // The flow, emission-gate, basket-trading and lease parameters, on the
  // chain-wide economics sample: columns of market.chain_samples, served by
  // /api/v1/chain/economics.
  "0088_market_chain_params.sql": {
    tables: [],
    anchors: [
      { file: "src/market-capture.ts", symbol: "TaoFlowCutoff" },
      { file: "src/pg-market.ts", symbol: "basket_trade_price_reference_mode" },
      {
        file: "schemas-src/routes/market-economics.ts",
        symbol: "basket_trade_price_reference_mode",
      },
    ],
  },
  // What registering and mining on each subnet depends on, at the pool
  // sample's own block: columns of market.pool_samples and
  // market.chain_samples, for the one-block market snapshot (#14377).
  "0143_market_registration_samples.sql": {
    tables: [],
    anchors: [
      { file: "src/market-capture.ts", symbol: "MechanismEmissionSplit" },
      { file: "src/pg-market.ts", symbol: "absent_items" },
      { file: "schemas-src/market-sync.ts", symbol: "total_networks" },
    ],
  },
  // Where the candles begin to leave out stake moved within one subnet: a
  // column of market.coverage the build reads and moves back as it builds the
  // older bins again.
  "0144_market_candle_rule.sql": {
    tables: [],
    anchors: [
      { file: "src/pg-market.ts", symbol: "rule_from" },
      { file: "src/pg-market.ts", symbol: "withoutWithinSubnetMoves" },
    ],
  },
  // State before live capture began: the floors, segments and receipts of a
  // walk of older blocks, and how far down public reads may use it.
  "0145_state_history.sql": {
    tables: [
      "state.history_floors",
      "state.history_segments",
      "state.history_chunks",
      "state.history_held",
    ],
    anchors: [
      { file: "src/db/state-history.ts", symbol: "INSERT INTO history_floors" },
      { file: "src/db/history-served.ts", symbol: "FROM history_floors" },
      { file: "schemas-src/state-history.ts", symbol: "parseStateHistory" },
    ],
  },
  // The metagraph's older epochs: an array a runtime lacked is absent, and
  // the daily reads begin where the families they join are whole.
  "0146_state_history_metagraph.sql": {
    tables: [],
    anchors: [
      {
        file: "src/db/state-insider-signals.ts",
        symbol: "neuron_history_start",
      },
      { file: "src/native-source-manifest.ts", symbol: "neuron_history_start" },
    ],
  },
  // How each older row was read, the stake that came before subnet pools and
  // each header's roots.
  "0147_state_history_columns.sql": {
    tables: ["state.legacy_stake", "state.block_roots"],
    anchors: [
      { file: "src/db/state-history.ts", symbol: "sample_interval" },
      { file: "src/db/state-history.ts", symbol: "legacy_stake" },
      { file: "src/db/state-history.ts", symbol: "INSERT INTO block_roots" },
    ],
  },
  // EVM contract code, its assignment ranges, and storage changes, read
  // privately from the state trie.
  "0153_chain_contract_state_history.sql": {
    tables: [
      "state.contract_codes",
      "state.contract_code_changes",
      "state.contract_storage_changes",
    ],
    anchors: [
      { file: "src/db/state-history.ts", symbol: "contract_codes" },
      { file: "src/db/state-history.ts", symbol: "contract_storage_changes" },
      {
        file: "schemas-src/state-history.ts",
        symbol: "CONTRACT_STATE_FAMILY",
      },
    ],
  },
  // Full u64 burn, with no new relation.
  "0154_metagraph_burn_u64.sql": {
    tables: [],
    anchors: [
      { file: "schemas-src/state-sync.ts", symbol: "MetagraphSubnetSchema" },
      { file: "schemas-src/market-sync.ts", symbol: "PoolSampleRowSchema" },
    ],
  },
  // Call arguments too long for their row, posted by the producer.
  "0152_chain_blobs.sql": {
    tables: ["chain.blobs", "chain.blob_uses", "chain.blob_scans"],
    anchors: [
      { file: "src/chain-core-blobs.ts", symbol: "INSERT INTO blobs" },
      { file: "src/chain-core-blobs.ts", symbol: "chain.blob_uses" },
      { file: "src/chain-core-blobs.ts", symbol: "blob_scans" },
    ],
  },
  // Each runtime's metadata, posted by the producer, and its comparison with
  // the version before it, on the upgrade timeline.
  "0149_chain_runtime_metadata.sql": {
    tables: ["chain.runtime_metadata", "chain.runtime_releases"],
    anchors: [
      { file: "src/runtime-metadata-sync.ts", symbol: "metadata_sha256" },
      { file: "src/upgrade-radar.ts", symbol: "recordReleases" },
      {
        file: "schemas-src/routes/runtime-versions.ts",
        symbol: "RuntimeVersionArtifactSchema",
      },
    ],
  },
  "0081_market_registration_cost.sql": {
    tables: [],
    anchors: [
      { file: "src/market-capture.ts", symbol: "NetworkMinLockCost" },
      { file: "src/pg-market.ts", symbol: "network_registration_cost" },
      {
        file: "schemas-src/routes/market-economics.ts",
        symbol: "network_registration_cost",
      },
    ],
  },
  // The rest of app.subnet_snapshots as typed daily tables (ADR 0029 phases
  // 2-4): the chain-derived half in state, the registry's half in app until
  // phase 7, both copied and then written by the snapshot sync.
  "0085_subnet_days.sql": {
    tables: ["state.subnet_days", "app.subnet_registry_days"],
    anchors: [
      {
        file: "src/observations-neon.ts",
        symbol: "INSERT INTO state.subnet_days",
      },
      {
        file: "src/observations-neon.ts",
        symbol: "INSERT INTO app.subnet_registry_days",
      },
    ],
  },
  // app.subnet_snapshots becomes the view of its typed tables (ADR 0029
  // phases 2-4) under the same name, an app_views relation read through the
  // app store; the state export follows it to the typed tables' triggers.
  "0087_subnet_snapshots_view.sql": {
    tables: [],
    anchors: [
      { file: "src/native-source-manifest.ts", symbol: "app_views" },
      { file: "src/native-state-bindings.ts", symbol: "appViews.relations" },
      { file: "src/pg-state-export.ts", symbol: "SNAPSHOT_DAY_TABLES" },
    ],
  },
  // app.tao_usd_index becomes the view of market.tao_usd (ADR 0029 phase 4)
  // under the same name, an app_views relation read through the app store;
  // the state export follows it to the typed series' trigger.
  "0090_tao_usd_index_view.sql": {
    tables: [],
    anchors: [
      { file: "src/native-source-manifest.ts", symbol: "app_views" },
      { file: "src/native-state-bindings.ts", symbol: "appViews.relations" },
      { file: "src/pg-state-export.ts", symbol: "TYPED_VIEW_TABLES" },
    ],
  },
  // The child-key detail's and the locks' app tables, never written, dropped
  // once their reads moved to the state schema (ADR 0029 phase 3).
  "0091_child_keys_and_locks_dropped.sql": { tables: [], anchors: [] },
  // The Gamma events' app table, never written, dropped once the chain
  // core held the events it was meant to decode (ADR 0029 phase 4).
  "0094_gamma_events_dropped.sql": { tables: [], anchors: [] },
  // Owner-approved Auth.md registration: an agent's registration, the owner's
  // browser approval and the access tokens it leads to, written by the
  // registration flow and read back by the OAuth provider's token resolver.
  "0097_agent_auth.sql": {
    tables: [
      "app.agent_auth_ceremonies",
      "app.agent_auth_registrations",
      "app.agent_auth_tokens",
    ],
    anchors: [
      {
        file: "src/agent-auth-store-pg.ts",
        symbol: '"app.agent_auth_registrations"',
      },
      {
        file: "src/agent-auth-store-pg.ts",
        symbol: '"app.agent_auth_ceremonies"',
      },
      { file: "src/agent-auth-store-pg.ts", symbol: '"app.agent_auth_tokens"' },
      { file: "src/agent-auth.ts", symbol: "ctx.store.createRegistration" },
      { file: "src/agent-auth.ts", symbol: "ctx.store.resolveToken" },
    ],
  },
  // The probe history on typed tables in ops (ADR 0029 phase 7): every probe,
  // each surface's newest status and the daily uptime rollup, written by the
  // native observation writers and read through the app-shaped ops views.
  "0098_ops_surface_health.sql": {
    tables: ["ops.surface_probes", "ops.surface_latest", "ops.surface_days"],
    anchors: [
      {
        file: "src/surface-health-pg.ts",
        symbol: "INSERT INTO ops.surface_probes",
      },
      {
        file: "src/surface-health-pg.ts",
        symbol: "INSERT INTO ops.surface_latest",
      },
      {
        file: "src/surface-health-pg.ts",
        symbol: "INSERT INTO ops.surface_days",
      },
      { file: "src/native-state-bindings.ts", symbol: "NATIVE_OPS_READ_STORE" },
    ],
  },
  // The chain core's insert-path functions and its compress job, replaced in
  // place so neither waits on the other: no table and nothing served.
  "0099_chain_core_compress_locks.sql": { tables: [], anchors: [] },
  // The SubnetOwnerChanged events beside the columnstore, kept by 0100's
  // trigger, and the record of the writer's fill of the rows held before it:
  // the chain-ownership lane reads the stream from them.
  "0100_chain_core_owner_changes.sql": {
    tables: ["chain.subnet_owner_changes", "chain.subnet_owner_change_fill"],
    anchors: [
      {
        file: "src/chain-core-ownership.ts",
        symbol: "FROM chain.subnet_owner_changes",
      },
      {
        file: "src/chain-core-ownership.ts",
        symbol: "FROM chain.subnet_owner_change_fill",
      },
    ],
  },
  // Each Transfer's (span, sender, recipient) beside the columnstore, kept by
  // 0105's trigger, and the record of the writer's fill of the rows held
  // before it: the chain-transfers and chain-transfer-pairs lanes read their
  // windows from them.
  "0105_chain_core_transfer_pairs.sql": {
    tables: ["chain.transfer_pair_spans", "chain.transfer_pair_fill"],
    anchors: [
      {
        file: "src/chain-core-transfers.ts",
        symbol: "FROM chain.transfer_pair_spans",
      },
      {
        file: "src/chain-core-transfers.ts",
        symbol: "FROM chain.transfer_pair_fill",
      },
      // /chain/transfers/daily reads a day's whole spans and the fill's edge.
      {
        file: "src/chain-core-transfer-days.ts",
        symbol: "FROM chain.transfer_pair_spans t JOIN s ON s.span = t.span",
      },
      {
        file: "src/chain-core-transfer-days.ts",
        symbol: "FROM chain.transfer_pair_fill f",
      },
    ],
  },
  // The registry's published generations on typed tables in the registry
  // schema (ADR 0029 phase 7): the intake's artifacts, manifests and pointer,
  // kept by 0101's trigger on auth.kv_entries and read by the control
  // namespace.
  "0101_registry_publications.sql": {
    tables: [
      "registry.publication_objects",
      "registry.publication_manifests",
      "registry.publication_pointer",
    ],
    anchors: [
      {
        file: "src/pg-registry-publications.ts",
        symbol: "FROM registry.publication_objects",
      },
      {
        file: "src/pg-registry-publications.ts",
        symbol: "FROM registry.publication_manifests",
      },
      {
        file: "src/pg-registry-publications.ts",
        symbol: "FROM registry.publication_pointer",
      },
      {
        file: "src/native-auth-controls.ts",
        symbol: "withRegistryPublications(",
      },
    ],
  },
  // The retired stake ledgers and the D1 copy staging tables, dropped with
  // their rows once their readers moved to the state schema (MET-7467).
  "0102_stake_ledgers_dropped.sql": { tables: [], anchors: [] },
  // Indexes on the basket holdings for one subnet's read and the holdings
  // capture's newest block (#12021): no table, read by the market store.
  "0103_basket_holdings_subnet_index.sql": {
    tables: [],
    anchors: [
      {
        file: "src/pg-market.ts",
        symbol: "WHERE h.netuid = ? ORDER BY h.spot_tao DESC, h.hotkey LIMIT ?",
      },
    ],
  },
  // Each basket capture's receipt on its chain sample (#12019): no new table,
  // written in the capture's transaction and served on its capture.
  "0104_basket_capture_receipts.sql": {
    tables: [],
    anchors: [
      { file: "src/pg-market.ts", symbol: "basket_funds_received" },
      { file: "src/validator-baskets.ts", symbol: "function captureReceipt(" },
    ],
  },
  // The chain core's insert trigger and partition check, replaced in place so
  // concurrent writes take their locks in one order: no table and nothing
  // served.
  "0106_chain_core_write_lock_order.sql": { tables: [], anchors: [] },
  // The relation tables the state schema superseded (0050, 0051, 0055's
  // multisigs), never written, dropped once their readers moved to the state
  // relations (0095).
  "0107_superseded_relation_tables_dropped.sql": { tables: [], anchors: [] },
  // The account id sequences pass from the old tables' identities to the
  // typed tables (0083) that allocate from them: no table.
  "0108_account_sequences_owned_by_typed_tables.sql": {
    tables: [],
    anchors: [
      { file: "src/account-users-pg.ts", symbol: "app.rpc_accounts_id_seq" },
    ],
  },
  // Each subnet's (span, kind) totals and each (kind, participant)'s newest
  // block beside the columnstore, kept by 0109's trigger, and the record of
  // the writer's fill of the rows held before it: a subnet's event summary
  // reads its window from them.
  "0109_chain_core_subnet_event_spans.sql": {
    tables: [
      "chain.subnet_event_spans",
      "chain.subnet_event_actors",
      "chain.subnet_event_fill",
    ],
    anchors: [
      {
        file: "src/chain-core-subnet-event-summary.ts",
        symbol: "FROM chain.subnet_event_spans",
      },
      {
        file: "src/chain-core-subnet-event-summary.ts",
        symbol: "FROM chain.subnet_event_actors",
      },
      {
        file: "src/chain-core-subnet-event-summary.ts",
        symbol: "FROM chain.subnet_event_fill",
      },
      {
        file: "src/subnet-indexed-aggregates.ts",
        symbol: "loadChainCoreSubnetEventSummary(",
      },
    ],
  },
  // Each stake event's (hotkey, span, coldkey, kind) beside the columnstore,
  // kept by 0110's trigger, and the record of the writer's fill of the rows
  // held before it: a validator's nominators read their window from them.
  "0110_chain_core_stake_nominator_spans.sql": {
    tables: ["chain.stake_nominator_spans", "chain.stake_nominator_fill"],
    anchors: [
      {
        file: "src/chain-core-validator-nominators.ts",
        symbol: "FROM chain.stake_nominator_spans",
      },
      {
        file: "src/chain-core-validator-nominators.ts",
        symbol: "FROM chain.stake_nominator_fill",
      },
      {
        file: "src/validator-nominators-indexed.ts",
        symbol: "loadChainCoreValidatorNominators(",
      },
    ],
  },
  // Keys on 0105's transfer spans by sender and by recipient, newest span
  // first: no table, read by an account's counterparties.
  "0111_chain_core_transfer_pair_account_keys.sql": {
    tables: [],
    anchors: [
      {
        file: "src/chain-core-counterparties.ts",
        symbol: "t.network_id = ? AND t.sender = p.account",
      },
      {
        file: "src/chain-core-counterparties.ts",
        symbol: "t.network_id = ? AND t.recipient = p.account",
      },
      // An account's first funders and recent recipients read both keys too.
      {
        file: "src/chain-core-account-funding.ts",
        symbol: "t.network_id = ? AND t.recipient = ?::bigint",
      },
      {
        file: "src/chain-core-account-funding.ts",
        symbol: "s.network_id = ? AND s.sender = ?::bigint",
      },
    ],
  },
  // 0099's plan and lock settings on the chain core's later fills and insert
  // triggers: no table, and no read of its own.
  "0112_chain_core_fill_settings.sql": { tables: [], anchors: [] },
  // The WeightsSet decode reads a mechanism's storage index as its subnet,
  // and the record of the refill of the rows 0092's decode left without one:
  // the weights projections wait for it, as for 0092's fill.
  "0113_chain_core_weight_set_mechanisms.sql": {
    tables: ["chain.weight_set_refill"],
    anchors: [
      {
        file: "src/chain-core-weight-sets.ts",
        symbol: "FROM chain.weight_set_refill",
      },
    ],
  },
  // The orders a limit order event's extrinsic carried, kept in the event's
  // detail by 0095's relation_row: no table, read for a subnet's order book's
  // limit prices.
  "0114_limit_order_detail.sql": {
    tables: [],
    anchors: [
      {
        file: "src/pg-subnet-limit-orders.ts",
        symbol: "detail -> 'limit_order' AS candidates",
      },
    ],
  },
  // Spec 498's Gamma balance events as relation kinds, and their events held
  // before the file derived once: no table, read by the account relations
  // feed with every other kind.
  "0115_gamma_balance_relations.sql": {
    tables: [],
    anchors: [
      { file: "src/pg-relations.ts", symbol: "FROM relation_event_rows" },
    ],
  },
  // GammaDeposits at spec 498's first block, written once by the
  // gamma-deposit-seed state-sync family and read as the start of each
  // subnet's deposit history on /subnets/{netuid}/gamma/history.
  "0116_gamma_deposit_seed.sql": {
    tables: ["state.gamma_deposit_seed"],
    anchors: [
      { file: "src/db/state-sync-storage.ts", symbol: "writeGammaDepositSeed" },
      { file: "src/pg-gamma-ledger.ts", symbol: "FROM gamma_deposit_seed" },
    ],
  },
  // Each mechanism above 0's own Incentive and LastUpdate (#13162): the
  // metagraph family writes them with its subnet, and a mechanism-scoped
  // neuron read overlays them on the subnet's metagraph.
  "0117_mechanism_neurons.sql": {
    tables: ["state.mechanism_epochs", "state.mechanism_current"],
    anchors: [
      { file: "src/db/state-sync.ts", symbol: "writeMechanisms" },
      { file: "src/db/state-neurons.ts", symbol: "JOIN mechanism_current k" },
      { file: "schemas-src/state-sync.ts", symbol: "MetagraphMechanismSchema" },
    ],
  },
  // The chain core's EVM transactions by hash: /evm/transactions/{hash}
  // finds a transaction's Executed event through them, and declines until the
  // fill is done.
  "0118_chain_core_evm_transactions.sql": {
    tables: ["chain.evm_transactions", "chain.evm_transaction_fill"],
    anchors: [
      {
        file: "src/chain-core-detail.ts",
        symbol: "JOIN chain.evm_transactions",
      },
      {
        file: "src/chain-core-detail.ts",
        symbol: "FROM chain.evm_transaction_fill",
      },
    ],
  },
  // The chain core's extrinsics by UTC day and by (day, signer) beside the
  // columnstore, kept by 0119's trigger through each transaction's parts
  // (folded at its commit, never read), and the record of the writer's fill
  // of the rows held before it: the chain/activity and chain/fees lanes read
  // their windows' whole days from them.
  "0119_chain_core_extrinsic_days.sql": {
    tables: [
      "chain.extrinsic_days",
      "chain.extrinsic_signer_days",
      "chain.extrinsic_day_fill",
      "chain.extrinsic_day_parts",
    ],
    anchors: [
      {
        file: "src/chain-core-extrinsic-days.ts",
        symbol: "FROM chain.extrinsic_days d",
      },
      {
        file: "src/chain-core-extrinsic-days.ts",
        symbol: "FROM chain.extrinsic_signer_days s",
      },
      {
        file: "src/chain-core-extrinsic-days.ts",
        symbol: "FROM chain.extrinsic_day_fill f",
      },
      {
        file: "src/projection-lanes.ts",
        symbol: "loadChainCoreExtrinsicDays(",
      },
    ],
  },
  // StakeTransferred and StakeSwapped as relation kinds, and the refill of
  // their events held before the file: relation_refill is read through
  // relation_coverage's `refilling`, by the relations feed for the families
  // it asks for and by the owner links for their stake paths.
  "0120_stake_transfer_relations.sql": {
    tables: ["state.relation_refill"],
    anchors: [
      {
        file: "src/pg-relations.ts",
        symbol: "refilling FROM relation_coverage",
      },
      {
        file: "src/db/state-owner-links.ts",
        symbol: "family = 'stake' AND method = 'StakeTransferred'",
      },
    ],
  },
  // The insider signals' daily row: written by the lane on the deregistration
  // lane's cron, read back by the score history and the chain ranking.
  "0121_subnet_insider_daily.sql": {
    tables: ["app.subnet_insider_daily"],
    anchors: [
      { file: "workers/api.ts", symbol: "runSubnetInsiderDailyLane(env, {" },
      {
        file: "src/insider-daily.ts",
        symbol: "ON CONFLICT (netuid, snapshot_date) DO UPDATE SET",
      },
      {
        file: "src/insider-daily.ts",
        symbol: " WHERE netuid = ? AND snapshot_date >= ?",
      },
    ],
  },
  // A subnet's metagraph for a UTC day on which its epoch did not run (root
  // runs none): the metagraph family writes the day's first pass, and the
  // neuron and axon reads use the view. Burn history bounds each source
  // separately before combining the latest, daily and epoch records.
  "0122_metagraph_day_passes.sql": {
    tables: ["state.metagraph_day_passes"],
    anchors: [
      {
        file: "src/db/state-sync.ts",
        symbol: "INSERT INTO metagraph_day_passes",
      },
      {
        file: "src/db/state-neurons.ts",
        symbol: "JOIN metagraph_history e USING (netuid, block_number)",
      },
      {
        file: "src/db/subnet-history-state.ts",
        symbol: "FROM metagraph_day_passes",
      },
    ],
  },
  // The admin actions a Multisig, Proxy or Utility call dispatched, derived
  // beside the direct ones, and their two refills in 0120's relation_refill:
  // no new table. The root call table reads them through the root filter,
  // which is the partial index's predicate, and waits on the root refill.
  "0123_admin_actions_wrapped.sql": {
    tables: [],
    anchors: [
      {
        file: "src/pg-relations.ts",
        symbol: "(via LIKE 'Sudo.%' OR pallet = 'Sudo')",
      },
      { file: "src/pg-relations.ts", symbol: '"root_calls"' },
      { file: "src/root-calls.ts", symbol: "root: true" },
    ],
  },
  // Spec 499's HotkeyDisassociated as a key_swap relation kind, and its events
  // held before the file derived once: no table, read by the account
  // relations feed with every other kind.
  "0124_hotkey_disassociated_relations.sql": {
    tables: [],
    anchors: [
      { file: "src/pg-relations.ts", symbol: "FROM relation_event_rows" },
    ],
  },
  // The 5m and 15m widths of /subnets/{netuid}/ohlc: built by the market lane
  // beside the hourly candles, and read by the market tier for a sub-hour width.
  "0125_market_candles_5m.sql": {
    tables: ["market.candles_5m"],
    anchors: [
      { file: "src/pg-market.ts", symbol: 'table: "candles_5m"' },
      { file: "src/subnet-ohlc-market.ts", symbol: '"candles_5m"' },
    ],
  },
  // The relation refills leave the writer's insert for a job of their own:
  // a function and a procedure, no table.
  "0126_relation_refill_job.sql": { tables: [], anchors: [] },
  "0127_chain_core_block_author_feeds.sql": {
    tables: [],
    anchors: [
      {
        file: "src/chain-core-read.ts",
        symbol: "pending.block_number > 0 AND pending.author IS NULL",
      },
      {
        file: "src/blocks-cold-tier.ts",
        symbol: "chainCoreIndexedAuthorRows(",
      },
    ],
  },
  // A subnet's history before the state lanes began, written by the
  // subnet-history state-sync family into state.subnets and
  // state.subnet_identities, which the identity-history, ownership and
  // lifecycle reads serve: subnet_history holds each netuid's floor, and
  // block_times dates the blocks the chain core's headers do not reach.
  "0128_state_subnet_history.sql": {
    tables: ["state.subnet_history", "state.block_times"],
    anchors: [
      { file: "src/db/state-sync-history.ts", symbol: "writeSubnetHistory" },
      { file: "schemas-src/state-sync.ts", symbol: "SubnetHistorySyncSchema" },
      { file: "src/db/subnet-history-state.ts", symbol: "FROM block_times" },
      { file: "src/db/subnet-state.ts", symbol: "FROM block_times" },
    ],
  },
  // The chain's own registration block where a runtime upgrade rewrote it: a
  // column of state.subnets, which the writer settles against the chain's
  // events and the deregistration ranking reads.
  "0148_state_registration_rewrites.sql": {
    tables: [],
    anchors: [
      { file: "src/db/state-registrations.ts", symbol: "settleRegistrations" },
      { file: "src/db/state-sync.ts", symbol: "chain_registered_at" },
      {
        file: "src/db/subnet-history-state.ts",
        symbol: "COALESCE(s.chain_registered_at, s.registered_at_block)",
      },
    ],
  },
  // An index on the closed stake share rows: no table, read by the stake
  // routes' arm that reads the shares closed after a subnet's epoch.
  "0129_stake_shares_closed.sql": {
    tables: [],
    anchors: [
      {
        file: "src/db/state-stake-reads.ts",
        symbol: "AND valid_to > ${block} AND valid_from <= ${block}",
      },
    ],
  },
  // The retained block copy and its schema, dropped with their rows once
  // every block route answered from the chain core (#13852), and only where
  // the chain core's coverage already holds every height the copy served.
  "0130_retained_blocks_dropped.sql": { tables: [], anchors: [] },
  // The legacy economics tables (0047, 0048, 0049) but app.chain_gamma, which
  // no typed row can hold, dropped once their routes answered from the typed
  // market and state tables (0074).
  "0131_legacy_economics_tables_dropped.sql": { tables: [], anchors: [] },
  // The retired account balance copy, dropped with its rows only where the
  // typed balance state holds every account of its newest pass.
  "0132_account_balances_dropped.sql": { tables: [], anchors: [] },
  // A basket sample's target count, written by the market-sync route and
  // served by the basket routes.
  "0133_basket_targets_count.sql": {
    tables: [],
    anchors: [
      { file: "schemas-src/market-sync.ts", symbol: "targets_count" },
      { file: "src/pg-market.ts", symbol: '["targets_count", "integer"]' },
    ],
  },
  // The gamma network's switch and oracle before the gamma capture began,
  // written by the gamma-network-history state-sync family into
  // state.gamma_network: gamma_network_history holds the floor.
  "0134_state_gamma_network_history.sql": {
    tables: ["state.gamma_network_history"],
    anchors: [
      {
        file: "src/db/state-sync-gamma-history.ts",
        symbol: "writeGammaNetworkHistory",
      },
      {
        file: "schemas-src/state-sync.ts",
        symbol: "GammaNetworkHistorySyncSchema",
      },
    ],
  },
  // app.chain_gamma and the Root basket receiver's tables, dropped once
  // state.gamma_network and market.basket_samples hold their history.
  "0135_legacy_gamma_and_basket_tables_dropped.sql": {
    tables: [],
    anchors: [],
  },
  "0136_state_balance_close_parts.sql": {
    tables: ["state.balance_close_parts"],
    anchors: [
      { file: "schemas-src/state-sync.ts", symbol: "close_kind" },
      { file: "src/db/state-sync.ts", symbol: "recordBalancePart" },
    ],
  },
  "0139_chain_legacy_stake.sql": {
    tables: ["chain.legacy_stake_fill"],
    anchors: [
      { file: "src/chain-core-read.ts", symbol: "stake_flow_tao" },
      { file: "src/blocks.ts", symbol: "economic_activity_tao" },
    ],
  },
  // Account events an older decoder passed by, derived in the database from
  // the raw events into the account index its readers already serve, and the
  // index the EVM receipt repair pages through.
  "0150_chain_account_event_refill.sql": {
    tables: [
      "chain.account_event_refill",
      "chain.account_event_refill_kinds",
      "chain.account_event_refill_unproved",
    ],
    anchors: [
      { file: "src/chain-core-read.ts", symbol: "FROM chain.account_events" },
      { file: "src/chain-core-pg.ts", symbol: "chainCoreReceiptsPending" },
    ],
  },
  // The refill's own limit on compressed rows, with no new relation.
  "0155_chain_account_event_refill_decompression.sql": {
    tables: [],
    anchors: [
      { file: "src/chain-core-read.ts", symbol: "FROM chain.account_events" },
    ],
  },
  // The refill's record as one row a range, with no new relation.
  "0156_chain_account_event_refill_ranges.sql": {
    tables: [],
    anchors: [
      { file: "src/chain-core-read.ts", symbol: "FROM chain.account_events" },
    ],
  },
  // The refill's stake calls read once a slice, with no new relation.
  "0157_chain_account_event_refill_signers.sql": {
    tables: [],
    anchors: [
      { file: "src/chain-core-read.ts", symbol: "FROM chain.account_events" },
    ],
  },
  "0142_storage_key_width.sql": {
    tables: [],
    anchors: [
      { file: "schemas-src/state-sync.ts", symbol: "StorageValuesSyncSchema" },
    ],
  },
  "0151_chain_upgrade_block_version.sql": {
    // Corrects the version ten upgrade blocks are held under; no relation.
    tables: [],
    anchors: [],
  },
  "0141_finney_509_post_state.sql": {
    // One finalized header correction, no new relations.
    tables: [],
    anchors: [],
  },
  "0140_chain_accounts_cover_ss58.sql": {
    // A covering index so the row render's signer lateral answers ss58 from
    // the index alone; no table and no surface change, the read it serves
    // is chainCoreExtrinsicRows (src/chain-core-read.ts).
    tables: [],
    anchors: [],
  },
  "0138_state_genesis_balances.sql": {
    tables: ["state.genesis_balances"],
    anchors: [
      {
        file: "schemas-src/state-sync.ts",
        symbol: "GenesisBalancesSyncSchema",
      },
      { file: "src/db/state-sync.ts", symbol: "writeGenesisBalances" },
    ],
  },
  "0137_state_balance_day_locks.sql": {
    tables: [],
    anchors: [
      { file: "schemas-src/state-sync.ts", symbol: "misc_frozen" },
      { file: "src/account-balance-history.ts", symbol: "fee_frozen_rao" },
    ],
  },
};

/** The legacy-port files that predate the gate, pinned exactly. Shrink-only:
 * classify a file (move it to FAMILY_ANCHORS, or retire it) and delete its
 * row here in the same change. Never add to this list. */
const PRE_GATE_BACKLOG: readonly string[] = [
  "0000_source_metadata.sql",
  "0001_retained_blocks.sql",
  "0002_retained_sequences.sql",
  "0003_retained_feed_order.sql",
  "0004_lane_health.sql",
  "0005_lane_health_activate.sql",
  "0006_generated_artifacts.sql",
  "0007_registry_health.sql",
  "0008_registry_health_activate.sql",
  "0009_auth_kv.sql",
  "0010_account_state.sql",
  "0011_account_state_activate.sql",
  "0012_economic_history.sql",
  "0013_economic_history_activate.sql",
  "0014_account_observations.sql",
  "0015_account_observations_activate.sql",
  "0016_chain_control.sql",
  "0017_chain_control_activate.sql",
  "0018_raw_capture.sql",
  "0019_raw_capture_activate.sql",
  "0020_root_basket.sql",
  "0021_root_basket_activate.sql",
  "0022_closed_day_revisions.sql",
  "0024_neuron_documents.sql",
  "0025_neuron_documents_activate.sql",
  "0026_jobs.sql",
  "0027_closed_day_revisions_activate.sql",
  "0028_auth_rate_limits.sql",
  "0029_search_index.sql",
  "0030_cron.sql",
  "0031_subnet_status_actor.sql",
  "0032_mcp_sessions.sql",
  "0033_account_numeric.sql",
  "0034_chain_firehose_actor.sql",
  "0035_usage_row_identity.sql",
  "0036_usage_row_identity_activate.sql",
];

/**
 * TypeScript comments, dropped before an anchor is looked for. Prose is not a
 * contract surface.
 *
 * Paired with `withoutSqlComments` below, which does the same job for the
 * migration side: two functions because `--` and `//` are different languages'
 * comment syntax and the SQL one has to respect string literals. Same reason
 * for both -- a comment naming a thing is not that thing.
 */

/**
 * SQL comments, dropped before anything is read out of a migration.
 *
 * The anchor check above (`stripComments`) strips comments because a comment
 * satisfied one. The table enumeration needs the same treatment, and
 * the consequence here is the uglier one: a migration that MENTIONS a table it
 * does not create -- `-- CREATE TABLE app.legacy_x, dropped in 0039` is the
 * natural way to write that -- would have this gate demand a contract surface
 * for a table that does not exist. Whoever hit that would satisfy it by
 * inventing an anchor, which is how fiction gets into FAMILY_ANCHORS.
 *
 * Line-wise for `--` so a `--` inside a string literal is not mistaken for a
 * comment; block comments are removed outright. Nothing in migrations/postgres
 * relies on either shape today, which is exactly when to add this rather than
 * after a migration has been misread.
 */
function withoutSqlComments(sql: string): string {
  return sql
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .split("\n")
    .map((line) => {
      let quote: string | null = null;
      for (let i = 0; i < line.length; i += 1) {
        const ch = line[i];
        if (quote) {
          if (ch === quote) quote = null;
          continue;
        }
        if (ch === "'" || ch === '"') {
          quote = ch;
          continue;
        }
        if (ch === "-" && line[i + 1] === "-") return line.slice(0, i);
      }
      return line;
    })
    .join("\n");
}

function createdTables(sql: string): string[] {
  return [
    ...withoutSqlComments(sql).matchAll(
      /CREATE (?:UNLOGGED )?TABLE (?:IF NOT EXISTS )?([a-z_]+\.[a-z_0-9]+)/g,
    ),
  ].map((match) => match[1] as string);
}

test("a table the SQL only mentions is not a table the SQL creates", () => {
  // The negative cases, which are the whole point: the enumeration above is a
  // regex over migration text, and nothing in migrations/postgres exercises
  // either shape today. Without these, stripping comments would be an
  // unverified claim.
  assert.deepEqual(
    createdTables(`-- CREATE TABLE app.legacy_x, dropped in 0039
       CREATE TABLE app.real_one (id bigint);`),
    ["app.real_one"],
    "a commented-out CREATE TABLE is being counted as created",
  );
  assert.deepEqual(
    createdTables(`/* historical: CREATE TABLE app.block_commented (x int) */
       CREATE TABLE app.real_two (id bigint);`),
    ["app.real_two"],
    "a block-commented CREATE TABLE is being counted as created",
  );
  // And a `--` inside a string literal is not a comment, so a default value
  // containing one must not truncate the statement that follows it.
  assert.deepEqual(
    createdTables(
      `CREATE TABLE app.with_default (note text DEFAULT 'a -- b');
       CREATE TABLE app.after_it (id bigint);`,
    ),
    ["app.with_default", "app.after_it"],
    "a double dash inside a string literal is being read as a comment",
  );
});

test("every serving-schema family declares its contract surface or sits in the shrinking backlog", () => {
  const files = readdirSync(MIGRATIONS_DIR)
    .filter((file) => file.endsWith(".sql"))
    .sort();
  const failures: string[] = [];
  const backlog = new Set(PRE_GATE_BACKLOG);
  for (const file of files) {
    const declared = FAMILY_ANCHORS[file];
    if (backlog.has(file)) {
      backlog.delete(file);
      assert.equal(
        declared,
        undefined,
        `${file} is both in the backlog and FAMILY_ANCHORS -- remove its backlog row`,
      );
      continue;
    }
    if (!declared) {
      failures.push(
        `${file}: new family with no declared contract surface -- add a FAMILY_ANCHORS entry (tables + verified anchors) in this change`,
      );
      continue;
    }
    const sql = readFileSync(join(MIGRATIONS_DIR, file), "utf8");
    const actual = createdTables(sql).sort();
    const pinned = [...declared.tables].sort();
    if (JSON.stringify(actual) !== JSON.stringify(pinned)) {
      failures.push(
        `${file}: created tables [${actual.join(", ")}] differ from the declared [${pinned.join(", ")}] -- every table needs its surface declared`,
      );
    }
    if (declared.tables.length > 0 && declared.anchors.length === 0) {
      failures.push(`${file}: creates tables but declares no anchors`);
    }
    for (const anchor of declared.anchors) {
      if (!existsSync(anchor.file)) {
        failures.push(`${file}: anchor file missing: ${anchor.file}`);
        continue;
      }
      // CODE, NOT PROSE. A plain `includes` over the whole file let a COMMENT
      // satisfy an anchor, and that is not a hypothetical: this gate declared
      // "gamma_events is served through the account events feed --
      // src/account-events.ts reads it into the feed contract", and the only
      // occurrence of `gamma_events` in that file was the comment saying the
      // opposite ("these land raw-only in chain_detail_chain_events today, and
      // the structured decode ... lands with the engine"). Same for
      // limit_order_events. So this file's own header -- written because "a
      // stale answer to exactly that question was asserted on the record" --
      // was asserting two surfaces that do not exist, satisfied by the prose
      // denying them.
      //
      // Prose has no compiler: a comment naming a symbol reads as a reference
      // and fails nothing when the symbol never arrives. Comments are
      // therefore stripped before the anchor is looked for.
      if (
        !stripTsComments(readFileSync(anchor.file, "utf8")).includes(
          anchor.symbol,
        )
      ) {
        failures.push(
          `${file}: anchor symbol "${anchor.symbol}" not found in ${anchor.file}'s CODE` +
            " (a comment mentioning it does not count -- anchor a real symbol," +
            " or declare the surface as pending rather than served)",
        );
      }
    }
  }
  for (const stale of backlog) {
    failures.push(
      `backlog names a file that no longer exists: ${stale} -- delete its row`,
    );
  }
  for (const stale of Object.keys(FAMILY_ANCHORS)) {
    if (!files.includes(stale)) {
      failures.push(
        `FAMILY_ANCHORS names a file that no longer exists: ${stale}`,
      );
    }
  }
  assert.deepEqual(failures, [], failures.join("\n"));
});
