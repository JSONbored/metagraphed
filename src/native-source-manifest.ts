import type {
  NativeSource,
  NativeSourceDefinition,
} from "./native-api-process.ts";

/** Runtime relations only. Source ledgers, load-phase migration state and
 * retained forensic copies belong to the separate import/custody process. */
export const NATIVE_SOURCE_RELATIONS = Object.freeze({
  app: Object.freeze([
    "account_api_keys",
    "account_balances",
    "account_balances_passes",
    "account_identity",
    "account_identity_history",
    "account_position_daily_documents",
    "account_position_daily_members",
    "agent_auth_ceremonies",
    "agent_auth_registrations",
    "agent_auth_tokens",
    "alert_deliveries",
    "alert_triggers",
    "alpha_assets",
    "api_key_blocks",
    "api_key_usage_daily",
    "api_quota_daily",
    "api_usage_rollup",
    "api_usage_rollup_batches",
    "archive_export_revisions",
    "attribution_candidates",
    "attribution_sweeps",
    "blocks_head",
    "chain_alert_deliveries",
    "chain_alert_triggers",
    "chain_concentration_daily",
    "chain_gamma",
    "coldkey_swap_announcements",
    "coldkey_swap_policy",
    "compute_declarations",
    "emission_flow_watch",
    "emission_gate_param_history",
    "gamma_deposits",
    "generated_artifacts",
    "github_accounts",
    "key_successors",
    "lane_health",
    "lane_health_clocks",
    "lane_health_current",
    "lane_health_verdict_latest",
    "native_export_revisions",
    "neuron_daily_documents",
    "neuron_daily_members",
    "neuron_document_projections",
    "neurons_capture_batches",
    "neurons_documents",
    "neurons_members",
    "neurons_passes",
    "oauth_provider_clients",
    "oauth_provider_grants",
    "oauth_provider_tokens",
    "origin_reachability",
    "providers",
    "proxies",
    "push_subscriptions",
    "quota_daily",
    "raw_capture_archives",
    "raw_capture_batches",
    "raw_capture_budget",
    "raw_capture_chunks",
    "raw_capture_selected",
    "raw_capture_state",
    "revenue_observations",
    "revenue_probe_failures",
    "root_basket_capture_completions",
    "root_basket_capture_pages",
    "root_basket_captures",
    "root_basket_current",
    "root_basket_fund_snapshots",
    "root_basket_holdings",
    "root_basket_targets",
    "route_usage_daily",
    "route_usage_receipts",
    "rpc_accounts",
    "rpc_requests",
    "rpc_usage_archive_days",
    "rpc_usage_events",
    "rpc_usage_prune_state",
    "self_health_checks",
    "self_health_daily",
    "subnet_alpha_dividends",
    "subnet_burn_history",
    "subnet_deregistration_daily",
    "subnet_emission_enabled_history",
    "subnet_gamma",
    "subnet_hyperparams",
    "subnet_hyperparams_history",
    "subnet_identity",
    "subnet_identity_history",
    "subnet_insider_daily",
    "subnet_lifecycle",
    "subnet_mechanisms",
    "subnet_ownership",
    "subnet_ownership_history",
    "subnet_registry_days",
    "subnet_services",
    "subnets",
    "surface_checks",
    "surface_failure_daily",
    "surface_history",
    "surface_status",
    "surface_uptime_daily",
    "surfaces",
    "swap_balancer",
    "tao_usd_oracle",
    "treasury_readings",
    "usage_daily",
    "user_blocks",
    "users",
    "watch_push_subscriptions",
    "webhook_deliveries",
    "webhook_subscriptions",
    "x402_payment_attempts",
  ]),
  auth: Object.freeze([
    "kv_entries",
    "rate_limit_buckets",
    "rate_limit_policies",
  ]),
  jobs: Object.freeze([
    "capacity",
    "cron_policy",
    "cron_runs",
    "cron_schedules",
    "cron_skips",
    "deliveries",
    "messages",
    "queues",
  ]),
  realtime: Object.freeze([
    "alerter_owner",
    "chain_firehose_actor",
    "mcp_capacity",
    "mcp_sessions",
    "subnet_status_actor",
  ]),
  retained: Object.freeze([
    "history_block_authors",
    "history_block_chunks",
    "history_block_counts",
    "history_block_source_counts",
    "history_block_sources",
    "history_block_state",
    "history_blocks",
  ]),
  retained_views: Object.freeze(["history_block_rows"]),
  search: Object.freeze(["indexes", "vectors"]),
  // The chain core (ADR 0029, migration 0057): finalized chain facts, written
  // by the producer profile's chain-detail lane and read by everything else.
  chain: Object.freeze([
    "account_event_days",
    "account_event_fill",
    "account_event_rollup_fill",
    "account_event_rollups",
    "account_event_spans",
    "account_events",
    "accounts",
    "blocks",
    "calls",
    "coverage",
    "event_kinds",
    "events",
    "evm_transaction_fill",
    "evm_transactions",
    "extrinsic_call_spans",
    "extrinsic_day_fill",
    "extrinsic_day_parts",
    "extrinsic_days",
    "extrinsic_hashes",
    "extrinsic_signer_days",
    "extrinsic_signers",
    "extrinsics",
    "networks",
    "stake_nominator_fill",
    "stake_nominator_spans",
    "subnet_event_actors",
    "subnet_event_fill",
    "subnet_event_spans",
    "subnet_owner_change_fill",
    "subnet_owner_changes",
    "transfer_pair_fill",
    "transfer_pair_spans",
    "weight_set_fill",
    "weight_set_refill",
    "weight_set_spans",
  ]),
  // The chain core's rows in the shapes the API's formatters read
  // (migration 0058): views, so a read-only source of their own.
  chain_views: Object.freeze([
    "account_event_rows",
    "block_rows",
    "chain_event_rows",
    "extrinsic_rows",
  ]),
  // Decoded on-chain state over time (ADR 0029 phases 2 to 5, migrations
  // 0060, 0061, 0070, 0073, 0074, 0077, 0078, 0095, 0117, 0120, 0122 and
  // 0128):
  // validity ranges and per-epoch rows the producer's state lanes and the
  // gamma capture write, the relations derived from the chain core, and the
  // routes' reads of them.
  state: Object.freeze([
    "account_info",
    "admin_actions",
    "axons",
    "balance_days",
    "balances",
    "basket_holdings",
    "block_times",
    "bond_epochs",
    "chain_params",
    "chain_values",
    "child_keys",
    "childkey_takes",
    "childkey_thresholds",
    "coldkey_successors",
    "coldkey_swap_announcements",
    "coldkey_swap_policy",
    "commitments",
    "decaying_locks",
    "delegate_takes",
    "epoch_weight_commits",
    "evm_associations",
    "gamma_deposit_seed",
    "gamma_deposits",
    "gamma_network",
    "gamma_spent",
    "hotkey_alpha_epochs",
    "hotkey_locks",
    "hotkey_owners",
    "hotkey_successors",
    "hyperparams",
    "identities",
    "mech_weight_delegates",
    "mechanism_current",
    "mechanism_epochs",
    "metagraph_current",
    "metagraph_day_passes",
    "metagraph_epochs",
    "neuron_certificates",
    "neuron_registrations",
    "observations",
    "pending_child_keys",
    "prometheus",
    "proxies",
    "relation_event_kinds",
    "relation_events",
    "relation_fill",
    "relation_misses",
    "relation_refill",
    "stake_locks",
    "stake_shares",
    "storage_entries",
    "storage_items",
    "storage_observations",
    "storage_values",
    "subnet_account_epochs",
    "subnet_days",
    "subnet_emission_splits",
    "subnet_history",
    "subnet_hyperparams",
    "subnet_identities",
    "subnet_lifecycle_states",
    "subnet_services",
    "subnet_value_epochs",
    "subnet_values_current",
    "subnets",
    "walks",
    "weight_commits",
    "weights",
  ]),
  // Markets and economics (ADR 0029 phase 4, migrations 0074 and 0078):
  // pool and chain samples, candles, the TAO/USD index and the chain's own
  // oracle, and the beta baskets, filled from the chain by the gamma capture,
  // the index tick, the market build and the producer's archive walk.
  market: Object.freeze([
    "basket_holdings_latest",
    "basket_samples",
    "candles",
    "candles_5m",
    "chain_samples",
    "coverage",
    "pool_days",
    "pool_samples",
    "tao_usd",
    "tao_usd_feeds",
  ]),
  // The relations in the shapes the routes read (migration 0095): each joined
  // to the chain core's blocks, kinds and accounts as the views' owner; and
  // the metagraph's daily series, its epoch rows and day passes (0122).
  state_views: Object.freeze([
    "admin_action_rows",
    "evm_association_rows",
    "metagraph_history",
    "relation_coverage",
    "relation_event_rows",
  ]),
  // The market schema's read-only views: the TAO/USD index in the row shape
  // its readers query (migration 0079).
  market_views: Object.freeze(["tao_usd_index"]),
  // The app schema's read-only views, each over its typed tables: the daily
  // subnet snapshot in the row shape its readers query (migration 0087) and
  // the TAO/USD index under its app name, over market.tao_usd (0090).
  app_views: Object.freeze(["subnet_snapshots", "tao_usd_index"]),
  // The runtime's own operational state (ADR 0029 phase 7, migrations 0086
  // and 0098): lane verdicts, generated artifacts, the export ledger,
  // retention, and the probe history (every probe, each surface's newest
  // status and the daily uptime rollup).
  ops: Object.freeze([
    "export_day_revisions",
    "export_revisions",
    "generated_artifacts",
    "lane_verdicts",
    "lanes",
    "retention_state",
    "retention_windows",
    "surface_days",
    "surface_latest",
    "surface_probes",
  ]),
  // The probe history in the app tables' shapes (migration 0098): read-only
  // views under their names, which the readers reach ahead of the app tables.
  ops_views: Object.freeze([
    "surface_checks",
    "surface_status",
    "surface_uptime_daily",
  ]),
  // The registry's published generations (ADR 0029 phase 7, migration 0101):
  // its artifacts, manifests and pointer, which the registry intake publishes
  // and the control namespace reads (src/pg-registry-publications.ts). The
  // schema's other relations are the producer's own.
  registry: Object.freeze([
    "publication_manifests",
    "publication_objects",
    "publication_pointer",
  ]),
});
export type NativeSourceName = keyof typeof NATIVE_SOURCE_RELATIONS;
/** A `_views` source is the read-only views of the schema its name begins with. */
export type NativeSchemaName = Exclude<
  NativeSourceName,
  | "retained_views"
  | "chain_views"
  | "state_views"
  | "market_views"
  | "app_views"
  | "ops_views"
