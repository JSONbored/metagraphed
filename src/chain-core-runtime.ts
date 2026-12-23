// The runtime spec-version timeline, read from the chain core's blocks (ADR
// 0029 phase 1), where the native application binds them.
//
// A spec version only ever rises: the runtime refuses a code upgrade whose
// spec version is not greater than the running one. So over the range the
// core holds whole, every transition is found by bisection, starting from the
// range's two ends and splitting each interval whose ends disagree at its
// midpoint block. Each probe is one primary-key read, so a timeline of about
// 150 upgrades over ten million blocks costs a few thousand index reads in one
// statement, never a scan of every block.
//
// An interval with no block strictly inside it (the next block after its lower
// end is its upper end) is a transition: its upper end is the first block the
// core holds on the newer version. Every read is a LATERAL probe under a
// LIMIT, so the planner has no join it could answer with a scan. Inside the covered
// range the core holds every block, so that is the block after
// the upgrade's own, which the older version executed.
//
// The coverage is chain.coverage's blocks run, never the newest or oldest row:
// a timeline that starts after genesis is not complete, whatever its gaps say.

import { chainCoreNetwork, chainViewsStore } from "./chain-core-read.ts";
import { DEFAULT_CHAIN_NETWORK, type ChainNetworkId } from "./chain-network.ts";
import {
  buildRuntimeVersionHistory,
  type RuntimeVersionHistory,
} from "./runtime-versions.ts";

/**
 * (network): one row per spec version the covered range holds, the earliest
 * block on it first, ascending; no rows when the core holds no blocks run.
 */
export const CHAIN_CORE_RUNTIME_TRANSITIONS_SQL = `WITH RECURSIVE net AS (SELECT ?::text AS id),
run AS (
  SELECT c.complete_from, c.complete_through FROM chain.coverage c, net
  WHERE c.network_id = net.id AND c.family = 'blocks'
),
ends AS (
  SELECT f.block_number AS lo_n, f.spec_version AS lo_v, l.block_number AS hi_n, l.spec_version AS hi_v
  FROM net, run,
  LATERAL (SELECT b.block_number, b.spec_version FROM chain.blocks b
    WHERE b.network_id = net.id AND b.block_number >= run.complete_from
    ORDER BY b.block_number LIMIT 1) f,
  LATERAL (SELECT b.block_number, b.spec_version FROM chain.blocks b
    WHERE b.network_id = net.id AND b.block_number <= run.complete_through
    ORDER BY b.block_number DESC LIMIT 1) l
),
iv (lo_n, lo_v, hi_n, hi_v) AS (
  SELECT lo_n, lo_v, hi_n, hi_v FROM ends WHERE lo_v <> hi_v
  UNION ALL
  SELECT s.lo_n, s.lo_v, s.hi_n, s.hi_v
  FROM iv, net,
  LATERAL (SELECT b.block_number AS m_n, b.spec_version AS m_v FROM chain.blocks b
    WHERE b.network_id = net.id AND b.block_number > iv.lo_n
      AND b.block_number >= (iv.lo_n + iv.hi_n) / 2
    ORDER BY b.block_number LIMIT 1) m,
  LATERAL (VALUES (iv.lo_n, iv.lo_v, m.m_n, m.m_v), (m.m_n, m.m_v, iv.hi_n, iv.hi_v))
    AS s (lo_n, lo_v, hi_n, hi_v)
  WHERE m.m_n < iv.hi_n AND s.lo_v <> s.hi_v
),
points AS (
  SELECT lo_v AS spec_version, lo_n AS block_number FROM ends
  UNION ALL
  SELECT iv.hi_v, iv.hi_n FROM iv, net,
  LATERAL (SELECT b.block_number FROM chain.blocks b
    WHERE b.network_id = net.id AND b.block_number > iv.lo_n
    ORDER BY b.block_number LIMIT 1) nx
  WHERE nx.block_number = iv.hi_n
)
SELECT p.spec_version, p.block_number,
  chain.epoch_ms(COALESCE(t.produced_at, t.observed_at)) AS observed_at
FROM points p, net,
LATERAL (SELECT b.produced_at, b.observed_at FROM chain.blocks b
  WHERE b.network_id = net.id AND b.block_number = p.block_number LIMIT 1) t
ORDER BY p.block_number`;

/**
 * GET /api/v1/runtime's timeline from the chain core, or null where the core
 * is not bound or cannot answer, so the caller keeps the source it had.
 */
export async function loadChainCoreRuntimeHistory(
  env: unknown,
  network: ChainNetworkId = DEFAULT_CHAIN_NETWORK,
): Promise<RuntimeVersionHistory | null> {
  const store = chainViewsStore(env);
  if (!store) return null;
  let rows: Record<string, unknown>[];
  try {
    rows = await store.query(CHAIN_CORE_RUNTIME_TRANSITIONS_SQL, [
      chainCoreNetwork(network),
    ]);
  } catch {
    return null;
  }
  if (rows.length === 0) return null;
  // Versions only rise, so the newest block's version is the last one found.
  const history = buildRuntimeVersionHistory(rows, rows[rows.length - 1]);
  return {
    ...history,
    // The certified block run and the bisection establish coverage. Long
    // periods on an unchanged runtime and skipped version numbers are valid.
    coverage_complete: history.coverage_from_block === 0,
    coverage_gaps: [],
  };
}
