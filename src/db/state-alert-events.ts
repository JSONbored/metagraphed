// The account events a set of alerts asks for, from the chain schema, behind
// src/alert-event-store.ts.
//
// The kinds, accounts and block range are resolved first and written into the
// statement as constants: a range the planner learns only from a join opens
// every chunk of account_events. They are integers read from this database or
// checked here, never a caller's text.
import type {
  AlertEventFilter,
  AlertEventRange,
  AlertEventReach,
  AlertEventRow,
  AlertEventRun,
  AlertEventStore,
} from "../alert-event-store.ts";

interface Query {
  query<T = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<T[]>;
}

const NETWORK = "network_id = 'finney'";
const RAO = 1e9;
/** Below bigint's own limit: no amount reaches it. */
const RAO_MAX = 9e18;

/** (since) */
const REACH_SQL =
  "SELECT h.head::float8 AS head, " +
  `(SELECT block_number FROM blocks WHERE ${NETWORK} ` +
  "AND produced_at >= to_timestamp(?::float8 / 1000) " +
  "ORDER BY produced_at LIMIT 1)::float8 AS fresh " +
  `FROM (SELECT max(block_number) AS head FROM blocks WHERE ${NETWORK}) h ` +
  "WHERE h.head IS NOT NULL";

const integer = (value: unknown): string => {
  const text = String(value);
  if (!/^\d{1,19}$/.test(text)) throw new TypeError("not an integer id");
  return text;
};

/** The filters as one condition: alerts on the same kind and subnet share a
 * term, so it grows with what is watched and not with how many watch it. A
 * term may let through more than its alerts ask for; the caller matches each
 * row against each alert. Null where nothing on chain can match.
 *
 * Alerts on neither a kind nor a subnet share one only with those bounded the
 * same way: a term as wide as an alert on an account and one on an amount
 * would have no bound left. */
export function alertEventCondition(
  filters: readonly AlertEventFilter[],
  kinds: ReadonlyMap<string, readonly string[]>,
  accounts: ReadonlyMap<string, string>,
): string | null {
  const terms = new Map<
    string,
    { base: string[]; accounts: Set<string> | null; min: number | null }
  >();
  for (const filter of filters) {
    const ids = filter.kind === null ? null : kinds.get(filter.kind);
    if (ids === undefined) continue;
    const account =
      filter.account === null ? null : accounts.get(filter.account);
    if (account === undefined) continue;
    const base = [
      ...(ids ? [`kind IN (${ids.map(integer).join(", ")})`] : []),
      ...(filter.netuid === null ? [] : [`netuid = ${integer(filter.netuid)}`]),
    ];
    const min =
      filter.minAmountTao === null
        ? null
        : Math.min(RAO_MAX, Math.floor(filter.minAmountTao * RAO));
    const key =
      base.join() || `account ${account !== null} amount ${min !== null}`;
    const term = terms.get(key);
    if (!term) {
      terms.set(key, {
        base,
        accounts: account ? new Set([account]) : null,
        min,
      });
      continue;
    }
    if (account) term.accounts?.add(account);
    else term.accounts = null;
    term.min =
      min === null || term.min === null ? null : Math.min(term.min, min);
  }
  const conditions = [...terms.values()].map((term) => {
    const list = term.accounts && [...term.accounts].map(integer).join(", ");
    const parts = [
      ...term.base,
      ...(list ? [`(hotkey IN (${list}) OR coldkey IN (${list}))`] : []),
      ...(term.min === null ? [] : [`amount_rao >= ${BigInt(term.min)}`]),
    ];
    // Validation requires one of the four, so an alert on everything is none
    // this wrote.
    return parts.length === 0 ? "false" : `(${parts.join(" AND ")})`;
  });
  return conditions.length === 0 ? null : conditions.join(" OR ");
}

