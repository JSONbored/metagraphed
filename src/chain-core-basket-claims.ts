// An account's newest Root claims (the ≥v441 Basket* claim events) from the
// chain core, by the keys that hold them rather than by a walk of the window.
//
// The root-claim surface read them with one statement over the rendered view:
// the account by address on either side (an OR across the two columns), the
// kinds by name, no block bound, newest first. A compressed chunk keeps no
// btree, its Bloom filters cannot test a disjunction or a kind the view names
// through a join, so the read opened every batch of the window to find a page
// of claims: GET /api/v1/accounts/{ss58}/root-claim took 7.8 s (measured
// 2026-12-03).
//
// Three keyed statements answer it instead:
//
// 1. The plan, from the day rollup (migration 0093): the newest days on which
//    the account holds a claim kind, per side, each with its first and last
//    block and its claim count. The rollup's key is the account's, so a side's
//    walk stops at the page's days; and since each day holds at least one
//    claim, the days whose counts reach the page hold the page.
// 2. The spans (migration 0068's account_event_spans) the account's rows are
//    in, inside those days' blocks, when the keys hold the whole index: a busy
//    day's blocks shrink to the 100-block spans the account is in.
// 3. The rows: one ordered read a block range, its account, side and kinds as
//    constants, so the columnstore opens only the batches those blocks are in,
//    and each row rendered by a lookup a row, as the view renders it.
//
// The rollup holds every claim once the writer's fill is done; until then the
// read declines (undefined) and the caller keeps its own statement, as it does
// on a failed read, which is logged with its reason.
import type { ChainViewsStore } from "./chain-core-read.ts";

/** The blocks an account span covers (migration 0068). */
const SPAN = 100;
/** The most block ranges one row statement reads: past it, the nearest ranges
 * are joined, which reads blocks between them and never misses a row. A page
 * of 100 claims is at most 100 spans, so a card's read joins none. */
const MAX_RANGES = 128;

/** A side's column: the rollup's sides 1 (coldkey only) and 3 (both) are the
 * account as coldkey, 2 (hotkey only) as hotkey, and the span sides are 1 and
 * 2 for those columns. */
type Column = "coldkey" | "hotkey";
const COLUMN_OF_SIDE: Record<number, Column> = {
  1: "coldkey",
  2: "hotkey",
  3: "coldkey",
};
const SPAN_SIDE: Record<Column, number> = { coldkey: 1, hotkey: 2 };

/** Statement 1, in the order of its placeholders: (network, network, ss58,
 * ...kind names, network, days a side). */
function planQuery(kinds: number): string {
  return (
    "SELECT p.rolled, p.keyed, p.account::text AS account, array_to_string(p.kinds, ',') AS kinds, " +
    "d.side, d.day::text AS day, d.lo, d.hi, d.n " +
    "FROM (SELECT NOT EXISTS (SELECT FROM chain.account_event_rollup_fill f WHERE f.network_id = ? " +
    "AND f.pending_through >= f.first_block) AS rolled, " +
    "NOT EXISTS (SELECT FROM chain.account_event_fill f WHERE f.network_id = ? " +
    "AND f.pending_through >= f.first_block) AS keyed, " +
    "(SELECT account FROM chain.accounts WHERE ss58 = ?) AS account, " +
    "(SELECT array_agg(kind ORDER BY kind) FROM chain.event_kinds WHERE name IN (" +
    Array.from({ length: kinds }, () => "?").join(", ") +
    ")) AS kinds) p " +
    "LEFT JOIN LATERAL (SELECT s.side, r.day, r.lo, r.hi, r.n FROM unnest('{1,2,3}'::smallint[]) AS s(side) " +
    "CROSS JOIN LATERAL (SELECT r.day, min(r.first_block) AS lo, max(r.last_block) AS hi, " +
    "sum(r.events)::integer AS n FROM chain.account_event_rollups r " +
    "WHERE r.network_id = ? AND r.account = p.account AND r.side = s.side AND r.kind = ANY(p.kinds) " +
    "GROUP BY r.day ORDER BY r.day DESC LIMIT ?) r) d ON true"
  );
}

type PlanRow = {
  [
    Column in
      | "rolled"
      | "keyed"
      | "account"
      | "kinds"
      | "side"
      | "day"
      | "lo"
      | "hi"
      | "n"
  ]: unknown;
};

