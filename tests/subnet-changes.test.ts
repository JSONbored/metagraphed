import assert from "node:assert/strict";
import { test } from "vitest";
import { createSubnetHistoryReads } from "../src/db/subnet-history-state.ts";
import { subnetChanges } from "../src/subnet-changes.ts";
import { handleRequest } from "../workers/api.ts";
import { changeEnv } from "./helpers/subnet-changes.ts";
import { subnetStateStub } from "./helpers/subnet-state-stub.ts";

const env = changeEnv();
const since = "2026-12-13T23:59:48Z";
const until = "2026-12-14T00:00:00Z";
const endpoint = "https://api.metagraph.sh/api/v1/chain/subnet-changes";

async function page(query: Parameters<typeof subnetChanges>[1]) {
  const result = await subnetChanges(env, query);
  assert.ok(result.data);
  return result.data;
}

test("every same-block cursor resumes in reverse timeline order across subnets", async () => {
  const whole = await page({});
  assert.equal(whole.total, 18);
  assert.equal(whole.complete_from, null);
  const entries = [];
  let cursor: string | null = null;
  do {
    const next = await page({ cursor, limit: 1 });
    assert.equal(next.count, 1);
    assert.equal(next.total, 18);
    entries.push(...next.entries);
    cursor = next.next_cursor;
  } while (cursor && entries.length < 20);
  assert.deepEqual(entries, whole.entries);
  assert.equal(cursor, null);
  assert.deepEqual(
    entries.slice(3, 8).map((row) => [row.netuid, row.kind]),
    [
      [0, "token_changed"],
      [0, "owner_changed"],
      [0, "registered"],
      [0, "deregistered"],
      [7, "token_changed"],
    ],
  );
});

test("inclusive heights and instants intersect, excluding undated changes", async () => {
  const slice = await page({ from_block: 100, to_block: 100, netuid: 7 });
  assert.equal(slice.total, 4);
  assert.equal(slice.complete_from, 0);
  assert.deepEqual(slice, await page({ since, until: since, netuid: 7 }));
  assert.equal((await page({ since, until })).total, 15);
  assert.equal((await page({ since: until })).total, 3);
  assert.equal((await page({ until, from_block: 125 })).count, 0);
  assert.equal((await page({ netuid: 999 })).complete_from, null);
  assert.equal((await page({ limit: 105 })).limit, 100);
  const byKind = await page({ netuid: 0, kind: "identity_changed" });
  assert.equal(byKind.count, 1);
  assert.equal(byKind.entries[0]!.block_exact, false);
});

test("refuse invalid bounds and malformed continuation", async () => {
  for (const filters of [
    { from_block: 10, to_block: 9 },
    { since: until, until: since },
    { cursor: "1.65536.0" },
    { cursor: "not-a-page" },
  ])
    assert.ok((await subnetChanges(env, filters)).error);
});

test("failed, unsupported and unbound reads all decline without a measured zero", async () => {
  for (const source of [
    {},
    { SUBNET_STATE_STORE: subnetStateStub() },
    {
      SUBNET_STATE_STORE: subnetStateStub({
        timelines: async () => {
          throw new Error("offline");
        },
      }),
    },
  ]) {
    const result = await subnetChanges(source, {});
    assert.equal(result.data?.total, null);
    assert.equal(result.data.count, null);
    assert.equal(result.data.observed_block, null);
  }
});

test("overflow of either source declines the entire network page", async () => {
  for (const table of ["subnets", "subnet_identities"]) {
    const source = {
      async query<T>(sql: string) {
        return sql.includes(`FROM ${table} AS`) ? new Array<T>(25_001) : [];
      },
    };
    const reads = createSubnetHistoryReads(source, source, async () => ({
      block: 1,
      ms: 1,
    }));
    assert.equal(await reads.timelines(), null);
  }
});

test("router applies typed filters, including zero, and declines bad inputs", async () => {
  const request = (query: string, method = "GET") =>
    handleRequest(
      new Request(endpoint + query, { method }),
      env as unknown as Env,
      {
        waitUntil() {},
        passThroughOnException() {},
      } as unknown as ExecutionContext,
    );
  const res = await request("?from_block=100&to_block=100&netuid=0&limit=1");
  assert.equal(res.status, 200);
  assert.deepEqual(
    ((await res.json()) as { data: unknown }).data,
    await page({ from_block: 100, to_block: 100, netuid: 0, limit: 1 }),
  );
  assert.equal((await request("", "HEAD")).status, 200);
  for (const query of [
    "limit=101",
    "from_block=-1",
    "since=bad",
    "kind=bogus",
    "to_block=1&from_block=2",
  ])
    assert.equal((await request("?" + query)).status, 400);
});
