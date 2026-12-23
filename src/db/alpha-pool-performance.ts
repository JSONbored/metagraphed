import { TAO_USD_MAX_AGE_MS } from "../alpha-usd.ts";
import type { PerformanceRead, PoolSample } from "../alpha-pool-performance.ts";
import type {
  DelegationQuery,
  DelegationRead,
  DelegationEpoch,
} from "../delegation-returns.ts";

interface Reader {
  query<T>(text: string, values: unknown[]): Promise<T[]>;
}

// One bounded index seek per target. It looks back eight hours, or as far as
// the subnet's last two epochs lie apart where that is more: a subnet whose
// epochs are a day apart has at most one near any target. Always less than a
// day, so no epoch stands for two days, and a missing day stays missing.
const REACH = `least(interval '24 hours', greatest(interval '8 hours',
    (h.epoch_block - (SELECT max(epoch_block) FROM hotkey_alpha_epochs
      WHERE netuid = h.netuid AND epoch_block < h.epoch_block)) * interval '12 seconds'))`;
const AT_TARGET = `FROM hotkey_alpha_epochs
  WHERE netuid = t.netuid AND block_number <= t.block_number
    AND block_time > t.target - t.reach AND block_time <= t.target
  ORDER BY block_time DESC, block_number DESC LIMIT 1`;

// A pool's generation counts its resets and only rises within a registration.
// The census of it is read by another lane, which can record an epoch at
// another block than the pools were read at. The same block settles it. So do
// a census before and one after that agree: nothing was reset between them.
// An absent key in the map reads as generation zero. Anything else is unknown.
const CENSUS = `FROM subnet_account_epochs
  WHERE item = (SELECT id FROM hyperparams
      WHERE scope = 'storage' AND name = 'alpha_share_pool_epoch')
    AND block_number <= (SELECT block_number FROM observations WHERE family = 'account_subnets')`;
const generations = (registered: string) => `LEFT JOIN LATERAL (
  SELECT block_number, accounts, "values" ${CENSUS}
    AND netuid = t.netuid AND block_number <= e.block_number
  ORDER BY block_number DESC LIMIT 1
) c ON true
LEFT JOIN LATERAL (
  SELECT block_number, accounts, "values" ${CENSUS}
    AND netuid = t.netuid AND block_number > e.block_number
    AND c.block_number < e.block_number AND c.block_number >= ${registered}
  ORDER BY block_number LIMIT 1
) n ON true`;
const generation = (key: string) => {
  const of = (census: string) =>
    `coalesce(${census}."values"[array_position(${census}.accounts, ${key})], 0)`;
  return `CASE WHEN c.block_number = e.block_number THEN ${of("c")}
    WHEN n.block_number IS NOT NULL AND ${of("c")} = ${of("n")} THEN ${of("c")} END::text`;
};

const SAMPLES = `
WITH anchor AS (
  SELECT netuid, block_number, block_time, decode(?, 'hex') AS key, ${REACH} AS reach
  FROM hotkey_alpha_epochs h WHERE netuid = ? AND block_number = ?
), targets AS (
  SELECT a.*, days_ago, a.block_time - days_ago * interval '24 hours' AS target
  FROM anchor a CROSS JOIN generate_series(0, 90) days_ago
)
SELECT t.days_ago, e.block_number::integer, e.epoch_block::integer,
  to_char(e.block_time AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS captured_at,
  e.total_alpha[e.i]::text AS alpha, e.total_shares[e.i]::text AS shares,
  ${generation("t.key")} AS generation,
  s.registered_at_block::integer, t.netuid
FROM targets t
CROSS JOIN LATERAL (
  SELECT block_number, epoch_block, block_time, total_alpha, total_shares,
    array_position(hotkeys, t.key) AS i ${AT_TARGET}
) e
LEFT JOIN subnets s ON s.netuid = t.netuid AND s.valid_from <= t.block_number
  AND (s.valid_to IS NULL OR t.block_number < s.valid_to)
  AND t.block_number <= (SELECT block_number FROM observations WHERE family = 'subnets')
${generations("s.registered_at_block")}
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
FROM jsonb_to_recordset(?::jsonb) AS t(netuid integer, registered_at_block bigint,
  days_ago integer, block_number bigint, captured_at timestamptz)
LEFT JOIN LATERAL (
  SELECT block_number, observed_at, price FROM pool_samples
  WHERE netuid = t.netuid AND block_number <= t.block_number
  ORDER BY block_number DESC LIMIT 1
) p ON p.observed_at BETWEEN t.captured_at - interval '2 hours' AND t.captured_at
  AND p.block_number >= t.registered_at_block
LEFT JOIN LATERAL (
  SELECT eth_block, observed_at, usd_per_tao FROM tao_usd
  WHERE observed_at <= t.captured_at
  ORDER BY observed_at DESC, eth_block DESC LIMIT 1
) u ON u.observed_at >= t.captured_at - ?::double precision * interval '1 millisecond'
ORDER BY t.netuid, t.days_ago`;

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
  netuid: number;
};

