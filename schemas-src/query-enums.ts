// The closed value sets a query FILTER accepts, shared by both published
// surfaces (#10131).
//
// These lived in `src/contracts.ts`, which meant an MCP tool could not read
// them: importing `contracts.ts` from `schemas-src/` is the dependency edge
// that failed the metagraphed-data-api Workers Build twice on #10121. So the
// tools restated the values instead -- and restating an enum is how
// `list_subnets.status` came to publish a bare `{"type":"string"}` while its
// route named `active | inactive`, leaving an agent to guess (#10115).
//
// Pure literals, zero imports, so any surface can read them. `contracts.ts`
// re-exports the symbol, so the 31 existing import sites are unchanged.
//
// `as const` so a consumer can hand a member list straight to `z.enum()`
// (#10060). Without it these are `string[]`, which `z.enum` cannot take, and
// every consumer that wanted a schema wrote the values out again instead --
// which is how `surfaceKind` came to exist twice, in two orders, with the
// routes publishing one and the MCP tools the other.

export const QUERY_ENUMS = {
  candidateState: [
    "schema-invalid",
    "schema-valid",
    "maintainer-review",
    "verified",
    "stale",
    "rejected",
  ],
  coverageLevel: ["native-only", "manifested", "probed"],
  curationLevel: [
    "native",
    "candidate-discovered",
    "community-seeded",
    "machine-verified",
    "maintainer-reviewed",
    "adapter-backed",
  ],
  healthClassification: [
    "auth-required",
    "content-mismatch",
    "dead",
    "live",
    "rate-limited",
    "redirected",
    "timeout",
    "transient",
    "unsupported",
    "unsafe",
    "wrong-chain",
  ],
  healthStatus: ["ok", "degraded", "failed", "unknown"],
  // Hoisted from twin declarations found when the vocabulary gate learned to
  // read the serving tree (#10987): each of these was declared once in a
  // schemas-src file and again in the src/ module that enforces it, with
  // nothing detecting a divergence. The owner is here; both sides derive.
  concentrationLens: [
    "emission",
    "stake",
    "entity_emission",
    "entity_stake",
    "validator_stake",
  ],
  concentrationRankingSort: [
    "nakamoto_coefficient",
    "gini",
    "holders",
    "top_1pct_share",
    "total",
    "netuid",
  ],
  emissionChangeKind: ["param", "subnet", "flow"],
  feedFormat: ["rss", "atom", "json"],
  revenueShape: ["flat-array", "keyed-map", "scalar"],
  searchDocumentType: ["subnet", "surface", "provider"],
  // The REST envelope's top-level keys. Not a query vocabulary, but owned in
  // this zero-import file because both declarers need it and one of them
  // (contracts.ts) cannot afford a schema import: the data-api Worker sits at
  // the startup CPU limit, and this module is the one place guaranteed free.
  responseEnvelopeField: ["ok", "data", "meta", "error"],
  // The CALLABLE machine-interface subset of surfaceKind -- what integration
  // readiness, the apis badge metric and the agent catalog count. Declared six
  // times before this (#10996), one admitting to be an unenforced mirror.
  callableServiceKind: ["subnet-api", "openapi", "sse", "data-artifact"],
  stakeFlowDirection: ["all", "in", "out"],
  surfaceHistoryAction: ["insert", "update", "delete"],
  providerAuthority: [
    "community",
    "official",
    "provider-claimed",
    "registry-observed",
  ],
  providerKind: [
    "data-provider",
    "docs-provider",
    "infrastructure-provider",
    "registry",
    "subnet-team",
  ],
  profileLevel: [
    "directory-only",
    "identity-partial",
    "identity-complete",
    "operational",
    "adapter-backed",
  ],
  // The relation families an account's relations narrow to (ADR 0029 phase
  // 5), in migration 0095's own spelling; schemas-src/routes/
  // account-relations.ts publishes them as RELATION_FAMILY_VALUES.
  relationFamily: [
    "identity",
    "proxy",
    "multisig",
    "key_swap",
    "evm",
    "liquidity",
    "limit_order",
    "lease",
    "crowdloan",
    "gamma",
    "hashed_account",
    "safe_mode",
    "contract",
    "stake",
  ],
  subnetStatus: ["active", "inactive"],
  subnetType: ["root", "application"],
  endpointLayer: [
    "bittensor-base",
    "data-provider",
    "docs-provider",
    "subnet-app",
  ],
  endpointPublicationState: [
    "candidate",
    "verified",
    "monitored",
    "pool-eligible",
    "disabled",
    "rejected",
  ],
  coverageDepthTier: [
    "agent-ready",
    "machine-usable",
    "candidate-review",
    "needs-evidence",
    "hard-blocked",
    "missing-interface",
  ],
  agentReadinessStatus: [
    "callable",
    "base-layer",
    "candidate",
    "needs-evidence",
    "blocked",
  ],
  agentBlockerLevel: ["none", "hard-blocked", "needs-review", "missing-data"],
  endpointIncidentSeverity: ["critical", "warning", "info"],
  endpointIncidentState: ["active", "resolved"],
  recommendedAdapterKind: [
    "custom-adapter",
    "data-artifact-adapter",
    "generic-openapi-or-custom",
    "stream-adapter",
  ],
  // The HTTP method a registered surface is invoked with (#11146 phase 3).
  // Not a query filter but owned here like responseEnvelopeField: the manifest
  // schema, the served SurfaceSchema, and the callable-execution seam all need
  // the same closed set, and validate:schema-enums pins the manifest copy to
  // this one. Absent on a surface means GET.
  surfaceMethod: ["GET", "POST", "PUT", "PATCH", "DELETE"],
  surfaceKind: [
    "archive",
    "dashboard",
    "data-artifact",
    "docs",
    "example",
    "openapi",
    "repo-registry",
    "sdk",
    "source-repo",
    "sse",
    "subnet-api",
    "subtensor-rpc",
    "subtensor-wss",
    "website",
  ],
} as const;
