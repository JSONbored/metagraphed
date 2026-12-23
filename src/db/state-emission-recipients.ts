// What a subnet's emission was paid to, epoch by epoch, from the state and
// market schemas, behind src/emission-recipients-store.ts.
//
// Every epoch of the window is read, not one a day. An epoch's miner slot
// divides over its mechanisms by their emission split and inside each by the
// UIDs' incentive; its validator slot divides by their dividends. A UID is
// resolved to the account that held it at that epoch, and to whether the
// owner's keys did, whose incentive the runtime withholds (src/burn-uids.ts).
// An epoch before the first captured split says nothing about its slots and
// is not read.
//
// The work is bounded by the window and EPOCH_CAP, through the (netuid,
// block_time) index, and one answer is shared by every caller for a minute.

import { TAO_USD_MAX_AGE_MS } from "../alpha-usd.ts";
import type {
  EmissionRecipientsRead,
  EmissionRecipientsStore,
  RecipientsDay,
  RecipientsPaid,
  SplitSlots,
} from "../emission-recipients-store.ts";
import { heldRead } from "../held-read.ts";
import { BLOCKS_PER_DAY } from "../revenue-coverage.ts";
import { ss58FromKeyHex } from "../state-account-keys.ts";

interface Query {
  query<T = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<T[]>;
}

/** 30 days at the shortest tempo a subnet runs today, 99 blocks. */
const EPOCH_CAP = 2300;
const HELD_MS = 60_000;

const PARTS = "18446744073709551615";
const slot = (column: string, alias = "p") =>
  `(${alias}.${column}_parts / ${PARTS})::float8`;
const slots = (alias = "p") =>
  `${slot("owner", alias)} AS owner, ${slot("validator", alias)} AS validators, ` +
  `${slot("miner", alias)} AS miners, ${slot("burn", alias)} AS burned, ` +
  `${slot("recycle", alias)} AS recycled, ` +
  // The five slots and the gamma shares are the whole of u64::MAX.
  `((${PARTS} - ${alias}.owner_parts - ${alias}.validator_parts - ${alias}.miner_parts ` +
  `- ${alias}.burn_parts - ${alias}.recycle_parts) / ${PARTS})::float8 AS gamma`;

/** (netuid, days): the window's epochs, each UID's part of them, the splits
 * in force and the owner's keys, as one row of JSON from one snapshot. */
