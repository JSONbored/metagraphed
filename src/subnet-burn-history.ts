// The registration-cost series (#9402): capture, retention and serving.
//
// `SubtensorModule.Burn` is re-priced by the registration auction, so the operator
// question is usually "is this subnet getting more or less expensive" rather than
// "what does it cost right now". Nothing answered it -- `subnet_hyperparams` stores
// the burn BOUNDS and not the live value, and `subnet_hyperparams_history` holds
// roughly one snapshot per subnet, which is a capture rather than a series.
//
// The capture rides on #9399's reader: every subnet's burn is ONE
// `state_queryStorageAt` call, so a tick costs one RPC round trip regardless of how
// many subnets exist, and `loadChainBurn` already returns exactly the shape persisted
// here. There is no second decoder to keep in step.

import { loadChainBurn } from "./chain-burn.ts";
import { BURN_HISTORY_RETENTION_MS } from "./subnet-burn-history-retention.ts";
export { BURN_HISTORY_RETENTION_MS } from "./subnet-burn-history-retention.ts";
import type { ChainNetworkId } from "./chain-network.ts";
import { BURN_HISTORY_MAX_POINTS } from "./route-limits.ts";
import { round9 } from "./lib/rao.ts";
import { selectedSubnetStateStore } from "./subnet-state-store.ts";

type Row = Record<string, unknown>;

/** The minimal producer-store surface used here (src/producer-store.ts),
 * structural so tests can inject a plain object. */
export interface BurnHistoryDb {
  query?<Row>(text: string, values?: unknown[]): Promise<Row[]>;
  run?(text: string, values?: unknown[]): Promise<{ changes: number }>;
  transaction?(
    statements: readonly { text: string; values?: unknown[] }[],
  ): Promise<{ changes: number }[]>;
}

export const SUBNET_BURN_HISTORY_TABLE = "subnet_burn_history";
// Qualified against 396-row captures, with room to catch up on expiry.
// This bounds direct work, not a guarantee of capacity at any subnet count.
export const BURN_HISTORY_PRUNE_MAX_ROWS = 2000;

export {
  BURN_HISTORY_MAX_POINTS,
  BURN_HISTORY_WINDOWS,
  DEFAULT_BURN_HISTORY_WINDOW,
} from "./route-limits.ts";

/**
 * Persist one tick's prices, and drop what has aged out.
 *
 * Never throws: a capture lane that could take down the cron it runs on would be worse
 * than a gap in the series. Returns what happened so the caller can log it.
 *
 * A subnet whose burn could not be read is an ABSENT row, never a zero one -- 0 is a
 * real price (netuid 76 reads a true zero and is the cheapest registration on the
 * network), so writing 0 for "unknown" would put a false bargain in the series.
 */
