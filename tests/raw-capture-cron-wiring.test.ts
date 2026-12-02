import assert from "node:assert/strict";
import { afterEach, test, vi } from "vitest";

const { capture } = vi.hoisted(() => ({
  capture: vi.fn(async () => ({ ok: true })),
}));
vi.mock("../src/raw-capture-sync.ts", () => ({ runRawCaptureSync: capture }));

import { handleScheduled } from "../workers/api.ts";
import { RAW_CAPTURE_CRON } from "../workers/config.ts";

afterEach(() => capture.mockClear());

test("the deployed cron hands the raw capture lane its env and nothing else", async () => {
  // The lane's storage and watermark are its native owner's
  // (NATIVE_RAW_CAPTURE); the cron no longer builds a writer for it.
  const pending: Promise<unknown>[] = [];
  const env = {
    RAW_CAPTURE_STORAGE: "postgresql",
  } as unknown as Parameters<typeof handleScheduled>[1];
  const ctx = {
    waitUntil: (p: Promise<unknown>) => pending.push(p),
  } as unknown as ExecutionContext;
  await handleScheduled(
    { cron: RAW_CAPTURE_CRON } as ScheduledController,
    env,
    ctx,
  );
  assert.deepEqual(capture.mock.calls, [[env]]);
  await Promise.all(pending);
});
