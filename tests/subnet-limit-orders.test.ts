// The subnet-limit-orders serving family (#13165): the pure builder, the
// native store seam, the PostgreSQL store module, and the REST handler. The
// GraphQL and MCP mirrors are exercised in tests/graphql.test.ts and
// tests/mcp-neuron-hotkey-lookup.test.ts; createPgSubnetLimitOrdersStore's
// reads of the chain core's LimitOrders events run on PostgreSQL in
// tests/relation-state-stores.test.ts and tests/pg-limit-orders.pg18.ts.
import assert from "node:assert/strict";
import { describe, test } from "vitest";
import {
  buildSubnetLimitOrders,
  formatLimitOrder,
  loadSubnetLimitOrderBook,
  loadSubnetLimitOrders,
  loadSubnetLimitOrdersDerivedAt,
} from "../src/subnet-limit-orders.ts";
import { selectedSubnetLimitOrdersStore } from "../src/subnet-limit-orders-store.ts";
import {
  createPgSubnetLimitOrdersStore,
  orderStatusKeySuffix,
  SUBNET_LIMIT_ORDER_EXECUTIONS_WINDOW,
  SUBNET_LIMIT_ORDERS_ROW_CAP,
} from "../src/pg-subnet-limit-orders.ts";
import { handleSubnetLimitOrders } from "../workers/request-handlers/entities.ts";
import { handleRequest } from "../workers/api.ts";
import { decodeSs58 } from "../src/ss58.ts";
import type { Row } from "./row-type.ts";

const CAPTURED_MS = 1_763_000_000_000;
const CAPTURED_ISO = new Date(CAPTURED_MS).toISOString();
const ORDER_ID = `0x${"ab".repeat(32)}`;

function orderRow(overrides: Row = {}): Row {
  return {
    order_id: ORDER_ID,
    owner: "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5",
    kind: "Buy",
    amount: "65802619318",
    price: "12500",
    status: "PartiallyFilled",
    captured_at: CAPTURED_MS,
    ...overrides,
  };
}

describe("buildSubnetLimitOrders", () => {
  test("null rows and no rows are both the decline: empty, with a NULL count", () => {
    for (const rows of [null, []]) {
      assert.deepEqual(buildSubnetLimitOrders(rows, 64), {
        schema_version: 1,
        netuid: 64,
        // Never 0: an empty book is "the order-book capture has not run",
        // not a measured order-less subnet.
        order_count: null,
        captured_at: null,
        orders: [],
      });
    }
  });

  test("formats rows and stamps the newest capture", () => {
    const card = buildSubnetLimitOrders(
      [
        orderRow({ captured_at: CAPTURED_MS + 1000 }),
        orderRow({ order_id: `0x${"cd".repeat(32)}`, status: null }),
      ],
      64,
    );
    assert.equal(card.order_count, 2);
    assert.equal(card.captured_at, new Date(CAPTURED_MS + 1000).toISOString());
    assert.deepEqual(card.orders, [
      {
        order_id: ORDER_ID,
        owner: "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5",
        kind: "Buy",
        amount: "65802619318",
        price: "12500",
        status: "PartiallyFilled",
        captured_at: new Date(CAPTURED_MS + 1000).toISOString(),
      },
      {
        order_id: `0x${"cd".repeat(32)}`,
        owner: "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5",
        kind: "Buy",
        amount: "65802619318",
        price: "12500",
        status: null,
        captured_at: CAPTURED_ISO,
      },
    ]);
  });

  test("a row missing its identity is dropped; soft cells degrade", () => {
    const card = buildSubnetLimitOrders(
      [
        orderRow({ order_id: "not-an-h256" }),
        orderRow({ order_id: 7 }),
        orderRow({ order_id: `0x${"AB".repeat(32)}` }),
        orderRow({ owner: "" }),
        orderRow({ kind: null }),
        orderRow({
          order_id: `0x${"ef".repeat(32)}`,
          amount: "01",
          price: "340282366920938463463374607431768211456",
          status: "",
          captured_at: null,
        }),
        // Beyond ECMAScript's maximum time value: Invalid Date, so no stamp.
        orderRow({
          order_id: `0x${"12".repeat(32)}`,
          captured_at: 9_000_000_000_000_000,
        }),
      ],
      7,
    );
    assert.equal(card.order_count, 2);
    assert.deepEqual((card.orders as Row[])[0], {
      order_id: `0x${"ef".repeat(32)}`,
      owner: "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5",
      kind: "Buy",
      amount: null,
      price: null,
      status: null,
      captured_at: null,
    });
    assert.equal((card.orders as Row[])[1].captured_at, null);
    assert.equal(card.captured_at, null);
  });

  test("a book is stamped through its derivation, not only its newest order", () => {
    const rows = [orderRow({ captured_at: CAPTURED_MS })];
    const through = String(CAPTURED_MS + 5000);
    assert.equal(
      buildSubnetLimitOrders(rows, 64, through).captured_at,
      new Date(CAPTURED_MS + 5000).toISOString(),
    );
    // An older derivation never lowers the stamp, and none leaves it alone.
    for (const derivedAt of [String(CAPTURED_MS - 5000), null, "x"]) {
      assert.equal(
        buildSubnetLimitOrders(rows, 64, derivedAt).captured_at,
        new Date(CAPTURED_MS).toISOString(),
      );
    }
    // An empty book stays the decline: no stamp for orders it does not hold.
    for (const empty of [null, []]) {
      assert.equal(
        buildSubnetLimitOrders(empty, 64, through).captured_at,
        null,
      );
    }
  });
});

