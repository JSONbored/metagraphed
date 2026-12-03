import assert from "node:assert/strict";
import { test } from "vitest";
import { handleRootBasketExport } from "../src/root-basket-export.ts";
import { syntheticBasketCapture } from "./fixtures/root-basket-capture.ts";

// The export's SQL runs against PostgreSQL, compared with recorded answers, in
// root-basket-runtime.pg18.ts. Here only what the handler decides before and
// after the store answers.
const value = syntheticBasketCapture();
const scope = {
  kind: "basket",
  network: value.network,
  network_genesis_hash: value.network_genesis_hash,
  decoder_version: value.decoder_version,
};
const storeWith = (rows: () => Promise<unknown[]>) => ({
  ROOT_BASKET_STORE: {
    write: async () => {
      throw new Error("export never writes");
    },
    read: { query: rows, first: async () => null },
  },
});
const empty = storeWith(async () => []);

test("invalid input fails before the store is read, and an unbound store is unavailable", async () => {
  for (const extra of [
    { operation: "bad" },
    { operation: "ceiling", decoder_version: "unknown" },
    { operation: "ceiling", extra: "not allowed" },
    { operation: "discover" },
    { operation: "discover", through: value.capture_id, limit: 65 },
    { operation: "rows" },
    { operation: "rows", table: "root_basket_captures" },
    { operation: "rows", table: "api_keys", capture_id: value.capture_id },
    {
      operation: "rows",
      table: "root_basket_capture_pages",
      capture_id: value.capture_id,
      cursor: ["wrong"],
    },
    {
      operation: "rows",
      table: "root_basket_holdings",
      capture_id: value.capture_id,
      cursor: [value.funds[0]!.hotkey],
    },
  ])
    assert.equal(
      (await handleRootBasketExport({ ...scope, ...extra }, empty)).status,
      400,
    );
  for (const env of [{}, { ROOT_BASKET_STORE: { write() {} } }])
    assert.equal(
      (await handleRootBasketExport({ ...scope, operation: "ceiling" }, env))
        .status,
      503,
    );
  const ceiling = await handleRootBasketExport(
    { ...scope, operation: "ceiling" },
    empty,
  );
  assert.equal(ceiling.status, 200);
  assert.equal(ceiling.headers.get("cache-control"), "no-store");
  assert.deepEqual(await ceiling.json(), { version: 1, ceiling: null });
});

test("store failures and oversized export pages never become successful partial archives", async () => {
  for (const rows of [
    async () => {
      throw new Error("private binding detail");
    },
    async () => [
      {
        _cursor: JSON.stringify([value.capture_id]),
        value: "x".repeat(2 * 1024 * 1024),
      },
    ],
  ]) {
    const response = await handleRootBasketExport(
      {
        ...scope,
        operation: "rows",
        table: "root_basket_captures",
        capture_id: value.capture_id,
      },
      storeWith(rows),
    );
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), {
      error: "basket export unavailable",
    });
  }
});
