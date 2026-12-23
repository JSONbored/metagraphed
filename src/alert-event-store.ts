// The account-event alerts' seam: how far the account events are held whole,
// and the rows a set of alerts asks for. Its PostgreSQL implementation is
// src/db/state-alert-events.ts.

/** What one alert filters on; at least one field is set. */
export interface AlertEventFilter {
  kind: string | null;
  netuid: number | null;
  account: string | null;
  minAmountTao: number | null;
}

export interface AlertEventReach {
  /** Every block of [low, high] is stored whole. A run of blocks written past
   * a gap moves `low` above it (mergeCoverage, src/chain-core-pg.ts). */
  low: number;
  high: number;
  /** The oldest held block produced at or after the instant asked for. */
  fresh: number | null;
}

export interface AlertEventRow {
  block: number;
  event: number;
  extrinsic: number | null;
  ms: number;
  pallet: string;
  kind: string;
  hotkey: string | null;
  coldkey: string | null;
  netuid: number | null;
  tao: number | null;
  alpha: number | null;
}

export interface AlertEventRange {
  from: number;
  to: number;
  /** Continue after this event of block `from`. */
  after?: number;
}

export interface AlertEventStore {
  reach(sinceMs: number): Promise<AlertEventReach | null>;
  /** The rows any filter matches, oldest first and at most `limit`. */
  events(
    range: AlertEventRange,
    filters: readonly AlertEventFilter[],
    limit: number,
  ): Promise<AlertEventRow[]>;
}

export function selectedAlertEventStore(env: unknown): AlertEventStore | null {
  const store =
    env && typeof env === "object"
      ? (env as Record<string, unknown>).ALERT_EVENT_STORE
      : undefined;
  return store && typeof (store as AlertEventStore).events === "function"
    ? (store as AlertEventStore)
    : null;
}
