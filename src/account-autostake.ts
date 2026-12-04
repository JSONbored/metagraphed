// The account-autostake serving builder -- shared by the REST handler, the
// GraphQL resolver and the MCP tool, so the three surfaces cannot drift. Pure
// and exported for tests; the loader resolves the store (the native seam in
// account-autostake-store.ts) and the ingested AutoStakeAdded events, and
// hands both in.
//
// THE DECLINE IS NULL, NEVER ZERO. Before the producer has read the autostake
// maps, a destination count of 0 would claim a measured account that set
// none, so the counts read null with empty lists instead. The history is its
// own decline: null when the event store is unbound or failed, an empty list
// over its stated coverage otherwise.
import { formatAccountEvent, type AccountEvent } from "./account-events.ts";
import {
  selectedAutostakeStore,
  type AutostakeRead,
} from "./account-autostake-store.ts";
import {
  accountEventsHotFloorMs,
  loadAccountBasketClaimEventsHotTier,
} from "./chain-core-detail.ts";

type Row = Record<string, unknown>;

/** The event the chain emits as it stakes a payout to a destination. */
export const AUTOSTAKE_EVENT_KINDS = ["AutoStakeAdded"] as const;
/** Newest-first page bound: a card, not a second paged feed --
 * /accounts/{ss58}/events?kind=AutoStakeAdded remains the paged surface. */
export const AUTOSTAKE_HISTORY_LIMIT = 100;

export interface AutostakeHistory {
  events: AccountEvent[];
  event_count: number;
  covered_since: string | null;
}

export function buildAccountAutostake(
  read: AutostakeRead | null,
  history: AutostakeHistory | null,
  ss58: string,
): Row {
  return {
    schema_version: 1,
    ss58,
    observed_block: read?.block_number ?? null,
    destination_count: read ? read.destinations.length : null,
    destinations: read?.destinations ?? [],
    incoming_count: read ? read.incoming.length : null,
    incoming: read?.incoming ?? [],
    history,
  };
}

/** This account's AutoStakeAdded events, newest first, or null when the
 * event store is unbound or the read failed. */
async function loadAutostakeHistory(
  env: unknown,
  ss58: string,
): Promise<AutostakeHistory | null> {
  const rows = await loadAccountBasketClaimEventsHotTier(
    env,
    ss58,
    AUTOSTAKE_EVENT_KINDS,
    AUTOSTAKE_HISTORY_LIMIT,
  );
  if (rows === null) return null;
  const events = rows
    .map((row) => formatAccountEvent(row))
    .filter((row): row is AccountEvent => row !== null);
  const floorMs = await accountEventsHotFloorMs(env);
  return {
    events,
    event_count: events.length,
    covered_since:
      floorMs === null || floorMs <= 0 ? null : new Date(floorMs).toISOString(),
  };
}

/**
 * The store's read and the history, independently: either declines alone.
 *
 * A failed store read is the same null as no store -- a caller cannot act
 * differently on the two, and an error body would turn a degraded tier into a
 * hard failure the sibling account routes never have.
 */
export async function loadAccountAutostake(
  env: unknown,
  ss58: string,
): Promise<{ read: AutostakeRead | null; history: AutostakeHistory | null }> {
  const store = selectedAutostakeStore(env);
  const [read, history] = await Promise.all([
    store
      ? store.read(ss58).catch((error: unknown) => {
          console.error("autostake store read failed:", error);
          return null;
        })
      : null,
    loadAutostakeHistory(env, ss58).catch((error: unknown) => {
      console.error("autostake history read failed:", error);
      return null;
    }),
  ]);
  return { read, history };
}
