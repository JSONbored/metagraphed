import { describe, expect, it } from "vitest";
import { normalizeBalancePage } from "./queries";

describe("daily account locks", () => {
  const point = {
    day: "2024-05-21",
    source_day: "2024-05-21",
    block_number: 3008749,
    carried: false,
    free_rao: "1",
    free_tao: 1e-9,
    reserved_rao: "0",
    reserved_tao: 0,
    total_rao: "1",
    total_tao: 1e-9,
    frozen_rao: null,
    frozen_tao: null,
    misc_frozen_rao: "18446744073709551615",
    fee_frozen_rao: "0",
  };

  function page(overrides: Record<string, unknown>) {
    return normalizeBalancePage(
      {
        ss58: "account",
        window: "90d",
        since: point.day,
        through: point.day,
        next_before: null,
        point_count: 1,
        points: [{ ...point, ...overrides }],
      },
      "account",
      "90d",
    );
  }

  it("preserves separate unsigned locks at full precision", () => {
    expect(page({}).points).toEqual([point]);
  });

  it("declines the entire page for missing, mixed or out-of-range locks", () => {
    for (const invalid of [
      { block_number: 0 },
      { block_number: 3014340 },
      { misc_frozen_rao: undefined },
      { fee_frozen_rao: "18446744073709551616" },
      { frozen_tao: 0 },
      { frozen_rao: "0", frozen_tao: 0 },
    ]) {
      expect(page(invalid)).toMatchObject({ degraded: true, points: [] });
    }
  });
});
