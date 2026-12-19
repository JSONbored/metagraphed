import assert from "node:assert/strict";
import { afterEach, describe, test, vi } from "vitest";

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetModules();
  vi.unstubAllEnvs();
});

interface Fixture {
  captured: unknown[];
  spawnCalls: { argv: string[]; env: NodeJS.ProcessEnv }[];
  logs: string[];
  warnings: string[];
}

async function run(
  mode:
    "dry-run" | "floor-skip" | "kv-success" | "kv-failure" | "kv-spawn-error",
): Promise<Fixture> {
  const fixture: Fixture = {
    captured: [],
    spawnCalls: [],
    logs: [],
    warnings: [],
  };
  vi.resetModules();
  vi.doMock("../scripts/lib.ts", () => ({
    repoRoot: "/repo",
    buildTimestamp: () => "build-timestamp",
    stableStringify: JSON.stringify,
    loadSubnets: async () => [{}, {}],
    loadNativeSnapshot: async () => ({
      subnets: [{ netuid: 1, economics: {} }],
      network: "finney",
      captured_at: "captured-at",
      chain_state: null,
    }),
    buildEconomicsArtifact: () => ({
      summary: {
        with_economics_count: mode === "floor-skip" ? 0 : 2,
      },
      captured_at: "captured-at",
    }),
  }));
  vi.doMock("../scripts/lib/load-alpha-price-history.ts", () => ({
    loadAlphaPriceHistoryByNetuid: async () => new Map(),
  }));
  vi.doMock("../src/contracts.ts", () => ({ CONTRACT_VERSION: "contract" }));
  vi.doMock("../src/kv-keys.ts", () => ({
    KV_ECONOMICS_CURRENT: "economics:current",
  }));
  vi.doMock("../scripts/observability.ts", () => ({
    initObservability: () => {},
    endSessionAndFlush: async () => {},
    captureExceptionAndContinue: async (error: unknown) => {
      fixture.captured.push(error);
    },
  }));
  vi.doMock("node:child_process", () => ({
    spawnSync: (_bin: unknown, argv: string[]) => {
      fixture.spawnCalls.push({ argv, env: { ...process.env } });
      if (mode === "kv-failure")
        return { status: 1, stderr: "wrangler exploded" };
      if (mode === "kv-spawn-error")
        return {
          status: null,
          signal: "SIGTERM",
          error: new Error("spawn ENOENT"),
        };
      return { status: 0, stderr: "" };
    },
  }));
  vi.doMock("node:fs", () => ({
    mkdirSync: () => {},
    writeFileSync: () => {},
  }));

  vi.stubEnv("METAGRAPH_ALLOW_KV_WRITE", mode === "dry-run" ? undefined : "1");
  vi.stubEnv("METAGRAPH_KV_NAMESPACE_ID", "namespace");
  const argv = process.argv;
  process.argv =
    mode === "dry-run"
      ? ["node", "refresh-economics"]
      : ["node", "refresh-economics", "--write"];
  const log = vi.spyOn(console, "log").mockImplementation((line) => {
    fixture.logs.push(String(line));
  });
  vi.spyOn(console, "warn").mockImplementation((line) => {
    fixture.warnings.push(String(line));
  });
  const exit = vi.spyOn(process, "exit").mockImplementation(() => {
    throw new Error("fixture-exit");
  });
  try {
    await import("../scripts/refresh-economics.ts");
  } catch (error) {
    // Only the early-exit paths (dry-run, floor skip) call process.exit.
    assert.equal((error as Error).message, "fixture-exit");
    assert.equal(exit.mock.calls.at(-1)![0], 0);
  } finally {
    process.argv = argv;
    void log;
  }
  return fixture;
}

describe("refresh-economics tolerance", () => {
  test("dry-run writes nothing and captures nothing", async () => {
    const { captured, spawnCalls, logs } = await run("dry-run");
    assert.deepEqual(captured, []);
    assert.deepEqual(spawnCalls, []);
    assert.equal(JSON.parse(logs.at(-1)!).mode, "dry-run");
  });

  test("a content-floor decline is captured and still exits clean", async () => {
    const { captured, spawnCalls, logs } = await run("floor-skip");
    assert.deepEqual(spawnCalls, []);
    assert.equal(captured.length, 1);
    assert.ok(captured[0] instanceof Error);
    assert.match(
      (captured[0] as Error).message,
      /declined by the content floor: no-economics-rows/,
    );
    assert.equal(JSON.parse(logs.at(-1)!).mode, "skipped-floor");
  });

  test("a successful KV put captures nothing", async () => {
    const { captured, spawnCalls, logs } = await run("kv-success");
    assert.deepEqual(captured, []);
    assert.equal(spawnCalls.length, 1);
    assert.equal(JSON.parse(logs.at(-1)!).kv, "written");
    assert.equal(JSON.parse(logs.at(-1)!).mode, "write");
  });

  test("a tolerated KV put failure reaches the exception path and still exits clean", async () => {
    const { captured, spawnCalls, logs } = await run("kv-failure");
    assert.equal(spawnCalls.length, 1);
    assert.equal(captured.length, 1);
    assert.ok(captured[0] instanceof Error);
    assert.match(
      (captured[0] as Error).message,
      /^kv:economics put failed: exit 1: wrangler exploded$/,
    );
    assert.equal(JSON.parse(logs.at(-1)!).kv, "failed");
  });

  test("a spawn failure of the KV writer reaches the exception path with its cause", async () => {
    const { captured, logs } = await run("kv-spawn-error");
    assert.equal(captured.length, 1);
    const failure = captured[0] as Error;
    assert.match(
      failure.message,
      /^kv:economics put failed: could not spawn: spawn ENOENT$/,
    );
    assert.equal(JSON.parse(logs.at(-1)!).kv, "failed");
  });
});
