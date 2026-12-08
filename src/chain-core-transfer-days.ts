// Native-TAO transfers across the whole chain per UTC day
// (GET /api/v1/chain/transfers/daily), from the chain core's transfer spans.
// Shared by the REST handler, the MCP tool and the GraphQL field, so the
// three surfaces cannot drift.
//
// WHAT A DAY IS. A UTC day is the blocks from the first block produced at or
// after its midnight up to, not including, the first produced at or after the
// next midnight (chain.blocks' own times, through blocks_produced_at, one
// index probe per midnight). A block with no time of its own falls in the day
// of the newest timed block below it. Today is still being produced, so the
// series is the requested number of whole days ending yesterday.
//
// WHERE IT IS READ FROM, AND WHY THAT IS BOUNDED. chain.transfer_pair_spans
// (migration 0105) folds every Transfer into one row per (1,000-block span,
// sender, recipient, valued). Spans do not align to days, so a day is:
//
//   - its WHOLE spans (span * 1000 at or after the day's first block, and
//     (span + 1) * 1000 at or before its end), read from the spans through
//     their key, the span range bounded by constants; and
//   - its EDGE blocks, the parts of the spans its two midnights fall in,
//     read from the account index (chain.account_events) per Transfer event,
//     each edge a constant block range of at most 999 blocks. A midnight's
//     two edges are adjacent, so they are read as one range: at most 1,000
//     blocks a midnight, 1,000 x (days + 1) for a request.
//
// That is the window reader's own split (src/chain-core-transfers.ts),
// applied at each midnight instead of once. Nothing scans history: the spans
// are read by span range and the account index by block range, both within
// the request's days, and the days are capped (CHAIN_TRANSFERS_DAILY_DAYS_MAX
// in src/route-limits.ts says why at 90).
//
// DISTINCT PARTIES ARE EXACT. A span row is attributed to a day only when the
// whole span lies inside the day, and an edge event to the day its block is
// in, so every row read belongs to exactly one day. A day's distinct senders
// and receivers are then a COUNT(DISTINCT) over that day's rows, span rows
// and edge events together -- never a sum across spans -- so an account that
// sent in several spans of one day counts once.
//
// THE SAME COUNTING AS /chain/transfers. transfer_count is every Transfer
// event (spans' transfers summed, each edge event one), volume is the
// amounts summed in rao and read as TAO once, and the distinct counts skip a
// transfer with no sender or no recipient, as the lanes' statements do.
//
// WHAT IS COVERED. A day is a row only when the chain core holds it whole:
// its first block's predecessor and its last block lie inside the account
// index's complete range (chain.coverage), and every block of it lies above
// the spans' fill, which folds the rows held before 0105 newest first. A
// covered day with no transfer is a measured zero row. Any other day is left
// out, never zeroed, and coverage_complete is false.
//
// A HELD DAY IS READ ONCE. Each row is a whole UTC day that ended before the
// read, and a day is a row only when every block of it is indexed and above
// the fill, so once the core holds a day whole its totals never change. The
// process keeps each such day's totals by its block range and a repeat read
// queries only the days it has not kept: the newest day or two, never the
// whole window (each read was about ten seconds of span rows sorted for its
// distinct counts). A day ending within KEEP_BELOW_HEAD blocks of the indexed
// head is not kept, so a reorg the index has yet to replay cannot pin a
// wrong total, and the keep is bounded at KEPT_MAX days, oldest use first out.
//
// A KEPT DAY OUTLIVES THE PROCESS. The keep is written to the generated
// artifact store (ops.generated_artifacts, KEPT_ARTIFACT_KEY) whenever a read
// keeps a new day, and a process's first read restores it, so a restart or a
// new image does not pay the whole window again: before this, every pin's
// first read sorted a month of span rows (8.6 s on 2026-12-08). A day's
// totals are final data, so the stored ones are the numbers a recount gives;
// KEPT_ARTIFACT_VERSION changes with what a day's totals mean, and a stored
// keep of another version, or one that does not parse whole, is not read.
// Each write is a whole snapshot of this process's keep, so two processes
// writing at once lose at most a day the other kept, which the next read
// counts again. Neither the restore nor the write can fail a read.
//
// THE DECLINE IS NULL. No chain store bound, a failed read, or no
// account-event coverage row is `rows: []` with every count null and
// `degraded`.
import { chainViewsStore, type ChainViewsStore } from "./chain-core-read.ts";
import {
  selectedGeneratedArtifactStore,
  type GeneratedArtifactStore,
} from "./generated-artifact-store.ts";
import {
  CHAIN_CORE_TRANSFER_SPAN,
  wholeNumber,
} from "./chain-core-transfers.ts";
import { raoBigToTao } from "./lib/rao.ts";
import { registerModuleStateReset } from "./module-state-registry.ts";
import {
  CHAIN_TRANSFERS_DAILY_DAYS_DEFAULT,
  CHAIN_TRANSFERS_DAILY_DAYS_MAX,
} from "./route-limits.ts";
import type {
  ChainTransferDay,
  ChainTransfersDailyArtifact,
} from "../schemas-src/routes/chain-transfers-daily.ts";

