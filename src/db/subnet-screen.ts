// The subnet screen's chain reads (src/subnet-screen.ts): each current
// registration from the state schema, and its pool samples, hourly trades and
// TAO/USD marks from the market schema. Every statement is bounded by the
// number of subnets and the days of the window, never by the chain's age.
import { TAO_USD_MAX_AGE_MS } from "../alpha-usd.ts";
import { RETURN_WINDOW_DAYS } from "../delegation-returns.ts";
import { heldRead } from "../held-read.ts";
import { encodeAccountId32 } from "../ss58.ts";
import type {
  ScreenConcentration,
  ScreenRead,
  ScreenSample,
  ScreenSubnet,
  SubnetScreenStore,
} from "../subnet-screen.ts";
import { readDelegationReturns } from "./alpha-pool-performance.ts";

interface Reader {
  query<T>(text: string, values?: unknown[]): Promise<T[]>;
}

const DAY_BLOCKS = 7200;
// The parentheses matter: AT TIME ZONE binds tighter than arithmetic.
const iso = (value: string) =>
  `to_char((${value}) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;

/** The active registrations, each with its owner's share of the newest
 * metagraph's emission. The owner changes stay within the registration. */
const SUBNETS = `
SELECT s.netuid, s.registered_at_block::integer,
  encode(s.owner_coldkey, 'hex') AS owner_coldkey, s.token_symbol AS symbol,
  h.recorded_from::integer, h.owner_changes,
  e.metagraph_block::integer, e.uid_emission::text, e.owner_emission::text
FROM subnets s
CROSS JOIN LATERAL (
  SELECT min(valid_from) AS recorded_from,
    json_agg(valid_from ORDER BY valid_from) FILTER (WHERE owner_coldkey <> previous) AS owner_changes
  FROM (SELECT valid_from, owner_coldkey, lag(owner_coldkey) OVER (ORDER BY valid_from) AS previous
    FROM subnets WHERE netuid = s.netuid AND registered_at_block = s.registered_at_block) r
) h
LEFT JOIN LATERAL (
  SELECT max(m.block_number) AS metagraph_block,
    sum(m.emission[n.uid + 1]) AS uid_emission,
    sum(m.emission[n.uid + 1]) FILTER (WHERE n.coldkey = s.owner_coldkey) AS owner_emission
  FROM metagraph_current m
  JOIN neuron_registrations n ON n.netuid = m.netuid AND n.valid_to IS NULL
  WHERE m.netuid = s.netuid AND m.block_number >= s.registered_at_block
) e ON true
WHERE s.valid_to IS NULL AND s.netuid > 0
  AND EXISTS (SELECT 1 FROM observations WHERE family = 'subnets')
ORDER BY s.netuid`;

/** How the permitted voting weight was spread at the newest epoch and at the
 * window's start, over the validators permitted at each. An older epoch is read
 * only from where the neuron history is whole, and one without permits or
 * stakes is not an epoch without validators. */
const CONCENTRATION = `
SELECT s.netuid, d.days_ago, v.validators, v.hhi, v.top_share
FROM subnets s
CROSS JOIN LATERAL (
  SELECT block_time FROM metagraph_epochs WHERE netuid = s.netuid
  ORDER BY block_time DESC LIMIT 1
) a
CROSS JOIN unnest(?::integer[]) AS d(days_ago)
CROSS JOIN LATERAL (
  SELECT epoch_block, validator_permit, total_stake FROM metagraph_epochs
  WHERE netuid = s.netuid
    AND block_time >= (SELECT served_time FROM neuron_history_start)
    AND validator_permit IS NOT NULL AND total_stake IS NOT NULL
    AND block_time BETWEEN a.block_time - d.days_ago * interval '24 hours' - interval '8 hours'
      AND a.block_time - d.days_ago * interval '24 hours'
  ORDER BY block_time DESC, block_number DESC LIMIT 1
) e
CROSS JOIN LATERAL (
  SELECT count(*)::integer AS validators,
    sum(u.stake::float8 * u.stake) / nullif(sum(u.stake::float8) ^ 2, 0) AS hhi,
    max(u.stake::float8) / nullif(sum(u.stake::float8), 0) AS top_share
  FROM unnest(e.validator_permit, e.total_stake) AS u(permit, stake) WHERE u.permit
) v
WHERE s.valid_to IS NULL AND s.netuid > 0 AND e.epoch_block >= s.registered_at_block`;

const TIP = `
SELECT block_number::integer AS observed_block, ${iso("observed_at")} AS observed_at
FROM pool_samples ORDER BY block_number DESC LIMIT 1`;

// The registrations come from the other schema's reader, so each statement
// takes them as rows. A sample below a registration's own block belongs to
// the netuid's earlier subnet and is never read. A target may be missed by at
// most two hours.
const TARGETS = `jsonb_to_recordset(?::jsonb) AS t(netuid integer, registered_at_block bigint)`;
const sampleAt = (columns: string) => `SELECT ${columns} FROM pool_samples
  WHERE netuid = t.netuid
    AND block_number BETWEEN greatest(t.registered_at_block, ?::bigint - d.days_ago * ${DAY_BLOCKS} - 600)
      AND ?::bigint - d.days_ago * ${DAY_BLOCKS}
  ORDER BY block_number DESC LIMIT 1`;

const AMOUNTS = [
  "price",
  "tao_in",
  "alpha_in",
  "alpha_out",
  "volume",
  "alpha_burned",
  "alpha_recycled",
  "owner_cut_accrued",
  "tao_in_emission",
  "excess_tao",
  "alpha_out_emission",
  "miner_burned",
  "balancer_quote",
] as const;

const SAMPLES = `
SELECT t.netuid, d.days_ago, p.block_number::integer, ${iso("p.observed_at")} AS observed_at,
  ${AMOUNTS.map((column) => `p.${column}::text`).join(", ")}, p.fee_rate
