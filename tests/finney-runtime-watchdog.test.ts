import assert from "node:assert/strict";
import { test, vi } from "vitest";
import { runFinneyRuntimeWatchdog } from "../src/finney-runtime-watchdog.ts";
import type { LaneHealthRecord } from "../src/lane-health.ts";
import { runStalenessLane } from "./helpers/staleness-lane.ts";

const good = {
  specName: "node-subtensor",
  specVersion: 600,
  transactionVersion: 3,
};
const primary = "https://first.example";
const backup = "https://second.example";
const hash = "0x" + "12".repeat(32);
const other = "0x" + "34".repeat(32);
const echo = async (record: LaneHealthRecord) => [record];

function fixture(pair: unknown, missing = "") {
  const calls: string[] = [];
  const request: typeof fetch = async (url, init) => {
    calls.push(String(url));
    const input = JSON.parse(String(init?.body));
    const pin = url === primary ? hash : other;
    if (!Array.isArray(input)) {
      assert.equal(input.method, "chain_getFinalizedHead");
      return Response.json({ jsonrpc: "2.0", id: input.id, result: pin });
    }
    assert.deepEqual(input, [
      { jsonrpc: "2.0", id: 0, method: "chain_getHeader", params: [pin] },
      {
        jsonrpc: "2.0",
        id: 1,
        method: "state_getRuntimeVersion",
        params: [pin],
      },
    ]);
    const results = [
      { jsonrpc: "2.0", id: 1, result: pair },
      { jsonrpc: "2.0", id: 0, result: { number: "0x40" } },
    ];
    return Response.json(
      results.filter((r) => url !== primary || input[r.id].method !== missing),
    );
  };
  return { calls, request };
}

test("the registered runtime lane records one hash and a reviewed pair", async () => {
  const rows: LaneHealthRecord[] = [];
  const { request } = fixture(good);
  vi.stubGlobal("fetch", request);
  try {
    await runStalenessLane("finney-runtime", {
      EMISSION_DRIFT_RPC_URL: primary,
      LANE_HEALTH_STORE: {
        insert: async (row: LaneHealthRecord) => {
          rows.push(row);
          return [row];
        },
      },
    });
  } finally {
    vi.unstubAllGlobals();
  }
  assert.equal(rows.length, 1);
  assert.equal(rows[0].lane, "finney-runtime");
  assert.equal(rows[0].verdict, "ok");
  assert.equal(rows[0].age_ms, null);
  assert.ok(Number.isSafeInteger(rows[0].checked_at));
  assert.equal(
    rows[0].detail,
    `Finalized Finney 64 (${hash}) spec 600, transaction 3`,
  );
});

test("an unexpected spec or a changed transaction version requires review", async () => {
  for (const change of [
    { specVersion: 599 },
    { specVersion: 601 },
    { transactionVersion: 4 },
  ]) {
    const { request, calls } = fixture({ ...good, ...change });
    const result = await runFinneyRuntimeWatchdog(
      { insert: echo },
      [primary, backup],
      request,
    );
    assert.equal(result.verdict, "stale");
    assert.match(result.detail, /Review required/);
    assert.deepEqual(calls, [primary, primary]);
  }
});

test("missing batch members restart the entire observation", async () => {
  for (const method of ["state_getRuntimeVersion", "chain_getHeader"]) {
    const { request, calls } = fixture(good, method);
    const result = await runFinneyRuntimeWatchdog(
      { insert: echo },
      [primary, backup],
      request,
    );
    assert.equal(result.verdict, "ok");
    assert.ok(result.detail.includes(other));
    assert.deepEqual(calls, [primary, primary, backup, backup]);
  }
});

test("unreadable evidence stays unknown without exposing provider errors", async () => {
  for (const pair of [
    null,
    42,
    {},
    { ...good, specName: "another-chain" },
    { specName: good.specName },
    { specName: good.specName, specVersion: 600 },
    { ...good, specVersion: "600" },
    { ...good, specVersion: 1.5 },
    { ...good, specVersion: -1 },
    { ...good, transactionVersion: 2 ** 32 },
  ]) {
    const result = await runFinneyRuntimeWatchdog(
      { insert: echo },
      [primary],
      fixture(pair).request,
    );
    assert.equal(result.verdict, "unknown");
    assert.equal(result.detail, "Finalized Finney runtime unavailable");
  }
});

test("a missing or unacknowledged verdict fails the lane", async () => {
  const { request, calls } = fixture(good);
  await assert.rejects(
    runFinneyRuntimeWatchdog(undefined, [primary], request),
    /store unavailable/,
  );
  assert.equal(calls.length, 0);
  await assert.rejects(
    runFinneyRuntimeWatchdog({ insert: async () => [] }, [primary], request),
    /not acknowledged/,
  );
});
