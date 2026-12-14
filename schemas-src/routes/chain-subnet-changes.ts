import { z } from "zod";
import { CHANGE_MAX } from "../../src/subnet-changes.ts";
import { SubnetTimelineEntrySchema } from "./subnet-timeline.ts";

export const ChainSubnetChangesArtifactSchema = z
  .object({
    schema_version: z.int(),
    observed_block: z.int().min(0).nullable(),
    captured_at: z.iso.datetime().nullable(),
    complete_from: z
      .int()
      .min(0)
      .nullable()
      .describe(
        "First block covered by every selected subnet history walk, if known.",
      ),
    total: z
      .int()
      .min(0)
      .nullable()
      .describe(
        "All matches before pagination. Null when the state read was unavailable.",
      ),
    count: z
      .int()
      .min(0)
      .nullable()
      .describe("Entries on this page, or null when unavailable."),
    entries: z.array(
      SubnetTimelineEntrySchema.extend({ netuid: z.int().min(0).max(65535) }),
    ),
    limit: z.int().min(1).max(CHANGE_MAX),
    next_cursor: z.string().nullable(),
  })
  .strict()
  .describe(
    "Finney subnet activity, newest first. For a shared block, subnets ascend and each timeline runs in reverse. Observed changes without proof have block_exact=false.",
  );
