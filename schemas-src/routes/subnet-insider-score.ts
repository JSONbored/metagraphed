// GET /api/v1/subnets/{netuid}/insider-score: a weighting of the measured
// insider signals into one score per subnet, with every factor's measured
// value. Modeled from src/insider-score.ts's builder.
//
// The weighting is the deployment's and is not published: no answer carries a
// weight, a cut-off, where a band starts, or how much of the weight was
// measured.
//
// `score` is NULLABLE, each reason stated in `withheld_reason`: the signals
// are not observed yet (the decline, with an empty factor list), too few of
// them are measured, or the deployment holds no method.
import { z } from "zod";
import { INSIDER_SIGNAL_GROUPS } from "./subnet-insider-signals.ts";

/** The method in force, shared with the history and the chain ranking. */
export const InsiderScoreMethodNameSchema = z
  .string()
  .nullable()
  .describe(
    "The name of the scoring method, which is not published; null when the deployment holds none, and then every score is withheld.",
  );

/** Facts stated beside the band, shared with the history and the ranking. */
export const InsiderScoreNoticesSchema = z
  .array(z.string())
  .describe(
    "Measured facts to read with the band, whatever it is: one miner account, or accounts sharing one first funder, holding 90% or more of the miner incentive (D4), and a group that registered after entry was eased holding 90% or more of it since (D6). Empty when neither holds.",
  );

/** The score's band, shared with the history and the chain ranking. */
export const InsiderScoreBandSchema = z
  .enum(["low", "moderate", "elevated", "high"])
  .nullable()
  .describe(
    "Where the score falls, from low to high. The bands are the method's and are not published.",
  );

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
        "The signal's measured value; null when unmeasured, and then left out of the score.",
      ),
    detail: z
      .string()
      .nullable()
      .describe(
        "The measured facts behind the value in one sentence, where the signal states them; else null.",
      ),
  })
  .strict()
  .describe("One scored signal of the method.");

export const SubnetInsiderScoreArtifactSchema = z
  .object({
    schema_version: z.int(),
    netuid: z.int().min(0),
    method: InsiderScoreMethodNameSchema,
    observed_block: z.int().min(0).nullable(),
    captured_at: z.string().nullable(),
    subnet_age_days: z.int().min(0).nullable(),
    young: z
      .boolean()
      .nullable()
      .describe(
        "True for a new subnet: a new owner holds most of any new subnet, so its control signals count for less.",
      ),
    score: z
      .number()
      .min(0)
      .max(100)
      .nullable()
      .describe(
        "The measured factors weighted into one number; null when withheld.",
      ),
    band: InsiderScoreBandSchema,
    withheld_reason: z.string().nullable(),
    notices: InsiderScoreNoticesSchema,
    factors: z.array(InsiderScoreFactorSchema),
    cannot_see: z.array(z.string()),
  })
  .strict()
  .describe(
    "A subnet's insider score, with the measured value of every factor behind it.",
  );
