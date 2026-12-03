// GET /api/v1/subnets/{netuid}/weights/similarity (#9391). The cosine
// similarity of every pair of validators' current mechanism-0 weight vectors,
// computed per request from state.weights (migration 0073) through the native
// store seam. Until the producer has observed the weights family this route
// serves the schema-stable decline below, never a fabricated reading.
import { z } from "zod";

const cosine = z.number().min(0).max(1);

export const WeightSimilaritySummarySchema = z
  .object({
    mean_cosine: cosine.describe("Mean cosine over every compared pair."),
    median_cosine: cosine.describe("Median cosine over every compared pair."),
    near_identical_pairs: z
      .int()
      .min(0)
      .describe("Pairs whose cosine is at or above near_identical_threshold."),
    near_identical_share: cosine.describe("near_identical_pairs / pair_count."),
  })
  .strict()
  .describe("The distribution of pairwise cosines across the subnet.");

export const WeightSimilarityValidatorSchema = z
  .object({
    uid: z.int().min(0),
    hotkey: z
      .string()
      .nullable()
      .describe(
        "The UID's current hotkey (SS58), or null when its registration is not held.",
      ),
    target_count: z
      .int()
      .min(1)
      .describe("How many UIDs this validator weights, its own UID excluded."),
    nearest_uid: z
      .int()
      .min(0)
      .nullable()
      .describe(
        "The validator whose vector is most like this one; null when it is the only one compared.",
      ),
    nearest_hotkey: z.string().nullable(),
    nearest_cosine: cosine.nullable(),
  })
  .strict()
  .describe("One validator and the validator it most resembles.");

export const WeightSimilarityPairSchema = z
  .object({
    uid_a: z.int().min(0),
    hotkey_a: z.string().nullable(),
    uid_b: z.int().min(0),
    hotkey_b: z.string().nullable(),
    cosine,
  })
  .strict()
  .describe("Two validators and the cosine of their weight vectors.");

export const SubnetWeightSimilarityArtifactSchema = z
  .object({
    schema_version: z.int(),
    netuid: z.int().min(0),
    mechanism: z
      .int()
      .min(0)
      .describe(
        "The mechanism whose weights are compared; mechanism 0's storage index is the netuid.",
      ),
    near_identical_threshold: cosine.describe(
      "The cosine at or above which a pair counts as near-identical.",
    ),
    captured_at: z
      .string()
      .nullable()
      .describe(
        "When the producer last observed the weights family whole; null on the decline.",
      ),
    /**
     * NULL IS THE DECLINE. 0 is a measurement: the weights family was
     * observed and no validator on this subnet holds a weight on another UID.
     */
    validator_count: z
      .int()
      .min(0)
      .nullable()
      .describe(
        "Validators compared -- those holding a weight on any UID other than their own. NULL when no store answered or the weights family has not been observed.",
      ),
    excluded_count: z
      .int()
      .min(0)
      .nullable()
      .describe(
        "Weight rows left out because no weight remained once the self-weight was dropped: a zero vector has no direction to compare.",
      ),
    pair_count: z
      .int()
      .min(0)
      .nullable()
      .describe("validator_count * (validator_count - 1) / 2."),
    truncated: z
      .boolean()
      .describe(
        "True when the subnet held more weight rows than the 256 one reading compares; the lowest UIDs are compared.",
      ),
    summary: WeightSimilaritySummarySchema.nullable().describe(
      "Null when fewer than two validators were compared.",
    ),
    validators: z
      .array(WeightSimilarityValidatorSchema)
      .describe(
        "Every compared validator, most similar nearest neighbour first.",
      ),
    pairs: z
      .array(WeightSimilarityPairSchema)
      .max(100)
      .describe("The 100 most similar pairs, highest cosine first."),
  })
  .strict()
  .describe(
    "Validator weight-vector similarity on one subnet (#9391): the pairwise cosine of every validator's current mechanism-0 weights, self-weight excluded. Mirrors GET /api/v1/subnets/{netuid}/weights/similarity.",
  );
