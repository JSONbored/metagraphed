import assert from "node:assert/strict";
import { test } from "vitest";
import { createPgAccountUsageReaders } from "../src/account-usage-read-pg.ts";
import type { PgStoreRuntime } from "../src/pg-store-runtime.ts";

function fixture(rows: object[]) {
  const queries: { text: string; values: unknown[] }[] = [];
  const runtime: Pick<PgStoreRuntime, "transaction"> = {
    async transaction(callback) {
      return callback({
        async query<Row>(text: string, values: unknown[] = []) {
          queries.push({ text, values });
          return rows as Row[];
        },
        async first() {
          return null;
        },
        async run() {
          return { changes: 0 };
        },
      });
    },
  };
  return { queries, readers: createPgAccountUsageReaders(runtime) };
}

test("a user's days are read by kind and id, newest first and by route within a day", async () => {
  const f = fixture([
    {
      day: "2026-11-04",
      route: "/z",
      requests: "9007199254740991",
      rejected: "2",
    },
  ]);
  assert.deepEqual(await f.readers.accountRows(42, "2026-11-01", "github"), [
    {
      day: "2026-11-04",
      route: "/z",
      request_count: 9007199254740991,
      rejected_count: 2,
    },
  ]);
  assert.match(
    f.queries[0]!.text,
    /FROM app\.usage_daily WHERE user_kind = \? AND user_id = \? AND day >= \?::date ORDER BY day DESC, route$/,
  );
  assert.match(f.queries[0]!.text, /to_char\(day, 'YYYY-MM-DD'\) AS day/);
  assert.deepEqual(f.queries[0]!.values, ["github", 42, "2026-11-01"]);
});

test("the review queue reads every user's days from a day on, in key order", async () => {
  const f = fixture([
    {
      account: "42",
      kind: "rpc",
      day: "2026-11-04",
      route: "/z",
      requests: "7",
    },
  ]);
  assert.deepEqual(await f.readers.anomalyRows("2026-11-01"), [
    {
      account_id: 42,
      account_kind: "rpc",
      day: "2026-11-04",
      route: "/z",
      request_count: 7,
    },
  ]);
  assert.match(
    f.queries[0]!.text,
    /WHERE day >= \?::date ORDER BY user_kind, user_id, day, route$/,
  );
});

test("the rollup readout sums in the database, largest first with ties in key order", async () => {
  const shape = fixture([{ cost_shape: "edge", requests: "12", keyed: "3" }]);
  assert.deepEqual(await shape.readers.rollupRows("2026-11-01", "shape"), [
    { cost_shape: "edge", request_count: 12, keyed_count: 3 },
  ]);
  assert.match(
    shape.queries[0]!.text,
    /GROUP BY cost_shape ORDER BY sum\(request_count\) DESC, cost_shape$/,
  );
  const family = fixture([
    {
      route_family: "blocks",
      cost_shape: "edge",
      requests: "12",
      keyed: "0",
    },
  ]);
  assert.deepEqual(await family.readers.rollupRows("2026-11-01", "family"), [
    {
      route_family: "blocks",
      cost_shape: "edge",
      request_count: 12,
      keyed_count: 0,
    },
  ]);
  assert.match(
    family.queries[0]!.text,
    /GROUP BY route_family, cost_shape ORDER BY sum\(request_count\) DESC, route_family, cost_shape LIMIT 500$/,
  );
  assert.deepEqual(family.queries[0]!.values, ["2026-11-01"]);
});