const DAY_MS = 86_400_000;
const SPAN = CHAIN_CORE_TRANSFER_SPAN;
/** The only network the route serves: the chain core holds finney alone. */
const NETWORK = "finney";
/** Blocks a day's end must lie below the indexed head before its totals are
 * kept: 300 blocks is an hour, far past Subtensor's finality. */
export const KEEP_BELOW_HEAD = 300;
/** Days kept at most: the 90-day ceiling's window many times over. */
export const KEPT_MAX = 512;
/** Where the keep persists, in the generated artifact store. */
export const KEPT_ARTIFACT_KEY = `chain-transfer-days/${NETWORK}`;
/** What a stored keep's totals mean: a change to a day's definition or its
 * counting changes this, so no total counted the old way is served. */
export const KEPT_ARTIFACT_VERSION = 1;

/**
 * The days a request resolves to: a whole number in [1, MAX], the default
 * for anything that is not a number of at least one. REST rejects an
 * out-of-range `days` before the handler runs and MCP and GraphQL clamp an
 * over-ceiling one at dispatch, so this is the last bound, not the first.
 */
export function chainTransfersDailyDays(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 1)
    return CHAIN_TRANSFERS_DAILY_DAYS_DEFAULT;
  return Math.min(CHAIN_TRANSFERS_DAILY_DAYS_MAX, Math.floor(value));
}

const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** The requested days: `days` whole UTC days ending the day before `nowMs`.
 * `firstMs` is the first day's midnight. */
export function chainTransfersDailyWindow(days: number, nowMs: number) {
  const todayMs = Math.floor(nowMs / DAY_MS) * DAY_MS;
  const firstMs = todayMs - days * DAY_MS;
  return {
    firstMs,
    firstDay: isoDay(firstMs),
    lastDay: isoDay(todayMs - DAY_MS),
  };
}

/** (first midnight ms, network, days): one row per midnight i in 0..days,
 * the first block produced at or after it (null past the newest), each row
 * carrying the account index's complete range, the block the spans' fill has
 * still to fold down from (null once done) and the head block's time. No row
 * before the account-event coverage exists. */
const BOUNDS_SQL =
  "SELECT g.i, (SELECT b.block_number FROM chain.blocks b WHERE b.network_id = w.network_id " +
  "AND b.produced_at >= to_timestamp((?::float8 + g.i::float8 * 86400000) / 1000) " +
  "ORDER BY b.produced_at LIMIT 1)::text AS first_block, w.floor, w.head, w.pending, w.head_ms " +
  "FROM (SELECT c.network_id, c.complete_from::text AS floor, c.complete_through::text AS head, " +
  "(SELECT f.pending_through FROM chain.transfer_pair_fill f WHERE f.network_id = c.network_id " +
  "AND f.pending_through >= f.first_block)::text AS pending, " +
  "(SELECT chain.epoch_ms(COALESCE(b.produced_at, b.observed_at)) FROM chain.blocks b " +
  "WHERE b.network_id = c.network_id AND b.block_number = c.complete_through)::text AS head_ms " +
  "FROM chain.coverage c WHERE c.network_id = ? AND c.family = 'account_events') w " +
  "CROSS JOIN generate_series(0, ?::int) AS g(i) ORDER BY g.i";

