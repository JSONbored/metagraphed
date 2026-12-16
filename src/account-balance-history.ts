// One account's TAO balance by UTC day -- the serving loader and builders
// shared by the REST handler and the MCP tool, so the two cannot drift. The
// builders are pure and exported for tests; the loader resolves the native
// seam (account-balance-history-store.ts) and hands its read in.
//
// ## A sparse series, with the balance carried in
//
// state.balance_days holds a row only on a day the balance changed, so a
// day without a point holds the newest point before it. A window that
// starts between two changes would otherwise open on nothing, and a chart
// would draw the account from zero until its first change in the window: so
// the newest row before the window rides first, placed at the window's first
// day and flagged `carried`. Only when the window holds no row on its own
// first day; a row there is that day's balance already.
//
// ## Empty is a measurement, unreadable is a decline
//
// A reachable store with no rows for the account is an empty series: the
// account held no balance the producer saw over the window. `captured_from`
// (the earliest day the table holds for anyone) says where that measurement
// starts, so a window reaching before it is not read as a zero balance. No
// store bound, or a read that fails, is the `degraded` decline, never an
// empty success.

import {
  selectedBalanceHistoryStore,
  type BalanceDayRow,
  type BalanceHistoryRead,
} from "./account-balance-history-store.ts";
import { hexToBytes } from "@noble/hashes/utils.js";
import { FINNEY_GENESIS_HASH } from "./health-probe-core.ts";
import { raoBigToTao } from "./lib/rao.ts";
import { BALANCE_HISTORY_WINDOW_DAYS } from "./route-limits.ts";
import type {
  AccountBalanceHistoryArtifact,
  AccountBalanceHistoryPoint,
} from "../schemas-src/routes/account-balance-history.ts";

/** The store's read, with the window's first and last UTC day. */
export interface AccountBalanceHistoryRead extends BalanceHistoryRead {
  since: string;
  through: string;
}

const DAY_MS = 86_400_000;

/** The window's first and last UTC day: `days` days before today, through
 * today by default. A validated cursor ends the page the day before it. */
export function balanceHistoryWindow(
  window: string,
  nowMs: number = Date.now(),
  before?: string | null,
): { since: string; through: string } | null {
  const days = BALANCE_HISTORY_WINDOW_DAYS[window];
  if (!Number.isInteger(days)) return null;
  const end = before == null ? nowMs : Date.parse(before) - DAY_MS;
  return {
    since: new Date(end - days * DAY_MS).toISOString().slice(0, 10),
    through: new Date(end).toISOString().slice(0, 10),
  };
}

/**
 * One account's balance days through the native seam, or null.
 *
 * Null for no store bound, for a store read that failed, and for a window
 * the route does not publish: each renders as the same decline, because a
 * caller cannot act differently on them and an empty series would read as a
 * measurement.
 */
export async function loadAccountBalanceHistory(
  env: unknown,
  ss58: string,
  {
    window = "90d",
    nowMs = Date.now(),
    before,
  }: { window?: string; nowMs?: number; before?: string | null } = {},
): Promise<AccountBalanceHistoryRead | null> {
  const span = balanceHistoryWindow(window, nowMs, before);
  if (span === null) return null;
  const store = selectedBalanceHistoryStore(env);
  if (!store) return null;
  try {
    const read = await store.read(ss58, span.since, span.through);
    return { ...read, ...span };
  } catch (error) {
    console.error("balance history store read failed:", error);
    return null;
  }
}

/** A bigint cell as rao, or null for anything that is not a non-negative
 * integer. */
function rao(cell: unknown): bigint | null {
  if (typeof cell !== "string" && typeof cell !== "number") return null;
  const text = String(cell).trim();
  if (!/^\d+$/.test(text)) return null;
  return BigInt(text);
}

