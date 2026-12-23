// MCP tool `get_account_performance`. Mirrors GET
// /api/v1/accounts/{ss58}/performance; the output schema is the route's own.
import { z } from "zod";
import { ss58Schema } from "./shared.ts";
import { AccountPerformanceArtifactSchema } from "../routes/account-performance.ts";
import {
  DEFAULT_PERFORMANCE_WINDOW,
  PERFORMANCE_WINDOWS,
} from "../../src/route-limits.ts";

export const GetAccountPerformanceInputSchema = z
  .object({
    ss58: ss58Schema(),
    window: z
      .enum(PERFORMANCE_WINDOWS as [string, ...string[]])
      .optional()
      .describe("UTC days before today to measure from.")
      .meta({
        default: DEFAULT_PERFORMANCE_WINDOW,
        examples: [DEFAULT_PERFORMANCE_WINDOW],
      }),
  })
  .strict();

export const GetAccountPerformanceOutputSchema =
  AccountPerformanceArtifactSchema;
