// An account's events from the chain core's base table (migrations 0063 and
// 0068).
//
// A read of chain.account_events by coldkey or hotkey over the compressed
// window checks a Bloom filter on every compressed batch it may touch, each
// stored out of line, so a sparse account's page read the window: 1.6 to
// 3.2 s cold, growing toward genesis. chain.account_event_spans holds each
// 100-block span an account's events are in, by side. A read here walks the
// account's own spans newest first, merges adjacent ones into block ranges,
// and reads each range bounded by its blocks as constants, so the columnstore
// opens only the batches those blocks are in: one or two a span.
//
// A page reads ranges in groups of 1, 2, 4, ... until it is full: a busy
// account fills from its newest range, a sparse one reaches its page in a few
// statements. Every predicate the feed carries is applied inside each range,
// before its LIMIT; the rendering (kind name, SS58, TAO text, block time) is
// one lookup a row, so the planner never joins a compressed chunk's rows to
// whole dimension tables.
//
// Everything else -- a selector naming no account (a subnet's events of one
// kind), an account whose keys are still filling, an aggregate over an
// account busy across the window -- is one ordered walk of the same base
// table over one block range, with the same predicates. It once read the
// rendered view, so its kind was a name only the join to chain.event_kinds
// knew and its time window the block's time only the join to chain.blocks
// knew: neither bounded the scan, and a subnet's 7-day registrations walked
// every chunk from the head down to the core's floor into the 30 s statement
// timeout (measured 2026-12-03, subnets 0 and 59, holding the API's pool).
//
// TIME IS A BLOCK RANGE, READ ONCE. A selector's time window becomes the
// block range it covers before any row is read: block times only rise, so the
// window is the blocks from the first produced at or after its start through
// the last produced at or before its end, found through blocks_produced_at.
// No row predicate names a time, so no row looks its block up to filter
// itself: that correlated lookup ran once per candidate row inside every
// range, and a validator's nominators read was 15 to 64 ranges of it into the
// same timeout. A cursor is (block, event) for the same reason: a row's time
// is its block's, so ordering by time is ordering by block.
//
// Selectors that differ only in their event kind are one read of their kinds
// (a validator's stakes and unstakes), so a busy account's batches are opened
// once rather than once a kind.
import { ACCOUNT_EVENTS_COLUMNS } from "../generated/lakehouse/types.ts";
import type { ChainViewsStore } from "./chain-core-read.ts";
import type { AccountFeedSelector } from "./history-account-feed.ts";

/** The blocks an account span covers (migration 0068's account_event_spans). */
export const CHAIN_CORE_ACCOUNT_SPAN = 100;
/** The spans one directory read returns. */
const SPANS_PER_READ = 256;
/** The most ranges one row statement reads. */
const RANGES_PER_STATEMENT = 64;
/** An aggregate walks an account's spans only while they are this few: past
 * it the account is busy across the window, its Bloom filters hit nearly
 * every batch, and one ordered walk of the window reads no more. */
export const CHAIN_CORE_ACCOUNT_AGGREGATE_SPANS = 2048;

/** The selectors a span walk answers: one named account's side each. */
export type SpanSelector = AccountFeedSelector & {
  side: "hotkey" | "coldkey";
};

export function spanSelectors(
  selectors: readonly AccountFeedSelector[],
): SpanSelector[] | null {
  return selectors.every(
    (selector) =>
      (selector.side === "hotkey" || selector.side === "coldkey") &&
      selector.account !== "*",
  )
    ? (selectors as SpanSelector[])
    : null;
}

/** One read of the core: a selector and the event kinds it reads, null for
 * every kind. */
export interface ChainCoreAccountRead {
  selector: AccountFeedSelector;
  kinds: string[] | null;
}

/** The selectors as reads: those that differ only in their kind become one
 * read of every kind they name (any of them naming none reads every kind). The
 * rows are the same: each selector's rows are its kind's, and the merge keeps
 * each row once. */
