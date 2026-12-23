// Block drill-down from the chain core (ADR 0029 phase 1b, ADR 0033), which
// holds every block's detail families from genesis.
//
// A GAP DECLINES. It never answers empty. An empty extrinsics array is
// indistinguishable from a block that genuinely had none, so the chain core's
// answer is authoritative ONLY for a block inside every detail family's
// complete range (`chain.coverage`). Any other block the core cannot answer
// whole -- past its head, or a failed read -- DECLINES: `answerBlockDetail`
// returns `{kind:"gap"}` and the caller turns it into a 503 with a typed
// code, which a client can retry and a human can diagnose; an empty 200 is
// neither.

import {
  buildBlockExtrinsics,
  buildExtrinsic,
  MAX_EMBEDDED_CHAIN_EVENTS,
} from "./extrinsics.ts";
import { buildBlockEvents, formatAccountEvent } from "./account-events.ts";
import { decodeChainEventArgs } from "./chain-event-args.ts";
import { parseJsonPreservingBigInts } from "./big-int-safe-json.ts";
import { resolveReadBlocksSeam } from "./blocks-seam.ts";
import {
  CHAIN_CORE_DETAIL,
  CHAIN_CORE_EXTRINSIC_HASH_KEYS,
  chainCoreExtrinsicKeys,
  chainCoreExtrinsicRows,
  chainCoreNetwork,
  chainViewsStore,
  type ChainCoreExtrinsicFeed,
  type ChainViewsStore,
} from "./chain-core-read.ts";
import { type ChainNetworkId, DEFAULT_CHAIN_NETWORK } from "./chain-network.ts";
import { loadAccountKindEventsKeyed } from "./chain-core-basket-claims.ts";
import { safeBlockNumber } from "./history-readers.ts";
import { hasRetainedHistoryStore } from "./retained-history-store.ts";
import { registerModuleStateReset } from "./module-state-registry.ts";
import { summarizeEvent } from "@jsonbored/chain-summaries";

type Row = Record<string, unknown>;

/** The chain core's name for the network this tier serves (mainnet's alone). */
const CORE_NETWORK = chainCoreNetwork(DEFAULT_CHAIN_NETWORK);

/**
 * Rows for one read, from the chain core's views (ADR 0029 phase 1b), which
 * the native application binds. Without them, or on a failed read, the answer
 * is null: the caller falls through to the lakehouse and then declines. A
 * hot-tier failure must never fail the request.
 */
async function read(
  env: unknown,
  core:
    | { sql: string; params: unknown[] }
    | ((store: ChainViewsStore) => Promise<Row[]>),
): Promise<Row[] | null> {
  const store = chainViewsStore(env);
  if (!store) return null;
  try {
    const rows =
      typeof core === "function"
        ? await core(store)
        : await store.query<Row>(core.sql, core.params);
    return rows.map((row) => ({ ...row }));
  } catch (error) {
    return coreReadFailed(error);
  }
}

/**
 * A failed chain-core read, logged where it is absorbed: the caller falls
 * through to the archive or declines as before, but a timed-out or failing
 * statement is never silent (the account extrinsics route timed out at 30 s
 * twice on 2026-12-03 with nothing in the log).
 */
function coreReadFailed(error: unknown): null {
  const reason = error instanceof Error ? error.message : String(error);
  console.error(
    JSON.stringify({
      event: "chain-core-detail-read",
      ok: false,
      reason: reason.slice(0, 300),
    }),
  );
  return null;
}

/**
 * A non-negative block-shaped integer, or null.
 *
 * This is `safeBlockNumber` itself, re-exported rather than reimplemented. A
 * second parser here would be a second place for a ref to mean something
 * different: a loose `Number(value)` accepts "0xabc" as block 2,748, which
 * would route a short hash to a height the caller never asked for. The R2-SQL
 * module owns the rule because it had to get it right first; this tier binds
 * parameters instead of interpolating them, but the PARSING question is
 * identical and must have one answer.
 */
export { safeBlockNumber as hotBlockNumber };

const BLOCK_HASH = /^0x[0-9a-f]{64}$/i;

/** The columns the extrinsic formatter reads, in the cold tier's order so both
 * tiers hand `formatExtrinsic` the identical shape. */
const EXTRINSIC_COLUMNS =
  "block_number, extrinsic_index, extrinsic_hash, signer, call_module, " +
  "call_function, success, fee_tao, tip_tao, call_args, observed_at";
/** Ditto for account events. */
const ACCOUNT_EVENT_COLUMNS =
  "block_number, event_index, extrinsic_index, event_kind, hotkey, coldkey, " +
  "netuid, uid, amount_tao, alpha_amount, observed_at";
/** One chain.account_event_rows row as ACCOUNT_EVENT_COLUMNS selects it, each
 * cell as the driver hands it (a bigint or numeric arrives as text). */
type AccountEventRow = {
  block_number: string | number;
  event_index: number;
  extrinsic_index: number | null;
  event_kind: string;
  hotkey: string | null;
  coldkey: string | null;
  netuid: number | null;
  uid: number | null;
  amount_tao: string | number | null;
  alpha_amount: string | number | null;
  observed_at: string | number | null;
};
/** Ditto for chain events: the feed, one block and one extrinsic's events
 * select the same list, so none can hand `formatChainEvent` another shape. */
export const CHAIN_EVENT_COLUMNS =
  "block_number, event_index, pallet, method, args, phase, extrinsic_index, " +
  "observed_at";
/** The cold tier embeds at most this many events in an extrinsic-detail
 * payload; the hot tier embeds the same number so the payload does not change
 * shape across the seam. */
