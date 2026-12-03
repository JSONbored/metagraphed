// GET /api/v1/surfaces/{id}/verify for a surface the public registry lists but
// the operational catalog does not.
//
// Measured live 2026-12-03: `bittensor-networks-docs`, listed by
// GET /api/v1/surfaces, answered 404 "No catalogued surface" on verify, and 400
// of the 500 listed surfaces did the same. The verifier probes only the
// operational catalog, which is right; saying the id does not exist is not.
// The MCP tool had the same distinction coded, and it never fired, because it
// looked a registry row up by the catalog's field names.

import assert from "node:assert/strict";
import { describe, test } from "vitest";
import { handleSurfaceVerify } from "../workers/request-handlers/rpc-proxy.ts";
import { findRegistrySurface } from "../src/surface-verify.ts";

type Row = Record<string, unknown>;

const req = (path: string, init?: RequestInit) =>
  new Request(`https://api.metagraph.sh${path}`, init);

/** The registry's own row shape: `id` and `key` (scripts/lib.ts flattenSurfaces). */
const REGISTRY = {
  surfaces: [
    {
      id: "bittensor-networks-docs",
      key: "srf-docs000000000",
      kind: "docs",
      url: "https://docs.bittensor.com",
    },
    {
      id: "sn-45-health",
      key: "srf-uncat00000000",
      kind: "subnet-api",
      url: "https://sn45.example/health",
    },
    { id: "sn-99-bare", key: "srf-bare000000000" },
  ],
};

function verifyEnv({
  registry = REGISTRY as unknown,
  aliases = null as Row | null,
}: { registry?: unknown; aliases?: Row | null } = {}): Env {
  return {
    ASSETS: {
      async fetch(request: Request) {
        const path = new URL(request.url).pathname;
        if (path === "/metagraph/operational-surfaces.json")
          return Response.json({ surfaces: [] });
        if (path === "/metagraph/surfaces.json") {
          if (registry === undefined)
            return new Response("nope", { status: 404 });
          return Response.json(registry);
        }
        if (aliases) return Response.json(aliases);
        return new Response("nope", { status: 404 });
      },
    },
  } as unknown as Env;
}

async function verify(id: string, env: Env = verifyEnv()) {
  let fetched = false;
  const original = globalThis.fetch;
  globalThis.fetch = async () => {
    fetched = true;
    return new Response("{}", { status: 200 });
  };
  try {
    const res = await handleSurfaceVerify(
      req(`/api/v1/surfaces/${id}/verify`, {
        headers: { "cf-connecting-ip": "203.0.113.10" },
      }),
      env,
      id,
    );
    return {
      status: res.status,
      body: (await res.json()) as Row,
      fetched,
    };
  } finally {
    globalThis.fetch = original;
  }
}

const errorOf = (body: Row) => body.error as Row;

describe("verify on a registry surface outside the operational catalog", () => {
  test("a docs surface is a 422 naming its kind and link, and nothing is probed", async () => {
    const { status, body, fetched } = await verify("bittensor-networks-docs");
    assert.equal(status, 422);
    assert.equal(errorOf(body).code, "surface_not_verifiable");
    assert.match(String(errorOf(body).message), /a docs surface/);
    assert.match(
      String(errorOf(body).message),
      /https:\/\/docs\.bittensor\.com/,
    );
    assert.deepEqual(
      [
        (body.meta as Row).surface_id,
        (body.meta as Row).kind,
        (body.meta as Row).url,
      ],
      ["bittensor-networks-docs", "docs", "https://docs.bittensor.com"],
    );
    assert.equal(fetched, false);
  });

  test("its stable key resolves the same row", async () => {
    const { status, body } = await verify("srf-docs000000000");
    assert.equal(status, 422);
    assert.match(String(errorOf(body).message), /a docs surface/);
  });

  test("a callable kind missing from the catalog says it is a catalog gap, not an uncallable kind", async () => {
    const { status, body } = await verify("sn-45-health");
    assert.equal(status, 422);
    assert.match(
      String(errorOf(body).message),
      /callable kind, but it is not in the operational catalog/,
    );
  });

  test("a row with no kind and no url still answers, without a link", async () => {
    const { status, body } = await verify("sn-99-bare");
    assert.equal(status, 422);
    const message = String(errorOf(body).message);
    assert.match(message, /no callable kind/);
    assert.doesNotMatch(message, /It is a link/);
    assert.equal((body.meta as Row).kind, null);
  });

  test("a retired id the alias map points at a registry row resolves it", async () => {
    const env = verifyEnv({
      aliases: {
        aliases: [
          {
            deprecated_id: "old-docs-id",
            surface_key: "srf-docs000000000",
            current_id: "bittensor-networks-docs",
          },
        ],
      },
    });
    const { status } = await verify("old-docs-id", env);
    assert.equal(status, 422);
  });

  test("an id in neither artifact stays a 404", async () => {
    const { status, body } = await verify("zzz-not-real");
    assert.equal(status, 404);
    assert.equal(errorOf(body).code, "surface_not_found");
  });

  test("an unreadable or malformed registry is a 404, never a 500", async () => {
    for (const registry of [undefined, { surfaces: "nope" }, []]) {
      const { status, body } = await verify(
        "bittensor-networks-docs",
        verifyEnv({ registry }),
      );
      assert.equal(status, 404);
      assert.equal(errorOf(body).code, "surface_not_found");
    }
  });
});

describe("findRegistrySurface", () => {
  test("matches the registry's id and key, never the catalog's field names", () => {
    const rows = REGISTRY.surfaces;
    assert.equal(
      findRegistrySurface(rows, "sn-45-health")?.key,
      "srf-uncat00000000",
    );
    assert.equal(
      findRegistrySurface(rows, "srf-uncat00000000")?.id,
      "sn-45-health",
    );
    assert.equal(
      findRegistrySurface(
        [{ surface_id: "catalog-shaped", surface_key: "srf-x" }],
        "catalog-shaped",
      ),
      null,
    );
  });

  test("declines anything that is not a list or not a string id", () => {
    assert.equal(findRegistrySurface(null, "sn-45-health"), null);
    assert.equal(findRegistrySurface({}, "sn-45-health"), null);
    assert.equal(findRegistrySurface(REGISTRY.surfaces, 45), null);
    assert.equal(findRegistrySurface(REGISTRY.surfaces, "absent"), null);
  });
});
