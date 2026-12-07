import { describe, expect, it } from "vitest";
import { stakeValueTao } from "./compare-values";
import type { CompareSubnet } from "./types";

const subnet = (economics: Record<string, unknown> | null) =>
  ({ netuid: 64, economics }) as unknown as CompareSubnet;

describe("stakeValueTao", () => {
  it("prices the subnet's own alpha stake in TAO", () => {
    expect(
      stakeValueTao(subnet({ total_stake_alpha: 3_733_576, alpha_price_tao: 0.0584 })),
    ).toBeCloseTo(218_040.84, 1);
  });

  it("is null, never zero, when either side is missing", () => {
    expect(stakeValueTao(subnet({ total_stake_alpha: 100, alpha_price_tao: null }))).toBeNull();
    expect(stakeValueTao(subnet({ total_stake_alpha: null, alpha_price_tao: 0.5 }))).toBeNull();
    expect(stakeValueTao(subnet(null))).toBeNull();
    expect(stakeValueTao(undefined)).toBeNull();
  });
});
