import assert from "node:assert/strict";
import { test } from "vitest";
import { readNeuronDailyMetricRows } from "../src/neuron-snapshot-read.ts";

// The bounded read's own rows run against PostgreSQL in pg-neuron-metrics.
// Here only what it refuses before any store is asked.
test("malformed projections and limits never reach storage", async () => {
  const db = {
    async query(): Promise<never> {
      throw new Error("must not read");
    },
  };
  for (const columns of ["", "uid, uid", "uid FROM neurons", "secret"])
    await assert.rejects(
      readNeuronDailyMetricRows(db, {}, 7, "2026-09-20", columns, 3),
      /Invalid bounded neuron history projection/,
    );
  for (const limit of [0, -1, 0.5, Infinity])
    await assert.rejects(
      readNeuronDailyMetricRows(db, {}, 7, "2026-09-20", "uid", limit),
      /Invalid bounded neuron history projection/,
    );
});
