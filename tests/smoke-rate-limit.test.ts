import assert from "node:assert/strict";
import { describe, test } from "vitest";
import {
  fetchHonouringRateLimit,
  RATE_LIMIT_MAX_WAIT_MS,
  RATE_LIMIT_RETRIES,
  rateLimitWaitMs,
} from "../scripts/smoke-live-api.ts";

// The live smoke walks every route from one anonymous address. A 429 part way
// through is the API asking it to slow down, not a wrong answer, so the smoke
// waits the time the API names and repeats the request, a bounded number of
// times.
describe("smoke rate-limit wait", () => {
  const now = Date.UTC(2026, 11, 5, 0, 0, 0);

  test("Retry-After in seconds is the wait", () => {
    assert.equal(
      rateLimitWaitMs(new Headers({ "retry-after": "7" }), now),
      7_000,
    );
  });

  test("Retry-After as an HTTP date waits until it", () => {
    const at = new Date(now + 12_000).toUTCString();
    assert.equal(
      rateLimitWaitMs(new Headers({ "retry-after": at }), now),
      12_000,
    );
  });

  test("x-ratelimit-reset as seconds or as an epoch", () => {
    assert.equal(
      rateLimitWaitMs(new Headers({ "x-ratelimit-reset": "20" }), now),
      20_000,
    );
    assert.equal(
      rateLimitWaitMs(
        new Headers({ "x-ratelimit-reset": String(now / 1000 + 30) }),
        now,
      ),
      30_000,
    );
  });

  test("a daily reset hours away is capped, and a past one floors at a second", () => {
    const midnight = String(now / 1000 + 6 * 3600);
    assert.equal(
      rateLimitWaitMs(new Headers({ "x-ratelimit-reset": midnight }), now),
      RATE_LIMIT_MAX_WAIT_MS,
    );
    assert.equal(
      rateLimitWaitMs(new Headers({ "retry-after": "0" }), now),
      1_000,
    );
  });

  test("no header waits the default ten seconds", () => {
    assert.equal(rateLimitWaitMs(new Headers(), now), 10_000);
  });
});

describe("smoke fetch honouring 429", () => {
  const response = (status: number, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify({ ok: status === 200 }), {
      status,
      headers: { "content-type": "application/json", ...headers },
    });

  test("repeats the identical request after a 429 and returns the answer", async () => {
    const calls: Array<{ url: string; method?: string; body?: unknown }> = [];
    const waits: number[] = [];
    const answers = [response(429, { "retry-after": "3" }), response(200)];
    const result = await fetchHonouringRateLimit(
      "https://api.example/api/v1/ask",
      { method: "POST", body: '{"question":"q"}' },
      {
        fetchImpl: (async (url: string, init: RequestInit) => {
          calls.push({ url, method: init.method, body: init.body });
          return answers.shift()!;
        }) as typeof fetch,
        sleep: async (ms) => {
          waits.push(ms);
        },
      },
    );
    assert.equal(result.status, 200);
    assert.deepEqual(waits, [3_000]);
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0], calls[1]);
  });

  test("a 429 past the last retry is returned, not retried forever", async () => {
    let calls = 0;
    const result = await fetchHonouringRateLimit(
      "https://api.example/api/v1/subnets/7",
      {},
      {
        fetchImpl: (async () => {
          calls += 1;
          return response(429);
        }) as typeof fetch,
        sleep: async () => {},
      },
    );
    assert.equal(result.status, 429);
    assert.equal(calls, RATE_LIMIT_RETRIES + 1);
  });

  test("any other status is the route's answer at once", async () => {
    for (const status of [200, 404, 500, 503]) {
      let calls = 0;
      const result = await fetchHonouringRateLimit(
        "https://api.example/x",
        {},
        {
          fetchImpl: (async () => {
            calls += 1;
            return response(status);
          }) as typeof fetch,
          sleep: async () => {
            throw new Error("must not wait");
          },
        },
      );
      assert.equal(result.status, status);
      assert.equal(calls, 1);
    }
  });
});
