// GET /api/v1/subnets/{netuid}/insider-score/history: one subnet's insider
// score by UTC day. Modeled from src/insider-daily.ts's
// buildInsiderScoreHistory().
//
// Each day stores the measured signal values, never a score; the score is
// replayed from them under the current method on every read, and the values
// ride on each point so a caller can weight them differently.
import { z } from "zod";
import { ObservedHistoryWindowFields } from "../shared.ts";
import { UnavailableDegradedSchema } from "./event-stream-honesty.ts";
import {
  INSIDER_SCORE_METHOD,
  InsiderScoreBandSchema,
  InsiderScoreNoticesSchema,
} from "./subnet-insider-score.ts";

export const InsiderScoreHistoryPointSchema = z
  .object({
    day: z.string(),
    observed_block: z
      .int()
      .min(0)
      .describe("The newest epoch the day's signals were read at."),
    repeats_previous_observation: z
      .boolean()
      .describe(
        "True when the day carries the previous day's block: not an independent reading, so an unchanged score may simply not have been re-measured.",
      ),
    captured_at: z.iso.datetime().nullable(),
    subnet_age_days: z.int().min(0).nullable(),
    young: z
      .boolean()
      .describe("True under 60 days, when the control factors weigh half."),
    score: z
      .number()
      .min(0)
      .max(100)
      .nullable()
      .describe(
        "The day's signals scored under the current method; null when under 70% of its weight was measured.",
      ),
    band: InsiderScoreBandSchema,
    coverage: z
      .number()
      .min(0)
      .max(1)
      .describe("The share of the method's weight measured that day."),
    notices: InsiderScoreNoticesSchema,
    values: z
      .record(z.string(), z.number().nullable())
      .describe(
        "Each signal's measured value that day by id, null when unmeasured.",
      ),
  })
  .strict();

export const SubnetInsiderScoreHistoryArtifactSchema = z
  .object({
    schema_version: z.int(),
    netuid: z.int().min(0).max(65535),
    method: z.literal(INSIDER_SCORE_METHOD),
    window: z.string().nullable(),
    point_count: z
      .int()
      .min(0)
      .nullable()
      .describe("Days returned, one per UTC day the lane wrote."),
    distinct_observations: z
      .int()
      .min(0)
      .nullable()
      .describe(
        "Distinct observed blocks among the points: the denominator for any claim that the score moved.",
      ),
    oldest_day: z.string().nullable(),
    newest_day: z.string().nullable(),
    ...ObservedHistoryWindowFields,
    points: z.array(InsiderScoreHistoryPointSchema),
    degraded: UnavailableDegradedSchema.optional(),
  })
  .strict()
  .describe(
    "A subnet's insider score by day, replayed from each day's measured signals under the current method.",
  );
export type SubnetInsiderScoreHistoryArtifact = z.infer<
  typeof SubnetInsiderScoreHistoryArtifactSchema
>;