/** A block range one column is read over, inclusive. */
interface Range {
  column: Column;
  lo: number;
  hi: number;
}

/** Each column's ranges, overlapping or adjacent ones joined, newest first. */
function merged(ranges: readonly Range[]): Range[] {
  const out: Range[] = [];
  for (const column of ["coldkey", "hotkey"] as const) {
    const own = ranges
      .filter((range) => range.column === column)
      .sort((a, b) => a.lo - b.lo);
    const joined: Range[] = [];
    for (const range of own) {
      const last = joined.at(-1);
      if (last && range.lo <= last.hi + 1)
        last.hi = Math.max(last.hi, range.hi);
      else joined.push({ ...range });
    }
    out.push(...joined);
  }
  return out.sort((a, b) => b.hi - a.hi);
}

/** At most `max` ranges: the two of a column nearest each other are joined
 * until they fit, of equally near pairs the one that joins the fewest blocks,
 * so evenly spaced ranges pair up rather than one range swallowing its
 * neighbours. A joined range reads the blocks between, never fewer. */
export function boundedRanges(ranges: readonly Range[], max: number): Range[] {
  let out = merged(ranges);
  while (out.length > max) {
    let best = -1;
    let gap = Infinity;
    let size = Infinity;
    const sorted = [...out].sort(
      (a, b) => a.column.localeCompare(b.column) || a.lo - b.lo,
    );
    for (let i = 1; i < sorted.length; i += 1) {
      const a = sorted[i - 1]!;
      const b = sorted[i]!;
      if (a.column !== b.column) continue;
      const between = b.lo - a.hi;
      if (between < gap || (between === gap && b.hi - a.lo < size)) {
        gap = between;
        size = b.hi - a.lo;
        best = i;
      }
    }
    // Two columns of one range each cannot be joined: max is at least 2.
    const a = sorted[best - 1]!;
    const b = sorted[best]!;
    sorted.splice(best - 1, 2, { column: a.column, lo: a.lo, hi: b.hi });
    out = merged(sorted);
  }
  return out;
}

/** Statement 3: the rows of `ranges`, rendered as chain.account_event_rows
 * renders them, newest first. */
function rowsQuery(
  columns: string,
  network: string,
  account: string,
  kinds: string,
  ranges: readonly Range[],
  limit: number,
): { sql: string; params: unknown[] } {
  const params: unknown[] = [];
  const parts = ranges.map((range) => {
    params.push(network, range.lo, range.hi, account, `{${kinds}}`);
    // A hotkey read leaves the rows the coldkey read holds: an account that
    // is both an event's coldkey and its hotkey is read once.
    const other =
      range.column === "hotkey"
        ? " AND e.coldkey IS DISTINCT FROM ?::bigint"
        : "";
    if (other) params.push(account);
    params.push(limit);
    return (
      "(SELECT e.* FROM chain.account_events e WHERE e.network_id = ? AND e.block_number BETWEEN ? AND ? " +
      `AND e.${range.column} = ?::bigint AND e.kind = ANY(?::smallint[])${other} ` +
      "ORDER BY e.block_number DESC, e.event_index DESC LIMIT ?)"
    );
  });
  const rendered = columns
    .split(", ")
    .map((column) => RENDER[column] ?? `e.${column}`)
    .join(", ");
  return {
    sql:
      `SELECT ${rendered} FROM (${parts.join(" UNION ALL ")}) e ` +
      "CROSS JOIN LATERAL (SELECT chain.epoch_ms(COALESCE(b.produced_at, b.observed_at)) AS observed_at " +
      "FROM chain.blocks b WHERE b.network_id = e.network_id AND b.block_number = e.block_number LIMIT 1) b " +
      "CROSS JOIN LATERAL (SELECT k.name FROM chain.event_kinds k WHERE k.kind = e.kind LIMIT 1) k " +
      "LEFT JOIN LATERAL (SELECT a.ss58 FROM chain.accounts a WHERE a.account = e.hotkey LIMIT 1) h ON true " +
      "LEFT JOIN LATERAL (SELECT a.ss58 FROM chain.accounts a WHERE a.account = e.coldkey LIMIT 1) c ON true " +
      "ORDER BY e.block_number DESC, e.event_index DESC LIMIT ?",
    params: [...params, limit],
  };
}

/** chain.account_event_rows' rendering of each column it does not pass
 * through (migration 0063). */
