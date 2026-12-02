import assert from "node:assert/strict";
import { afterEach, test, vi } from "vitest";
import { apiEnv } from "./helpers/worker-env.ts";

vi.mock("../src/health-prober.ts", async (original) => ({
  ...(await original<typeof import("../src/health-prober.ts")>()),
  runHealthProber: vi.fn(async () => ({ ok: true })),
}));

import { runHealthProber } from "../src/health-prober.ts";
import { HEALTH_PROBER_CRON } from "../workers/config.ts";
import { handleScheduled } from "../workers/api.ts";

afterEach(() => vi.restoreAllMocks());

test("the health cron runs the prober and leaves the chain owner alone", async () => {
  // Crons run in the producer, where no chain owner is composed: the serving
  // owner arms its own head poll (tests/native-chain-firehose.test.ts).
  const calls: Request[] = [];
  const env = apiEnv({
    CHAIN_FIREHOSE_SERVICE: {
      async fetch(request: Request) {
        calls.push(request);
        throw new Error("Native chain-firehose actor is not composed");
      },
    },
  });
  const deferred: Promise<unknown>[] = [];
  const controller = {
    cron: HEALTH_PROBER_CRON,
    scheduledTime: Date.now(),
  } as ScheduledController;
  const context = {
    waitUntil: (promise: Promise<unknown>) => deferred.push(promise),
  } as unknown as ExecutionContext;
  assert.deepEqual(await handleScheduled(controller, env, context), {
    ok: true,
  });
  assert.equal(calls.length, 0);
  assert.equal(vi.mocked(runHealthProber).mock.calls.length, 1);
  await Promise.all(deferred);
});
