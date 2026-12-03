import assert from "node:assert/strict";
import { afterEach, test, vi } from "vitest";
import { selectedGeneratedArtifactStore } from "../src/generated-artifact-store.ts";
import { readGeneratedStoreJson } from "../scripts/r2-rest.ts";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

test("the selected store is the only store: a bound D1_STATE is never consulted", async () => {
  assert.equal(selectedGeneratedArtifactStore(undefined), undefined);
  assert.equal(selectedGeneratedArtifactStore({}), undefined);
  let consulted = false;
  const d1 = {
    prepare() {
      consulted = true;
      throw new Error("the retired D1 store was consulted");
    },
  };
  assert.equal(selectedGeneratedArtifactStore({ D1_STATE: d1 }), undefined);
  assert.equal(consulted, false);
  const store = { get: async () => ({ ok: true }), put: async () => {} };
  assert.equal(
    selectedGeneratedArtifactStore({
      GENERATED_ARTIFACT_STORE: store,
      D1_STATE: d1,
    }),
    store,
  );
  for (const invalid of [null, {}, { get: async () => null }])
    assert.throws(
      () =>
        selectedGeneratedArtifactStore({ GENERATED_ARTIFACT_STORE: invalid }),
      /invalid/,
    );
});

test("build-side snapshot reader reads no retired store without its native database", async () => {
  // The D1 copy retired with its database: Cloudflare credentials alone no
  // longer select a store, so the optional seed fallback holds.
  vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "a".repeat(32));
  vi.stubEnv("CLOUDFLARE_API_TOKEN", "fixture-token");
  vi.stubEnv("METAGRAPH_GENERATED_ARTIFACT_DATABASE_URL", "");
  const fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  assert.equal(
    await readGeneratedStoreJson("generated/operational-surfaces.json"),
    null,
  );
  assert.equal(fetchMock.mock.calls.length, 0);
});
