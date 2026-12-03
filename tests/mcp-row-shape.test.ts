// The shape triage the conformance run reports as SUSPECT (scripts/mcp-row-shape.ts),
// moved with its tests from the retired opt-in smoke sweep.
import assert from "node:assert/strict";
import { describe, test } from "vitest";
import {
  findFirstRowArray,
  flagRows,
  formatFlags,
} from "../scripts/mcp-row-shape.ts";

describe("findFirstRowArray", () => {
  test("finds a nested array of objects and reports its path", () => {
    assert.deepEqual(
      findFirstRowArray({ schema_version: 1, data: { blocks: [{ a: 1 }] } }),
      { path: "data.blocks", rows: [{ a: 1 }] },
    );
  });

  test("an incidental empty array never outranks a populated row set", () => {
    // Regression for a live false positive: `[].every(...)` is true, so an
    // empty array of anything looks like an empty row set. Picking `warnings`
    // here reported EMPTY on a tool that returned a full payload.
    assert.deepEqual(
      findFirstRowArray({ warnings: [], subnets: [{ netuid: 1 }] }),
      { path: "subnets", rows: [{ netuid: 1 }] },
    );
  });

  test("a genuinely empty response still reports EMPTY", () => {
    // The non-empty preference must not become "never report EMPTY" -- with no
    // populated row set anywhere, EMPTY is the honest answer.
    assert.deepEqual(findFirstRowArray({ subnets: [], meta: { count: 0 } }), {
      path: "subnets",
      rows: [],
    });
  });

  test("ignores arrays buried below the payload depth", () => {
    // get_adapter's only arrays are schema descriptors at depth 5; treating
    // them as its row set flagged a healthy tool EMPTY. Nothing that deep is
    // even considered, so the tool correctly reports no row array.
    assert.equal(
      findFirstRowArray({
        snapshot: {
          dimensions: {
            crown: { shape: { array_fields: [], object_fields: [{ n: 1 }] } },
          },
        },
      }),
      null,
    );
  });

  test("keeps a row set at the deepest allowed level", () => {
    // `data.boards.healthiest` is a real payload path and must stay in reach --
    // the cap has to exclude metadata without cutting off real rows.
    assert.deepEqual(
      findFirstRowArray({ data: { boards: { healthiest: [{ netuid: 1 }] } } }),
      { path: "data.boards.healthiest", rows: [{ netuid: 1 }] },
    );
  });

  test("prefers the outermost row array over a nested one", () => {
    const found = findFirstRowArray({
      rows: [{ id: 1, children: [{ id: 2 }] }],
    });
    assert.equal(found?.path, "rows");
    assert.equal(found?.rows.length, 1);
  });

  test("skips arrays of scalars and descends past them", () => {
    assert.deepEqual(
      findFirstRowArray({ tags: ["a", "b"], items: [{ id: 1 }] }),
      { path: "items", rows: [{ id: 1 }] },
    );
  });

  test("descends into arrays of arrays", () => {
    assert.deepEqual(findFirstRowArray({ groups: [[{ id: 1 }]] }), {
      path: "groups[0]",
      rows: [{ id: 1 }],
    });
  });

  test("an empty array counts as a row array so EMPTY can be flagged", () => {
    // `[].every(...)` is true, which is deliberate -- an empty result set is
    // one of the three shapes worth flagging.
    assert.deepEqual(findFirstRowArray({ accounts: [] }), {
      path: "accounts",
      rows: [],
    });
  });

  test("returns null when there is no row array at all", () => {
    assert.equal(findFirstRowArray({ count: 3, nested: { ok: true } }), null);
    assert.equal(findFirstRowArray(null), null);
    assert.equal(findFirstRowArray("string"), null);
  });

  test("a bare top-level row array reports the $ path", () => {
    assert.deepEqual(findFirstRowArray([{ id: 1 }]), {
      path: "$",
      rows: [{ id: 1 }],
    });
  });
});

describe("flagRows", () => {
  test("flags an empty result set", () => {
    assert.deepEqual(flagRows([]), [{ kind: "EMPTY" }]);
  });

  test("flags a field that is null on every row", () => {
    const rows = [
      { author: null, n: 1 },
      { author: null, n: 2 },
    ];
    assert.deepEqual(flagRows(rows), [
      { kind: "ALL_NULL", fields: ["author"] },
    ]);
  });

  test("a partially populated field is not ALL_NULL", () => {
    // spec_version null on 2 of 5 is partial population, not an unfillable
    // field -- exactly the distinction that separated the two live findings.
    const rows = [
      { spec_version: null },
      { spec_version: 441 },
      { spec_version: null },
    ];
    assert.deepEqual(flagRows(rows), []);
  });

  test("treats a missing key like a null one across ragged rows", () => {
    assert.deepEqual(flagRows([{ a: 1 }, { a: 1, b: null }]), [
      { kind: "ALL_NULL", fields: ["b"] },
    ]);
  });

  test("flags a uniform field only once there are enough rows", () => {
    const four = Array.from({ length: 4 }, () => ({ netuid: 64 }));
    assert.deepEqual(flagRows(four), []);
    const five = Array.from({ length: 5 }, () => ({ netuid: 64 }));
    assert.deepEqual(flagRows(five), [{ kind: "UNIFORM", fields: ["netuid"] }]);
  });

  test("a varying field is never UNIFORM", () => {
    const rows = Array.from({ length: 5 }, (_unused, i) => ({ netuid: i }));
    assert.deepEqual(flagRows(rows), []);
  });

  test("compares by value, so equal objects are uniform and unequal are not", () => {
    const same = Array.from({ length: 5 }, () => ({ meta: { tier: "d1" } }));
    assert.deepEqual(flagRows(same), [{ kind: "UNIFORM", fields: ["meta"] }]);
    const differing = Array.from({ length: 5 }, (_unused, i) => ({
      meta: { tier: `d${i}` },
    }));
    assert.deepEqual(flagRows(differing), []);
  });

  test("an all-null field is reported once as ALL_NULL, not also as UNIFORM", () => {
    const rows = Array.from({ length: 5 }, () => ({ flow: null, netuid: 64 }));
    assert.deepEqual(flagRows(rows), [
      { kind: "ALL_NULL", fields: ["flow"] },
      { kind: "UNIFORM", fields: ["netuid"] },
    ]);
  });
});

describe("formatFlags", () => {
  test("renders each flag kind for the triage line", () => {
    assert.equal(formatFlags([{ kind: "EMPTY" }]), "EMPTY");
    assert.equal(
      formatFlags([
        { kind: "ALL_NULL", fields: ["net_flow_7d", "net_flow_30d"] },
        { kind: "UNIFORM", fields: ["netuid"] },
      ]),
      "ALL_NULL(net_flow_7d,net_flow_30d) UNIFORM(netuid)",
    );
    assert.equal(formatFlags([]), "");
  });
});