const MAX_EMBEDDED_EVENTS = 50;

export interface ChainDetailCoverage {
  /** Oldest block still resident after the prune. */
  floor: number;
  /** Newest block the lane has written. */
  head: number;
  /** `observed_at` of that newest block, epoch ms. */
  headObservedAt: number | null;
}

/**
 * The window the hot tier currently holds, or null when it holds nothing (a
 * deployment with no lane, CI, the window before the first POST).
 */
export async function chainDetailCoverage(
  env: unknown,
): Promise<ChainDetailCoverage | null> {
  // Over the chain core, the window is what EVERY detail family holds
  // completely (chain.coverage): headers are kept for all of history, so a
  // block's presence alone says nothing about its extrinsics or events.
  const rows = await read(env, {
    sql: CHAIN_CORE_DETAIL.coverage,
    params: [CORE_NETWORK, CORE_NETWORK],
  });
  const row = rows?.[0];
  const floor = safeBlockNumber(row?.floor);
  const head = safeBlockNumber(row?.head);
  if (floor === null || head === null) return null;
  return { floor, head, headObservedAt: safeBlockNumber(row?.observed) };
}

/** The highest block the lane has synced, for the producer's resume call. */
export async function chainDetailHead(env: unknown): Promise<number | null> {
  return (await chainDetailCoverage(env))?.head ?? null;
}

/** The newest block header the chain core holds, or null when unreadable. */
export async function newestIndexedHeader(
  env: unknown,
): Promise<number | null> {
  const headers = await read(env, {
    sql: CHAIN_CORE_DETAIL.head,
    params: [CORE_NETWORK],
  });
  return safeBlockNumber(headers?.[0]?.head);
}

/** Resolve a block reference separately from its detail coverage. */
async function resolveHotRef(
  env: unknown,
  ref: string,
): Promise<{ height: number; covered: boolean } | null> {
  const asNumber = safeBlockNumber(ref);
  // A block the chain core holds is COVERED only inside every detail family's
  // complete range: its header is kept for all of history, its detail is not.
  if (asNumber !== null) {
    const rows = await read(env, {
      sql: CHAIN_CORE_DETAIL.coveredHeight,
      params: [CORE_NETWORK, asNumber],
    });
    // Only an uncovered height needs a second read. Detail can trail the
    // headers, so a height above the detail window alone is still a gap.
    // A height beyond the last indexed header is an unknown ref for now.
    // Preserve the gap on either failed read or an empty header store.
    if (rows?.length === 0) {
      const head = await newestIndexedHeader(env);
      if (head !== null && asNumber > head) return null;
    }
    return { height: asNumber, covered: Boolean(rows?.length) };
  }
  if (!BLOCK_HASH.test(String(ref).trim())) return null;
  const hash = String(ref).trim().toLowerCase();
  const rows = await read(env, {
    // The hash resolves through the base table's own index; a hash the core
    // holds outside the detail window resolves, and is not covered.
    sql: CHAIN_CORE_DETAIL.coveredHash,
    params: [CORE_NETWORK, hash.slice(2)],
  });
  const height = safeBlockNumber(rows?.[0]?.block_number);
  if (height === null) return null;
  // The chain core says per row whether the block it resolves is covered.
  return { height, covered: rows?.[0]?.covered === true };
}

/** Every extrinsic in one covered block, in read order. */
/**
 * The oldest `observed_at` this store still holds, or null when it holds
 * nothing / cannot be read.
 *
 * THE SEAM, DERIVED FROM THE STORE'S OWN FLOOR rather than pinned. The
 * chain-detail lane prunes to a rolling window, so how far back this tier
 * reaches is a property of the data at this instant -- a constant here would be
 * a claim about a window someone else tunes, and it would be wrong in the
 * direction that matters: too low, and a caller serves a page missing every
 * event below a floor this store never had.
 *
 * `MIN(observed_at)` is a single descent of the index 0017 added for exactly
 * this shape, so it costs a planner walk rather than a scan.
 */
export async function accountEventsHotFloorMs(
  env: unknown,
): Promise<number | null> {
  const rows = await read(env, {
    // The time of the first block the account index holds completely.
    sql: CHAIN_CORE_DETAIL.accountEventsFloor,
    params: [CORE_NETWORK],
  });
  if (rows === null || rows.length === 0) return null;
  return safeBlockNumber(rows[0]?.floor_ms);
}

/**
 * One account's newest events from the hot store, newest first.
 *
 * THE READ THIS TABLE HAD NO INDEX FOR until migration 0032. It is written by
 * the chain-detail lane and holds the head of the chain -- measured 2026-08-16,
 * 931,486 rows spanning 2026-08-15T22:27Z to the head -- and it was indexed for
 * the two questions the BLOCK routes ask and neither question the ACCOUNT
 * routes ask. So the account family read past a populated, sub-millisecond
 * store straight into the lakehouse, where R2 SQL costs seconds per query
 * almost regardless of what it scans.
 *
 * Measured before and after that migration, on an account with nothing in the
 * window -- the common case, because the quieter the account the more rows the
 * old plan read to prove there were none:
 *
 *   before  748.769 ms, 24,185 buffers, "Rows Removed by Filter: 932266"
 *   after     0.091 ms,      7 buffers, BitmapOr over the two new indexes
 *
 * THE SAME DISJUNCTION the lakehouse leg uses, deliberately: `hotkey = X OR
 * coldkey = X` stands in for data-api's two-scan merge, and the two tiers
 * answering the same question differently is the class of bug that makes a feed
 * change shape depending on how old it is.
 *
 * Returns null when the store is unbound or the query fails, never a partial
 * page: the caller falls through to the lakehouse, which is slower and whole.
 */
