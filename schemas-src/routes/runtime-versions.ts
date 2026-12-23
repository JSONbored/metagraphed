// GET /api/v1/runtime (types-epic B batch 7, #8061). Live blocks tier
// data -- no static file. Modeled from src/runtime-versions.ts's
// buildRuntimeVersionHistory(), cross-checked against the hand-edited
// RuntimeVersionsArtifact component it replaces.
//
// RuntimeVersionTransition is intentionally NOT registered as a shared
// component -- RuntimeVersionsArtifact is its only referrer (verified via
// repo-wide $ref grep), so the hand-edited component key becomes fully
// orphaned.
import { z } from "zod";
import { GithubReleaseSchema } from "../shared.ts";

/** Who a reviewed note is for. */
export const RUNTIME_NOTE_AUDIENCES = [
  "users",
  "miners",
  "validators",
  "subnet_owners",
  "integrators",
] as const;

/** What is known about why a version shipped. `not_described` is an upstream
 * source that names the version and says nothing about its changes;
 * `not_found` is no public release notes at all; `pending` is a version whose
 * notes nobody has reviewed yet. */
export const RUNTIME_NOTES_STATUSES = [
  "reviewed",
  "not_described",
  "not_found",
  "pending",
] as const;

/** `first` has no earlier version to compare with; `pending` is a version
 * whose own metadata, or its predecessor's, has not been stored yet. */
export const RUNTIME_COMPARISON_STATUSES = [
  "first",
  "compared",
  "pending",
] as const;

export const RUNTIME_CHANGE_KINDS = [
  "pallet",
  "call",
  "event",
  "error",
  "storage",
  "constant",
] as const;
export const RUNTIME_CHANGE_TYPES = ["added", "removed", "changed"] as const;

const NotesStatusSchema = z
  .enum(RUNTIME_NOTES_STATUSES)
  .describe(
    "`reviewed`: the notes were written from the named upstream source. `not_described`: an upstream source names this spec version but does not say what changed. `not_found`: no public release notes were found. `pending`: nobody has reviewed this version yet.",
  );
const ComparisonStatusSchema = z
  .enum(RUNTIME_COMPARISON_STATUSES)
  .describe(
    "`compared`: this runtime's stored metadata was compared with the version that ran immediately before it. `pending`: one of the two has not been stored yet, so nothing is known about the difference. `first`: no version ran before it.",
  );

export const RuntimeChangeCountsSchema = z
  .object({
    added: z.int().min(0),
    removed: z.int().min(0),
    changed: z.int().min(0),
  })
  .strict();

const RuntimeVersionTransitionSchema = z
  .object({
    spec_version: z.int().min(0),
    block_number: z
      .int()
      .min(0)
      .describe(
        "The first block this version executed: the one after the block that applied the upgrade, or 0 for the genesis version.",
      ),
    observed_at: z.string().nullable(),
    ended_block: z
      .int()
      .min(0)
      .nullable()
      .describe(
        "The block the next version went live at; null for the version running now.",
      ),
    ended_at: z.string().nullable(),
    headline: z
      .string()
      .nullable()
      .describe("The first reviewed note, or null when there is none."),
    release_tag: z
      .string()
      .nullable()
      .describe("The newest upstream release of this spec version, or null."),
    notes_status: NotesStatusSchema,
    comparison_status: ComparisonStatusSchema,
    change_counts: RuntimeChangeCountsSchema.nullable().describe(
      "How many declarations differ from the previous version. Null until the comparison exists, never 0.",
    ),
    changed_pallets: z
      .array(z.string())
      .nullable()
      .describe("Every pallet with a difference, by name. Null as above."),
  })
  .strict()
  .describe(
    "One runtime spec-version's first-seen block in the transition timeline.",
  );

// A suspected interior hole reported by older observational readers.
const RuntimeCoverageGapSchema = z
  .object({
    after_spec_version: z.int().min(0),
    before_spec_version: z.int().min(0),
    after_block: z.int().min(0),
    before_block: z.int().min(0),
    block_span: z.int().min(0),
  })
  .strict();

/** One chain's live spec-version reading. */
const ChainSpecReadingSchema = z
  .object({
    network: z.string(),
    spec_version: z.int().min(0).nullable(),
    observed_at: z
      .string()
      .nullable()
      .describe(
        "When this reading was taken. Null whenever spec_version is null -- stamping a time on a failed read would imply something was successfully read at that moment.",
      ),
  })
  .strict();

/**
 * A GitHub release, plus the runtime version it shipped.
 *
 * #10790 collapsed `GithubReleaseSchema` from three hand-written copies into
 * one declaration in shared.ts. This was a fourth, and it survived because it
 * carries `spec_version` -- one extra key is enough for a key-set comparison to
 * stop seeing a copy.
 *
 * The two ways this reading is genuinely weaker are stated rather than
 * restated: `published_at` and `url` are nullable here because this release is
 * READ from the GitHub API at serve time and the read can come back empty,
 * where the shared schema describes a release already known to exist.
 */
const SubtensorReleaseSchema = GithubReleaseSchema.extend({
  spec_version: z.int().min(0),
  published_at: z.string().nullable(),
  url: z
    .string()
    .nullable()
    .describe("GitHub's own html_url -- never constructed."),
}).strict();

/**
 * The forward-looking half of GET /api/v1/runtime, undeclared until #10790.
 *
 * `buildUpgradeRadar()` has appended this block since #8702 and the route's own
 * contract prose describes it in detail -- it was documented, served, and
 * absent from the schema, which is the exact shape of the gap this issue
 * closes. Nothing rejected it because the envelope was `.passthrough()`.
 */