describe("formatLimitOrder", () => {
  test("a blank capture stamp is not a stamp", () => {
    assert.equal(
      (formatLimitOrder(orderRow({ captured_at: "" })) as Row).captured_at,
      null,
    );
  });
});

describe("selectedSubnetLimitOrdersStore / loadSubnetLimitOrders", () => {
  test("no key means no store, which loads as the null decline", async () => {
    assert.equal(selectedSubnetLimitOrdersStore({}), null);
    assert.equal(selectedSubnetLimitOrdersStore(null), null);
    assert.equal(await loadSubnetLimitOrders({}, 64), null);
  });

  test("a bound store serves its rows", async () => {
    const env = {
      SUBNET_LIMIT_ORDERS_STORE: {
        rows: async (netuid: number) => [orderRow({ kind: `Buy${netuid}` })],
      },
    };
    assert.deepEqual(await loadSubnetLimitOrders(env, 3), [
      orderRow({ kind: "Buy3" }),
    ]);
  });

  test("a failing store read declines rather than erroring the route", async () => {
    const env = {
      SUBNET_LIMIT_ORDERS_STORE: {
        rows: async () => {
          throw new Error("native unavailable");
        },
      },
    };
    assert.equal(await loadSubnetLimitOrders(env, 3), null);
  });

  test("the derivation stamp is read only from a store that can say", async () => {
    const rows = async () => [orderRow({ captured_at: CAPTURED_MS })];
    assert.equal(await loadSubnetLimitOrdersDerivedAt({}), null);
    assert.equal(
      await loadSubnetLimitOrdersDerivedAt({
        SUBNET_LIMIT_ORDERS_STORE: { rows },
      }),
      null,
    );
    assert.equal(
      await loadSubnetLimitOrdersDerivedAt({
        SUBNET_LIMIT_ORDERS_STORE: {
          rows,
          derivedAt: async () => {
            throw new Error("native unavailable");
          },
        },
      }),
      null,
    );
    assert.equal(
      await loadSubnetLimitOrdersDerivedAt({
        SUBNET_LIMIT_ORDERS_STORE: {
          rows,
          derivedAt: async () => String(CAPTURED_MS + 5000),
        },
      }),
      String(CAPTURED_MS + 5000),
    );
  });

  test("the book reads the derivation only for a book it holds", async () => {
    let reads = 0;
    const store = (held: Row[] | null) => ({
      SUBNET_LIMIT_ORDERS_STORE: {
        rows: async () => {
          if (held === null) throw new Error("native unavailable");
          return held;
        },
        derivedAt: async () => {
          reads += 1;
          return String(CAPTURED_MS + 5000);
        },
      },
    });
    const declined = await loadSubnetLimitOrderBook(store(null), 64);
    assert.equal(declined.rows, null);
    assert.equal(declined.data.captured_at, null);
    assert.equal(reads, 0);
    const held = await loadSubnetLimitOrderBook(
      store([orderRow({ captured_at: CAPTURED_MS })]),
      64,
    );
    assert.equal(held.rows?.length, 1);
    assert.equal(
      held.data.captured_at,
      new Date(CAPTURED_MS + 5000).toISOString(),
    );
    assert.equal(reads, 1);
  });

  test("a key with the wrong shape is a configuration error, not a decline", () => {
    for (const store of [null, {}]) {
      assert.throws(
        () =>
          selectedSubnetLimitOrdersStore({ SUBNET_LIMIT_ORDERS_STORE: store }),
        /Invalid native subnet limit orders store/,
      );
    }
  });
});