>;
const VIEW_SOURCES: Readonly<Record<string, NativeSchemaName>> = Object.freeze({
  retained_views: "retained",
  chain_views: "chain",
  state_views: "state",
  market_views: "market",
  app_views: "app",
  ops_views: "ops",
});
export type NativeSourceOwners = Readonly<Record<NativeSchemaName, string>>;

/** Which credential a composed process presents (infra#882). "trusted" is the
 * producer/scheduler composition: every source read-write, as today. "serving"
 * is the public HTTP composition: reads everywhere, writes only the user-state
 * relations below -- so the narrow serving role passes startup verification
 * with exactly its own grants and a leaked serving credential cannot touch
 * acquisition, custody or retained history. */
export type NativeProcessProfile = "trusted" | "serving" | "producer";

/** The relations the PUBLIC SERVING process writes, per schema -- user state
 * a request legitimately mutates (keys/quota/usage accounting, alert and push
 * registrations, rate limiting, MCP sessions, request-driven usage capture,
 * webhook enqueue). Everything else the serving role only reads. The real-role
 * fixture (tests/native-capability-split.pg18.ts) is the qualification: a
 * serving store writing outside this list fails startup verification with the
 * relation named, which is the fail-closed readiness reason infra#882 asks
 * for -- extend the list in the same change that adds the write. */
