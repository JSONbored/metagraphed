import { TAO_USD_MAX_AGE_MS } from "../alpha-usd.ts";
import type {
  PerformanceRead,
  PoolSample,
} from "../alpha-pool-performance.ts";

interface Reader {
  query<T>(text: string, values: unknown[]): Promise<T[]>;
}

// One bounded index seek per target. The eight-hour allowance covers
// subnets with six-hour epochs, but never reuses a day for a missing day.
// The generation comes from the same finalized census block. An absent
// key in that map reads as generation zero. An absent census is unknown.
const SAMPLES = `
WITH anchor AS (
  SELECT netuid, block_number, block_time, decode(?, 'hex') AS key
  FROM hotkey_alpha_epochs WHERE netuid = ? AND block_number = ?
), targets AS (
  SELECT a.*, days_ago, a.block_time - days_ago * interval '24 hours' AS target
  FROM anchor a CROSS JOIN generate_series(0, 90) days_ago
)
SELECT t.days_ago, e.block_number::integer, e.epoch_block::integer,
  to_char(e.block_time AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS captured_at,
  e.total_alpha[e.i]::text AS alpha, e.total_shares[e.i]::text AS shares,
  CASE WHEN c.block_number IS NOT NULL
    THEN coalesce(c."values"[array_position(c.accounts, t.key)], 0)::text
  END AS generation,
  s.registered_at_block::integer
FROM targets t
CROSS JOIN LATERAL (
  SELECT block_number, epoch_block, block_time, total_alpha, total_shares,
    array_position(hotkeys, t.key) AS i
  FROM hotkey_alpha_epochs
  WHERE netuid = t.netuid AND block_number <= t.block_number
    AND block_time BETWEEN t.target - interval '8 hours' AND t.target
  ORDER BY block_time DESC, block_number DESC LIMIT 1
) e
LEFT JOIN subnets s ON s.netuid = t.netuid AND s.valid_from <= t.block_number
  AND (s.valid_to IS NULL OR t.block_number < s.valid_to)
  AND t.block_number <= (SELECT block_number FROM observations WHERE family = 'subnets')
LEFT JOIN subnet_account_epochs c ON c.netuid = t.netuid AND c.block_number = e.block_number
  AND c.item = (SELECT id FROM hyperparams
    WHERE scope = 'storage' AND name = 'alpha_share_pool_epoch')
  AND c.block_number <= (SELECT block_number FROM observations WHERE family = 'account_subnets')
ORDER BY t.days_ago`;

// Keep both lookups on the market reader. In particular never hop over a
// failed quorum to reach an older, more convenient price. Apply freshness
// after selecting each latest mark, so missing data cannot cause a scan.
const MARKS = `
SELECT t.days_ago, p.block_number::integer AS spot_block,
  to_char(p.observed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS spot_at,
  p.price::text AS rao_per_alpha, u.eth_block::integer,
  to_char(u.observed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS usd_at,
  u.usd_per_tao::text
FROM jsonb_to_recordset(?::jsonb) AS t(days_ago integer, block_number bigint, captured_at timestamptz)
LEFT JOIN LATERAL (
  SELECT block_number, observed_at, price FROM pool_samples
  WHERE netuid = ? AND block_number <= t.block_number
  ORDER BY block_number DESC LIMIT 1
) p ON p.observed_at BETWEEN t.captured_at - interval '2 hours' AND t.captured_at
  AND p.block_number >= ?
LEFT JOIN LATERAL (
  SELECT eth_block, observed_at, usd_per_tao FROM tao_usd
  WHERE observed_at <= t.captured_at
  ORDER BY observed_at DESC, eth_block DESC LIMIT 1
) u ON u.observed_at >= t.captured_at - ?::double precision * interval '1 millisecond'
ORDER BY t.days_ago`;

type Mark = Pick<
  PoolSample,
  | "spot_block"
  | "spot_at"
  | "rao_per_alpha"
  | "eth_block"
  | "usd_at"
  | "usd_per_tao"
>;

type Sample = Omit<PoolSample, keyof Mark> & {
  registered_at_block: number | null;
};

export async function readPoolPerformance(
  state: Reader,
  market: Reader,
  netuid: number,
  hex: string,
  block: number,
): Promise<PerformanceRead | null> {
  try {
    const rows = await state.query<Sample>(SAMPLES, [hex, netuid, block]);
    if (rows[0]?.block_number !== block) return null;
    const { registered_at_block } = rows[0];
    const marks = await market.query<Mark>(MARKS, [
      JSON.stringify(rows),
      netuid,
      registered_at_block,
      TAO_USD_MAX_AGE_MS,
    ]);
    return {
      registered_at_block,
      samples: rows.map(({ registered_at_block: _, ...row }, i) => ({
        ...row,
        ...marks[i]!,
      })),
    };
  } catch (error) {
    console.error("Alpha pool performance read failed", error);
    return null;
  }
}