export function chainCoreAccountReads(
  selectors: readonly AccountFeedSelector[],
): ChainCoreAccountRead[] {
  const reads = new Map<string, ChainCoreAccountRead>();
  for (const selector of selectors) {
    const { kind, ...rest } = selector;
    const key = JSON.stringify(
      Object.entries(rest)
        .filter(([, value]) => value != null)
        .sort(([a], [b]) => (a < b ? -1 : 1)),
    );
    const read = reads.get(key);
    if (!read)
      reads.set(key, { selector, kinds: kind == null ? null : [kind] });
    else if (read.kinds !== null)
      read.kinds = kind == null ? null : [...new Set([...read.kinds, kind])];
  }
  return [...reads.values()];
}

/** A read's ids: its account's, its counterparty's and its kinds', or null
 * when the core holds no row it could match. `account` is null for a read
 * naming no account. */
interface SelectorIds {
  account: string | null;
  counterparty: string | null;
  kinds: readonly number[] | null;
}

async function selectorIds(
  store: ChainViewsStore,
  { selector, kinds }: ChainCoreAccountRead,
): Promise<SelectorIds | null> {
  const named = selector.side !== "all";
  const [row] = await store.query<{
    account?: unknown;
    counterparty?: unknown;
    kinds?: unknown;
  }>(
    "SELECT (SELECT account FROM chain.accounts WHERE ss58 = ?)::text AS account, " +
      "(SELECT account FROM chain.accounts WHERE ss58 = ?)::text AS counterparty, " +
      (kinds === null
        ? "NULL::text"
        : "(SELECT string_agg(kind::text, ',' ORDER BY kind) FROM chain.event_kinds WHERE name IN (" +
          kinds.map(() => "?").join(", ") +
          "))") +
      " AS kinds",
    [
      named ? selector.account : null,
      selector.counterparty ?? null,
      ...(kinds ?? []),
    ],
  );
  if (named && row?.account == null) return null;
  if (selector.counterparty != null && row?.counterparty == null) return null;
  if (kinds !== null && row?.kinds == null) return null;
  return {
    account: named ? String(row!.account) : null,
    counterparty: row?.counterparty == null ? null : String(row.counterparty),
    kinds: kinds === null ? null : String(row!.kinds).split(",").map(Number),
  };
}

/** (network, start ms, network, low, high, start ms, high): the first block
 * of a window that starts at a time. Through blocks_produced_at, the block
 * after the last one produced before the start; where no block's time is
 * decoded below it, the first block in the range whose time (the feed's, its
 * observation where its own is absent) is at or after the start; where none
 * is, one past the range, which reads nothing. */
const WINDOW_LOW =
  "COALESCE((SELECT block_number + 1 FROM chain.blocks WHERE network_id = ? " +
  "AND produced_at < to_timestamp(?::float8 / 1000) ORDER BY produced_at DESC LIMIT 1), " +
  "(SELECT block_number FROM chain.blocks WHERE network_id = ? AND block_number BETWEEN ? AND ? " +
  "AND chain.epoch_ms(COALESCE(produced_at, observed_at)) >= ? ORDER BY block_number LIMIT 1), " +
  "?::bigint + 1)";

/** (network, end ms, network, low, high, end ms, low): the last block of a
 * window that ends at a time, the mirror of WINDOW_LOW. */
const WINDOW_HIGH =
  "COALESCE((SELECT block_number - 1 FROM chain.blocks WHERE network_id = ? " +
  "AND produced_at > to_timestamp(?::float8 / 1000) ORDER BY produced_at LIMIT 1), " +
  "(SELECT block_number FROM chain.blocks WHERE network_id = ? AND block_number BETWEEN ? AND ? " +
  "AND chain.epoch_ms(COALESCE(produced_at, observed_at)) <= ? ORDER BY block_number DESC LIMIT 1), " +
  "?::bigint - 1)";

/** The block range a selector's own block, cursor and time filters allow,
 * inside `[from, through]`: its time window read once, as blocks. */
