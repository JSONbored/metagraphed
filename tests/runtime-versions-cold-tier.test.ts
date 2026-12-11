import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { afterEach, describe, test, vi } from "vitest";
import * as core from "../src/chain-core-runtime.ts";
import { loadRuntimeVersionHistoryColdTier } from "../src/runtime-versions-cold-tier.ts";
import { buildRuntimeVersionHistory } from "../src/runtime-versions.ts";

afterEach(() => {
  vi.restoreAllMocks();
});
const env = { NATIVE_PROJECTIONS: "enabled" };

test("the chain core's timeline is the answer", async () => {
  const expected = buildRuntimeVersionHistory(
    [
      { spec_version: 1, block_number: 0, observed_at: null },
      { spec_version: 2, block_number: 10, observed_at: 1000 },
    ],
    { spec_version: 2, block_number: 10 },
  );
  const read = vi
    .spyOn(core, "loadChainCoreRuntimeHistory")
    .mockResolvedValue(expected);
  assert.deepEqual(await loadRuntimeVersionHistoryColdTier(env), expected);
  assert.deepEqual(read.mock.lastCall, [env]);
});

test("a core that cannot answer declines, with no other store asked", async () => {
  const fetch = vi
    .spyOn(globalThis, "fetch")
    .mockRejectedValue(Error("No SQL"));
  vi.spyOn(core, "loadChainCoreRuntimeHistory").mockResolvedValue(null);
  assert.equal(await loadRuntimeVersionHistoryColdTier(env), null);
  assert.equal(fetch.mock.calls.length, 0);
});

describe("all three runtime surfaces go through the one reader", () => {
  // The regression is a surface wired to the lakehouse while its siblings are
  // not. A call site either exists or it does not, so reading the sources
  // asserts it exactly.
  const sources = {
    REST: "workers/request-handlers/entities.ts",
    MCP: "src/mcp-server.ts",
    GraphQL: "src/graphql.ts",
  } as const;

  test("every surface calls loadRuntimeVersionHistoryColdTier", () => {
    for (const [surface, path] of Object.entries(sources)) {
      assert.match(
        readFileSync(path, "utf8"),
        /loadRuntimeVersionHistoryColdTier\(/,
        `${surface} (${path}) would answer an empty timeline while its ` +
          "siblings answer the real one",
      );
    }
  });

  test("no surface still claims spec_version cannot be back-filled", () => {
    // That caveat described the retired D1 tier's never-back-filled nullable
    // ALTER. The lakehouse carries a reading on every block, so repeating it
    // would tell callers to distrust a complete timeline.
    for (const path of [...Object.values(sources), "src/contracts.ts"]) {
      assert.doesNotMatch(
        readFileSync(path, "utf8"),
        /spec_version (?:wasn't tracked|is best-effort)/,
        `${path} repeats the retired tier's coverage caveat`,
      );
    }
  });
});
