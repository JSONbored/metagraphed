// Zod schemas for the shared REST response envelope (types-epic A, #7859) —
// the foundation the later types-epic sub-issues (#7860-#7864) generate from.
// This directory is deliberately NOT imported by any Worker entry yet; see
// each route file's own header for why.
//
// Shapes derived by reading, not memory, from:
//   - workers/responses.ts: dataResponse()/envelopeResponse() build the
//     success envelope `{ ok, schema_version, data, meta }` (contract_version
//     lives in meta, not top-level — envelopeResponse's `payload.meta`).
//   - workers/http.ts: errorResponse() builds the error envelope
//     `{ ok, schema_version, data: null, error: { code, message }, meta }`
//     and sets the x-metagraph-error-code header to the same `code`.
//   - public/metagraph/openapi.json's SuccessEnvelope/ErrorEnvelope/
//     ResponseMeta/PaginationMeta/CacheProfile/ArtifactBase components (built
//     from src/contracts.ts, the existing canonical JSON-Schema contract) —
//     cross-checked field-for-field against real handler output captured via
//     handleRequest()+createLocalArtifactEnv() for all 5 pilot routes (see
//     tests/zod-schemas.test.ts).
import { z } from "zod";
import {
  collectionSnapshotSchema,
  CatalogPagingFailureSchema,
} from "./query-params.ts";

export const CacheProfileSchema = z.enum(["short", "standard", "static"]);
export type CacheProfile = z.infer<typeof CacheProfileSchema>;

// Generic label -> non-negative count map (schemas/components/00-core.schema
// .json's CountMap) -- shared by many not-yet-converted components beyond
// this batch (curation_level_counts, by_confidence, tier_counts, etc.),
// hoisted here since it's a foundational leaf like the schemas above
// (types-epic B batch 8, #8062).
export const CountMapSchema = z.record(z.string(), z.int().min(0));
export type CountMap = z.infer<typeof CountMapSchema>;

export const PaginationMetaSchema = z
  .object({
    collection: z.string(),
    cursor: z.int().min(0),
    limit: z.int().min(0),
    next_cursor: z.int().min(0).nullable(),
    snapshot: collectionSnapshotSchema()
      .optional()
      .describe(
        "Present only for page_snapshot paging. Echo as page_snapshot on " +
          "subsequent pages; a changed collection or query requires a restart.",
      ),
    order: z.enum(["asc", "desc"]).optional(),
    returned: z.int().min(0),
    sort: z.string().nullable().optional(),
    total: z.int().min(0),
  })
  .strict();
export type PaginationMeta = z.infer<typeof PaginationMetaSchema>;

// The static-artifact wrapper shape every /metagraph/*.json file carries
// (schema_version/generated_at + optional contract_version/notes), before a
// route's own fields are layered on via ArtifactBaseSchema.extend({...}) in
// each routes/*.ts file — mirrors the OpenAPI ArtifactBase component exactly.
export const ArtifactBaseSchema = z
  .object({
    contract_version: z.string().optional(),
    generated_at: z.string(),
    notes: z
      .union([z.string(), z.array(z.string())])
      .optional()
      .describe(
        "Public-safe notes; may be a string or a string list depending on the adapter.",
      ),
    schema_version: z.literal(1),
  })
  .strict();
export type ArtifactBase = z.infer<typeof ArtifactBaseSchema>;

/**
 * A publish stamp, declared once for the five artifacts that actually carry it.
 *
 * ONE DECLARATION, but NOT on `ArtifactBaseSchema` (#10790). Four artifact
 * schemas each re-declared `published_at`, and `AgentCatalogArtifact` declared
 * neither while the build stamps both on it -- served for months, because
 * `.passthrough()` waved through what the contract did not describe. So the
 * vocabulary is single-sourced here and named by the five that stamp it.
 *
 * Putting it on the shared base instead was the obvious move and the wrong one:
 * the build writes `content_hash` on TWO artifacts and `published_at` on FIVE,
 * so a base-level declaration would tell ~40 components they may carry a field
 * their producer never writes. Optional fields are cheap in Zod and expensive
 * downstream -- every GraphQL mirror of those components would owe two fields
 * that are structurally null on every request, which is the over-promise class
 * #10786 spent its length removing. A field belongs to the schema whose
 * producer writes it.
 */
export const ContentHashSchema = z
  .string()
  .optional()
  .describe(
    "Deterministic fingerprint of this artifact's content, so a consumer can tell a rebuild that changed nothing from one that changed something -- `generated_at` is an epoch stamp on local/CI builds and cannot (#349).",
  );

/** @see ContentHashSchema -- the same note applies, and the same five carriers. */
export const PublishedAtSchema = z
  .string()
  .nullable()
  .optional()
  .describe(
    "Real publish time from the KV latest pointer, distinct from `generated_at`. Null before the first publish, and on local/deterministic builds.",
  );

// The bare artifact wrapper as its own published component (#9830) — what an
// artifact carries before any route-specific field is layered on. z.lazy()
// rather than a second reference to ArtifactBaseSchema: registering one Zod
// node under two ids would overwrite the first, and this emits exactly the
// `{"$ref": "#/components/schemas/ArtifactBase"}` alias the hand-written
// component published. No route may serve it — see SuccessEnvelopeSchema's
// note below for the gates that enforce that.
export const GenericArtifactSchema = z.lazy(() => ArtifactBaseSchema);