export function alertEventSql(
  { from, to, after }: AlertEventRange,
  condition: string,
  limit: number,
): string {
  const range = `block_number BETWEEN ${integer(from)} AND ${integer(to)}`;
  return (
    "SELECT r.block_number::float8 AS block, r.event_index AS event, " +
    "r.extrinsic_index AS extrinsic, " +
    "(extract(epoch FROM b.produced_at) * 1000)::float8 AS ms, k.pallet, k.name AS kind, " +
    "h.ss58 AS hotkey, c.ss58 AS coldkey, r.netuid, " +
    "(r.amount_rao / 1e9)::float8 AS tao, (r.alpha_rao / 1e9)::float8 AS alpha FROM (" +
    "SELECT block_number, event_index, extrinsic_index, kind, hotkey, coldkey, netuid, " +
    `amount_rao, alpha_rao FROM account_events WHERE ${NETWORK} AND ${range} ` +
    (after === undefined ? "" : `AND event_index > ${integer(after)} `) +
    `AND (${condition}) ORDER BY block_number, event_index LIMIT ${integer(limit)}) r ` +
    "JOIN event_kinds k ON k.kind = r.kind " +
    `JOIN blocks b ON b.${NETWORK} AND b.block_number = r.block_number AND b.${range} ` +
    "LEFT JOIN accounts h ON h.account = r.hotkey " +
    "LEFT JOIN accounts c ON c.account = r.coldkey " +
    "ORDER BY r.block_number, r.event_index"
  );
}

export function createStateAlertEvents(chain: Query): AlertEventStore {
  const named = (values: readonly (string | null)[]) =>
    JSON.stringify([...new Set(values.filter((value) => value !== null))]);
  return Object.freeze({
    async reach(sinceMs: number) {
      const [row] = await chain.query<AlertEventReach>(REACH_SQL, [sinceMs]);
      return row ?? null;
    },

    async wholeRun(from: number, to: number) {
      const range = `${NETWORK} AND block_number BETWEEN ${integer(from)} AND ${integer(to)}`;
      const [blocks, counted] = await Promise.all([
        chain.query<{ block: number; events: number; ms: number }>(
          "SELECT block_number::float8 AS block, event_count::float8 AS events, " +
            "(extract(epoch FROM produced_at) * 1000)::float8 AS ms " +
            `FROM blocks WHERE ${range} ORDER BY block_number`,
        ),
        chain.query<{ block: number; events: number }>(
          "SELECT block_number::float8 AS block, count(*)::float8 AS events " +
            `FROM events WHERE ${range} GROUP BY block_number`,
        ),
      ]);
      const held = new Map(counted.map((row) => [row.block, row.events]));
      let run: AlertEventRun | null = null;
      for (const { block, events, ms } of blocks) {
        const whole = (held.get(block) ?? 0) === events;
        if (!run) {
          if (whole) run = { from: block, to: block, ms };
        } else if (whole && block === run.to + 1) run.to = block;
        else break;
      }
      return run;
    },

    async events(
      range: AlertEventRange,
      filters: readonly AlertEventFilter[],
      limit: number,
    ) {
      const [kindRows, accountRows] = await Promise.all([
        chain.query<{ name: string; kind: number }>(
          "SELECT name, kind FROM event_kinds WHERE name = ANY(ARRAY(" +
            "SELECT jsonb_array_elements_text(?::text::jsonb)))",
          [named(filters.map((filter) => filter.kind))],
        ),
        chain.query<{ ss58: string; account: string | number }>(
          "SELECT ss58, account::text AS account FROM accounts WHERE ss58 = ANY(ARRAY(" +
            "SELECT jsonb_array_elements_text(?::text::jsonb)))",
          [named(filters.map((filter) => filter.account))],
        ),
      ]);
      const kinds = new Map<string, string[]>();
      for (const { name, kind } of kindRows)
        kinds.set(name, [...(kinds.get(name) ?? []), String(kind)]);
      const condition = alertEventCondition(
        filters,
        kinds,
        new Map(accountRows.map((row) => [row.ss58, String(row.account)])),
      );
      return condition === null
        ? []
        : chain.query<AlertEventRow>(alertEventSql(range, condition, limit));
    },
  });
}
