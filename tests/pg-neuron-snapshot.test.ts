import { DatabaseSync } from "node:sqlite";
import { afterAll, expect, test } from "vitest";
import { createSqliteDocumentDecoder } from "../src/sqlite-document-decoder.ts";
import { createPgNeuronSnapshotStore } from "../src/pg-neuron-snapshot.ts";
import { selectedNeuronSnapshotStore } from "../src/neuron-snapshot-store.ts";
import type { ReadStoreDb } from "../src/read-store.ts";
import worker from "../workers/data-api.ts";
import { dataApiEnv } from "./helpers/worker-env.ts";

const source = new DatabaseSync(":memory:");
const decoder = createSqliteDocumentDecoder({ maxAuditBytes: 1024 * 1024 });
const payload = source
  .prepare("SELECT jsonb(?) AS data")
  .get(
    '{"1":{"validator_permit":1,"stake_tao":5,"active":1},"1":{"validator_permit":0,"stake_tao":9},"2":{"validator_permit":1,"stake_tao":null}}',
  )!.data as Uint8Array;
afterAll(() => {
  decoder.close();
  source.close();
});

function fixture() {
  let mode: "rows" | "empty" | "failure" = "rows";
  let owner: string | null = "hot-1";
  let ownerColdkey: string | null = "cold";
  const calls: string[] = [];
  const read: ReadStoreDb = {
    async query<Row>(sql: string, values: unknown[] = []) {
      calls.push(sql);
      expect(values).toEqual([7]);
      if (mode === "failure") throw new Error("private connection failure");
      return (
        mode === "empty"
          ? []
          : [
              { shard: "0", payload, uid: null, hotkey: null, coldkey: null },
              {
                shard: "0",
                payload: null,
                uid: "2",
                hotkey: "hot-2",
                coldkey: null,
              },
              {
                shard: "9",
                payload: null,
                uid: "9",
                hotkey: "orphan",
                coldkey: null,
              },
              {
                shard: "0",
                payload: null,
                uid: "1",
                hotkey: "hot-1",
                coldkey: "cold",
              },
            ]
      ) as Row[];
    },
    async first<Row>(sql: string, values: unknown[] = []) {
      calls.push(sql);
      expect(values).toEqual([7]);
      expect(sql).toContain("subnet_ownership");
      expect(sql).not.toContain("miner_burned");
      return { owner_hotkey: owner, owner_coldkey: ownerColdkey } as Row;
    },
  };
  const store = createPgNeuronSnapshotStore({ read }, decoder);
  return {
    store,
    calls,
    mode: (value: typeof mode) => {
      mode = value;
    },
    owner: (value: typeof owner) => {
      owner = value;
    },
    ownerColdkey: (value: typeof ownerColdkey) => {
      ownerColdkey = value;
    },
  };
}

test("native selection is explicit and invalid capabilities fail closed", () => {
  for (const value of [undefined, null, 1, {}])
    expect(selectedNeuronSnapshotStore(value)).toBeNull();
  for (const value of [
    undefined,
    null,
    {},
    { subnetRows: 1 },
    { subnetRows() {} },
    { subnetRows() {}, burnOwner: 1 },
    { subnetRows() {}, burnHotkey() {} },
  ])
    expect(() =>
      selectedNeuronSnapshotStore({ NEURON_SNAPSHOT_STORE: value }),
    ).toThrow("Invalid");
  const f = fixture();
  expect(selectedNeuronSnapshotStore({ NEURON_SNAPSHOT_STORE: f.store })).toBe(
    f.store,
  );
});

test("normal subnet reader keeps last JSON keys, accepted identities, shard matching and filters", async () => {
  const f = fixture();
  const rows = await f.store.subnetRows(7, false);
  expect(rows.map((row) => [row.uid, row.hotkey, row.stake_tao])).toEqual([
    [1, "hot-1", 9],
    [2, "hot-2", null],
  ]);
  expect((await f.store.subnetRows(7, true)).map((row) => row.uid)).toEqual([
    2,
  ]);
  expect(f.calls.every((sql) => sql.includes("UNION ALL"))).toBe(true);
  f.mode("empty");
  expect(await f.store.subnetRows(7, false)).toEqual([]);
  f.mode("failure");
  await expect(f.store.subnetRows(7, false)).rejects.toThrow(
    "private connection failure",
  );
});

