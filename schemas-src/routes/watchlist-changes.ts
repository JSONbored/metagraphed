// GET /api/v1/chain/watchlist-changes: what changed on a set of subnets over a
// range, in one list. Modeled from src/watch-changes.ts, which types itself
// from here.
//
// A SOURCE THAT COULD NOT BE READ IS NAMED. Every entry comes from one of five
// sources, and `sources` says for each whether it was read whole, so an empty
// list is "nothing changed" only where every source says `measured`.
import { z } from "zod";
import { WATCH_CHANGE_MAX } from "../../src/watch-change-limits.ts";

const block = z.int().min(0);
const at = z.iso.datetime();

export const WATCH_CHANGE_KINDS = [
  "registered",
  "reregistered",
  "deregistered",
  "owner_changed",
  "rebranded",
  "repository_changed",
  "identity_changed",
  "take_changed",
  "holder_moved",
  "net_flow",
  "liquidity_changed",
  "emission_changed",
] as const;

export const WATCH_CHANGE_SOURCES = [
  "registry",
  "stake_events",
  "validator_takes",
  "stake_flows",
  "daily_pools",
] as const;

export const WatchChangeFieldSchema = z
  .object({
    field: z
      .string()
      .describe("What changed, such as owner_coldkey, take or liquidity_tao."),
    before: z
      .string()
      .nullable()
      .describe("Null when unset, or not known, before the change."),
    after: z.string().nullable().describe("Null when removed."),
  })
  .strict()
  .describe("One value before and after. Numbers are decimal text.");

export const WatchChangeSchema = z
  .object({
    id: z
      .string()
      .describe(
        "Stable for the same change across reads and deliveries. Use it to ignore a repeat.",
      ),
    netuid: z.int().min(0).max(65535),
    registered_at_block: block
      .nullable()
      .describe(
        "The subnet registration the change belongs to. A reused netuid has another.",
      ),
    kind: z.enum(WATCH_CHANGE_KINDS),
    block: block.describe(
      "Where it happened, or the end of a measured period.",
    ),
    at: at.nullable(),
    evidence: z
      .enum(["exact", "first_observed", "measured"])
      .describe(
        "exact: this block. first_observed: seen changed by this block. measured: the difference between two readings.",
      ),
    first_observed_block: block.nullable(),
    from_block: block
      .nullable()
      .describe("The earlier reading of a measured change."),
    from_at: at.nullable(),
    account: z
      .string()
      .nullable()
      .describe("The account that moved stake, or the validator's hotkey."),
    counterparty: z
      .string()
      .nullable()
      .describe("The account that received transferred stake."),
    amount_tao: z
      .number()
      .nullable()
      .describe("Signed: positive into the subnet's stake."),
    change_pct: z
      .number()
      .nullable()
      .describe("Percent change of a measured value; null from 0."),
    changes: z.array(WatchChangeFieldSchema),
    source_url: z.string().describe("The explorer page of the evidence."),
  })
  .strict()
  .describe("One change on one watched subnet.");

export const WatchSourceSchema = z
  .object({
    source: z.enum(WATCH_CHANGE_SOURCES),
    status: z
      .enum(["measured", "partial", "unavailable"])
      .describe(
        "partial: read, but not for every subnet or the whole range. unavailable: not read, so its changes are unknown.",
      ),
    through: at
      .nullable()
      .describe("The newest instant the source covers; null when unavailable."),
    note: z.string().nullable().describe("What a partial read leaves out."),
  })
  .strict();

export const WatchKindCountSchema = z
  .object({ kind: z.enum(WATCH_CHANGE_KINDS), count: z.int().min(1) })
  .strict();

export const WatchlistChangesArtifactSchema = z
  .object({
    schema_version: z.int(),
    netuids: z.array(z.int().min(0).max(65535)),
    since: at,
    until: at.describe(
      "The resolved end. Repeat it with next_cursor so every page reads one range.",
    ),
    thresholds: z
      .object({
        min_flow_tao: z.number(),
        min_move_tao: z.number(),
        min_change_pct: z.number(),
      })
      .strict(),
    sources: z.array(WatchSourceSchema),
    total: z
      .int()
      .min(0)
      .nullable()
      .describe(
        "Matches in the sources that were read, before pagination. Null when none was.",
      ),
    by_kind: z.array(WatchKindCountSchema),
    entries: z.array(WatchChangeSchema),
    limit: z.int().min(1).max(WATCH_CHANGE_MAX),
    next_cursor: z.string().nullable(),
  })
  .strict()
  .describe(
    "What changed on a set of subnets, newest first: registrations, owners, names, repositories, validator take, large stake movements, net flow, liquidity and emission.",
  );
