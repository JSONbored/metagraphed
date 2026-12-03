import assert from "node:assert/strict";
import { beforeEach, test, vi } from "vitest";
import {
  handleRootBasketCaptureSync,
  ROOT_BASKET_CAPTURE_MAX_BYTES,
} from "../src/root-basket-capture-sync.ts";
import { syntheticBasketCapture } from "./fixtures/root-basket-capture.ts";
import { dataApiEnv } from "./helpers/worker-env.ts";

const { default: worker } = await import("../workers/data-api.ts");
const { handleRequest } = await import("../workers/api.ts");
const route =
  "https://api.metagraph.sh/api/v1/internal/root-basket-capture-sync";
const secret = "synthetic-receiver-test-token";
// The process-owned native store this receiver writes through. Its own
// accept/replay/conflict semantics run against PostgreSQL in
// root-basket-runtime.pg18.ts; here it only records what the receiver hands it.
const write = vi.fn(async (input: unknown, acceptedAtMs: number) => {
  void acceptedAtMs;
  return {
    capture_id: (input as { capture_id: string }).capture_id,
    content_sha256: `0x${"0".repeat(64)}`,
    replayed: false,
  };
});
const store = {
  write,
  read: { query: async () => [], first: async () => null },
};
const env = {
  ROOT_BASKET_CAPTURE_SYNC_SECRET: secret,
  ROOT_BASKET_STORE: store,
};
const request = (
  body: BodyInit | null = JSON.stringify(syntheticBasketCapture()),
  headers: HeadersInit = {},
) =>
  new Request(route, {
    method: "POST",
    body,
    headers: { "x-root-basket-capture-sync-token": secret, ...headers },
    ...(body instanceof ReadableStream ? { duplex: "half" } : {}),
  });
beforeEach(() => {
  write.mockClear();
});

test("disabled and unauthorized receivers reject without reading a body or opening storage", async () => {
  const invalidStream = () =>
    new ReadableStream({
      pull(controller) {
        controller.error(new Error("body must not be read"));
      },
    });
  assert.equal(
    (await handleRootBasketCaptureSync(request(invalidStream()), {})).status,
    503,
  );
  for (const token of ["", "incorrect"])
    assert.equal(
      (
        await handleRootBasketCaptureSync(
          request(invalidStream(), {
            "x-root-basket-capture-sync-token": token,
          }),
          env,
        )
      ).status,
      401,
    );
  assert.equal(write.mock.calls.length, 0);
});

test("valid complete input still requires the explicitly configured store", async () => {
  assert.equal(
    (
      await handleRootBasketCaptureSync(request(), {
        ROOT_BASKET_CAPTURE_SYNC_SECRET: secret,
      })
    ).status,
    503,
  );
});

test("declared and streamed byte limits reject whole, including a lying length and failed cancellation", async () => {
  for (const length of ["invalid", String(ROOT_BASKET_CAPTURE_MAX_BYTES + 1)])
    assert.equal(
      (
        await handleRootBasketCaptureSync(
          request("{}", { "content-length": length }),
          env,
        )
      ).status,
      413,
    );
  for (const headers of [{}, { "content-length": "2" }] as Record<
    string,
    string
  >[]) {
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(ROOT_BASKET_CAPTURE_MAX_BYTES));
        controller.enqueue(new Uint8Array(1));
      },
      cancel() {
        throw new Error("disconnected sender");
      },
    });
    assert.equal(
      (await handleRootBasketCaptureSync(request(stream, headers), env)).status,
      413,
    );
  }
  assert.equal(write.mock.calls.length, 0);
});

test("absent, invalid UTF-8, broken streams, invalid JSON and incomplete observations never write", async () => {
  for (const body of [
    null,
    "not-json",
    "{}",
    new Uint8Array([0xff]),
    new ReadableStream({
      start(controller) {
        controller.error(new Error("disconnected"));
      },
    }),
  ])
    assert.equal(
      (await handleRootBasketCaptureSync(request(body), env)).status,
      400,
    );
  assert.equal(write.mock.calls.length, 0);
});

