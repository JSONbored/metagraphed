import { describe, expect, it } from "vitest";
import { subnetCapacity } from "./queries";

describe("subnetCapacity", () => {
  it("reads the active count against the chain's limit", () => {
    expect(subnetCapacity({ active_subnets: 141, subnet_limit: 160, block: 1 })).toEqual({
      active: 141,
      limit: 160,
    });
    expect(subnetCapacity({ active_subnets: 0, subnet_limit: 160 })).toEqual({
      active: 0,
      limit: 160,
    });
  });

  it("is null when either reading is missing or not a count", () => {
    for (const state of [
      null,
      undefined,
      "160",
      [],
      {},
      { active_subnets: 141 },
      { subnet_limit: 160 },
      { active_subnets: 141, subnet_limit: null },
      { active_subnets: "141", subnet_limit: 160 },
      { active_subnets: 141.5, subnet_limit: 160 },
      { active_subnets: -1, subnet_limit: 160 },
    ]) {
      expect(subnetCapacity(state)).toBeNull();
    }
  });

  it("does not read an unset limit as a limit of zero", () => {
    expect(subnetCapacity({ active_subnets: 141, subnet_limit: 0 })).toBeNull();
  });
});