export const ResponseMetaSchema = z
  .object({
    catalog_paging: CatalogPagingFailureSchema.optional(),
    artifact_path: z.string().optional(),
    cache: CacheProfileSchema.optional(),
    contract_version: z.string(),
    generated_at: z
      .string()
      .nullable()
      .optional()
      .describe(
        "Deterministic build content marker (epoch by default); not a wall clock. Use published_at for human-facing freshness.",
      ),
    pagination: PaginationMetaSchema.optional(),
    // `.meta({format})` rather than z.iso.datetime() (#9830): the published
    // contract has always carried format:date-time here, and this keeps that
    // annotation without tightening what Zod ACCEPTS -- the schema is used to
    // validate real handler output in tests, and the producer is a KV pointer
    // this schema does not own.
    published_at: z
      .string()
      .meta({ format: "date-time" })
      .nullable()
      .optional()
      .describe(
        "Real publish time from the KV latest pointer, distinct from generated_at. Null before the first publish or when the control KV is unbound.",
      ),
    // Same shape and the same reason as `stale_contract` below: a SERVE-TIME
    // provenance signal, declared on the shared meta because it is a property
    // of the tier that answered, not of the entity asked about.
    //
    // WHAT IT SEPARATES, and why zeros alone could not. A 200 with
    // `event_count: 0` is the correct answer for a valid ss58 with no activity
    // -- that is a settled contract rule (`absent is null, never zero`), and
    // these routes must stay on it. But it is ALSO what a reader returns when
    // the tier's coverage simply has not reached the account yet, and the two
    // were indistinguishable. Measured 2026-08-16: an account registered at
    // 13:53 read as an empty account for a whole day, because the lakehouse's
    // coverage ended at 02:30 that morning and nothing said so.
    //
    // Naming and semantics follow the field this repo already publishes on
    // `/subnets/{netuid}/ownership-history`: how far the source covers at all,
    // so a caller can tell "watched, nothing there" from "not watched since".
    // Null, or absent, when the horizon cannot be established -- a guessed
    // horizon would be worse than none, because a consumer would trust it.
    found: z
      .boolean()
      .optional()
      .describe(
        "Whether the block, extrinsic or transaction this path names was found. Present on the lookups that answer 200 with a null record for one that was not; other lookups answer 404. A read that failed also carries the x-metagraph-degraded header.",
      ),
    observed_through: z
      .string()
      .meta({ format: "date-time" })
      .nullable()
      .optional()
      .describe(
        "How far the tier that answered this request has observed at all. A payload reporting no activity at or before this time is a measured absence; one whose subject is newer is outside coverage, not empty. Null when the horizon is unreadable.",
      ),
    source: z
      .string()
      .optional()
      .describe(
        "Where the figures come from, several joined by +. Among them: chain-state, chain-events, chain-extrinsics, economics (the economics capture), registry, tao-usd (the TAO/USD index), live-cron-prober (endpoint probes) and rpc-proxy.",
      ),
    stale_contract: z
      .object({
        built_under: z
          .string()
          .describe("Contract version the served artifact was built under."),
        live: z
          .string()
          .describe("Current (live) contract version the Worker is running."),
      })
      .strict()
      .optional()
      .describe(
        "Present ONLY when the served artifact was built under an older contract than the live one (serve-time drift, #1001) — the body may predate a schema change. Mirrored on the x-metagraph-stale-contract response header for monitoring.",
      ),
  })
  // meta carries route-specific extra fields beyond this shared shape
  // (workers/responses.ts's `extraMeta`/`payload.meta` are open records) —
  // real openness in the contract, not a placeholder. Spelled
  // `.catchall(z.unknown())` since #10790 so that reads as a decision.
  .catchall(z.unknown());
export type ResponseMeta = z.infer<typeof ResponseMetaSchema>;

// Generic success-envelope builder — one schema per route via
// successEnvelopeSchema(RouteDataSchema), matching envelopeResponse()'s
// `{ ok: true, schema_version: 1, data, meta }` exactly.
export function successEnvelopeSchema<DataSchema extends z.ZodType>(
  dataSchema: DataSchema,
) {
  return z
    .object({
      ok: z.literal(true),
      schema_version: z.literal(1),
      data: dataSchema,
      meta: ResponseMetaSchema,
    })
    .strict();
}

// The shared SuccessEnvelope component (#9830) — the envelope shape with an
// unconstrained `data`, published so a consumer can describe "an envelope"
// without naming a route. Every real route publishes its OWN envelope with a
// typed `data`, built by the function above; this is the shape they all
// share, not a fallback any route is allowed to serve (validate-openapi.ts
// and validate-contract-drift.ts both reject a route whose data schema is a
// generic one).
export const SuccessEnvelopeSchema = successEnvelopeSchema(
  // The DATA slot of the generic envelope component: every route's payload is
  // a different shape, so this one carries none. Open by construction, and
  // declared so since #10790.
  z.object({}).catchall(z.unknown()),
);
export type SuccessEnvelope = z.infer<typeof SuccessEnvelopeSchema>;

// Matches errorResponse()'s `{ ok: false, schema_version: 1, data: null,
// error: { code, message }, meta }` — one shape for every error response,
// no per-route variation.
export const ErrorEnvelopeSchema = z
  .object({
    ok: z.literal(false),
    schema_version: z.literal(1),
    data: z.null(),
    error: z
      .object({
        code: z.string(),
        message: z.string(),
      })
      .strict(),
    meta: ResponseMetaSchema,
  })
  .strict();
export type ErrorEnvelope = z.infer<typeof ErrorEnvelopeSchema>;
