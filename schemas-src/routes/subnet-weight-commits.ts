// GET /api/v1/subnets/{netuid}/weight-commits: the weight commits the chain
// still holds for one subnet, from SubtensorModule.WeightCommits and the
// timelocked maps beside it. The ciphertext is not served: nothing can read it
// before its round, and the weights follow it on chain.
import { z } from "zod";

export const WeightCommitSchema = z
  .object({
    mechanism: z
      .int()
      .min(0)
      .describe("The subnet's mechanism the weights are for; 0 is the first."),
    hotkey: z.string().describe("The validator's hotkey (ss58)."),
    kind: z
      .enum(["hash", "timelocked"])
      .describe(
        "`hash`: the validator reveals the weights itself. `timelocked`: the chain opens them at `reveal_round`.",
      ),
    commit_hash: z
      .string()
      .nullable()
      .describe("The committed hash; null for a timelocked commit."),
    commit_block: z
      .int()
      .min(0)
      .nullable()
      .describe(
        "Block the commit was made at; null for the oldest timelocked form, which does not record it.",
      ),
    commit_epoch: z
      .int()
      .min(0)
      .describe("The subnet's epoch the commit was made in."),
    reveal_round: z
      .int()
      .min(0)
      .nullable()
      .describe(
        "The drand round a timelocked commit opens at; null for a hash commit, and for a round too large ever to come.",
      ),
  })
  .strict()
  .describe("One validator's committed weights, not yet cleared by the chain.");

export const SubnetWeightCommitsArtifactSchema = z
  .object({
    schema_version: z.int(),
    netuid: z.int().min(0),
    observed_block: z
      .int()
      .min(0)
      .nullable()
      .describe("Block the commits were read at; null when not read."),
    commit_count: z
      .int()
      .min(0)
      .nullable()
      .describe(
        "Commits held, all of them. 0 is measured; null when not read.",
      ),
    commits: z
      .array(WeightCommitSchema)
      .describe("The newest first, at most 1,024."),
  })
  .strict()
  .describe(
    "The weight commits the chain still holds for one subnet, on every mechanism. A hash commit whose reveal window has passed can remain. Mirrors GET /api/v1/subnets/{netuid}/weight-commits.",
  );