export const NATIVE_SERVING_WRITES: Readonly<
  Record<NativeSchemaName, readonly string[]>
> = Object.freeze({
  app: Object.freeze([
    // An account's API keys: minted, revoked and stamped with their last use
    // by requests (migration 0066).
    "account_api_keys",
    // Owner-approved Auth.md registration (migration 0097): registrations,
    // their browser approvals and the access tokens they lead to are written
    // by requests and pruned by the hourly schedule.
    "agent_auth_ceremonies",
    "agent_auth_registrations",
    "agent_auth_tokens",
    // Alert triggers, their delivery log, push subscriptions and RPC usage on
    // their typed tables (migration 0082). The chain_alert_*,
    // watch_push_subscriptions and rpc_usage_events tables below are no longer
    // written by this application; they stay declared, and granted, so the
    // previous image can still run, until the change that drops them.
    "alert_deliveries",
    "alert_triggers",
    // The D1-shaped account tables (0010): api_key_* and api_usage_rollup*
    // here, and github_accounts and rpc_accounts below. This release reads
    // and writes the typed tables of migration 0083 instead (quota_daily,
    // route_usage_*, usage_daily, user_blocks, users), whose triggers keep
    // both shapes equal for a previous release that still writes these, and
    // the users and blocks it creates take their ids from these tables' own
    // sequences. They leave this list with the change that drops them.
    "api_key_blocks",
    "api_key_usage_daily",
    "api_quota_daily",
    "api_usage_rollup",
    "api_usage_rollup_batches",
    // The chain-firehose owner lives in the SERVING composition (infra#882
    // part-2 decision): its idempotent head upsert and its own actor row are
    // the two bounded writes that keep chain streams on one listener process.
    // SINGLE-WRITER: the producer profile must never also declare these two.
    "blocks_head",
    "chain_alert_deliveries",
    "chain_alert_triggers",
    // Sign-ins run on the serving path. app.api_keys is absent deliberately:
    // that name is the producer plane's table (0056), and this application's
    // keys are account_api_keys above.
    "github_accounts",
    // The OAuth provider's clients, grants and tokens (migration 0084): the
    // token, registration and consent endpoints answer on the serving path.
    "oauth_provider_clients",
    "oauth_provider_grants",
    "oauth_provider_tokens",
    "push_subscriptions",
    "quota_daily",
    "route_usage_daily",
    "route_usage_receipts",
    "rpc_accounts",
    "rpc_requests",
    "rpc_usage_events",
    "usage_daily",
    "user_blocks",
    "users",
    "watch_push_subscriptions",
    // Webhook subscriptions are created and deleted by requests (migration
    // 0084); their delivery outcomes are the producer's consumer's, and a
    // deleted subscription's go with it through the table owner's cascade.
    "webhook_subscriptions",
    // The x402 payment-attempt journal (migration 0096): a paid REST request
    // binds its verified payment before settlement and claims it once after.
    "x402_payment_attempts",
  ]),
  auth: Object.freeze([
    "kv_entries",
    "rate_limit_buckets",
    "rate_limit_policies",
  ]),
  jobs: Object.freeze(["messages", "queues"]),
  realtime: Object.freeze([
    // The realtime actor component (status -> sessions <-> chain <-> alerter)
    // is one in-process graph -- splitting it would need exactly the
    // inter-process paths the part-2 decision rejected -- so the whole
    // component lives in the SERVING composition and its two remaining actor
    // leases join the declared writes (single-writer, like the chain pair).
    "alerter_owner",
    "chain_firehose_actor",
    "mcp_capacity",
    "mcp_sessions",
    "subnet_status_actor",
  ]),
  retained: Object.freeze([]),
  search: Object.freeze([]),
  chain: Object.freeze([]),
  state: Object.freeze([]),
  market: Object.freeze([]),
  // The serving composition records lane verdicts: the chain-firehose owner's
  // head writer reports its own lane.
  ops: Object.freeze(["lane_verdicts", "lanes"]),
  // The registry intake publishes; requests only read.
  registry: Object.freeze([]),
});