/** One covered day: its index among the requested days and its blocks
 * [from, to), with its whole spans [firstSpan, endSpan) (empty when the day
 * holds none). */
export interface TransferDayRange {
  index: number;
  from: number;
  to: number;
  firstSpan: number;
  endSpan: number;
}

/** What one request reads: the covered days, the span range bounding their
 * whole spans, and the edge block ranges [from, to) read from the account
 * index. */
export interface TransferDayPlan {
  days: TransferDayRange[];
  spans: { from: number; to: number };
  edges: Array<{ from: number; to: number }>;
}

/** The account index's complete range and the spans' pending fill. */
export interface TransferDayCoverage {
  floor: number;
  head: number;
  /** The fill has folded the blocks above this; null once it is done. */
  pending: number | null;
}

/** The lowest block a day may start at and still be read whole. */
export function transferDayFloor(coverage: TransferDayCoverage): number {
  return coverage.pending === null
    ? coverage.floor
    : Math.max(coverage.floor, coverage.pending + 1);
}

/**
 * The covered days and what reading them takes, from the requested days'
 * midnight blocks (`bounds[i]` is day i's first block, `bounds[days]` the
 * first block after the last day; null past the newest block). Pure.
 */
export function planTransferDays(
  bounds: readonly (number | null)[],
  coverage: TransferDayCoverage,
): TransferDayPlan {
  const floor = transferDayFloor(coverage);
  const days: TransferDayRange[] = [];
  for (let index = 0; index + 1 < bounds.length; index += 1) {
    const from = bounds[index];
    const to = bounds[index + 1];
    if (from == null || to == null || to < from) continue;
    // The day's first block is known to be its first only when the block
    // below it is held too (or it is genesis), and every block of it is
    // above the spans' fill: a day the coverage starts in part-way is not
    // measured.
    const startHeld = from === 0 ? floor === 0 : from - 1 >= floor;
    if (!startHeld) continue;
    // And its last block has been indexed.
    if (to - 1 > coverage.head) continue;
    const firstSpan = Math.ceil(from / SPAN);
    const endSpan = Math.max(firstSpan, Math.floor(to / SPAN));
    days.push({ index, from, to, firstSpan, endSpan });
  }
  return { days, ...transferDayReads(days) };
}

/** What reading `days` takes: the span range bounding their whole spans and
 * the edge block ranges [from, to) read from the account index. Pure. */
export function transferDayReads(
  days: readonly TransferDayRange[],
): Omit<TransferDayPlan, "days"> {
  const segments: Array<{ from: number; to: number }> = [];
  for (const day of days) {
    if (day.firstSpan < day.endSpan) {
      if (day.from < day.firstSpan * SPAN)
        segments.push({ from: day.from, to: day.firstSpan * SPAN });
      if (day.endSpan * SPAN < day.to)
        segments.push({ from: day.endSpan * SPAN, to: day.to });
    } else if (day.from < day.to) {
      segments.push({ from: day.from, to: day.to });
    }
  }
  // A midnight's two edges are one range: the span it falls in.
  const edges: Array<{ from: number; to: number }> = [];
  for (const segment of segments) {
    const last = edges.at(-1);
    if (last && last.to === segment.from) last.to = segment.to;
    else edges.push({ ...segment });
  }
  const whole = days.filter((day) => day.firstSpan < day.endSpan);
  const spans = whole.length
    ? {
        from: Math.min(...whole.map((day) => day.firstSpan)),
        to: Math.max(...whole.map((day) => day.endSpan)),
      }
    : { from: 0, to: 0 };
  return { spans, edges };
}

/** The statement reading a plan's days, and its values. Each day's row
 * comes back even when it holds no transfer: a measured zero. */
