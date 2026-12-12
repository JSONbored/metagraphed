// GET /api/v1/subnets/{netuid}/{axon-removals,deregistrations,registrations,
// serving} (types-epic B batch 1, #8055). Four live account_events-window
// scorecards sharing one shape (netuid/window/observed_at + a distinct-actor
// count/event count/per-actor ratio, field names varying by kind) -- no
// static file. Modeled from src/subnet-axon-removals.ts, subnet-
// deregistrations.ts, subnet-registrations.ts, subnet-serving.ts's
// buildSubnet*() functions (byte-identical structure across all four,
// verified by reading all four source files), cross-checked against the
// four hand-edited Subnet*Artifact components they replace.
import { z } from "zod";
import {
  DeregistrationDerivationSchema,
  EventStreamDegradedSchema,
} from "./event-stream-honesty.ts";

const ACTIVITY_WINDOWS = ["7d", "30d"] as const;

// Every buildSubnet*() always sets window (arg ?? null), so null is a real,
// reachable value (an un-labeled call), not just defensive typing -- kept
// nullable to match the hand-edited originals exactly.
const ActivityWindowSchema = z.enum(ACTIVITY_WINDOWS).nullable();

export const SubnetAxonRemovalsArtifactSchema = z
  .object({
    schema_version: z.int(),
    netuid: z.int().min(0),
    window: ActivityWindowSchema,
    observed_at: z.iso.datetime().nullable(),
    distinct_removers: z.int().min(0),
    removals: z.int().min(0),
    removals_per_remover: z.number().min(0).nullable(),
    // #9307: AxonInfoRemoved has never been emitted, so this card's zero has
    // never measured this subnet.
    degraded: EventStreamDegradedSchema.nullable().optional(),
  })
  .strict();
export type SubnetAxonRemovalsArtifact = z.infer<
  typeof SubnetAxonRemovalsArtifactSchema
>;

export const SUBNET_DEREGISTRATIONS_DESCRIPTION =
  "Observed neuron evictions for one subnet over 7d or 30d (default 7d). The projection " +
  "counts a NeuronRegistered event when it reuses a UID held by a different hotkey. " +
  "The counts and events describe the requested subnet. Each event gives the UID, displaced " +
  "and incoming hotkeys, block, observation time, and known tenure in blocks. The derivation " +
  "counters describe the whole network. A registration with no observed previous holder may be " +
  "a first use of the slot, so unattributed registrations cannot be added to the observed " +
  "eviction count. Counts can still be returned when the event index is unavailable. A degraded " +
  "marker means the rollup could not answer the window.";

export const SubnetDeregistrationsArtifactSchema = z
  .object({
    schema_version: z.int(),
    netuid: z.int().min(0),
    window: ActivityWindowSchema,
    observed_at: z.iso.datetime().nullable(),
    distinct_deregistered_hotkeys: z.int().min(0),
    deregistrations: z.int().min(0),
    deregistrations_per_hotkey: z.number().min(0).nullable(),
    /**
     * The individual evictions behind the counts above (#9873).
     *
     * The scalar answers "how much churn does this subnet have"; an operator
     * asking "is MY uid at risk, and how soon" needs the events. Each row
     * names the UID that turned over, the hotkey that LOST it, the hotkey that
     * took it, and how long the loser had held it -- enough for a caller to
     * work out whether pruning is oldest-first, lowest-incentive-first or
     * something else, which is what the reporter actually asked for.
     *
     * DELIBERATELY NOT A RISK SCORE. Publishing one would be a model presented
     * as a measurement, the failure `is_lower_bound` exists to prevent.
     *
     * A registration with no observed previous holder is omitted from these
     * rows and counted in the network-wide derivation diagnostics.
     */
    events: z
      .array(
        z
          .object({
            uid: z.int().min(0),
            /** The DISPLACED holder — this event is a deregistration OF it. */
            hotkey: z.string(),
            replaced_by_hotkey: z.string(),
            block_number: z.int().min(0),
            observed_at: z.iso.datetime(),
            /**
             * Blocks the displaced holder kept the slot. Null when the two
             * registrations carry no usable ordering — never 0, which would
             * read as "evicted instantly" rather than "not measurable".
             */
            tenure_blocks: z.int().min(1).nullable(),
          })
          .strict(),
      )
      .optional(),
    // #9307: derived from UID reuse out of the same projection rows the chain
    // leaderboard ranks; `degraded` when nothing derived it.
    derivation: DeregistrationDerivationSchema.optional(),
    degraded: EventStreamDegradedSchema.nullable().optional(),
  })
  .strict()
  .describe(SUBNET_DEREGISTRATIONS_DESCRIPTION);
export type SubnetDeregistrationsArtifact = z.infer<
  typeof SubnetDeregistrationsArtifactSchema
>;

export const SubnetRegistrationsArtifactSchema = z
  .object({
    schema_version: z.int(),
    netuid: z.int().min(0),
    window: ActivityWindowSchema,
    observed_at: z.iso.datetime().nullable(),
    distinct_registrants: z.int().min(0),
    registrations: z.int().min(0),
    registrations_per_registrant: z.number().min(0).nullable(),
    /** Present ONLY on a decline. An empty card WITHOUT it is a measurement. */
    degraded: EventStreamDegradedSchema.nullable().optional(),
  })
  .strict();
export type SubnetRegistrationsArtifact = z.infer<
  typeof SubnetRegistrationsArtifactSchema
>;

export const SubnetServingArtifactSchema = z
  .object({
    schema_version: z.int(),
    netuid: z.int().min(0),
    window: ActivityWindowSchema,
    observed_at: z.iso.datetime().nullable(),
    distinct_servers: z.int().min(0),
    announcements: z.int().min(0),
    announcements_per_server: z.number().min(0).nullable(),
    /** Present ONLY on a decline. An empty card WITHOUT it is a measurement. */
    degraded: EventStreamDegradedSchema.nullable().optional(),
  })
  .strict();
export type SubnetServingArtifact = z.infer<typeof SubnetServingArtifactSchema>;
