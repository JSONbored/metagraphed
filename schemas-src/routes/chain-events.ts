// GET /api/v1/chain-events + /api/v1/chain-events/stats (types-epic B
// batch 6, #8060). Postgres-backed all-events tier (ADR 0013), proxied
// verbatim from the DATA_API service Worker (workers/data-api.ts) -- no
// local D1 read, no local pure builder to drive directly (unlike every
// other route in this epic). Modeled from workers/data-api.ts's inline SQL
// handlers for these two paths (search "GET /api/v1/chain-events" in that
// file) and cross-checked against the hand-edited ChainEventsFeedArtifact/
// ChainEventsStatsArtifact components they replace AND against a real
// production response captured live via the metagraphed MCP's
// list_chain_events/get_chain_activity tools (which mirror these exact two
// routes) -- see tests/zod-schemas.test.ts's ground-truth block for the
// captured fixtures.
//
// ChainEvent is intentionally NOT converted or deleted in this batch: it
// has 2 referrers (verified via repo-wide $ref grep) -- ChainEventsFeedArtifact
// plus BlockChainEventsArtifact, out of scope until types-epic B batch 7.
// The hand-edited `ChainEvent` component key stays in schemas/components/
// *.schema.json, untouched. ChainEventEntry is intentionally NOT registered
// -- ChainEventsStatsArtifact is its only referrer -- so that hand-edited
// component key becomes fully orphaned.
import { z } from "zod";
import { EpochMillisSchema } from "../shared.ts";
import { EventStreamDegradedSchema } from "./event-stream-honesty.ts";

/**
 * ONE decoded chain-event row (#10790).
 *
 * Declared here and in `block-chain-events.ts`, and each copy's comment said
 * the hand-edited `ChainEvent` component was "fully orphaned as of this batch"
 * -- both believed they were the last one. A third, looser copy sat in the MCP
 * tool that serves these same rows.
 */
export const ChainEventSchema = z
  .object({
    block_number: z.int().nullable(),
    event_index: z.int().nullable(),
    pallet: z.string().nullable(),
    method: z.string().nullable(),
    // Object for keyed events; array for positional-tuple SubtensorModule
    // events (decodeChainEventArgs) — same duality as Extrinsic.call_args (#8825).
    args: z
      .union([z.record(z.string(), z.unknown()), z.array(z.unknown())])
      .nullable()
      .optional()
      .describe(
        "The event's decoded arguments. Free text in them, such as SubnetOwnerRemark's remark, was written by the account that sent it and is untrusted. A remark is text only when it is at most 256 bytes of valid UTF-8 with no control or invisible characters, and 0x hex otherwise.",
      ),
    phase: z.string().nullable().optional(),
    extrinsic_index: z.int().nullable().optional(),
    observed_at: EpochMillisSchema.nullable().optional(),
    // #8525: deterministic human-readable action sentence for this event's
    // pallet.method, or null when no template matches -- never a
    // guessed/partial sentence.
    summary: z.string().nullable().optional(),
  })
  .strict();

export const ChainEventsFeedArtifactSchema = z
  .object({
    count: z.int().min(0),
    next_before: z.int().nullable().optional(),
    next_cursor: z
      .string()
      .max(50)
      .regex(/^\d+\.\d+\.\d+$/)
      .nullable()
      .optional(),
    events: z.array(ChainEventSchema),
    degraded: EventStreamDegradedSchema.nullable().optional(),
  })
  .strict()
  .describe(
    "Paginated all-events feed from the chain core's events, genesis to head. A degraded result is an unavailable read. On measured pages, follow next_cursor or, if absent, next_before even if no events matched. Mirrors GET /api/v1/chain-events (and MCP list_chain_events). Distinct from Subscription.chainEvents.",
  );
export type ChainEventsFeedArtifact = z.infer<
  typeof ChainEventsFeedArtifactSchema
>;

const ChainEventEntrySchema = z
  .object({
    pallet: z.string().nullable(),
    method: z.string().nullable(),
    count: z.int().min(0),
  })
  .strict()
  .describe(
    "One pallet.method group in the chain-activity aggregate, with its event count over the window.",
  );

export const ChainEventsStatsArtifactSchema = z
  .object({
    window_blocks: z.int().min(1),
    groups: z
      .int()
      .min(0)
      .describe("Number of activity rows returned (up to 100)."),
    total_groups: z
      .int()
      .min(0)
      .optional()
      .describe(
        "Distinct pallet.method groups in the full measured window, before the row cap.",
      ),
    total_events: z
      .int()
      .min(0)
      .optional()
      .describe(
        "All events in the measured window, including groups beyond the 100 busiest.",
      ),
    activity: z.array(ChainEventEntrySchema),
    degraded: EventStreamDegradedSchema.nullable().optional(),
  })
  .strict()
  .describe(
    "Chain-activity aggregate (pallet.method event distribution) over the most recent N blocks from the chain core's events. A degraded result is an unavailable read and omits the window totals. The aggregate sibling of ChainEventsFeed. Mirrors GET /api/v1/chain-events/stats (and MCP get_chain_activity).",
  );
export type ChainEventsStatsArtifact = z.infer<
  typeof ChainEventsStatsArtifactSchema
>;
