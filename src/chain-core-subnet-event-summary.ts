// A subnet's event summary from the chain core's subnet spans (migration
// 0109).
//
// /subnets/{netuid}/event-summary folds a window's account events of one
// subnet by kind (src/subnet-indexed-aggregates.ts). Read from the account
// index, that walks every account event of the window: nothing there is keyed
// by subnet, and 0063's minmax(netuid) sparse index excludes no compressed
// batch (subnet 0 is nearly every batch's minimum). Every subnet's summary
// decompressed its window's account events (4 to 14 s), and subnet 0's
// passed the 50,000 rows a fold may read and answered 503 history_unavailable
// (6.6 to 9.9 s, 2026-12-03).
//
// chain.subnet_event_spans keeps each (subnet, kind)'s events, TAO and alpha
// rao and first and last block per 1,000-block span, so a window's kinds are
// its whole spans plus the blocks outside them at each end (at most 999 at
// each), read from the account index with constant bounds and the same fold.
// chain.subnet_event_actors keeps each (subnet, kind) participant's newest
// block, so a window reaching the head counts the hotkey-or-UID and coldkey
// participants whose newest block is in it. The recent events are the newest
// rows of the newest spans that hold them: the head's partial span, then
// whole spans newest first until their events reach the page, then the
// window's first partial span if they do not.
//
// THE SAME ANSWER. The window's blocks are the ones the rows' read takes
// (chainCoreSelectorBlocks, src/chain-core-account-spans.ts): from the first
// block at or after the cutoff through the core's head. A kind is its name, as
// the fold groups it, whatever its pallet. A kind's TAO is its rao summed
// exactly and read as TAO once, where the fold sums each row's TAO as a
// float: the two agree to the float's last place or better. A kind's first
// and last readings are its first and last blocks' times (block times only
// rise). One difference is by design: a participant whose newest event the
// core holds past its coverage head (a write above a gap the head has not
// closed) is counted, where the fold, which stops at the head, would not.
//
// The spans answer only where they hold the window whole: the core holds its
// account events from at or before the window's first block, and the writer's
// fill has folded every block from it on (the fill walks newest first, so
// recent windows answer before it is done). Otherwise this returns undefined
// and the route folds the rows as before; a failed read is logged and does
// the same.
import type { AccountEventsRow } from "../generated/lakehouse/types.ts";
import { chainCoreAccountEventRow } from "./chain-core-account-feed.ts";
import {
  chainCoreSelectorBlocks,
  spanRowsQuery,
  type SpanRow,
} from "./chain-core-account-spans.ts";
import { chainCoreNetwork, chainViewsStore } from "./chain-core-read.ts";
import type { ChainViewsStore } from "./chain-core-read.ts";

/** Blocks per row of chain.subnet_event_spans (migration 0109). */
export const CHAIN_CORE_SUBNET_SPAN = 1000;

type Row = Record<string, unknown>;

/** (network): the core's account window, the fill's pending block (NULL
 * once done) and the floor block's time. */
const WINDOW_SQL =
  "SELECT c.complete_from AS floor, c.complete_through AS head, " +
  "chain.epoch_ms(COALESCE(b.produced_at, b.observed_at)) AS floor_ms, " +
  "(SELECT f.pending_through FROM chain.subnet_event_fill f WHERE f.network_id = c.network_id " +
  "AND f.pending_through >= f.first_block) AS pending " +
  "FROM chain.coverage c JOIN chain.blocks b ON b.network_id = c.network_id " +
  "AND b.block_number = c.complete_from " +
  "WHERE c.network_id = ? AND c.family = 'account_events'";

/** A block's time, as the rows give it. */
const TIME_OF = (block: string) =>
  "(SELECT chain.epoch_ms(COALESCE(b.produced_at, b.observed_at)) FROM chain.blocks b " +
  `WHERE b.network_id = ? AND b.block_number = ${block})`;

/** (network, netuid, first span, last span, (network, first, last, netuid)
 * an edge, network, netuid, low, network, network): each kind's cells over
 * the window, as foldSubnetEventSummaryRows gives them. */
