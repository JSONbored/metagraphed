// The ONE composer for /api/v1/subnets/{netuid}/events. REST, MCP and GraphQL
// all reach the payload through this module and none of them decides the tier
// order itself.
//
// WHY A COMPOSER AND NOT THREE CASCADES. #9212 added the lakehouse leg to the
// REST handler alone. account_events was never registered on the Postgres tier
// and METAGRAPH_ACCOUNT_EVENTS_SOURCE is retired, so tryDataApiTier declines
// unconditionally and the other two surfaces fell straight to the empty
// builder: GET /api/v1/subnets/1/events served real rows off
// chain.account_events (441,963,747 rows, genesis to head) while
// get_subnet_events and GraphQL's subnet_events both reported event_count 0 for
// the same netuid in the same second -- with no error and no degraded marker.
//
// Same shape src/subnet-ownership-answer.ts and src/rpc-usage-answer.ts already
// fixed for their routes; tests/subnet-ownership-surface-parity.test.ts states
// the rule they established -- a surface may not own the cascade, because
// "which store answers, and what an absence means" is one decision, not three.
//
// THE TIER PROBE STAYS WITH THE SURFACE. tryDataApiTier needs a Request and
// each surface has a different one (REST forwards the caller's, MCP and GraphQL
// synthesize theirs), so the surface probes and hands the RESULT here. This
// module owns everything after it -- the part that drifted.
//
// ORDER IS LOAD-BEARING: the cold read is awaited only after the tier declines,
// because it scans the largest table in the lakehouse.

import { loadSubnetEventsColdTier } from "./events-cold-tier.ts";
import type { HistoryReadEnv } from "./history-readers.ts";
import type { StoreEnv } from "./read-store.ts";
import type { ArtifactEnv } from "../workers/storage.ts";
import {
  SubnetEventsReadSchema,
  type SubnetEventsRead,
} from "../schemas-src/routes/subnet-events.ts";

/** One env, forwarded to both legs: the Neon store and the lakehouse. */
type ComposerEnv = HistoryReadEnv & StoreEnv & ArtifactEnv;

type Row = Record<string, unknown>;

export interface AnswerSubnetEventsQuery {
  limit: number;
  offset: number;
  cursor?: unknown;
  kind?: unknown;
  blockStart?: unknown;
  blockEnd?: unknown;
}

export interface AnswerSubnetEventsOptions {
  coldTier?: typeof loadSubnetEventsColdTier;
}

/**
 * One subnet's chain-event page from whichever store can answer.
 *
 * `tierResult` is the surface's own tryDataApiTier outcome: a payload when the
 * tier answered, null when it declined or is retired.
 *
 * Never returns null -- the schema-stable empty feed is the documented floor
 * once every store has declined, applied HERE so all three surfaces reach it by
 * the same route rather than each inventing it.
 */
export async function answerSubnetEvents(
  env: ComposerEnv | null | undefined,
  netuid: number,
  tierResult: Row | null | undefined,
  query: AnswerSubnetEventsQuery,
  { coldTier = loadSubnetEventsColdTier }: AnswerSubnetEventsOptions = {},
): Promise<SubnetEventsRead> {
  return (
    // PARSED, not asserted. A tier whose body does not parse has not answered
    // this question, which is exactly what the `??` cascade already means --
    // and read-tolerantly, so one absent key cannot make a tier's whole answer
    // vanish and publish "this subnet has no events" (#11339).
    feed(tierResult) ??
    feed(
      await coldTier(env, netuid, {
        limit: query.limit,
        offset: query.offset,
        cursor: query.cursor ?? null,
        kind: query.kind ?? null,
        blockStart: query.blockStart ?? null,
        blockEnd: query.blockEnd ?? null,
      }),
    ) ??
      // The empty feed, spelled out. `buildSubnetEvents` types its rows as
      // `Record<string, unknown>` -- honestly, since it formats whatever it is
      // given -- so its return is not provably this shape, and casting it back
      // was the other half of the round trip this removes.
      {
        schema_version: 1,
        netuid,
        event_count: 0,
        limit: query.limit,
        offset: query.offset,
        next_cursor: null,
        events: [],
        degraded: { reason: "unavailable" },
      }
  );
}

/** A tier's answer, parsed into the feed it claims to be -- or null. */
function feed(value: unknown): SubnetEventsRead | null {
  const parsed = SubnetEventsReadSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}