const UpgradeRadarSchema = z
  .object({
    mainnet: ChainSpecReadingSchema,
    testnet: ChainSpecReadingSchema,
    latest_release: SubtensorReleaseSchema.nullable(),
    pending_upgrade: z
      .enum(["none", "testnet_soaking", "released_undeployed", "unknown"])
      .describe(
        "`unknown` when a reading is missing -- deliberately NOT `none`, which is the opposite answer. No deploy date is predicted: the foundation publishes no schedule.",
      ),
    versions_behind: z
      .int()
      .min(0)
      .nullable()
      .describe(
        "How far mainnet trails the furthest-along reading, counted in spec versions rather than time. Null when mainnet itself could not be read.",
      ),
  })
  .strict();

export const RuntimeVersionsArtifactSchema = z
  .object({
    schema_version: z.int(),
    transitions: z.array(RuntimeVersionTransitionSchema),
    transition_count: z.int().min(0),
    current_spec_version: z.int().min(0).nullable(),
    coverage_from_block: z.int().min(0).nullable(),
    coverage_from_at: z.string().nullable(),
    coverage_complete: z
      .boolean()
      .describe("True when the certified block range starts at genesis."),
    coverage_gaps: z
      .array(RuntimeCoverageGapSchema)
      .describe(
        "Compatibility field for suspected interior holes. The certified block reader reports none; skipped version numbers can occur in a complete timeline.",
      ),
    current: UpgradeRadarSchema.optional(),
  })
  .strict()
  .describe(
    "Site-wide runtime spec-version transition timeline. Mirrors GET /api/v1/runtime.",
  );
export type RuntimeVersionsArtifact = z.infer<
  typeof RuntimeVersionsArtifactSchema
>;

export const RuntimeCommitSchema = z
  .object({
    sha: z.string(),
    title: z.string(),
    url: z.string(),
    committed_at: z.string(),
    on_main: z
      .boolean()
      .describe(
        "False when only a development branch ever declared this spec version, which does not prove that this commit is what ran.",
      ),
  })
  .strict();

/** A spec version that never ran on Finney, contained in the one that did. */
export const RuntimeSkippedVersionSchema = z
  .object({
    spec_version: z.int().min(0),
    tag: z.string(),
    url: z.string(),
  })
  .strict();

export const RuntimeReferenceSchema = z
  .object({ title: z.string(), url: z.string() })
  .strict();

export const RuntimeNoteSchema = z
  .object({
    audiences: z.array(z.enum(RUNTIME_NOTE_AUDIENCES)),
    text: z.string(),
  })
  .strict();

export const RuntimeChangeSchema = z
  .object({
    kind: z.enum(RUNTIME_CHANGE_KINDS),
    change: z.enum(RUNTIME_CHANGE_TYPES),
    pallet: z.string(),
    name: z.string(),
    before: z.string().nullable(),
    after: z.string().nullable(),
  })
  .strict()
  .describe(
    "One declaration that differs from the previous runtime. `before` and `after` are its signature, type or value on each side; a long one is cut to the part that differs. A call's index is compared because it is part of what a client signs. An event's or error's index is not.",
  );

export const RuntimeComparisonSchema = z
  .object({
    status: ComparisonStatusSchema,
    compared_with: z
      .int()
      .min(0)
      .nullable()
      .describe("The spec version that ran immediately before this one."),
    counts: RuntimeChangeCountsSchema.nullable(),
    pallets: z.array(z.string()).nullable(),
    changes: z.array(RuntimeChangeSchema).nullable(),
  })
  .strict();

export const RuntimeStoredMetadataSchema = z
  .object({
    sha256: z.string(),
    bytes: z.int().min(1),
  })
  .strict()
  .describe(
    "The stored metadata the comparison was made from: the SHA-256 and size of the bytes state_getMetadata returned at block_hash.",
  );

export const RuntimeVersionDetailSchema = z
  .object({
    spec_version: z.int().min(0),
    block_number: z.int().min(0),
    block_hash: z.string().nullable(),
    observed_at: z.string().nullable(),
    ended_block: z.int().min(0).nullable(),
    ended_at: z.string().nullable(),
    active_blocks: z
      .int()
      .min(0)
      .nullable()
      .describe("Blocks this version ran for; null while it still runs."),
    is_current: z.boolean(),
    previous_spec_version: z.int().min(0).nullable(),
    next_spec_version: z.int().min(0).nullable(),
    notes_status: NotesStatusSchema,
    notes: z.array(RuntimeNoteSchema),
    releases: z
      .array(GithubReleaseSchema)
      .describe(
        "Upstream releases of this spec version. For a reviewed version, the source at each tag was checked to declare it; before review, the tag names it. A release of any other version is never listed here.",
      ),
    commit: RuntimeCommitSchema.nullable(),
    skipped_versions: z.array(RuntimeSkippedVersionSchema),
    references: z.array(RuntimeReferenceSchema),
    comparison: RuntimeComparisonSchema,
    metadata: RuntimeStoredMetadataSchema.nullable(),
  })
  .strict();

export const RuntimeVersionArtifactSchema = z
  .object({
    schema_version: z.int(),
    spec_version: z.int().min(0),
    version: RuntimeVersionDetailSchema.nullable().describe(
      "Null when this spec version never ran on Finney, or the timeline could not be read.",
    ),
  })
  .strict()
  .describe(
    "One runtime version: when it ran, its reviewed notes and upstream sources, and its difference from the version before it. Mirrors GET /api/v1/runtime/{spec_version}.",
  );
export type RuntimeVersionArtifact = z.infer<
  typeof RuntimeVersionArtifactSchema
>;
export type RuntimeVersionDetail = z.infer<typeof RuntimeVersionDetailSchema>;
export type RuntimeChange = z.infer<typeof RuntimeChangeSchema>;
export type RuntimeChangeCounts = z.infer<typeof RuntimeChangeCountsSchema>;
