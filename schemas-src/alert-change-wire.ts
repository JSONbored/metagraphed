// What the alert evaluator and the data tier exchange about subnet-change
// alerts (src/alert-changes.ts), and what the control store keeps between two
// deliveries. Apart from internal-wire.ts, which the WebSocket balancer bundles
// and is deployed for.
import { z } from "zod";
import { WatchChangeSchema } from "./routes/watchlist-changes.ts";

/** Where one `subnet_change` trigger's deliveries have reached: the instant
 * its event sources were read to, the last whole UTC day judged (epoch ms),
 * and the ids already sent. */
export const AlertChangeCursorSchema = z.object({
  since: z.number(),
  day: z.number(),
  seen: z.array(z.string()),
});
export type AlertChangeCursor = z.infer<typeof AlertChangeCursorSchema>;

/** That cursor in the control store, with the one a delivery in progress will
 * move it to, and how often that delivery has failed. */
export const AlertChangeRecordSchema = z.object({
  cursor: AlertChangeCursorSchema,
  pending: AlertChangeCursorSchema.nullable(),
  attempts: z.number(),
});
export type AlertChangeRecord = z.infer<typeof AlertChangeRecordSchema>;

/** `GET /api/v1/internal/alert-triggers/changes`: what each trigger is owed. */
const DueSubnetChangesSchema = z.object({
  trigger_id: z.string(),
  since: z.string(),
  until: z.string(),
  change_count: z.number(),
  changes: z.array(WatchChangeSchema),
  // Time with changes that may not be listed: too old to read when the
  // evaluator came back, or holding more of them than one read returns.
  missed: z.object({ from: z.string(), to: z.string() }).nullable(),
});
export type DueSubnetChanges = z.infer<typeof DueSubnetChangesSchema>;
export const AlertChangesDueResponseSchema = z.object({
  due: z.array(DueSubnetChangesSchema),
});
