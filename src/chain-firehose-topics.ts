// The chain-firehose topic vocabulary, as a LEAF module.
//
// ## Why these two sets do not live in workers/chain-firehose-hub.ts
//
// They did, and `src/alert-triggers.ts` imported CHAIN_FIREHOSE_TABLES from
// there to validate a subscription's `table_filter`. That single constant
// import dragged the whole Durable Object into every bundle that touches
// alert-triggers -- and the hub imports `src/graphql.ts` for the subscription
// schema, which imports `src/mcp-server.ts`, which imports `workers/api.ts`.
//
// Measured 2026-08-10 (#10238): `metagraphed-data-api` therefore bundled the
// entire MCP server (697 KiB), all of GraphQL (388 KiB) and the main Worker
// (352 KiB) to check four strings, and its module init ran ~600 ms against
// Cloudflare's ~400 ms STARTUP CPU limit. Deploys failed with
// `code: 10021 Script startup exceeded CPU time limit` -- non-deterministically,
// because a Worker at the edge of that limit passes or fails with the load on
// the validating host. Cutting this edge and one other took data-api to
// 377 KiB gzip and ~220 ms.
//
// A VOCABULARY IS NOT AN IMPLEMENTATION. Four topic names have no reason to be
// reachable only through a WebSocket fan-out Durable Object; keeping them here
// means a validator can ask "is this a real topic" without importing a server.

/**
 * Every topic the firehose accepts -- the four decoded chain tables, in the
 * order every derivation publishes them.
 *
 * Matched the retired `notify_chain_firehose()` Postgres trigger (#9426) -- the
 * only four tables it ever fired `table:` for. `account_events` (#4984
 * prerequisite) carries netuid/hotkey/coldkey/amount_tao directly, unlike the
 * other three, because the alerter's trigger conditions need those columns
 * without a per-event round-trip.
 *
 * This tuple is the ONLY place the four names are written (#11045). The decode
 * lane's watermark list (`DECODE_TABLES`), the lakehouse type generator
 * (`DECODER_TABLES`), the GraphQL `ChainFirehoseTable` enum, and the published
 * `topics` query parameter on `GET /api/v1/chain/stream` -- which is where the
 * UI's `QUERY_PARAMETER_ENUMS` copy comes from -- all derive from it.
 */
export const CHAIN_FIREHOSE_TOPICS = [
  "blocks",
  "extrinsics",
  "chain_events",
  "account_events",
] as const;

export type ChainFirehoseTopic = (typeof CHAIN_FIREHOSE_TOPICS)[number];

/** The same vocabulary as a membership check, for validators. */
export const CHAIN_FIREHOSE_TABLES: ReadonlySet<string> = new Set(
  CHAIN_FIREHOSE_TOPICS,
);

/**
 * The subset that actually has a producer today.
 *
 * #9583: of the four topics above only `blocks` is published. The box-side relay
 * that fed all four died with Postgres (#9426), and the head poller that
 * replaced it (#204) publishes the blocks lane alone -- decoding the other three
 * needs runtime metadata, which is the Containers indexer's job (#209), and a
 * Worker faking them from undecoded bytes would serve wrong data.
 *
 * Alerts on account events do not change this: the evaluator reads them from
 * the database once a minute (src/alert-events.ts), so nothing is published to
 * a subscriber. PUBLISHING `account_events` HERE is a second decision: every
 * writer of the index would then need the new-block rules that file keeps, or
 * a refill would send old events to everyone listening.
 *
 * A topic filter is still ACCEPTED for all four, so a producer arriving later
 * does not require a client change. But a subscriber asking only for
 * unpublished topics gets a well-formed stream that never emits, which is
 * indistinguishable from a quiet chain -- so the hub says so once, at connect.
 */
export const CHAIN_FIREHOSE_PUBLISHED_TABLES: ReadonlySet<string> = new Set([
  "blocks",
] as const satisfies readonly ChainFirehoseTopic[]);