FROM ${TARGETS}
CROSS JOIN unnest(?::integer[]) AS d(days_ago)
CROSS JOIN LATERAL (${sampleAt("*")}) p`;

const PRICES = `
SELECT t.netuid, json_agg(json_build_array(d.days_ago, p.price::text)) AS marks
FROM ${TARGETS}
CROSS JOIN unnest(?::integer[]) AS d(days_ago)
CROSS JOIN LATERAL (${sampleAt("price")}) p
GROUP BY t.netuid`;

const USD = `
SELECT d.days_ago, u.usd_per_tao::text
FROM unnest(?::integer[]) AS d(days_ago)
CROSS JOIN LATERAL (SELECT ?::timestamptz - d.days_ago * interval '24 hours' AS at) t
LEFT JOIN LATERAL (
  SELECT observed_at, usd_per_tao FROM tao_usd WHERE observed_at <= t.at
  ORDER BY observed_at DESC, eth_block DESC LIMIT 1
) u ON u.observed_at >= t.at - ?::double precision * interval '1 millisecond'`;

/** The window's whole hours, and whether the equal period before is held. */
const FLOW = `
SELECT ${iso("until_time - ?::integer * interval '24 hours'")} AS "from",
  ${iso("until_time")} AS until,
  from_time <= until_time - ?::integer * interval '48 hours' AS prior
FROM coverage WHERE family = 'candles'
  AND from_time <= until_time - ?::integer * interval '24 hours'`;

const FLOWS = `
SELECT netuid,
  coalesce(sum(buy_tao - sell_tao) FILTER (WHERE bucket >= ?::timestamptz), 0)::text AS net,
  coalesce(sum(buy_tao - sell_tao) FILTER (WHERE bucket < ?::timestamptz), 0)::text AS prior
FROM candles
WHERE netuid > 0 AND bucket < ?::timestamptz
  AND bucket >= ?::timestamptz - ?::integer * interval '24 hours'
GROUP BY netuid`;

const ss58 = (hex: string) =>
  encodeAccountId32(Uint8Array.from(Buffer.from(hex, "hex"))) as string;

/** Every subnet's inputs. The answer is the same for every filter, sort and
 * page of a window, so one read serves them for a minute. */
const HELD_MS = 60_000;

export function createSubnetScreenStore(
  state: Reader,
  market: Reader,
  now: () => number = Date.now,
): SubnetScreenStore {
  async function load(days: number): Promise<ScreenRead | null> {
    const starts = [0, ...Object.values(RETURN_WINDOW_DAYS)];
    const [subnets, concentration, [tip], [flow], delegation] =
      await Promise.all([
        state.query<ScreenSubnet>(SUBNETS),
        state.query<ScreenConcentration>(CONCENTRATION, [[0, days]]),
        market.query<{ observed_block: number; observed_at: string }>(TIP),
        market.query<NonNullable<ScreenRead["flow"]>>(FLOW, [days, days, days]),
        readDelegationReturns(state, market, {
          netuid: null,
          hotkey: null,
          days: starts,
        }),
      ]);
    if (!tip || subnets.length === 0) return null;
    const { observed_block, observed_at } = tip;
    const targets = JSON.stringify(
      subnets.map(({ netuid, registered_at_block }) => ({
        netuid,
        registered_at_block,
      })),
    );
    const daily = [
      ...new Set([...Array.from({ length: days + 1 }, (_, i) => i), ...starts]),
    ];
    const [samples, prices, usd, flows] = await Promise.all([
      market.query<ScreenSample>(SAMPLES, [
        targets,
        [0, days],
        observed_block,
        observed_block,
      ]),
      market.query<ScreenRead["prices"][number]>(PRICES, [
        targets,
        daily,
        observed_block,
        observed_block,
      ]),
      market.query<ScreenRead["usd"][number]>(USD, [
        [0, days],
        observed_at,
        TAO_USD_MAX_AGE_MS,
      ]),
      flow
        ? market.query<ScreenRead["flows"][number]>(FLOWS, [
            flow.from,
            flow.from,
            flow.until,
            flow.from,
            days,
          ])
        : [],
    ]);
    return {
      observed_block,
      observed_at,
      subnets: subnets.map((row) => ({
        ...row,
        owner_coldkey: ss58(row.owner_coldkey),
      })),
      concentration,
      samples,
      prices,
      usd,
      flow: flow ?? null,
      flows,
      delegation,
    };
  }

  return Object.freeze({ read: heldRead(load, HELD_MS, now) });
}