/** Relations with exactly ONE writing composition (infra#882 condition 1):
 * the serving-owned actor leases and the chain head. The producer profile is
 * DERIVED by excluding these from its write set, so the two profiles cannot
 * drift into a double-writer without the derivation (and its test) failing. */
export const NATIVE_SINGLE_WRITER_SERVING: Readonly<
  Partial<Record<NativeSchemaName, readonly string[]>>
> = Object.freeze({
  app: Object.freeze(["blocks_head"]),
  realtime: Object.freeze([
    "alerter_owner",
    "chain_firehose_actor",
    "mcp_capacity",
    "mcp_sessions",
    "subnet_status_actor",
  ]),
});

export function nativeSourceDefinitions(
  owners: NativeSourceOwners,
  profile: NativeProcessProfile = "trusted",
): readonly NativeSourceDefinition[] {
  const schemas: NativeSchemaName[] = [
    "app",
    "auth",
    "chain",
    "jobs",
    "realtime",
    "retained",
    "search",
    "state",
    "market",
    "ops",
    "registry",
  ];
  if (
    !owners ||
    typeof owners !== "object" ||
    Array.isArray(owners) ||
    Object.keys(owners).some((key) => !(schemas as string[]).includes(key))
  )
    throw new TypeError(
      "Native source owners must contain only declared schemas",
    );
  for (const schema of schemas) {
    if (
      typeof owners[schema] !== "string" ||
      !/^[a-z_][a-z0-9_]{0,62}$/.test(owners[schema])
    )
      throw new TypeError(`Native ${schema} source owner is required`);
  }
  return Object.freeze(
    Object.entries(NATIVE_SOURCE_RELATIONS).map(([name, relations]) => {
      const schema = (VIEW_SOURCES[name] ?? name) as NativeSchemaName;
      const writes = Object.hasOwn(VIEW_SOURCES, name)
        ? []
        : profile === "trusted"
          ? relations
          : profile === "serving"
            ? NATIVE_SERVING_WRITES[schema]
            : relations.filter(
                (relation) =>
                  !(NATIVE_SINGLE_WRITER_SERVING[schema] ?? []).includes(
                    relation,
                  ),
              );
      return Object.freeze({
        name,
        schema,
        owner: owners[schema],
        relations,
        access:
          writes.length === 0 ? ("read" as const) : ("read-write" as const),
        // The trusted process writes everything, which `writable` absent
        // means; the serving process pins its exact set.
        ...(profile !== "trusted" && writes.length > 0
          ? { writable: writes }
          : {}),
      });
    }),
  );
}