describe("createPgSubnetLimitOrdersStore", () => {
  const OWNER = "5G9hfkx9wGB1CLMT9WXkpHSAiYzjZb5o1Boyq4KAdDhjwrc5";
  const OWNER_HEX = Buffer.from(decodeSs58(OWNER)!.publicKey).toString("hex");
  const OTHER_ID = `0x${"cd".repeat(32)}`;
  type Call = { sql: string; params?: unknown[] };
  const recorder = (calls: Call[], rows: () => unknown[]) => ({
    read: {
      async query<T>(sql: string, params?: unknown[]) {
        calls.push({ sql, params });
        return rows() as T[];
      },
    },
  });
  function fixture(statusRows: unknown[] = []) {
    const views: Call[] = [];
    const state: Call[] = [];
    const store = createPgSubnetLimitOrdersStore({
      views: recorder(views, () => [
        {
          order_id: ORDER_ID,
          owner: OWNER_HEX,
          kind: "LimitBuy",
          amount: "65802619318",
          price: "109204029",
          status: "Cancelled",
          captured_at: String(CAPTURED_MS),
        },
        {
          order_id: OTHER_ID,
          owner: OWNER_HEX,
          kind: "StopLoss",
          amount: "5",
          price: null,
          status: null,
          captured_at: String(CAPTURED_MS),
        },
      ]),
      state: recorder(state, () => statusRows),
    });
    return { views, state, store };
  }

  test("reads one subnet's executed orders newest-first, capped, the owner rendered", async () => {
    const { views, state, store } = fixture();
    assert.deepEqual(await store.rows(64), [
      {
        order_id: ORDER_ID,
        owner: OWNER,
        kind: "LimitBuy",
        amount: "65802619318",
        price: "109204029",
        // No Orders entry held: the cancellation the newest event states.
        status: "Cancelled",
        captured_at: String(CAPTURED_MS),
      },
      {
        order_id: OTHER_ID,
        owner: OWNER,
        kind: "StopLoss",
        amount: "5",
        price: null,
        // Neither an entry nor an event says: never an invented open order.
        status: null,
        captured_at: String(CAPTURED_MS),
      },
    ]);
    assert.equal(views.length, 1);
    const sql = views[0]!.sql;
    assert.match(sql, /FROM relation_event_rows/);
    assert.match(sql, /method = 'OrderExecuted'/);
    assert.match(
      sql,
      /CASE WHEN n\.method = 'OrderCancelled' THEN 'Cancelled' END AS status/,
    );
    assert.match(sql, new RegExp(`LIMIT ${SUBNET_LIMIT_ORDERS_ROW_CAP}\\)`));
    // The executions are bounded before they are folded into orders: the
    // window is the first CTE's own LIMIT, ahead of the DISTINCT ON.
    const window = sql.indexOf(
      `ORDER BY block_number DESC, event_index DESC LIMIT ${SUBNET_LIMIT_ORDER_EXECUTIONS_WINDOW}), executed AS (`,
    );
    assert.ok(window > 0, sql);
    assert.ok(window < sql.indexOf("DISTINCT ON (item_hash)"), sql);
    assert.ok(
      SUBNET_LIMIT_ORDER_EXECUTIONS_WINDOW >= SUBNET_LIMIT_ORDERS_ROW_CAP,
    );
    assert.match(sql, /ORDER BY n\.block_number DESC, e\.item_hash$/);
    assert.deepEqual(views[0]!.params, ["finney", 64, "finney"]);
    // The price is the execution's own order among its extrinsic's, and
    // only one price: two that differ are no price.
    assert.match(sql, /detail -> 'limit_order' AS candidates/);
    assert.match(
      sql,
      /c ->> 'signer' = encode\(e\.account, 'hex'\) AND c ->> 'netuid' = e\.netuid::text /,
    );
    assert.match(sql, /c ->> 'order_type' = e\.order_type ->> 'name'/);
    assert.match(
      sql,
      /CASE WHEN count\(DISTINCT c ->> 'limit_price'\) = 1 THEN min\(c ->> 'limit_price'\) END/,
    );
    // The statuses are one read of the page's Orders keys.
    assert.equal(state.length, 1);
    assert.match(state[0]!.sql, /FROM storage_entries /);
    assert.match(
      state[0]!.sql,
      /pallet = 'LimitOrders' AND item = 'Orders' AND valid_to IS NULL/,
    );
    assert.deepEqual(state[0]!.params, [
      JSON.stringify([ORDER_ID, OTHER_ID].map(orderStatusKeySuffix)),
    ]);
  });

  test("the chain's Orders entry is the status, over an event's", async () => {
    const { store } = fixture([
      { key_suffix: orderStatusKeySuffix(ORDER_ID), status: "Fulfilled" },
      { key_suffix: orderStatusKeySuffix(OTHER_ID), status: "PartiallyFilled" },
    ]);
    assert.deepEqual(
      (await store.rows(64)).map((row) => [row.order_id, row.status]),
      [
        [ORDER_ID, "Fulfilled"],
        [OTHER_ID, "PartiallyFilled"],
      ],
    );
  });

  test("an Orders entry names a page's order and a status, or is no status", async () => {
    const state: Call[] = [];
    const row = (order_id: string, status: string | null) => ({
      order_id,
      owner: OWNER_HEX,
      kind: "LimitBuy",
      amount: "1",
      price: null,
      status,
      captured_at: String(CAPTURED_MS),
    });
    const store = createPgSubnetLimitOrdersStore({
      // An id that is no H256 has no Orders key, so it keeps its event's.
      views: recorder([], () => [
        row("0x1234", "Cancelled"),
        row(ORDER_ID, "Cancelled"),
      ]),
      state: recorder(state, () => [
        // A key no order on the page has, and an entry with no status.
        { key_suffix: orderStatusKeySuffix(OTHER_ID), status: "Fulfilled" },
        { key_suffix: orderStatusKeySuffix(ORDER_ID), status: null },
      ]),
    });
    assert.deepEqual(
      (await store.rows(64)).map((r) => [r.order_id, r.status]),
      [
        ["0x1234", "Cancelled"],
        [ORDER_ID, "Cancelled"],
      ],
    );
    assert.deepEqual(state[0]!.params, [
      JSON.stringify([orderStatusKeySuffix(ORDER_ID)]),
    ]);
  });

  test("an empty book reads no statuses", async () => {
    const state: Call[] = [];
    const store = createPgSubnetLimitOrdersStore({
      views: recorder([], () => []),
      state: recorder(state, () => []),
    });
    assert.deepEqual(await store.rows(64), []);
    assert.equal(state.length, 0);
  });

  test("an order's Orders key is its Blake2_128Concat past the prefix", () => {
    // An order executed on finney (block 9,642,979) and the key the chain
    // holds its status (Fulfilled) under, past the 32-byte
    // LimitOrders.Orders prefix, read back from the archive at spec 498.
    const id =
      "0x6c206f23351def83b17233cb46efc7ae0e71bb2f0b6a4bd15f3e06f6dca4cb5b";
    assert.equal(
      orderStatusKeySuffix(id),
      "6ba165092caea398324be1fd7eeda231" + id.slice(2),
    );
    assert.equal(orderStatusKeySuffix("0x1234"), null);
    assert.equal(orderStatusKeySuffix(id.toUpperCase()), null);
  });

  test("reads the derivation's stamp from the coverage, network-scoped", async () => {
    const calls: Call[] = [];
    const store = createPgSubnetLimitOrdersStore({
      views: recorder(calls, () => [{ derived_at: String(CAPTURED_MS) }]),
      state: recorder([], () => []),
    });
    assert.equal(await store.derivedAt?.(), String(CAPTURED_MS));
    assert.equal(calls.length, 1);
    assert.match(calls[0]!.sql, /FROM relation_coverage c CROSS JOIN LATERAL/);
    assert.match(calls[0]!.sql, /x\.block_number <= c\.complete_through/);
    assert.match(calls[0]!.sql, /WHERE c\.network_id = \? AND c\.derived$/);
    assert.deepEqual(calls[0]!.params, ["finney"]);
  });

  test("a derivation not yet whole reads as no stamp", async () => {
    const store = createPgSubnetLimitOrdersStore({
      views: recorder([], () => []),
      state: recorder([], () => []),
    });
    assert.equal(await store.derivedAt?.(), null);
  });

  test("refuses an identity no subnet can have, before any query", async () => {
    const { views, state, store } = fixture();
    for (const netuid of [-1, 1.5, 65536, Number.NaN]) {
      await assert.rejects(
        store.rows(netuid),
        /Invalid native subnet limit orders identity/,
      );
    }
    assert.equal(views.length + state.length, 0);
  });
});

