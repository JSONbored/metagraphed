// The state-sync route as the deployed handlers reach it: the data tier's
// dispatch and the api's proxy to it (src/state-sync-route.ts).
import assert from "node:assert/strict";
import { test } from "vitest";
import { dataApiEnv } from "./helpers/worker-env.ts";

const { default: worker } = await import("../workers/data-api.ts");
const { handleRequest } = await import("../workers/api.ts");

const SECRET = "state-sync-dispatch-secret";
const ROUTE = "https://api.metagraph.sh/api/v1/internal/state-sync/takes";
const BODY = JSON.stringify({
  family: "takes",
  block_number: 5,
  block_hash: `0x${"ab".repeat(32)}`,
  block_time: Date.UTC(2026, 11, 1),
  chunk: { index: 0, count: 1 },
  delegates: [],
  childkeys: [],
});
const post = (body = BODY) =>
  new Request(ROUTE, {
    method: "POST",
    body,
    headers: { "x-state-snapshot-sync-token": SECRET },
  });

test("the data tier dispatches a chunk to its family's writer", async () => {
  const written: unknown[] = [];
  const env = dataApiEnv({
    STATE_SNAPSHOT_SYNC_SECRET: SECRET,
    STATE_SYNC_STORE: {
      async write(body: unknown) {
        written.push(body);
        return { family: "takes", applied: true };
      },
    },
  });
  const ctx = { waitUntil() {} } as unknown as ExecutionContext;
  const response = await worker.fetch(post(), env, ctx);
  assert.deepEqual(
    [response.status, await response.json()],
    [200, { ok: true, family: "takes", applied: true }],
  );
  assert.equal(written.length, 1);
  // A fault is reported through the data tier's error capture, and answered.
  const failing = dataApiEnv({
    STATE_SNAPSHOT_SYNC_SECRET: SECRET,
    STATE_SYNC_STORE: {
      async write() {
        throw new Error("connection reset");
      },
    },
  });
  assert.equal((await worker.fetch(post(), failing, ctx)).status, 503);
});

test("the api proxies a chunk to the data tier under the per-IP speed bump", async () => {
  const seen: string[] = [];
  let allow = true;
  let limiterCalls = 0;
  const env = {
    DATA_API: {
      async fetch(request: Request) {
        seen.push(`${request.method} ${new URL(request.url).pathname}`);
        return Response.json({ ok: true }, { status: 200 });
      },
    },
    INTERNAL_SYNC_RATE_LIMITER: {
      limit: async () => {
        limiterCalls += 1;
        return { success: allow };
      },
    },
  } as unknown as Env;
  assert.equal((await handleRequest(post(), env, {})).status, 200);
  assert.deepEqual(seen, ["POST /api/v1/internal/state-sync/takes"]);
  assert.equal(limiterCalls, 1);
  allow = false;
  assert.equal((await handleRequest(post(), env, {})).status, 429);
  assert.equal(seen.length, 1, "a limited chunk never reaches the data tier");
  assert.equal((await handleRequest(new Request(ROUTE), env, {})).status, 405);
  assert.equal((await handleRequest(post(), {} as Env, {})).status, 503);
});
