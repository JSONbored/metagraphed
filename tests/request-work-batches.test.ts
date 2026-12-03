import assert from "node:assert/strict";
import { test, vi } from "vitest";
import { loadValidatorDetailBatchTier } from "../src/validator-detail-batch-tier.ts";
import { loadSubnetSnapshotCardsTier } from "../src/subnet-snapshot-cards-tier.ts";
import { currentDataApiTierFallbackGeneration } from "../workers/data-api-tier.ts";

test("the subnet snapshot cards read the three standalone routes, and no internal compound route", async () => {
  // The compound /api/v1/internal/subnets/{netuid}/snapshot-cards route was
  // never served: every call took a 404 before falling back to these three.
  const paths: string[] = [];
  const env = {
    METAGRAPH_NEURONS_SOURCE: "data-api",
    DATA_API: {
      fetch: async (request: Request) => {
        const path = new URL(request.url).pathname;
        paths.push(path);
        return Response.json({ netuid: 7, marker: path.split("/").at(-1) });
      },
    },
  } as unknown as Env;
  const cards = await loadSubnetSnapshotCardsTier(env, 7);
  assert.deepEqual(paths.sort(), [
    "/api/v1/subnets/7/concentration",
    "/api/v1/subnets/7/performance",
    "/api/v1/subnets/7/validators",
  ]);
  const marker = (card: unknown) => (card as { marker?: string }).marker;
  assert.equal(marker(cards.concentration), "concentration");
  assert.equal(marker(cards.performance), "performance");
  assert.equal(marker(cards.validators), "validators");
});

test("service batches cost one call while malformed/old owners preserve bounded per-card and per-key failures", async () => {
  const calls: string[] = [];
  let shared = true;
  const env = {
    METAGRAPH_NEURONS_SOURCE: "data-api",
    DATA_API: {
      fetch: vi.fn(async (request: Request) => {
        const path = new URL(request.url).pathname;
        calls.push(path);
        if (path.endsWith("validator-details"))
          return Response.json(
            shared
              ? { details: [{ hotkey: "a" }, { hotkey: "b" }] }
              : { details: [] },
          );
        if (path.endsWith("/b") || path.endsWith("/performance"))
          return new Response("failed", { status: 502 });
        return Response.json(
          path.endsWith("/a")
            ? { hotkey: "a", marker: "kept" }
            : { netuid: 7, marker: "kept" },
        );
      }),
    },
  } as unknown as Env;
  assert.equal((await loadValidatorDetailBatchTier(env, ["a", "b"])).length, 2);
  assert.equal(calls.length, 1);
  calls.length = 0;
  shared = false;
  const details = await loadValidatorDetailBatchTier(env, ["a", "b"]);
  assert.equal(calls.length, 4);
  assert.equal(details[0].marker, "kept");
  assert.equal(details[1].hotkey, "b");
  calls.length = 0;
  const cards = await loadSubnetSnapshotCardsTier(env, 7);
  // Three standalone routes, the failing one retried once on its 5xx.
  assert.equal(calls.length, 4);
  assert.equal(cards.concentration.marker, "kept");
  assert.equal(cards.performance.netuid, 7);
});

test("malformed batch identities cannot become cacheable mixed results", async () => {
  const malformed = [
    { details: [null, { hotkey: "b" }] },
    { details: ["a", { hotkey: "b" }] },
    { details: [{ hotkey: "wrong" }, { hotkey: "b" }] },
  ];
  for (const body of malformed) {
    const paths: string[] = [];
    const env = {
      METAGRAPH_NEURONS_SOURCE: "data-api",
      DATA_API: {
        fetch: async (request: Request) => {
          const path = new URL(request.url).pathname;
          paths.push(path);
          return Response.json(
            path.endsWith("validator-details")
              ? body
              : { hotkey: path.split("/").at(-1), marker: "correct" },
          );
        },
      },
    } as unknown as Env;
    const before = currentDataApiTierFallbackGeneration();
    const result = await loadValidatorDetailBatchTier(env, ["a", "b"]);
    assert.equal(paths.length, 3);
    assert.deepEqual(
      result.map((r) => r.hotkey),
      ["a", "b"],
    );
    assert.ok(currentDataApiTierFallbackGeneration() > before);
  }
});