export function transferDaysStatement(plan: TransferDayPlan): {
  text: string;
  values: unknown[];
} {
  const values: unknown[] = [];
  const dayRows = plan.days.map((day) => {
    values.push(day.index, day.from, day.to, day.firstSpan, day.endSpan);
    return "(?::int, ?::bigint, ?::bigint, ?::int, ?::int)";
  });
  let text =
    `WITH d (day, lo, hi, first_span, end_span) AS (VALUES ${dayRows.join(", ")}), ` +
    // Each whole span's day, so the spans join on their key's span column.
    "s (day, span) AS (SELECT d.day, g.span FROM d " +
    "CROSS JOIN LATERAL generate_series(d.first_span, d.end_span - 1) AS g(span)), " +
    "r (day, sender, recipient, n, rao) AS (" +
    "SELECT s.day, t.sender, t.recipient, t.transfers::bigint, t.amount_rao " +
    "FROM chain.transfer_pair_spans t JOIN s ON s.span = t.span " +
    "WHERE t.network_id = ? AND t.span >= ? AND t.span < ?";
  values.push(NETWORK, plan.spans.from, plan.spans.to);
  if (plan.edges.length) {
    const arms = plan.edges.map((edge) => {
      values.push(NETWORK, edge.from, edge.to);
      return (
        "SELECT e.block_number, e.hotkey, e.coldkey, e.amount_rao FROM chain.account_events e " +
        "WHERE e.network_id = ? AND e.block_number >= ? AND e.block_number < ? " +
        "AND e.kind = ANY(chain.transfer_kinds())"
      );
    });
    text +=
      " UNION ALL SELECT d.day, e.hotkey, e.coldkey, 1::bigint, e.amount_rao::numeric " +
      `FROM (${arms.join(" UNION ALL ")}) e ` +
      "JOIN d ON e.block_number >= d.lo AND e.block_number < d.hi";
  }
  text +=
    ") SELECT d.day, COALESCE(sum(r.n), 0)::text AS transfer_count, " +
    "COALESCE(sum(r.rao), 0)::text AS volume_rao, " +
    "count(DISTINCT r.sender)::text AS unique_senders, " +
    "count(DISTINCT r.recipient)::text AS unique_receivers " +
    "FROM d LEFT JOIN r ON r.day = d.day GROUP BY d.day ORDER BY d.day";
  return { text, values };
}

/** One covered day's totals, its volume in rao. */
export interface TransferDayTotals {
  index: number;
  transfer_count: number;
  volume_rao: bigint;
  unique_senders: number;
  unique_receivers: number;
}

export interface ChainTransferDaysRead {
  days: number;
  firstMs: number;
  coverageFromBlock: number;
  /** The coverage head's block time, epoch ms, or null. */
  observedMs: number | null;
  rows: TransferDayTotals[];
}

type BoundsRow = {
  i: unknown;
  first_block: string | null;
  floor: string;
  head: string;
  pending: string | null;
  head_ms: string | null;
};
type DayRow = {
  day: unknown;
  transfer_count: string;
  volume_rao: string;
  unique_senders: string;
  unique_receivers: string;
};

/** A count the statement returned as text; a malformed one fails the read. */
function count(value: unknown): number {
  const n = wholeNumber(value);
  if (n === null) throw new TypeError(`not a count: ${String(value)}`);
  return n;
}

type KeptTotals = Omit<TransferDayTotals, "index">;

/** Held days' totals by block range, oldest use first. */
const kept = new Map<string, KeptTotals>();
/** The stored keep's restore, once per process. */
let restored: Promise<void> | null = null;
registerModuleStateReset("src/chain-core-transfer-days.ts", () => {
  kept.clear();
  restored = null;
});

const keptKey = (day: TransferDayRange) => `${day.from}:${day.to}`;

function keptDay(day: TransferDayRange): KeptTotals | undefined {
  const key = keptKey(day);
  const totals = kept.get(key);
  if (totals) {
    kept.delete(key);
    kept.set(key, totals);
  }
  return totals;
}