export function nativeSource(
  sources: ReadonlyMap<string, NativeSource>,
  name: NativeSourceName,
): NativeSource {
  const source = sources.get(name);
  if (!source) throw new Error(`Native ${name} source is unavailable`);
  return source;
}

/** A source a process only reads must not reach its schema's owner authority:
 * a SECURITY DEFINER function runs as the schema's owner, so EXECUTE on one
 * (chain.drop_partitions_below drops partitions) is a write the read-only
 * credential would otherwise hold. The deployment grants EXECUTE to its
 * writers alone; a serving process that can still call one refuses to start. */
export async function assertNativeDefinerPrivileges(
  sources: ReadonlyMap<string, NativeSource>,
): Promise<void> {
  // A schema the same process also writes (a `_views` source beside its
  // table source, in the trusted profile) holds its writer's EXECUTE by
  // right; only a schema it reads alone must not reach owner authority.
  const written = new Set(
    (Object.keys(NATIVE_SOURCE_RELATIONS) as NativeSourceName[])
      .map((name) => nativeSource(sources, name))
      .filter((source) => source.access === "read-write")
      .map((source) => source.schema),
  );
  for (const name of Object.keys(
    NATIVE_SOURCE_RELATIONS,
  ) as NativeSourceName[]) {
    const source = nativeSource(sources, name);
    if (source.access !== "read" || written.has(source.schema)) continue;
    const callable = await source.read.query<{ name: string }>(
      `SELECT p.proname AS name FROM pg_catalog.pg_proc p
       JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = $1 AND p.prosecdef
         AND has_function_privilege(current_user, p.oid, 'EXECUTE')
       ORDER BY 1`,
      [source.schema],
    );
    if (callable.length > 0)
      throw new Error(
        `Native ${name} source can run owner-authority functions: ${callable
          .map((row) => row.name)
          .join(", ")}`,
      );
  }
}

/** Table grants alone do not establish permission to allocate a generated ID. */
export async function assertNativeSequencePrivileges(
  sources: ReadonlyMap<string, NativeSource>,
): Promise<void> {
  for (const name of Object.keys(
    NATIVE_SOURCE_RELATIONS,
  ) as NativeSourceName[]) {
    const source = nativeSource(sources, name);
    if (source.access !== "read-write") continue;
    // infra#882: generated-ID readiness follows the declared write set -- a
    // serving process needs no sequence on tables it only reads.
    const writable = [...(source.writable ?? source.relations)];
    if (writable.length === 0) continue;
    const sequences = await source.read.query<{
      relation: string;
      sequence: string;
      writable: boolean;
    }>(
      `SELECT t.relname AS relation,s.relname AS sequence,
        (has_sequence_privilege(current_user,s.oid,'USAGE') OR
         has_sequence_privilege(current_user,s.oid,'UPDATE')) AS writable
       FROM pg_catalog.pg_class t
       JOIN pg_catalog.pg_namespace n ON n.oid=t.relnamespace
       JOIN pg_catalog.pg_depend d ON d.refobjid=t.oid
         AND d.refclassid='pg_catalog.pg_class'::regclass
         AND d.classid='pg_catalog.pg_class'::regclass AND d.deptype IN ('a','i')
       JOIN pg_catalog.pg_class s ON s.oid=d.objid AND s.relkind='S'
       WHERE n.nspname=$1 AND t.relname=ANY($2::text[])`,
      [source.schema, writable],
    );
    for (const sequence of sequences)
      if (sequence.writable !== true)
        throw new Error(
          `Native ${name} sequence privilege is unavailable for ${sequence.relation}`,
        );
  }
}