describe("handleSubnetLimitOrders", () => {
  test("no bound store is the schema-stable decline, marked degraded", async () => {
    const res = await handleSubnetLimitOrders(
      new Request("https://api.metagraph.sh/api/v1/subnets/64/limit-orders"),
      {} as unknown as Env,
      64,
    );
    assert.equal(res.status, 200);
    const body = (await res.json()) as Row;
    const data = body.data as Row;
    assert.deepEqual(data.orders, []);
    assert.equal(data.order_count, null);
    assert.equal(data.netuid, 64);
    assert.equal(
      (body.meta as Row).artifact_path,
      "/metagraph/subnets/64/limit-orders.json",
    );
  });

  test("a bound store serves the book", async () => {
    const env = {
      SUBNET_LIMIT_ORDERS_STORE: {
        rows: async () => [
          orderRow(),
          orderRow({ order_id: `0x${"cd".repeat(32)}` }),
        ],
      },
    } as unknown as Env;
    const res = await handleSubnetLimitOrders(
      new Request("https://api.metagraph.sh/api/v1/subnets/64/limit-orders"),
      env,
      64,
    );
    const body = (await res.json()) as Row;
    const data = body.data as Row;
    assert.equal(data.order_count, 2);
    assert.equal((data.orders as Row[])[1].order_id, `0x${"cd".repeat(32)}`);
  });
});