export async function captureSubnetBurnHistory(
  env: Env,
  {
    db,
    now = Date.now,
    network,
    load = loadChainBurn,
  }: {
    db?: BurnHistoryDb | null;
    now?: () => number;
    network?: ChainNetworkId;
    load?: typeof loadChainBurn;
  } = {},
): Promise<{
  ok: boolean;
  captured: number;
  /** One bounded sweep completed; expired backlog may remain. */
  pruned: boolean;
  reason?: string;
}> {
  if (!db?.transaction || !db?.run) {
    return {
      ok: false,
      captured: 0,
      pruned: false,
      reason: "no_store_binding",
    };
  }
  let card: Row;
  try {
    card = await load(env, network);
  } catch (error) {
    return {
      ok: false,
      captured: 0,
      pruned: false,
      reason: `chain_read_failed: ${String((error as Error)?.message ?? error)}`,
    };
  }

  const subnets = Array.isArray(card.subnets) ? (card.subnets as Row[]) : [];
  // The tick's own stamp, not each row's: every price in one batch was read from the
  // same block, so sharing one observed_at is what makes a cross-subnet comparison at
  // a point in time meaningful rather than smeared across the write.
  const observedAt = now();
  const rows = subnets
    .map((s) => ({
      netuid: numberOrNaN(s?.netuid),
      burn_tao: numberOrNaN(s?.burn_tao),
    }))
    .filter(
      (s) =>
        Number.isSafeInteger(s.netuid) &&
        s.netuid >= 0 &&
        Number.isFinite(s.burn_tao) &&
        s.burn_tao >= 0,
    );
  if (rows.length === 0) {
    return { ok: false, captured: 0, pruned: false, reason: "empty_read" };
  }

  // Rows the batch reports as actually written; see the note at the assignment.
  let written = 0;
  let writeError: unknown;
  let writeFailed = false;
  try {
    // ON CONFLICT DO UPDATE, not INSERT OR REPLACE (#10172).
    //
    // Both spellings are idempotent, and idempotence is the requirement: a
    // retried tick at the same millisecond must not be a primary-key error
    // that fails the whole batch. But `INSERT OR REPLACE` is SQLite's, and
    // POSTGRES REJECTS IT OUTRIGHT as a syntax error -- so the moment
    // subnet_burn_history became sole-store on Neon and producerStore started
    // handing this lane a Postgres runner, every write in this batch failed.
    //
    // It failed silently, which is the part that cost five hours: the catch
    // below turns it into `{ ok: false, reason }`, the cron dispatch ignores
    // the return, and this lane had no lane_health verdict. `ON CONFLICT ...
    // DO UPDATE` is understood by BOTH engines (SQLite has supported it since
    // 3.24), so one statement serves whichever store owns the table.
    const insertSql =
      `INSERT INTO ${SUBNET_BURN_HISTORY_TABLE}` +
      ` (netuid, observed_at, burn_tao) VALUES (?, ?, ?)` +
      ` ON CONFLICT (netuid, observed_at) DO UPDATE SET burn_tao = EXCLUDED.burn_tao`;
    // Each statement is plain data, built fresh per row -- the #10304 class
    // (a shared bound statement collapsing the batch into one row) cannot be
    // written in this shape.
    const batched = await db.transaction(
      rows.map((r) => ({
        text: insertSql,
        values: [r.netuid, observedAt, r.burn_tao],
      })),
    );
    // COUNT WHAT LANDED, NOT WHAT WE READ. `rows.length` is the intent, and
    // reporting it is how this lane spent 34 hours announcing `captured 129`
    // on ticks that wrote exactly one row (#10304). The store reports
    // `changes` per statement; a store that cannot count its own writes does
    // not get this lane.
    written = batched.reduce((sum, r) => sum + r.changes, 0);
  } catch (error) {
    writeFailed = true;
    writeError = error;
  }

  // Independent of capture success: a full store must still attempt expiry.
  // One limited key selection bounds direct deletions, matching receipt cleanup.
  // Missing/empty upstream reads above still do no housekeeping or replay.
  let pruned = false;
  try {
    await db.run(
      `DELETE FROM ${SUBNET_BURN_HISTORY_TABLE} WHERE (netuid, observed_at) IN (
        SELECT netuid, observed_at FROM ${SUBNET_BURN_HISTORY_TABLE}
        WHERE observed_at < ? ORDER BY observed_at LIMIT ?)`,
      [observedAt - BURN_HISTORY_RETENTION_MS, BURN_HISTORY_PRUNE_MAX_ROWS],
    );
    pruned = true;
  } catch {
    // Retention is housekeeping; the series is what matters.
  }

  if (writeFailed) {
    return {
      ok: false,
      captured: 0,
      pruned,
      reason: `write_failed: ${String((writeError as Error)?.message ?? writeError)}`,
    };
  }
  return { ok: true, captured: written, pruned };
}

/**
 * Shape one subnet's series. Pure, so the exact same card is produced whichever tier
 * or test supplies the rows.
 *
 * Rows arrive NEWEST FIRST. `change_tao` / `change_pct` describe the movement across
 * the returned window, and are null when there is nothing to compare against -- a
 * single point has no change, and a change from zero has no percentage.
 */
