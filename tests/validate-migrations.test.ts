// Tests for scripts/validate-migrations.ts's sequence rule.
//
// The rule validates the filenames in migrations/postgres. The current tree
// has one documented gap at 0023.

import { describe, expect, it } from "vitest";
import { migrationSequenceErrors } from "../scripts/validate-migrations.ts";

describe("sequencing", () => {
  it("accepts consecutive prefixes", () => {
    expect(
      migrationSequenceErrors(["0001_a.sql", "0002_b.sql", "0003_c.sql"]),
    ).toEqual([]);
  });

  it("still rejects a gap", () => {
    const errors = migrationSequenceErrors(["0001_a.sql", "0003_b.sql"]);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("expected 0002");
  });

  it("still rejects a duplicate prefix", () => {
    // The original bug: 0007_neurons and 0007_latency_percentiles shipped
    // together and desynced name-keyed migration tracking.
    const errors = migrationSequenceErrors(["0001_a.sql", "0001_b.sql"]);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("duplicate migration prefix 0001");
  });

  it("is order-independent — the caller's listing order cannot change the verdict", () => {
    expect(migrationSequenceErrors(["0046_b.sql", "0045_a.sql"])).toEqual([]);
  });

  it("rejects a malformed name", () => {
    const errors = migrationSequenceErrors(["not-a-migration.sql"]);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("NNNN_snake_case.sql");
  });

  it("passes on an empty directory", () => {
    expect(migrationSequenceErrors([])).toEqual([]);
  });
});

describe("known gaps", () => {
  const allowed = new Set([23]);
  it("tolerates a documented gap exactly once and nowhere else", () => {
    // The postgres tree's real shape: ...0022, (no 0023), 0024...
    expect(
      migrationSequenceErrors(
        ["0022_a.sql", "0024_b.sql", "0025_c.sql"],
        allowed,
      ),
    ).toEqual([]);
    // The allowance is per-number, not a license for other gaps.
    expect(
      migrationSequenceErrors(
        ["0022_a.sql", "0024_b.sql", "0026_c.sql"],
        allowed,
      ).join("\n"),
    ).toMatch(/expected 0025 but found 0026/);
    // Without the allowance the original rule is untouched.
    expect(
      migrationSequenceErrors(["0022_a.sql", "0024_b.sql"]).join("\n"),
    ).toMatch(/expected 0023 but found 0024/);
    // A file that FILLS a declared gap is still accepted (the allowance only
    // forgives absence, it does not forbid presence).
    expect(
      migrationSequenceErrors(
        ["0022_a.sql", "0023_x.sql", "0024_b.sql"],
        allowed,
      ),
    ).toEqual([]);
  });
});
