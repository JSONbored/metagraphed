// Per-field provenance: which published values the chain gave us, and which
// ones are our own arithmetic (#9078).
//
// ADR 0023 decision 5 made provenance a CONTRACT rather than prose, and
// /api/v1/chain/emission-pipeline was where it landed first. This module is
// that vocabulary lifted out of src/emission-decomposition.ts so every surface
// that publishes a `field_sources` map publishes the SAME map — one shape a
// consumer learns once, not one per endpoint.
//
// The map itself is DECLARED per module, never inferred: which storage item a
// value came from is not a property to read off a function body and then
// publish as a contract. What keeps a declaration honest is
// tests/field-provenance.test.ts, which derives the set of served fields from
// the published route schema and fails when the two disagree in either
// direction.

/**
 * `measured` — the value is ONE chain read, decoded. Unit conversion and
 * fixed-point decoding preserve it: rao divided by 1e9 is still that one read.
 *
 * `reconstructed` — anything else. Two or more reads combined, or a value we
 * supply (a runtime default, a constant). The chain did not publish this
 * number; we computed it.
 *
 * The line is deliberately mechanical rather than a judgement call about how
 * much arithmetic is "too much" — a map whose entries are arguable is a map
 * nobody can review.
 */
export type FieldSourceKind = "measured" | "reconstructed";

/**
 * When a value was read, for a response whose fields do NOT share one instant.
 *
 * Most responses do share one and omit this entirely. `/api/v1/economics` does
 * not: some fields come off the bulk `get_all_metagraphs_info` runtime call at
 * ITS own height, and others from `state_queryStorageAt` pinned to
 * `chain_state.block`. Two of them are the same chain item read at both --
 * `registration_allowed` and `registration_allowed_pinned`, whose whole reason
 * for existing separately is that they can disagree. Without this key the map
 * would label both alike and assert they are interchangeable, which is worse
 * than saying nothing.
 *
 * `capture` is the bulk call's own height, published on the row as `block`.
 */
export type FieldReadInstant = "capture" | "chain_state.block";

/** One published field's provenance. */
export interface FieldSource {
  kind: FieldSourceKind;
  /**
   * Which instant this value was read at.
   *
   * Omitted when the response has only one instant (every surface but
   * economics), and omitted on a reconstruction whose inputs genuinely span
   * instants -- `alpha_price_change_*` combines the live price with a daily
   * history rollup, so no single instant is true of it. Absent therefore means
   * "no single instant applies", never "unknown".
   */
  read_at?: FieldReadInstant;
  /**
   * The pallet-qualified storage item behind a measurement
   * (`SubtensorModule.TaoWeight`, `Drand.LastStoredRound`), and null for
   * everything reconstructed.
   *
   * Named `storage` rather than `source` because that is what
   * /api/v1/chain/emission-pipeline already publishes, and a second name for
   * the same thing is how a shared vocabulary stops being shared.
   */
  storage: string | null;
}

/**
 * A response's whole provenance map, keyed by published field name.
 *
 * Every declaration is written `{ ... } as const satisfies FieldSources`, not
 * annotated `: FieldSources`. An annotation would widen the key set to `string`
 * and `kind` to the union, which is exactly the information a surface type
 * wants to keep — `field_sources: typeof NETWORK_PARAMETERS_FIELD_SOURCES`
 * should say WHICH fields, not "some fields".
 */
export type FieldSources = Record<string, FieldSource>;

/**
 * The label a value carries when the 15-minute health cron measured it.
 *
 * ONE CONSTANT because it was THIRTY string literals across seven producer
 * files (#10786) -- `src/health-prober.ts`, `src/health-serving.ts` (18 of
 * them), `src/openapi-sample.ts`, `src/rpc-pools-mcp.ts`,
 * `src/surface-verification.ts`, `workers/api.ts` and
 * `workers/request-handlers/analytics.ts` -- published under four different
 * key names: `source` (16), `health_source` (4), `observed_by` (2) and
 * `method` (1). Three schemas and a validator match on the value, so it is a
 * vocabulary; a vocabulary spelled by hand at thirty sites is one nothing
 * owns, where a typo at any of them is a label no consumer matches and
 * nothing fails.
 *
 * This module already holds the rule that provenance is a CONTRACT rather than
 * prose, so the label belongs here beside it rather than in whichever producer
 * happened to need it first.
 */
