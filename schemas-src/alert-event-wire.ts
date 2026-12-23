// What the alert evaluator and the data tier exchange about account-event
// alerts (src/alert-events.ts), and what the control store keeps between two
// reads.
import { z } from "zod";
import { AlertTriggerRowSchema } from "./internal-wire.ts";

/** How far the alerts have read, and how many messages each alert was given
 * this UTC day. */
export const AlertEventRecordSchema = z.object({
  through: z.number(),
  day: z.string(),
  sent: z.record(z.string(), z.number()),
});
export type AlertEventRecord = z.infer<typeof AlertEventRecordSchema>;

const AlertEventSchema = z.object({
  block_number: z.number(),
  event_index: z.number(),
  extrinsic_index: z.number().nullable(),
  observed_at: z.string(),
  pallet: z.string(),
  event_kind: z.string(),
  hotkey: z.string().nullable(),
  coldkey: z.string().nullable(),
  netuid: z.number().nullable(),
  amount_tao: z.number().nullable(),
  alpha_amount: z.number().nullable(),
});
export type AlertEvent = z.infer<typeof AlertEventSchema>;

const DueAccountEventsSchema = z.object({
  // Whole, not an id: the evaluator's own list is up to five minutes old, and
  // events claimed for an alert it did not know yet would be lost.
  trigger: AlertTriggerRowSchema,
  from_block: z.number(),
  to_block: z.number(),
  event_count: z.number(),
  /** False where one block held more matches than are counted. */
  count_exact: z.boolean(),
  /** The oldest of them, at most ALERT_EVENT_LIST_MAX. */
  events: z.array(AlertEventSchema),
  /** The alert's last message until the next UTC day. */
  last_today: z.boolean(),
});
export type DueAccountEvents = z.infer<typeof DueAccountEventsSchema>;

/** `POST /api/v1/internal/alert-triggers/events`: the claim. */
export const AlertEventsDueResponseSchema = z.object({
  due: z.array(
    DueAccountEventsSchema.extend({
      /** Its last delivery got no answer: it is sent after the others. */
      unanswered: z.boolean(),
    }),
  ),
});
