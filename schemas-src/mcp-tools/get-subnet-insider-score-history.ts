// MCP tool `get_subnet_insider_score_history`. Mirrors GET
// /api/v1/subnets/{netuid}/insider-score/history; the output schema is the
// route's own.
import { z } from "zod";
import { netuidSchema } from "./shared.ts";
import { SubnetInsiderScoreHistoryArtifactSchema } from "../routes/subnet-insider-score-history.ts";
import {
  DEFAULT_INSIDER_SCORE_HISTORY_WINDOW,
  INSIDER_SCORE_HISTORY_WINDOWS,
} from "../../src/route-limits.ts";

export const GetSubnetInsiderScoreHistoryInputSchema = z
  .object({
    netuid: netuidSchema(),
    window: z
      .enum(INSIDER_SCORE_HISTORY_WINDOWS as [string, ...string[]])
      .optional()
      .describe("Trailing window of UTC days, ending today.")
      .meta({
        default: DEFAULT_INSIDER_SCORE_HISTORY_WINDOW,
        examples: [DEFAULT_INSIDER_SCORE_HISTORY_WINDOW],
      }),
  })
  .strict();

export const GetSubnetInsiderScoreHistoryOutputSchema =
  SubnetInsiderScoreHistoryArtifactSchema;
