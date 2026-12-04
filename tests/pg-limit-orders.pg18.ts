// The LimitOrders read (#13165) against the real engine: the route's read of
// the state schema (ADR 0029 phase 5, migration 0095) -- the LimitOrders
// relation events the chain core's trigger derives, a subnet's executed
// orders each as its newest event says, priced from the orders their
// extrinsic carried (0114) and with the status LimitOrders.Orders holds --
// by createPgSubnetLimitOrdersStore
// on a disposable database holding the shared relation state fixture.
// Migration 0050's app.limit_orders and app.limit_order_events were never
// written, and 0107 drops them.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import {
  openRelationStateDatabase,
  type RelationStateDatabase,
} from "./helpers/pg18-relation-state.ts";
import {
  assertLimitOrderReads,
  ORDER,
} from "./helpers/relation-state-fixture.ts";
import { createPgSubnetLimitOrdersStore } from "../src/pg-subnet-limit-orders.ts";

describe(
  "pg limit orders from the chain core's relation events",
  { concurrency: false },
  () => {
    let fixture: RelationStateDatabase;
    before(async () => {
      fixture = await openRelationStateDatabase();
    });
    after(async () => {
      await fixture.close();
    });

    it("reads a subnet's executed orders newest first, with the price their extrinsic carried and the chain's status", async () => {
      await assertLimitOrderReads(
        createPgSubnetLimitOrdersStore({
          state: fixture.state,
          views: fixture.views,
        }),
      );
    });

    it("derives each order event once, keyed by its order id", async () => {
      const { rows } = await fixture.control.query(
        "SELECT '0x' || encode(item_hash, 'hex') AS order_id, count(*)::int AS events " +
          "FROM state.relation_events WHERE family = 'limit_order' GROUP BY 1 ORDER BY 1",
      );
      assert.deepEqual(rows, [
        { order_id: ORDER.executed, events: 1 },
        { order_id: ORDER.cancelled, events: 2 },
        { order_id: ORDER.elsewhere, events: 1 },
        { order_id: ORDER.unplaced, events: 1 },
        { order_id: ORDER.skipped, events: 2 },
      ]);
    });
  },
);
