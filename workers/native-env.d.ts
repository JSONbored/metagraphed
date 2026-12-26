// The application's Env types, hand-owned: no generator writes this file.
//
// src/native-environment.ts builds one environment per owner (api, data,
// registry) from that owner's settings (src/native-runtime-settings.ts) and
// the bindings it constructs, and src/native-application.ts refuses every
// binding the retired Cloudflare stack carried (D1, Hyperdrive, the Durable
// Object hubs, the history-asset services and the rest of its list). The end
// of this file declares each owner's env from those two sources; the
// interfaces before it declare the concerns that read optional settings and
// bindings.
//
// Add a field the first time a real `env.X` read needs one: a setting as
// `?: string`, since an unset setting reads as `undefined`, and only a name
// NATIVE_SETTING_KEYS accepts (tests/native-environment-contracts.test.ts
// holds that). Don't add a field speculatively for something nothing reads.
interface RuntimeSecretEnv {
  /** The P-256 private JWK (ES256) that signs owner-approved Auth.md identity
   * assertions (src/agent-auth-jwt.ts). Absent or invalid means the
   * registration flow answers 503 and discovery does not advertise it. */
  AUTHMD_SIGNING_JWK?: string;
  /** 64 hex characters (32 random bytes) from which the Auth.md signing key
   * is derived (src/agent-auth-jwt.ts, HKDF-SHA256). AUTHMD_SIGNING_JWK wins
   * when both are set; a malformed seed disables the flow like an invalid
   * JWK. */
  AUTHMD_SIGNING_SEED?: string;
  /** Owner-approved Auth.md registration state (migration 0097), bound by the
   * native composition. */
  AGENT_AUTH_STORE?: import("../src/agent-auth-store.ts").AgentAuthStore;
  /** Auth.md registration, claim and approval requests per client address
   * (src/native-rate-policies.ts). */
  AGENT_AUTH_RATE_LIMITER?: RateLimit;
  /** Web Bot Auth signing key for the prober fleet (metagraphed-infra#562):
   * `<seed>.<public>`, both halves base64url-encoded 32 bytes. Absent means
   * probes go out unsigned, which is the local/CI state. */
  METAGRAPH_BOT_SIGNING_KEY?: string;
  ACCOUNT_IDENTITY_SYNC_SECRET?: string;
  SUBNET_IDENTITY_SYNC_SECRET?: string;
  SUBNET_OWNERSHIP_SYNC_SECRET?: string;
  /** Existing archive credential also gates private native publication readback. */
  STATE_EXPORT_SECRET?: string;
  ACCOUNT_TIER_PROMOTE_INTERNAL_TOKEN?: string;
  /** #8611: gates the key-level block/unblock/anomaly routes. Its OWN secret --
   * cutting off a paying customer is a higher-privilege act than recording a
   * request, so it never shares the key-verify token. */
  API_KEY_BLOCK_INTERNAL_TOKEN?: string;
  ALERT_TRIGGER_CREATE_TOKEN?: string;
  ALERT_TRIGGERS_INTERNAL_TOKEN?: string;
  /** The most messages one account-event alert sends a UTC day. Absent, the
   * alerts are off (src/alert-events.ts). */
  ALERT_ACCOUNT_EVENTS_DAILY_LIMIT?: string;
  /** The insider score's method as JSON (src/insider-score.ts). Absent, every
   * score is withheld. */
  INSIDER_SCORE_METHOD_PARAMETERS?: string;
  /** Miner readiness's method as JSON (src/miner-readiness.ts). Absent, the
   * figure is null. */
  MINER_READINESS_METHOD_PARAMETERS?: string;
  API_KEY_LOOKUP_INTERNAL_TOKEN?: string;
  /**
   * infra#629: where x402 payments settle. A PUBLIC value kept in the native
   * role defaults (src/native-runtime-settings.ts) rather than a secret,
   * deliberately -- it is the address a payer's funds move to, so it must not
   * be changeable without a reviewable diff. Absent means this deployment
   * takes no payments at all.
   */
  X402_PAY_TO?: string;
  /** CAIP-2 network id. Defaults to Base Sepolia. */
  X402_NETWORK?: string;
  /**
   * Exactly "true" admits a MAINNET leg (Base `eip155:8453`, Solana
   * `solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp`): real money. Anything else,
   * including absent, keeps every mainnet leg out of quotes, discovery and
   * settlement. A mainnet leg also needs an explicit X402_FACILITATOR_URL and
   * the bound X402_ATTEMPT_STORE.
   */
  X402_MAINNET_ENABLED?: string;
  /**
   * Where Solana payments settle, base58. A SEPARATE address because the
   * chains have separate formats -- one payTo cannot serve both legs. Absent
   * means this deployment offers no Solana leg.
   */
  X402_PAY_TO_SOLANA?: string;
  /** Exactly "true" offers the Solana leg. Off by default: the receiving
   * wallet needs its native USDC token account before it can be paid. */
  X402_SOLANA_ENABLED?: string;
  /** CAIP-2 network id for the SVM leg. Defaults to Solana devnet. */
  X402_NETWORK_SOLANA?: string;
  /** Facilitator base URL. Defaults to the public x402.org one (testnets). */
  X402_FACILITATOR_URL?: string;
  /** The x402 payment-attempt journal (migration 0096), bound by the native
   * composition. Without it no payment is verified, settled or quoted. */
  X402_ATTEMPT_STORE?: import("../src/x402-attempt-store.ts").X402AttemptStore;
  /** Payment attempts per client address (src/native-rate-policies.ts),
   * admitted before the journal is read or the facilitator verifies one. */
  X402_PAYMENT_RATE_LIMITER?: RateLimit;
  /** #11565: proves a `x-metagraph-probe` marker came from one of our own
   * scheduled sweeps. Absent on a deployment that has not provisioned it, in
   * which case no probe marker is ever honoured -- see mcpProbeName. */
  MCP_PROBE_TOKEN?: string;
  /** Confidential clients for the OAuth client-credentials grant on /mcp
   * (src/oauth-client-credentials.ts): a JSON array of
   * `{client_id, secret_sha256, write_tools?}`. Holds secret digests, so it is
   * set as a secret. Absent means the grant is not offered. */
  MCP_OAUTH_CLIENTS?: string;
  /** Signs client-credentials access tokens (at least 32 random characters).
   * Required whenever MCP_OAUTH_CLIENTS declares a client; without it the
   * grant is not offered. */
  MCP_OAUTH_TOKEN_SECRET?: string;
  /** #9208: gates POST /api/v1/internal/chain-detail-sync and its head GET --
   * the live-follow decode lane's write path into the chain-detail hot tier.
   * Set via `wrangler secret put` on BOTH Workers (api.ts proxies, data-api.ts
   * checks) and on the producer side in metagraphed-infra. */
  CHAIN_DETAIL_SYNC_SECRET?: string;
  /** #9208: overrides CHAIN_DETAIL_STALENESS_THRESHOLD_MS for the hot-tier
   * watchdog, so the alarm can be widened during a known outage without a
   * deploy. Unset means the module's own 20-minute default. */
  CHAIN_DETAIL_STALENESS_THRESHOLD_MS?: string;
  CHAIN_FIREHOSE_SYNC_SECRET?: string;
  /** #8748/#8750 restored lane: gates POST /api/v1/internal/emission-gate-sync,
   * the D1 write path the sample-emission-gate.yml schedule POSTs chain
   * readings to. Set via `wrangler secret put` AND as a GitHub Actions secret
   * (the workflow sends it; the Worker checks it). */
  EMISSION_GATE_SYNC_SECRET?: string;
  /** RPC endpoint for the Worker-cron emission-gate sampler; falls back to
   * CHAIN_HEAD_RPC_URL and then the public archive endpoint. */
  EMISSION_SAMPLER_RPC_URL?: string;
  EMISSION_DRIFT_RPC_URL?: string;
  /** RPC endpoint for the Worker-cron live-economics refresh
   * (src/live-economics-refresh.ts); falls back to CHAIN_HEAD_RPC_URL and then
   * the public archive endpoint, matching the sampler and drift-check lanes. */
  LIVE_ECONOMICS_RPC_URL?: string;
  FULLNODE_RPC_ORIGINS?: string;
  GITHUB_OAUTH_CLIENT_SECRET?: string;
  /** Authenticates the daily github-signals cron's ~476 GitHub reads
   * (src/github-signals-sync.ts) -- a fine-grained PAT with public-repo
   * read-only metadata access, set via `wrangler secret put
   * GITHUB_SIGNALS_TOKEN`. Its OWN secret rather than sharing GITHUB_TOKEN
   * below: the radar deliberately tolerates running unauthenticated (it
   * reports null upstreams when throttled), while this lane must NOT -- an
   * unauthenticated capture would mass-`unreachable` the published artifact,
   * so an unset token here is a loud no-op, never a degraded run. */
  GITHUB_SIGNALS_TOKEN?: string;
  /** A file holding the GITHUB_SIGNALS_TOKEN value instead, re-read at every
   * use (src/link-status-core.ts githubSignalsToken), for a deployment whose
   * token is short-lived and replaced in place. When set it wins, and a file
   * that yields no token means no token. */
  GITHUB_SIGNALS_TOKEN_FILE?: string;
  /** #8702: authenticates the upgrade radar's twice-hourly GitHub reads
   * (releases + BITs). Unauthenticated GitHub allows 60 requests/hour per IP
   * against Cloudflare's SHARED egress addresses -- a budget we neither
   * control nor have to ourselves -- so an unset token here is a real
   * degradation, not a neutral default. Set via `wrangler secret put`; the
   * radar still runs without it and simply reports null upstreams when
   * GitHub throttles. */
  GITHUB_TOKEN?: string;
  /**
   * Authenticates the lane alarm's ISSUE WRITES (src/lane-alarm.ts).
   *
   * Its own secret rather than sharing GITHUB_TOKEN above, for the same reason
   * GITHUB_SIGNALS_TOKEN is: they want different scopes. GITHUB_TOKEN is a
   * public-repo READ token for rate-limit relief, and the alarm needs
   * `issues: write` on this repository -- so sharing one credential let the
   * weaker requirement set the ceiling, and the alarm filed nothing for as long
   * as it has existed while reporting itself healthy.
   *
   * Falls back to GITHUB_TOKEN when unset, so this is a no-op wherever that one
   * does carry write access. An alarm that cannot deliver now says so
   * (`alarm_undelivered`) rather than counting the refusal and moving on.
   */
  LANE_ALARM_GITHUB_TOKEN?: string;
  /** A file holding the LANE_ALARM_GITHUB_TOKEN value instead, re-read at
   * every tick (src/lane-alarm.ts laneAlarmToken), for a deployment whose
   * token is short-lived and replaced in place. When set it wins, and a file
   * that yields no token means no token (`alarm_token_file_unreadable`, naming
   * the file), never a fallback to either env value. */
  LANE_ALARM_GITHUB_TOKEN_FILE?: string;
  /**
   * #8600: Ethereum MAINNET JSON-RPC endpoint for the TAO/USD index (ADR
   * 0025). Mainnet specifically -- every pool ADR 0025 names is Uniswap v3 on
   * Ethereum L1, not an L2.
   *
   * A SECRET, not a var, and with no committed default. Two separate reasons,
   * and both matter:
   *
   * SECRET, because the credential IS the URL. Providers whose terms permit
   * programmatic access authenticate by embedding the key in the path
   * (https://eth-mainnet.g.alchemy.com/v2/<key>), so there is no version of
   * this that is safe to put in `vars`.
   *
   * NO DEFAULT, because every free public endpoint surveyed carries blanket
   * "no scraping / no derivative works" terms -- the same clauses that ruled
   * out the CEX basis in ADR 0025. Which endpoint we accept terms with is an
   * ops decision, not a repo constant. Note this inverts the CEX finding: for
   * an exchange a key made things worse (it meant accepting a redistribution
   * ban), while for an RPC provider a key makes them better, because selling
   * programmatic access IS the product.
   *
   * Unset, the ingestion tick is a recorded no-op -- never a silent fallback
   * to some other provider's node.
   */
  ETH_RPC_URL?: string;
  POLLER_LANE_HEALTH_SYNC_SECRET?: string;
  /** The sync-batches producer binding (metagraphed-infra#346). Absent means
   * every lane writes D1 inline, exactly as before. */
  SYNC_BATCHES?: Queue<unknown>;
  /** Comma-separated lanes routed through the queue. One place decides, and it
   * is deploy-time so a cutover and its rollback are both a setting rather than
   * a code change. */
  SYNC_QUEUE_LANES?: string;
  /** The webhook-deliveries producer binding (metagraphed-infra#354). Absent
   * means the fan-out route declines rather than silently dropping an event --
   * a webhook nobody was told failed is worse than one that visibly did. */
  WEBHOOK_DELIVERIES?: Queue<unknown>;
  /** Gates the internal fan-out route. Same shape as every other internal sync
   * secret; unset means the route 503s rather than accepting unauthenticated
   * dispatch of arbitrary events to subscribers. */
  WEBHOOK_DISPATCH_SECRET?: string;
  /** Webhook subscriptions and delivery outcomes on typed tables (migration
   * 0084), bound by the native composition; without it they stay in the
   * METAGRAPH_CONTROL namespace (src/webhook-store.ts). */
  WEBHOOK_STORE?: import("../src/webhook-store.ts").WebhookStore;
  METAGRAPH_ALLOW_R2_STATIC_FALLBACK?: string;
  METAGRAPH_DISABLE_REQUEST_LOGS?: string;
  METAGRAPH_HEALTH_MAX_AGE_HOURS?: string;
  METAGRAPH_HEALTH_CHAIN_MAX_AGE_SECONDS?: string;
  METAGRAPH_ICON_ALLOWED_HOSTS?: string;
  METAGRAPH_R2_TIMEOUT_MS?: string;
  METAGRAPH_RELEASE?: string;
  METAGRAPH_WEBHOOK_SUBSCRIPTION_TOKEN?: string;
  /**
   * #9009: AES-256-GCM key material (via SHA-256) for the MCP
   * surface-credential store (src/mcp-surface-credentials.ts). These are
   * third-party secrets belonging to the CALLER, not to us, so KV holds only
   * ciphertext -- a KV snapshot without this secret yields nothing.
   *
   * Unset, the store refuses every operation with a typed
   * `surface_credential_store_unavailable` rather than degrading to plaintext
   * or silently accepting a credential it cannot persist. Rotating it
   * invalidates every stored registration (they become undecryptable and read
   * as absent), which is the intended blast radius for a key rotation.
   */
  MCP_SURFACE_CREDENTIAL_SECRET?: string;
  NEURON_DAILY_BACKFILL_SECRET?: string;
  NEURONS_SYNC_SECRET?: string;
  /** Authentication for the producer's state-family snapshots
   * (src/state-snapshot-sync.ts) and its state-sync passes
   * (src/state-sync-route.ts); each route is unprovisioned without it. */
  STATE_SNAPSHOT_SYNC_SECRET?: string;
  /** What bounds history posts to the state-sync route (src/state-history.ts):
   * the database size, in bytes, past which they are refused (800 GB when
   * unset), the writes a process runs at once (2) and the posts a client may
   * send a minute (300, at most 600). */
  STATE_HISTORY_MAX_DATABASE_BYTES?: string;
  STATE_HISTORY_MAX_WRITERS?: string;
  STATE_HISTORY_POSTS_PER_MINUTE?: string;
  /** The native state-family writer (src/pg-state-snapshot.ts). */
  STATE_SNAPSHOT_STORE?: unknown;
  /** The state schema's pass writer (src/db/state-sync.ts). */
  STATE_SYNC_STORE?: unknown;
  POSTHOG_EXCEPTION_STORM_WINDOW_MS?: string;
  POSTHOG_HOST?: string;
  POSTHOG_PROJECT_TOKEN?: string;
  POSTHOG_TRACES_SAMPLE_RATE?: string;
  POSTHOG_TRACES_SAMPLE_RATE_MCP?: string;
  POSTHOG_USAGE_SAMPLE_RATE?: string;
  POSTHOG_USAGE_SAMPLE_RATES?: string;
  REGISTRY_SYNC_SECRET?: string;
  RESEND_API_KEY?: string;
  RESEND_FROM_ADDRESS?: string;
  ROLLUP_SYNC_SECRET?: string;
  SUBNET_HYPERPARAMS_SYNC_SECRET?: string;
  SUBNET_IDENTITY_SYNC_SECRET?: string;
  SUBNET_OWNERSHIP_SYNC_SECRET?: string;
  SUBNET_LOCKS_SYNC_SECRET?: string;
  SUBNET_SNAPSHOT_SYNC_SECRET?: string;
  TELEGRAM_BOT_TOKEN?: string;
  UNKEY_ROOT_KEY?: string;
  /**
   * #10606: salt for the anonymous REST caller's usage-event distinct_id.
   *
   * An ops-managed `wrangler secret put` value that never lives in this repo,
   * for the same reason the VAPID keys below do not: it is the only thing
   * standing between a hashed client IP and a recoverable one (IPv4 is 2^32,
   * so an unsalted digest is an encoding, not a pseudonym).
   *
   * Absent is a SUPPORTED state and degrades to the shared fallback id --
   * see resolveUsageDistinctId in workers/api.ts for why a missing salt must
   * never fall through to hashing without one.
   */
  USAGE_DISTINCT_ID_SALT?: string;
  // #8385 web-push (VAPID, RFC 8292). Ops-managed Worker secrets — the KEY
  // VALUES never live in this repo. All three are required together; the
  // webpush channel degrades to a recorded delivery failure when any is
  // absent, exactly like TELEGRAM_BOT_TOKEN/RESEND_API_KEY above.
  VAPID_PUBLIC_KEY?: string;
  VAPID_PRIVATE_KEY?: string;
  /** RFC 8292 §2.1 contact: `mailto:` or `https:`. */
  VAPID_SUBJECT?: string;
  WALLET_SESSION_SECRET?: string;
  WATCH_TRIGGER_TOKEN_SECRET?: string;
}

