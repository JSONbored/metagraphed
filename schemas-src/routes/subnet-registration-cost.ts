// GET /api/v1/subnets/{netuid}/{burn,recycled} (types-epic B batch 1,
// #8055). Two live-RPC + KV-cached single-value scorecards sharing one
// shape (schema_version/netuid + a nullable TAO amount + queried_at) -- no
// static file. Modeled from src/subnet-burn.ts's loadSubnetBurn() and
// src/subnet-recycled.ts's loadSubnetRecycled() (identical shape, a
// different chain storage item each), cross-checked against the
// SubnetBurnArtifact/SubnetRecycledArtifact components they replace.
import { z } from "zod";
import { FieldSourcesSchema } from "../shared.ts";

export const SubnetBurnArtifactSchema = z
  .object({
    schema_version: z.int(),
    netuid: z.int().min(0).max(65535),
    burn_tao: z.number().nullable().optional(),
    // #13609. Optional: a KV entry written before the pin carries neither.
    block_number: z.int().min(0).nullable().optional().meta({
      description:
        "The finalized block `burn_tao` was read at. Burn decays every block, so the value is exact only at this block. Null when the read failed.",
    }),
    block_hash: z
      .string()
      .regex(/^0x[0-9a-fA-F]{64}$/)
      .nullable()
      .optional()
      .meta({
        description:
          "The hash of `block_number`, the block `SubtensorModule.Burn` was read at. Null when the read failed.",
      }),
    queried_at: z.iso.datetime().nullable().optional(),
    // #9104. Required: attached outside the KV cache on every read, so no
    // response shape legitimately lacks it.
    field_sources: FieldSourcesSchema,
  })
  .strict()
  .describe(
    "Live current registration/burn cost for one subnet, read directly from chain via RPC at the finalized head, whose number and hash it publishes. burn_tao is null on RPC failure (schema-stable, never a GraphQL error). Mirrors GET /api/v1/subnets/{netuid}/burn.",
  );
export type SubnetBurnArtifact = z.infer<typeof SubnetBurnArtifactSchema>;

export const SubnetRecycledArtifactSchema = z
  .object({
    schema_version: z.int(),
    netuid: z.int().min(0).max(65535),
    recycled_tao: z.number().nullable().optional(),
    // #13609. Optional: a KV entry written before the pin carries neither.
    block_number: z.int().min(0).nullable().optional().meta({
      description:
        "The finalized block `recycled_tao` was read at. The counter moves with every registration, so the value is exact only at this block. Null when the read failed.",
    }),
    block_hash: z
      .string()
      .regex(/^0x[0-9a-fA-F]{64}$/)
      .nullable()
      .optional()
      .meta({
        description:
          "The hash of `block_number`, the block `SubtensorModule.RAORecycledForRegistration` was read at. Null when the read failed.",
      }),
    queried_at: z.iso.datetime().nullable().optional(),
    // #9104. Required: attached outside the KV cache on every read, so no
    // response shape legitimately lacks it.
    field_sources: FieldSourcesSchema,
  })
  .strict()
  .describe(
    "Live cumulative TAO recycled for registration on one subnet, read directly from chain via RPC at the finalized head, whose number and hash it publishes. recycled_tao is null on RPC failure (schema-stable, never a GraphQL error). Mirrors GET /api/v1/subnets/{netuid}/recycled.",
  );
export type SubnetRecycledArtifact = z.infer<
  typeof SubnetRecycledArtifactSchema
>;

// GET /api/v1/chain/burn (#9399): every subnet's live registration cost in one
// response, ranked cheapest-first. Modeled from src/chain-burn.ts's loadChainBurn().
export const ChainBurnEntrySchema = z
  .object({
    netuid: z.int().min(0).max(65535),
    // A subnet whose burn is a genuine 0 is INCLUDED, not dropped: netuid 76 reads a
    // real zero and it is the cheapest registration on the network, which is exactly
    // what a caller sorting this list is looking for.
    burn_tao: z.number().min(0),
  })
  .strict();

