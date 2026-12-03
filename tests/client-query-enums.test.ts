// The generated client's query-parameter vocabularies: each is its own named
// export, and QUERY_PARAMETER_ENUMS only refers to them, so a bundle that
// imports one list carries that list alone (the UI's global entry carried the
// whole keyed object for the validator directory's sort list).
import { describe, expect, test } from "vitest";
import * as client from "../generated/metagraphed-client.js";
import { queryEnumIdentifier } from "../scripts/generate-client.ts";

const exports = client as unknown as Record<string, unknown>;

describe("query-parameter vocabularies", () => {
  test("every keyed vocabulary is its named export, by reference", () => {
    let count = 0;
    for (const [route, parameters] of Object.entries(
      client.QUERY_PARAMETER_ENUMS,
    )) {
      for (const [name, values] of Object.entries(parameters)) {
        const identifier = queryEnumIdentifier(route, name);
        expect(exports[identifier], `${route} ${name}`).toBe(values);
        count += 1;
      }
    }
    // A floor, not a pin: the keyed object must still hold vocabularies.
    expect(count).toBeGreaterThan(100);
  });

  test("every named vocabulary is one the keyed object holds", () => {
    const keyed = new Set(
      Object.values(client.QUERY_PARAMETER_ENUMS).flatMap((parameters) =>
        Object.values(parameters),
      ),
    );
    const named = Object.entries(exports).filter(([key]) =>
      key.startsWith("QUERY_ENUM_"),
    );
    expect(named.length).toBe(keyed.size);
    for (const [key, values] of named)
      expect(keyed.has(values), key).toBe(true);
  });

  test("names derive from the route after /api/v1 and the parameter", () => {
    expect(queryEnumIdentifier("/api/v1/validators", "sort")).toBe(
      "QUERY_ENUM_VALIDATORS__SORT",
    );
    expect(
      queryEnumIdentifier("/api/v1/subnets/{netuid}/basket-flows", "window"),
    ).toBe("QUERY_ENUM_SUBNETS_BY_NETUID_BASKET_FLOWS__WINDOW");
    expect(queryEnumIdentifier("/api/v1", "format")).toBe(
      "QUERY_ENUM_ROOT__FORMAT",
    );
    expect(client.QUERY_ENUM_VALIDATORS__SORT).toBe(
      client.QUERY_PARAMETER_ENUMS["/api/v1/validators"].sort,
    );
  });
});