test("a valid observation exactly at the byte cap can be streamed across chunks", async () => {
  // Legal JSON whitespace exercises the exact transport cap without changing content.
  const text = JSON.stringify(syntheticBasketCapture());
  const encoded = new TextEncoder().encode(
    text + " ".repeat(ROOT_BASKET_CAPTURE_MAX_BYTES - text.length),
  );
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(encoded.subarray(0, 31));
      controller.enqueue(encoded.subarray(31));
      controller.close();
    },
  });
  const response = await handleRootBasketCaptureSync(
    request(stream, {
      "content-length": String(ROOT_BASKET_CAPTURE_MAX_BYTES),
    }),
    env,
    { now: () => 3000 },
  );
  assert.equal(response.status, 200);
  assert.equal(write.mock.calls.length, 1);
  assert.equal(write.mock.calls[0]![1], 3000);
});

test("too many complete page receipts hit the independent row budget", async () => {
  const capture = syntheticBasketCapture();
  capture.expected_pages = 257;
  capture.expected_funds = 0;
  capture.funds = [];
  const cursor = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
  capture.pages = Array.from({ length: 257 }, (_, i) => ({
    ...capture.pages[0]!,
    page_index: i,
    start_after: i ? cursor(i) : null,
    next_after: i === 256 ? null : cursor(i + 1),
    fund_count: 0,
  }));
  assert.equal(
    (await handleRootBasketCaptureSync(request(JSON.stringify(capture)), env))
      .status,
    413,
  );
  assert.equal(write.mock.calls.length, 0);
});

test("the real protected worker route accepts, replays and rejects a conflict", async () => {
  const workerEnv = dataApiEnv(env);
  const ctx = { waitUntil() {} } as unknown as ExecutionContext;
  write
    .mockResolvedValueOnce({
      capture_id: "a",
      content_sha256: "x",
      replayed: false,
    })
    .mockResolvedValueOnce({
      capture_id: "a",
      content_sha256: "x",
      replayed: true,
    })
    .mockRejectedValueOnce(
      new Error("ROOT_BASKET_CAPTURE_CONFLICT: content differs"),
    );
  const first = await worker.fetch(request(), workerEnv, ctx);
  assert.equal(first.status, 200);
  assert.equal(((await first.json()) as { replayed: boolean }).replayed, false);
  const replay = await worker.fetch(request(), workerEnv, ctx);
  assert.equal(((await replay.json()) as { replayed: boolean }).replayed, true);
  assert.equal((await worker.fetch(request(), workerEnv, ctx)).status, 409);
  assert.equal(write.mock.calls.length, 3);
});

test("failed storage is unacknowledged and reported, with and without an error observer", async () => {
  for (const withObserver of [false, true]) {
    write.mockRejectedValueOnce(
      withObserver ? new Error("database disconnected") : "unavailable",
    );
    const onError = vi.fn(async () => false);
    const response = await handleRootBasketCaptureSync(
      request(),
      env,
      withObserver ? { onError } : {},
    );
    assert.equal(response.status, 503);
    assert.equal(onError.mock.calls.length, withObserver ? 1 : 0);
  }
  write.mockRejectedValueOnce(new Error("database disconnected"));
  assert.equal(
    (
      await worker.fetch(request(), dataApiEnv(env), {
        waitUntil() {},
      } as unknown as ExecutionContext)
    ).status,
    503,
  );
});

test("failed telemetry cannot mask the retry response", async () => {
  write.mockRejectedValueOnce(new Error("database disconnected"));
  const response = await handleRootBasketCaptureSync(request(), env, {
    onError: async () => {
      throw new Error("telemetry unavailable");
    },
  });
  assert.equal(response.status, 503);
});

test("the edge proxy preserves body/token/status and refuses unbound or non-POST requests", async () => {
  assert.equal((await handleRequest(request(), {} as Env, {})).status, 503);
  const downstream = vi.fn(async (req: Request) => {
    assert.equal(req.headers.get("x-root-basket-capture-sync-token"), secret);
    assert.equal(await req.text(), "capture body");
    return Response.json({ error: "conflicting observation" }, { status: 409 });
  });
  const proxyEnv = { DATA_API: { fetch: downstream } } as unknown as Env;
  assert.equal(
    (await handleRequest(request("capture body"), proxyEnv, {})).status,
    409,
  );
  assert.equal(
    (await handleRequest(new Request(route), proxyEnv, {})).status,
    405,
  );
  assert.equal(downstream.mock.calls.length, 1);
});

test("a post-v454 capture goes to the native store like any other", async () => {
  const v490 = JSON.stringify({
    ...syntheticBasketCapture(),
    runtime_spec_version: 490,
    decoder_version: "subtensor-v490-0abc1234-v1",
  });
  const response = await handleRootBasketCaptureSync(request(v490), env);
  assert.equal(response.status, 200);
  assert.equal(write.mock.calls.length, 1);
});