/**
 * This account's events at or above `floorMs`, from the hot store -- or null
 * when the store cannot prove it covers that floor.
 *
 * THE PRIMITIVE EVERY POST-FOLD PROBE WANTS, extracted rather than repeated.
 * `/events` had this logic inline; the summary card, the transfer feed and the
 * counterparty scan all ask the same question of the same window, and three
 * copies of an overlap check is three chances for one of them to be subtly
 * wrong about the direction of a comparison.
 *
 * ## Why this is worth the extraction, measured
 *
 * `Server-Timing` on the account card, 2026-08-16, after the projection and the
 * hot tier were already in place:
 *
 *   r2;dur=87;desc="2 calls"      the projection: pointer + shard
 *   neon;dur=143;desc="2 calls"   the hot tier
 *   r2sql;dur=3210;desc="2 calls" the post-fold probes
 *
 * R2 SQL is ~1.6s PER QUERY and 87% of that request, almost regardless of what
 * it scans -- and both of those queries ask only "what happened after the fold
 * edge", which is the window this store holds. Nothing bounded them better;
 * they simply asked the wrong store.
 *
 * ## The overlap, checked and never assumed
 *
 * The caller's `floorMs` is where the projection stops. This store starts at
 * its own `MIN(observed_at)`, which the chain-detail lane's prune moves. They
 * cover all of time together ONLY while the store's floor sits at or below the
 * caller's -- measured that day at 22:27Z against a fold edge of 00:00Z, about
 * ninety minutes of overlap. A page built across a gap is silently missing
 * every event in it, so anything short of a proven overlap returns null and the
 * caller keeps the R2 SQL probe it had.
 *
 * BOTH READS AT ONCE: neither the floor nor the page depends on the other's
 * result, and issuing a page read that gets discarded when the check fails
 * costs one indexed query (0.091 ms measured) against halving the wall clock of
 * the path that succeeds.
 */
export async function loadAccountEventsAboveFloorHotTier(
  env: unknown,
  ss58: string,
  floorMs: number,
  limit: number,
): Promise<Row[] | null> {
  const [hotFloorMs, rows] = await Promise.all([
    accountEventsHotFloorMs(env),
    loadAccountEventsHotTier(env, ss58, limit),
  ]);
  if (hotFloorMs === null || hotFloorMs > floorMs) return null;
  return rows;
}

export async function loadAccountEventsHotTier(
  env: unknown,
  ss58: string,
  limit: number,
): Promise<Row[] | null> {
  const need = safeBlockNumber(limit);
  if (need === null || need <= 0) return null;
  return read(env, {
    sql: CHAIN_CORE_DETAIL.accountEvents(ACCOUNT_EVENT_COLUMNS),
    params: [ss58, CORE_NETWORK, need, CORE_NETWORK, need, CORE_NETWORK, need],
  });
}

/** The ≥v441 Root-claim flow (#13163): claims land as Basket* events, so the
 * root-claim surface reads this account's claim events off the same store.
 * The kind list is the CALLER's (account-root-claim.ts owns which kinds are
 * claim flow); it is interpolated as quoted literals rather than bound
 * because a variable-length IN list would change the statement shape per
 * request. Every kind comes
 * from a fixed in-repo constant, never from the request. */
export async function loadAccountBasketClaimEventsHotTier(
  env: unknown,
  ss58: string,
  kinds: readonly string[],
  limit: number,
): Promise<Row[] | null> {
  const need = safeBlockNumber(limit);
  if (need === null || need <= 0) return null;
  if (kinds.length === 0 || kinds.some((kind) => !/^[A-Za-z0-9]+$/.test(kind)))
    return null;
  // The claims' own keys first (src/chain-core-basket-claims.ts): the day
  // rollup's claim days, then only their blocks. The statement below walks
  // the whole window and answers only while the rollup is still filling.
  const store = chainViewsStore(env);
  if (!store) return null;
  const keyed = await loadAccountKindEventsKeyed<AccountEventRow>(
    store,
    CORE_NETWORK,
    ss58,
    kinds,
    need,
    ACCOUNT_EVENT_COLUMNS,
  );
  if (keyed !== undefined) return keyed.map((row) => ({ ...row }));
  const list = kinds.map((kind) => `'${kind}'`).join(",");
  return read(env, {
    sql: CHAIN_CORE_DETAIL.accountKindEvents(ACCOUNT_EVENT_COLUMNS, list),
    params: [CORE_NETWORK, ss58, ss58, need],
  });
}

export async function loadBlockExtrinsicsHotTier(
  env: unknown,
  ref: string,
  height: number,
  page: { limit: number; offset?: number | null },
): Promise<ReturnType<typeof buildBlockExtrinsics> | null> {
  const limit = safeBlockNumber(page.limit);
  const offset = safeBlockNumber(page.offset ?? 0);
  if (limit === null || offset === null || limit <= 0) return null;
  const rows = await read(env, {
    sql: CHAIN_CORE_DETAIL.blockExtrinsics(EXTRINSIC_COLUMNS),
    params: [CORE_NETWORK, height, limit, offset],
  });
  if (rows === null) return null;
  return buildBlockExtrinsics(rows, ref, height, { limit, offset });
}