export const ChainBurnArtifactSchema = z
  .object({
    schema_version: z.int(),
    queried_at: z.iso.datetime().nullable(),
    // Older cache entries carry only their original sampling time.
    block_number: z
      .int()
      .min(0)
      .nullable()
      .optional()
      .describe(
        "Finalized height shared by the membership and registration price reads. Null on read failure. Older cached observations may omit it.",
      ),
    block_hash: z
      .string()
      .regex(/^0x[0-9a-fA-F]{64}$/)
      .nullable()
      .optional()
      .describe(
        "Finalized hash at block_number. Use this hash to compare Burn values, which can change between blocks.",
      ),
    // What the CHAIN reports exists (SubtensorModule.TotalNetworks), kept separate
    // from how many entries were actually read. A gap between the two is the signal
    // that a read was partial; collapsing them into one number would hide it.
    subnet_count: z.int().min(0).nullable(),
    read_count: z.int().min(0),
    cheapest_burn_tao: z.number().min(0).nullable(),
    dearest_burn_tao: z.number().min(0).nullable(),
    median_burn_tao: z.number().min(0).nullable(),
    subnets: z.array(ChainBurnEntrySchema),
    field_sources: FieldSourcesSchema,
  })
  .strict();
export type ChainBurnArtifact = z.infer<typeof ChainBurnArtifactSchema>;

// GET /api/v1/subnets/{netuid}/burn/history (#9402). Modeled from
// src/subnet-burn-history.ts's buildSubnetBurnHistory().
export const SubnetBurnHistoryPointSchema = z
  .object({
    observed_at: z.iso.datetime(),
    block_number: z
      .int()
      .nonnegative()
      .nullable()
      .describe(
        "Finalized observation block. Timed price samples have no block pin.",
      ),
    epoch_block: z
      .int()
      .nonnegative()
      .nullable()
      .describe(
        "Last epoch at observation. Daily and current passes can share an epoch.",
      ),
    registered_at_block: z
      .int()
      .nonnegative()
      .nullable()
      .describe(
        "Registration active at the observation block, when independently known.",
      ),
    // A genuine 0 is a real price, so this is bounded below at 0 rather than
    // required positive -- netuid 76 reads a true zero.
    burn_tao: z.number().min(0),
  })
  .strict();

export const SubnetBurnHistoryArtifactSchema = z
  .object({
    schema_version: z.int(),
    netuid: z.int().min(0).max(65535),
    window: z.string().nullable(),
    point_count: z.int().min(0),
    series: z
      .enum(["timed", "metagraph"])
      .nullable()
      .describe(
        "Timed registration samples or finalized metagraph observations. Null on a failed or unavailable read.",
      ),
    next_before: z.iso
      .datetime()
      .nullable()
      .describe(
        "Exclusive UTC cursor for older observations. Use window=all and the same series to traverse retained history.",
      ),
    captured_from: z.iso
      .datetime()
      .nullable()
      .optional()
      .describe(
        "Timestamp of the oldest price returned, which can be newer than the start of the requested window.",
      ),
    captured_to: z.iso
      .datetime()
      .nullable()
      .optional()
      .describe("Timestamp of the newest price returned."),
    window_truncated: z
      .boolean()
      .nullable()
      .optional()
      .describe(
        "True when the page limit omits older records in the requested window. Null when this read cannot determine whether the whole window was observed.",
      ),
    current_burn_tao: z.number().min(0).nullable(),
    // Across the RETURNED window, so they always describe the series in hand.
    // Null when there is nothing to compare against: a single point has no change,
    // and a change from a zero base has no percentage (Infinity would serialize to
    // null anyway, with nothing to say why).
    change_tao: z.number().nullable(),
    change_pct: z
      .number()
      .nullable()
      .describe(
        "change_tao as a percentage of the window's oldest price (5 is 5%); null from a zero base.",
      ),
    points: z.array(SubnetBurnHistoryPointSchema),
  })
  .strict();
export type SubnetBurnHistoryArtifact = z.infer<
  typeof SubnetBurnHistoryArtifactSchema
>;
