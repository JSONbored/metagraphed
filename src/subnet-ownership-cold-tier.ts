// Ownership cards combine the native event projection with verified owner observations.
// The explicit query reader below is used by the portable projection producer;
// request paths cannot fall back to the retired R2 SQL service.
import { readStateArchiveRows } from "./state-archive-read.ts";
import { buildAccountEntities } from "./entity-labels.ts";
import {
  buildSubnetOwnershipHistory,
  OWNERSHIP_CHANGE_EVENT_METHOD,
} from "./subnet-ownership-history.ts";
import { safeBlockNumber } from "./history-readers.ts";
import type {
  HistoryReadEnv,
  HistoricalQueryReader,
} from "./history-readers.ts";
import {
  chainTable,
  type ChainNetworkId,
  DEFAULT_CHAIN_NETWORK,
} from "./chain-network.ts";
import { loadOwnershipArtifact } from "./subnet-ownership-artifact.ts";
import type { ArtifactStoreEnv } from "./projection-store.ts";
import { readStore } from "./read-store.ts";
import { selectedSubnetStateStore } from "./subnet-state-store.ts";
import type { SubnetOwnershipHistory } from "../generated/db/types.ts";
import {
  OWNERSHIP_DEGRADED_EVENTS_FROM_FLOOR,
  type EventStreamDegraded,
} from "./uncurated-event-streams.ts";

/** The ordinary producer and request readers share the same artifact bindings. */
type OwnershipReadEnv = HistoryReadEnv & ArtifactStoreEnv;

/** Kept identical to the Postgres tier's SELECT list so both tiers hand the
 * formatter the same shape. */
const OWNERSHIP_EVENT_COLUMNS =
  "block_number, pallet, method, args, observed_at";

/**
 * Every SubnetOwnerChanged event, oldest first, with `args` restored to the
 * parsed shape postgres.js would have delivered -- or null when the lakehouse
 * cannot answer FAITHFULLY.
 *
 * Unfiltered on purpose, and shared by both readers below. Neither predicate
 * a caller might want is expressible here: the raw args store hex pubkeys
 * (so an address equality is a JS-side filter on BOTH tiers), and the args
 * column is an opaque JSON string in Iceberg (so the netuid equality
 * data-api writes as a JSONB match has no SQL form here either). Both
 * predicate values below are module constants, never caller input -- the only
 * reason string interpolation is tolerable without a guard.
 *
 * The whole stream is small enough for that to be the right trade: automatic
 * ownership transfers are rare chain-wide events, not a feed.
 *
 * `fromMs` bounds the stream to the events a windowed source holds whole (the
 * chain core refuses an unbounded read until it holds every block from
 * genesis). It is a checked integer, never caller input; an unusable one
 * declines rather than silently reading the whole table.
 */
export async function fetchOwnershipChangeRows(
  env: (HistoryReadEnv & ArtifactStoreEnv) | null | undefined,
  network: ChainNetworkId | undefined,
  query: HistoricalQueryReader,
  fromMs?: number,
): Promise<Record<string, unknown>[] | null> {
  if (fromMs !== undefined && (!Number.isSafeInteger(fromMs) || fromMs < 0))
    return null;
  const window = fromMs === undefined ? "" : ` AND observed_at >= ${fromMs}`;
  const rows = await query(
    env,
    `SELECT ${OWNERSHIP_EVENT_COLUMNS} FROM ${chainTable("chain_events", network)}` +
      ` WHERE pallet = 'SubtensorModule' AND method = '${OWNERSHIP_CHANGE_EVENT_METHOD}'` +
      `${window} ORDER BY block_number ASC`,
  );
  return restoreOwnershipArgs(rows);
}

/** Preserve the producer's parsed argument shape for every native reader,
 * the chain core's kind read (src/chain-core-ownership.ts) among them. */
export function restoreOwnershipArgs(rows: Record<string, unknown>[] | null) {
  if (rows === null) return null;

  // postgres.js hands JSONB back parsed; the lakehouse stores `args` as a
  // JSON string (Iceberg has no JSON type). Restore the driver shape before
  // the shared decode path sees the rows -- decodeChainEventArgs does not
  // parse strings, and handing it one would silently drop the row from the
  // answer (a wrong answer, not a degraded one). A cell that cannot be
  // restored faithfully declines the whole read for the same reason.
  const restored: Record<string, unknown>[] = [];
  for (const row of rows) {
    if (typeof row.args !== "string") {
      restored.push(row);
      continue;
    }
    try {
      restored.push({ ...row, args: JSON.parse(row.args) });
    } catch {
      return null;
    }
  }
  return restored;
}

/** Only a published native projection can establish an empty event stream.
 * `eventsFrom` is where that stream starts, null when it is read from genesis. */
async function loadOwnershipChangeRows(
  env: OwnershipReadEnv | null | undefined,
  network?: ChainNetworkId,
): Promise<{
  rows: Record<string, unknown>[];
  eventsFrom: string | null;
} | null> {
  const artifact = await loadOwnershipArtifact(
    env,
    network ?? DEFAULT_CHAIN_NETWORK,
  );
  const rows = restoreOwnershipArgs(artifact?.rows ?? null);
  return rows === null ? null : { rows, eventsFrom: artifact!.eventsFrom };
}

/**
 * The marker an answer carries when its event stream starts at a floor rather
 * than at genesis, or null when it reaches genesis. What the answer holds is
 * measured; it says how far back the event half reaches.
 */
