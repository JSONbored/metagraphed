// An expired entry is answered at once and rebuilt behind the response, for
// the reads that ask for it (#14231).
import assert from "node:assert/strict";
import { afterEach, beforeEach, test, vi } from "vitest";
import { createProcessEdgeCache } from "../src/native-edge-cache.ts";
import {
  DEGRADED_HEADER,
  unmeasured,
  withStampedEdgeCache,
} from "../workers/edge-cache.ts";
import { createLocalArtifactEnv } from "../scripts/lib.ts";
import { handleRequest } from "../workers/api.ts";
import { mockEnv } from "./row-type.ts";

const globals = globalThis as unknown as { caches?: unknown };
const previous = globals.caches;
let clock = 0;
let pending: Promise<unknown>[] = [];
const ctx = {
  waitUntil: (work: Promise<unknown>) => void pending.push(work),
};
const settle = async () => {
  while (pending.length) await Promise.all(pending.splice(0));
};

beforeEach(() => {
  clock = 1_000_000;
  pending = [];
  globals.caches = { default: createProcessEdgeCache({ now: () => clock }) };
});
afterEach(() => {
  globals.caches = previous;
});

const answer = (body: string) =>
  new Response(body, {
    headers: {
      "cache-control": "public, max-age=60, stale-while-revalidate=300",
      etag: `W/"${body}"`,
    },
  });

function reader(
  build: (request: Request) => Promise<Response> | Response,
  options: { serveStale?: boolean; stamp?: () => string } = {},
) {
  return (init?: RequestInit) =>
    withStampedEdgeCache(
      new Request("https://api.metagraph.sh/api/v1/chain/stake-flow", init),
      ctx,
      mockEnv(),
      "chain-stake-flow",
      build,
      null,
      async () => options.stamp?.() ?? "tick",
      options.serveStale ?? true,
    );
}
const status = (response: Response) =>
  response.headers.get("x-metagraph-cache");

test("an expired answer is served at once and one rebuild follows it", async () => {
  let version = 0;
  const build = vi.fn((_request: Request) => answer(`v${++version}`));
  const read = reader(build);
  assert.equal(status(await read()), "miss");
  await settle();
  assert.equal(status(await read()), "hit");

  clock += 61_000;
  const burst = await Promise.all([read(), read(), read()]);
  for (const response of burst) {
    assert.equal(status(response), "stale");
    assert.equal(await response.text(), "v1");
    assert.equal(
      response.headers.get("cache-control"),
      "public, max-age=60, stale-while-revalidate=300",
    );
  }
  await settle();
  assert.equal(build.mock.calls.length, 2, "the burst rebuilt once");
  const next = await read();
  assert.equal(status(next), "hit");
  assert.equal(await next.text(), "v2");
});

test("a new freshness stamp also answers from the previous entry", async () => {
  let stamp = "one";
  let version = 0;
  const read = reader(() => answer(`v${++version}`), { stamp: () => stamp });
  await read();
  await settle();
  stamp = "two";
  assert.equal(await (await read()).text(), "v1");
  await settle();
  assert.equal(await (await read()).text(), "v2");
});

test("conditional and HEAD requests keep their semantics on a stale entry", async () => {
  const read = reader((_request: Request) => answer("v"));
  await read();
  await settle();
  clock += 61_000;
  const unchanged = await read({ headers: { "if-none-match": 'W/"v"' } });
  assert.equal(unchanged.status, 304);
  assert.equal(status(unchanged), "stale");
  await settle();
  clock += 61_000;
  const head = await read({ method: "HEAD" });
  assert.equal(status(head), "stale");
  assert.equal(await head.text(), "");
  await settle();
});

test("past the advertised window, or without opting in, the caller waits", async () => {
  let version = 0;
  const read = reader(() => answer(`v${++version}`));
  await read();
  await settle();
  clock += 361_000;
  assert.equal(await (await read()).text(), "v2");
  await settle();

  const plain = reader(() => answer(`v${++version}`), { serveStale: false });
  clock += 61_000;
  assert.equal(status(await plain()), "miss");
});

test("a failed rebuild keeps the measured answer and is retried", async () => {
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  let fail = false;
  const read = reader(() => {
    if (fail) throw new Error("store down");
    return answer("v1");
  });
  await read();
  await settle();
  clock += 61_000;
  fail = true;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const response = await read();
    assert.equal(await response.text(), "v1");
    assert.equal(response.headers.has(DEGRADED_HEADER), false);
    await settle();
    assert.equal(errors.mock.calls.length, attempt);
  }
  errors.mockRestore();
});

test("an unmeasured answer is never kept to be served stale", async () => {
  let version = 0;
  const read = reader(() => answer(unmeasured(`v${++version}`)));
  await read();
  await settle();
  clock += 61_000;
  assert.equal(await (await read()).text(), "v2");
});

test("a cached artifact answer says so, as the analytics reads do", async () => {
  const env = createLocalArtifactEnv() as unknown as Env;
  const read = (headers: Record<string, string> = {}) =>
    handleRequest(
      new Request("https://api.metagraph.sh/api/v1/contracts", { headers }),
      env,
      ctx,
    );
  const first = await read();
  assert.equal(status(first), "miss");
  await settle();
  const second = await read();
  assert.equal(status(second), "hit");
  assert.equal(await second.text(), await first.text());
  const etag = first.headers.get("etag")!;
  const unchanged = await read({ "if-none-match": etag });
  assert.equal(unchanged.status, 304);
  assert.equal(status(unchanged), "hit");
});
