// GET /api/v1/chain/transfers/daily: native-TAO transfers across the whole
// chain, one row per UTC day. Modeled from src/chain-core-transfer-days.ts's
// buildChainTransfersDaily().
//
// A row is a day the chain core holds whole: a covered day with no transfer
// is a measured zero row, and a day outside the core's coverage is left out,
// never filled with a zero. coverage_from_block and coverage_complete say
// where the measurement starts and whether it reached every requested day.
import { z } from "zod";
import { UnavailableDegradedSchema } from "./event-stream-honesty.ts";

export const ChainTransferDaySchema = z
  .object({
    date: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .describe("The UTC day, YYYY-MM-DD."),
    transfer_count: z
      .int()
      .min(0)
      .describe(
        "Transfer events in the day's blocks, every pallet's event named Transfer, as /chain/transfers counts them; 0 on a covered day with none.",
      ),
    volume_tao: z
      .number()
      .describe(
        "The day's transfer amounts summed in rao, then read as TAO (rao / 1e9) once. A transfer the account index holds no amount for adds nothing.",
      ),
    unique_senders: z
      .int()
      .min(0)
      .describe(
        "Distinct sending accounts that day; a transfer with no sender is counted in transfer_count and not here.",
      ),
    unique_receivers: z
      .int()
      .min(0)
      .describe(
        "Distinct receiving accounts that day; a transfer with no recipient is counted in transfer_count and not here.",
      ),
  })
  .strict()
  .describe(
    "One UTC day the chain core holds whole, and its native-TAO transfers.",
  );

export const ChainTransfersDailyArtifactSchema = z
  .object({
    schema_version: z.int().describe("The artifact's schema version."),
    days: z
      .int()
      .min(1)
      .describe(
        "Whole UTC days requested, ending yesterday: today is still being produced, so it is never a row.",
      ),
    first_day: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .describe("The first requested UTC day, YYYY-MM-DD."),
    last_day: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .describe("The last requested UTC day (yesterday), YYYY-MM-DD."),
    observed_at: z
      .string()
      .nullable()
      .describe(
        "The time of the newest block whose account events the chain core holds whole; null on a decline.",
      ),
    coverage_from_block: z
      .int()
      .min(0)
      .nullable()
      .describe(
        "The lowest block the transfer read can answer from: the account index's complete floor, raised above any block the transfer spans' fill has still to fold. A day is measured only when the block before its first lies at or above it (or the day starts at genesis). Null on a decline.",
      ),
    coverage_complete: z
      .boolean()
      .nullable()
      .describe(
        "True when every requested day is a row. False when the chain core's coverage does not reach the first requested day (or its head has not yet passed the last one), and the days it does not hold are omitted rather than zeroed. Null on a decline.",
      ),
    day_count: z
      .int()
      .min(0)
      .nullable()
      .describe(
        "Rows returned: the requested days the chain core holds whole. Null on a decline, never 0.",
      ),
    rows: z
      .array(ChainTransferDaySchema)
      .describe(
        "One row per covered UTC day, oldest first. A covered day with no transfers is a zero row; an uncovered day is absent.",
      ),
    degraded: UnavailableDegradedSchema.optional().describe(
      "Present only when no chain store is bound or its read failed: then rows is empty and every count null.",
    ),
  })
  .strict()
  .describe(
    "Native-TAO transfers across the whole chain per UTC day: transfer count, volume and distinct senders and receivers, from the chain core's transfer spans. Mirrors GET /api/v1/chain/transfers/daily.",
  );
export type ChainTransfersDailyArtifact = z.infer<
  typeof ChainTransfersDailyArtifactSchema
>;
export type ChainTransferDay = z.infer<typeof ChainTransferDaySchema>;
