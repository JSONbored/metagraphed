import { describe, expect, it } from "vitest";
import { MAX_NETUID_QUERY, numericQueryDestinations } from "./numeric-query";

describe("numericQueryDestinations", () => {
  it("offers the subnet and the block for a number in netuid range, subnet first", () => {
    expect(numericQueryDestinations("19")).toEqual([
      { kind: "subnet", netuid: 19 },
      { kind: "block", ref: "19" },
    ]);
    expect(numericQueryDestinations("0")).toEqual([
      { kind: "subnet", netuid: 0 },
      { kind: "block", ref: "0" },
    ]);
    expect(numericQueryDestinations(String(MAX_NETUID_QUERY))).toHaveLength(2);
  });

  it("is a block alone past netuid range", () => {
    expect(numericQueryDestinations(String(MAX_NETUID_QUERY + 1))).toEqual([
      { kind: "block", ref: String(MAX_NETUID_QUERY + 1) },
    ]);
    expect(numericQueryDestinations("8713384")).toEqual([{ kind: "block", ref: "8713384" }]);
  });

  it("names nothing for a non-canonical or non-numeric query", () => {
    for (const query of ["", "019", "-1", "1.5", "19a", "sn19", " 19", "12345678901"]) {
      expect(numericQueryDestinations(query)).toEqual([]);
    }
  });
});