// #204 head poller (ChainFirehoseHub.alarm) -- vars are optional so local/CI
// (no wrangler vars) type-checks; the kill switch defaults to off.
interface ChainHeadPollEnv {
  CHAIN_HEAD_POLL_ENABLED?: string;
  CHAIN_HEAD_RPC_URL?: string;
  CHAIN_HEAD_POLL_INTERVAL_MS?: string;
  /** #9417: read each block's event count from System.Events' SCALE length
   * prefix. Defaults ON (only "false" disables) -- unlike the poll switch
   * above, the feature it gates is a correctness fix, so an unset var in
   * local/CI should exercise it rather than skip it. */
  CHAIN_HEAD_EVENT_COUNT_ENABLED?: string;
  /** #9455: derive each block's author from the header's Aura pre-runtime
   * digest plus the Aura.Authorities set. Defaults ON (only "false" disables),
   * for the same reason as the count above — it fills a field that otherwise
   * publishes null for the whole head window. Separate from the count switch so
   * either extra storage read can be dropped without the other. */
  CHAIN_HEAD_AUTHOR_ENABLED?: string;
  /** #8700: the raw-capture lane's testnet endpoint. Only the capture lane
   * reads it — the head poller stays mainnet-only, because `blocks_head` has
   * no network dimension yet. */
  TESTNET_CHAIN_HEAD_RPC_URL?: string;
}

