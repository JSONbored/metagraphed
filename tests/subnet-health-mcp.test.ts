import assert from "node:assert/strict";
import { describe, test, vi } from "vitest";
import { Ajv2020 } from "ajv/dist/2020.js";
import * as listQuery from "../workers/list-query.ts";
import {
  LIST_SUBNET_HEALTH_INSTRUCTIONS,
  LIST_SUBNET_HEALTH_MCP_TOOL,
  LIST_SUBNET_HEALTH_OUTPUT_SCHEMA,
  loadSubnetHealthList,
  subnetHealthMcpError,
  subnetHealthQueryUrl,
} from "../src/subnet-health-mcp.ts";
import type { Row } from "./row-type.ts";

import { MCP_INSTRUCTIONS, MCP_TOOLS } from "../src/mcp-server.ts";

const NETUID = 7;

// The live operational snapshot the loader overlays (KV health:current or the
// Postgres tier): every subnet's rows in one list, as the prober writes it.
const LIVE = {
  last_run_at: "2026-07-01T00:00:00.000Z",
  surfaces: [
    {
      surface_id: "allways-api",
      url: "https://allways-api.example/",
      netuid: NETUID,
      kind: "subnet-api",
      provider: "allways",
      status: "ok",
      classification: "live",
    },
    {
      surface_id: "allways-openapi",
      url: "https://allways-openapi.example/",
      netuid: NETUID,
      kind: "openapi",
      provider: "allways",
      status: "failed",
      classification: "dead",
    },
    {
      surface_id: "other-subnet-api",
      url: "https://other-subnet-api.example/",
      netuid: NETUID + 1,
      kind: "subnet-api",
      provider: "other",
      status: "ok",
      classification: "live",
    },
  ],
};