export const LIVE_CRON_PROBER = "live-cron-prober";

/**
 * Where a live answer's figures come from, as `meta.source` names it. An
 * answer read from several names each, joined by "+".
 */
export const SOURCES = {
  /** Decoded events, and the trades and counts summed from them. */
  events: "chain-events",
  /** Blocks and extrinsics. */
  extrinsics: "chain-extrinsics",
  /** Storage and runtime reads at finalized blocks, and what is derived from
   * comparing two of them. */
  state: "chain-state",
  /** The economics capture: every subnet's figures in one runtime read. */
  economics: "economics",
  /** The curated registry. */
  registry: "registry",
  /** The TAO/USD index of Ethereum pools. */
  taoUsd: "tao-usd",
  /** Our own endpoint probes. */
  prober: LIVE_CRON_PROBER,
  /** Our own RPC proxy's request counts. */
  rpcProxy: "rpc-proxy",
} as const;
export type AnalyticsSource = (typeof SOURCES)[keyof typeof SOURCES];

/**
 * A measurement's `storage` must name a qualified chain read: either a storage
 * item (`SubtensorModule.MinerBurned`) or a runtime-API method
 * (`SubnetInfoRuntimeApi.get_all_metagraphs_info`).
 *
 * The second form was added for economics (#9106). Its bulk fields did not come
 * from a storage item at all -- they came off a runtime API that may compute
 * rather than read -- so naming an item for them would be a claim the producer
 * does not support. Both forms are qualified by their pallet/API, which is what
 * makes the value checkable; only the member's casing differs.
 *
 * Exported because the enforcement test asserts against it rather than
 * re-deriving the rule: a test that carries its own copy of the shape it is
 * checking proves the copies agree, not that the shape is right.
 */
export const STORAGE_ITEM_PATTERN =
  /^[A-Z][A-Za-z0-9]*\.([A-Z][A-Za-z0-9]*|[a-z][A-Za-z0-9_]*)$/;

/**
 * Field names every provenance map leaves out: the response's own metadata,
 * not measurements of anything on chain.
 *
 * `queried_at` is our clock, `schema_version` is our contract version, and
 * `netuid` on a per-subnet route is the caller's own path segment echoed back.
 * Labelling any of them `measured` would be a false claim and `reconstructed`
 * an empty one — /api/v1/chain/emission-pipeline draws the same line, mapping
 * its row fields and none of its envelope.
 *
 * `degraded` belongs here for the same reason and is the sharpest case of it:
 * it is a statement that the READ could not be made, so it describes the
 * response rather than the chain. Calling it `measured` would assert we
 * observed a failure on chain; calling it `reconstructed` would claim we
 * derived it from something. Neither is true — it is the absence of a
 * measurement, which is exactly what a provenance map has nothing to say
 * about (#11423).
 */
export const PROVENANCE_EXEMPT_FIELDS = new Set([
  "schema_version",
  "queried_at",
  "netuid",
  "degraded",
]);

/**
 * Request echoes: a path segment handed back so a response is self-describing.
 *
 * PER SURFACE, not global, because the same name is not the same thing
 * everywhere. `ss58` is the caller's own address echoed on
 * /accounts/{ss58}/balance, and the ANSWER on /evm/address/{h160} — a
 * name-keyed global exemption would have silently excused the one field that
 * route exists to return. The first draft of this did exactly that, and
 * tests/field-provenance.test.ts caught it (#9108).
 */
export const REQUEST_ECHO_FIELDS: Record<string, readonly string[]> = {
  "/api/v1/accounts/{ss58}/balance": ["ss58"],
  "/api/v1/accounts/{ss58}/root-claim": ["ss58"],
  "/api/v1/accounts/{ss58}/children": ["account"],
  "/api/v1/accounts/{ss58}/parents": ["account"],
  "/api/v1/evm/address/{h160}": ["h160"],
  "/api/v1/validators/{hotkey}/basket/history": ["hotkey"],
  // The ranking the caller asked for, handed back beside the ranks it made.
  "/api/v1/chain/baskets/returns": ["rank_by"],
};