/** Every account event in one covered block, in read order. */
export async function loadBlockEventsHotTier(
  env: unknown,
  ref: string,
  height: number,
  page: { limit: number; offset?: number | null },
): Promise<ReturnType<typeof buildBlockEvents> | null> {
  const limit = safeBlockNumber(page.limit);
  const offset = safeBlockNumber(page.offset ?? 0);
  if (limit === null || offset === null || limit <= 0) return null;
  const rows = await read(env, {
    sql: CHAIN_CORE_DETAIL.blockAccountEvents(ACCOUNT_EVENT_COLUMNS),
    params: [CORE_NETWORK, height, limit, offset],
  });
  if (rows === null) return null;
  // The block's TRUE event total, from the coverage register the sync writes
  // alongside these rows -- an indexed primary-key lookup, not a scan. Without
  // it `event_count` was just this page's length, so it tracked `limit` instead
  // of the block.
  // Over the chain core the total is the rows its account index holds for the
  // block, the same set the page reads (pallet accounts' fee and emission
  // bookkeeping is not indexed; those events stay in chain-events).
  const totals = await read(env, {
    sql: CHAIN_CORE_DETAIL.blockAccountEventCount,
    params: [CORE_NETWORK, height],
  });
  const totalCount = safeBlockNumber(totals?.[0]?.account_event_count);
  return buildBlockEvents(rows, ref, height, { limit, offset, totalCount });
}

export interface ChainEventApi {
  block_number: number | null;
  event_index: number | null;
  pallet: unknown;
  method: unknown;
  args: unknown;
  phase: unknown;
  extrinsic_index: number | null;
  observed_at: number | null;
  summary: string | null;
}

/**
 * One chain event row -> the API event shape.
 *
 * This is the SAME sequence the deleted Postgres tier's `coerceEvent` ran
 * (decode the args, then summarize from the decoded form, never the raw one),
 * with one addition the tiers do not share: Postgres handed back JSONB already
 * parsed into an object, while D1 and the Iceberg lakehouse both hand back the
 * column as TEXT, so exact integer parsing happens here. Malformed text degrades to
 * null args rather than failing the block -- one undecodable event must not
 * empty a block's feed.
 *
 * AN ALREADY-PARSED `args` PASSES STRAIGHT THROUGH, which is what makes this
 * formatter safe to share with the cold tier (#9260). Both live stores hand
 * back a string today, but `String(anObject)` is "[object Object]" -- it would
 * fail to parse and null out the args of EVERY event in the block rather than
 * failing visibly. The type check costs nothing and removes the trap.
 */
export function formatChainEvent(
  row: Row | null | undefined,
): ChainEventApi | null {
  if (!row || typeof row !== "object") return null;
  let parsed: unknown = null;
  if (typeof row.args === "string") {
    try {
      parsed = parseJsonPreservingBigInts(row.args);
    } catch {
      parsed = null;
    }
  } else if (row.args != null) {
    parsed = row.args;
  }
  const pallet = (row.pallet as string | null | undefined) ?? null;
  const method = (row.method as string | null | undefined) ?? null;
  const args = decodeChainEventArgs(parsed, { pallet, method });
  return {
    block_number: safeBlockNumber(row.block_number),
    event_index: safeBlockNumber(row.event_index),
    pallet,
    method,
    args,
    phase: row.phase ?? null,
    extrinsic_index: safeBlockNumber(row.extrinsic_index),
    observed_at: safeBlockNumber(row.observed_at),
    // From the DECODED args above, never the raw value: summarizeEvent's
    // templates read the account-decoded, positional-hinted shape.
    summary: summarizeEvent(pallet, method, args) ?? null,
  };
}

/** Every chain event in one covered block, in read order. The payload shape is
 * the one `/api/v1/blocks/{n}/chain-events` has always published. */
/**
 * The newest chain events at or below `ceiling`, from the hot store.
 *
 * ## The route this exists for was serving NOTHING
 *
 * Measured live 2026-08-17, `/api/v1/chain-events?limit=5` -- the explorer's
 * "what is happening on chain" feed:
 *
 *   16.9s, 0 rows, x-metagraph-degraded: tier_unavailable
 *   server-timing: r2sql;dur=15030;desc="1 call"
 *
 * 15,030ms is the lakehouse query ceiling. The read is already block-windowed
 * (5,000 blocks, 18.6 MB measured) and still could not finish, so the feed
 * answered an empty list with a degraded header on every request.
 *
 * The same rows are in the chain core, ordered by `(block_number,
 * event_index)`, which is this feed's exact sort order, and the answer is
 * NEWER: the core tracks the chain head, while the lakehouse ceiling this feed
 * read down from is the decode seam.
 *
 * ## A SHORT PAGE IS FINAL INSIDE THE EVENTS COVERAGE
 *
 * The chain core holds the events family whole over `chainEventsCoverage`'s
 * range -- genesis to the head (ADR 0033) -- so a page whose window lies inside
 * that range is the complete answer for the window, short or not. The caller
 * (src/chain-events-cold-tier.ts) checks the window against the coverage
 * before it reads, and declines a window the coverage does not span.
 *
 * `pallet`/`method` are applied here rather than filtered afterwards, for the
 * same reason: a filter applied to a page already cut to `limit` would return
 * fewer than the caller asked for while more matches existed.
 */
/**
 * The newest extrinsics at or below `ceiling`, from the hot store.
 *
 * The sibling of `loadChainEventsHeadHotTier`, for the same reason and with the
 * same rules -- see that function for the full argument. Measured live
 * 2026-08-17, `/api/v1/extrinsics?limit=11` spent 7,637ms in the lakehouse for
 * a page the hot tier answers from its keys (src/chain-core-read.ts).
 *
 * ORDERED BY `observed_at` FIRST, matching the lakehouse leg exactly. The public
 * cursor token encodes this composite key, so a tier ordering differently would
 * emit tokens the other tier mis-seeks on -- and extrinsics share a block, so no
 * prefix of the key is a total order on its own.
 */
