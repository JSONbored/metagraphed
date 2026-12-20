import assert from "node:assert/strict";
import { describe, test } from "vitest";
import { buildSchema, parse, validate } from "graphql";
import { SDL } from "../generated/graphql/schema.ts";
import {
  catalogIndex,
  catalogRead,
  compareDirectory,
  compareRegistrations,
  compareSurfaceHistory,
  compareTimeline,
  compareTurnoverPages,
  subnetPageQuery,
  surfaceHistoryQuery,
  turnoverPageQuery,
} from "../scripts/lib/finney-catalog.ts";
import {
  CHAIN_TURNOVER_LIMIT_MAX,
  SURFACE_HISTORY_LIMIT_MAX,
} from "../src/route-limits.ts";

const root = {
  netuid: 0,
  registered_at_block: 0,
  slug: "root",
  name: "root",
  status: "active",
  subnet_type: "root",
  integration_readiness: 12,
  surface_count: 7,
};
const other = {
  ...root,
  netuid: 7,
  slug: "sn-7",
  name: "Tensorader",
  registered_at_block: 7_200,
};
const index = catalogIndex({ subnets: [root, other] });

describe("the complete turnover ranking", () => {
  // One full page at the route's ceiling and a short one after it.
  const total = CHAIN_TURNOVER_LIMIT_MAX + 39;
  const rows = Array.from({ length: total }, (_, netuid) => ({
    netuid,
    validators_entered: netuid < 3 ? 1 : 0,
    validators_exited: 0,
  }));
  const page = (offset: number, limit: number) => ({
    subnet_count: rows.length,
    covered_days: 12,
    subnets: rows.slice(offset, offset + limit),
  });
  const defaults = Array.from({ length: 3 }, () => page(0, 20));

  test("reads all ordered pages, the default and the empty final page", async () => {
    const schema = buildSchema(SDL);
    const offsets: number[] = [];
    assert.deepEqual(validate(schema, parse(turnoverPageQuery())), []);
    const n = await compareTurnoverPages(defaults, async (offset, limit) => {
      offsets.push(offset);
      assert.deepEqual(validate(schema, parse(turnoverPageQuery(offset))), []);
      return Array.from({ length: 3 }, () => page(offset, limit));
    });
    assert.equal(n, total);
    assert.deepEqual(offsets, [0, CHAIN_TURNOVER_LIMIT_MAX, total]);
  });

  test("rejects duplicated, reordered, divergent or remeasured pages", async () => {
    for (const defect of ["duplicate", "order", "mcp", "rollup"]) {
      await assert.rejects(
        compareTurnoverPages(defaults, async (offset, limit) => {
          const result = page(offset, limit);
          if (offset > 0) {
            if (defect === "duplicate") result.subnets[0] = rows[99]!;
            if (defect === "order") result.subnets.reverse();
            if (defect === "mcp") return [result, {}, result];
            if (defect === "rollup") result.covered_days++;
          }
          return [result, result, result];
        }),
        /repeated subnet|order|MCP page|Rollup changed/,
      );
    }
  });
});

describe("the whole Finney directory", () => {
  test("detects a stale set even when all readers agree on it", () => {
    const registered = new Map([[7, "0x201c000000000000"]]);
    compareRegistrations(index, [0, 7], registered);
    assert.throws(
      () => compareRegistrations(index, [0, 7, 139], registered),
      /Missing active registration SN139/,
    );
    assert.throws(
      () => compareRegistrations(index, [0], registered),
      /Unexpected directory registration SN7/,
    );
    assert.throws(
      () => compareRegistrations(index, [0, 7], new Map()),
      /Invalid NetworkRegisteredAt SN7/,
    );
    registered.set(7, "0x211c000000000000");
    assert.throws(
      () => compareRegistrations(index, [0, 7], registered),
      /Stale registration SN7/,
    );
  });

  test("one missing answer can recover, two are reported", async () => {
    const pauses: number[] = [];
    const pause = async (ms: number) => pauses.push(ms);
    const replies = [null, root];
    const read = async () => replies.shift() ?? null;
    assert.equal(await catalogRead("SN0", read, pause), root);
    assert.deepEqual(pauses, [60_000]);
    await assert.rejects(catalogRead("SN0", read, pause), /SN0 declined twice/);
    assert.deepEqual(pauses, [60_000, 60_000]);
  });

  test("each surface follows its own cursor and returns the same records", async () => {
    const schema = buildSchema(SDL);
    assert.deepEqual(validate(schema, parse(subnetPageQuery(null))), []);
    assert.deepEqual(validate(schema, parse(subnetPageQuery("0"))), []);
    const graphql = await compareDirectory(index, "graphql", async (cursor) => {
      if (cursor === null) return { total: 2, items: [root], next_cursor: "0" };
      assert.equal(cursor, "0");
      return { total: 2, items: [other], next_cursor: null };
    });
    const mcp = await compareDirectory(index, "mcp", async (cursor) => {
      const { name, ...row } = cursor === null ? root : other;
      return {
        total: 2,
        returned: 1,
        subnets: [{ ...row, title: name }],
        next_cursor: cursor === null ? 1 : null,
      };
    });
    assert.equal(graphql, 2);
    assert.equal(mcp, 2);
  });

  test("empty, repeated and missing records cannot pass a matching total", async () => {
    assert.throws(() => catalogIndex({ subnets: [] }), /Empty REST/);
    assert.throws(() => catalogIndex({ subnets: [root, root] }), /Duplicate/);
    const page = { total: 2, next_cursor: null };
    await assert.rejects(
      compareDirectory(index, "graphql", async () => null),
      /declined/,
    );
    await assert.rejects(
      compareDirectory(index, "graphql", async () => ({
        ...page,
        items: [root],
      })),
      /incomplete/,
    );
    await assert.rejects(
      compareDirectory(index, "graphql", async () => ({
        ...page,
        items: [root, root],
      })),
      /duplicate SN0/,
    );
    await assert.rejects(
      compareDirectory(index, "graphql", async (cursor) => ({
        total: 2,
        items: [cursor === null ? root : other],
        next_cursor: "0",
      })),
      /repeated cursor/,
    );
    await assert.rejects(
      compareDirectory(index, "mcp", async () => ({
        ...page,
        returned: 1,
        subnets: [{ ...other, title: other.name, surface_count: 0 }],
      })),
      /SN7 surface_count/,
    );
  });
});

