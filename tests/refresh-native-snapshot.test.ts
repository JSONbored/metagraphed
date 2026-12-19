import assert from "node:assert/strict";
import { afterEach, describe, test, vi } from "vitest";

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetModules();
});

describe("refresh-native-snapshot tolerance", () => {
  test.each(["success", "exit-failure", "spawn-error"] as const)(
    "records the tolerated outcome and never blocks the publish: %s",
    async (mode) => {
      vi.resetModules();
      const captured: unknown[] = [];
      vi.doMock("node:child_process", () => ({
        spawnSync: () =>
          mode === "spawn-error"
            ? {
                status: null,
                signal: "SIGTERM",
                error: new Error("spawn ENOENT"),
              }
            : { status: mode === "success" ? 0 : 1, signal: null },
      }));
      vi.doMock("../scripts/lib.ts", () => ({
        stableStringify: JSON.stringify,
      }));
      vi.doMock("../scripts/observability.ts", () => ({
        initObservability: () => {},
        endSessionAndFlush: async () => {},
        captureExceptionAndContinue: async (error: unknown) => {
          captured.push(error);
        },
      }));
      const log = vi.spyOn(console, "log").mockImplementation(() => {});
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const exit = vi.spyOn(process, "exit").mockImplementation(() => {
        throw new Error("fixture-exit");
      });

      await assert.rejects(
        import("../scripts/refresh-native-snapshot.ts"),
        /fixture-exit/,
      );

      // The publish always proceeds: exit 0 in every tolerated outcome.
      assert.equal(exit.mock.calls[0]![0], 0);
      if (mode === "success") {
        assert.deepEqual(captured, []);
        assert.equal(
          JSON.parse(log.mock.calls.at(-1)![0] as string).status,
          "refreshed",
        );
      } else {
        // A tolerated failure still reaches PostHog through the established
        // exception path.
        assert.equal(captured.length, 1);
        assert.ok(captured[0] instanceof Error);
        const failure = captured[0] as Error;
        assert.match(failure.message, /^native snapshot refresh failed/);
        assert.match(
          failure.message,
          mode === "spawn-error" ? /could not spawn: spawn ENOENT/ : /exited 1/,
        );
        assert.equal(
          JSON.parse(log.mock.calls.at(-1)![0] as string).status,
          "fallback-to-last",
        );
      }
    },
  );
});