export async function loadExtrinsicsHeadHotTier(
  env: unknown,
  options: {
    limit: number;
    /** Read at or below this `observed_at`; null starts at the head. */
    ceilingObservedAt: number | null;
    floorObservedAt?: number | null;
    block?: number | null;
    /** Strictly after this row in the descending feed's total order. */
    cursor?: readonly [number, number, number] | null;
    signer?: string | null;
    module?: string | null;
    callFunction?: string | null;
    success?: boolean | null;
    /** The `?block_start`/`?block_end` window, when the caller gave one. */
    blockStart?: number | null;
    blockEnd?: number | null;
  },
): Promise<Row[] | null> {
  const need = safeBlockNumber(options.limit);
  if (need === null || need <= 0) return null;
  // The chain core's read takes every filter below, the cursor by (block,
  // index): its observed_at is the block's own time, so that order is the
  // feed's order, and it is the one its indexes hold.
  const core: ChainCoreExtrinsicFeed = { network: CORE_NETWORK, limit: need };
  // THE BLOCK WINDOW IS PART OF THE QUESTION, and the first version of this
  // dropped it -- which is a WRONG ANSWER, not a slow one: a windowed request
  // would have been handed the newest N regardless of the window. The full
  // suite caught it through the inverted-window short-circuit, which is the
  // case that makes the omission observable.
  //
  // An INVERTED window matches nothing at any height, so it refuses here rather
  // than issuing a query whose result is knowable without asking.
  const startBlock =
    options.blockStart == null ? null : safeBlockNumber(options.blockStart);
  if (options.blockStart != null && startBlock === null) return null;
  const endBlock =
    options.blockEnd == null ? null : safeBlockNumber(options.blockEnd);
  if (options.blockEnd != null && endBlock === null) return null;
  if (startBlock !== null && endBlock !== null && startBlock > endBlock) {
    return null;
  }
  core.blockStart = startBlock;
  core.blockEnd = endBlock;
  for (const [value, key] of [
    [options.block, "block"],
    [options.floorObservedAt, "floorObservedAt"],
  ] as const) {
    if (value == null) continue;
    const parsed = safeBlockNumber(value);
    if (parsed === null) return null;
    core[key] = parsed;
  }
  if (options.cursor != null) {
    if (
      !Array.isArray(options.cursor) ||
      options.cursor.length !== 3 ||
      options.cursor.some((value) => safeBlockNumber(value) === null)
    )
      return null;
    core.cursor = [options.cursor[1], options.cursor[2]];
  }
  if (options.ceilingObservedAt !== null) {
    const ceiling = safeBlockNumber(options.ceilingObservedAt);
    if (ceiling === null) return null;
    core.ceilingObservedAt = ceiling;
  }
  for (const key of ["signer", "module", "callFunction"] as const) {
    const value = options[key];
    if (value == null) continue;
    if (typeof value !== "string" || value === "") return null;
    core[key] = value;
  }
  if (options.success != null) {
    if (typeof options.success !== "boolean") return null;
    core.success = options.success;
  }
  const store = chainViewsStore(env);
  if (!store) return null;
  // The chain core: the page's keys, then exactly those rows.
  try {
    const keys = await chainCoreExtrinsicKeys(store, core);
    if (keys.length === 0) return [];
    const rows: Row[] = [];
    const missing = keys.filter((key) => {
      const row = keptExtrinsicRow(key);
      if (row) rows.push(row);
      return !row;
    });
    if (missing.length > 0) {
      const read = chainCoreExtrinsicRows(
        EXTRINSIC_COLUMNS,
        CORE_NETWORK,
        missing,
      );
      const settled = Date.now() - EXTRINSIC_ROW_SETTLED_MS;
      for (const row of await store.query<Row>(read.sql, read.params)) {
        keepExtrinsicRow(row, settled);
        rows.push(row);
      }
    }
    return rows
      .sort(
        (a, b) =>
          safeBlockNumber(b.block_number)! - safeBlockNumber(a.block_number)! ||
          safeBlockNumber(b.extrinsic_index)! -
            safeBlockNumber(a.extrinsic_index)!,
      )
      .map((row) => ({ ...row }));
  } catch (error) {
    return coreReadFailed(error);
  }
}

// A RENDERED EXTRINSIC ROW IS KEPT ONCE ITS BLOCK HAS SETTLED. Rendering a key
// in a compressed chunk decompresses the whole batch it sits in, about a tenth
// of a second each, so an account's page of 25 old extrinsics took 2.7 s on
// every read (metagraphed#13723). A row's every column -- the extrinsic, its
// signer's address, its call's names and its block's time -- is fixed once the
// block is final, so a block an hour old (Subtensor finalizes in seconds) is
// rendered once and kept by its key. The keep is bounded in rows and skips a
// row whose arguments are large, so a weights extrinsic cannot fill it, and the
// row used longest ago goes first.
export const EXTRINSIC_ROW_SETTLED_MS = 3_600_000;
export const EXTRINSIC_ROWS_KEPT_MAX = 4_096;
export const EXTRINSIC_ROW_KEPT_ARGS_MAX = 16_384;
const keptExtrinsicRows = new Map<string, Row>();
registerModuleStateReset("src/chain-core-detail.ts", () =>
  keptExtrinsicRows.clear(),
);

function keptExtrinsicRow(key: readonly [number, number]): Row | undefined {
  const at = `${key[0]}:${key[1]}`;
  const row = keptExtrinsicRows.get(at);
  if (row) {
    keptExtrinsicRows.delete(at);
    keptExtrinsicRows.set(at, row);
  }
  return row;
}

