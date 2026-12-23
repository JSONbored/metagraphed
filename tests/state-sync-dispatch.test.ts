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

test("only the authenticated producer gets an uncached subnet plan", async () => {
  const path = ROUTE.replace("/takes", "/subnets");
  const plan = { subnets: 10, identities: 12, through: 16, blocks: [11] };
  let reads = 0;
  let broken = false;
  const store = {
    async write() {
      throw new Error("unexpected write");
    },
    async subnetBoundaries() {
      reads++;
      if (broken) throw new Error("unavailable");
      return plan;
    },
  };
  const data = dataApiEnv({
    STATE_SNAPSHOT_SYNC_SECRET: SECRET,
    STATE_SYNC_STORE: store,
  });
  const ctx = { waitUntil() {} } as unknown as ExecutionContext;
  const env = {
    DATA_API: {
      fetch: (req: Request) => worker.fetch(req, data, ctx),
    },
  } as unknown as Env;
  const get = () =>
    handleRequest(new Request(path, { headers: post().headers }), env, {});
  assert.equal((await handleRequest(new Request(path), env, {})).status, 401);
  assert.equal(reads, 0);
  const response = await get();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.deepEqual(await response.json(), { ok: true, plan });
  assert.equal(reads, 1);
  broken = true;
  assert.equal((await get()).status, 503);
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

test("the api takes one per-client total before a chunk is read or forwarded", async () => {
  const seen: string[] = [];
  const spent: unknown[] = [];
  let allow = true;
  const env = {
    DATA_API: {
      async fetch(request: Request) {
        seen.push(`${request.method} ${new URL(request.url).pathname}`);
        return Response.json(
          { error: "slow down" },
          {
            status: 429,
            headers: { "retry-after": "2", "x-ratelimit-limit": "300" },
          },
        );
      },
    },
    INTERNAL_SYNC_RATE_LIMITER: {
      limit: async () => {
        throw new Error("the data tier takes the live bucket");
      },
    },
    STATE_SYNC_RATE_LIMITER: {
      limit: async (options: object) => {
        spent.push(options);
        return { success: allow };
      },
    },
  } as unknown as Env;
  const numbers = (response: Response) => [
    response.status,
    response.headers.get("retry-after"),
    response.headers.get("x-ratelimit-limit"),
  ];
  assert.deepEqual(
    numbers(await handleRequest(post(), env, {})),
    [429, "2", "300"],
    "the data tier's own refusal keeps its numbers",
  );
  assert.deepEqual(seen, ["POST /api/v1/internal/state-sync/takes"]);
  // Past the total, whatever the body claims and whoever sent it, nothing is
  // forwarded and the body is never read.
  allow = false;
  for (const body of [
    BODY,
    JSON.stringify({ family: "takes", historical: true }),
  ]) {
    const request = post(body);
    assert.deepEqual(numbers(await handleRequest(request, env, {})), [
      429,
      "60",
      "900",
    ]);
    assert.equal(request.bodyUsed, false);
  }
  assert.equal(
    (await handleRequest(new Request(ROUTE, { method: "POST" }), env, {}))
      .status,
    429,
    "an unauthenticated flood stops here",
  );
  assert.equal(seen.length, 1);
  assert.deepEqual(
    new Set(spent.map((options) => JSON.stringify(options))),
    new Set(['{"key":"state-sync-total:anonymous"}']),
  );
  allow = true;
  assert.equal(
    (await handleRequest(new Request(ROUTE, { method: "PUT" }), env, {}))
      .status,
    405,
  );
  assert.equal((await handleRequest(post(), {} as Env, {})).status, 503);
});
