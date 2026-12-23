// The bounds of a watchlist read, apart from src/watch-changes.ts so the
// published schemas and the alert validator can name them without its reads.

export const WATCH_CHANGE_LIMIT = 50;
export const WATCH_CHANGE_MAX = 100;
/** The most subnets one read or alert names. */
export const WATCH_NETUIDS_MAX = 64;
/** The longest range, days: large movements are read from the event index. */
export const WATCH_RANGE_DAYS_MAX = 7;
export const DEFAULT_MIN_FLOW_TAO = 100;
export const DEFAULT_MIN_MOVE_TAO = 100;
export const DEFAULT_MIN_CHANGE_PCT = 10;
/** A lower floor would list every ordinary stake. */
export const MIN_MOVE_TAO_FLOOR = 10;