const PAID = `
WITH q AS (SELECT ?::integer AS netuid, ?::integer AS days),
owner AS (SELECT s.registered_at_block, s.owner_hotkey, s.owner_coldkey
  FROM subnets s JOIN q USING (netuid) WHERE s.valid_to IS NULL),
epochs AS MATERIALIZED (
  SELECT m.block_number, m.epoch_block, m.block_time, m.incentive, m.dividends,
    to_char(m.block_time AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS day,
    o.owner_hotkey, o.owner_coldkey, ${slots()}
  FROM q CROSS JOIN owner CROSS JOIN LATERAL (
    SELECT * FROM metagraph_epochs x WHERE x.netuid = q.netuid
      AND x.block_time > (SELECT max(n.block_time) FROM metagraph_epochs n
        WHERE n.netuid = q.netuid) - q.days * interval '1 day'
    ORDER BY x.block_time DESC LIMIT ${EPOCH_CAP}) m
  JOIN subnet_emission_splits p ON p.netuid = q.netuid AND p.valid_from <= m.epoch_block
    AND (p.valid_to IS NULL OR p.valid_to > m.epoch_block)
  LEFT JOIN subnets o ON o.netuid = q.netuid AND o.valid_from <= m.block_number
    AND (o.valid_to IS NULL OR o.valid_to > m.block_number)
  WHERE m.epoch_block >= owner.registered_at_block
), extra AS (
  SELECT e.block_number, x.mechid, x.incentive FROM q CROSS JOIN epochs e
  JOIN mechanism_epochs x ON x.netuid = q.netuid AND x.epoch_block = e.epoch_block
), weights AS (
  SELECT b.block_number, v.split, v.mechanisms
  FROM (SELECT DISTINCT block_number FROM extra) b CROSS JOIN q
  LEFT JOIN LATERAL (
    SELECT y."values"->'mechanism_emission_split' AS split,
      coalesce((y."values"->>'mechanism_count_current')::integer, 1) AS mechanisms
    FROM subnet_value_epochs y WHERE y.netuid = q.netuid AND y.block_number <= b.block_number
    ORDER BY y.block_number DESC LIMIT 1) v ON true
), sides AS (
  SELECT k.block_number, 'miner' AS side, k.parts,
    e.miners * CASE WHEN w.block_number IS NULL THEN 1
      WHEN jsonb_typeof(w.split) = 'array' AND jsonb_array_length(w.split) = w.mechanisms
        THEN (w.split->>k.mechid)::float8 / 65535
      ELSE 1.0 / w.mechanisms END AS amount
  FROM (SELECT block_number, 0 AS mechid, incentive AS parts FROM epochs
    UNION ALL SELECT block_number, mechid, incentive FROM extra) k
  JOIN epochs e USING (block_number) LEFT JOIN weights w USING (block_number)
  UNION ALL SELECT block_number, 'validator', dividends, validators FROM epochs
), paid AS (
  SELECT e.day, s.side, r.uid, encode(r.hotkey, 'hex') AS hotkey, encode(r.coldkey, 'hex') AS coldkey,
    (r.coldkey = e.owner_coldkey OR r.hotkey = e.owner_hotkey) IS TRUE AS owner_held,
    sum(s.amount * u.part / t.total) AS part
  FROM sides s JOIN epochs e USING (block_number) CROSS JOIN q
  CROSS JOIN LATERAL (SELECT sum(x)::float8 AS total FROM unnest(s.parts) x) t
  CROSS JOIN LATERAL unnest(s.parts) WITH ORDINALITY u(part, i)
  JOIN neuron_registrations r ON r.netuid = q.netuid AND r.uid = u.i - 1
    AND r.valid_from <= s.block_number AND (r.valid_to IS NULL OR r.valid_to > s.block_number)
  WHERE u.part > 0 AND s.amount > 0
  GROUP BY 1, 2, 3, 4, 5, 6
), days AS (
  SELECT day, count(*) AS epochs, min(epoch_block) AS first_block, max(epoch_block) AS last_block,
    sum(owner) AS owner, sum(validators) AS validators, sum(miners) AS miners,
    sum(burned) AS burned, sum(recycled) AS recycled, sum(gamma) AS gamma
  FROM epochs GROUP BY day
)
SELECT o.registered_at_block::text AS registered,
  (SELECT max(block_number)::text FROM epochs) AS block,
  (SELECT (extract(epoch FROM max(block_time)) * 1000)::bigint::text FROM epochs) AS captured,
  encode(o.owner_hotkey, 'hex') AS owner_hotkey, encode(o.owner_coldkey, 'hex') AS owner_coldkey,
  (SELECT json_agg(d ORDER BY d.day DESC) FROM days d) AS days,
  (SELECT json_agg(p) FROM paid p) AS paid,
  (SELECT json_agg(z ORDER BY z.valid_from DESC) FROM (SELECT p.valid_from, ${slots()}
    FROM subnet_emission_splits p CROSS JOIN q WHERE p.netuid = q.netuid
      AND (p.valid_to IS NULL OR p.valid_to > (SELECT min(epoch_block) FROM epochs))) z) AS splits
FROM owner o`;

/** (netuid, owner coldkey hex, hotkey hexes): what each of the owner's
 * validators keeps now: its take, and the owner's part of its stake. */
const KEEPS = `
SELECT h AS hotkey,
  (SELECT t.take / 65535.0 FROM delegate_takes t
    WHERE t.hotkey = decode(h, 'hex') AND t.valid_to IS NULL)::float8 AS take,
  (SELECT coalesce(sum(s.shares) FILTER (WHERE s.coldkey = decode(k.owner, 'hex')), 0)
      / nullif(sum(s.shares), 0)
    FROM stake_shares s WHERE s.netuid = k.netuid AND s.hotkey = decode(h, 'hex')
      AND s.valid_to IS NULL)::float8 AS own_stake
FROM (SELECT ?::integer AS netuid, ?::text AS owner) k CROSS JOIN unnest(?::text[]) AS h`;

/** (netuid, first day): alpha emitted a block on each day, and on the last
 * day recorded before them, in case the first has no record. */
const ALPHA = `
SELECT to_char(day, 'YYYY-MM-DD') AS day, alpha_out_emission::text AS alpha FROM pool_days
WHERE netuid = ? AND day >= ?::date - 1 AND alpha_out_emission IS NOT NULL ORDER BY day DESC`;

