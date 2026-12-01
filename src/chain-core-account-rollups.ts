// An account's (kind, subnet) totals from the chain core's day rollup
// (migration 0076).
//
// The account summary and the windowed account aggregates (stake flow, stake
// moves, registrations, serving, prometheus) group an account's events by
// kind and subnet. Folding its rows read every one of them, bounded at
// CHAIN_CORE_ACCOUNT_AGGREGATE_ROWS: a busy validator's 7-day stake flow took
// 5.1 s, and one past the bound answered 503 (measured 2026-12-01).
// chain.account_event_rollups keeps each account's (side, UTC day, kind,
// subnet) totals as rows arrive, so a range's groups are two statements:
//
// 1. Its plan: whether the writer's fill (0076) has folded every block of the
//    range, the account's and kinds' ids, the range's first block (a start
//    time's, from the blocks' time index, less a margin the exact time
//    predicate below covers), the day it starts on, the head's day, and the
//    reach (first and last block) of the account's rollup rows on the start
//    day and from the head's day on. Those are the range's edges: days a
//    rollup row cannot cut. Two probes of the rollup's key.
// 2. Its totals: every day strictly between the edges is whole, and its rows
//    are summed from the rollup; each edge day is read from the account's
//    rows inside its reach, by the account's own side columns and with its
//    blocks as constants, then cut to the range by block, day and time. The
//    head's day is always an edge, so a row past the head (a block still
//    arriving in parts) or one written after the plan is never summed whole.
//
// The rollup rows a read sums grow with its days, kinds and subnets, and the
// event rows it reads with at most two days of the account's own events,
// never with the range's events.
import type { ChainViewsStore } from "./chain-core-read.ts";
import type { AccountFeedGroup } from "./history-account-feed-groups.ts";
import { numberOrNull } from "./read-store.ts";

/** The most (kind, subnet) groups a total holds, the fold's own bound
 * (src/history-account-feed-groups.ts). */
export const CHAIN_CORE_ACCOUNT_GROUPS = 4096;

/** Blocks below a start time's block that an edge still reads: a block whose
 * own time was not decoded is read at its observed time, near its height's,
 * never this far from it (src/chain-core-account-spans.ts). The exact time
 * predicate applies to every row. */
const TIME_MARGIN_BLOCKS = 100;

/** The rollup's sides (migration 0076): 1 an event's coldkey only, 2 its
 * hotkey only, 3 both. */
const SIDE_CODES = { coldkey: [1, 3], hotkey: [2, 3] } as const;

export type AccountRollupSide = keyof typeof SIDE_CODES;

export interface AccountRollupRequest {
  /** The account's address. */
  account: string;
  /** The sides its events are read on; an event on both counts once. */
  sides: ReadonlySet<AccountRollupSide>;
  /** The event kinds read, or null for every kind. */
  kinds: readonly string[] | null;
  /** The range's lowest block. */
  low: number;
  /** The range's highest block: the window's head. */
  head: number;
  /** Epoch ms: only events whose block is at or after it. */
  observedStart?: number;
}

/** A block's UTC day, as the rollup keys it. */
const blockDay = (alias: string) =>
  `(COALESCE(${alias}.produced_at, ${alias}.observed_at) AT TIME ZONE 'UTC')::date`;

/** A grouped row as the driver returns it: numbers possibly as text. */
export type AccountGroupRow = {
  [
    Column in
      | "event_kind"
      | "netuid"
      | "event_count"
      | "total_tao"
      | "total_alpha"
      | "first_block"
      | "last_block"
      | "first_observed"
      | "last_observed"
  ]: unknown;
};

/** A (kind, subnet) group in the fold's shape, from its grouped row. */
export function accountGroup(row: AccountGroupRow): AccountFeedGroup {
  return {
    event_kind: typeof row.event_kind === "string" ? row.event_kind : null,
    netuid: numberOrNull(row.netuid),
    event_count: Number(row.event_count),
    total_tao: numberOrNull(row.total_tao),
    total_alpha: numberOrNull(row.total_alpha),
    first_block: Number(row.first_block),
    last_block: Number(row.last_block),
    first_observed: Number(row.first_observed),
    last_observed: Number(row.last_observed),
  };
}

/** The rollup's sides a request reads. */
function sideCodes(sides: ReadonlySet<AccountRollupSide>): string {
  return [...new Set([...sides].flatMap((side) => SIDE_CODES[side]))]
    .sort()
    .join(", ");
}

/** Statement 1: the ids, the range's first block and days, and the reach of
 * the account's rollup rows on each edge day. */
