// The chain-detail sync POST's per-client speed bump (#9208), taken in
// workers/data-api.ts AFTER the route's secret has been checked.
//
// The poller's backfill fills one bucket by itself, so the lanes that follow
// the head and re-post held blocks were refused behind it (2026-12-03: 7 and 15
// in 7 hours; nothing lost, each waits and retries). An authenticated POST that
// names one of those lanes in CHAIN_DETAIL_LANE_HEADER spends that lane's
// bucket. Every other POST spends the base bucket at its full limit: the
// backfill's, an unknown lane's, and every unauthenticated one, since the
// header is read only once the secret has matched and an unverified claim
// selects no budget.
//
// Every POST also spends one per-client total, so the lanes split a fixed
// ceiling instead of adding to it: a leaked secret naming every lane reaches
// the total and no further. The total is the backfill's 300 plus 60 for the
// lanes, several times what the follower (one POST per two blocks) and the
// re-post lane's handful a minute send.
export const CHAIN_DETAIL_LANE_HEADER = "x-chain-detail-lane";
export const CHAIN_DETAIL_SYNC_BUCKET = "chain-detail-sync";
export const CHAIN_DETAIL_SYNC_TOTAL_BUCKET = "chain-detail-sync-total";
/** Each bucket's ceiling: INTERNAL_SYNC_RATE_LIMITER's native policy. */
export const CHAIN_DETAIL_SYNC_BUCKET_RATE_LIMIT = {
  limit: 300,
  windowSeconds: 60,
};
/** The per-client total: CHAIN_DETAIL_SYNC_RATE_LIMITER's native policy. */
export const CHAIN_DETAIL_SYNC_TOTAL_RATE_LIMIT = {
  limit: 360,
  windowSeconds: 60,
};
const LANE_BUCKETS: ReadonlyMap<string, string> = new Map([
  ["follow", "chain-detail-follow"],
  ["repost", "chain-detail-repost"],
]);

/** The bucket a chain-detail POST spends: an authenticated caller's named
 * lane's, or the base bucket. */
export function chainDetailSyncBucket(
  request: Request,
  authenticated: boolean,
): string {
  const lane = authenticated
    ? request.headers.get(CHAIN_DETAIL_LANE_HEADER)?.trim()
    : undefined;
  return LANE_BUCKETS.get(lane ?? "") ?? CHAIN_DETAIL_SYNC_BUCKET;
}
