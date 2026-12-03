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

/** An R2 object holding `value`, as the archive binding returns one. */
function r2Object(value: unknown) {
  const text = JSON.stringify(value);
  return {
    json: async () => JSON.parse(text),
    text: async () => text,
    arrayBuffer: async () => new TextEncoder().encode(text).buffer,
    body: new Response(text).body,
    httpEtag: '"test"',
    etag: "test",
    uploaded: new Date(0),
    size: text.length,
  };
}

// The operational catalog is a committed asset; the registry and the alias
// map are R2-only artifacts (src/artifact-storage.ts), so each is served from
// the binding production reads it from.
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
        return new Response("nope", { status: 404 });
      },
    },
    METAGRAPH_R2_LATEST_PREFIX: "latest/",
    METAGRAPH_ARCHIVE: {
      async get(key: string) {
        if (key.endsWith("/surface-aliases.json"))
          return aliases ? r2Object(aliases) : null;
        if (
          key.endsWith("/surfaces.json") &&
          !key.endsWith("operational-surfaces.json")
        )
          return registry === null ? null : r2Object(registry);
        return null;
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

  test("a registry object whose body cannot be read is a 404, never a 500", async () => {
    const env = verifyEnv();
    (env as unknown as Row).METAGRAPH_ARCHIVE = {
      async get(key: string) {
        if (!key.endsWith("/surfaces.json")) return null;
        return {
          ...r2Object({}),
          json: async () => {
            throw new SyntaxError("truncated object");
          },
        };
      },
    };
    const { status, body, fetched } = await verify(
      "bittensor-networks-docs",
      env,
    );
    assert.equal(status, 404);
    assert.equal(errorOf(body).code, "surface_not_found");
    assert.equal(fetched, false);
  });

  test("an id in neither artifact stays a 404", async () => {
    const { status, body } = await verify("zzz-not-real");
    assert.equal(status, 404);
    assert.equal(errorOf(body).code, "surface_not_found");
  });

  test("an unreadable or malformed registry is a 404, never a 500", async () => {
    // null is an absent object: undefined would take the default registry.
    for (const registry of [null, { surfaces: "nope" }, []]) {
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
  test("a null row in the registry is skipped, not dereferenced", () => {
    const rows = [null, ...REGISTRY.surfaces];
    assert.equal(
      findRegistrySurface(rows, "sn-99-bare")?.key,
      "srf-bare000000000",
    );
    assert.equal(
      findRegistrySurface(rows, "old-id", {
        aliases: [{ deprecated_id: "old-id", current_id: "sn-99-bare" }],
      })?.key,
      "srf-bare000000000",
    );
  });

  test("an alias with only a stable key resolves by it, and a keyless row never matches a keyless alias", () => {
    assert.equal(
      findRegistrySurface(REGISTRY.surfaces, "old-id", {
        aliases: [
          { deprecated_id: "old-id", surface_key: "srf-docs000000000" },
        ],
      })?.id,
      "bittensor-networks-docs",
    );
    assert.equal(
      findRegistrySurface([{ id: "keyless" }], "old-id", {
        aliases: [{ deprecated_id: "old-id", current_id: "elsewhere" }],
      }),
      null,
    );
  });

  test("an alias resolves by its current id when its stable key matches no row", () => {
    assert.equal(
      findRegistrySurface(REGISTRY.surfaces, "old-id", {
        aliases: [
          {
            deprecated_id: "old-id",
            surface_key: "srf-retired0000000",
            current_id: "sn-45-health",
          },
        ],
      })?.key,
      "srf-uncat00000000",
    );
    assert.equal(
      findRegistrySurface(REGISTRY.surfaces, "old-id", {
        aliases: [
          {
            deprecated_id: "old-id",
            surface_key: "srf-retired0000000",
            current_id: "gone",
          },
        ],
      }),
      null,
    );
  });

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
