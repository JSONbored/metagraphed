import assert from "node:assert/strict";
import { afterEach, test, vi } from "vitest";
import type { LaneHealthRecord } from "../src/lane-health.ts";
import {
  ECONOMICS_STORAGE_MAPS,
  ECONOMICS_STORAGE_VALUES,
} from "../src/live-economics-refresh.ts";
import { recoverDeregistrationClose } from "../src/subnet-deregistration-recovery.ts";
import { runStalenessLane } from "./helpers/staleness-lane.ts";
import { subnetStateStub } from "./helpers/subnet-state-stub.ts";

const lane = "subnet-deregistration-recovery";
const archive = "https://archive.example";
const hash = "0x" + "12".repeat(32);
const close = {
  day: "2026-11-02",
  block: 9000,
  hash,
  producedAt: Date.UTC(2026, 10, 2, 23, 59, 48),
  registrations: new Map([
    [7, 100],
    [257, 200],
  ]),
};
const le = (value: number, width = 8) =>
  "0x" +
  Array.from({ length: width }, (_, index) =>
    (Math.floor(value / 256 ** index) % 256).toString(16).padStart(2, "0"),
  ).join("");

function setup(fault = "") {
  const receipts: LaneHealthRecord[] = [];
  const writes: unknown[][] = [];
  const calls: string[] = [];
  const request: typeof fetch = async (url, init) => {
    const { method, params, id } = JSON.parse(String(init?.body));
    calls.push(String(url));
    const reply = (result: unknown) =>
      Response.json({ jsonrpc: "2.0", id, result });
    if (method === "chain_getBlockHash") {
      assert.deepEqual(params, [close.block]);
      return reply(fault === "hash" && url === archive ? "0xab" : hash);
    }
    assert.equal(params.at(-1), hash);
    if (method === "state_getStorage") {
      const immunity = ECONOMICS_STORAGE_VALUES.network_immunity_period;
      if (params[0].endsWith(immunity)) {
        if (fault === "unsafe") return reply("0xffffffffffffffff");
        if (fault === "width") return reply("0x00");
        if (fault === "malformed") return reply("0x0z00000000000000");
        return reply(fault === "immunity" ? null : le(864000));
      }
      return reply(le(3, 2));
    }
    if (method === "state_getKeysPaged")
      return reply(["0000", "0700", "0101"].map((key) => params[0] + key));
    assert.equal(method, "state_queryStorageAt");
    function value(key: string) {
      const first = key.endsWith("0700");
      if (key.includes(ECONOMICS_STORAGE_MAPS.network_registered_at)) {
        if (fault === "future") return le(9100);
        if (fault === "reused") return le(99);
        return le(first ? 100 : 200);
      }
      if (key.includes(ECONOMICS_STORAGE_MAPS.subnet_mechanism))
        return le(fault === "mechanism" ? 2 : Number(first), 2);
      if (key.includes(ECONOMICS_STORAGE_MAPS.moving_price)) {
        if (fault === "price") return "0x" + "xx".repeat(16);
        return first ? le(0, 16) : null;
      }
      return "0x01";
    }
    const changes = params[0].map((key: string) => [key, value(key)]);
    if (
      fault === "omitted" &&
      params[0][0].includes(ECONOMICS_STORAGE_MAPS.moving_price)
    )
      changes.pop();
    return reply([{ block: hash, changes: changes.reverse() }]);
  };
  vi.stubGlobal("fetch", request);
  const env = {
    EMISSION_DRIFT_RPC_URL: archive,
    SUBNET_STATE_STORE: subnetStateStub({
      missingDeregistrationClose: async (start, before) => {
        assert.equal(start, "2026-08-10");
        assert.equal(before, new Date(Date.now()).toISOString().slice(0, 10));
        if (fault === "none") return null;
        if (fault === "count")
          return { ...close, registrations: new Map([[7, 100]]) };
        return close;
      },
    }),
    NATIVE_WRITE_RUNNERS: {
      "subnet-deregistration-daily": {
        unsafe: async (sql: string, values: unknown[]) => {
          assert.match(sql, /^INSERT INTO subnet_deregistration_daily/);
          assert.doesNotMatch(sql, /ON CONFLICT/);
          if (fault === "race") throw new Error("duplicate key");
          writes.push(values);
        },
      },
    },
    LANE_HEALTH_STORE: {
      insert: async (row: LaneHealthRecord) => {
        receipts.push(row);
        return [row];
      },
    },
  };
  return { env, receipts, writes, calls };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

test("one UTC close stores explicit zero and absent prices separately", async () => {
  const { env, receipts, writes } = setup();
  const result = await runStalenessLane(lane, env);
  assert.equal(result.verdict, "ok");
  assert.equal(receipts[0].lane, lane);
  assert.equal(receipts[0].detail, "2026-11-02 at 9000, 2 registrations");
  assert.deepEqual(writes, [
    [
      7,
      close.day,
      0,
      100,
      1,
      864000,
      close.block,
      close.producedAt,
      257,
      close.day,
      null,
      200,
      0,
      864000,
      close.block,
      close.producedAt,
    ],
  ]);
});

test("a complete range needs no RPC or writes", async () => {
  const { env, calls, writes } = setup("none");
  const result = await runStalenessLane(lane, env);
  assert.equal(result.verdict, "ok");
  assert.deepEqual(calls, []);
  assert.deepEqual(writes, []);
});

test("the alternate endpoint starts over at the recorded block", async () => {
  const { env, calls, writes } = setup("hash");
  const backup = "https://backup.example";
  await recoverDeregistrationClose(env, [archive, backup]);
  assert.equal(calls[0], archive);
  assert.ok(calls.slice(1).every((url) => url === backup));
  assert.equal(writes.length, 1);
});

test.each([
  "hash",
  "count",
  "immunity",
  "width",
  "unsafe",
  "malformed",
  "mechanism",
  "reused",
  "future",
  "price",
  "omitted",
  "race",
])("reject %s without advancing the checkpoint", async (fault) => {
  const { env, receipts, writes } = setup(fault);
  await runStalenessLane(lane, env);
  assert.equal(receipts[0].verdict, "stale");
  assert.deepEqual(writes, []);
});

test("missing stores cannot report success", async () => {
  const { env, receipts } = setup("none");
  const health = { LANE_HEALTH_STORE: env.LANE_HEALTH_STORE };
  await recoverDeregistrationClose({ ...health, SUBNET_STATE_STORE: {} }, []);
  const reader = { ...health, SUBNET_STATE_STORE: env.SUBNET_STATE_STORE };
  await recoverDeregistrationClose(reader, []);
  await recoverDeregistrationClose(health, []);
  assert.deepEqual(
    receipts.map((row) => row.verdict),
    ["stale", "stale", "stale"],
  );
  await assert.rejects(recoverDeregistrationClose({}, []), /Missing/);
});
