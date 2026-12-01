// An account's events through its own spans (migration 0067).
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
import { ACCOUNT_EVENTS_COLUMNS } from "../generated/lakehouse/types.ts";
import type { ChainViewsStore } from "./chain-core-read.ts";
import type { AccountFeedSelector } from "./history-account-feed.ts";

/** The blocks an account span covers (migration 0067's account_event_spans). */
export const CHAIN_CORE_ACCOUNT_SPAN = 100;
/** The spans one directory read returns. */
const SPANS_PER_READ = 256;
/** The most ranges one row statement reads. */
const RANGES_PER_STATEMENT = 64;
/** An aggregate walks an account's spans only while they are this few: past
 * it the account is busy across the window, its Bloom filters hit nearly
 * every batch, and one ordered walk of the window reads no more. */
export const CHAIN_CORE_ACCOUNT_AGGREGATE_SPANS = 2048;
/** Blocks either side of a time bound's block: a block whose own time was not
 * decoded is read at its observed time, which is near its height's, never
 * this far from it. The exact time predicate still applies to every row. */
const TIME_MARGIN_BLOCKS = 100;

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

/** A selector's ids: its account's, its counterparty's and its kinds', or
 * null when the core holds no row it could match. */
interface SelectorIds {
  account: string;
  counterparty: string | null;
  kinds: readonly number[] | null;
}

async function selectorIds(
  store: ChainViewsStore,
  selector: SpanSelector,
): Promise<SelectorIds | null> {
  const [row] = await store.query<{
    account?: unknown;
    counterparty?: unknown;
    kinds?: unknown;
  }>(
    "SELECT (SELECT account FROM chain.accounts WHERE ss58 = ?)::text AS account, " +
      "(SELECT account FROM chain.accounts WHERE ss58 = ?)::text AS counterparty, " +
      "(SELECT string_agg(kind::text, ',' ORDER BY kind) FROM chain.event_kinds WHERE name = ?) AS kinds",
    [selector.account, selector.counterparty ?? null, selector.kind ?? null],
  );
  if (row?.account == null) return null;
  if (selector.counterparty != null && row.counterparty == null) return null;
  if (selector.kind != null && row.kinds == null) return null;
  return {
    account: String(row.account),
    counterparty: row.counterparty == null ? null : String(row.counterparty),
    kinds: row.kinds == null ? null : String(row.kinds).split(",").map(Number),
  };
}

/** The block bounds a selector's own block, cursor and time filters allow,
 * inside `[from, through]`. */