function kindsSql(edges: number): string {
  const edge =
    "SELECT e.kind, count(*)::bigint, sum(e.amount_rao), sum(e.alpha_rao), " +
    "min(e.block_number), max(e.block_number) FROM chain.account_events e " +
    "WHERE e.network_id = ? AND e.block_number BETWEEN ? AND ? AND e.netuid = ? GROUP BY e.kind";
  return (
    "WITH k AS (SELECT ek.name, sum(p.n)::bigint AS n, sum(p.tao) AS tao, sum(p.alpha) AS alpha, " +
    "min(p.first_block) AS first_block, max(p.last_block) AS last_block FROM (" +
    [
      "SELECT s.kind, s.events::bigint AS n, s.amount_rao AS tao, s.alpha_rao AS alpha, " +
        "s.first_block, s.last_block FROM chain.subnet_event_spans s " +
        "WHERE s.network_id = ? AND s.netuid = ? AND s.span BETWEEN ? AND ?",
      ...Array.from({ length: edges }, () => edge),
    ].join(" UNION ALL ") +
    ") p JOIN chain.event_kinds ek ON ek.kind = p.kind GROUP BY ek.name), " +
    "a AS (SELECT ek.name, count(DISTINCT x.actor) FILTER (WHERE x.role = 1) " +
    "+ count(DISTINCT x.actor) FILTER (WHERE x.role = 2) AS hotkeys, " +
    "count(DISTINCT x.actor) FILTER (WHERE x.role = 3) AS coldkeys " +
    "FROM chain.subnet_event_actors x JOIN chain.event_kinds ek ON ek.kind = x.kind " +
    "WHERE x.network_id = ? AND x.netuid = ? AND x.last_block >= ? GROUP BY ek.name) " +
    "SELECT k.name AS event_kind, k.n AS event_count, k.first_block, k.last_block, " +
    `${TIME_OF("k.first_block")} AS first_observed_at, ${TIME_OF("k.last_block")} AS last_observed_at, ` +
    "(k.tao / 1000000000)::float8 AS amount_tao, (k.alpha / 1000000000)::float8 AS alpha_amount, " +
    "COALESCE(a.hotkeys, 0) AS hotkey_count, COALESCE(a.coldkeys, 0) AS coldkey_count " +
    "FROM k LEFT JOIN a ON a.name = k.name"
  );
}

/** (network, netuid, first span, last span, limit): the newest whole spans'
 * event counts, newest first, as many as can hold a page. */
const NEWEST_SPANS_SQL =
  "SELECT span, sum(events)::bigint AS n FROM chain.subnet_event_spans " +
  "WHERE network_id = ? AND netuid = ? AND span BETWEEN ? AND ? " +
  "GROUP BY span ORDER BY span DESC LIMIT ?";

/** A non-negative integer the driver returned, or null: an absent value is
 * never read as zero. */
const wholeNumber = (value: unknown): number | null => {
  if (value == null) return null;
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
};

/** A number the driver returned, or null where SQL's is NULL. */
const cell = (value: unknown): number | null => {
  if (value == null) return null;
  const n = Number(value);
  if (!Number.isFinite(n))
    throw new Error("Subnet summary exceeds numeric range");
  return n;
};

/** A count or block the fold always has. */
const whole = (value: unknown): number => {
  const n = wholeNumber(value);
  if (n === null) throw new Error("Subnet summary cell unreadable");
  return n;
};

export interface ChainCoreSubnetEventSummary {
  kinds: Row[];
  recent: AccountEventsRow[];
}