function planQuery(
  core: string,
  request: AccountRollupRequest,
  cutoff: number | null,
) {
  const keyed =
    "FROM chain.account_event_rollups r WHERE r.network_id = ? AND r.account = p.account " +
    `AND r.side IN (${sideCodes(request.sides)}) ` +
    "AND r.kind = ANY(string_to_array(p.kinds, ',')::smallint[]) ";
  return {
    text:
      "SELECT p.rolled, p.account::text AS account, p.kinds, p.low, p.start_day::text AS start_day, " +
      "p.head_day::text AS head_day, d.day::text AS day, d.lo, d.hi " +
      // The fill folds newest first, so a range wholly above the blocks it
      // has still to fold is whole in the rollup before the fill is done.
      "FROM (SELECT NOT EXISTS (SELECT FROM chain.account_event_rollup_fill f WHERE f.network_id = ? " +
      "AND f.pending_through >= f.first_block AND f.pending_through >= w.low) AS rolled, " +
      "w.account, w.kinds, w.low, " +
      `greatest((SELECT ${blockDay("b")} FROM chain.blocks b WHERE b.network_id = ? AND b.block_number = w.low), ` +
      "?::date) AS start_day, " +
      `(SELECT ${blockDay("b")} FROM chain.blocks b WHERE b.network_id = ? AND b.block_number = ?) AS head_day ` +
      "FROM (SELECT (SELECT account FROM chain.accounts WHERE ss58 = ?) AS account, " +
      (request.kinds === null
        ? "(SELECT string_agg(kind::text, ',' ORDER BY kind) FROM chain.event_kinds) AS kinds, "
        : "(SELECT string_agg(kind::text, ',' ORDER BY kind) FROM chain.event_kinds WHERE name IN (" +
          request.kinds.map(() => "?").join(", ") +
          ")) AS kinds, ") +
      "greatest(?::bigint, (SELECT b.block_number - ? FROM chain.blocks b WHERE b.network_id = ? " +
      "AND b.produced_at < to_timestamp(?::double precision / 1000) ORDER BY b.produced_at DESC LIMIT 1)) AS low" +
      ") w) p " +
      "LEFT JOIN LATERAL (SELECT u.day, min(u.first_block) AS lo, max(u.last_block) AS hi FROM (" +
      `SELECT r.day, r.first_block, r.last_block ${keyed}AND r.day = p.start_day ` +
      "UNION ALL " +
      `SELECT r.day, r.first_block, r.last_block ${keyed}AND r.day >= p.head_day AND r.day <> p.start_day` +
      ") u WHERE u.last_block >= p.low AND u.first_block <= ? GROUP BY u.day) d ON true " +
      "ORDER BY d.day",
    values: [
      core,
      core,
      cutoff === null ? null : new Date(cutoff).toISOString().slice(0, 10),
      core,
      request.head,
      request.account,
      ...(request.kinds ?? []),
      request.low,
      TIME_MARGIN_BLOCKS,
      core,
      cutoff,
      core,
      core,
      request.head,
    ],
  };
}

/** A row of statement 1, as the driver returns it. */
type PlanRow = {
  [
    Column in
      | "rolled"
      | "account"
      | "kinds"
      | "low"
      | "start_day"
      | "head_day"
      | "day"
      | "lo"
      | "hi"
  ]: unknown;
};

interface Plan {
  account: string;
  kinds: string;
  low: number;
  startDay: string;
  headDay: string;
  edges: { day: string; first: number; last: number }[];
}

/** Statement 2: the whole days' rollup rows and each edge day's rows, grouped
 * by kind and subnet in the fold's shape. */
