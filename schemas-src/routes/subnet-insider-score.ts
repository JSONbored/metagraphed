// GET /api/v1/subnets/{netuid}/insider-score: method `insider-v1`'s
// weighting of the measured insider signals into one score per subnet, with
// every factor's value, weight, anchors and points so the score can be
// recomputed or reweighted. Modeled from src/insider-score.ts's builder.
//
// `score` is NULLABLE for two reasons, each stated in `withheld_reason`: the
// signals are not observed yet (the decline, with an empty factor list), or
// less than 70% of the method's weight is measured.
import { z } from "zod";
import { INSIDER_SIGNAL_GROUPS } from "./subnet-insider-signals.ts";

/** The score's band, shared with the history and the chain ranking. */
export const InsiderScoreBandSchema = z
  .enum(["low", "moderate", "elevated", "high"])
  .nullable()
  .describe("Under 25, 25 to 50, 50 to 75, 75 and over.");

export const InsiderScoreFactorSchema = z
  .object({
    id: z.string().regex(/^[A-Z][0-9]$/),
    group: z.enum(INSIDER_SIGNAL_GROUPS).nullable(),
    label: z.string(),
    value: z
      .number()
      .min(0)
      .nullable()
      .describe(
        "The signal's value; null when unmeasured, which scores nothing.",
      ),
    weight: z
      .number()
      .min(0)
      .describe(
        "The factor's weight out of 100; control factors weigh half on a young subnet.",
      ),
    low: z
      .number()
      .describe("The anchor at or below which the factor scores 0."),
    high: z
      .number()
      .describe("The anchor at or above which the factor scores 1."),
    points: z
      .number()
      .min(0)
      .max(1)
      .nullable()
      .describe(
        "The value interpolated between the anchors; null when unmeasured.",
      ),
  })
  .strict()
  .describe("One scored signal of the method.");

export const SubnetInsiderScoreArtifactSchema = z
  .object({
    schema_version: z.int(),
    netuid: z.int().min(0),
    method: z.literal("insider-v1"),
    observed_block: z.int().min(0).nullable(),
    captured_at: z.string().nullable(),
    subnet_age_days: z.int().min(0).nullable(),
    young: z
      .boolean()
      .nullable()
      .describe("True under 60 days, when the control factors weigh half."),
    score: z
      .number()
      .min(0)
      .max(100)
      .nullable()
      .describe(
        "The weight-averaged points of the measured factors times 100; null when withheld.",
      ),
    band: InsiderScoreBandSchema,
    coverage: z
      .number()
      .min(0)
      .max(1)
      .nullable()
      .describe("The share of the method's weight that is measured."),
    withheld_reason: z.string().nullable(),
    factors: z.array(InsiderScoreFactorSchema),
    cannot_see: z.array(z.string()),
  })
  .strict()
  .describe(
    "A subnet's insider score under method insider-v1, with every factor behind it.",
  );
