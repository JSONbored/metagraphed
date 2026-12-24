// PostgreSQL implementation of the market store (migration 0074, ADR 0029
// phase 4): the writers of market.pool_samples, market.tao_usd and
// market.tao_usd_feeds, the in-database builds of market.candles and the
// oracle feeds from the chain core, and the reads the routes serve.
//
// It is handed the `market` source, whose search_path is the schema, so its
// own tables are named unqualified; the chain core it builds from is named
// `chain.` in full. The trusted process that runs the builds reads both.

import { withoutWithinSubnetMoves } from "./within-subnet-move.ts";
import type { MarketMarks } from "../schemas-src/market-sync.ts";
import type { TaoUsdIndexRow } from "./tao-usd-ingest.ts";
import type {
  BasketFund,
  BasketHolding,
  BasketReceipt,
  ChainSample,
  PoolSample,
} from "./market-capture.ts";
import { decodeSs58 } from "./ss58.ts";

/** An SS58 address as its public key's hex, without 0x. */
function accountKeyHex(address: string): string {
  const decoded = decodeSs58(address);
  if (!decoded) throw new TypeError("market account is not SS58");
  return Array.from(decoded.publicKey, (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}

interface Transaction {
  query<T = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<T[]>;
}

export interface MarketDatabase {
  transaction<T>(callback: (tx: Transaction) => Promise<T>): Promise<T>;
  read: {
    query<T = Record<string, unknown>>(
      text: string,
      values?: unknown[],
    ): Promise<T[]>;
  };
}

/** A pool sample with the subnet's gamma values from the same block. */
export interface MarketSample extends PoolSample {
  gamma_enabled: boolean | null;
  gamma_price: string | null;
  gamma_pending: string | null;
  gamma_unconverted: string | null;
  gamma_whitelisted: boolean | null;
}

/** The oracle's TaoUsdPrice storage at a block: the feed it last took and the
 * price it accepted then. */
export interface TaoUsdFeedState {
  fedAt: number;
  feed: string;
  accepted: string;
}

/**
 * The oracle's TaoUsdPrice storage just before a block, read from an archive:
 * its state, "none" when no price had been fed yet (so the feed at the block
 * is the first and is accepted as it is), or null when it could not be read.
 */
export type TaoUsdAnchorReader = (
  block: number,
) => Promise<TaoUsdFeedState | "none" | null>;

export interface MarketBuildOutcome {
  /** Candles' bins (hours, or five minutes for candles_5m) or blocks (feeds)
   * newly covered by this run. */
  built: number;
  /** Rows written. */
  rows: number;
  /** The family's whole range after the run, or null when it holds none. */
  coverage: { from: number; through: number } | null;
  reason?: string;
}

export interface MarketCoverage {
  complete_from: string;
  complete_through: string;
  /** Epoch-ms, for the candles: the bins [from, until) are whole. */
  from_ms: number | null;
  until_ms: number | null;
}

export interface CandleRow {
  bucket_start: number;
  open: string;
  high: string;
  low: string;
  close: string;
  /** alpha-rao and rao, as text. */
  volume_alpha: string;
  volume_tao: string;
  event_count: number;
}

export interface MarketFlow {
  staked: string;
  unstaked: string;
  stake_events: number;
  unstake_events: number;
}

/** The chain core's network for mainnet: the market tables are mainnet's. */
const NETWORK = "finney";
const HOUR_MS = 3_600_000;
const EPOCH = "TIMESTAMPTZ '1970-01-01 00:00:00+00'";
/** Advisory locks: one build of each family at a time. Any constants the
 * deployment does not already lock with. */
const CANDLES_LOCK = 69_000_001;
const FEEDS_LOCK = 69_000_002;
const CANDLES_5M_LOCK = 69_000_003;
const FIVE_MINUTES_MS = 300_000;

/** One candle table: its coverage family, its bin and its build's lock. The
 * table and bin are constants of this module, never a caller's input. */
interface CandleGrain {
  family: "candles" | "candles_5m";
  table: "candles" | "candles_5m";
  bin: "1 hour" | "5 minutes";
  binMs: number;
  lock: number;
}
const HOURLY: CandleGrain = {
  family: "candles",
  table: "candles",
  bin: "1 hour",
  binMs: HOUR_MS,
  lock: CANDLES_LOCK,
};
const FIVE_MINUTE: CandleGrain = {
  family: "candles_5m",
  table: "candles_5m",
  bin: "5 minutes",
  binMs: FIVE_MINUTES_MS,
  lock: CANDLES_5M_LOCK,
};
/** The most candles one read returns before it says the window is a floor. */
export const MARKET_CANDLE_READ_LIMIT = 2001;
/** TAO_USD_PRICE_MAX_STEP: the accepted price rises by at most 66,000 parts
 * per billion of itself a block (pallets/subtensor/src/lib.rs). */
const TAO_USD_STEP_PARTS = 66_000n;
const PARTS = 1_000_000_000n;
const U64_MAX = (1n << 64n) - 1n;

/** The trades the candles are built from: the chain core's account index. */
const TRADE_KINDS =
  "SELECT kind FROM chain.event_kinds WHERE pallet = 'SubtensorModule' " +
  "AND name IN ('StakeAdded', 'StakeRemoved')";

/** The accepted price a feed settles at, folded from the state before it:
 * `tao_usd_price_at(previous, fed_at)`, never above the new feed. */
export function acceptedAfter(
  previous: { fedAt: number; feed: bigint; accepted: bigint },
  fedAt: number,
  feed: bigint,
): bigint {
  const blocks = BigInt(Math.max(0, fedAt - previous.fedAt));
  // Perbill::mul_ceil: parts * value / 10^9, rounded up.
  const step = (TAO_USD_STEP_PARTS * previous.accepted + PARTS - 1n) / PARTS;
  let risen = previous.accepted + step * blocks;
  if (risen > U64_MAX) risen = U64_MAX;
  const settled = risen < previous.feed ? risen : previous.feed;
  return settled < feed ? settled : feed;
}

function coverageOf(
  rows: readonly {
    complete_from: string;
    complete_through: string;
    from_ms: string | null;
    until_ms: string | null;
  }[],
): MarketCoverage | null {
  const row = rows[0];
  if (!row) return null;
  return {
    complete_from: row.complete_from,
    complete_through: row.complete_through,
    from_ms: row.from_ms === null ? null : Number(row.from_ms),
    until_ms: row.until_ms === null ? null : Number(row.until_ms),
  };
}

const COVERAGE_SQL =
  "SELECT complete_from::text AS complete_from, complete_through::text AS complete_through, " +
  "(extract(epoch FROM from_time) * 1000)::bigint::text AS from_ms, " +
  "(extract(epoch FROM until_time) * 1000)::bigint::text AS until_ms " +
  "FROM coverage WHERE family = ?";

/** The chain core's whole range for one family on mainnet. */
async function sourceRange(
  tx: Transaction,
  family: string,
): Promise<{ from: number; through: number } | null> {
  const [row] = await tx.query<{ from: string; through: string }>(
    "SELECT complete_from::text AS from, complete_through::text AS through " +
      "FROM chain.coverage WHERE network_id = ? AND family = ?",
    [NETWORK, family],
  );
  return row ? { from: Number(row.from), through: Number(row.through) } : null;
}

/**
 * The bins [from, until) of `binMs` whose every block lies in the chain core's
 * whole account index: the first bin starting after the range's first timed
 * block's own bin began, up to the bin holding its last block, which may still
 * fill. Each grain reads its own bin, so the five-minute table reaches the
 * newest whole five minutes instead of the newest whole hour, which held its
 * newest candle up to an hour behind the chain.
 *
 * The first block is timed by the first block of the range that carries a
 * time, because genesis carries none: the timestamp is an inherent of every
 * block after it. Once the core held the chain from block 0, a first block read
 * by its number alone had no time, and the build stopped at the hour it had
 * reached (2026-12-05 11:00Z) while every block after it kept arriving. The
 * range's first block must still be held: a range whose first block the core
 * has no row for is not timed from a later one.
 */
async function wholeBins(
  tx: Transaction,
  range: { from: number; through: number },
  binMs: number,
): Promise<{ from: number; until: number } | null> {
  const [row] = await tx.query<{ first: string | null; last: string | null }>(
    "SELECT CASE WHEN EXISTS (SELECT FROM chain.blocks WHERE network_id = ? AND block_number = ?) " +
      "THEN (extract(epoch FROM (SELECT produced_at FROM chain.blocks WHERE network_id = ? " +
      "AND block_number BETWEEN ? AND ? AND produced_at IS NOT NULL ORDER BY block_number LIMIT 1)) " +
      "* 1000)::bigint::text END AS first, " +
      "(extract(epoch FROM (SELECT produced_at FROM chain.blocks WHERE network_id = ? " +
      "AND block_number = ?)) * 1000)::bigint::text AS last",
    [
      NETWORK,
      range.from,
      NETWORK,
      range.from,
      range.through,
      NETWORK,
      range.through,
    ],
  );
  if (!row.first || !row.last) return null;
  const from = (Math.floor(Number(row.first) / binMs) + 1) * binMs;
  const until = Math.floor(Number(row.last) / binMs) * binMs;
  return until > from ? { from, until } : null;
}

/** The first and last mainnet block produced in [fromMs, untilMs): block
 * numbers rise with their timestamps, so each end is one row of the
 * produced_at index, whatever the span's length. */
async function blockSpan(
  tx: Transaction,
  fromMs: number,
  untilMs: number,
): Promise<{ first: number; last: number } | null> {
  const [row] = await tx.query<{ first: string | null; last: string | null }>(
    "SELECT (SELECT block_number FROM chain.blocks WHERE network_id = ? " +
      "AND produced_at >= to_timestamp(?::double precision / 1000) " +
      "AND produced_at < to_timestamp(?::double precision / 1000) " +
      "ORDER BY produced_at, block_number LIMIT 1)::text AS first, " +
      "(SELECT block_number FROM chain.blocks WHERE network_id = ? " +
      "AND produced_at >= to_timestamp(?::double precision / 1000) " +
      "AND produced_at < to_timestamp(?::double precision / 1000) " +
      "ORDER BY produced_at DESC, block_number DESC LIMIT 1)::text AS last",
    [NETWORK, fromMs, untilMs, NETWORK, fromMs, untilMs],
  );
  return row.first && row.last
    ? { first: Number(row.first), last: Number(row.last) }
    : null;
}

/** Rebuild one grain's candles of the hours [fromMs, untilMs) from the chain
 * core: every bucket's row is replaced, and a bucket with no trade has none.
 * Stake that moved within one subnet is no trade. */
async function buildHours(
  tx: Transaction,
  fromMs: number,
  untilMs: number,
  grain: CandleGrain = HOURLY,
): Promise<{ rows: number; first: number | null; last: number | null }> {
  const span = await blockSpan(tx, fromMs, untilMs);
  await tx.query(
    `DELETE FROM ${grain.table} WHERE bucket >= to_timestamp(?::double precision / 1000) ` +
      "AND bucket < to_timestamp(?::double precision / 1000)",
    [fromMs, untilMs],
  );
  if (!span) return { rows: 0, first: null, last: null };
  const price = "round(e.amount_rao::numeric / e.alpha_rao, 18)";
  const trades = withoutWithinSubnetMoves(
    "SELECT e.block_number, e.event_index, e.extrinsic_index, e.netuid, e.alpha_rao, " +
      "e.amount_rao, k.name = 'StakeAdded' AS added, b.produced_at " +
      "FROM chain.account_events e JOIN chain.blocks b ON b.network_id = e.network_id " +
      "AND b.block_number = e.block_number JOIN chain.event_kinds k ON k.kind = e.kind " +
      `WHERE e.network_id = ? AND e.block_number BETWEEN ? AND ? AND e.kind IN (${TRADE_KINDS}) ` +
      "AND e.netuid IS NOT NULL AND e.alpha_rao > 0 AND e.amount_rao >= 0 " +
      "AND b.produced_at >= to_timestamp(?::double precision / 1000) " +
      "AND b.produced_at < to_timestamp(?::double precision / 1000)",
  );
  const inserted = await tx.query<{ n: number }>(
    `WITH built AS (INSERT INTO ${grain.table} (netuid, bucket, first_block, last_block, open, high, low, ` +
      "close, buy_tao, buy_alpha, sell_tao, sell_alpha, buys, sells) " +
      `SELECT e.netuid, date_bin('${grain.bin}', e.produced_at, ${EPOCH}), min(e.block_number), ` +
      `max(e.block_number), (array_agg(${price} ORDER BY e.block_number, e.event_index))[1], ` +
      `max(${price}), min(${price}), ` +
      `(array_agg(${price} ORDER BY e.block_number DESC, e.event_index DESC))[1], ` +
      "coalesce(sum(e.amount_rao) FILTER (WHERE e.added), 0), " +
      "coalesce(sum(e.alpha_rao) FILTER (WHERE e.added), 0), " +
      "coalesce(sum(e.amount_rao) FILTER (WHERE NOT e.added), 0), " +
      "coalesce(sum(e.alpha_rao) FILTER (WHERE NOT e.added), 0), " +
      "count(*) FILTER (WHERE e.added), count(*) FILTER (WHERE NOT e.added) " +
      `FROM ${trades} e GROUP BY 1, 2 RETURNING 1) SELECT count(*)::integer AS n FROM built`,
    [NETWORK, span.first, span.last, fromMs, untilMs],
  );
  return { rows: inserted[0].n, first: span.first, last: span.last };
}

async function setCoverage(
  tx: Transaction,
  family: string,
  range: { from: number; through: number },
  hours: { from: number; until: number; rule: number } | null,
): Promise<void> {
  await tx.query(
    "INSERT INTO coverage (family, complete_from, complete_through, from_time, until_time, " +
      "rule_from, updated_at) VALUES (?, ?, ?, to_timestamp(?::double precision / 1000), " +
      "to_timestamp(?::double precision / 1000), " +
      "to_timestamp(?::double precision / 1000), transaction_timestamp()) " +
      "ON CONFLICT (family) DO UPDATE SET complete_from = EXCLUDED.complete_from, " +
      "complete_through = EXCLUDED.complete_through, from_time = EXCLUDED.from_time, " +
      "until_time = EXCLUDED.until_time, rule_from = EXCLUDED.rule_from, " +
      "updated_at = EXCLUDED.updated_at",
    [
      family,
      range.from,
      range.through,
      hours?.from ?? null,
      hours?.until ?? null,
      hours?.rule ?? null,
    ],
  );
}

/** Where a candle family's bins begin to follow the trade rule: every bin
 * from here to the end of its coverage does (migration 0144). Null before the
 * first bin was built under it. */
async function ruleFrom(
  tx: Transaction,
  family: CandleGrain["family"],
): Promise<number | null> {
  const [row] = await tx.query<{ rule_ms: string | null }>(
    "SELECT (extract(epoch FROM rule_from) * 1000)::bigint::text AS rule_ms " +
      "FROM coverage WHERE family = ?",
    [family],
  );
  return row?.rule_ms ? Number(row.rule_ms) : null;
}

/**
 * One slice of a candle build: the newest whole bins past what the table
 * covers first (a slice spans `sliceHours`), then the bins it holds from
 * before the trade rule, newest first, built again in place, then the bins
 * before it, back toward the chain core's first whole bin. Each slice is one transaction
 * under the family's lock, so a stopped run resumes from the committed
 * coverage it had.
 */
async function buildCandleSlice(
  tx: Transaction,
  sliceHours: number,
  grain: CandleGrain = HOURLY,
): Promise<MarketBuildOutcome & { done: boolean }> {
  await tx.query("SELECT pg_advisory_xact_lock(?::bigint)", [grain.lock]);
  const source = await sourceRange(tx, "account_events");
  const headers = source ? await sourceRange(tx, "blocks") : null;
  if (!source || !headers)
    return {
      built: 0,
      rows: 0,
      coverage: null,
      reason: "no_chain_coverage",
      done: true,
    };
  const whole = await wholeBins(tx, source, grain.binMs);
  if (!whole || whole.until <= whole.from)
    return {
      built: 0,
      rows: 0,
      coverage: null,
      reason: "no_whole_hour",
      done: true,
    };
  const held = coverageOf(await tx.query(COVERAGE_SQL, [grain.family]));
  const span = sliceHours * HOUR_MS;
  // The covered bins stay one run: they grow from either end while they
  // touch the source's whole bins, and start again from the newest when the
  // two no longer meet.
  const meets =
    held !== null &&
    held.from_ms !== null &&
    held.until_ms !== null &&
    held.until_ms >= whole.from &&
    held.from_ms <= whole.until;
  // Bins built before the rule was recorded end where the table does.
  const rule = meets
    ? ((await ruleFrom(tx, grain.family)) ?? held.until_ms!)
    : null;
  let slice: { from: number; until: number };
  if (rule === null) {
    slice = {
      from: Math.max(whole.from, whole.until - span),
      until: whole.until,
    };
  } else if (held!.until_ms! < whole.until) {
    slice = {
      from: held!.until_ms!,
      until: Math.min(whole.until, held!.until_ms! + span),
    };
  } else if (rule > Math.max(held!.from_ms!, whole.from)) {
    // Never below what the source holds: a bin built again from nothing would
    // be a held candle lost.
    slice = {
      from: Math.max(held!.from_ms!, whole.from, rule - span),
      until: rule,
    };
  } else if (held!.from_ms! > whole.from) {
    slice = {
      from: Math.max(whole.from, held!.from_ms! - span),
      until: held!.from_ms!,
    };
  } else {
    const coverage = {
      from: Number(held!.complete_from),
      through: Number(held!.complete_through),
    };
    return { built: 0, rows: 0, coverage, done: true };
  }
  const result = await buildHours(tx, slice.from, slice.until, grain);
  const hours = meets
    ? {
        from: Math.min(held.from_ms!, slice.from),
        until: Math.max(held.until_ms!, slice.until),
        rule: Math.min(rule!, slice.from),
      }
    : { ...slice, rule: slice.from };
  // The block range the hours make up. Hours a stalled chain made no block in
  // are covered all the same: the range keeps the ends it had, so the build
  // moves past them instead of rebuilding the same empty slice forever.
  const blocks = await blockSpan(tx, hours.from, hours.until);
  const coverage = blocks
    ? { from: blocks.first, through: blocks.last }
    : meets
      ? {
          from: Number(held.complete_from),
          through: Number(held.complete_through),
        }
      : { from: source.from, through: source.from };
  await setCoverage(tx, grain.family, coverage, hours);
  return {
    built: Math.round((slice.until - slice.from) / grain.binMs),
    rows: result.rows,
    coverage,
    done: false,
  };
}

/** One slice of the oracle feed build: TaoUsdPriceFed events from the chain
 * core's whole event range, newest first, then each feed's accepted price
 * folded forward from the nearest anchor below it. */
async function buildFeedSlice(
  tx: Transaction,
  sliceBlocks: number,
  anchor: { read: TaoUsdAnchorReader | null },
): Promise<MarketBuildOutcome & { done: boolean }> {
  await tx.query("SELECT pg_advisory_xact_lock(?::bigint)", [FEEDS_LOCK]);
  const source = await sourceRange(tx, "events");
  if (!source)
    return {
      built: 0,
      rows: 0,
      coverage: null,
      reason: "no_chain_coverage",
      done: true,
    };
  const held = coverageOf(await tx.query(COVERAGE_SQL, ["tao_usd_feeds"]));
  const from = held ? Number(held.complete_from) : null;
  const through = held ? Number(held.complete_through) : null;
  const meets =
    from !== null &&
    through !== null &&
    through + 1 >= source.from &&
    from <= source.through + 1;
  let slice: { from: number; through: number } | null;
  if (!meets)
    slice = {
      from: Math.max(source.from, source.through - sliceBlocks + 1),
      through: source.through,
    };
  else if (through! < source.through)
    slice = {
      from: through! + 1,
      through: Math.min(source.through, through! + sliceBlocks),
    };
  else if (from! > source.from)
    slice = {
      from: Math.max(source.from, from! - sliceBlocks),
      through: from! - 1,
    };
  else slice = null;
  let rows = 0;
  if (slice) {
    const inserted = await tx.query<{ n: number }>(
      "WITH fed AS (INSERT INTO tao_usd_feeds (fed_at, feed) " +
        "SELECT e.block_number, (e.args->>'price')::numeric FROM chain.events e " +
        "WHERE e.network_id = ? AND e.block_number BETWEEN ? AND ? AND e.kind = (" +
        "SELECT kind FROM chain.event_kinds WHERE pallet = 'SubtensorModule' " +
        "AND name = 'TaoUsdPriceFed') AND jsonb_typeof(e.args->'price') = 'number' " +
        "ON CONFLICT (fed_at) DO NOTHING RETURNING 1) SELECT count(*)::integer AS n FROM fed",
      [NETWORK, slice.from, slice.through],
    );
    rows += inserted[0].n;
  }
  const coverage = slice
    ? meets
      ? {
          from: Math.min(from!, slice.from),
          through: Math.max(through!, slice.through),
        }
      : slice
    : { from: from!, through: through! };
  if (slice) await setCoverage(tx, "tao_usd_feeds", coverage, null);
  rows += await foldAccepted(tx, coverage, anchor);
  return {
    built: slice ? slice.through - slice.from + 1 : 0,
    rows,
    coverage,
    done: slice === null,
  };
}

/**
 * Fill each feed's accepted price forward from the newest anchor below it,
 * only across feeds the event range holds whole, so no feed is skipped. The
 * first feed the range holds with no anchor below it asks the archive, once a
 * run, for the storage just before it: the state there anchors the fold, and
 * no state there makes that feed the first, accepted as it is.
 */
async function foldAccepted(
  tx: Transaction,
  coverage: { from: number; through: number },
  anchor: { read: TaoUsdAnchorReader | null },
): Promise<number> {
  const feeds = await tx.query<{
    fed_at: string;
    feed: string;
    accepted: string | null;
  }>(
    "SELECT fed_at::text AS fed_at, feed::text AS feed, accepted::text AS accepted " +
      "FROM tao_usd_feeds WHERE fed_at BETWEEN ? AND ? ORDER BY fed_at",
    [coverage.from, coverage.through],
  );
  let previous: { fedAt: number; feed: bigint; accepted: bigint } | null = null;
  const fills: { fed_at: string; accepted: string }[] = [];
  for (const row of feeds) {
    const fedAt = Number(row.fed_at);
    const feed = BigInt(row.feed);
    if (row.accepted !== null) {
      previous = { fedAt, feed, accepted: BigInt(row.accepted) };
      continue;
    }
    let accepted: bigint | null = null;
    if (previous) accepted = acceptedAfter(previous, fedAt, feed);
    else if (anchor.read) {
      const read = anchor.read;
      anchor.read = null;
      const state = await read(fedAt);
      if (state === "none") accepted = feed;
      else if (state && state.fedAt < fedAt)
        accepted = acceptedAfter(
          {
            fedAt: state.fedAt,
            feed: BigInt(state.feed),
            accepted: BigInt(state.accepted),
          },
          fedAt,
          feed,
        );
    }
    if (accepted === null) continue;
    fills.push({ fed_at: row.fed_at, accepted: accepted.toString() });
    previous = { fedAt, feed, accepted };
  }
  if (fills.length === 0) return 0;
  await tx.query(
    "UPDATE tao_usd_feeds f SET accepted = r.accepted::numeric " +
      "FROM jsonb_to_recordset(?::jsonb) AS r(fed_at bigint, accepted text) " +
      "WHERE f.fed_at = r.fed_at AND f.accepted IS NULL",
    [JSON.stringify(fills)],
  );
  return fills.length;
}

async function runSlices(
  database: MarketDatabase,
  slice: (tx: Transaction) => Promise<MarketBuildOutcome & { done: boolean }>,
  { budgetMs, now }: { budgetMs: number; now: () => number },
): Promise<MarketBuildOutcome> {
  const started = now();
  const total: MarketBuildOutcome = { built: 0, rows: 0, coverage: null };
  for (;;) {
    const step = await database.transaction(slice);
    total.built += step.built;
    total.rows += step.rows;
    total.coverage = step.coverage ?? total.coverage;
    if (step.reason) total.reason = step.reason;
    if (step.done || now() - started >= budgetMs) return total;
  }
}

const SAMPLE_COLUMNS = [
  ["netuid", "integer"],
  ["tao_in", "bigint"],
  ["alpha_in", "bigint"],
  ["alpha_out", "bigint"],
  ["price", "bigint"],
  ["moving_price", "numeric"],
  ["balancer_tao", "bigint"],
  ["balancer_alpha", "bigint"],
  ["fee_rate", "integer"],
  ["alpha_issuance", "bigint"],
  ["alpha_burned", "bigint"],
  ["alpha_recycled", "bigint"],
  ["gamma_enabled", "boolean"],
  ["gamma_price", "numeric"],
  ["gamma_pending", "bigint"],
  ["gamma_unconverted", "bigint"],
  ["gamma_whitelisted", "boolean"],
  // Migration 0078's columns.
  ["volume", "numeric"],
  ["tao_in_emission", "bigint"],
  ["alpha_in_emission", "bigint"],
  ["alpha_out_emission", "bigint"],
  ["excess_tao", "bigint"],
  ["root_sell_tao", "bigint"],
  ["protocol_alpha", "bigint"],
  ["tao_flow", "bigint"],
  ["protocol_flow", "bigint"],
  ["ema_tao_flow", "numeric"],
  ["ema_tao_flow_block", "bigint"],
  ["ema_protocol_flow", "numeric"],
  ["ema_protocol_flow_block", "bigint"],
  ["pending_server_emission", "bigint"],
  ["pending_validator_emission", "bigint"],
  ["pending_root_alpha_divs", "bigint"],
  ["pending_owner_cut", "bigint"],
  ["owner_cut_accrued", "bigint"],
  ["miner_burned", "numeric"],
  ["root_prop", "numeric"],
  ["fast_moving_price", "numeric"],
  ["locked", "bigint"],
  ["recycled_for_registration", "bigint"],
  ["balancer_quote", "bigint"],
  ["scrap_alpha", "bigint"],
  // Migration 0143's columns; burn is a whole u64 since 0154.
  ["burn", "numeric"],
  ["slots", "integer"],
  ["network_added", "boolean"],
  ["mechanism_count", "integer"],
  ["mechanism_split", "integer[]"],
  ["absent_items", "text[]"],
] as const;
/** Migration 0080's daily series: one block's samples become each subnet's
 * row for the sample's UTC day when the day holds no newer sampled block. A
 * day copied from app.subnet_snapshots (sampled false) is always replaced. */
const POOL_DAY_ROLLUP =
  "INSERT INTO pool_days (netuid, day, block_number, sampled, observed_at, alpha_price, " +
  "emission_share, tao_in, alpha_in, alpha_out, volume, tao_in_emission, excess_tao, " +
  "alpha_in_emission, alpha_out_emission) " +
  "SELECT p.netuid, (p.observed_at AT TIME ZONE 'UTC')::date, p.block_number, true, " +
  "p.observed_at, p.moving_price::double precision, " +
  "CASE WHEN t.total > 0 AND p.moving_price >= 0 " +
  "THEN (p.moving_price / t.total)::double precision END, p.tao_in, p.alpha_in, " +
  "p.alpha_out, p.volume, p.tao_in_emission, p.excess_tao, p.alpha_in_emission, " +
  "p.alpha_out_emission FROM pool_samples p, (SELECT sum(moving_price) " +
  "FILTER (WHERE moving_price >= 0) AS total FROM pool_samples WHERE block_number = ?) t " +
  "WHERE p.block_number = ? AND (p.moving_price IS NULL OR p.moving_price >= 0) " +
  "ON CONFLICT (netuid, day) DO UPDATE SET block_number = EXCLUDED.block_number, " +
  "sampled = true, observed_at = EXCLUDED.observed_at, alpha_price = EXCLUDED.alpha_price, " +
  "emission_share = EXCLUDED.emission_share, tao_in = EXCLUDED.tao_in, " +
  "alpha_in = EXCLUDED.alpha_in, alpha_out = EXCLUDED.alpha_out, volume = EXCLUDED.volume, " +
  "tao_in_emission = EXCLUDED.tao_in_emission, excess_tao = EXCLUDED.excess_tao, " +
  "alpha_in_emission = EXCLUDED.alpha_in_emission, " +
  "alpha_out_emission = EXCLUDED.alpha_out_emission " +
  "WHERE NOT pool_days.sampled OR EXCLUDED.block_number > pool_days.block_number";

const CHAIN_SAMPLE_COLUMNS = [
  ["spec_version", "integer"],
  ["total_issuance", "bigint"],
  ["total_stake", "bigint"],
  ["block_emission", "bigint"],
  ["tao_weight", "numeric"],
  ["moving_alpha", "numeric"],
  ["root_basket_nav", "bigint"],
  ["bag_index", "numeric"],
  ["stake_index", "numeric"],
  ["basket_trading_enabled", "boolean"],
  // Migration 0081.
  ["network_registration_cost", "bigint"],
  ["network_min_lock_cost", "bigint"],
  ["network_last_lock_cost", "bigint"],
  ["network_lock_reduction_interval", "bigint"],
  // Migration 0088.
  ["tao_flow_cutoff", "numeric"],
  ["flow_norm_exponent", "numeric"],
  ["flow_ema_smoothing_factor", "numeric"],
  ["emission_bar_rank", "bigint"],
  ["subnet_emission_weights_rate_limit", "bigint"],
  ["tao_in_refund_deployment_block", "bigint"],
  ["basket_trade_max_slippage_bps", "bigint"],
  ["basket_trade_refill_blocks", "bigint"],
  ["basket_trade_price_reference_mode", "text"],
  ["next_subnet_lease_id", "bigint"],
  // Migration 0143.
  ["total_networks", "bigint"],
] as const;
const BASKET_COLUMNS = [
  ["nav_tao", "bigint"],
  ["spot_nav_tao", "bigint"],
  ["shares", "numeric"],
  ["deposited_tao", "bigint"],
  ["redeemed_tao", "bigint"],
  ["holdings_count", "integer"],
  ["targets_count", "integer"],
  ["spot_price", "numeric"],
  ["display_price", "numeric"],
  ["stake_price", "numeric"],
  ["staker_yield", "numeric"],
  ["staker_twr", "numeric"],
  ["display_shares", "numeric"],
  ["first_block", "bigint"],
  ["provisional", "boolean"],
  ["trading_frozen", "boolean"],
] as const;
/** A basket sample a capture takes at most every this many blocks: an hour. */
export const BASKET_SAMPLE_SPACING = 300;
/** How one jsonb_to_recordset column reads, and the cast to its table type. */
const castTo = (name: string, type: string, alias = "r") =>
  type === "bigint" || type === "numeric"
    ? `${alias}.${name}::${type}`
    : `${alias}.${name}`;
const recordType = (type: string) =>
  type === "integer" || type === "boolean" || type.endsWith("[]")
    ? type
    : "text";

export interface MarketStore {
  writePoolSamples(
    block: number,
    observedAtMs: number,
    samples: readonly MarketSample[],
  ): Promise<number>;
  anchorTaoUsdFeed(state: TaoUsdFeedState): Promise<{ disagreed: boolean }>;
  writeTaoUsd(row: TaoUsdIndexRow): Promise<boolean>;
  missingChainMarks(): Promise<{ block_number: number; block_hash: string }[]>;
  fillChainMarks(
    read: MarketMarks,
  ): Promise<"filled" | "already_applied" | "conflict">;
  /** The chain-wide sample of one capture block; false when already held. */
  writeChainSample(
    block: number,
    observedAtMs: number,
    sample: ChainSample,
  ): Promise<boolean>;
  /** Every fund's basket at one capture block, unless a sample was taken in
   * the last BASKET_SAMPLE_SPACING blocks; the rows written. With
   * `holdings`, a capture that sampled also replaces the holdings in the
   * same transaction, so the funds and their holdings commit as one
   * generation or not at all (#12019); the count is then both tables'.
   * With `receipt`, the capture's expected counts and the rows it wrote are
   * recorded on its chain sample in the same transaction (migration 0104). */
  writeBasketSamples(
    block: number,
    observedAtMs: number,
    funds: readonly BasketFund[],
    holdings?: readonly BasketHolding[],
    receipt?: BasketReceipt,
  ): Promise<number>;
  /** The pool samples' (or the basket samples') oldest and newest blocks,
   * null while none is held: where the producer's archive walk continues
   * from. */
  sampledRange(of?: "pool_samples" | "basket_samples"): Promise<{
    oldest_block: number | null;
    newest_block: number | null;
  }>;
  /** The newest basket capture: its identity and every fund, in the shape
   * the basket routes format (src/validator-baskets.ts); null before one. */
  baskets(): Promise<{
    capture: Record<string, unknown>;
    funds: Record<string, unknown>[];
  } | null>;
  /** One validator's fund and holdings at the newest basket capture. */
  basket(accountHex: string): Promise<{
    capture: Record<string, unknown>;
    fund: Record<string, unknown> | null;
    holdings: Record<string, unknown>[];
    targets: Record<string, unknown>[];
  } | null>;
  /** Every fund holding one subnet at the newest holdings capture, largest
   * spot value first, with the newest basket capture's identity; null before
   * a capture. v497's funds hold no target weights, so none target it. */
  subnetBaskets(netuid: number): Promise<{
    capture: Record<string, unknown>;
    holdings_block: string | null;
    held: Record<string, unknown>[];
    targeted: Record<string, unknown>[];
  } | null>;
  /** One validator's basket samples over the BASKET_HISTORY_SPAN_BLOCKS
   * ending at its own newest sample, oldest first, with the newest basket
   * capture's identity and the fund's coverage over the same span (its
   * lives and its holes there) beside its first sample ever; null before a
   * capture. Every read is bounded by the span or is one primary-key probe,
   * so a request costs the same for a fund of any age. With `range`, also the two samples a
   * custom window reads: the newest at or before `range.start`, and the
   * newest at or before `range.end` (the fund's newest when null). */
  basketHistory(
    accountHex: string,
    range?: BasketHistoryRange | null,
  ): Promise<{
    capture: Record<string, unknown>;
    points: Record<string, unknown>[];
    coverage?: {
      from_block: string | null;
      first: Record<string, unknown> | null;
      lives: Record<string, unknown>[];
      gaps: Record<string, unknown>[];
    };
    range?: {
      start: Record<string, unknown> | null;
      end: Record<string, unknown> | null;
    };
  } | null>;
  /** Every fund's marks at two shared sample blocks, so every fund's return
   * covers the same period (#12020): the end is the newest sample block at
   * or before `blockEnd` (the newest capture's when null), the start the
   * newest at or before `blockStart`, or the end minus `windowBlocks` when
   * no start is named. Null before a capture. */
  basketBenchmark(request: BasketBenchmarkRange): Promise<{
    capture: Record<string, unknown>;
    end_block: string | null;
    start_block: string | null;
    start_target: string | null;
    rows: Record<string, unknown>[];
  } | null>;
  /** How far the basket store's history reaches (#12020's backfill report):
   * its first sample block ever (one index probe), and over the history
   * span before the newest capture its sampled blocks and its holes; with
   * each current fund's first sample (one primary-key probe each). Null
   * before a capture. Bounded by the span and the fund cap, never by the
   * store's age. */
  basketCoverage(): Promise<{
    capture: Record<string, unknown>;
    store: Record<string, unknown> | null;
    gaps: Record<string, unknown>[];
    funds: Record<string, unknown>[];
  } | null>;
  /** The newest capture's holding values, replacing the last capture's. */
  replaceBasketHoldings(
    block: number,
    holdings: readonly BasketHolding[],
  ): Promise<number>;
  buildCandles(options?: {
    sliceHours?: number;
    budgetMs?: number;
    now?: () => number;
  }): Promise<MarketBuildOutcome>;
  /** Five-minute bins follow the same full source range as hourly bins. */
  buildCandles5m(options?: {
    sliceHours?: number;
    budgetMs?: number;
    now?: () => number;
  }): Promise<MarketBuildOutcome>;
  buildTaoUsdFeeds(options?: {
    sliceBlocks?: number;
    budgetMs?: number;
    now?: () => number;
    anchorBefore?: TaoUsdAnchorReader;
  }): Promise<MarketBuildOutcome>;
  coverage(
    family: "candles" | "candles_5m" | "tao_usd_feeds",
  ): Promise<MarketCoverage | null>;
  candles(
    netuid: number,
    query: {
      bucketMs: number;
      /** Where the buckets count from (subnet-ohlc.ts ohlcBucketOrigin); the epoch by default. */
      originMs?: number;
      sinceMs: number;
      untilMs?: number;
      limit?: number;
    },
  ): Promise<CandleRow[]>;
  flow(
    netuid: number,
    query: { sinceMs: number; untilMs: number },
  ): Promise<MarketFlow>;
}

/** A custom return window's target blocks; `end` null is the fund's newest
 * sample. */
export interface BasketHistoryRange {
  start: number;
  end: number | null;
}

/** A shared benchmark period's request: an end (the newest capture's when
 * null) and either a named start block or a window before the end. */
export interface BasketBenchmarkRange {
  blockEnd: number | null;
  blockStart: number | null;
  windowBlocks: number | null;
}

/** The basket routes' fund ceiling. */
const BASKET_FUND_CAP = 2_048;
/** A hole in a basket history: consecutive samples further apart than a
 * return's baseline tolerance (two hourly spacings), so a window whose
 * target falls inside one cannot be served. */
export const BASKET_GAP_THRESHOLD_BLOCKS = 2 * BASKET_SAMPLE_SPACING;
/** The holes and fund lives one coverage answer lists at most, newest holes
 * first and oldest lives first; the counts beside them are whole. */
export const BASKET_COVERAGE_LIST_CAP = 64;
/** The basket history route's span (src/validator-baskets.ts restates it):
 * the longest return window, thirty days of 7,200 blocks, plus the baseline
 * tolerance of two sample spacings, so a 30-day baseline is inside it. */
export const BASKET_HISTORY_SPAN_BLOCKS =
  30 * 7_200 + 2 * BASKET_SAMPLE_SPACING;
/** The points one history read returns at most. Hourly samples make 723 over
 * the span; an archive walk's backfill may sit between two hourly samples, so
 * the ceiling leaves room for twice that, keeping the newest. */
export const BASKET_HISTORY_POINT_CAP = 1_500;
/** A U64F64 mark's raw bits: its exact decimal times 2^64. */
const Q64 = (column: string) =>
  `(${column} * 18446744073709551616)::numeric(39, 0)::text`;
const BASKET_FUND_COLUMNS =
  "'0x' || encode(hotkey, 'hex') AS hotkey, shares::text AS shares_atomic, " +
  "spot_nav_tao::text AS spot_nav_rao, nav_tao::text AS realizable_nav_rao, " +
  "deposited_tao::text AS deposited_rao, redeemed_tao::text AS redeemed_rao, " +
  `${Q64("display_price")} AS display_price_q64_bits, ` +
  `${Q64("stake_price")} AS stake_price_q64_bits, ` +
  `${Q64("staker_twr")} AS staker_twr_q64_bits, ` +
  `${Q64("staker_yield")} AS pending_entitlement_q64_bits, ` +
  "provisional::int AS provisional, first_block::text AS first_block, " +
  "holdings_count, targets_count";

/** One basket sample in the history routes' row shape. */
const HISTORY_POINT_COLUMNS =
  "block_number::text AS block_number, " +
  "(extract(epoch FROM observed_at) * 1000)::bigint::text AS observed_at_ms, " +
  "shares::text AS shares_atomic, spot_nav_tao::text AS spot_nav_rao, " +
  "nav_tao::text AS realizable_nav_rao, deposited_tao::text AS deposited_rao, " +
  "redeemed_tao::text AS redeemed_rao, " +
  `${Q64("display_price")} AS display_price_q64_bits, ` +
  `${Q64("stake_price")} AS stake_price_q64_bits, ` +
  `${Q64("staker_twr")} AS staker_twr_q64_bits, ` +
  `${Q64("spot_price")} AS spot_price_q64_bits, ` +
  `${Q64("staker_yield")} AS pending_entitlement_q64_bits, ` +
  "provisional::int AS provisional, first_block::text AS first_block, " +
  "holdings_count, trading_frozen::int AS trading_frozen";

const isBlock = (value: unknown): value is number =>
  Number.isSafeInteger(value) && (value as number) >= 0;

function validRange(range: BasketHistoryRange): boolean {
  return (
    isBlock(range.start) &&
    (range.end === null || (isBlock(range.end) && range.end > range.start))
  );
}

function validBenchmark(request: BasketBenchmarkRange): boolean {
  const { blockEnd, blockStart, windowBlocks } = request;
  if (blockEnd !== null && !isBlock(blockEnd)) return false;
  // Exactly one of a start block and a window names the start.
  if ((blockStart === null) === (windowBlocks === null)) return false;
  if (blockStart !== null)
    return isBlock(blockStart) && (blockEnd === null || blockEnd > blockStart);
  return isBlock(windowBlocks) && (windowBlocks as number) > 0;
}

/** The newest basket capture's identity, in the shape the basket routes
 * format: the sample block, its hash and runtime spec from the same
 * capture's chain sample, and when it was taken. */
async function basketCapture(
  database: MarketDatabase,
): Promise<Record<string, unknown> | null> {
  const [capture] = await database.read.query(
    "SELECT c.block_number::text AS finalized_block, " +
      "'0x' || encode(c.block_hash, 'hex') AS finalized_block_hash, " +
      "c.spec_version AS runtime_spec_version, " +
      "'metagraphed/chain-gamma-capture' AS decoder_version, " +
      "(extract(epoch FROM c.observed_at) * 1000)::bigint::text AS accepted_at_ms, " +
      "(SELECT max(block_number) FROM chain_samples)::text AS newest_chain_block, " +
      "c.basket_funds_expected AS funds_expected, c.basket_funds_received AS funds_received, " +
      "c.basket_funds_priced AS funds_priced, c.basket_holdings_expected AS holdings_expected, " +
      "c.basket_holdings_received AS holdings_received, c.basket_pricing_pages AS pricing_pages " +
      "FROM chain_samples c WHERE c.block_number = " +
      "(SELECT max(block_number) FROM basket_samples)",
  );
  return capture ?? null;
}

/** Replace the held holdings capture with `block`'s, unless a newer one is
 * held; the rows written. Runs inside the caller's transaction. */
async function replaceHoldings(
  tx: Transaction,
  block: number,
  holdings: readonly BasketHolding[],
): Promise<number> {
  const rows = holdings.map((holding) => ({
    ...holding,
    hotkey: accountKeyHex(holding.hotkey),
  }));
  // An older capture than the one held changes nothing.
  const [{ newer }] = await tx.query<{ newer: boolean }>(
    "SELECT EXISTS (SELECT 1 FROM basket_holdings_latest WHERE block_number > ?) AS newer",
    [block],
  );
  if (newer) return 0;
  await tx.query("DELETE FROM basket_holdings_latest");
  const [{ n }] = await tx.query<{ n: number }>(
    "WITH written AS (INSERT INTO basket_holdings_latest (hotkey, netuid, block_number, " +
      "alpha, spot_tao, realizable_tao) SELECT decode(r.hotkey, 'hex'), r.netuid, ?, " +
      "r.alpha::bigint, r.spot_tao::bigint, r.realizable_tao::bigint " +
      "FROM jsonb_to_recordset(?::jsonb) AS r(hotkey text, netuid integer, alpha text, " +
      "spot_tao text, realizable_tao text) RETURNING 1) SELECT count(*)::integer AS n FROM written",
    [block, JSON.stringify(rows)],
  );
  return n;
}

export function createPgMarketStore(database: MarketDatabase): MarketStore {
  // One fund's newest sample at or before a block (its newest when null):
  // one primary-key probe, (hotkey, block_number) descending. Every ORDER BY
  // over HISTORY_POINT_COLUMNS names the table's column: a bare
  // `block_number` binds to the text output alias, which sorts "1200"
  // before "300" and walks no index.
  const basketPointAt = async (key: string, block: number | null) => {
    const [row] = await database.read.query(
      `SELECT ${HISTORY_POINT_COLUMNS} FROM basket_samples ` +
        "WHERE hotkey = decode(?, 'hex') " +
        (block === null ? "" : "AND block_number <= ? ") +
        "ORDER BY basket_samples.block_number DESC LIMIT 1",
      block === null ? [key] : [key, block],
    );
    return row ?? null;
  };
  return Object.freeze({
    async writePoolSamples(
      block: number,
      observedAtMs: number,
      samples: readonly MarketSample[],
    ) {
      if (samples.length === 0) return 0;
      const names = SAMPLE_COLUMNS.map(([name]) => name);
      const [row] = await database.transaction(async (tx) => {
        const written = await tx.query<{ n: number }>(
          "WITH written AS (INSERT INTO pool_samples (block_number, observed_at, " +
            `${names.join(", ")}) SELECT ?, to_timestamp(?::double precision / 1000), ` +
            `${SAMPLE_COLUMNS.map(([name, type]) => castTo(name, type)).join(", ")} ` +
            `FROM jsonb_to_recordset(?::jsonb) AS r(${SAMPLE_COLUMNS.map(
              ([name, type]) => `${name} ${recordType(type)}`,
            ).join(
              ", ",
            )}) ON CONFLICT (netuid, block_number) DO NOTHING RETURNING 1) ` +
            "SELECT count(*)::integer AS n FROM written",
          [block, observedAtMs, JSON.stringify(samples)],
        );
        if (written[0]?.n > 0) await tx.query(POOL_DAY_ROLLUP, [block, block]);
        return written;
      });
      return row.n;
    },
    async missingChainMarks() {
      // Prefer daily closes, then work through the other archive hours.
      // Bound the selection before sorting so it cannot grow with chain age.
      const rows = await database.read.query<{
        block_number: string;
        block_hash: string;
      }>(
        "WITH candidates AS (SELECT block_number, block_hash, observed_at FROM chain_samples " +
          "WHERE spec_version IS NULL ORDER BY block_number DESC LIMIT 2160) " +
          "SELECT block_number::text, '0x' || encode(block_hash, 'hex') AS block_hash FROM candidates " +
          "ORDER BY ((observed_at AT TIME ZONE 'UTC')::date IS DISTINCT FROM " +
          "(SELECT (next.observed_at AT TIME ZONE 'UTC')::date FROM chain_samples next " +
          "WHERE next.block_number > candidates.block_number ORDER BY next.block_number LIMIT 1)) DESC, " +
          "candidates.block_number DESC LIMIT 24",
      );
      return rows.map(({ block_number, block_hash }) => ({
        block_number: Number(block_number),
        block_hash,
      }));
    },
    async fillChainMarks(read: MarketMarks) {
      const { sample } = read;
      const identity =
        "block_number = ? AND block_hash = decode(substr(?, 3), 'hex') " +
        "AND observed_at = to_timestamp(?::double precision / 1000)";
      const values = [read.block_number, read.block_hash, read.observed_at];
      const marks = [
        sample.root_basket_nav,
        sample.bag_index,
        sample.stake_index,
        sample.basket_trading_enabled,
      ];
      return database.transaction(async (tx) => {
        const updated = await tx.query(
          "UPDATE chain_samples SET spec_version = ?, " +
            "root_basket_nav = coalesce(root_basket_nav, ?::bigint), " +
            "bag_index = coalesce(bag_index, ?::numeric), " +
            "stake_index = coalesce(stake_index, ?::numeric), " +
            "basket_trading_enabled = coalesce(basket_trading_enabled, ?::boolean) " +
            "WHERE spec_version IS NULL AND " +
            identity +
            " AND (root_basket_nav IS NULL OR root_basket_nav = ?::bigint)" +
            " AND (bag_index IS NULL OR bag_index = ?::numeric)" +
            " AND (stake_index IS NULL OR stake_index = ?::numeric)" +
            " AND (basket_trading_enabled IS NULL OR basket_trading_enabled = ?::boolean) RETURNING 1",
          [sample.spec_version, ...marks, ...values, ...marks],
        );
        if (updated.length) return "filled" as const;
        const held = await tx.query(
          "SELECT 1 FROM chain_samples WHERE " +
            identity +
            " AND spec_version = ?" +
            " AND root_basket_nav IS NOT DISTINCT FROM ?::bigint" +
            " AND bag_index IS NOT DISTINCT FROM ?::numeric" +
            " AND stake_index IS NOT DISTINCT FROM ?::numeric" +
            " AND basket_trading_enabled IS NOT DISTINCT FROM ?::boolean",
          [...values, sample.spec_version, ...marks],
        );
        return held.length
          ? ("already_applied" as const)
          : ("conflict" as const);
      });
    },
    async writeChainSample(
      block: number,
      observedAtMs: number,
      sample: ChainSample,
    ) {
      const names = CHAIN_SAMPLE_COLUMNS.map(([name]) => name);
      const [row] = await database.transaction((tx) =>
        tx.query<{ n: number }>(
          "WITH written AS (INSERT INTO chain_samples (block_number, block_hash, observed_at, " +
            `${names.join(", ")}) SELECT ?, decode(substr(r.block_hash, 3), 'hex'), ` +
            "to_timestamp(?::double precision / 1000), " +
            `${CHAIN_SAMPLE_COLUMNS.map(([name, type]) => castTo(name, type)).join(", ")} ` +
            `FROM jsonb_to_record(?::jsonb) AS r(block_hash text, ${CHAIN_SAMPLE_COLUMNS.map(
              ([name, type]) => `${name} ${recordType(type)}`,
            ).join(
              ", ",
            )}) ON CONFLICT (block_number) DO NOTHING RETURNING 1) ` +
            "SELECT count(*)::integer AS n FROM written",
          [block, observedAtMs, JSON.stringify(sample)],
        ),
      );
      return row.n > 0;
    },
    async writeBasketSamples(
      block: number,
      observedAtMs: number,
      funds: readonly BasketFund[],
      holdings?: readonly BasketHolding[],
      receipt?: BasketReceipt,
    ) {
      if (funds.length === 0) return 0;
      const names = BASKET_COLUMNS.map(([name]) => name);
      const rows = funds.map((fund) => ({
        ...fund,
        hotkey: accountKeyHex(fund.hotkey),
      }));
      return database.transaction(async (tx) => {
        const [row] = await tx.query<{ n: number }>(
          "WITH written AS (INSERT INTO basket_samples (hotkey, block_number, observed_at, " +
            `${names.join(", ")}) SELECT decode(r.hotkey, 'hex'), ?, ` +
            "to_timestamp(?::double precision / 1000), " +
            `${BASKET_COLUMNS.map(([name, type]) => castTo(name, type)).join(", ")} ` +
            `FROM jsonb_to_recordset(?::jsonb) AS r(hotkey text, ${BASKET_COLUMNS.map(
              ([name, type]) => `${name} ${recordType(type)}`,
            ).join(", ")}) WHERE NOT EXISTS (SELECT 1 FROM basket_samples ` +
            "WHERE block_number > ?::bigint - ?::bigint AND block_number <= ?::bigint) " +
            "ON CONFLICT (hotkey, block_number) DO NOTHING RETURNING 1) " +
            "SELECT count(*)::integer AS n FROM written",
          [
            block,
            observedAtMs,
            JSON.stringify(rows),
            block,
            BASKET_SAMPLE_SPACING,
            block,
          ],
        );
        // The holdings' values move with the fund sample: replaced only when
        // this capture sampled, inside its transaction.
        if (!holdings || row.n === 0) return row.n;
        const held = await replaceHoldings(tx, block, holdings);
        // The receipt: what the capture read beside what this transaction
        // wrote, on the chain sample that is its identity.
        if (receipt)
          await tx.query(
            "UPDATE chain_samples SET basket_funds_expected = ?, basket_funds_received = ?, " +
              "basket_funds_priced = ?, basket_holdings_expected = ?, " +
              "basket_holdings_received = ?, basket_pricing_pages = ? " +
              "WHERE block_number = ?",
            [
              receipt.funds_expected,
              row.n,
              receipt.funds_priced,
              receipt.holdings_expected,
              held,
              receipt.pricing_pages,
              block,
            ],
          );
        return row.n + held;
      });
    },
    async replaceBasketHoldings(
      block: number,
      holdings: readonly BasketHolding[],
    ) {
      return database.transaction((tx) => replaceHoldings(tx, block, holdings));
    },
    async sampledRange(of: "pool_samples" | "basket_samples" = "pool_samples") {
      const [range] = await database.read.query<{
        oldest: string | null;
        newest: string | null;
      }>(
        "SELECT min(block_number)::text AS oldest, max(block_number)::text AS newest " +
          (of === "basket_samples"
            ? "FROM basket_samples"
            : "FROM pool_samples"),
      );
      return {
        oldest_block: range.oldest === null ? null : Number(range.oldest),
        newest_block: range.newest === null ? null : Number(range.newest),
      };
    },
    async baskets() {
      const capture = await basketCapture(database);
      if (!capture) return null;
      const funds = await database.read.query(
        `SELECT ${BASKET_FUND_COLUMNS} FROM basket_samples WHERE block_number = ? ` +
          "ORDER BY spot_nav_tao DESC, hotkey LIMIT ?",
        [capture.finalized_block, BASKET_FUND_CAP],
      );
      return { capture, funds };
    },
    async basket(accountHex: string) {
      if (!/^0x[0-9a-f]{64}$/.test(accountHex))
        throw new TypeError("Invalid market basket identity");
      const capture = await basketCapture(database);
      if (!capture) return null;
      const [fund] = await database.read.query(
        `SELECT ${BASKET_FUND_COLUMNS} FROM basket_samples ` +
          "WHERE block_number = ? AND hotkey = decode(?, 'hex')",
        [capture.finalized_block, accountHex.slice(2)],
      );
      if (!fund) return { capture, fund: null, holdings: [], targets: [] };
      const holdings = await database.read.query(
        "SELECT netuid, alpha::text AS quantity_atomic, " +
          "CASE WHEN netuid = 0 THEN 'rao' ELSE 'alpha_atomic' END AS quantity_unit, " +
          "spot_tao::text AS spot_value_rao, realizable_tao::text AS realizable_value_rao " +
          "FROM basket_holdings_latest WHERE hotkey = decode(?, 'hex') ORDER BY netuid",
        [accountHex.slice(2)],
      );
      // v497's funds hold no target weights: none is a measurement.
      return { capture, fund, holdings, targets: [] };
    },
    async subnetBaskets(netuid: number) {
      if (!Number.isInteger(netuid) || netuid < 0 || netuid > 65535)
        throw new TypeError("Invalid market basket subnet");
      const capture = await basketCapture(database);
      if (!capture) return null;
      // The holdings table keeps one capture whole (replaceBasketHoldings),
      // so its newest block is every row's; none held means no holdings
      // capture yet, which names no fund as holding anything.
      const [{ block }] = await database.read.query<{ block: string | null }>(
        "SELECT max(block_number)::text AS block FROM basket_holdings_latest",
      );
      if (block === null)
        return { capture, holdings_block: null, held: [], targeted: [] };
      // The fund's own NAV is read at the basket capture's block, which the
      // response names apart from the holdings' block.
      const held = await database.read.query(
        "SELECT '0x' || encode(h.hotkey, 'hex') AS hotkey, " +
          "h.alpha::text AS quantity_atomic, " +
          "CASE WHEN h.netuid = 0 THEN 'rao' ELSE 'alpha_atomic' END AS quantity_unit, " +
          "h.spot_tao::text AS spot_value_rao, h.realizable_tao::text AS realizable_value_rao, " +
          "s.spot_nav_tao::text AS fund_spot_nav_rao " +
          "FROM basket_holdings_latest h LEFT JOIN basket_samples s " +
          "ON s.hotkey = h.hotkey AND s.block_number = ? " +
          "WHERE h.netuid = ? ORDER BY h.spot_tao DESC, h.hotkey LIMIT ?",
        [capture.finalized_block, netuid, BASKET_FUND_CAP],
      );
      // v497's funds hold no target weights: none is a measurement.
      return { capture, holdings_block: block, held, targeted: [] };
    },
    async basketHistory(accountHex: string, range?: BasketHistoryRange | null) {
      if (!/^0x[0-9a-f]{64}$/.test(accountHex))
        throw new TypeError("Invalid market basket identity");
      if (range && !validRange(range))
        throw new TypeError("Invalid market basket range");
      const capture = await basketCapture(database);
      if (!capture) return null;
      const key = accountHex.slice(2);
      // The primary key (hotkey, block_number) answers both the newest
      // sample and the span behind it; newest first under the cap, so a
      // dense backfill drops the oldest points, never the newest.
      const points = await database.read.query(
        `SELECT ${HISTORY_POINT_COLUMNS} ` +
          "FROM basket_samples WHERE hotkey = decode(?, 'hex') AND block_number >= " +
          "(SELECT max(block_number) FROM basket_samples WHERE hotkey = decode(?, 'hex')) - ?::bigint " +
          "ORDER BY basket_samples.block_number DESC LIMIT ?",
        [key, key, BASKET_HISTORY_SPAN_BLOCKS, BASKET_HISTORY_POINT_CAP],
      );
      // The fund's coverage over the same span: each fund life (its stamped
      // first_block; NULL groups the provisional samples) with its first and
      // last sample there, and the holes between consecutive samples, newest
      // first. Both walk the primary key's range from the span's start, so
      // the rows read are the span's however old the fund is; its first
      // sample ever is one probe at the range's low end.
      const newest = points[0]?.block_number as string | undefined;
      const fromBlock =
        newest === undefined
          ? null
          : (BigInt(newest) > BigInt(BASKET_HISTORY_SPAN_BLOCKS)
              ? BigInt(newest) - BigInt(BASKET_HISTORY_SPAN_BLOCKS)
              : 0n
            ).toString();
      const lives =
        fromBlock === null
          ? []
          : await database.read.query(
              "SELECT first_block::text AS first_block, " +
                "min(block_number)::text AS first_sample_block, " +
                "max(block_number)::text AS last_sample_block, count(*)::int AS sample_count, " +
                "(extract(epoch FROM min(observed_at)) * 1000)::bigint::text AS first_observed_at_ms, " +
                "count(*) OVER ()::int AS life_count " +
                "FROM basket_samples WHERE hotkey = decode(?, 'hex') AND block_number >= ?::bigint " +
                "GROUP BY first_block ORDER BY min(block_number) LIMIT ?",
              [key, fromBlock, BASKET_COVERAGE_LIST_CAP],
            );
      const gaps =
        fromBlock === null
          ? []
          : await database.read.query(
              "SELECT after_block::text AS after_block, before_block::text AS before_block, " +
                "count(*) OVER ()::int AS gap_count, " +
                "max(before_block - after_block) OVER ()::text AS largest_gap_blocks " +
                "FROM (SELECT block_number AS after_block, " +
                "lead(block_number) OVER (ORDER BY block_number) AS before_block " +
                "FROM basket_samples WHERE hotkey = decode(?, 'hex') AND block_number >= ?::bigint) s " +
                "WHERE before_block - after_block > ? ORDER BY s.after_block DESC LIMIT ?",
              [
                key,
                fromBlock,
                BASKET_GAP_THRESHOLD_BLOCKS,
                BASKET_COVERAGE_LIST_CAP,
              ],
            );
      const [first = null] =
        fromBlock === null
          ? []
          : await database.read.query(
              "SELECT block_number::text AS block_number, " +
                "(extract(epoch FROM observed_at) * 1000)::bigint::text AS observed_at_ms " +
                "FROM basket_samples WHERE hotkey = decode(?, 'hex') " +
                "ORDER BY basket_samples.block_number LIMIT 1",
              [key],
            );
      const answer = {
        capture,
        points: points.reverse(),
        coverage: { from_block: fromBlock, first, lives, gaps },
      };
      // A custom window's two samples, only when one is asked for.
      return range
        ? {
            ...answer,
            range: {
              start: await basketPointAt(key, range.start),
              end: await basketPointAt(key, range.end),
            },
          }
        : answer;
    },
    async basketBenchmark(request: BasketBenchmarkRange) {
      if (!validBenchmark(request))
        throw new TypeError("Invalid market basket benchmark");
      const capture = await basketCapture(database);
      if (!capture) return null;
      // The newest sample block at or before a target, off migration 0078's
      // basket_samples_block index.
      const blockAt = async (block: number | string) => {
        const [{ at }] = await database.read.query<{ at: string | null }>(
          "SELECT max(block_number)::text AS at FROM basket_samples WHERE block_number <= ?",
          [block],
        );
        return at;
      };
      const end =
        request.blockEnd === null
          ? String(capture.finalized_block)
          : await blockAt(request.blockEnd);
      const none = {
        capture,
        end_block: end,
        start_block: null,
        start_target: null,
        rows: [],
      };
      if (end === null) return none;
      const target =
        request.blockStart ?? Number(end) - (request.windowBlocks as number);
      if (target < 0) return { ...none, start_target: String(target) };
      const start = await blockAt(target);
      if (start === null) return { ...none, start_target: String(target) };
      // Both blocks' rows, one capture each: every fund sampled at either.
      const rows = await database.read.query(
        `SELECT '0x' || encode(hotkey, 'hex') AS hotkey, ${HISTORY_POINT_COLUMNS} ` +
          "FROM basket_samples WHERE block_number IN (?, ?) " +
          "ORDER BY basket_samples.hotkey, basket_samples.block_number LIMIT ?",
        [start, end, 2 * BASKET_FUND_CAP],
      );
      return {
        capture,
        end_block: end,
        start_block: start,
        start_target: String(target),
        rows,
      };
    },
    async basketCoverage() {
      const capture = await basketCapture(database);
      if (!capture) return null;
      // The sampled blocks over the history span before the newest capture,
      // walked one index probe at a time (a loose index scan on
      // basket_samples_block): the store holds every fund at every block, so
      // a DISTINCT would read every row to find a few hundred. The span
      // bounds the walk, so it costs the same however far back the store
      // reaches; the first block ever is one probe at the index's low end.
      const finalized = BigInt(String(capture.finalized_block));
      const span = BigInt(BASKET_HISTORY_SPAN_BLOCKS);
      const fromBlock = (finalized > span ? finalized - span : 0n).toString();
      // A capture is a sampled block, so the span holds one at least: the
      // store object is always built, and the gap list is never null.
      const [{ store, gaps }] = await database.read.query<{
        store: Record<string, unknown>;
        gaps: Record<string, unknown>[];
      }>(
        "WITH RECURSIVE walk AS (" +
          "(SELECT block_number FROM basket_samples WHERE block_number >= ?::bigint " +
          "ORDER BY block_number LIMIT 1) " +
          "UNION ALL SELECT (SELECT s.block_number FROM basket_samples s " +
          "WHERE s.block_number > walk.block_number ORDER BY s.block_number LIMIT 1) " +
          "FROM walk WHERE walk.block_number IS NOT NULL), " +
          "sampled AS (SELECT block_number AS after_block, " +
          "lead(block_number) OVER (ORDER BY block_number) AS before_block " +
          "FROM walk WHERE block_number IS NOT NULL) " +
          "SELECT (SELECT json_build_object(" +
          "'first_sample_block', (SELECT block_number FROM basket_samples " +
          "ORDER BY block_number LIMIT 1)::text, " +
          "'first_sample_observed_at_ms', (SELECT (extract(epoch FROM observed_at) * 1000)::bigint " +
          "FROM basket_samples ORDER BY block_number LIMIT 1)::text, " +
          "'span_from_block', ?::bigint::text, " +
          "'newest_sample_block', max(after_block)::text, " +
          "'sample_block_count', count(*)::int, " +
          "'gap_count', count(*) FILTER (WHERE before_block - after_block > ?)::int, " +
          "'largest_gap_blocks', max(before_block - after_block) " +
          "FILTER (WHERE before_block - after_block > ?)::text) FROM sampled) AS store, " +
          "(SELECT coalesce(json_agg(json_build_object(" +
          "'after_block', g.after_block::text, 'before_block', g.before_block::text) " +
          "ORDER BY g.after_block DESC), '[]'::json) FROM (" +
          "SELECT after_block, before_block FROM sampled " +
          "WHERE before_block - after_block > ? ORDER BY after_block DESC LIMIT ?) g) AS gaps",
        [
          fromBlock,
          fromBlock,
          BASKET_GAP_THRESHOLD_BLOCKS,
          BASKET_GAP_THRESHOLD_BLOCKS,
          BASKET_GAP_THRESHOLD_BLOCKS,
          BASKET_COVERAGE_LIST_CAP,
        ],
      );
      // Each fund at the newest capture, with its first sample ever: one
      // primary-key probe per fund.
      const funds = await database.read.query(
        "SELECT '0x' || encode(c.hotkey, 'hex') AS hotkey, " +
          "c.first_block::text AS fund_first_block, " +
          "f.block_number::text AS first_sample_block, " +
          "(extract(epoch FROM f.observed_at) * 1000)::bigint::text AS first_observed_at_ms " +
          "FROM basket_samples c CROSS JOIN LATERAL (" +
          "SELECT s.block_number, s.observed_at FROM basket_samples s " +
          "WHERE s.hotkey = c.hotkey ORDER BY s.block_number LIMIT 1) f " +
          "WHERE c.block_number = ? ORDER BY f.block_number, c.hotkey LIMIT ?",
        [capture.finalized_block, BASKET_FUND_CAP],
      );
      return { capture, store, gaps, funds };
    },
    async anchorTaoUsdFeed(state: TaoUsdFeedState) {
      return database.transaction(async (tx) => {
        await tx.query("SELECT pg_advisory_xact_lock(?::bigint)", [FEEDS_LOCK]);
        const [held] = await tx.query<{ accepted: string | null }>(
          "SELECT accepted::text AS accepted FROM tao_usd_feeds WHERE fed_at = ?",
          [state.fedAt],
        );
        await tx.query(
          "INSERT INTO tao_usd_feeds (fed_at, feed, accepted) VALUES (?, ?::numeric, ?::numeric) " +
            "ON CONFLICT (fed_at) DO UPDATE SET feed = EXCLUDED.feed, accepted = EXCLUDED.accepted",
          [state.fedAt, state.feed, state.accepted],
        );
        // A folded price the chain's own storage names otherwise is a
        // disagreement the build must surface, not overwrite in silence.
        return {
          disagreed:
            held !== undefined &&
            held.accepted !== null &&
            held.accepted !== state.accepted,
        };
      });
    },
    async writeTaoUsd(row: TaoUsdIndexRow) {
      const [written] = await database.transaction((tx) =>
        tx.query<{ n: number }>(
          "WITH w AS (INSERT INTO tao_usd (eth_block, observed_at, usd_per_tao, price_basis, eth_usd, " +
            "pool_count, pools) VALUES (?, to_timestamp(?::double precision / 1000), ?::numeric, ?, " +
            "?::numeric, ?, ?::jsonb) ON CONFLICT (eth_block) DO NOTHING RETURNING 1) " +
            "SELECT count(*)::integer AS n FROM w",
          [
            row.block_number,
            row.observed_at,
            row.usd_per_tao === null ? null : String(row.usd_per_tao),
            row.price_basis,
            row.eth_usd === null ? null : String(row.eth_usd),
            row.pool_count,
            JSON.stringify(row.pools),
          ],
        ),
      );
      return written.n > 0;
    },
    buildCandles({ sliceHours = 6, budgetMs = 20_000, now = Date.now } = {}) {
      return runSlices(database, (tx) => buildCandleSlice(tx, sliceHours), {
        budgetMs,
        now,
      });
    },
    buildCandles5m({ sliceHours = 6, budgetMs = 10_000, now = Date.now } = {}) {
      return runSlices(
        database,
        (tx) => buildCandleSlice(tx, sliceHours, FIVE_MINUTE),
        { budgetMs, now },
      );
    },
    buildTaoUsdFeeds({
      sliceBlocks = 50_400,
      budgetMs = 10_000,
      now = Date.now,
      anchorBefore,
    }: {
      sliceBlocks?: number;
      budgetMs?: number;
      now?: () => number;
      anchorBefore?: TaoUsdAnchorReader;
    } = {}) {
      const anchor = { read: anchorBefore ?? null };
      return runSlices(
        database,
        (tx) => buildFeedSlice(tx, sliceBlocks, anchor),
        { budgetMs, now },
      );
    },
    async coverage(family: "candles" | "candles_5m" | "tao_usd_feeds") {
      return coverageOf(await database.read.query(COVERAGE_SQL, [family]));
    },
    async candles(
      netuid: number,
      {
        bucketMs,
        originMs = 0,
        sinceMs,
        untilMs,
        limit = MARKET_CANDLE_READ_LIMIT,
      }: {
        bucketMs: number;
        originMs?: number;
        sinceMs: number;
        untilMs?: number;
        limit?: number;
      },
    ) {
      if (!Number.isInteger(netuid) || netuid < 0 || netuid > 65535)
        throw new TypeError("Invalid market subnet identity");
      // A width under an hour rolls up the five-minute table, every other the
      // hourly one; either way the width is whole buckets of its table.
      const grain = bucketMs < HOUR_MS ? FIVE_MINUTE : HOURLY;
      if (
        !Number.isInteger(bucketMs) ||
        bucketMs < grain.binMs ||
        bucketMs % grain.binMs
      )
        throw new TypeError("Invalid market candle interval");
      // An origin off the table's bin would split one of its candles across
      // two buckets.
      if (
        !Number.isInteger(originMs) ||
        originMs < 0 ||
        originMs >= bucketMs ||
        originMs % grain.binMs
      )
        throw new TypeError("Invalid market candle origin");
      const rows = await database.read.query<{
        bucket_start: string;
        open: string;
        high: string;
        low: string;
        close: string;
        volume_alpha: string;
        volume_tao: string;
        event_count: number;
      }>(
        "SELECT (extract(epoch FROM date_bin(make_interval(secs => ?), bucket, " +
          "to_timestamp(?::double precision / 1000))) * 1000)" +
          "::bigint::text AS bucket_start, (array_agg(open ORDER BY bucket))[1]::text AS open, " +
          "max(high)::text AS high, min(low)::text AS low, " +
          "(array_agg(close ORDER BY bucket DESC))[1]::text AS close, " +
          "sum(buy_alpha + sell_alpha)::text AS volume_alpha, sum(buy_tao + sell_tao)::text AS volume_tao, " +
          `sum(buys + sells)::integer AS event_count FROM ${grain.table} WHERE netuid = ? ` +
          "AND bucket >= date_bin(make_interval(secs => ?), to_timestamp(?::double precision / 1000), " +
          "to_timestamp(?::double precision / 1000)) " +
          (untilMs === undefined
            ? ""
            : "AND bucket < to_timestamp(?::double precision / 1000) ") +
          "GROUP BY 1 ORDER BY 1 DESC LIMIT ?",
        [
          bucketMs / 1000,
          originMs,
          netuid,
          bucketMs / 1000,
          sinceMs,
          originMs,
          ...(untilMs === undefined ? [] : [untilMs]),
          limit,
        ],
      );
      return rows.map((row) => ({
        ...row,
        bucket_start: Number(row.bucket_start),
      }));
    },
    async flow(
      netuid: number,
      { sinceMs, untilMs }: { sinceMs: number; untilMs: number },
    ) {
      if (!Number.isInteger(netuid) || netuid < 0 || netuid > 65535)
        throw new TypeError("Invalid market subnet identity");
      const [row] = await database.read.query<{
        staked: string | null;
        unstaked: string | null;
        stake_events: number | null;
        unstake_events: number | null;
      }>(
        "SELECT sum(buy_tao)::text AS staked, sum(sell_tao)::text AS unstaked, " +
          "sum(buys)::integer AS stake_events, sum(sells)::integer AS unstake_events " +
          "FROM candles WHERE netuid = ? AND bucket >= to_timestamp(?::double precision / 1000) " +
          "AND bucket < to_timestamp(?::double precision / 1000)",
        [netuid, sinceMs, untilMs],
      );
      return {
        staked: row?.staked ?? "0",
        unstaked: row?.unstaked ?? "0",
        stake_events: row?.stake_events ?? 0,
        unstake_events: row?.unstake_events ?? 0,
      };
    },
  });
}
