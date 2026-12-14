import assert from "node:assert/strict";
import { describe, test } from "vitest";
import { buildSchema, parse, validate } from "graphql";
import { SDL } from "../generated/graphql/schema.ts";
import {
  projectionIssue,
  sharedEconomicsBlock,
  SUBNET_PROJECTIONS,
} from "../scripts/lib/subnet-projections.ts";

describe("subnet detail and discovery comparisons", () => {
  test("the selections compile and the search terms match", () => {
    const schema = buildSchema(SDL);
    for (const { query } of Object.values(SUBNET_PROJECTIONS)) {
      if (query) assert.deepEqual(validate(schema, parse(query)), []);
    }
    const search = SUBNET_PROJECTIONS.search_subnets;
    const term = new URLSearchParams(search.search).get("q");
    assert.ok(term);
    assert.equal(search.args({})?.q, term);
    assert.ok(search.query?.includes(JSON.stringify(term)));
  });

  test("ranked matches must exist in both catalogs in any order", () => {
    const first = {
      netuid: 7,
      slug: "seven",
      name: "Seven",
      callable_count: 2,
      service_kinds: ["api"],
    };
    const other = { ...first, netuid: 8, slug: "eight" };
    const rest = { subnets: [first, other] };
    const graphql = { subnets: [other, first] };
    const mcp = { count: 1, results: [first] };
    for (const tool of ["find_subnet_for_task", "find_subnets_by_capability"]) {
      const args = SUBNET_PROJECTIONS[tool].args({})!;
      assert.ok(args.task || args.capability);
      assert.equal(projectionIssue(tool, args, rest, mcp, graphql), null);
      assert.ok(projectionIssue(tool, args, rest, mcp, {}));
      const changed = { subnets: [{ ...first, callable_count: 1 }] };
      assert.ok(projectionIssue(tool, args, changed, mcp, graphql));
      const empty = { count: 0, results: [] };
      assert.ok(projectionIssue(tool, args, rest, empty, graphql));
      const duplicate = { count: 2, results: [first, first] };
      assert.ok(projectionIssue(tool, args, rest, duplicate, graphql));
    }
  });

  test("subnet search compares identities, including the title", () => {
    const row = { netuid: 64, slug: "sn-64", title: "Chutes" };
    const index = { documents: [row] };
    const mcp = { count: 1, results: [row] };
    const tool = "search_subnets";
    assert.equal(projectionIssue(tool, {}, index, mcp, index), null);
    const changed = { documents: [{ ...row, title: "wrong" }] };
    assert.ok(projectionIssue(tool, {}, index, mcp, changed));
  });

  test("schema detail needs a captured ID, document and matching hash", () => {
    const tool = "get_api_schema";
    const { args } = SUBNET_PROJECTIONS[tool];
    const missing = { status: "not-captured", surface_id: "missing" };
    assert.equal(args({ schemas: [missing] }), null);
    const snapshot = {
      status: "captured",
      surface_id: "captured",
      netuid: 7,
      hash: "published",
      previous_hash: "old",
      drift_status: "changed",
      observed_at: "2026-12-13T20:34:59Z",
    };
    const row = { ...snapshot, snapshot };
    const index = { schemas: [missing, row] };
    const subject = args(index)!;
    assert.deepEqual(subject, { surface_id: row.surface_id });
    const detail = { ...snapshot, document: { paths: {} } };
    assert.equal(projectionIssue(tool, subject, index, detail, index), null);
    assert.ok(projectionIssue(tool, subject, index, row, index));
    const changed = { ...detail, hash: "different" };
    assert.ok(projectionIssue(tool, subject, index, changed, index));
    const later = {
      ...detail,
      observed_at: "2026-12-13T22:55:00Z",
      previous_hash: detail.hash,
      drift_status: "unchanged",
    };
    assert.equal(projectionIssue(tool, subject, index, later, index), null);
    for (const broken of [
      { ...later, previous_hash: "unrelated" },
      { ...later, drift_status: "changed" },
      { ...later, observed_at: detail.observed_at },
      { ...later, observed_at: "2026-12-12T20:34:59Z" },
      { ...later, observed_at: null },
    ]) {
      assert.ok(projectionIssue(tool, subject, index, broken, index));
    }
  });

  test("one economics block and matching runtime and pool prices", () => {
    const tool = "get_subnet_economics";
    const args = SUBNET_PROJECTIONS[tool].args({})!;
    const row = {
      ...args,
      block: 123,
      alpha_price_tao: 0.1,
      spot_price_tao: 0.2,
      moving_price_pinned: 0.3,
      emission_share: 0.02,
      miner_count: 2,
      validator_count: 1,
    };
    const index = { subnets: [row] };
    const detail = { ...args, economics: row };
    assert.ok(sharedEconomicsBlock([index, detail, index]));
    const next = { subnets: [{ ...row, block: 124 }] };
    assert.ok(!sharedEconomicsBlock([index, detail, next]));
    assert.ok(!sharedEconomicsBlock([{}, {}, {}]));
    assert.equal(projectionIssue(tool, args, index, detail, index), null);
    const wrong = { subnets: [{ ...row, spot_price_tao: 0.1 }] };
    assert.ok(projectionIssue(tool, args, index, detail, wrong));
    assert.ok(projectionIssue(tool, args, index, {}, index));
  });
});
