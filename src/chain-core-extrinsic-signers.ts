// chain/signers' two leaderboards from one read of the window's extrinsics.
//
// The lane ranks the same per-signer totals twice, by transactions and by fees
// paid (chainSignersWindowSql in src/projection-lanes.ts), and each ranking
// read the whole window: over 5 s apiece for 30 days when the database is busy
// (2026-12-23). Here the totals are folded once, by the signer's id, and both
// rankings are taken from them. chain.extrinsic_signer_days (migration 0119)
// cannot answer instead: it holds who signed on a day and not how often, or
// what they paid.
//
// THE SAME ANSWER. The columns carry the lane's names and SQL types, in its
// two orders and to its limit. A total is its rao summed exactly and read as
// TAO once, where the lane's statement sums each row's TAO as a float: the two
// agree to the float's last place or better, as in
// src/chain-core-extrinsic-days.ts, and signers whose exact totals are equal
// are ordered by address, never by a rounding difference.
// tests/chain-core-extrinsic-medians.test.ts holds both against one fixture.
import { chainCoreExtrinsicWindow } from "./chain-core-extrinsic-days.ts";
import type { ChainNetworkId } from "./chain-network.ts";

type Row = Record<string, unknown>;

/** (network, window's first block, limit, limit): every signer in either
 * leaderboard, with its place in each. */
const SIGNERS_SQL =
  "WITH s AS MATERIALIZED (SELECT x.signer, count(*) AS tx_count, " +
  "sum(COALESCE(x.fee_rao, 0)) AS fee_rao, sum(COALESCE(x.tip_rao, 0)) AS tip_rao, " +
  "max(x.block_number) AS last_tx_block FROM chain.extrinsics x " +
  "WHERE x.network_id = ? AND x.block_number >= ? AND x.signer IS NOT NULL GROUP BY x.signer), " +
  "r AS (SELECT a.ss58 AS signer, s.tx_count, s.fee_rao, s.tip_rao, s.last_tx_block, " +
  "row_number() OVER (ORDER BY s.tx_count DESC, a.ss58) AS by_count, " +
  "row_number() OVER (ORDER BY s.fee_rao DESC, a.ss58) AS by_fee " +
  "FROM s JOIN chain.accounts a ON a.account = s.signer) " +
  "SELECT signer, tx_count, fee_rao::float8 / 1e9 AS total_fee_tao, " +
  "tip_rao::float8 / 1e9 AS total_tip_tao, last_tx_block, by_count, by_fee " +
  "FROM r WHERE by_count <= ? OR by_fee <= ?";

/** Both leaderboards, by the sort each serves. */
interface ChainCoreExtrinsicSigners {
  tx_count: Row[];
  total_fee_tao: Row[];
}

/** A window's leaderboards at `limit`, or null where the rows must answer. */
export async function loadChainCoreExtrinsicSigners(
  env: unknown,
  network: ChainNetworkId,
  cutoff: number,
  limit: number,
): Promise<ChainCoreExtrinsicSigners | null> {
  try {
    const window = await chainCoreExtrinsicWindow(env, network, cutoff);
    if (!window) return null;
    const { store, core, first } = window;
    const rows = await store.query<Row>(SIGNERS_SQL, [
      core,
      first,
      limit,
      limit,
    ]);
    const board = (place: "by_count" | "by_fee") =>
      rows
        .filter((row) => Number(row[place]) <= limit)
        .sort((a, b) => Number(a[place]) - Number(b[place]))
        .map(({ by_count: _count, by_fee: _fee, ...row }) => row);
    return { tx_count: board("by_count"), total_fee_tao: board("by_fee") };
  } catch {
    return null;
  }
}
