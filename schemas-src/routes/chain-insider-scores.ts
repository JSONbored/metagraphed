// GET /api/v1/chain/insider-scores: every subnet's insider score on the
// newest day the daily lane wrote, the highest first. Modeled from
// src/insider-daily.ts's buildChainInsiderScores().
import { z } from "zod";
import { UnavailableDegradedSchema } from "./event-stream-honesty.ts";
import {
  INSIDER_SCORE_METHOD,
  InsiderScoreBandSchema,
  InsiderScoreNoticesSchema,
} from "./subnet-insider-score.ts";

export const ChainInsiderScoreEntrySchema = z
  .object({
    rank: z
      .int()
      .min(1)
      .nullable()
      .describe(
        "Position among the scored subnets, 1 the highest; null when the score is withheld.",
      ),
    netuid: z.int().min(1).max(65535),
    observed_block: z.int().min(0),
    subnet_age_days: z.int().min(0).nullable(),
    young: z.boolean(),
    score: z.number().min(0).max(100).nullable(),
    band: InsiderScoreBandSchema,
    coverage: z
      .number()
      .min(0)
      .max(1)
      .describe("The share of the method's weight measured."),
    notices: InsiderScoreNoticesSchema,
  })
  .strict();

export const ChainInsiderScoresArtifactSchema = z
  .object({
    schema_version: z.int(),
    method: z.literal(INSIDER_SCORE_METHOD),
    day: z
      .string()
      .nullable()
      .describe("The newest UTC day written; null before the first."),
    captured_at: z.iso.datetime().nullable(),
    subnet_count: z
      .int()
      .min(0)
      .nullable()
      .describe("Subnets written that day; null on a decline."),
    scored_count: z
      .int()
      .min(0)
      .nullable()
      .describe("Subnets whose score is not withheld; null on a decline."),
    subnets: z.array(ChainInsiderScoreEntrySchema),
    degraded: UnavailableDegradedSchema.optional(),
  })
  .strict()
  .describe(
    "Every subnet's insider score on the newest day written, replayed under the current method.",
  );
export type ChainInsiderScoresArtifact = z.infer<
  typeof ChainInsiderScoresArtifactSchema
>;