export async function chainCoreSelectorBlocks(
  store: ChainViewsStore,
  core: string,
  selector: AccountFeedSelector,
  from: number,
  through: number,
): Promise<{ low: number; high: number }> {
  const low = Math.max(from, selector.blockStart ?? 0);
  let high = Math.min(through, selector.blockEnd ?? through);
  if (selector.cursor) high = Math.min(high, selector.cursor[1]);
  const start =
    selector.observedStart != null && selector.observedStart > 0
      ? selector.observedStart
      : null;
  const end =
    selector.observedEnd != null &&
    selector.observedEnd < Number.MAX_SAFE_INTEGER
      ? selector.observedEnd
      : null;
  if (low > high || (start === null && end === null)) return { low, high };
  const [row] = await store.query<{ low?: unknown; high?: unknown }>(
    `SELECT ${start === null ? "?::bigint" : WINDOW_LOW} AS low, ` +
      `${end === null ? "?::bigint" : WINDOW_HIGH} AS high`,
    [
      ...(start === null ? [low] : [core, start, core, low, high, start, high]),
      ...(end === null ? [high] : [core, end, core, low, high, end, low]),
    ],
  );
  const first = Number(row?.low);
  const last = Number(row?.high);
  // An unreadable bound fails the read: reading past it would answer rows
  // outside the window as if they were in it.
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last))
    throw new Error("Chain core window bounds unreadable");
  return { low: Math.max(low, first), high: Math.min(high, last) };
}

const SIDE = { coldkey: 1, hotkey: 2 } as const;

/** Spans newest first as merged block ranges, each clipped to the bounds. */
export function spanRanges(
  spans: readonly number[],
  low: number,
  high: number,
): [number, number][] {
  const ranges: [number, number][] = [];
  for (const span of spans) {
    const first = Math.max(low, span * CHAIN_CORE_ACCOUNT_SPAN);
    const last = Math.min(high, span * CHAIN_CORE_ACCOUNT_SPAN + 99);
    if (first > last) continue;
    const previous = ranges.at(-1);
    if (previous && previous[0] === last + 1) previous[0] = first;
    else ranges.push([first, last]);
  }
  return ranges;
}

/** One directory read: the account's spans on its side, newest first, at or
 * below `top`. */
async function readSpans(
  store: ChainViewsStore,
  core: string,
  side: 1 | 2,
  account: string,
  low: number,
  top: number,
  limit: number,
): Promise<number[]> {
  const rows = await store.query<{ span: unknown }>(
    "SELECT span FROM chain.account_event_spans WHERE network_id = ? AND account = ?::bigint " +
      "AND side = ? AND span >= ? AND span <= ? ORDER BY span DESC LIMIT ?",
    [
      core,
      account,
      side,
      Math.floor(low / CHAIN_CORE_ACCOUNT_SPAN),
      Math.floor(top / CHAIN_CORE_ACCOUNT_SPAN),
      limit,
    ],
  );
  return rows.map((row) => Number(row.span));
}

/**
 * An account busy staking can have years of account spans but very few
 * transfers. Migrations 0105 and 0111 already index those by each side.
 * Use only their block bounds, never the folded amounts or counts. One
 * extra pair detects a truncated directory, including ties in the last
 * span. A busy side, an unfinished fill or an unavailable index falls back
 * to the account directory.
 */
async function transferRanges(
  store: ChainViewsStore,
  core: string,
  side: 1 | 2,
  account: string,
  low: number,
  high: number,
): Promise<[number, number][] | undefined> {
  const column = side === 2 ? "sender" : "recipient";
  const pairs = await store
    .query<{ ready: boolean; first_block: unknown; last_block: unknown }>(
      "SELECT f.ready, p.first_block, p.last_block FROM (SELECT NOT EXISTS (" +
        "SELECT FROM chain.transfer_pair_fill WHERE network_id = ? " +
        "AND pending_through >= first_block AND pending_through >= ?) AS ready) f " +
        "LEFT JOIN (SELECT first_block, last_block FROM chain.transfer_pair_spans " +
        `WHERE network_id = ? AND ${column} = ?::bigint AND span BETWEEN ? AND ? ` +
        "ORDER BY span DESC LIMIT ?) p ON f.ready ORDER BY p.last_block DESC",
      [
        core,
        low,
        core,
        account,
        Math.floor(low / 1000),
        Math.floor(high / 1000),
        SPANS_PER_READ + 1,
      ],
    )
    .catch(() => undefined);
  if (!pairs?.[0]?.ready || pairs.length > SPANS_PER_READ) return undefined;
  const ranges: [number, number][] = [];
  for (const pair of pairs) {
    if (pair.first_block == null) continue;
    const first = Math.max(low, Number(pair.first_block));
    const last = Math.min(high, Number(pair.last_block));
    if (first > last) continue;
    const previous = ranges.at(-1);
    if (previous && previous[0] <= last + 1) {
      previous[0] = Math.min(previous[0], first);
    } else ranges.push([first, last]);
  }
  return ranges;
}