test("burn ownership is the owner's two keys, whatever MinerBurned reads (#13609)", async () => {
  const f = fixture();
  expect(await f.store.burnOwner(7)).toEqual({
    hotkey: "hot-1",
    coldkey: "cold",
  });
  f.owner(null);
  expect(await f.store.burnOwner(7)).toEqual({ hotkey: null, coldkey: "cold" });
  f.ownerColdkey("");
  expect(await f.store.burnOwner(7)).toBeNull();
  f.owner("hot-1");
  expect(await f.store.burnOwner(7)).toEqual({
    hotkey: "hot-1",
    coldkey: null,
  });
});

test("normal REST route reaches the native capability", async () => {
  const f = fixture();
  const env = { ...dataApiEnv(), NEURON_SNAPSHOT_STORE: f.store };
  const ctx = { waitUntil() {} } as unknown as ExecutionContext;
  const response = await worker.fetch(
    new Request("https://example.com/api/v1/subnets/7/metagraph"),
    env,
    ctx,
  );
  expect(response.status).toBe(200);
  expect(
    ((await response.json()) as { neuron_count: number }).neuron_count,
  ).toBe(2);
  const filtered = await worker.fetch(
    new Request(
      "https://example.com/api/v1/subnets/7/metagraph?validator_permit=true",
    ),
    env,
    ctx,
  );
  expect(filtered.status).toBe(200);
  expect(
    ((await filtered.json()) as { neuron_count: number }).neuron_count,
  ).toBe(1);
  f.mode("failure");
  const failed = await worker.fetch(
    new Request("https://example.com/api/v1/subnets/7/metagraph"),
    env,
    ctx,
  );
  expect(failed.status).toBe(502);
  expect(await failed.json()).toEqual({ error: "data query failed" });
});

test("a forwarded mechanism scope reads that mechanism's rows (#13162)", async () => {
  const asked: unknown[][] = [];
  let answer: Record<string, unknown>[] | null | undefined = [
    {
      uid: 3,
      hotkey: "hot-3",
      active: 1,
      validator_permit: 1,
      incentive: 1,
      weight_targets: [0, 5],
      weights: [65535, 7],
      bond_targets: [],
      bonds: [70000],
    },
  ];
  const store = {
    subnetRows: async () => [],
    burnOwner: async () => null,
    mechanismRows: async (...args: unknown[]) => {
      asked.push(args);
      if (answer === undefined) throw new Error("private connection failure");
      return answer;
    },
  };
  const env = { ...dataApiEnv(), NEURON_SNAPSHOT_STORE: store };
  const ctx = { waitUntil() {} } as unknown as ExecutionContext;
  const get = (path: string) =>
    worker.fetch(new Request(`https://example.com${path}`), env, ctx);

  const metagraph = await get(
    "/api/v1/subnets/7/metagraph?mechid=1&validator_permit=true",
  );
  expect(metagraph.status).toBe(200);
  const body = (await metagraph.json()) as {
    neurons: Record<string, unknown>[];
  };
  expect(body.neurons[0]).toMatchObject({
    uid: 3,
    weight_targets: [0, 5],
    weights: [65535, 7],
    bond_targets: [],
    // Not a list of u16s: served as unknown rather than as wrong numbers.
    bonds: null,
  });
  // One UID is read alone, by UID.
  const neuron = await get("/api/v1/subnets/7/neurons/3?mechid=1");
  expect(neuron.status).toBe(200);
  expect(
    ((await neuron.json()) as { neuron: Record<string, unknown> }).neuron,
  ).toMatchObject({ uid: 3, weights: [65535, 7] });
  expect(asked).toEqual([
    [7, 1, true],
    [7, 1, false, 3],
  ]);

  // A UID the mechanism has no row for is the detail's absent neuron.
  answer = [];
  const absent = await get("/api/v1/subnets/7/neurons/9?mechid=1");
  expect(absent.status).toBe(200);
  expect(((await absent.json()) as { neuron: unknown }).neuron).toBeNull();

  // A mechid the api Worker could not have forwarded is refused.
  for (const path of [
    "/api/v1/subnets/7/metagraph?mechid=16",
    "/api/v1/subnets/7/neurons/3?mechid=x",
  ])
    expect((await get(path)).status).toBe(400);

  // A store with nothing to answer declines rather than serve mechanism 0.
  answer = null;
  for (const path of [
    "/api/v1/subnets/7/metagraph?mechid=1",
    "/api/v1/subnets/7/neurons/3?mechid=1",
  ])
    expect((await get(path)).status).not.toBe(200);

  // A failing read is the opaque 502.
  answer = undefined;
  const failed = await get("/api/v1/subnets/7/neurons/3?mechid=1");
  expect(failed.status).toBe(502);
});
