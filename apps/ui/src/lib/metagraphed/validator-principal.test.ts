import { describe, expect, it } from "vitest";
import {
  isPoolCapital,
  poolValue,
  validatorCapitalNote,
  VALIDATOR_POOL_CAPITAL,
  VALIDATOR_PRINCIPAL_UNAVAILABLE,
} from "./validator-principal";

describe("validator capital provenance", () => {
  it("admits only the stake-pools source", () => {
    expect(isPoolCapital("stake_pools")).toBe(true);
    for (const source of [undefined, null, "", "voting_weight", "STAKE_POOLS", 1]) {
      expect(isPoolCapital(source)).toBe(false);
    }
  });

  it("reads finite numbers and numeric strings from a pool-backed response", () => {
    expect(poolValue("stake_pools", 12.5)).toBe(12.5);
    expect(poolValue("stake_pools", "12.5")).toBe(12.5);
    expect(poolValue("stake_pools", 0)).toBe(0);
  });

  it.each([null, undefined, "", "abc", true, Number.NaN, Number.POSITIVE_INFINITY, {}])(
    "refuses %s as a capital reading",
    (value) => {
      expect(poolValue("stake_pools", value)).toBeNull();
    },
  );

  it("refuses every value from any other source", () => {
    expect(poolValue(null, 12.5)).toBeNull();
    expect(poolValue("voting_weight", "12.5")).toBeNull();
  });

  it("describes the pool source only when the response carries it", () => {
    expect(validatorCapitalNote("stake_pools")).toBe(VALIDATOR_POOL_CAPITAL);
    expect(validatorCapitalNote(null)).toBe(VALIDATOR_PRINCIPAL_UNAVAILABLE);
  });
});
