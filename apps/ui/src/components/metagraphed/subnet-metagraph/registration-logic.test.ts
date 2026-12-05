import { describe, expect, it } from "vitest";
import type { SubnetDeregistrationEvent } from "@/lib/metagraphed/types";
import { medianTenure, shortTenureCount, tenureDays } from "./registration-logic";

const event = (tenure_blocks: number | null): SubnetDeregistrationEvent => ({
  uid: 1,
  hotkey: "5Old",
  replaced_by_hotkey: "5New",
  block_number: 100,
  observed_at: null,
  tenure_blocks,
});

describe("tenureDays", () => {
  it("reads blocks at twelve seconds each", () => {
    expect(tenureDays(7_200)).toBe("1.0 d");
    expect(tenureDays(257_298)).toBe("36 d");
    expect(tenureDays(300)).toBe("1 h");
  });

  it("says nothing for a tenure it cannot measure", () => {
    expect(tenureDays(null)).toBe("—");
    expect(tenureDays(0)).toBe("—");
  });
});

describe("medianTenure and shortTenureCount", () => {
  it("take only measured tenures", () => {
    const events = [event(100), event(null), event(7_300), event(20_000)];
    expect(medianTenure(events)).toBe(7_300);
    expect(medianTenure([event(10), event(30)])).toBe(20);
    expect(medianTenure([event(null)])).toBeNull();
    expect(shortTenureCount(events)).toBe(1);
  });
});