function keepDay(day: TransferDayRange, row: TransferDayTotals): void {
  kept.set(keptKey(day), {
    transfer_count: row.transfer_count,
    volume_rao: row.volume_rao,
    unique_senders: row.unique_senders,
    unique_receivers: row.unique_receivers,
  });
  if (kept.size > KEPT_MAX) kept.delete(kept.keys().next().value as string);
}

const KEPT_KEY = /^(0|[1-9]\d*):([1-9]\d*)$/;
const RAO = /^(0|[1-9]\d*)$/;
const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** The keep as the artifact stores it: each day as [key, transfers, rao,
 * senders, receivers], oldest use first. */
export function keptArtifact(): string {
  return JSON.stringify({
    version: KEPT_ARTIFACT_VERSION,
    days: [...kept].map(([key, t]) => [
      key,
      t.transfer_count,
      t.volume_rao.toString(),
      t.unique_senders,
      t.unique_receivers,
    ]),
  });
}

/** A stored keep's days, or null when it is another version or any part of
 * it does not parse: a keep is read whole or not at all. Pure. */
export function parseKeptArtifact(
  value: unknown,
): Array<[string, KeptTotals]> | null {
  if (typeof value !== "object" || value === null) return null;
  const { version, days } = value as { version?: unknown; days?: unknown };
  if (version !== KEPT_ARTIFACT_VERSION || !Array.isArray(days)) return null;
  const parsed: Array<[string, KeptTotals]> = [];
  for (const day of days as unknown[]) {
    if (!Array.isArray(day) || day.length !== 5) return null;
    const [key, transfers, rao, senders, receivers] = day as unknown[];
    const range = typeof key === "string" ? KEPT_KEY.exec(key) : null;
    if (!range || Number(range[1]) >= Number(range[2])) return null;
    if (!isCount(transfers) || !isCount(senders) || !isCount(receivers))
      return null;
    if (typeof rao !== "string" || !RAO.test(rao)) return null;
    parsed.push([
      range[0],
      {
        transfer_count: transfers,
        volume_rao: BigInt(rao),
        unique_senders: senders,
        unique_receivers: receivers,
      },
    ]);
  }
  return parsed.slice(-KEPT_MAX);
}

/** This process's first read takes the stored keep under what it has kept
 * itself, once; an unreadable or failed store leaves the keep as it was. */
function restoreKept(artifacts: GeneratedArtifactStore): Promise<void> {
  restored ??= (async () => {
    let days: Array<[string, KeptTotals]> | null = null;
    try {
      days = parseKeptArtifact(await artifacts.get(KEPT_ARTIFACT_KEY));
    } catch (error) {
      console.error("chain transfer days keep restore failed:", error);
    }
    if (!days) return;
    const own = [...kept];
    kept.clear();
    for (const [key, totals] of [...days, ...own]) {
      kept.delete(key);
      kept.set(key, totals);
    }
    while (kept.size > KEPT_MAX)
      kept.delete(kept.keys().next().value as string);
  })();
  return restored;
}

/** Store the keep after a read kept a new day. A failed write is logged:
 * the read it follows already has its rows. */
async function storeKept(artifacts: GeneratedArtifactStore): Promise<void> {
  try {
    await artifacts.put(KEPT_ARTIFACT_KEY, keptArtifact());
  } catch (error) {
    console.error("chain transfer days keep write failed:", error);
  }
}

/** The requested days from the chain core, or null when it holds no
 * account-event coverage to read them against. */