describe("the public surface audit trail", () => {
  const recorded_at = "2026-12-14T17:35:36.364Z";
  const change = { action: "delete", surface_id: "old", recorded_at };
  const trail = {
    netuid: 35,
    limit: SURFACE_HISTORY_LIMIT_MAX,
    change_count: 2,
    surface_count: 2,
    latest_change_at: recorded_at,
    changes: [{ ...change, action: "insert", surface_id: "new" }, change],
  };

  test("the complete query handles tied timestamps", () => {
    const query = surfaceHistoryQuery(35);
    assert.deepEqual(validate(buildSchema(SDL), parse(query)), []);
    assert.match(query, /netuid: 35/);
    assert.equal(compareSurfaceHistory(35, trail, trail, trail), 2);
  });

  test("empty or reordered histories and changed actions cannot pass", () => {
    const compare = (row: typeof trail) =>
      compareSurfaceHistory(35, row, row, row);
    assert.throws(() => compare({ ...trail, changes: [] }), /SN35.*empty/);
    assert.throws(() => compare({ ...trail, change_count: 1 }), /SN35.*count/);
    const reversed = { ...trail, changes: [...trail.changes].reverse() };
    assert.throws(
      () => compareSurfaceHistory(35, trail, reversed, trail),
      /SN35.*GraphQL/,
    );
    const edited = { ...trail, changes: [change, change] };
    assert.throws(
      () => compareSurfaceHistory(35, trail, trail, edited),
      /SN35.*MCP/,
    );
    const later = { ...change, recorded_at: "2026-12-15T00:00:00Z" };
    assert.throws(
      () => compare({ ...trail, changes: [change, later] }),
      /SN35.*order/,
    );
  });
});

describe("an exact timeline", () => {
  const timeline = {
    netuid: 7,
    walked: true,
    complete_from: 0,
    exact_from: 0,
    entry_count: 2,
    entries: [{ block_number: 2627691 }, { block_number: 9568319 }],
  };

  const graphql = {
    ...timeline,
    entries: timeline.entries.map((entry) => ({
      ...entry,
      first_observed_block: null,
      event_index: null,
      event_method: null,
    })),
  };

  test("capture time can advance independently of the changes", () => {
    const later = { ...timeline, observed_block: 9717915 };
    assert.equal(compareTimeline(7, timeline, graphql, later), 2);
  });

  test("a sampled, incomplete or reordered answer fails with its netuid", () => {
    const sampled = { ...timeline, exact_from: null };
    const short = { ...timeline, entries: [] };
    const reversed = { ...timeline, entries: [...timeline.entries].reverse() };
    const compare = (other: typeof timeline | null) =>
      compareTimeline(7, timeline, graphql, other);
    assert.throws(
      () => compareTimeline(7, sampled, graphql, sampled),
      /SN7 exact/,
    );
    assert.throws(
      () => compareTimeline(7, timeline, null, timeline),
      /GraphQL/,
    );
    assert.throws(
      () => compareTimeline(7, timeline, reversed, timeline),
      /GraphQL event/,
    );
    assert.throws(() => compare(null), /SN7.*MCP/);
    assert.throws(() => compare(short), /SN7.*length/);
    assert.throws(() => compare(reversed), /SN7.*payload/);
  });
});