// Raw chain capture (src/raw-chain-capture.ts). Kill switch is opt-IN: an
// unset value means the lane does not run, so a deploy can never start
// capturing before the migration that creates its watermark table.
interface RawCaptureLaneEnv {
  RAW_CAPTURE_ENABLED?: string;
  RAW_CAPTURE_STORAGE?: string;
}

// RPC reverse-proxy usage (src/rpc-usage-hot-tier.ts): the native store that
// records every proxied request and answers /api/v1/rpc/usage. Optional
// because a deployment without it still serves: the hot tier declines and the
// route falls through to its cold tier.
interface RpcUsageStoreEnv {
  RPC_USAGE_STORE?: import("../src/rpc-usage-store.ts").RpcUsageStore;
}

/**
 * The WebCrypto ECDH member Cloudflare's generated types misname.
 *
 * `wrangler types` emits `$public?: CryptoKey` on
 * `SubtleCryptoDeriveKeyAlgorithm`, but both the WebCrypto spec and the
 * workerd runtime read `public` -- so src/web-push.ts (RFC 8291 §3.3, the
 * shared secret behind every push notification) had to spell its call
 * `{ name: "ECDH", public: uaKey } as unknown as Parameters<…>[0]`.
 *
 * DECLARATION MERGE RATHER THAN A CAST (#11339). The cast asserted the whole
 * parameter, so it also suppressed any error in `name` or in the key itself;
 * this corrects exactly the one member the vendor types get wrong and leaves
 * the rest of the signature checked. The emitted object is byte-identical --
 * this changes what TypeScript believes, not what the runtime receives.
 *
 * Remove once the generated types spell it `public`; the call site then still
 * compiles, which is the property that makes this safe to leave in place.
 */