export function ownershipEventsFloor(
  eventsFrom: string | null,
  before: string,
): EventStreamDegraded | null {
  return eventsFrom === null
    ? null
    : {
        reason: OWNERSHIP_DEGRADED_EVENTS_FROM_FLOOR,
        detail: `SubnetOwnerChanged events are read from ${eventsFrom}; ${before}`,
      };
}

/**
 * GET /api/v1/accounts/{coldkey}/entities -- one address's subnet-ownership
 * ties. The coldkey filter happens in buildAccountEntities, in JS after
 * decoding, exactly as it does on the Postgres tier, so the address never
 * reaches the string-built query and needs no literal guard here.
 *
 * Returns null when the lakehouse cannot answer, so the caller keeps its
 * schema-stable empty-ties fallback.
 */
export async function loadAccountEntitiesColdTier(
  env: OwnershipReadEnv | null | undefined,
  coldkey: string,
): Promise<
  | (ReturnType<typeof buildAccountEntities> & {
      degraded?: EventStreamDegraded;
    })
  | null
> {
  const stream = await loadOwnershipChangeRows(env);
  if (stream === null) return null;
  // entities (the community-label artifact join) is [] on this tier exactly
  // as it is on data-api's -- the handler joins labels on afterward.
  const entities = buildAccountEntities(coldkey, {
    entities: [],
    ownershipRows: stream.rows,
  });
  const degraded = ownershipEventsFloor(
    stream.eventsFrom,
    "a transfer before then is not listed",
  );
  return degraded ? { ...entities, degraded } : entities;
}

/**
 * GET /api/v1/subnets/{netuid}/ownership-history -- the same SubnetOwnerChanged
 * stream, narrowed to one subnet. `filterByNetuid` moves data-api's JSONB
 * predicate into the shared formatter (see buildSubnetOwnershipHistory's own
 * note for why it lives there and not here): identical row set, one decode of
 * `args`, and no second decoder for the same facts.
 *
 * Returns null when the lakehouse cannot answer, so the caller keeps its
 * schema-stable empty-list fallback. An unusable netuid declines rather than
 * echoing a nonsense value back into the payload.
 */
export async function loadSubnetOwnershipHistoryColdTier(
  env: OwnershipReadEnv | null | undefined,
  netuid: unknown,
): Promise<ReturnType<typeof buildSubnetOwnershipHistory> | null> {
  const subnet = safeBlockNumber(netuid);
  if (subnet === null) return null;
  const [stream, observations] = await Promise.all([
    loadOwnershipChangeRows(env),
    loadSubnetOwnerObservations(env, subnet),
  ]);
  if (stream === null || observations === null) return null;
  const history = buildSubnetOwnershipHistory(stream.rows, subnet, {
    filterByNetuid: true,
    observations,
  });
  const degraded = ownershipEventsFloor(
    stream.eventsFrom,
    "a transfer the chain announced before then is listed only where an " +
      "owner observation recorded it",
  );
  return degraded ? { ...history, degraded } : history;
}

/** The owner ledger's read, oldest first: the poller's own storage reads of
 * `SubtensorModule.SubnetOwner`, one row per owner a subnet has had since it
 * was first read. */
const OWNER_OBSERVATIONS_SQL =
  "SELECT owner_coldkey, captured_at FROM subnet_ownership_history " +
  "WHERE netuid = ? ORDER BY captured_at ASC";

/**
 * Owner changes observed by the poller, ordered by their original capture.
 *
 * The state schema first, once the producer has observed its subnets (ADR
 * 0029 phase 2): state.subnets keeps each subnet's owner keys as validity
 * ranges, so its ledger is one row per owner from the block it was first
 * seen, closed by the newest pass's sighting of the current one. A state
 * read that throws declines, like every other leg.
 *
 * Until then the published state archive, which carries the app ledger's
 * whole history; a broken archive declines. Where none is published, the
 * application's own store, where the poller's subnet-ownership lane writes
 * the ledger. A store that is bound but cannot answer declines, and with
 * neither there is nothing to read.
 */
export async function loadSubnetOwnerObservations(
  env: (HistoryReadEnv & ArtifactStoreEnv) | null | undefined,
  netuid: number,
): Promise<Record<string, unknown>[] | null> {
  const n = safeBlockNumber(netuid);
  if (n === null) return null;
  let held: Record<string, unknown>[] | null | undefined;
  try {
    held = await selectedSubnetStateStore(env)?.ownerObservations(n);
  } catch {
    return null;
  }
  if (held) return held;
  const archive = await readStateArchiveRows(env, "subnet_ownership_history");
  if (archive === null) return null;
  if (archive !== undefined)
    return archive
      .filter((row) => Number(row.netuid) === n)
      .sort((a, b) => Number(a.captured_at) - Number(b.captured_at))
      .map(({ owner_coldkey, captured_at }) => ({
        owner_coldkey,
        captured_at,
      }));
  let db: ReturnType<typeof readStore>;
  try {
    db = readStore(env, ["subnet_ownership_history"]);
  } catch {
    return null;
  }
  if (!db) return null;
  try {
    return (
      await db.query<
        Pick<SubnetOwnershipHistory, "owner_coldkey" | "captured_at">
      >(OWNER_OBSERVATIONS_SQL, [n])
    ).map(({ owner_coldkey, captured_at }) => ({
      owner_coldkey,
      captured_at: Number(captured_at),
    }));
  } catch {
    return null;
  }
}