async function blockBounds(
  store: ChainViewsStore,
  core: string,
  selector: SpanSelector,
  from: number,
  through: number,
): Promise<{ low: number; high: number }> {
  let low = Math.max(from, selector.blockStart ?? 0);
  let high = Math.min(through, selector.blockEnd ?? through);
  if (selector.cursor) high = Math.min(high, selector.cursor[1]);
  if (selector.observedStart != null && selector.observedStart > 0) {
    const [row] = await store.query<{ block_number?: unknown }>(
      "SELECT block_number FROM chain.blocks WHERE network_id = ? " +
        "AND produced_at < to_timestamp(?::double precision / 1000) ORDER BY produced_at DESC LIMIT 1",
      [core, selector.observedStart],
    );
    if (row?.block_number != null)
      low = Math.max(low, Number(row.block_number) - TIME_MARGIN_BLOCKS);
  }
  if (
    selector.observedEnd != null &&
    selector.observedEnd < Number.MAX_SAFE_INTEGER
  ) {
    const [row] = await store.query<{ block_number?: unknown }>(
      "SELECT block_number FROM chain.blocks WHERE network_id = ? " +
        "AND produced_at > to_timestamp(?::double precision / 1000) ORDER BY produced_at LIMIT 1",
      [core, selector.observedEnd],
    );
    if (row?.block_number != null)
      high = Math.min(high, Number(row.block_number) + TIME_MARGIN_BLOCKS);
  }
  return { low, high };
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

/** A block's own time, the feed's `observed_at`, for the row `e`. */
const BLOCK_TIME =
  "(SELECT chain.epoch_ms(COALESCE(b.produced_at, b.observed_at)) FROM chain.blocks b " +
  "WHERE b.network_id = e.network_id AND b.block_number = e.block_number)";

/** The rendered row: chain.account_event_rows' columns, each lookup on its row. */
const RENDER =
  "SELECT r.block_number, r.event_index, r.extrinsic_index, k.name AS event_kind, " +
  "h.ss58 AS hotkey, c.ss58 AS coldkey, r.netuid, r.uid, " +
  "chain.tao_text(r.amount_rao) AS amount_tao, chain.tao_text(r.alpha_rao) AS alpha_amount, " +
  "t.observed_at";

/** The selector's own predicates on a row `e`, applied in every range. */
function rowPredicates(
  selector: SpanSelector,
  ids: SelectorIds,
): { text: string; values: unknown[] } {
  const clauses = [`e.${selector.side} = ?::bigint`];
  const values: unknown[] = [ids.account];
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
  if (selector.observedStart != null && selector.observedStart > 0) {
    clauses.push(`${BLOCK_TIME} >= ?`);
    values.push(selector.observedStart);
  }
  if (
    selector.observedEnd != null &&
    selector.observedEnd < Number.MAX_SAFE_INTEGER
  ) {
    clauses.push(`${BLOCK_TIME} <= ?`);
    values.push(selector.observedEnd);
  }
  if (selector.cursor) {
    clauses.push(`(${BLOCK_TIME}, e.block_number, e.event_index) < (?, ?, ?)`);
    values.push(...selector.cursor);
  }
  return { text: clauses.join(" AND "), values };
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
 * One selector's rows in `[from, through]`, newest first, at most `limit`,
 * through its account's spans; or undefined when an aggregate's account holds
 * more spans than a walk of them is worth (the caller walks the window).
 */
export async function readSelectorThroughSpans(
  store: ChainViewsStore,
  core: string,
  selector: SpanSelector,
  from: number,
  through: number,
  limit: number,
  aggregate: boolean,
): Promise<SpanRow[] | undefined> {
  const ids = await selectorIds(store, selector);
  if (ids === null) return [];
  const { low, high } = await blockBounds(store, core, selector, from, through);
  if (low > high) return [];
  const side = SIDE[selector.side];
  if (aggregate) {
    const spans = await readSpans(
      store,
      core,
      side,
      ids.account,
      low,
      high,
      CHAIN_CORE_ACCOUNT_AGGREGATE_SPANS + 1,
    );
    if (spans.length > CHAIN_CORE_ACCOUNT_AGGREGATE_SPANS) return undefined;
    const ranges = spanRanges(spans, low, high);
    const predicates = rowPredicates(selector, ids);
    const rows: SpanRow[] = [];
    for (let at = 0; at < ranges.length && rows.length < limit;) {
      const group = ranges.slice(at, at + RANGES_PER_STATEMENT);
      at += group.length;
      const read = spanRowsQuery(core, group, predicates, limit - rows.length);
      rows.push(...(await store.query<SpanRow>(read.text, read.values)));
    }
    return rows;
  }
  const predicates = rowPredicates(selector, ids);
  const rows: SpanRow[] = [];
  let top = high;
  while (rows.length < limit && top >= low) {
    const spans = await readSpans(
      store,
      core,
      side,
      ids.account,
      low,
      top,
      SPANS_PER_READ,
    );
    const ranges = spanRanges(spans, low, top);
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

/** Each selector's rows through its spans, merged newest first as the feed
 * orders them (block time, block, event), each row once, at most `limit`; or
 * undefined when any selector declines. */
export async function readAccountRowsThroughSpans(
  store: ChainViewsStore,
  core: string,
  selectors: readonly SpanSelector[],
  from: number,
  through: number,
  limit: number,
  aggregate: boolean,
): Promise<SpanRow[] | undefined> {
  const seen = new Map<string, SpanRow>();
  for (const selector of selectors) {
    const rows = await readSelectorThroughSpans(
      store,
      core,
      selector,
      from,
      through,
      limit,
      aggregate,
    );
    if (rows === undefined) return undefined;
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
