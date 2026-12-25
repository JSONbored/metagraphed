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
  BalanceStore,
  CurrentBalanceRead,
  CurrentBalancesRead,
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
  "frozen::text AS frozen, misc_frozen::text AS misc_frozen, " +
  "fee_frozen::text AS fee_frozen, block_number::text AS block_number";

export function createStateBalanceDaysStore(
  state: Query,
  { now = Date.now }: { now?: () => number } = {},
): BalanceHistoryStore & { noteClose: (time: number) => void } {
  // A committed close or indexed account read may predate a cached global
  // scan. Keep this evidence separate so a slower scan cannot undo it or
  // postpone the next full read. A cold store must still learn the global
  // minimum, which may be earlier than any close seen by this process.
  let observed: string | null = null;
  function observe(day: string | null | undefined) {
    if (day && (observed === null || day < observed)) observed = day;
  }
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
    noteClose(time: number) {
      observe(new Date(time).toISOString().slice(0, 10));
    },
    async read(account: string, since: string, through: string) {
      const hex = finneyKeyHex(account);
      if (hex === null)
        throw new TypeError("Invalid native balance history identity");
      if (!DATE.test(since) || !DATE.test(through) || since > through)
        throw new TypeError("Invalid native balance history window");
      const [from, [bounds]] = await Promise.all([
        capturedFrom(),
        // The account equality lets both extremes use the (account, day)
        // primary key, including for a page with no changes.
        state.query<{
          account_first_day: string | null;
          account_last_day: string | null;
          verified: boolean | null;
          genesis_available: boolean;
          genesis_data: string | null;
        }>(
          // A complete seed at or before the opening plus an unbroken run
          // of final receipts proves every close. The unique partial index
          // supplies one row per completed day. No seed gives NULL.
          `SELECT (
             SELECT count(*) = ?::date - s.day + 1
             FROM (SELECT day FROM balance_close_parts
                   WHERE seed AND part + 1 = parts AND day <= ?::date
                   ORDER BY day DESC LIMIT 1) s
             JOIN balance_close_parts p ON p.day BETWEEN s.day AND ?::date
             WHERE p.part + 1 = p.parts GROUP BY s.day
           ) AS verified, EXISTS (SELECT FROM genesis_balances) AS genesis_available,
           (SELECT encode(balance_data, 'hex') FROM genesis_balances
            WHERE account = decode(?, 'hex')) AS genesis_data,
           min(day)::text AS account_first_day, ` +
            "max(day)::text AS account_last_day FROM balance_days " +
            "WHERE account = decode(?, 'hex')",
          [through, since, through, hex, hex],
        ),
      ]);
      // Read the points after the receipts. A newly committed final part
      // must never certify a page read before its rows became visible.
      const rows = await state.query<BalanceDayRow>(
        `(SELECT ${COLUMNS}, true AS carried FROM balance_days ` +
          "WHERE account = decode(?, 'hex') AND day < ?::date " +
          "ORDER BY day DESC LIMIT 1) UNION ALL " +
          `(SELECT ${COLUMNS}, false AS carried FROM balance_days ` +
          "WHERE account = decode(?, 'hex') AND day >= ?::date AND day <= ?::date " +
          "ORDER BY day LIMIT ?)",
        [hex, since, hex, since, through, BALANCE_HISTORY_ROW_CAP],
      );
      // UNION ALL promises no order: the carried row first, then by day.
      const ordered = [...rows].sort(
        (a, b) =>
          Number(b.carried === true) - Number(a.carried === true) ||
          (a.day < b.day ? -1 : a.day > b.day ? 1 : 0),
      );
      observe(from);
      observe(bounds.account_first_day);
      observe(ordered[0]?.day);
      return {
        rows: ordered,
        captured_from: observed,
        account_first_day: bounds.account_first_day,
        account_last_day: bounds.account_last_day,
        ...(bounds.genesis_available
          ? { genesis_data: bounds.genesis_data }
          : {}),
        ...(bounds.verified === true ? { verified_closes: true as const } : {}),
      };
    },
  });
}

/**
 * One account's current balance from state.balances (migration 0070), as of
 * the balances family's newest whole observation (state.observations).
 *
 * One primary-key read joined to the family's one observation row. No
 * observation means the producer has not completed a balances pass, so the
 * table cannot yet say an absent account holds nothing: that is null, the
 * route's decline. With an observation, an absent row is an account the
 * chain holds no System.Account entry for, a measured zero.
 */
export function createStateBalancesStore(state: Query): BalanceStore {
  return Object.freeze({
    async current(account: string): Promise<CurrentBalanceRead | null> {
      const hex = finneyKeyHex(account);
      if (hex === null) throw new TypeError("Invalid native balance identity");
      const [row] = await state.query<CurrentBalanceRead>(
        "SELECT o.block_number::text AS observed_block, " +
          "(extract(epoch FROM o.observed_at) * 1000)::bigint::text AS observed_ms, " +
          "b.free::text AS free, b.reserved::text AS reserved, " +
          "b.frozen::text AS frozen FROM observations o " +
          "LEFT JOIN balances b ON b.account = decode(?, 'hex') " +
          "WHERE o.family = 'balances'",
        [hex],
      );
      return row ?? null;
    },
    // One statement, so every account is read against the same observation:
    // a pass completing mid-request cannot split the list across two blocks.
    async currentMany(
      accounts: readonly string[],
    ): Promise<CurrentBalancesRead | null> {
      const keys = accounts.map((account) => {
        const hex = finneyKeyHex(account);
        if (hex === null)
          throw new TypeError("Invalid native balance identity");
        return hex;
      });
      const rows = await state.query<CurrentBalanceRead>(
        "SELECT o.block_number::text AS observed_block, " +
          "(extract(epoch FROM o.observed_at) * 1000)::bigint::text AS observed_ms, " +
          "b.free::text AS free, b.reserved::text AS reserved, " +
          "b.frozen::text AS frozen FROM observations o " +
          "CROSS JOIN unnest(?::text[]) WITH ORDINALITY AS a(hex, position) " +
          "LEFT JOIN balances b ON b.account = decode(a.hex, 'hex') " +
          "WHERE o.family = 'balances' ORDER BY a.position",
        [keys],
      );
      const [first] = rows;
      if (!first) return null;
      return {
        observed_block: first.observed_block,
        observed_ms: first.observed_ms,
        balances: rows.map(({ free, reserved, frozen }) => ({
          free,
          reserved,
          frozen,
        })),
      };
    },
  });
}