export function buildSubnetBurnHistory(
  rows: Row[] | null | undefined,
  netuid: unknown,
  {
    window,
    limit = BURN_HISTORY_MAX_POINTS,
    series = "timed",
  }: { window?: unknown; limit?: number; series?: string | null } = {},
): Row {
  const readRows = Array.isArray(rows) ? rows : [];
  const points = readRows
    .slice(0, limit)
    .map((r) => ({
      observed_at: toIsoOrNull(r?.observed_at),
      burn_tao: toFiniteOrNull(r?.burn_tao),
      block_number: toFiniteOrNull(r?.block_number),
      epoch_block: toFiniteOrNull(r?.epoch_block),
      registered_at_block: toFiniteOrNull(r?.registered_at_block),
    }))
    .filter((p) => p.observed_at !== null && p.burn_tao !== null);

  const newest = points[0]?.burn_tao ?? null;
  const oldest = points.length ? points[points.length - 1].burn_tao : null;
  const registration = points[0]?.registered_at_block;
  const comparable =
    series === "timed" ||
    (registration != null &&
      points.every((p) => p.registered_at_block === registration));
  const changeTao =
    newest === null || oldest === null || points.length < 2 || !comparable
      ? null
      : round9(newest - oldest);
  return {
    schema_version: 1,
    netuid,
    window: window ?? null,
    series: rows == null ? null : series,
    next_before:
      readRows.length > limit ? (points.at(-1)?.observed_at ?? null) : null,
    point_count: points.length,
    captured_from: points.at(-1)?.observed_at ?? null,
    captured_to: points[0]?.observed_at ?? null,
    window_truncated: readRows.length > limit ? true : null,
    current_burn_tao: newest,
    // Across the RETURNED window, so it always describes the series in hand rather
    // than a span the caller did not receive.
    change_tao: changeTao,
    // Undefined from a zero base: a rise from 0 is not "infinitely more expensive",
    // it is a change with no meaningful ratio, and Infinity would serialize to null
    // anyway with nothing to say why.
    // In percent, as every other `_pct` field is.
    change_pct:
      changeTao === null || oldest === null || oldest === 0
        ? null
        : round9((changeTao / oldest) * 100),
    points,
  };
}

/**
 * When the served series was observed: its newest point's capture, the route's
 * `meta.generated_at`. Null for an empty series, which has no observation.
 */
export function burnHistoryGeneratedAt(history: Row): string | null {
  const points = history.points;
  if (!Array.isArray(points)) return null;
  const at = (points[0] as Row | undefined)?.observed_at;
  return typeof at === "string" ? at : null;
}

/** Never mix the timed samples and the block-pinned metagraph passes. */
export async function loadSubnetBurnHistory(
  db: BurnHistoryDb | null | undefined,
  netuid: number,
  {
    windowDays,
    now = Date.now,
    series,
    before,
    limit = BURN_HISTORY_MAX_POINTS,
  }: {
    windowDays: number | null;
    now?: () => number;
    series?: string | null;
    before?: string | null;
    limit?: number;
  },
  env?: unknown,
): Promise<{ series: string; rows: Row[] } | null> {
  const anchor = before ? Date.parse(before) : now();
  const end = before ? anchor : anchor + 1;
  const cutoff = windowDays === null ? 0 : anchor - windowDays * 86_400_000;
  const take = limit + 1;
  try {
    if (series !== "timed") {
      const state = selectedSubnetStateStore(env);
      const rows = await state?.burnHistory(netuid, cutoff, take, end);
      if (rows) return { series: "metagraph", rows };
      if (series === "metagraph") return null;
    }
    if (!db?.query) return null;
    const rows = await db.query<Row>(
      `SELECT observed_at, burn_tao FROM ${SUBNET_BURN_HISTORY_TABLE}` +
        " WHERE netuid = ? AND observed_at >= ? AND observed_at < ?" +
        " ORDER BY observed_at DESC LIMIT ?",
      [netuid, cutoff, end, take],
    );
    return { series: "timed", rows };
  } catch {
    return null;
  }
}

/**
 * Coerce to a number, but treat null/undefined as UNREADABLE rather than as 0.
 *
 * `Number(null)` is 0, and 0 is a real burn price here -- netuid 76 reads a true zero.
 * So a bare `Number()` would turn "this subnet's price could not be read" into "this
 * subnet is free", writing a false bargain into the series that reads as measured.
 * That is the exact inverse of the rule this module exists to hold, and the test
 * asserting absent-not-zero is what caught it.
 */
function numberOrNaN(value: unknown): number {
  return value == null ? Number.NaN : Number(value);
}

function toFiniteOrNull(value: unknown): number | null {
  const n = numberOrNaN(value);
  return Number.isFinite(n) ? n : null;
}

function toIsoOrNull(value: unknown): string | null {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  const date = new Date(n);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}
