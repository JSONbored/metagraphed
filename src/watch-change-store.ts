// The watchlist seam: the stake movements, validator takes, net flows and
// daily pools of a set of subnets over a range. Its PostgreSQL implementation
// is src/db/state-watch-changes.ts, kept out of the routes' graph by this
// seam. Registrations, owners and identities come from the subnet state seam.

export interface WatchRange {
  netuids: readonly number[];
  sinceMs: number;
  untilMs: number;
  /** The smallest stake movement worth reading, whole TAO. */
  minMoveTao: number;
  /** Read only changes at a block, or only those between two readings. */
  only?: "events" | "measured";
}

export interface WatchMove {
  block: number;
  event: number;
  extrinsic: number | null;
  ms: number;
  kind: "StakeAdded" | "StakeRemoved";
  netuid: number;
  coldkey: string | null;
  tao: number;
  alpha: number | null;
}

export interface WatchTake {
  netuid: number;
  hotkey: string;
  block: number;
  ms: number | null;
  before: number;
  after: number;
}

export interface WatchFlow {
  netuid: number;
  net_tao: number;
  from_block: number;
  to_block: number;
}

/** One subnet's stored day: the reading nearest one end of the range. */
export interface WatchPoolDay {
  netuid: number;
  side: "from" | "to";
  block: number;
  ms: number;
  liquidity_tao: number;
  emission_tao: number | null;
}

export interface WatchChangeStore {
  /** Newest first and at most `limit`, with the newest indexed instant. Null
   * while the event index holds no whole range. */
  moves(
    range: WatchRange,
    limit: number,
  ): Promise<{ rows: WatchMove[]; through: number; from: number } | null>;
  /** Take changes of each subnet's permitted validators, newest first and at
   * most `limit`; null before the producer has observed them. */
  takes(
    range: WatchRange,
    limit: number,
  ): Promise<{ rows: WatchTake[]; through: number } | null>;
  /** Net stake flow over the range's whole hours; null without coverage. */
  flows(
    range: WatchRange,
  ): Promise<{ rows: WatchFlow[]; from: number; through: number } | null>;
  /** The daily pool reading at or before each end, at most a day older. */
  pools(range: WatchRange): Promise<WatchPoolDay[]>;
}

export function selectedWatchChangeStore(
  env: unknown,
): WatchChangeStore | null {
  const store =
    env && typeof env === "object"
      ? (env as Record<string, unknown>).WATCH_CHANGE_STORE
      : undefined;
  return store && typeof (store as WatchChangeStore).moves === "function"
    ? (store as WatchChangeStore)
    : null;
}