const RENDER: Record<string, string> = {
  event_kind: "k.name AS event_kind",
  hotkey: "h.ss58 AS hotkey",
  coldkey: "c.ss58 AS coldkey",
  amount_tao: "chain.tao_text(e.amount_rao) AS amount_tao",
  alpha_amount: "chain.tao_text(e.alpha_rao) AS alpha_amount",
  observed_at: "b.observed_at",
};

/**
 * The account's newest events of `kinds`, newest first, at most `limit`, in
 * chain.account_event_rows' shape for `columns`; undefined when the rollup's
 * fill has not folded every block yet, or on a failed read (logged with its
 * reason), so the caller reads as before.
 */
export async function loadAccountKindEventsKeyed<
  T extends Record<string, unknown>,
>(
  store: ChainViewsStore,
  network: string,
  ss58: string,
  kinds: readonly string[],
  limit: number,
  columns: string,
): Promise<T[] | undefined> {
  try {
    return await readAccountKindEventsKeyed<T>(
      store,
      network,
      ss58,
      kinds,
      limit,
      columns,
    );
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.error(
      JSON.stringify({
        event: "chain-core-basket-claims",
        ok: false,
        reason: reason.slice(0, 300),
      }),
    );
    return undefined;
  }
}

async function readAccountKindEventsKeyed<T extends Record<string, unknown>>(
  store: ChainViewsStore,
  network: string,
  ss58: string,
  kinds: readonly string[],
  limit: number,
  columns: string,
): Promise<T[] | undefined> {
  const plan = await store.query<PlanRow>(planQuery(kinds.length), [
    network,
    network,
    ss58,
    ...kinds,
    network,
    limit,
  ]);
  const head = plan[0];
  if (head?.rolled !== true) return undefined;
  if (head.account == null || head.kinds == null) return [];
  const account = String(head.account);
  // The newest days first, every side's together: the days down to the one
  // whose claims reach the page hold the page.
  const days = plan
    .filter((row) => row.day != null)
    .map((row) => ({
      column: COLUMN_OF_SIDE[Number(row.side)]!,
      day: String(row.day),
      lo: Number(row.lo),
      hi: Number(row.hi),
      n: Number(row.n),
    }))
    .sort((a, b) => (a.day < b.day ? 1 : a.day > b.day ? -1 : 0));
  if (days.length === 0) return [];
  let count = 0;
  let cutoff = days.at(-1)!.day;
  for (const day of days) {
    count += day.n;
    if (count >= limit) {
      cutoff = day.day;
      break;
    }
  }
  let ranges: Range[] = days
    .filter((day) => day.day >= cutoff)
    .map(({ column, lo, hi }) => ({ column, lo, hi }));
  if (head.keyed === true)
    ranges = await spanRanges(store, network, account, ranges);
  if (ranges.length === 0) return [];
  const rows = rowsQuery(
    columns,
    network,
    account,
    String(head.kinds),
    boundedRanges(ranges, MAX_RANGES),
    limit,
  );
  return store.query<T>(rows.sql, rows.params);
}

/** Statement 2: each range cut to the account's own 100-block spans inside
 * it, from 0068's keys, in one read. */
async function spanRanges(
  store: ChainViewsStore,
  network: string,
  account: string,
  ranges: readonly Range[],
): Promise<Range[]> {
  const list = merged(ranges);
  const spans = await store.query<{ i: unknown; span: unknown }>(
    "SELECT x.i, s.span FROM unnest(?::integer[], ?::smallint[], ?::integer[], ?::integer[]) AS x(i, side, lo, hi) " +
      "CROSS JOIN LATERAL (SELECT s.span FROM chain.account_event_spans s WHERE s.network_id = ? " +
      "AND s.account = ?::bigint AND s.side = x.side AND s.span BETWEEN x.lo AND x.hi) s",
    [
      `{${list.map((_, i) => i).join(",")}}`,
      `{${list.map((range) => SPAN_SIDE[range.column]).join(",")}}`,
      `{${list.map((range) => Math.floor(range.lo / SPAN)).join(",")}}`,
      `{${list.map((range) => Math.floor(range.hi / SPAN)).join(",")}}`,
      network,
      account,
    ],
  );
  return spans.map((row) => {
    const range = list[Number(row.i)]!;
    const span = Number(row.span);
    return {
      column: range.column,
      lo: Math.max(range.lo, span * SPAN),
      hi: Math.min(range.hi, span * SPAN + SPAN - 1),
    };
  });
}