interface SubtleCryptoDeriveKeyAlgorithm {
  public?: CryptoKey;
}

/** The archive objects withArchiveObjects installs at the API and data
 * entrypoints. Declared until the change that retires its readers lands; it
 * then goes with them. */
interface ArchiveObjectEnv {
  METAGRAPH_ARCHIVE: R2Bucket;
}

/** The realtime services that replaced the Durable Object hubs. */
type SubnetStatusService =
  import("../src/subnet-status-service.ts").SubnetStatusService;
type McpSessionService =
  import("../src/mcp-session-service.ts").McpSessionService;
type NativeProducerSelection =
  import("../src/native-producer-store.ts").NativeProducerSelection;
type ProducerStoreEnv =
  import("../src/native-producer-store.ts").NativeProducerEnv;

interface NativeRealtimeEnv {
  ALERTER_SERVICE?: SubnetStatusService;
  MCP_SESSION_SERVICE?: McpSessionService;
  CHAIN_FIREHOSE_SERVICE?: SubnetStatusService;
  SUBNET_STATUS_SERVICE?: SubnetStatusService;
}

interface NativeProducerBindingEnv {
  NATIVE_PRODUCER_STORE?: NativeProducerSelection;
  NATIVE_WRITE_RUNNERS?: ProducerStoreEnv["NATIVE_WRITE_RUNNERS"];
}

