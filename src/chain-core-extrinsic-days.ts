// The day-bucketed extrinsic projections' windows from the chain core's day
// rollups (migration 0119).
//
// chain/activity's extrinsic aggregate and distinct signers, and chain/fees'
// daily series, bucket a window's extrinsics by the UTC day of their block's
// time. Read through the lanes' derived extrinsics table
// (src/chain-core-projection.ts), that is every extrinsic of the window
// decompressed and joined to its block, and the 30-day statements ran 5.7 to
// 7.9 s on every lane tick (2026-12-04). chain.extrinsic_days keeps each
// day's counts and totals and chain.extrinsic_signer_days each day's signers,
// so a window is its whole days from there and its first, partial day (the
// window starts at its cutoff, mid-day) from the extrinsics of that day's
// blocks alone.
//
// THE SAME ANSWER. Each column carries the name and SQL type the lanes'
// statements return (day_index and every count bigint, the fee and tip
// totals float8), one row per day holding an extrinsic, and the day is the
// statements' own: chain.epoch_ms(COALESCE(produced_at, observed_at)) /
// 86400000. A fee or tip total is its rao summed exactly, then read as TAO
// once, where the rows sum each row's TAO as a float: the two agree to the
// float's last place or better. tests/chain-core-extrinsic-days.test.ts holds
// both against one fixture.
//
// It answers only where the chain core holds the window's extrinsics
// (chain.coverage), the writer's fill has folded every block of its whole
// days (the fill walks newest first), and no block observed in the window
// lacks a time of its own. Otherwise it returns null and the lanes read the
// rows as before.
import { chainCoreNetwork, chainViewsStore } from "./chain-core-read.ts";
import type { ChainNetworkId } from "./chain-network.ts";
import { wholeNumber } from "./chain-core-transfers.ts";

const DAY_MS = 86_400_000;

type Row = Record<string, unknown>;

/** The first block produced at or after a time (epoch ms), or one past the
 * newest block when none is: (network, ms, network). */
const FIRST_AT =
  "COALESCE((SELECT block_number FROM chain.blocks WHERE network_id = ? " +
  "AND produced_at >= to_timestamp(?::float8 / 1000) ORDER BY produced_at LIMIT 1), " +
  "(SELECT COALESCE(max(block_number) + 1, 0) FROM chain.blocks WHERE network_id = ?))";

/** (network, network, cutoff ms, network, network, first whole day's ms,
 * network, network, cutoff ms): the extrinsics' floor, the block the fill has
 * still to fold down from (NULL once done), the window's first block, the
 * first block of its first whole day, and whether a block with no time of
 * its own was observed in the window (`blocks_produced_at` holds the NULLs
 * together, so this reads only those). */
const WINDOW_SQL =
  "SELECT (SELECT complete_from FROM chain.coverage WHERE network_id = ? AND family = 'extrinsics') AS floor, " +
  "(SELECT pending_through FROM chain.extrinsic_day_fill f WHERE f.network_id = ? " +
  "AND f.pending_through >= f.first_block) AS pending, " +
  `${FIRST_AT} AS window_first, ${FIRST_AT} AS whole_first, ` +
  "EXISTS (SELECT FROM chain.blocks WHERE network_id = ? AND produced_at IS NULL " +
  "AND observed_at >= to_timestamp(?::float8 / 1000)) AS untimed";

/** (network, first whole day, first block, first whole day's first block,
 * network, same two blocks, network, cutoff ms, first whole day's ms): the
 * window's days, whole ones from the rollups and the partial first one from
 * its own blocks' extrinsics. */
const DAYS_SQL =
  "WITH whole AS (SELECT d.day::bigint AS day_index, d.extrinsics, d.successful, d.signed, " +
  "d.fee_rao, d.tip_rao, (SELECT count(*) FROM chain.extrinsic_signer_days s " +
  "WHERE s.network_id = d.network_id AND s.day = d.day) AS signers " +
  "FROM chain.extrinsic_days d WHERE d.network_id = ? AND d.day >= ?), " +
  "edge AS (SELECT chain.epoch_ms(COALESCE(b.produced_at, b.observed_at)) / 86400000 AS day_index, " +
  "count(*) AS extrinsics, count(*) FILTER (WHERE x.success) AS successful, " +
  "count(x.signer) AS signed, sum(COALESCE(x.fee_rao, 0)) AS fee_rao, " +
  "sum(COALESCE(x.tip_rao, 0)) AS tip_rao, count(DISTINCT x.signer) AS signers " +
  "FROM chain.extrinsics x JOIN chain.blocks b ON b.network_id = x.network_id " +
  "AND b.block_number = x.block_number AND b.block_number >= ? AND b.block_number < ? " +
  "WHERE x.network_id = ? AND x.block_number >= ? AND x.block_number < ? AND b.network_id = ? " +
  "AND chain.epoch_ms(COALESCE(b.produced_at, b.observed_at)) >= ? " +
  "AND chain.epoch_ms(COALESCE(b.produced_at, b.observed_at)) < ? GROUP BY 1) " +
  "SELECT day_index, extrinsics AS extrinsic_count, successful AS successful_extrinsics, " +
  "signed AS signed_extrinsic_count, fee_rao::float8 / 1e9 AS total_fee_tao, " +
  "tip_rao::float8 / 1e9 AS total_tip_tao, signers AS unique_signers " +
  "FROM (SELECT * FROM whole UNION ALL SELECT * FROM edge) w ORDER BY day_index";

/** One window's days, each with every column the three statements read:
 * day_index, extrinsic_count, successful_extrinsics, signed_extrinsic_count,
 * total_fee_tao, total_tip_tao and unique_signers. Null where the rollups
 * cannot answer it whole. */
export async function loadChainCoreExtrinsicDays(
  env: unknown,
  network: ChainNetworkId,
  cutoff: number,
): Promise<Row[] | null> {
  if (!Number.isSafeInteger(cutoff) || cutoff < 0) return null;
  const store = chainViewsStore(env);
  if (!store) return null;
  const core = chainCoreNetwork(network);
  // The first whole day: the cutoff's own when it falls at midnight, else
  // the next.
  const wholeDay = Math.ceil(cutoff / DAY_MS);
  const wholeMs = wholeDay * DAY_MS;
  try {
    const [window] = await store.query<{
      floor?: unknown;
      pending?: unknown;
      window_first?: unknown;
      whole_first?: unknown;
      untimed?: unknown;
    }>(WINDOW_SQL, [
      core,
      core,
      core,
      cutoff,
      core,
      core,
      wholeMs,
      core,
      core,
      cutoff,
    ]);
    // A block with no Timestamp.set of its own is dated by when it was read,
    // which places it by neither its number nor the block times this read
    // bounds the window by: the rows answer that window as they always have.
    if (window?.untimed !== false) return null;
    const floor = wholeNumber(window?.floor);
    const first = wholeNumber(window?.window_first);
    const whole = wholeNumber(window?.whole_first);
    if (floor === null || first === null || whole === null) return null;
    if (first < floor || whole < first) return null;
    if (window?.pending != null) {
      const pending = wholeNumber(window.pending);
      if (pending === null || pending >= whole) return null;
    }
    return await store.query<Row>(DAYS_SQL, [
      core,
      wholeDay,
      first,
      whole,
      core,
      first,
      whole,
      core,
      cutoff,
      wholeMs,
    ]);
  } catch {
    return null;
  }
}