/** The rendered row: chain.account_event_rows' columns, each lookup on its row. */
const RENDER =
  "SELECT r.block_number, r.event_index, r.extrinsic_index, k.name AS event_kind, " +
  "h.ss58 AS hotkey, c.ss58 AS coldkey, r.netuid, r.uid, " +
  "chain.tao_text(r.amount_rao) AS amount_tao, chain.tao_text(r.alpha_rao) AS alpha_amount, " +
  "t.observed_at";

/** The selector's own predicates on a row `e`, applied in every range: ids
 * and columns of the base table only, never a lookup. Its block, time and
 * cursor bounds are the range's. */
function rowPredicates(
  selector: AccountFeedSelector,
  ids: SelectorIds,
): { text: string; values: unknown[] } {
  const clauses: string[] = [];
  const values: unknown[] = [];
  if (ids.account !== null) {
    clauses.push(`e.${selector.side} = ?::bigint`);
    values.push(ids.account);
  }
  const other = selector.side === "hotkey" ? "coldkey" : "hotkey";
  if (ids.counterparty !== null) {
    clauses.push(`e.${other} = ?::bigint`);
    values.push(ids.counterparty);
  }
  if (ids.kinds !== null) {
    clauses.push("e.kind = ANY(?::smallint[])");
    values.push(`{${ids.kinds.join(",")}}`);
  }
  if (selector.netuid != null) {
    clauses.push("e.netuid = ?");
    values.push(selector.netuid);
  }
  if (selector.cursor) {
    clauses.push("(e.block_number, e.event_index) < (?, ?)");
    values.push(selector.cursor[1], selector.cursor[2]);
  }
  return { text: clauses.length ? clauses.join(" AND ") : "true", values };
}

/** The rows of some ranges, newest first, at most `limit`, rendered. */
export function spanRowsQuery(
  core: string,
  ranges: readonly (readonly [number, number])[],
  predicates: { text: string; values: unknown[] },
  limit: number,
): { text: string; values: unknown[] } {
  const parts: string[] = [];
  const values: unknown[] = [];
  for (const [first, last] of ranges) {
    parts.push(
      "(SELECT e.network_id, e.block_number, e.event_index, e.extrinsic_index, e.kind, " +
        "e.coldkey, e.hotkey, e.netuid, e.uid, e.amount_rao, e.alpha_rao " +
        "FROM chain.account_events e WHERE e.network_id = ? AND e.block_number BETWEEN ? AND ? " +
        `AND ${predicates.text} ORDER BY e.block_number DESC, e.event_index DESC LIMIT ?)`,
    );
    values.push(core, first, last, ...predicates.values, limit);
  }
  return {
    text:
      `${RENDER} FROM (SELECT * FROM (${parts.join(" UNION ALL ")}) u ` +
      "ORDER BY u.block_number DESC, u.event_index DESC LIMIT ?) r " +
      "CROSS JOIN LATERAL (SELECT chain.epoch_ms(COALESCE(b.produced_at, b.observed_at)) AS observed_at " +
      "FROM chain.blocks b WHERE b.network_id = r.network_id AND b.block_number = r.block_number LIMIT 1) t " +
      "LEFT JOIN LATERAL (SELECT name FROM chain.event_kinds WHERE kind = r.kind LIMIT 1) k ON true " +
      "LEFT JOIN LATERAL (SELECT ss58 FROM chain.accounts WHERE account = r.hotkey LIMIT 1) h ON true " +
      "LEFT JOIN LATERAL (SELECT ss58 FROM chain.accounts WHERE account = r.coldkey LIMIT 1) c ON true " +
      "ORDER BY r.block_number DESC, r.event_index DESC",
    values: [...values, limit],
  };
}

/** A rendered row of `spanRowsQuery`, as the driver returns it. */
export type SpanRow = {
  [Column in (typeof ACCOUNT_EVENTS_COLUMNS)[number]]: unknown;
};

/**
 * One account side's rows in `[low, high]`, newest first, at most `limit`,
 * through its spans; or undefined when an aggregate's account holds more
 * spans than a walk of them is worth (the caller walks the range).
 */
