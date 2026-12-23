// GET /api/v1/alerts/triggers/{id} (#4984 Part 1, documented by #9967).
//
// Proxied to the DATA_API service binding, which owns the auth (a per-trigger
// owner token) and the routing. No static file: the response is one caller's
// own trigger record.
//
// WHY THIS FILE EXISTS. The route has been served since alerts shipped and was
// absent from openapi.json until now, while `get_alert_trigger`'s own
// description named the path -- so we were telling agents to call an endpoint
// our published contract did not describe. The shape was already modelled, but
// on the MCP side; this makes the ROUTE the owner and the tool the importer,
// which is the direction #9796 settled on.
import { z } from "zod";
import { WATCH_CHANGE_KINDS } from "./watchlist-changes.ts";

const epochMs = z.int().describe("Epoch milliseconds.");

/** A computed metric held against a threshold when a chain event matches. */
const AlertThresholdConditionSchema = z
  .object({ metric: z.string(), operator: z.string(), threshold: z.number() })
  .strict();

/** Changes on a set of subnets, delivered as
 * GET /api/v1/chain/watchlist-changes lists them. */
const SubnetChangeConditionSchema = z
  .object({
    metric: z.literal("subnet_change"),
    netuids: z.array(z.int().min(0).max(65535)).min(1),
    kinds: z.array(z.enum(WATCH_CHANGE_KINDS)).nullable().optional(),
    min_flow_tao: z.number().optional(),
    min_move_tao: z.number().optional(),
    min_change_pct: z.number().optional(),
  })
  .strict();

const AlertConditionSchema = z.union([
  SubnetChangeConditionSchema,
  AlertThresholdConditionSchema,
]);

export const AlertTriggerArtifactSchema = z
  .object({
    id: z.string(),
    name: z.string().nullable().optional(),
    // Which stream the trigger watches, and the four ways it can narrow that
    // stream. All nullable: a trigger that sets none of them matches every
    // event on its table.
    table_filter: z.array(z.string()).nullable().optional(),
    netuid: z.int().min(0).max(65535).nullable().optional(),
    event_kind: z.string().nullable().optional(),
    account: z.string().nullable().optional(),
    min_amount_tao: z.number().nullable().optional(),
    condition: AlertConditionSchema.nullable().optional(),
    channel: z.string().optional(),
    destination: z.string().optional(),
    active: z.boolean(),
    created_at: epochMs.nullable().optional(),
    updated_at: epochMs.nullable().optional(),
    // null until the trigger has fired once -- distinct from a match_count of
    // 0, which a trigger created and immediately disabled would also show.
    last_matched_at: epochMs.nullable().optional(),
    match_count: z.int().optional(),
    owner_ss58: z
      .string()
      .nullable()
      .optional()
      .describe("The wallet address that created it, if one did."),
  })
  .strict();
export type AlertTriggerArtifact = z.infer<typeof AlertTriggerArtifactSchema>;