/** One stored day as a point, or null for a row that names no balance. */
function point(row: BalanceDayRow, day: string, carried: boolean) {
  const free = rao(row.free);
  const reserved = rao(row.reserved);
  const frozen = rao(row.frozen);
  const misc = rao(row.misc_frozen);
  const fee = rao(row.fee_frozen);
  const block = Number(row.block_number);
  if (
    free === null ||
    reserved === null ||
    (row.frozen === null
      ? misc === null || fee === null || block < 1 || block >= 3_014_340
      : frozen === null || row.misc_frozen != null || row.fee_frozen != null) ||
    !Number.isSafeInteger(block) ||
    block < 0
  )
    return null;
  return {
    day,
    source_day: row.day,
    free_rao: String(free),
    reserved_rao: String(reserved),
    frozen_rao: frozen === null ? null : String(frozen),
    ...(frozen === null
      ? { misc_frozen_rao: String(misc), fee_frozen_rao: String(fee) }
      : {}),
    total_rao: String(free + reserved),
    free_tao: raoBigToTao(free),
    reserved_tao: raoBigToTao(reserved),
    frozen_tao: frozen === null ? null : raoBigToTao(frozen),
    // Summed in rao, then converted once, as the live balance route does.
    total_tao: raoBigToTao(free + reserved),
    block_number: block,
    carried,
  } satisfies AccountBalanceHistoryPoint;
}

const isDay = (value: unknown): value is string =>
  typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value);

function genesisBalance(data: string | null) {
  if (data === null) return null;
  const bytes = hexToBytes(data);
  const fields = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const free = fields.getBigUint64(0, true);
  const reserved = fields.getBigUint64(8, true);
  return {
    free_rao: String(free),
    reserved_rao: String(reserved),
    misc_frozen_rao: String(fields.getBigUint64(16, true)),
    fee_frozen_rao: String(fields.getBigUint64(24, true)),
    total_rao: String(free + reserved),
  };
}

/** The series. Pure: the same read gives the same payload. */
export function buildAccountBalanceHistory(
  read: AccountBalanceHistoryRead,
  ss58: string,
  { window }: { window?: string } = {},
): AccountBalanceHistoryArtifact {
  const rows = Array.isArray(read.rows) ? read.rows : [];
  const inWindow = rows
    .filter(
      (row) =>
        row.carried !== true &&
        isDay(row.day) &&
        row.day >= read.since &&
        row.day <= read.through,
    )
    .sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
  const points: AccountBalanceHistoryPoint[] = [];
  const before = rows.find(
    (row) => row.carried === true && isDay(row.day) && row.day < read.since,
  );
  if (before && inWindow[0]?.day !== read.since) {
    const carried = point(before, read.since, true);
    if (carried) points.push(carried);
  }
  for (const row of inWindow) {
    const day = point(row, row.day, false);
    if (day) points.push(day);
  }
  const capturedFrom = isDay(read.captured_from) ? read.captured_from : null;
  return {
    schema_version: 1,
    ss58,
    window: window ?? null,
    since: read.since,
    through: read.through,
    account_first_day: read.account_first_day ?? null,
    account_last_day: read.account_last_day ?? null,
    // Even if a change on the first day suppressed the carry, its source
    // is still the next older change. Include it once as a real point.
    next_before: before
      ? new Date(Date.parse(before.day) + DAY_MS).toISOString().slice(0, 10)
      : null,
    ...(read.genesis_data === undefined
      ? {}
      : {
          genesis: {
            block_number: 0,
            block_hash: FINNEY_GENESIS_HASH,
            balance: genesisBalance(read.genesis_data),
          },
        }),
    captured_from: capturedFrom,
    window_truncated:
      capturedFrom !== null && capturedFrom > read.since
        ? true
        : read.verified_closes
          ? false
          : null,
    point_count: points.length,
    oldest_day: points[0]?.day ?? null,
    newest_day: points.at(-1)?.day ?? null,
    points,
  };
}

/** The decline for a read that could not be made. */
export function declineAccountBalanceHistory(
  ss58: string,
  { window }: { window?: string } = {},
): AccountBalanceHistoryArtifact {
  return {
    schema_version: 1,
    ss58,
    window: window ?? null,
    since: null,
    through: null,
    next_before: null,
    account_first_day: null,
    account_last_day: null,
    captured_from: null,
    window_truncated: null,
    point_count: null,
    oldest_day: null,
    newest_day: null,
    points: [],
    degraded: { reason: "unavailable" },
  };
}
