import assert from "node:assert/strict";
import { describe, test } from "vitest";
import {
  readEndpointCatalog,
  reconcileRollups,
} from "../scripts/smoke-live-api.ts";
import { MAX_LIMIT } from "../workers/request-params.ts";
import { CATALOG_MATCHED_ROWS_MAX } from "../src/route-limits.ts";

describe("endpoint rollup smoke reads one complete catalog snapshot", () => {
  const snapshot = `v1.${"a".repeat(64)}`;
  const total = MAX_LIMIT + 1;
  const rows = Array.from({ length: total }, (_, i) => ({
    status: i < MAX_LIMIT ? "ok" : "failed",
    kind: "docs",
    provider: "example",
  }));
  const summary = {
    endpoint_count: total,
    by_kind: { docs: total },
    by_status: { ok: MAX_LIMIT, failed: 1 },
    by_provider: { example: total },
  };
  const base = "https://api.metagraph.sh";
  function page(url: string) {
    const params = new URL(url).searchParams;
    const cursor = Number(params.get("cursor"));
    const endpoints = rows.slice(cursor, cursor + MAX_LIMIT);
    return {
      status: 200,
      body: {
        data: { endpoints, summary },
        meta: {
          pagination: {
            cursor,
            total,
            returned: endpoints.length,
            snapshot,
            next_cursor: cursor === 0 ? MAX_LIMIT : null,
          },
        },
      },
    };
  }

  test("includes the final partial page and sends the receipt back", async () => {
    const requests: string[] = [];
    const result = await readEndpointCatalog(base, async (url) => {
      const { searchParams } = new URL(url);
      assert.equal(searchParams.get("limit"), String(MAX_LIMIT));
      assert.equal(searchParams.get("fields"), "status,kind,provider");
      assert.equal(
        searchParams.get("page_snapshot"),
        requests.length ? snapshot : "start",
      );
      requests.push(searchParams.get("cursor")!);
      return page(url);
    });
    assert.deepEqual(requests, ["0", String(MAX_LIMIT)]);
    assert.deepEqual(result, { summary, endpoints: rows });
  });

  test("rejects incomplete, stalled, mixed or oversized walks", async () => {
    for (const invalid of [
      { next_cursor: null },
      { next_cursor: 0 },
      { cursor: 9 },
      { returned: 1 },
      { total: CATALOG_MATCHED_ROWS_MAX + 1 },
      { snapshot: null },
    ]) {
      await assert.rejects(
        readEndpointCatalog(base, async (url) => {
          const result = page(url);
          Object.assign(result.body.meta.pagination, invalid);
          return result;
        }),
        { name: "AssertionError" },
      );
    }
    await assert.rejects(
      readEndpointCatalog(base, async (url) => {
        const result = page(url);
        const p = result.body.meta.pagination;
        if (p.cursor) p.snapshot = `v1.${"b".repeat(64)}`;
        return result;
      }),
      /snapshot changed/,
    );
    await assert.rejects(
      readEndpointCatalog(base, async () => ({
        status: 400,
        body: {},
      })),
      /expected HTTP 200/,
    );
  });
});

// Offline unit coverage for the rollup/detail self-consistency check added for
// #4503 -- a real, once-live bug had summary.by_status silently drift from the
// endpoints[] rows in the SAME /api/v1/endpoints response (schema-valid on
// both sides, the values just didn't reconcile). The live-network assertion
// itself lives in smoke-live-api.ts's runLiveSmoke() (only runs against
// production, not in CI); this covers reconcileRollups' own logic against
// fixed, offline inputs.
describe("reconcileRollups", () => {
  const detail = [
    { status: "ok", kind: "docs" },
    { status: "ok", kind: "docs" },
    { status: "degraded", kind: "dashboard" },
  ];
  const consistentSummary = {
    by_status: { ok: 2, degraded: 1 },
    by_kind: { docs: 2, dashboard: 1 },
  };

  test("reports no mismatches when the rollup matches the detail array", () => {
    const mismatches = reconcileRollups(consistentSummary, detail, {
      by_status: "status",
      by_kind: "kind",
    });
    assert.deepEqual(mismatches, []);
  });

  test("catches a count drift (rollup says one more than the detail array has)", () => {
    const drifted = {
      ...consistentSummary,
      by_status: { ...consistentSummary.by_status, ok: 3 },
    };
    const mismatches = reconcileRollups(drifted, detail, {
      by_status: "status",
    });
    assert.equal(mismatches.length, 1);
    assert.equal(mismatches[0].rollupKey, "by_status");
    assert.deepEqual(mismatches[0].expected, { ok: 3, degraded: 1 });
    assert.deepEqual(mismatches[0].actual, { ok: 2, degraded: 1 });
  });

  test("catches a rollup key with no matching rows in the detail array", () => {
    const withPhantomKey = {
      by_status: { ...consistentSummary.by_status, unknown: 1 },
    };
    const mismatches = reconcileRollups(withPhantomKey, detail, {
      by_status: "status",
    });
    assert.equal(mismatches.length, 1);
    assert.equal(mismatches[0].rollupKey, "by_status");
  });

  test("catches a detail-array value missing from the rollup entirely", () => {
    const missingKey = { by_kind: { docs: 2 } }; // dashboard row exists in detail but not here
    const mismatches = reconcileRollups(missingKey, detail, {
      by_kind: "kind",
    });
    assert.equal(mismatches.length, 1);
    assert.equal(mismatches[0].rollupKey, "by_kind");
  });

  test("skips a rollup field the summary doesn't carry, rather than failing", () => {
    const mismatches = reconcileRollups(consistentSummary, detail, {
      by_status: "status",
      by_provider: "provider", // not present in consistentSummary
    });
    assert.deepEqual(mismatches, []);
  });

  test("ignores detail rows where the field is null/undefined instead of miscounting them", () => {
    const withGaps = [...detail, { status: null, kind: undefined }];
    const mismatches = reconcileRollups(consistentSummary, withGaps, {
      by_status: "status",
      by_kind: "kind",
    });
    assert.deepEqual(mismatches, []);
  });

  test("counts rollup keys that collide with Object prototype properties", () => {
    const mismatches = reconcileRollups(
      { by_provider: { constructor: 1, "has-own-property": 1 } },
      [{ provider: "constructor" }, { provider: "has-own-property" }],
      { by_provider: "provider" },
    );

    assert.deepEqual(mismatches, []);
  });
});
