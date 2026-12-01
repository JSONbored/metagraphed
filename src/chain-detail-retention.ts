// The hot tier's deepest retained floor, in a leaf module: the chain-detail
// writer (src/chain-detail-neon-write.ts) reads it too, and importing the prune
// for one number would pull the prune's read path into the data role's bundle.

/**
 * `chain_detail_account_events` keeps ~30h, and it is the ONE table that does.
 *
 * ## Why this table answers a second question
 *
 * Every other table here exists to cover one gap: chain tip minus the decoded
 * seam, which an hourly decode lane holds to ~2h. This one is also the hot tier
 * for the ACCOUNT family, and that family asks something different -- "does this
 * store reach back past the projection's fold edge", the overlap
 * `loadAccountEventsAboveFloorHotTier` checks before it serves.
 *
 * The two questions have different answers because the fold edge moves in DAY
 * steps. `through` is the last COMPLETE day the producer folded, so the edge sits
 * up to 24h behind, plus the lane's hourly cadence -- ~25h at worst in normal
 * operation. A 6h floor cannot reach it, ever.
 *
 * MEASURED, not assumed. Live on 2026-08-17 the overlap was BROKEN by 6.8h:
 * `through` 2026-08-15 put the fold edge at 2026-08-16T00:00Z against a hot
 * floor of 06:51Z. The fast path was correct, safe, and never taken -- it had
 * held exactly once, right after the projection recovered with an unusual
 * `through`, which is a lucky sample rather than the steady state.
 *
 * ## Why only this table, and what it costs
 *
 * Measured live the same day: `chain_detail_account_events` plus its index is
 * 324 MiB over 5,175 blocks -- 64.1 KiB/block, a quarter of the four tables'
 * combined weight. Deepening it alone to 9,000 blocks costs ~451 MiB over the
 * 6h floor, and leaves `chain_events` (410 MiB) and `extrinsics` (220 MiB) --
 * the actual bulk -- exactly where they are. Deepening all four would have cost
 * roughly four times as much to fix one family's reads.
 *
 * ## Why 30h and not more
 *
 * ~5h of margin over the ~25h worst case, which absorbs a missed producer pass.
 * It does NOT absorb an outage -- the lane was dark for 33h on 2026-08-16 -- and
 * it deliberately does not try: past this, the overlap check fails and the
 * account routes fall back to the bounded lakehouse read, correct and slower,
 * while the container-lane watchdog pages within 6h. Sizing retention for an
 * outage is how a hot tier becomes the archive this one refuses to be.
 */
export const ACCOUNT_EVENTS_MIN_RETAINED_BLOCKS = 9_000;