function keepExtrinsicRow(row: Row, settled: number): void {
  const time = safeBlockNumber(row.observed_at);
  if (time === null || time > settled) return;
  if (String(row.call_args ?? "").length > EXTRINSIC_ROW_KEPT_ARGS_MAX) return;
  keptExtrinsicRows.set(`${row.block_number}:${row.extrinsic_index}`, {
    ...row,
  });
  if (keptExtrinsicRows.size > EXTRINSIC_ROWS_KEPT_MAX)
    keptExtrinsicRows.delete(keptExtrinsicRows.keys().next().value as string);
}

export async function loadChainEventsHeadHotTier(
  env: unknown,
  options: {
    limit: number;
    /** Read at or below this block; null starts at the head. */
    ceiling: number | null;
    floor?: number;
    cursorEventIndex?: number | null;
    pallet?: string | null;
    method?: string | null;
  },
  network: ChainNetworkId = DEFAULT_CHAIN_NETWORK,
): Promise<Row[] | null> {
  const need = safeBlockNumber(options.limit);
  if (need === null || need <= 0) return null;
  const where: string[] = [];
  const params: unknown[] = [];
  if (options.ceiling !== null) {
    const ceiling = safeBlockNumber(options.ceiling);
    if (ceiling === null) return null;
    where.push("block_number <= ?");
    params.push(ceiling);
  }
  if (options.floor !== undefined) {
    const floor = safeBlockNumber(options.floor);
    if (floor === null) return null;
    where.push("block_number >= ?");
    params.push(floor);
  }
  if (options.cursorEventIndex != null) {
    const index = safeBlockNumber(options.cursorEventIndex);
    if (index === null || options.ceiling === null) return null;
    where.push("(block_number < ? OR event_index < ?)");
    params.push(options.ceiling, index);
  }
  const named: ("pallet" | "name")[] = [];
  const names: string[] = [];
  for (const [value, column] of [
    [options.pallet, "pallet"],
    [options.method, "name"],
  ] as [unknown, "pallet" | "name"][]) {
    if (value == null) continue;
    if (typeof value !== "string" || value === "") return null;
    // BOUND, not interpolated: this store speaks parameters, unlike R2 SQL --
    // see `safeNameLiteral`'s existence on the lakehouse side for what the
    // absence of them costs.
    named.push(column);
    names.push(value);
  }
  const core = chainCoreNetwork(network);
  if (named.length === 0)
    return read(env, {
      sql: CHAIN_CORE_DETAIL.chainEventFeed(CHAIN_EVENT_COLUMNS, where),
      params: [core, ...params, need],
    });
  return read(env, async (store) => {
    // The kinds' ids first, so each reaches the page's plan as a constant.
    const found = await store.query<{ kind: unknown }>(
      CHAIN_CORE_DETAIL.chainEventKinds(named),
      names,
    );
    // A name the core has never decoded has no event: a measured empty page.
    if (found.length === 0) return [];
    const kinds = found.map((row) => Number(row.kind));
    const sql = CHAIN_CORE_DETAIL.chainEventKindFeed(
      CHAIN_EVENT_COLUMNS,
      kinds.length,
      where,
    );
    const kind = kinds.length === 1 ? kinds[0] : `{${kinds.join(",")}}`;
    return store.query<Row>(sql, [core, kind, ...params, need]);
  });
}

/** The block range the chain core holds the events family whole. */
export interface ChainEventsCoverage {
  floor: number;
  head: number;
}

/**
 * The events family's complete range on `network` (chain.coverage), or null
 * when no chain core is bound, the read fails, or the family has no record.
 *
 * The events family's OWN record, not `chainDetailCoverage`'s intersection of
 * three: a chain-events read depends on the events alone, and an extrinsic or
 * account-index lag must not decline it.
 */
export async function chainEventsCoverage(
  env: unknown,
  network: ChainNetworkId = DEFAULT_CHAIN_NETWORK,
): Promise<ChainEventsCoverage | null> {
  const rows = await read(env, {
    sql: CHAIN_CORE_DETAIL.eventsCoverage,
    params: [chainCoreNetwork(network)],
  });
  const floor = safeBlockNumber(rows?.[0]?.floor);
  const head = safeBlockNumber(rows?.[0]?.head);
  return floor === null || head === null || floor > head
    ? null
    : { floor, head };
}

/** The height a 0x block hash names in the chain core, which keeps every
 * block's header (ADR 0033), or null for a hash it does not hold, a ref that
 * is not a hash, or a failed read. */
export async function chainBlockHeightByHash(
  env: unknown,
  ref: string,
  network: ChainNetworkId = DEFAULT_CHAIN_NETWORK,
): Promise<number | null> {
  const hash = String(ref).trim().toLowerCase();
  if (!BLOCK_HASH.test(hash)) return null;
  const rows = await read(env, {
    sql: CHAIN_CORE_DETAIL.coveredHash,
    params: [chainCoreNetwork(network), hash.slice(2)],
  });
  return safeBlockNumber(rows?.[0]?.block_number);
}

/** One pallet.method group of the chain-activity aggregate. */
export interface ChainEventStatsGroup {
  pallet: string | null;
  method: string | null;
  count: number;
}

/**
 * The pallet.method distribution over the newest `blocks` blocks the chain
 * core holds the events family whole for, busiest first, or null when it
 * cannot answer: no chain core, a failed read, or a window reaching below the
 * events coverage's floor (a measurement it cannot make whole).
 *
 * The window ends at the coverage's own head: "the most recent N blocks"
 * means the newest the chain core holds, and the core tracks the chain head.
 */
