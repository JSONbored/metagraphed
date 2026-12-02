// GET /api/v1/gamma/spends. The gamma each hotkey has spent at each service
// on each subnet, in total: SubtensorModule.GammaSpent as the state store
// holds it (state.gamma_spent), at the block the gamma capture last observed
// it whole. Each spend itself is a GammaSpent event, served by an account's
// events route (?kind=GammaSpent). Before the capture has observed the map
// this route serves the schema-stable decline: null counts, an empty list.
import { z } from "zod";

const amountText = (what: string) =>
  z
    .string()
    .describe(
      `${what} -- gamma in u64 atomic units (10^9 to the US dollar) as a decimal string.`,
    );

export const GammaSpendSchema = z
  .object({
    netuid: z.int().min(0).max(65535),
    service: z
      .string()
      .describe("The service the gamma was spent at: its hotkey (ss58)."),
    hotkey: z
      .string()
      .describe(
        "The hotkey (ss58) whose gamma deposit on this subnet the spends came from.",
      ),
    amount: amountText("The total spent by this hotkey at this service"),
    since_block: z
      .int()
      .min(0)
      .describe(
        "The capture block this total was first observed at, so its newest spend is at or before it.",
      ),
  })
  .strict()
  .describe("One hotkey's total gamma spent at one service on one subnet.");

export const GammaSpendsArtifactSchema = z
  .object({
    schema_version: z.int(),
    observed_block: z
      .int()
      .min(0)
      .nullable()
      .describe(
        "The block the gamma capture last read GammaSpent whole at. Null before its first capture.",
      ),
    captured_at: z.string().nullable(),
    spend_count: z
      .int()
      .min(0)
      .nullable()
      .describe(
        "How many (subnet, service, hotkey) totals the chain holds, all of them, even past the answer's row cap. Null before the first capture; after it, 0 is a measurement.",
      ),
    total_amount: z
      .string()
      .nullable()
      .describe(
        "Every total summed: all the gamma ever spent, exact, as a decimal string (it may exceed u64). Null before the first capture.",
      ),
    spends: z
      .array(GammaSpendSchema)
      .describe("The totals, largest first, at most 1,024."),
  })
  .strict()
  .describe(
    "The chain's gamma spend totals (SubtensorModule.GammaSpent): what each hotkey has spent at each service on each subnet. Empty with null counts until the gamma capture has observed the map. Mirrors GET /api/v1/gamma/spends.",
  );