async function readSummary(
  store: ChainViewsStore,
  core: string,
  netuid: number,
  cutoff: number,
  limit: number,
): Promise<ChainCoreSubnetEventSummary | undefined> {
  const [window] = await store.query<{
    floor?: unknown;
    head?: unknown;
    floor_ms?: unknown;
    pending?: unknown;
  }>(WINDOW_SQL, [core]);
  const floor = wholeNumber(window?.floor);
  const head = wholeNumber(window?.head);
  // Number(null) is 0, which would read a missing floor time as the epoch.
  const floorMs = cell(window?.floor_ms);
  if (floor === null || head === null || floor > head) return undefined;
  // A window starting before the core's floor is the archive's to answer.
  if (floorMs === null || cutoff < floorMs) return undefined;
  const { low, high } = await chainCoreSelectorBlocks(
    store,
    core,
    { side: "all", account: "*", netuid, observedStart: cutoff },
    floor,
    head,
  );
  if (window!.pending != null) {
    const pending = wholeNumber(window!.pending);
    if (pending === null || pending >= low) return undefined;
  }
  if (low > high) return { kinds: [], recent: [] };
  // Whole spans lie inside [low, high]; the blocks outside them at each end
  // are read from the account index.
  const firstSpan = Math.ceil(low / CHAIN_CORE_SUBNET_SPAN);
  const lastSpan = Math.floor((high + 1) / CHAIN_CORE_SUBNET_SPAN) - 1;
  const spanned = firstSpan <= lastSpan;
  const bottom: [number, number] = spanned
    ? [low, firstSpan * CHAIN_CORE_SUBNET_SPAN - 1]
    : [low, high];
  const top: [number, number] = [(lastSpan + 1) * CHAIN_CORE_SUBNET_SPAN, high];
  const edges = (spanned ? [top, bottom] : [bottom]).filter(
    ([first, last]) => first <= last,
  );
  const kinds = await store.query<Row>(kindsSql(edges.length), [
    core,
    netuid,
    firstSpan,
    lastSpan,
    ...edges.flatMap(([first, last]) => [core, first, last, netuid]),
    core,
    netuid,
    low,
    core,
    core,
  ]);
  // The recent page's blocks: the head's partial span, then whole spans
  // newest first until their events can fill the page, then the window's
  // first partial span if they cannot.
  const ranges: [number, number][] = spanned
    ? edges.filter((edge) => edge === top)
    : [];
  let held = 0;
  if (spanned) {
    const newest = await store.query<{ span?: unknown; n?: unknown }>(
      NEWEST_SPANS_SQL,
      [core, netuid, firstSpan, lastSpan, limit],
    );
    for (const { span, n } of newest) {
      if (held >= limit) break;
      const first = whole(span) * CHAIN_CORE_SUBNET_SPAN;
      ranges.push([first, first + CHAIN_CORE_SUBNET_SPAN - 1]);
      held += whole(n);
    }
  }
  if (held < limit) ranges.push(...edges.filter((edge) => edge === bottom));
  const read = spanRowsQuery(
    core,
    ranges,
    { text: "e.netuid = ?", values: [netuid] },
    limit,
  );
  const recent = (
    ranges.length ? await store.query<SpanRow>(read.text, read.values) : []
  )
    .map(chainCoreAccountEventRow)
    .sort(
      (a, b) =>
        b.observed_at! - a.observed_at! ||
        b.block_number! - a.block_number! ||
        b.event_index! - a.event_index!,
    );
  return {
    kinds: kinds.map((row) => ({
      event_kind: String(row.event_kind),
      event_count: whole(row.event_count),
      first_block: whole(row.first_block),
      last_block: whole(row.last_block),
      first_observed_at: whole(row.first_observed_at),
      last_observed_at: whole(row.last_observed_at),
      amount_tao: cell(row.amount_tao),
      alpha_amount: cell(row.alpha_amount),
      hotkey_count: whole(row.hotkey_count),
      coldkey_count: whole(row.coldkey_count),
    })),
    recent,
  };
}

/**
 * A subnet's kinds and newest `limit` events over the window from `cutoff`
 * to the core's head, as foldSubnetEventSummaryRows gives them; undefined
 * where the spans cannot answer it whole or their read failed, so the caller
 * folds the rows as before.
 */
export async function loadChainCoreSubnetEventSummary(
  env: unknown,
  netuid: number,
  cutoff: number,
  limit: number,
): Promise<ChainCoreSubnetEventSummary | undefined> {
  const store = chainViewsStore(env);
  if (!store || !(cutoff > 0)) return undefined;
  try {
    return await readSummary(
      store,
      chainCoreNetwork("mainnet"),
      netuid,
      cutoff,
      limit,
    );
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    console.error(
      JSON.stringify({
        event: "chain-core-subnet-event-summary",
        ok: false,
        reason: reason.slice(0, 300),
      }),
    );
    return undefined;
  }
}