export async function loadChainEventsStatsHotTier(
  env: unknown,
  blocks: number,
  network: ChainNetworkId = DEFAULT_CHAIN_NETWORK,
): Promise<{
  first: number;
  last: number;
  groups: ChainEventStatsGroup[];
} | null> {
  const window = safeBlockNumber(blocks);
  if (window === null || window < 1) return null;
  const coverage = await chainEventsCoverage(env, network);
  if (!coverage) return null;
  const last = coverage.head;
  const first = Math.max(0, last - window + 1);
  if (first < coverage.floor) return null;
  const rows = await read(env, {
    sql: CHAIN_CORE_DETAIL.chainEventStats,
    params: [chainCoreNetwork(network), first, last],
  });
  if (rows === null) return null;
  const groups: ChainEventStatsGroup[] = [];
  for (const row of rows) {
    const count = safeBlockNumber(row.count);
    if (count === null) return null;
    groups.push({
      pallet: typeof row.pallet === "string" ? row.pallet : null,
      method: typeof row.method === "string" ? row.method : null,
      count,
    });
  }
  return { first, last, groups };
}

export async function loadBlockChainEventsHotTier(
  env: unknown,
  height: number,
  network: ChainNetworkId = DEFAULT_CHAIN_NETWORK,
): Promise<{
  block_number: number;
  count: number;
  events: ChainEventApi[];
} | null> {
  const rows = await read(env, {
    sql: CHAIN_CORE_DETAIL.blockChainEvents(CHAIN_EVENT_COLUMNS),
    params: [chainCoreNetwork(network), height],
  });
  if (rows === null) return null;
  const events = rows
    .map(formatChainEvent)
    .filter((event): event is ChainEventApi => Boolean(event));
  return { block_number: height, count: events.length, events };
}

/** (network, network, hash hex): one EVM transaction's Executed event
 * position and receipt from chain.evm_transactions (migration 0118), and
 * whether that table's fill is done. Always one row: a hash the table lacks
 * still says whether the lack is a measurement. */
const EVM_TRANSACTION_KEY =
  "SELECT x.block_number, x.event_index, x.gas_used, encode(x.logs_bloom, 'hex') AS logs_bloom, " +
  "NOT EXISTS (SELECT FROM chain.evm_transaction_fill f WHERE f.network_id = ? " +
  "AND f.pending_through >= f.first_block) AS indexed " +
  "FROM (SELECT 1) one LEFT JOIN chain.evm_transactions x " +
  "ON x.network_id = ? AND x.tx_hash = decode(?, 'hex')";

/** Where one EVM transaction's Executed event is, and its receipt. */
export interface EvmTransactionKey {
  /** Null when chain.evm_transactions holds no such hash. */
  position: {
    block_number: number;
    event_index: number;
    /** Null until the chain-core lane has posted the block's receipts. */
    gas_used: number | null;
    logs_bloom: string | null;
  } | null;
  /** Whether the fill has indexed every block held before 0118: only then
   * is a missing hash a measured absence rather than one not reached yet. */
  indexed: boolean;
}

/**
 * One EVM transaction's position by its hash (64 hex characters, no 0x), or
 * null when the chain core cannot answer: unbound, a failed read (0118 not
 * applied among them), or a row it cannot parse.
 */
export async function loadEvmTransactionKeyHotTier(
  env: unknown,
  hashHex: string,
): Promise<EvmTransactionKey | null> {
  if (!/^[0-9a-f]{64}$/.test(hashHex)) return null;
  const rows = await read(env, {
    sql: EVM_TRANSACTION_KEY,
    params: [CORE_NETWORK, CORE_NETWORK, hashHex],
  });
  const row = rows?.[0];
  if (!row || typeof row.indexed !== "boolean") return null;
  const indexed = row.indexed;
  if (row.block_number == null) return { position: null, indexed };
  const block = safeBlockNumber(row.block_number);
  const event = safeBlockNumber(row.event_index);
  if (block === null || event === null) return null;
  const bloom =
    typeof row.logs_bloom === "string" && /^[0-9a-f]{512}$/.test(row.logs_bloom)
      ? `0x${row.logs_bloom}`
      : null;
  return {
    position: {
      block_number: block,
      event_index: event,
      gas_used: row.gas_used == null ? null : safeBlockNumber(row.gas_used),
      logs_bloom: bloom,
    },
    indexed,
  };
}

/**
 * One extrinsic by `<block>-<index>` or by hash, with the account_events it
 * emitted embedded exactly as the cold tier embeds them.
 *
 * Returns null when the hot tier cannot answer AT ALL (no chain core, unusable
 * ref, or a row it does not hold) -- deliberately NOT the cold tier's
 * "confirmed absent" payload, because the hot tier's absence is never a
 * confirmation: it holds a few thousand blocks out of 8.7 million.
 */