function totalsQuery(
  core: string,
  request: AccountRollupRequest,
  cutoff: number | null,
  plan: Plan,
) {
  const kinds = `{${plan.kinds}}`;
  const parts = [
    "SELECT r.kind, r.netuid, r.events AS n, r.amount_rao AS tao, r.alpha_rao AS alpha, " +
      "r.first_block, r.last_block, r.first_block >= ? AND r.last_block <= ? AS inside " +
      "FROM chain.account_event_rollups r WHERE r.network_id = ? AND r.account = ?::bigint " +
      `AND r.side IN (${sideCodes(request.sides)}) AND r.kind = ANY(?::smallint[]) ` +
      "AND r.day > ?::date AND r.day < ?::date",
  ];
  const values: unknown[] = [
    plan.low,
    request.head,
    core,
    plan.account,
    kinds,
    plan.startDay,
    plan.headDay,
  ];
  const time =
    cutoff === null
      ? ""
      : " AND chain.epoch_ms(COALESCE(b.produced_at, b.observed_at)) >= ?";
  for (const edge of plan.edges)
    for (const side of [...request.sides].sort()) {
      // An event naming the account on both sides is the hotkey side's.
      const once = side === "coldkey" && request.sides.has("hotkey");
      parts.push(
        "SELECT e.kind, COALESCE(e.netuid, -1), 1, e.amount_rao::numeric, e.alpha_rao::numeric, " +
          "e.block_number, e.block_number, true FROM chain.account_events e " +
          "JOIN chain.blocks b ON b.network_id = e.network_id AND b.block_number = e.block_number " +
          `WHERE e.network_id = ? AND e.block_number BETWEEN ? AND ? AND e.${side} = ?::bigint ` +
          (once ? "AND e.hotkey IS DISTINCT FROM ?::bigint " : "") +
          "AND e.kind = ANY(?::smallint[]) AND b.block_number BETWEEN ? AND ? " +
          `AND ${blockDay("b")} = ?::date${time}`,
      );
      values.push(
        core,
        edge.first,
        edge.last,
        plan.account,
        ...(once ? [plan.account] : []),
        kinds,
        edge.first,
        edge.last,
        edge.day,
        ...(cutoff === null ? [] : [cutoff]),
      );
    }
  return {
    text:
      "SELECT t.event_kind, t.netuid, t.event_count, t.total_tao, t.total_alpha, t.first_block, " +
      "t.last_block, t.inside, " +
      "chain.epoch_ms(COALESCE(f.produced_at, f.observed_at)) AS first_observed, " +
      "chain.epoch_ms(COALESCE(l.produced_at, l.observed_at)) AS last_observed " +
      "FROM (SELECT k.name AS event_kind, NULLIF(g.netuid, -1) AS netuid, SUM(g.n)::bigint AS event_count, " +
      "(SUM(g.tao) / 1000000000)::text AS total_tao, (SUM(g.alpha) / 1000000000)::text AS total_alpha, " +
      "MIN(g.first_block) AS first_block, MAX(g.last_block) AS last_block, bool_and(g.inside) AS inside " +
      `FROM (${parts.join(" UNION ALL ")}) g (kind, netuid, n, tao, alpha, first_block, last_block, inside) ` +
      "JOIN chain.event_kinds k ON k.kind = g.kind GROUP BY k.name, g.netuid) t " +
      "JOIN chain.blocks f ON f.network_id = ? AND f.block_number = t.first_block " +
      "JOIN chain.blocks l ON l.network_id = ? AND l.block_number = t.last_block LIMIT ?",
    values: [...values, core, core, CHAIN_CORE_ACCOUNT_GROUPS + 1],
  };
}

/**
 * The account's (kind, subnet) groups in blocks `low` to `head` (and at or
 * after `observedStart`, by block time), from the rollup and the rows of the
 * range's edge days; [] for an account or kinds the core has never held.
 * Undefined when the rollup cannot answer: its fill has still to fold a block
 * of the range, a day it would sum whole reaches outside the range, or the
 * groups exceed the fold's bound. The caller then reads as it did before.
 */
export async function readAccountRollupGroups(
  store: ChainViewsStore,
  core: string,
  request: AccountRollupRequest,
): Promise<AccountFeedGroup[] | undefined> {
  const cutoff = request.observedStart ?? null;
  const planned = planQuery(core, request, cutoff);
  const rows = await store.query<PlanRow>(planned.text, planned.values);
  const [first] = rows;
  if (first?.rolled !== true) return undefined;
  if (first.account == null || first.kinds == null) return [];
  if (typeof first.start_day !== "string" || typeof first.head_day !== "string")
    return undefined;
  const low = Number(first.low);
  const plan: Plan = {
    account: String(first.account),
    kinds: String(first.kinds),
    low,
    startDay: first.start_day,
    headDay: first.head_day,
    edges: rows
      .filter((row) => row.day != null)
      .map((row) => ({
        day: String(row.day),
        first: Math.max(Number(row.lo), low),
        last: Math.min(Number(row.hi), request.head),
      })),
  };
  const read = totalsQuery(core, request, cutoff, plan);
  const groups = await store.query<AccountGroupRow & { inside: unknown }>(
    read.text,
    read.values,
  );
  if (
    groups.length > CHAIN_CORE_ACCOUNT_GROUPS ||
    groups.some((group) => group.inside !== true)
  )
    return undefined;
  return groups.map(accountGroup);
}
