import assert from "node:assert/strict";
import { test } from "vitest";
import { handleRetainedBlocksSync } from "../src/retained-blocks-sync.ts";
import dataWorker from "../workers/data-api.ts";
import apiWorker from "../workers/api.ts";
import { apiEnv, dataApiEnv } from "./helpers/worker-env.ts";
import type { RetainedBlocksStore } from "../src/retained-blocks-store.ts";

const identity = "a".repeat(64);
const source = {
  network: "mainnet",
  table: "blocks",
  bucket: "warehouse",
  key: "blocks.parquet",
  etag: "abc",
  bytes: 100,
  rows: 3,
};
const begin = { kind: "begin", identity, source };
const request = (input: unknown, token = "test-secret") =>
  new Request("https://example.com/api/v1/internal/retained-blocks-sync", {
    method: "POST",
    headers: { "x-retained-blocks-sync-token": token },
    body: JSON.stringify(input),
  });
function store(fail = false) {
  const synced: unknown[] = [];
  const selected: RetainedBlocksStore = {
    async sync(input) {
      synced.push(input);
      if (fail) throw new Error("offline");
      return Response.json({ received: 0 });
    },
    rows: async () => null,
    observedAt: async () => null,
    census: async () => null,
  };
  return { synced, selected };
}
const env = (selected: RetainedBlocksStore) => ({
  RETAINED_BLOCKS_SYNC_SECRET: "test-secret",
  RETAINED_BLOCKS_STORE: selected,
});

test("the receiver needs its secret and the native store, and refuses before syncing", async () => {
  const { synced, selected } = store();
  for (const [incoming, provided, status] of [
    [request(begin), {}, 503],
    [request(begin), { RETAINED_BLOCKS_SYNC_SECRET: "test-secret" }, 503],
    [request(begin), { RETAINED_BLOCKS_STORE: selected }, 503],
    [request(begin, "wrong"), env(selected), 401],
    [
      new Request("https://example.com", {
        headers: { "x-retained-blocks-sync-token": "test-secret" },
      }),
      env(selected),
      405,
    ],
    [
      request({ kind: "chunk", identity, start: 0, rows: [] }),
      env(selected),
      400,
    ],
  ] as const)
    assert.equal(
      (await handleRetainedBlocksSync(incoming, provided)).status,
      status,
    );
  assert.deepEqual(synced, []);
});

test("a valid request goes to the native store; its failure asks for a receipt check", async () => {
  const ok = store();
  const accepted = await handleRetainedBlocksSync(
    request(begin),
    env(ok.selected),
  );
  assert.equal(accepted.status, 200);
  assert.deepEqual(ok.synced, [begin]);
  const broken = store(true);
  const failed = await handleRetainedBlocksSync(
    request(begin),
    env(broken.selected),
  );
  assert.equal(failed.status, 503);
  assert.match(await failed.text(), /verify receipt before retrying/);
});

test("actual data Worker routes the separately authenticated receiver", async () => {
  const ctx = {
    waitUntil(p: Promise<unknown>) {
      void p.catch(() => {});
    },
  } as ExecutionContext;
  const { synced, selected } = store();
  const data = () => Object.assign(dataApiEnv({}), env(selected));
  const response = await dataWorker.fetch(request(begin), data(), ctx);
  assert.equal(response.status, 200, await response.clone().text());
  const main = await apiWorker.fetch(
    request(begin),
    apiEnv({
      DATA_API: {
        fetch: (req: Request) => dataWorker.fetch(req, data(), ctx),
      },
    }),
    ctx,
  );
  assert.equal(main.status, 200, await main.clone().text());
  assert.equal(synced.length, 2);
  const absent = await apiWorker.fetch(request(begin), apiEnv({}), ctx);
  assert.equal(absent.status, 503);
});
