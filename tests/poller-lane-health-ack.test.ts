import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { beforeEach, test } from "vitest";
import { dataApiEnv } from "./helpers/worker-env.ts";
import worker from "../workers/data-api.ts";
import type { LaneHealthDb } from "../src/lane-health.ts";

const secret = "fixture-health-secret";
const row = (lane: string) => ({
  lane,
  verdict: "ok",
  age_ms: 50,
  detail: "completed — exact identity",
  checked_at: 1_790_000_000_000,
});
const digest = (body: string) =>
  createHash("sha256").update(body).digest("hex");

/** The native lane-health store, in memory. An insert for a lane in `abort`
 * fails, and one in `ignore` returns no row (a silently ignored insert). The
 * store prunes in its own retention lane, never on the write. */
let stored: Record<string, unknown>[] = [];
let abort = new Set<string>(),
  ignore = new Set<string>();
const store: LaneHealthDb = {
  async insert(record) {
    if (abort.has(record.lane)) throw new Error("fixture");
    if (ignore.has(record.lane)) return [];
    const inserted = { ...record };
    stored.push(inserted);
    return [inserted];
  },
};
beforeEach(() => {
  stored = [];
  abort = new Set();
  ignore = new Set();
});

function send(body: string, overrides: Parameters<typeof dataApiEnv>[0] = {}) {
  return worker.fetch(
    new Request("https://fixture/api/v1/internal/poller-lane-health-sync", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-poller-lane-health-sync-token": secret,
      },
      body,
    }),
    dataApiEnv({
      ...{ LANE_HEALTH_STORE: store },
      POLLER_LANE_HEALTH_SYNC_SECRET: secret,
      ...overrides,
    }),
    { waitUntil() {} } as unknown as ExecutionContext,
  );
}

test("an unprovisioned receiver fails before interpreting the request body", async () => {
  const response = await send("not JSON", {
    POLLER_LANE_HEALTH_SYNC_SECRET: undefined,
  });
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), {
    error: "poller lane-health sync is not provisioned on this deployment",
  });
  assert.equal(stored.length, 0);
});

test("complete persistence acknowledges the exact original UTF-8 request", async () => {
  const body =
    JSON.stringify({ rows: [row("ownership"), row("alpha")] }, null, 2) + "\n";
  const response = await send(body);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    ok: true,
    lane_health_written: 2,
    lane_health_expected: 2,
    request_sha256: digest(body),
    stores: ["neon"],
  });
  assert.equal(stored.length, 2);
  assert.notEqual(digest(body), digest(JSON.stringify(JSON.parse(body))));
});

test("zero persisted verdicts return a failed acknowledgement with the original identity", async () => {
  abort.add("ownership");
  const body = JSON.stringify({ rows: [row("ownership")] });
  const response = await send(body);
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), {
    ok: false,
    lane_health_written: 0,
    lane_health_expected: 1,
    request_sha256: digest(body),
    stores: ["neon"],
  });
  assert.equal(stored.length, 0);
});

test("partial persistence reports its actual count and cannot be mistaken for no writes", async () => {
  abort.add("reject");
  const body = JSON.stringify([row("ownership"), row("reject")]);
  const response = await send(body);
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), {
    ok: false,
    lane_health_written: 1,
    lane_health_expected: 2,
    request_sha256: digest(body),
    stores: ["neon"],
  });
  assert.deepEqual(
    stored.map((item) => item.lane),
    ["ownership"],
  );
});

test("a silently ignored insert cannot acknowledge persistence", async () => {
  ignore.add("reject");
  for (const rows of [[row("reject")], [row("ownership"), row("reject")]]) {
    const body = JSON.stringify({ rows });
    const response = await send(body);
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), {
      ok: false,
      lane_health_written: rows.length - 1,
      lane_health_expected: rows.length,
      request_sha256: digest(body),
      stores: ["neon"],
    });
  }
  assert.deepEqual(
    stored.map((item) => item.lane),
    ["ownership"],
  );
});
