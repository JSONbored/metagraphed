import { z } from "zod";

// Only fixed labels may leave the request. The server verifies tool_name
// against the running registry before reporting it.
export const FeedbackInputSchema = z
  .object({
    feedback_type: z
      .enum([
        "helpful",
        "incorrect",
        "incomplete",
        "missing_capability",
        "discovery",
        "performance",
      ])
      .describe("Outcome observed by the caller.")
      .meta({ examples: ["incomplete"] }),
    task_completed: z
      .boolean()
      .describe("Whether the user accomplished the task.")
      .meta({ examples: [false] }),
    tool_name: z
      .string()
      .regex(/^[a-z][a-z0-9_]{0,127}$/)
      .optional()
      .describe("Exact registered tool name, when applicable.")
      .meta({ examples: ["get_subnet"] }),
    summary: z
      .enum([
        "no_results",
        "wrong_tool",
        "stale_data",
        "missing_data",
        "slow_response",
        "invalid_arguments",
        "resolved",
      ])
      .optional()
      .describe("Optional structured reason. Omit any private details.")
      .meta({ examples: ["missing_data"] }),
  })
  .strict();
export type FeedbackInput = z.infer<typeof FeedbackInputSchema>;
export const FeedbackOutputSchema = z
  .object({ acknowledged: z.boolean() })
  .strict();