/** (netuid): the newest spot price, and the newest TAO price beside it. */
const PRICE = `
SELECT p.block_number::text AS block, p.price::text AS price,
  (extract(epoch FROM p.observed_at) * 1000)::bigint::text AS observed,
  u.usd_per_tao::float8 AS usd,
  (extract(epoch FROM p.observed_at - u.observed_at) * 1000)::float8 AS usd_age
FROM (SELECT * FROM pool_samples WHERE netuid = ? AND price IS NOT NULL
  ORDER BY block_number DESC LIMIT 1) p
LEFT JOIN LATERAL (SELECT observed_at, usd_per_tao FROM tao_usd
  ORDER BY observed_at DESC, eth_block DESC LIMIT 1) u ON true`;

type PaidRow = Omit<RecipientsPaid, "part"> & { part: number };
type DayRow = SplitSlots & Omit<RecipientsDay, "slots">;
interface Answer {
  registered: string;
  block: string | null;
  captured: string | null;
  owner_coldkey: string;
  days: DayRow[] | null;
  paid: PaidRow[] | null;
  splits: (SplitSlots & { valid_from: number })[];
}

/** A stored 32-byte key's address. */
const ss58 = (hex: string) => ss58FromKeyHex(hex) as string;

const slotsOf = (row: SplitSlots): SplitSlots => ({
  owner: row.owner,
  validators: row.validators,
  miners: row.miners,
  burned: row.burned,
  recycled: row.recycled,
  gamma: row.gamma,
});

async function read(
  state: Query,
  market: Query,
  netuid: number,
  days: number,
): Promise<EmissionRecipientsRead | null> {
  const [answer] = await state.query<Answer>(PAID, [netuid, days]);
  if (!answer?.days) return null;
  const paid = answer.paid ?? [];
  const validators = [
    ...new Set(
      paid
        .filter((row) => row.owner_held && row.side === "validator")
        .map((row) => row.hotkey),
    ),
  ];
  const [keeps, alpha, [price]] = await Promise.all([
    validators.length === 0
      ? []
      : state.query<{
          hotkey: string;
          take: number | null;
          own_stake: number | null;
        }>(KEEPS, [netuid, answer.owner_coldkey, validators]),
    market.query<{ day: string; alpha: string }>(ALPHA, [
      netuid,
      answer.days.at(-1)!.day,
    ]),
    market.query<{
      block: string;
      price: string;
      observed: string;
      usd: number | null;
      usd_age: number | null;
    }>(PRICE, [netuid]),
  ]);
  return {
    registered_at_block: Number(answer.registered),
    block_number: Number(answer.block),
    captured_ms: Number(answer.captured),
    days: answer.days.map((row) => ({
      day: row.day,
      epochs: row.epochs,
      first_block: row.first_block,
      last_block: row.last_block,
      slots: slotsOf(row),
    })),
    paid: paid.map((row) => ({
      ...row,
      hotkey: ss58(row.hotkey),
      coldkey: ss58(row.coldkey),
    })),
    splits: answer.splits.map((row) => ({
      valid_from: row.valid_from,
      ...slotsOf(row),
    })),
    alpha: alpha.map((row) => ({
      day: row.day,
      alpha_day: (Number(row.alpha) / 1e9) * BLOCKS_PER_DAY,
    })),
    price: price
      ? {
          block_number: Number(price.block),
          observed_ms: Number(price.observed),
          alpha_price_tao: Number(price.price) / 1e9,
          tao_usd:
            price.usd !== null && price.usd_age! <= TAO_USD_MAX_AGE_MS
              ? price.usd
              : null,
        }
      : null,
    owner_validators: keeps.map((row) => ({
      hotkey: ss58(row.hotkey),
      take: row.take,
      own_stake: row.own_stake,
    })),
  };
}

export function createStateEmissionRecipientsStore(
  state: Query,
  market: Query,
): EmissionRecipientsStore {
  const held = heldRead((key: string) => {
    const [netuid, days] = key.split(":").map(Number);
    return read(state, market, netuid!, days!);
  }, HELD_MS);
  return Object.freeze({
    async recipients(netuid: number, days: number) {
      if (!Number.isInteger(netuid) || netuid < 0 || netuid > 65535)
        throw new TypeError("Invalid native emission recipients subnet");
      if (!Number.isInteger(days) || days < 1 || days > 30)
        throw new TypeError("Invalid native emission recipients window");
      return held(`${netuid}:${days}`);
    },
  });
}
