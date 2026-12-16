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

  function page(overrides: Record<string, unknown>, genesis?: unknown) {
    return normalizeBalancePage(
      {
        ss58: "account",
        window: "90d",
        since: point.day,
        through: point.day,
        next_before: null,
        genesis,
        point_count: 1,
        points: [{ ...point, ...overrides }],
      },
      "account",
      "90d",
    );
  }

  it("keeps verified genesis separate and omits invalid snapshots without losing UTC points", () => {
    const balance = {
      free_rao: "9007199254740993",
      reserved_rao: "7",
      misc_frozen_rao: "18446744073709551615",
      fee_frozen_rao: "2",
      total_rao: "9007199254741000",
    };
    const ledger = {
      block_number: 0,
      block_hash: "0x2f0555cc76fc2840a25a6ea3b9637146806f1f44b090c175ffde2a7e5ab36c03",
      balance,
    };
    expect(page({}, ledger).genesis).toEqual(ledger);
    expect(page({}, { ...ledger, balance: null }).genesis?.balance).toBeNull();
    for (const bad of [
      undefined,
      { ...ledger, block_number: 1 },
      { ...ledger, block_hash: "unknown" },
      { ...ledger, balance: false },
      { ...ledger, balance: { ...balance, fee_frozen_rao: "-1" } },
      { ...ledger, balance: { ...balance, total_rao: "7" } },
    ]) {
      const result = page({}, bad);
      expect(result.genesis).toBeUndefined();
      expect(result.points).toEqual([point]);
    }
  });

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