/** The spot and USD marks at or before each observation, in the rows' order
 * (netuid, days_ago). */
const readMarks = (market: Reader, rows: unknown[]) =>
  market.query<Mark>(MARKS, [JSON.stringify(rows), TAO_USD_MAX_AGE_MS]);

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
    const marks = await readMarks(market, rows);
    return {
      registered_at_block,
      samples: rows.map(
        ({ registered_at_block: _, netuid: _netuid, ...row }, i) => ({
          ...row,
          ...marks[i]!,
        }),
      ),
    };
  } catch (error) {
    console.error("Alpha pool performance read failed", error);
    return null;
  }
}

// Every current registration's newest epoch inside the last block that the
// pool, subnet and generation passes all completed and that its own census
// reaches, then one epoch row per target day. Each row's arrays are read whole, so the work is the number of
// subnets times the number of days, whatever the chain's age. A re-registered
// netuid whose first epoch has not been recorded has no row here. A hotkey
// alone reaches only the subnets where somebody holds its shares, so an
// address without a pool costs one index probe a subnet and reads no epoch.
const POOLS = `
WITH tip AS (
  SELECT min(block_number) AS block FROM observations
  WHERE family IN ('hotkey_alpha', 'subnets', 'account_subnets') HAVING count(*) = 3
), anchor AS (
  SELECT s.netuid, s.registered_at_block, e.block_number, e.block_time, e.reach
  FROM tip JOIN subnets s ON s.valid_from <= tip.block
    AND (s.valid_to IS NULL OR tip.block < s.valid_to)
  CROSS JOIN LATERAL (
    SELECT block_number, block_time, ${REACH} AS reach FROM hotkey_alpha_epochs h
    WHERE netuid = s.netuid AND block_number <= least(tip.block,
      (SELECT max(block_number) ${CENSUS} AND netuid = s.netuid))
    ORDER BY block_number DESC LIMIT 1
  ) e
  WHERE s.netuid > 0 AND e.block_number >= s.registered_at_block
    AND CASE WHEN ?::integer IS NOT NULL THEN s.netuid = ?
      WHEN ?::text IS NOT NULL THEN EXISTS (
        SELECT 1 FROM stake_shares h WHERE h.hotkey = decode(?, 'hex')
          AND h.netuid = s.netuid AND h.valid_to IS NULL)
      ELSE true END
), permits AS (
  SELECT a.netuid, array_agg(n.hotkey) AS hotkeys
  FROM anchor a
  JOIN metagraph_current m ON m.netuid = a.netuid AND m.block_number >= a.registered_at_block
  JOIN neuron_registrations n ON n.netuid = a.netuid AND n.valid_to IS NULL
    AND m.validator_permit[n.uid + 1]
  GROUP BY a.netuid
), targets AS (
  SELECT a.*, p.hotkeys AS permits, d.days_ago,
    CASE WHEN ?::text IS NULL THEN p.hotkeys ELSE ARRAY[decode(?, 'hex')] END AS keys,
    a.block_time - d.days_ago * interval '24 hours' AS target
  FROM anchor a LEFT JOIN permits p ON p.netuid = a.netuid
  CROSS JOIN unnest(?::integer[]) AS d(days_ago)
)
SELECT t.netuid, t.registered_at_block::integer, t.days_ago,
  e.block_number::integer, e.epoch_block::integer,
  to_char(e.block_time AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS captured_at,
  CASE WHEN t.days_ago = 0 THEN
    (SELECT json_agg(encode(k, 'hex')) FROM unnest(t.permits) AS k) END AS permits,
  (SELECT json_agg(json_build_array(encode(p.hotkey, 'hex'), p.alpha::text, p.shares::text,
      ${generation("p.hotkey")}))
    FROM unnest(e.hotkeys, e.total_alpha, e.total_shares) AS p(hotkey, alpha, shares)
    WHERE p.hotkey = ANY(t.keys)) AS pools
FROM targets t
CROSS JOIN LATERAL (
  SELECT block_number, epoch_block, block_time, hotkeys, total_alpha, total_shares ${AT_TARGET}
) e
${generations("t.registered_at_block")}
ORDER BY t.netuid, t.days_ago`;

type PoolEpoch = Omit<DelegationEpoch, keyof Mark>;

export async function readDelegationReturns(
  state: Reader,
  market: Reader,
  { netuid, hotkey, days }: DelegationQuery,
): Promise<DelegationRead> {
  const rows = await state.query<PoolEpoch>(POOLS, [
    netuid,
    netuid,
    hotkey,
    hotkey,
    hotkey,
    hotkey,
    days,
  ]);
  // Shares newer than the last epoch have no pool in it yet.
  const held = new Set(
    rows.filter((r) => r.days_ago === 0 && r.pools).map((r) => r.netuid),
  );
  const kept =
    hotkey !== null && netuid === null
      ? rows.filter((r) => held.has(r.netuid))
      : rows;
  const marks = await readMarks(
    market,
    kept.map(({ permits: _, pools: _pools, ...mark }) => mark),
  );
  return kept.map((row, i) => ({ ...row, ...marks[i]! }));
}