/** The chain-detail sync POST's speed bump, which the data owner takes after
 * the route's secret (src/chain-detail-sync-limits.ts). */
interface ChainDetailSyncLimitEnv {
  CHAIN_DETAIL_SYNC_RATE_LIMITER?: RateLimit;
}

// --- What each owner's environment carries ----------------------------------

/** Each owner's default settings, typed by the settings module. */
interface NativeSettingsImport {
  owners: import("../src/native-runtime-settings.ts").NativeSettingsByOwner;
}
type NativeSettingsEnv = NativeSettingsImport["owners"];

/** Settings a concern above declares itself, as a value a deployment may leave
 * unset; an owner's defaults do not restate them. */
type NativeConcernSetting =
  keyof RuntimeSecretEnv | keyof ChainHeadPollEnv | keyof RawCaptureLaneEnv;

/** Bindings src/native-environment.ts gives every owner. */
interface NativeBindingEnv {
  ASSETS: Fetcher;
  METAGRAPH_CONTROL: KVNamespace;
  PROBE_JOBS: Queue;
}

/** The rate limits src/native-rate-policies.ts declares, which every owner
 * receives. AGENT_AUTH, X402_PAYMENT and CHAIN_DETAIL_SYNC are optional
 * members of the concerns that read them. */
interface NativeRateLimiterEnv {
  ACCOUNT_KEYS_MINT_RATE_LIMITER: RateLimit;
  AI_RATE_LIMITER: RateLimit;
  AI_RATE_LIMITER_COMMUNITY: RateLimit;
  AI_RATE_LIMITER_KEYED: RateLimit;
  AI_RATE_LIMITER_PAID: RateLimit;
  ALERT_TRIGGER_CREATE_RATE_LIMITER: RateLimit;
  CHAIN_FIREHOSE_INGEST_RATE_LIMITER: RateLimit;
  DATA_RATE_LIMITER: RateLimit;
  DATA_RATE_LIMITER_COMMUNITY: RateLimit;
  DATA_RATE_LIMITER_KEYED: RateLimit;
  DATA_RATE_LIMITER_PAID: RateLimit;
  FULLNODE_RPC_GUESS_RATE_LIMITER: RateLimit;
  FULLNODE_RPC_RATE_LIMITER: RateLimit;
  FULLNODE_RPC_RATE_LIMITER_GITTENSOR: RateLimit;
  FULLNODE_RPC_RATE_LIMITER_UNLIMITED: RateLimit;
  INTERNAL_SYNC_RATE_LIMITER: RateLimit;
  MCP_RATE_LIMITER: RateLimit;
  MCP_RATE_LIMITER_COMMUNITY: RateLimit;
  MCP_RATE_LIMITER_KEYED: RateLimit;
  MCP_RATE_LIMITER_PAID: RateLimit;
  REGISTRY_SYNC_RATE_LIMITER: RateLimit;
  RPC_RATE_LIMITER: RateLimit;
  STATE_HISTORY_RATE_LIMITER: RateLimit;
  STATE_QUERY_RATE_LIMITER: RateLimit;
  STATE_QUERY_RATE_LIMITER_COMMUNITY: RateLimit;
  STATE_QUERY_RATE_LIMITER_KEYED: RateLimit;
  STATE_QUERY_RATE_LIMITER_PAID: RateLimit;
  STATE_SYNC_RATE_LIMITER: RateLimit;
  WALLET_AUTH_RATE_LIMITER: RateLimit;
  WEBHOOK_SUBSCRIPTION_RATE_LIMITER: RateLimit;
  WEBHOOK_SUBSCRIPTION_RATE_LIMITER_COMMUNITY: RateLimit;
  WEBHOOK_SUBSCRIPTION_RATE_LIMITER_KEYED: RateLimit;
  WEBHOOK_SUBSCRIPTION_RATE_LIMITER_PAID: RateLimit;
}