export async function readChainTransferDays(
  store: ChainViewsStore,
  days: number,
  nowMs: number,
  artifacts?: GeneratedArtifactStore,
): Promise<ChainTransferDaysRead | null> {
  const { firstMs } = chainTransfersDailyWindow(days, nowMs);
  const bounds = await store.query<BoundsRow>(BOUNDS_SQL, [
    firstMs,
    NETWORK,
    days,
  ]);
  const [first] = bounds;
  if (!first) return null;
  const coverage: TransferDayCoverage = {
    floor: count(first.floor),
    head: count(first.head),
    pending: first.pending == null ? null : count(first.pending),
  };
  const blocks = bounds.map((row) =>
    row.first_block == null ? null : count(row.first_block),
  );
  const plan = planTransferDays(blocks, coverage);
  const read: ChainTransferDaysRead = {
    days,
    firstMs,
    coverageFromBlock: transferDayFloor(coverage),
    observedMs: first.head_ms == null ? null : count(first.head_ms),
    rows: [],
  };
  if (artifacts) await restoreKept(artifacts);
  const missing: TransferDayRange[] = [];
  for (const day of plan.days) {
    const totals = keptDay(day);
    if (totals) read.rows.push({ index: day.index, ...totals });
    else missing.push(day);
  }
  if (missing.length === 0) return read;
  const statement = transferDaysStatement({
    days: missing,
    ...transferDayReads(missing),
  });
  const rows = await store.query<DayRow>(statement.text, statement.values);
  const planned = new Map(missing.map((day) => [day.index, day]));
  let keptNew = false;
  const fresh = rows.map((row) => {
    const index = count(row.day);
    const day = planned.get(index);
    if (!day) throw new RangeError(`not a planned day: ${index}`);
    if (!/^-?\d+$/.test(String(row.volume_rao)))
      throw new TypeError(`not a rao sum: ${String(row.volume_rao)}`);
    const totals: TransferDayTotals = {
      index,
      transfer_count: count(row.transfer_count),
      volume_rao: BigInt(row.volume_rao),
      unique_senders: count(row.unique_senders),
      unique_receivers: count(row.unique_receivers),
    };
    if (day.to + KEEP_BELOW_HEAD <= coverage.head) {
      keepDay(day, totals);
      keptNew = true;
    }
    return totals;
  });
  if (fresh.length !== missing.length)
    throw new RangeError("a planned day came back without its row");
  if (keptNew && artifacts) await storeKept(artifacts);
  read.rows = [...read.rows, ...fresh].sort((a, b) => a.index - b.index);
  return read;
}

/**
 * The requested days, or null.
 *
 * Null for "no chain store bound", for a read that failed, and for a core
 * with no account-event coverage -- each renders as the same schema-stable
 * decline, because a caller cannot act differently on them and an empty
 * series would read as a measurement.
 */
export async function loadChainTransferDays(
  env: unknown,
  days: unknown,
  nowMs: number = Date.now(),
): Promise<ChainTransferDaysRead | null> {
  const store = chainViewsStore(env);
  if (!store) return null;
  try {
    return await readChainTransferDays(
      store,
      chainTransfersDailyDays(days),
      nowMs,
      selectedGeneratedArtifactStore(env),
    );
  } catch (error) {
    console.error("chain transfer days read failed:", error);
    return null;
  }
}

/** The series. Pure: the same read gives the same payload. A null read is
 * the decline. */
export function buildChainTransfersDaily(
  read: ChainTransferDaysRead | null,
  days: unknown,
  nowMs: number = Date.now(),
): ChainTransfersDailyArtifact {
  if (read === null) {
    const requested = chainTransfersDailyDays(days);
    const window = chainTransfersDailyWindow(requested, nowMs);
    return {
      schema_version: 1,
      days: requested,
      first_day: window.firstDay,
      last_day: window.lastDay,
      observed_at: null,
      coverage_from_block: null,
      coverage_complete: null,
      day_count: null,
      rows: [],
      degraded: { reason: "unavailable" },
    };
  }
  const rows: ChainTransferDay[] = read.rows.map((row) => ({
    date: isoDay(read.firstMs + row.index * DAY_MS),
    transfer_count: row.transfer_count,
    volume_tao: raoBigToTao(row.volume_rao),
    unique_senders: row.unique_senders,
    unique_receivers: row.unique_receivers,
  }));
  return {
    schema_version: 1,
    days: read.days,
    first_day: isoDay(read.firstMs),
    last_day: isoDay(read.firstMs + (read.days - 1) * DAY_MS),
    observed_at:
      read.observedMs !== null && read.observedMs > 0
        ? new Date(read.observedMs).toISOString()
        : null,
    coverage_from_block: read.coverageFromBlock,
    coverage_complete: rows.length === read.days,
    day_count: rows.length,
    rows,
  };
}
