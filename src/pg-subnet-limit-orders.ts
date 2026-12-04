// PostgreSQL implementation of the subnet-limit-orders store (#13165): a
// subnet's limit orders from the LimitOrders events the chain core holds
// (ADR 0029 phase 5, migration 0095), read through relation_event_rows, each
// with its limit price and its status. Handed the read-only `state_views`
// source for the events and the `state` source for the order status, each
// with the schema as its search_path.
//
// AN ORDER IS ON A SUBNET THROUGH ITS EXECUTION. OrderExecuted is the one
// order event that names a subnet, so the subnet's orders are the ones
// executed on it; an order that was only approved or cancelled names no
// subnet and is not placed on one. Each order is served as its newest event
// says it is: its owner the account that event names (or the executing
// signer, for an event that names none), its kind the OrderType variant its
// newest execution carried and its amount that execution's amount_in.
//
// PRICE is the order's own limit_price, which no event carries: the order
// lives in the call that executed it, and migration 0114 keeps the orders an
// execution's extrinsic carried in the event's detail. An order's id is the
// Blake2-256 of its SCALE encoding, which SQL cannot compute, so the price is
// the one candidate whose signer, subnet and type are the execution's own,
// and null when none is, or when two such candidates differ in price.
//
// STATUS is LimitOrders.Orders, the chain's own record of an order it has
// seen (Fulfilled, PartiallyFilled or Cancelled), as the storage snapshot
// holds it (state.storage_entries, keyed past the item's prefix by the
// order id's Blake2_128Concat). Where no current entry is held -- the
// snapshot has not read the item, or the chain holds none -- it is
// 'Cancelled' when the order's newest event is its OrderCancelled and null
// otherwise: an open order is never invented.
//
// Bounded three times: the subnet's newest executions, at most
// SUBNET_LIMIT_ORDER_EXECUTIONS_WINDOW of them, are one walk of
// relation_events_netuid; the most recently executed orders among them, at
// most the cap, are the candidates; and each candidate's newest event is one
// index walk (relation_events_item_hash). The statuses are one read of at
// most the cap's keys through storage_entries_current. An order executed
// only before the window, on a subnet with more executions than it since, is
// not served.
import { blake2b } from "@noble/hashes/blake2.js";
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
  /** The matching order's limit price, a decimal string. */
  price: string | null;
  status: string | null;
  /** The newest event's block time, epoch-ms as text. */
  captured_at: string | null;
};

const LIMIT_ORDERS_SQL =
  "WITH executions AS (" +
  "SELECT item_hash, block_number, event_index, account, netuid, amount, " +
  "args -> 'order_type' AS order_type, detail -> 'limit_order' AS candidates " +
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
  // The one limit price among the orders the execution's extrinsic carried
  // whose signer, subnet and type are the execution's own (migration 0114).
  "(SELECT CASE WHEN count(DISTINCT c ->> 'limit_price') = 1 THEN min(c ->> 'limit_price') END " +
  "FROM jsonb_array_elements(CASE WHEN jsonb_typeof(e.candidates) = 'array' " +
  "THEN e.candidates ELSE '[]'::jsonb END) c " +
  "WHERE c ->> 'signer' = encode(e.account, 'hex') AND c ->> 'netuid' = e.netuid::text " +
  "AND c ->> 'order_type' = e.order_type ->> 'name' AND c ->> 'limit_price' IS NOT NULL) AS price, " +
  "CASE WHEN n.method = 'OrderCancelled' THEN 'Cancelled' END AS status, " +
  "(extract(epoch FROM n.produced_at) * 1000)::bigint::text AS captured_at " +
  "FROM recent e CROSS JOIN LATERAL (" +
  "SELECT r.method, r.account, r.produced_at, r.block_number, r.event_index " +
  "FROM relation_event_rows r " +
  "WHERE r.item_hash = e.item_hash AND r.network_id = ? AND r.family = 'limit_order' " +
  "ORDER BY r.block_number DESC, r.event_index DESC LIMIT 1" +
  ") n " +
  "ORDER BY n.block_number DESC, e.item_hash";

/** LimitOrders.Orders' current entries for a page of orders: each entry's
 * key past the item's prefix, and its status variant. */
const ORDER_STATUS_SQL =
  "SELECT encode(key_suffix, 'hex') AS key_suffix, value ->> 'name' AS status " +
  "FROM storage_entries " +
  "WHERE pallet = 'LimitOrders' AND item = 'Orders' AND valid_to IS NULL " +
  "AND key_suffix IN (SELECT decode(k, 'hex') FROM jsonb_array_elements_text(?::jsonb) k)";

/** One current Orders entry: its key past the prefix as hex, and its
 * OrderStatus variant (Fulfilled, PartiallyFilled or Cancelled today; one a
 * later runtime adds is served as the chain spells it, as the route's schema
 * says). */
type OrderStatusRow = { key_suffix: string; status: string | null };

/** An order id's key past LimitOrders.Orders' prefix: Blake2_128Concat, the
 * id's Blake2-128 and then the id itself, as hex. */
export function orderStatusKeySuffix(orderId: string): string | null {
  if (!/^0x[0-9a-f]{64}$/.test(orderId)) return null;
  const id = Buffer.from(orderId.slice(2), "hex");
  return (
    Buffer.from(blake2b(id, { dkLen: 16 })).toString("hex") + id.toString("hex")
  );
}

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
  state: { read: Query };
  views: { read: Query };
}): SubnetLimitOrdersStore {
  const { state, views } = database;
  /** The current status of each order a page holds, by order id. */
  async function statuses(orderIds: string[]): Promise<Map<string, string>> {
    const byKey = new Map<string, string>();
    for (const id of orderIds) {
      const key = orderStatusKeySuffix(id);
      if (key !== null) byKey.set(key, id);
    }
    if (byKey.size === 0) return new Map();
    const rows = await state.read.query<OrderStatusRow>(ORDER_STATUS_SQL, [
      JSON.stringify([...byKey.keys()]),
    ]);
    const out = new Map<string, string>();
    for (const row of rows) {
      const id = byKey.get(row.key_suffix);
      if (id !== undefined && typeof row.status === "string")
        out.set(id, row.status);
    }
    return out;
  }
  return {
    async rows(netuid: number) {
      // Same identity bound the routes enforce (a netuid is a u16); a store
      // must not widen it into a scan nothing can have asked for.
      if (!Number.isInteger(netuid) || netuid < 0 || netuid > 65535)
        throw new TypeError("Invalid native subnet limit orders identity");
      const rows = await views.read.query<SubnetLimitOrderRow>(
        LIMIT_ORDERS_SQL,
        [NETWORK, netuid, NETWORK],
      );
      // At most the cap's orders, so one read of their keys.
      const status = await statuses(rows.map((row) => row.order_id));
      return rows.map((row) => ({
        order_id: row.order_id,
        owner: ss58FromKeyHex(row.owner),
        kind: row.kind,
        amount: row.amount,
        price: row.price,
        status: status.get(row.order_id) ?? row.status,
        captured_at: row.captured_at,
      }));
    },
    async derivedAt() {
      const [row] = await views.read.query<{ derived_at: string | null }>(
        DERIVED_AT_SQL,
        [NETWORK],
      );
      return row?.derived_at ?? null;
    },
  };
}