describe("subnet-health-mcp", () => {
  test("subnetHealthMcpError is shaped for MCP toolError handling", () => {
    const err = subnetHealthMcpError("invalid_params", "bad status");
    assert.equal(err.code, "invalid_params");
    assert.equal(err.toolError, true);
  });

  test("subnetHealthQueryUrl validates filters and cursor", () => {
    const url = subnetHealthQueryUrl({
      netuid: NETUID,
      kind: "subnet-api",
      provider: "allways",
      status: "ok",
      classification: "live",
      sort: "status",
      order: "asc",
      limit: 10,
      cursor: 5,
    });
    assert.equal(url.searchParams.get("kind"), "subnet-api");
    assert.equal(url.searchParams.get("provider"), "allways");
    assert.equal(url.searchParams.get("status"), "ok");
    assert.equal(url.searchParams.get("classification"), "live");
    assert.equal(url.searchParams.get("sort"), "status");
    assert.equal(url.searchParams.get("order"), "asc");
    assert.equal(url.searchParams.get("limit"), "10");
    assert.equal(url.searchParams.get("cursor"), "5");
  });

  test("subnetHealthQueryUrl rejects missing netuid", () => {
    assert.throws(
      () => subnetHealthQueryUrl({}),
      (err: Row) => err.code === "invalid_params",
    );
  });

  test("subnetHealthQueryUrl rejects invalid kind", () => {
    assert.throws(
      () => subnetHealthQueryUrl({ netuid: NETUID, kind: "bogus" }),
      (err: Row) => err.code === "invalid_params",
    );
  });

  test("subnetHealthQueryUrl rejects invalid status and classification", () => {
    assert.throws(
      () => subnetHealthQueryUrl({ netuid: NETUID, status: "bogus" }),
      (err: Row) => err.code === "invalid_params",
    );
    assert.throws(
      () => subnetHealthQueryUrl({ netuid: NETUID, classification: "bogus" }),
      (err: Row) => err.code === "invalid_params",
    );
  });

  test("subnetHealthQueryUrl rejects empty provider and invalid sort", () => {
    assert.throws(
      () => subnetHealthQueryUrl({ netuid: NETUID, provider: "   " }),
      (err: Row) => err.code === "invalid_params",
    );
    assert.throws(
      () => subnetHealthQueryUrl({ netuid: NETUID, sort: "not_a_column" }),
      (err: Row) => err.code === "invalid_params",
    );
  });

  test("subnetHealthQueryUrl rejects non-string provider and invalid order", () => {
    assert.throws(
      () => subnetHealthQueryUrl({ netuid: NETUID, provider: 42 }),
      (err: Row) => err.code === "invalid_params",
    );
    assert.throws(
      () => subnetHealthQueryUrl({ netuid: NETUID, order: "sideways" }),
      (err: Row) => err.code === "invalid_params",
    );
  });

  test("subnetHealthQueryUrl clamps a non-numeric limit to the default", () => {
    const url = subnetHealthQueryUrl({ netuid: NETUID, limit: "lots" });
    assert.equal(url.searchParams.get("limit"), "50");
  });

  test("subnetHealthQueryUrl clamps a sub-minimum numeric limit to the default", () => {
    const url = subnetHealthQueryUrl({ netuid: NETUID, limit: 0 });
    assert.equal(url.searchParams.get("limit"), "50");
  });

  test("subnetHealthQueryUrl rejects a fractional netuid", () => {
    assert.throws(
      () => subnetHealthQueryUrl({ netuid: 1.5 }),
      (err: Row) => err.code === "invalid_params",
    );
  });

  test("subnetHealthQueryUrl rejects a fractional cursor", () => {
    assert.throws(
      () => subnetHealthQueryUrl({ netuid: NETUID, cursor: 1.5 }),
      (err: Row) => err.code === "invalid_params",
    );
  });

  test("subnetHealthQueryUrl rejects negative cursor", () => {
    assert.throws(
      () => subnetHealthQueryUrl({ netuid: NETUID, cursor: -1 }),
      (err: Row) => err.code === "invalid_params",
    );
  });

  test("subnetHealthQueryUrl clamps limit above the MCP maximum", () => {
    const url = subnetHealthQueryUrl({ netuid: NETUID, limit: 500 });
    assert.equal(url.searchParams.get("limit"), "100");
  });

  test("loadSubnetHealthList returns filtered rows with pagination meta", async () => {
    const out = await loadSubnetHealthList(LIVE, {
      netuid: NETUID,
      status: "ok",
    });
    assert.equal(out.returned, 1);
    assert.equal(out.surfaces[0].status, "ok");
    assert.equal(out.surfaces[0].surface_id, "allways-api");
    assert.equal(out.netuid, NETUID);
  });

  test("loadSubnetHealthList serves only the asked subnet's live rows", async () => {
    const out = await loadSubnetHealthList(LIVE, { netuid: NETUID });
    assert.equal(out.total, 2);
    assert.deepEqual(out.surfaces.map((row) => row.surface_id).sort(), [
      "allways-api",
      "allways-openapi",
    ]);
  });

  test("loadSubnetHealthList filters by classification", async () => {
    const out = await loadSubnetHealthList(LIVE, {
      netuid: NETUID,
      classification: "dead",
    });
    assert.equal(out.returned, 1);
    assert.equal(out.surfaces[0].classification, "dead");
  });

  test("loadSubnetHealthList sorts and pages the collection", async () => {
    const out = await loadSubnetHealthList(LIVE, {
      netuid: NETUID,
      sort: "status",
      order: "desc",
      limit: 1,
    });
    assert.equal(out.returned, 1);
    assert.equal(out.total, 2);
    assert.equal(out.next_cursor, 1);
  });

  // The defect this replaced: the loader read a retired per-subnet artifact
  // and answered `not_found` for every subnet. A subnet with no live rows,
  // or no live snapshot at all, is an empty list, as the REST route serves.
  for (const [label, live] of [
    ["no live snapshot", null],
    ["a snapshot without the subnet", { surfaces: LIVE.surfaces.slice(2) }],
    ["a snapshot whose surfaces are not a list", { surfaces: null }],
  ] as const) {
    test(`loadSubnetHealthList serves an empty list for ${label}`, async () => {
      const out = await loadSubnetHealthList(live, { netuid: NETUID });
      assert.deepEqual(out.surfaces, []);
      assert.equal(out.total, 0);
      assert.equal(out.netuid, NETUID);
      assert.equal(out.generated_at, null);
    });
  }

  test("loadSubnetHealthList checks its filters with no live snapshot", async () => {
    await assert.rejects(
      () => loadSubnetHealthList(null, { netuid: NETUID, status: "bogus" }),
      (err: Row) => err.code === "invalid_params",
    );
  });

  test("loadSubnetHealthList rejects an invalid list-query transform", async () => {
    const spy = vi.spyOn(listQuery, "applyQueryFilters").mockReturnValue({
      error: { message: "bad filter" },
    } as unknown as ReturnType<typeof listQuery.applyQueryFilters>);
    try {
      await assert.rejects(
        () => loadSubnetHealthList(LIVE, { netuid: NETUID }),
        (err: Row) => err.code === "invalid_params",
      );
    } finally {
      spy.mockRestore();
    }
  });

  test("loadSubnetHealthList falls back when pagination meta is absent", async () => {
    const spy = vi.spyOn(listQuery, "applyQueryFilters").mockReturnValue({
      data: { surfaces: [{ netuid: 9 }, { netuid: 9 }] },
      meta: {},
    } as unknown as ReturnType<typeof listQuery.applyQueryFilters>);
    try {
      const out = await loadSubnetHealthList(LIVE, { netuid: NETUID });
      assert.equal(out.total, 2);
      assert.equal(out.returned, 2);
      assert.equal(out.limit, 2);
      assert.equal(out.cursor, 0);
      assert.equal(out.next_cursor, null);
      assert.equal(out.sort, null);
      assert.equal(out.order, null);
    } finally {
      spy.mockRestore();
    }
  });

  test("loadSubnetHealthList treats a non-array surfaces key as empty", async () => {
    const spy = vi.spyOn(listQuery, "applyQueryFilters").mockReturnValue({
      data: { surfaces: null },
      meta: {},
    } as unknown as ReturnType<typeof listQuery.applyQueryFilters>);
    try {
      const out = await loadSubnetHealthList(LIVE, { netuid: NETUID });
      assert.deepEqual(out.surfaces, []);
      assert.equal(out.total, 0);
      assert.equal(out.netuid, NETUID);
    } finally {
      spy.mockRestore();
    }
  });

  test("loadSubnetHealthList rejects missing netuid", async () => {
    await assert.rejects(
      () => loadSubnetHealthList(LIVE, {}),
      (err: Row) => err.code === "invalid_params",
    );
  });

  test("MCP tool metadata and outputSchema compile", () => {
    assert.equal(LIST_SUBNET_HEALTH_MCP_TOOL.name, "list_subnet_health");
    assert.match(LIST_SUBNET_HEALTH_INSTRUCTIONS, /list_subnet_health/);
    assert.ok(
      new Ajv2020({ strict: false }).compile(LIST_SUBNET_HEALTH_OUTPUT_SCHEMA),
    );
  });

  test("MCP server exports wire list_subnet_health", () => {
    assert.match(MCP_INSTRUCTIONS, /list_subnet_health/);
    const tool = MCP_TOOLS.find((t: Row) => t.name === "list_subnet_health");
    assert.ok(tool);
    assert.equal(tool.title, "List one subnet's per-surface health");
  });
});