describe("the /subnets/{netuid}/limit-orders route through the router", () => {
  const ctx = {
    waitUntil() {},
    passThroughOnException() {},
  } as unknown as ExecutionContext;

  test("dispatches to the handler (decline body on an unbound store)", async () => {
    const res = await handleRequest(
      new Request("https://api.metagraph.sh/api/v1/subnets/64/limit-orders"),
      {} as unknown as Env,
      ctx,
    );
    assert.equal(res.status, 200);
    const body = (await res.json()) as Row;
    assert.equal((body.data as Row).order_count, null);
  });

  test("testnet has no variant (the state schema's relations are finney's alone)", async () => {
    const res = await handleRequest(
      new Request(
        "https://api.metagraph.sh/api/v1/testnet/subnets/64/limit-orders",
      ),
      {} as unknown as Env,
      ctx,
    );
    assert.equal(res.status, 404);
  });

  test("spends the caller's data budget, and a spent one reads no store", async () => {
    let read = 0;
    let limited = 0;
    const res = await handleRequest(
      new Request("https://api.metagraph.sh/api/v1/subnets/64/limit-orders"),
      {
        SUBNET_LIMIT_ORDERS_STORE: {
          async rows() {
            read += 1;
            return [];
          },
        },
        DATA_RATE_LIMITER: {
          limit() {
            limited += 1;
            return Promise.resolve({ success: false });
          },
        },
      } as unknown as Env,
      ctx,
    );
    assert.equal(res.status, 429);
    assert.equal(limited, 1);
    assert.equal(read, 0);
  });

  test("rejects a query parameter: the card takes none", async () => {
    const res = await handleRequest(
      new Request(
        "https://api.metagraph.sh/api/v1/subnets/64/limit-orders?window=7d",
      ),
      {} as unknown as Env,
      ctx,
    );
    assert.equal(res.status, 400);
  });
});