async function readThroughSpans(
  store: ChainViewsStore,
  core: string,
  side: 1 | 2,
  account: string,
  low: number,
  high: number,
  predicates: { text: string; values: unknown[] },
  limit: number,
  aggregate: boolean,
  transfersOnly: boolean,
): Promise<SpanRow[] | undefined> {
  if (aggregate) {
    const spans = await readSpans(
      store,
      core,
      side,
      account,
      low,
      high,
      CHAIN_CORE_ACCOUNT_AGGREGATE_SPANS + 1,
    );
    if (spans.length > CHAIN_CORE_ACCOUNT_AGGREGATE_SPANS) return undefined;
    const ranges = spanRanges(spans, low, high);
    const rows: SpanRow[] = [];
    for (let at = 0; at < ranges.length && rows.length < limit;) {
      const group = ranges.slice(at, at + RANGES_PER_STATEMENT);
      at += group.length;
      const read = spanRowsQuery(core, group, predicates, limit - rows.length);
      rows.push(...(await store.query<SpanRow>(read.text, read.values)));
    }
    return rows;
  }
  const transfers = transfersOnly
    ? await transferRanges(store, core, side, account, low, high)
    : undefined;
  const rows: SpanRow[] = [];
  let top = high;
  while (rows.length < limit && top >= low) {
    const spans = transfers
      ? []
      : await readSpans(store, core, side, account, low, top, SPANS_PER_READ);
    const ranges = transfers ?? spanRanges(spans, low, top);
    for (
      let at = 0, size = 1;
      at < ranges.length && rows.length < limit;
      at += size, size = Math.min(size * 2, RANGES_PER_STATEMENT)
    ) {
      const read = spanRowsQuery(
        core,
        ranges.slice(at, at + size),
        predicates,
        limit - rows.length,
      );
      rows.push(...(await store.query<SpanRow>(read.text, read.values)));
    }
    if (spans.length < SPANS_PER_READ) break;
    top = spans.at(-1)! * CHAIN_CORE_ACCOUNT_SPAN - 1;
  }
  return rows;
}

/**
 * One read's rows in `[from, through]`, newest first, at most `limit`:
 * through its account's spans where its keys hold the window (`keyed`) and it
 * names one account's side, else one ordered walk of its block range.
 */
async function readOne(
  store: ChainViewsStore,
  core: string,
  read: ChainCoreAccountRead,
  from: number,
  through: number,
  limit: number,
  aggregate: boolean,
  keyed: boolean,
): Promise<SpanRow[]> {
  const ids = await selectorIds(store, read);
  if (ids === null) return [];
  const { low, high } = await chainCoreSelectorBlocks(
    store,
    core,
    read.selector,
    from,
    through,
  );
  if (low > high) return [];
  const predicates = rowPredicates(read.selector, ids);
  const [spanned] = (keyed && spanSelectors([read.selector])) || [];
  if (spanned && ids.account !== null) {
    const rows = await readThroughSpans(
      store,
      core,
      SIDE[spanned.side],
      ids.account,
      low,
      high,
      predicates,
      limit,
      aggregate,
      read.kinds?.length === 1 && read.kinds[0] === "Transfer",
    );
    if (rows !== undefined) return rows;
  }
  const walk = spanRowsQuery(core, [[low, high]], predicates, limit);
  return store.query<SpanRow>(walk.text, walk.values);
}

/** Each selector's rows in `[from, through]`, merged newest first as the feed
 * orders them (block time, block, event), each row once, at most `limit`. */
export async function readChainCoreAccountRows(
  store: ChainViewsStore,
  core: string,
  selectors: readonly AccountFeedSelector[],
  from: number,
  through: number,
  limit: number,
  aggregate: boolean,
  keyed: boolean,
): Promise<SpanRow[]> {
  const seen = new Map<string, SpanRow>();
  for (const read of chainCoreAccountReads(selectors)) {
    const rows = await readOne(
      store,
      core,
      read,
      from,
      through,
      limit,
      aggregate,
      keyed,
    );
    for (const row of rows)
      seen.set(`${String(row.block_number)}:${String(row.event_index)}`, row);
  }
  return [...seen.values()]
    .sort(
      (a, b) =>
        Number(b.observed_at) - Number(a.observed_at) ||
        Number(b.block_number) - Number(a.block_number) ||
        Number(b.event_index) - Number(a.event_index),
    )
    .slice(0, limit);
}
