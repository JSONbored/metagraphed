// `loadAxonRemovals` with no composed axon-transition store bound.
//
// The portable arm that read the relational `neuron_daily` through `readStore`
// is retired: that table is no longer written, so a read store alone is no
// store. The composed arm's derivation is pinned against real Postgres in
// tests/axon-transition-pg-consumers.test.ts.
//
// Its own file because it needs `vi.mock("pg", …)` at module scope, and mixing
// that into the pure-logic suites would make them depend on a database double
// they have no use for.
import assert from "node:assert/strict";
import { beforeEach, describe, test, vi } from "vitest";

const { pg } = await vi.hoisted(async () => ({
  pg: (await import("./helpers/pg-mock.ts")).createPgMock(),
}));
vi.mock("pg", () => pg.module);

import { pgMockEnv } from "./helpers/pg-mock.ts";
import { loadAxonRemovals } from "../src/axon-removals-loader.ts";

beforeEach(() => {
  pg.control.queries.length = 0;
  pg.control.rows = [];
  pg.control.failNext = null;
});

describe("loadAxonRemovals — without the native axon store", () => {
  test("a read store serving every table is no store, and never reads `neuron_daily`", async () => {
    pg.control.rows = [
      {
        netuid: 7,
        uid: 1,
        snapshot_date: "2026-08-01",
        hotkey: "hkA",
        axon: "1.2.3.4:8091",
      },
    ];
    const out = await loadAxonRemovals(pgMockEnv());
    assert.equal(out, null);
    assert.deepEqual(
      pg.control.queries
        .map(({ text }) => String(text))
        .filter((text) => /\bneuron_daily\b/.test(text)),
      [],
    );
  });

  test("an unbound Hyperdrive is null, and never reaches a query", async () => {
    const out = await loadAxonRemovals({});
    assert.equal(out, null);
    assert.equal(pg.control.queries.length, 0, "no store, no read");
  });
});
