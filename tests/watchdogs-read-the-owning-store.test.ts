// A watchdog must measure the store that holds the rows (#10154).
//
// THE SHAPE OF THE BUG. Nine of these eleven watchdogs already WRITE their
// verdict through laneHealthStore -- that half of the port was done. None of
// them had moved its READ. So each one measured a D1 copy that stopped
// advancing the day its lane inverted, and every table they measure is in
// NEON_SOLE_STORE_TABLES.
//
// That is worse than a watchdog that is merely broken. A staleness watchdog
// keyed to MAX(captured_at) over a frozen table reports the age growing by one
// second per second, forever -- so it alarms permanently, on lanes that are
// fine, and the alarm cannot be distinguished from a real one. lane-alarm is
// the reader that turns those verdicts into GitHub issues.
//
// WHAT IS ASSERTED, and why it is not weaker than it looks. There is no
// Postgres here, so a watchdog that reaches the store fails at the query and
// degrades to a summary -- which is what these are built to do. What separates
// the two outcomes is the REASON: "no store bound" means it never tried, and
// anything else means it got as far as a store. With the store unbound and Neon
// owning the tables, "never tried" is exactly the bug.
//
// The second case in each pair is what stops that from passing vacuously: with
// NOTHING bound, the refusal must still be there.
import assert from "node:assert/strict";
import { describe, test } from "vitest";
import { runNeuronsStalenessWatchdog } from "../src/neurons-staleness-watchdog.ts";
import { runAccountBalancesStalenessWatchdog } from "../src/account-balances-staleness-watchdog.ts";
import { runLaneAlarm } from "../src/lane-alarm.ts";

const idleStore = { query: async () => [], first: async () => null };
const idleObservations = {
  nativePostgres: true as const,
  unsafe: async () => [],
  transaction: async (run: (sql: unknown) => Promise<unknown>) =>
    run(idleObservations),
};
const unreachableLaneStore = {
  async query(): Promise<unknown[]> {
    throw new Error("lane store unreachable");
  },
  async run(): Promise<{ changes: number }> {
    throw new Error("lane store unreachable");
  },
};

/** The native neuron state, idle: no capture yet and no complete pass. */
const idleNeuronStores = {
  NEURON_LIVE_STORE: {
    newestCapture: async () => 0,
    economicsRows: async () => [],
    directoryRows: async () => [],
  },
  NEURON_SUMMARY_STORE: {
    completeRows: async () => [],
    nominatorCounts: async () => [],
    dailyValidators: async () => [],
    dailyTotals: async () => [],
    subnetHistory: async () => [],
  },
};

/** Each watchdog, the stores that hold what it reads, and the refusal it gives
 *  with no store. A read-store table list is the one the module hands
 *  readStore -- if they ever disagree, the "owns" case below stops being an
 *  owns case and the test fails rather than passing on the wrong branch. The
 *  neurons watchdog reads the native neuron state, not a read-store table. */
const WATCHDOGS: {
  name: string;
  run: (env: unknown, deps?: never) => Promise<{ reason?: string }>;
  stores: Record<string, unknown>;
  refusal: string;
}[] = [
  {
    name: "neurons",
    run: (env) => runNeuronsStalenessWatchdog(env as never),
    stores: idleNeuronStores,
    refusal: "no store bound",
  },
  {
    name: "account-balances",
    run: (env) => runAccountBalancesStalenessWatchdog(env as never),
    stores: {
      NATIVE_READ_STORE: { tables: ["account_balances"], store: idleStore },
    },
    refusal: "no store bound",
  },
  {
    name: "lane-alarm",
    run: (env) => runLaneAlarm(env as never),
    stores: {
      NATIVE_READ_STORE: { tables: ["lane_health"], store: idleStore },
    },
    refusal: "no lane_health store bound",
  },
];

describe("with Neon owning its tables and no D1 bound", () => {
  for (const { name, run, refusal, stores } of WATCHDOGS) {
    test(`${name} reaches a store`, async () => {
      const result = await run({
        ...stores,
        OBSERVATIONS_STORE: idleObservations,
        // The lane store is native-only now; an unreachable one still proves
        // the watchdog found it.
        LANE_HEALTH_STORE: unreachableLaneStore,
      });
      assert.notEqual(
        result.reason,
        refusal,
        `${name} refused to run: its read is still keyed to the store binding, ` +
          `so it measures a table that stopped advancing when the lane inverted`,
      );
    });
  }
});

describe("with nothing bound at all", () => {
  for (const { name, run, refusal } of WATCHDOGS) {
    test(`${name} still refuses`, async () => {
      // Without this, every assertion above would also pass if the store check
      // had simply been deleted -- a watchdog that runs against no store at all
      // and reports whatever a missing database returns.
      const result = await run({});
      assert.equal(result.reason, refusal, name);
    });
  }
});