/** The API owner's service bindings to the data and registry owners, and the
 * OAuth grant store src/pg-oauth-provider.ts hands its handlers. */
interface NativeApiBindingEnv {
  DATA_API: Fetcher;
  OAUTH_KV: KVNamespace;
  REGISTRY_SYNC_API: Fetcher;
}

/** Version metadata no owner carries, so it is optional: src/mcp-server.ts
 * still reads it, and it goes when that read does. */
interface RetiringVersionEnv {
  CF_VERSION_METADATA?: WorkerVersionMetadata;
}

/** The Durable Object hubs src/native-application.ts refuses. Declared until
 * their last readers go: scripts/validate-mcp.ts and the hubs' own fallbacks
 * behind the realtime services. */
interface RetiringHubEnv {
  ALERTER_HUB: DurableObjectNamespace;
  CHAIN_FIREHOSE_HUB: DurableObjectNamespace;
  MCP_SESSION_HUB: DurableObjectNamespace;
  SUBNET_STATUS_HUB: DurableObjectNamespace;
}

/** The API owner carries every concern. */
interface Env
  extends
    Omit<NativeSettingsEnv["api"], NativeConcernSetting>,
    NativeBindingEnv,
    NativeRateLimiterEnv,
    NativeApiBindingEnv,
    RetiringVersionEnv,
    RetiringHubEnv,
    NativeProducerBindingEnv,
    NativeRealtimeEnv,
    RuntimeSecretEnv,
    ArchiveObjectEnv,
    ChainHeadPollEnv,
    RawCaptureLaneEnv,
    RpcUsageStoreEnv {}

/** The data owner serves the authenticated surfaces, so it holds the
 * secrets. */
interface DataApiEnv
  extends
    Omit<NativeSettingsEnv["data"], NativeConcernSetting>,
    NativeBindingEnv,
    NativeRateLimiterEnv,
    RetiringVersionEnv,
    NativeProducerBindingEnv,
    RuntimeSecretEnv,
    ArchiveObjectEnv,
    ChainDetailSyncLimitEnv {}

/** The registry owner authenticates its own callers. */
interface RegistrySyncApiEnv
  extends
    NativeBindingEnv,
    NativeRateLimiterEnv,
    RetiringVersionEnv,
    RuntimeSecretEnv {}

/** The runtime types' own default env (`cloudflare:workers`, the entrypoint
 * classes) is the API owner's. */
type NativeApiEnv = Env;
declare namespace Cloudflare {
  // eslint-disable-next-line @typescript-eslint/no-empty-object-type -- one supertype, merged as the runtime types expect
  interface Env extends NativeApiEnv {}
}
