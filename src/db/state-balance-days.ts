// One account's balance by UTC day from the state schema (ADR 0029 phase 3,
// migration 0070), behind src/account-balance-history-store.ts.
//
// state.balance_days holds a row per account per UTC day the balance
// changed (the producer's balance pass writes it beside state.balances), and
// the balance on any day is the newest row at or before it. So a window is
// two bounded reads on the (account, day) key: the window's own rows, at most
// one a day, and the newest row before it, which carries the balance in.
//
// captured_from is MIN(day) over the whole table. No index leads with `day`,
// so that read walks the table; the earliest day only ever moves back (a
// backfill) and never forward, so it is read at most once an hour per store
// and served from memory between. Requests that arrive while the read is
// running share it, so an expiry under load still costs one walk.

import type {
  BalanceDayRow,
  BalanceHistoryStore,
} from "../account-balance-history-store.ts";
import { finneyKeyHex } from "../state-account-keys.ts";

interface Query {
  query<T = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<T[]>;
}

/** The most window rows one read returns: a 365-day window spans 366 UTC
 * days (its first day through today), at most one row each. */
export const BALANCE_HISTORY_ROW_CAP = 366;

/** How long a read MIN(day) is served from memory. */
export const CAPTURED_FROM_TTL_MS = 60 * 60 * 1000;

const DATE = /^\d{4}-\d{2}-\d{2}$/;

const COLUMNS =
  "day::text AS day, free::text AS free, reserved::text AS reserved, " +
  "frozen::text AS frozen, block_number::text AS block_number";

export function createStateBalanceDaysStore(
  state: Query,
  { now = Date.now }: { now?: () => number } = {},
): BalanceHistoryStore {
  let earliest: { day: string; readAt: number } | null = null;
  let reading: Promise<string | null> | null = null;

  async function readEarliest(at: number): Promise<string | null> {
    const [row] = await state.query<{ day: string | null }>(
      "SELECT min(day)::text AS day FROM balance_days",
    );
    const day = row?.day ?? null;
    // An empty table is cheap to ask again, and its first row should show
    // as soon as it lands.
    earliest = day === null ? null : { day, readAt: at };
    return day;
  }

  function capturedFrom(): Promise<string | null> {
    const at = now();
    if (earliest && at - earliest.readAt < CAPTURED_FROM_TTL_MS)
      return Promise.resolve(earliest.day);
    // One read in flight at a time: a failed read clears it, so the next
    // request asks again rather than inheriting the failure.
    reading ??= readEarliest(at).finally(() => {
      reading = null;
    });
    return reading;
  }

  return Object.freeze({
    async read(account: string, since: string, through: string) {
      const hex = finneyKeyHex(account);
      if (hex === null)
        throw new TypeError("Invalid native balance history identity");
      if (!DATE.test(since) || !DATE.test(through) || since > through)
        throw new TypeError("Invalid native balance history window");
      const [rows, from] = await Promise.all([
        state.query<BalanceDayRow>(
          `(SELECT ${COLUMNS}, true AS carried FROM balance_days ` +
            "WHERE account = decode(?, 'hex') AND day < ?::date " +
            "ORDER BY day DESC LIMIT 1) UNION ALL " +
            `(SELECT ${COLUMNS}, false AS carried FROM balance_days ` +
            "WHERE account = decode(?, 'hex') AND day >= ?::date AND day <= ?::date " +
            "ORDER BY day LIMIT ?)",
          [hex, since, hex, since, through, BALANCE_HISTORY_ROW_CAP],
        ),
        capturedFrom(),
      ]);
      // UNION ALL promises no order: the carried row first, then by day.
      const ordered = [...rows].sort(
        (a, b) =>
          Number(b.carried === true) - Number(a.carried === true) ||
          (a.day < b.day ? -1 : a.day > b.day ? 1 : 0),
      );
      return { rows: ordered, captured_from: from };
    },
  });
}
