// GET /api/v1/subnets/{netuid}/conviction (types-epic B batch 2, #8056).
// Live subnet_locks-tier + live-RPC rates -- no static file. Modeled from
// src/subnet-conviction.ts's buildSubnetConviction(), cross-checked against
// the hand-edited SubnetConvictionArtifact/SubnetConvictionEntry components
// it replaces. No query params (verified: the DATA_API route reads only the
// netuid path segment).
import { z } from "zod";
import { EventStreamDegradedSchema } from "./event-stream-honesty.ts";
import { ChainU64Schema, FieldSourcesSchema } from "../shared.ts";

const SubnetConvictionEntrySchema = z
  .object({
    hotkey: z.string().optional(),
    is_owner: z
      .boolean()
      .optional()
      .describe(
        "True when this lock is held in the subnet's owner-lock maps (OwnerLock or DecayingOwnerLock). It names the MAP, not the key: an owner hotkey that locks through HotkeyLock reads false here. See is_subnet_owner_hotkey for whether the hotkey is the owner's.",
      ),
    is_subnet_owner_hotkey: z
      .boolean()
      .nullable()
      .optional()
      .describe(
        "True when this hotkey is the subnet's SubtensorModule.SubnetOwnerHotkey at queried_at_block, whichever map holds its lock. Null when the owner hotkey could not be read, never false for an unknown owner.",
      ),
    locked_mass: z.number().optional(),
    conviction: z.number().optional(),
  })
  .strict();

const OwnershipAssessmentSchema = z
  .object({
    block_hash: z.string(),
    spec_version: z.int(),
    owner_coldkey: z.string(),
    leader_coldkey: z.string().nullable(),
    registered_at: z.int(),
    eligible_at: z.int().describe("First block meeting the subnet age rule."),
    alpha_out_raw: z.string(),
    protocol_alpha_raw: z.string(),
    burned_alpha_raw: z.string(),
    eligible_alpha_raw: z.string(),
    threshold_percent: z.number(),
    leader_percent: z.number().nullable(),
    gap_alpha: z
      .number()
      .nullable()
      .describe(
        "Threshold minus leading conviction in alpha. Negative above it.",
      ),
    status: z.enum([
      "no_locks",
      "owner_leads",
      "age_restricted",
      "no_eligible_alpha",
      "below_threshold",
      "at_boundary",
      "threshold_exceeded",
    ]),
  })
  .strict()
  .describe(
    "Finalized snapshot. Raw amounts are billionths of alpha. The leader alone must strictly exceed the threshold. Only a chain event confirms a transfer.",
  );

export type OwnershipAssessment = z.infer<typeof OwnershipAssessmentSchema>;

const OwnershipWithheldSchema = z
  .object({
    reason: z.enum(["root-subnet", "unreviewed-runtime", "evidence-unread"]),
    spec_version: z.int().nullable(),
  })
  .strict()
  .describe(
    "Why `ownership` is null. `root-subnet`: root has no owner contest. `unreviewed-runtime`: the chain runs a runtime whose ownership rule has not been reviewed. `evidence-unread`: a required value could not be read at the finalized block.",
  );

export type OwnershipWithheld = z.infer<typeof OwnershipWithheldSchema>;

export const SubnetConvictionArtifactSchema = z
  .object({
    schema_version: z.int(),
    netuid: z.int().min(0).max(65535),
    queried_at_block: z.int().nullable().optional(),
    unlock_rate: ChainU64Schema.nullable().optional(),
    maturity_rate: ChainU64Schema.nullable().optional(),
    king: z.string().nullable().optional(),
    owner_hotkey: z
      .string()
      .nullable()
      .optional()
      .describe(
        "The subnet's SubtensorModule.SubnetOwnerHotkey at queried_at_block, the key each row's is_subnet_owner_hotkey is compared against. Null when it could not be read.",
      ),
    count: z.int().min(0),
    leaderboard: z.array(SubnetConvictionEntrySchema),
    ownership: OwnershipAssessmentSchema.nullable().optional(),
    ownership_withheld: OwnershipWithheldSchema.nullable().optional(),
    // #9108. Every leaderboard row is an extrapolation to `queried_at_block`,
    // not a reading at it -- this is where the response says so.
    field_sources: FieldSourcesSchema,
    degraded: EventStreamDegradedSchema.nullable()
      .optional()
      .describe(
        "Present ONLY when the tier could not answer. All three surfaces publish the SAME marked empty for this route (#11423); an empty result WITHOUT it is a measurement.",
      ),
  })
  .strict()
  .describe(
    "Conviction at a finalized block. Ownership is null when runtime rules or required inputs cannot be verified. Locked mass and conviction use raw alpha units.",
  );
export type SubnetConvictionArtifact = z.infer<
  typeof SubnetConvictionArtifactSchema
>;
