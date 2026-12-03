// PostgreSQL implementation of the subnet-limit-orders store (#13165): a
// subnet's limit orders from the LimitOrders events the chain core holds
// (ADR 0029 phase 5, migration 0095), read through relation_event_rows.
// Handed the read-only `state_views` source, whose search_path is the schema.
//
// AN ORDER IS ON A SUBNET THROUGH ITS EXECUTION. OrderExecuted is the one
// order event that names a subnet, so the subnet's orders are the ones
// executed on it; an order that was only approved or cancelled names no
// subnet and is not placed on one. Each order is served as its newest event
// says it is: its owner the account that event names (or the executing
// signer, for an event that names none), its kind the OrderType variant its
// newest execution carried and its amount that execution's amount_in.
// Status is stated only where an event states it -- 'Cancelled' when the
// order's newest event is its OrderCancelled -- and is null otherwise: no
// event says Fulfilled or PartiallyFilled, so neither is ever invented.
// Price is null, since no event carries the order's limit price.
//
// Bounded three times: the subnet's newest executions, at most
// SUBNET_LIMIT_ORDER_EXECUTIONS_WINDOW of them, are one walk of
// relation_events_netuid; the most recently executed orders among them, at
// most the cap, are the candidates; and each candidate's newest event is one
// index walk (relation_events_item_hash). An order executed only before the
// window, on a subnet with more executions than it since, is not served.
import type { SubnetLimitOrdersStore } from "./subnet-limit-orders-store.ts";
import { ss58FromKeyHex } from "./state-account-keys.ts";

interface Query {
  query<T = Record<string, unknown>>(
    text: string,
    values?: unknown[],
  ): Promise<T[]>;
}

/** The hard row bound: a subnet's order book is per-order, so one read is
 * capped the same way the dividend surfaces cap their hotkey scans. */
export const SUBNET_LIMIT_ORDERS_ROW_CAP = 1024;

/** The newest executions one read folds into orders: eight a served order,
 * so a book of partly filled orders still fills the cap. */
export const SUBNET_LIMIT_ORDER_EXECUTIONS_WINDOW =
  SUBNET_LIMIT_ORDERS_ROW_CAP * 8;

/** The only network the state schema's relations are derived for. */
const NETWORK = "finney";

/** The row the SELECT below produces: the owner's key as hex. */
type SubnetLimitOrderRow = {
  order_id: string;
  owner: string | null;
  kind: string | null;
  amount: string | null;
  status: string | null;
  /** The newest event's block time, epoch-ms as text. */
  captured_at: string | null;
};

const LIMIT_ORDERS_SQL =
  "WITH executions AS (" +
  "SELECT item_hash, block_number, event_index, account, amount, " +
  "args -> 'order_type' AS order_type " +
  "FROM relation_event_rows " +
  "WHERE network_id = ? AND family = 'limit_order' AND netuid = ? AND item_hash IS NOT NULL " +
  "AND pallet = 'LimitOrders' AND method = 'OrderExecuted' " +
  "ORDER BY block_number DESC, event_index DESC " +
  `LIMIT ${SUBNET_LIMIT_ORDER_EXECUTIONS_WINDOW}` +
  "), executed AS (" +
  "SELECT DISTINCT ON (item_hash) * FROM executions " +
  "ORDER BY item_hash, block_number DESC, event_index DESC" +
  "), recent AS (" +
  "SELECT * FROM executed ORDER BY block_number DESC, event_index DESC " +
  `LIMIT ${SUBNET_LIMIT_ORDERS_ROW_CAP}` +
  ") " +
  "SELECT '0x' || encode(e.item_hash, 'hex') AS order_id, " +
  "encode(COALESCE(n.account, e.account), 'hex') AS owner, " +
  "CASE WHEN jsonb_typeof(e.order_type) = 'object' THEN e.order_type ->> 'name' END AS kind, " +
  "e.amount::text AS amount, " +
  "CASE WHEN n.method = 'OrderCancelled' THEN 'Cancelled' END AS status, " +
  "(extract(epoch FROM n.produced_at) * 1000)::bigint::text AS captured_at " +
  "FROM recent e CROSS JOIN LATERAL (" +
  "SELECT r.method, r.account, r.produced_at, r.block_number, r.event_index " +
  "FROM relation_event_rows r " +
  "WHERE r.item_hash = e.item_hash AND r.network_id = ? AND r.family = 'limit_order' " +
  "ORDER BY r.block_number DESC, r.event_index DESC LIMIT 1" +
  ") n " +
  "ORDER BY n.block_number DESC, e.item_hash";

/** The block time the relations are derived whole through: the newest
 * relation event at or below the coverage's end, once the derivation is
 * whole (relation_coverage.derived). A lower bound by construction, since a
 * block that carries no relation event names no time here. */
const DERIVED_AT_SQL =
  "SELECT (extract(epoch FROM r.produced_at) * 1000)::bigint::text AS derived_at " +
  "FROM relation_coverage c CROSS JOIN LATERAL (" +
  "SELECT x.produced_at FROM relation_event_rows x " +
  "WHERE x.network_id = c.network_id AND x.block_number <= c.complete_through " +
  "ORDER BY x.block_number DESC, x.event_index DESC LIMIT 1" +
  ") r WHERE c.network_id = ? AND c.derived";

export function createPgSubnetLimitOrdersStore(database: {
  read: Query;
}): SubnetLimitOrdersStore {
  return {
    async rows(netuid: number) {
      // Same identity bound the routes enforce (a netuid is a u16); a store
      // must not widen it into a scan nothing can have asked for.
      if (!Number.isInteger(netuid) || netuid < 0 || netuid > 65535)
        throw new TypeError("Invalid native subnet limit orders identity");
      const rows = await database.read.query<SubnetLimitOrderRow>(
        LIMIT_ORDERS_SQL,
        [NETWORK, netuid, NETWORK],
      );
      return rows.map((row) => ({
        order_id: row.order_id,
        owner: ss58FromKeyHex(row.owner),
        kind: row.kind,
        amount: row.amount,
        price: null,
        status: row.status,
        captured_at: row.captured_at,
      }));
    },
    async derivedAt() {
      const [row] = await database.read.query<{ derived_at: string | null }>(
        DERIVED_AT_SQL,
        [NETWORK],
      );
      return row?.derived_at ?? null;
    },
  };
}
