import { describe, expect, it } from "vitest";
import { STAT_METRICS } from "./stat-metrics";
import {
  type HyperparameterSnapshot,
  METRIC_META,
  hyperparameterChanges,
  mergeDailyStats,
  latestReading,
  metricChange,
  seriesFor,
} from "./statistics-logic";

describe("mergeDailyStats", () => {
  const rows = mergeDailyStats({
    history: [
      { snapshot_date: "2026-12-05", total_stake_alpha: 120, validator_count: 11 },
      { snapshot_date: "2026-12-03", total_stake_alpha: 100, validator_count: 10 },
    ],
    performance: [{ snapshot_date: "2026-12-05", active_count: 9, incentive_gini: 0.33 }],
    yields: [{ snapshot_date: "2026-12-03", median_yield: 0.00001 }],
    pipeline: [
      {
        day: "2026-12-04",
        pipeline_block: 1,
        repeats_previous_observation: false,
        captured_at: null,
        emission_share: 0.005,
        alpha_price_tao: 0.0052,
        tao_in_pool_tao: 20_000,
        tao_in_emission_tao: null,
        miner_burned_fraction: null,
        emission_enabled: true,
      },
    ],
    economics: [
      {
        snapshot_date: "2026-12-05",
        permit_floor_alpha: 1016,
        earning_floor_alpha: null,
        validators_permitted: 11,
        validators_earning: 9,
        emission_gate_open: true,
      },
    ],
  });

  it("joins every source on its day, oldest first", () => {
    expect(rows.map((row) => row.day)).toEqual(["2026-12-03", "2026-12-04", "2026-12-05"]);
    const last = rows[2]!;
    expect(last.stake).toBe(120);
    expect(last.active).toBe(9);
    expect(last.incentive_gini).toBe(0.33);
    expect(last.permit_floor).toBe(1016);
    expect(rows[1]!.alpha_price).toBe(0.0052);
    expect(rows[0]!.median_yield).toBe(0.00001);
  });

  it("leaves a series a day's source lacks null, never zero", () => {
    expect(rows[1]!.stake).toBeNull();
    expect(rows[0]!.alpha_price).toBeNull();
  });

  it("drops a point whose day is not a UTC date", () => {
    expect(mergeDailyStats({ history: [{ snapshot_date: "yesterday" }] })).toEqual([]);
  });
});

describe("seriesFor and metricChange", () => {
  const rows = mergeDailyStats({
    history: [
      { snapshot_date: "2026-12-01", total_stake_alpha: 100 },
      { snapshot_date: "2026-12-02" },
      { snapshot_date: "2026-12-03", total_stake_alpha: 110 },
    ],
  });

  it("skips days without a reading", () => {
    expect(seriesFor(rows, "stake")).toEqual([
      { t: Date.UTC(2026, 11, 1), v: 100 },
      { t: Date.UTC(2026, 11, 3), v: 110 },
    ]);
  });

  it("measures the change from the first reading to the last", () => {
    const change = metricChange(rows, "stake");
    expect(change?.first).toBe(100);
    expect(change?.last).toBe(110);
    expect(change?.change).toBeCloseTo(0.1, 12);
    expect(metricChange(rows, "alpha_price")).toBeNull();
  });
});

describe("latestReading", () => {
  // The day's history row has landed and its pipeline row has not: the newest
  // merged day holds stake and no price.
  const rows = mergeDailyStats({
    history: [
      { snapshot_date: "2026-12-07", total_stake_alpha: 100 },
      { snapshot_date: "2026-12-08", total_stake_alpha: 110 },
    ],
    pipeline: [
      {
        day: "2026-12-07",
        pipeline_block: 1,
        repeats_previous_observation: false,
        captured_at: null,
        emission_share: null,
        alpha_price_tao: 0.058,
        tao_in_pool_tao: null,
        tao_in_emission_tao: null,
        miner_burned_fraction: null,
        emission_enabled: true,
      },
    ],
  });

  it("reads each metric from its own newest day", () => {
    expect(rows.at(-1)?.alpha_price ?? null).toBeNull();
    expect(latestReading(rows, "stake")).toEqual({ day: "2026-12-08", value: 110 });
    expect(latestReading(rows, "alpha_price")).toEqual({ day: "2026-12-07", value: 0.058 });
  });

  it("has nothing for a metric no day reads, and keeps a zero reading", () => {
    expect(latestReading(rows, "validators")).toBeNull();
    expect(latestReading([], "stake")).toBeNull();
    const zero = mergeDailyStats({
      history: [{ snapshot_date: "2026-12-08", validator_count: 0 }],
    });
    expect(latestReading(zero, "validators")).toEqual({ day: "2026-12-08", value: 0 });
  });
});

describe("METRIC_META", () => {
  it("describes every metric the URL can name", () => {
    expect(Object.keys(METRIC_META).sort()).toEqual([...STAT_METRICS].sort());
  });
});

describe("hyperparameterChanges", () => {
  const entry = (
    block: number,
    hyperparameters: Record<string, unknown>,
  ): HyperparameterSnapshot => ({
    block_number: block,
    observed_at: null,
    hyperparameters,
  });

  it("lists each field that moved between consecutive snapshots, newest first", () => {
    const changes = hyperparameterChanges([
      entry(30, { tempo: 99, immunity_period: 7200, max_burn_tao: 100 }),
      entry(20, { tempo: 99, immunity_period: 5000, max_burn_tao: 100 }),
      entry(10, { tempo: 360, immunity_period: 5000, max_burn_tao: 100 }),
    ]);
    expect(changes.map((c) => [c.block_number, c.field, c.from, c.to])).toEqual([
      [30, "immunity_period", 5000, 7200],
      [20, "tempo", 360, 99],
    ]);
  });

  it("holds no change for a single snapshot or a field the older one lacks", () => {
    expect(hyperparameterChanges([entry(1, { tempo: 99 })])).toEqual([]);
    expect(
      hyperparameterChanges([entry(2, { tempo: 99, new_field: 1 }), entry(1, { tempo: 99 })]),
    ).toEqual([]);
  });
});