export async function loadExtrinsicHotTier(
  env: unknown,
  ref: string,
): Promise<ReturnType<typeof buildExtrinsic> | null> {
  const composite = /^(\d+)-(\d+)$/.exec(String(ref).trim());
  let rows: Row[] | null;
  if (composite) {
    const block = safeBlockNumber(composite[1]);
    const index = safeBlockNumber(composite[2]);
    if (block === null || index === null) return null;
    rows = await read(env, {
      sql: CHAIN_CORE_DETAIL.extrinsicAt(EXTRINSIC_COLUMNS),
      params: [CORE_NETWORK, block, index],
    });
  } else {
    const hash = String(ref).trim();
    if (!BLOCK_HASH.test(hash)) return null;
    rows = await read(
      env,
      // The hash's keys from its own table (migration 0064), then the newest
      // of those rows whose whole hash is this one.
      async (store) => {
        const hex = hash.slice(2).toLowerCase();
        const keys = (
          await store.query<{
            block_number: unknown;
            extrinsic_index: unknown;
          }>(CHAIN_CORE_EXTRINSIC_HASH_KEYS, [CORE_NETWORK, hex])
        ).map(
          (key) =>
            [Number(key.block_number), Number(key.extrinsic_index)] as const,
        );
        if (keys.length === 0) return [];
        const rows = chainCoreExtrinsicRows(
          EXTRINSIC_COLUMNS,
          CORE_NETWORK,
          keys,
          hex,
        );
        return (await store.query<Row>(rows.sql, rows.params)).slice(0, 1);
      },
    );
  }
  const row = rows?.[0];
  if (!row) return null;

  const block = safeBlockNumber(row.block_number);
  const index = safeBlockNumber(row.extrinsic_index);
  let events: unknown[] = [];
  let chainEvents: unknown[] = [];
  if (block !== null && index !== null) {
    const [found, emitted] = await Promise.all([
      read(env, {
        sql: CHAIN_CORE_DETAIL.extrinsicAccountEvents(ACCOUNT_EVENT_COLUMNS),
        params: [CORE_NETWORK, block, index, MAX_EMBEDDED_EVENTS],
      }),
      read(env, {
        sql: CHAIN_CORE_DETAIL.extrinsicChainEvents(CHAIN_EVENT_COLUMNS),
        params: [CORE_NETWORK, block, index, MAX_EMBEDDED_CHAIN_EVENTS + 1],
      }),
    ]);
    // Events failing is not a reason to withhold the extrinsic -- the cold
    // tier makes the same call for the same reason.
    events = (found ?? []).map(formatAccountEvent).filter(Boolean);
    chainEvents = (emitted ?? []).map(formatChainEvent).filter(Boolean);
  }
  return buildExtrinsic(row, ref, events, chainEvents);
}

export type ChainDetailAnswer<T> =
  | { kind: "answer"; data: T }
  | {
      kind: "gap";
      block: number;
      seam: number;
      coverage: ChainDetailCoverage | null;
    }
  | { kind: "miss" };

/**
 * Route one block-scoped read to the chain core, and decline rather than
 * invent an empty answer for a block it cannot answer whole.
 *
 * `hot` is called only for a block every detail family covers, so its answer
 * -- including an EMPTY one -- is a measurement. A height the core does not
 * cover, or whose read failed, is a gap. A ref that names nothing the core
 * holds (an unknown hash, a future height or an invalid ref) is a miss, as
 * is every ref off mainnet, where no chain core holds detail.
 */
export async function answerBlockDetail<T>(
  env: unknown,
  ref: string,
  ops: { hot: (height: number) => Promise<T | null> },
  /** Which chain this ref belongs to (#8700). */
  network: ChainNetworkId = DEFAULT_CHAIN_NETWORK,
): Promise<ChainDetailAnswer<T>> {
  if (network !== DEFAULT_CHAIN_NETWORK) return { kind: "miss" };
  // No chain core and no history owner (a self-hosted deployment, CI): there
  // is nothing to decline for, so the route keeps its schema-stable empty.
  if (!chainViewsStore(env) && !hasRetainedHistoryStore(env))
    return { kind: "miss" };
  const resolved = await resolveHotRef(env, ref);
  if (!resolved) return { kind: "miss" };
  if (resolved.covered) {
    const hot = await ops.hot(resolved.height);
    if (hot) return { kind: "answer", data: hot };
  }
  const [seam, coverage] = await Promise.all([
    resolveReadBlocksSeam(env, {}, network),
    chainDetailCoverage(env),
  ]);
  return { kind: "gap", block: resolved.height, seam, coverage };
}

/**
 * The extrinsic-detail route's version of the same routing.
 *
 * `<block>-<index>` names a position, so it routes as a block read does and
 * an unanswerable position DECLINES. A hash names a thing: the chain core's
 * hash keys answer it, and one it does not hold keeps the schema-stable
 * `extrinsic: null`.
 */
export async function answerExtrinsicDetail(
  env: unknown,
  ref: string,
  /** Which chain this ref belongs to (#8700). */
  network: ChainNetworkId = DEFAULT_CHAIN_NETWORK,
): Promise<ChainDetailAnswer<ReturnType<typeof buildExtrinsic>>> {
  const composite = /^(\d+)-(\d+)$/.exec(String(ref).trim());
  if (composite)
    return answerBlockDetail(
      env,
      composite[1]!,
      { hot: () => loadExtrinsicHotTier(env, ref) },
      network,
    );
  if (network !== DEFAULT_CHAIN_NETWORK) return { kind: "miss" };
  const hot = await loadExtrinsicHotTier(env, ref);
  return hot ? { kind: "answer", data: hot } : { kind: "miss" };
}

/** For a height above every indexed header: not a gap, no such block yet. */
export function unknownBlockMessage(block: number, head: number): string {
  return (
    `Block ${block} is not indexed. The newest indexed block is ${head}, so ` +
    "it has not been produced yet or has only just been."
  );
}

/** The one message every declining route emits, so a client sees a single
 * diagnosable shape rather than four hand-written variants. */
export function chainDetailGapMessage(gap: {
  block: number;
  seam: number;
  coverage: ChainDetailCoverage | null;
}): string {
  const window = gap.coverage
    ? `${gap.coverage.floor}-${gap.coverage.head}`
    : "empty";
  return (
    `Block ${gap.block} lies outside the chain core's complete detail range ` +
    `(${window}), so its detail cannot be read right now. This is a gap in ` +
    `coverage, not a block without extrinsics or events.`
  );
}
