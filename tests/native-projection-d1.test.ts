import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { gzipSync, gunzipSync } from "node:zlib";
import { afterEach, beforeEach, test, vi } from "vitest";
import { nativeProjectionD1 } from "../src/native-projection-d1.ts";
import {
  loadNativeProjectionManifest,
  readNativeProjectionObject,
} from "../src/native-projection-store.ts";
import { resetModuleState } from "../src/module-state-registry.ts";
import { readArtifactObject } from "../src/projection-store.ts";
import { z } from "zod";
import { runProjectionStalenessWatchdog } from "../src/projection-staleness-watchdog.ts";
import { requestTimings, withRequestTiming } from "../src/request-timing.ts";
import { retainedProjectionCases } from "./helpers/retained-projection-contract.ts";

const databases: DatabaseSync[] = [];
beforeEach(() => resetModuleState());
afterEach(() => {
  vi.restoreAllMocks();
  databases.splice(0).forEach((db) => db.close());
});
const hash = (raw: Buffer, algorithm = "sha256") =>
  createHash(algorithm).update(raw).digest("hex");
function fixture(wait = async () => {}) {
  const sql = new DatabaseSync(":memory:");
  databases.push(sql);
  sql.exec(
    readFileSync(
      new URL("../migrations/d1/0027_generated_artifacts.sql", import.meta.url),
      "utf8",
    ),
  );
  const reads: string[] = [];
  const queries: string[][] = [];
  const db = {
    async batch() {
      throw new Error("Unexpected batch query");
    },
    prepare(text: string) {
      return {
        bind(...keys: string[]) {
          return {
            async all() {
              await wait();
              reads.push(...keys);
              queries.push(keys);
              return {
                // A D1 result need not match the requested key order.
                results: sql
                  .prepare(text)
                  .all(...keys)
                  .reverse(),
                meta: { timings: { sql_duration_ms: 1 } },
              };
            },
          };
        },
      };
    },
  } as unknown as Pick<D1Database, "prepare" | "batch">;
  function put(key: string, value: unknown) {
    sql
      .prepare("INSERT OR REPLACE INTO generated_artifacts VALUES(?,?,?)")
      .run(key, JSON.stringify(value), "2026-09-27T00:00:00Z");
  }
  function seed(key: string, raw: Buffer) {
    const compressed = gzipSync(raw);
    const descriptor = {
      format: "gzip-json-v1",
      bytes: raw.length,
      compressedBytes: compressed.length,
      parts: Math.ceil(compressed.length / 65_536),
      etag: hash(raw, "md5"),
      sha256: hash(raw),
    };
    for (let index = 0; index < descriptor.parts; index++)
      put(`${key}/chunks/${index}`, {
        data: compressed
          .subarray(index * 65_536, (index + 1) * 65_536)
          .toString("base64"),
      });
    put(key, descriptor);
    return descriptor;
  }
  return { sql, db, reads, queries, put, seed, store: nativeProjectionD1(db) };
}

const objects: Record<string, { raw: string; etag: string; size: number }> =
  JSON.parse(
    gunzipSync(
      readFileSync(
        new URL(
          "./fixtures/native-projections/serving.json.gz",
          import.meta.url,
        ),
      ),
    ).toString(),
  );
const currentKey = (network: string) =>
  `metagraph/native-projections/v1/${network}/current.json`;
const immutableKey = (generation: number) =>
  `metagraph/native-projections/v1/mainnet/${generation.toString(16).padStart(64, "0")}/chain-stake-flow.json`;

test("actual retained producer D1 rows restore through the public projection reader", async () => {
  for (const { network, manifest, plan, readback } of retainedProjectionCases) {
    const { db, put } = fixture();
    for (const row of readback.rows) put(row.key, JSON.parse(row.payload));
    const env = {
      NATIVE_PROJECTIONS: "enabled",
      D1_STATE: db,
      METAGRAPH_ARCHIVE: {
        get: async () => {
          throw new Error("Unexpected legacy read");
        },
      },
    };
    const selected = await loadNativeProjectionManifest(env, network, true);
    assert.deepEqual(selected, manifest);
    assert.deepEqual(selected!.sources[0]!.retainedBlocks, plan.retainedBlocks);
    assert.deepEqual(
      await readNativeProjectionObject(
        env,
        "metagraph/projections/blocks-summary.json",
        network,
      ),
      readback.expectedBody,
    );
  }
});

test("concurrent and repeated immutable reads share verified bytes without sharing mutable JSON", async () => {
  const { db, seed, store, queries } = fixture();
  const key = immutableKey(1);
  const expected = { data: { amount: "18446744073709551615", name: "界🌍" } };
  seed(key, Buffer.from(JSON.stringify(expected)));
  const results = await Promise.all(
    Array.from({ length: 8 }, () => nativeProjectionD1(db).get(key)),
  );
  assert.equal(queries.length, 2);
  for (const result of results)
    assert.deepEqual(await result!.json(), expected);
  const changed = (await results[0]!.json()) as typeof expected;
  changed.data.name = "changed by caller";
  assert.deepEqual(await (await store.get(key))!.json(), expected);
  assert.equal(queries.length, 2);
  seed(immutableKey(2), Buffer.from('{"generation":2}'));
  assert.deepEqual(await (await store.get(immutableKey(2)))!.json(), {
    generation: 2,
  });
  const other = fixture();
  other.seed(key, Buffer.from('{"database":"other"}'));
  assert.deepEqual(await (await other.store.get(key))!.json(), {
    database: "other",
  });
});

test("expiry rechecks storage and absent or damaged immutable reads can recover immediately", async () => {
  let now = Date.now();
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const { seed, store, put, queries } = fixture();
  const key = immutableKey(1);
  assert.equal(await store.get(key), null);
  assert.equal(await store.get(key), null);
  assert.equal(queries.length, 2);
  const descriptor = seed(key, Buffer.from('{"generation":1}'));
  put(key, { ...descriptor, sha256: "0".repeat(64) });
  await assert.rejects(store.get(key), /identity/);
  put(key, descriptor);
  assert.deepEqual(await (await store.get(key))!.json(), { generation: 1 });
  now += 30_000;
  put(key, { ...descriptor, sha256: "0".repeat(64) });
  await assert.rejects(store.get(key), /identity/);
  put(key, descriptor);
  assert.deepEqual(await (await store.get(key))!.json(), { generation: 1 });
  put(currentKey("mainnet"), { generation: 1 });
  assert.deepEqual(await (await store.get(currentKey("mainnet")))!.json(), {
    generation: 1,
  });
  put(currentKey("mainnet"), { generation: 2 });
  assert.deepEqual(await (await store.get(currentKey("mainnet")))!.json(), {
    generation: 2,
  });
});

test("retained projection bytes stay within eight MiB and larger answers still work", async () => {
  const { seed, store, queries } = fixture();
  const raw = Buffer.from(
    JSON.stringify({ data: "x".repeat(5 * 1024 * 1024) }),
  );
  for (const generation of [1, 2]) {
    seed(immutableKey(generation), raw);
    await store.get(immutableKey(generation));
  }
  const count = queries.length;
  await store.get(immutableKey(2));
  assert.equal(queries.length, count);
  await store.get(immutableKey(1));
  assert.equal(queries.length, count + 2);
  const large = Buffer.from(
    JSON.stringify({ data: "y".repeat(8 * 1024 * 1024) }),
  );
  seed(immutableKey(3), large);
  for (let i = 0; i < 2; i++) {
    const before = queries.length;
    assert.equal((await store.get(immutableKey(3)))!.size, large.length);
    assert.equal(queries.length, before + 2);
  }
});

test("entry pressure uses recent access and bounds concurrent promises without masking failures", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const { seed, store, queries, put } = fixture(() => gate);
  for (let i = 0; i < 66; i++)
    seed(immutableKey(i), Buffer.from(`{"generation":${i}}`));
  put(immutableKey(0), { format: "damaged" });
  const pending = Array.from({ length: 66 }, (_, i) =>
    store.get(immutableKey(i)),
  );
  const settled = Promise.allSettled(pending);
  release();
  const results = await settled;
  assert.equal(results[0]!.status, "rejected");
  assert.ok(results.slice(1).every((result) => result.status === "fulfilled"));
  const before = queries.length;
  // Touch the oldest retained entry before inserting a new one.
  await store.get(immutableKey(2));
  assert.equal(queries.length, before);
  await store.get(immutableKey(1));
  assert.equal(queries.length, before + 2);
  await store.get(immutableKey(2));
  assert.equal(queries.length, before + 2);
  await store.get(immutableKey(3));
  assert.equal(queries.length, before + 4);
  seed(immutableKey(0), Buffer.from('{"repaired":true}'));
  assert.deepEqual(await (await store.get(immutableKey(0)))!.json(), {
    repaired: true,
  });
});

test("both networks retain every native projection through the real D1 schema, without R2 reads", async () => {
  const { db, put, seed } = fixture();
  const env = { D1_STATE: db, NATIVE_PROJECTIONS: "enabled" };
  for (const network of ["mainnet", "testnet"] as const) {
    const expected = JSON.parse(objects[currentKey(network)].raw);
    put(currentKey(network), expected);
    for (const item of expected.artifacts)
      seed(item.object.key, Buffer.from(objects[item.object.key].raw));
    assert.deepEqual(
      await loadNativeProjectionManifest(env, network),
      expected,
    );
    for (const item of expected.artifacts) {
      const key = `metagraph/projections/${item.artifactKey.split("/").at(-1)}`;
      assert.deepEqual(
        await readNativeProjectionObject(env, key, network),
        JSON.parse(objects[item.object.key].raw),
      );
      assert.deepEqual(
        await readArtifactObject(
          env,
          key,
          network,
          z.record(z.string(), z.unknown()),
        ),
        JSON.parse(objects[item.object.key].raw),
      );
    }
  }
});

test("compressed chunks restore exact multibyte JSON and large integer strings", async () => {
  const { seed, store } = fixture();
  const expected = {
    name: "界🌍",
    amount: "18446744073709551615",
    noise: randomBytes(100_000).toString("base64"),
  };
  const raw = Buffer.from(JSON.stringify(expected));
  const descriptor = seed("projection", raw);
  assert.ok(descriptor.parts > 1);
  const object = await store.get("projection");
  assert.equal(object!.size, raw.length);
  assert.equal(object!.etag, hash(raw, "md5"));
  assert.deepEqual(await object!.json(), expected);
  assert.equal(await store.get("missing"), null);
});

test("many chunks restore in bounded groups with exact ordering and request timing", async () => {
  const { seed, store, queries, reads } = fixture();
  const expected = {
    amount: "18446744073709551615",
    name: "界🌍",
    noise: randomBytes(1_300_000).toString("base64"),
  };
  const descriptor = seed("projection", Buffer.from(JSON.stringify(expected)));
  assert.ok(descriptor.parts > 16);
  await withRequestTiming(async () => {
    const object = await store.get("projection");
    assert.deepEqual(await object!.json(), expected);
    const calls = 1 + Math.ceil(descriptor.parts / 16);
    assert.equal(queries.length, calls);
    assert.equal(requestTimings()!.get("d1")!.count, calls);
    assert.deepEqual(requestTimings()!.get("d1_sql"), {
      count: calls,
      durationMs: calls,
    });
  });
  assert.equal(reads.length, 1 + descriptor.parts);
  assert.equal(new Set(reads).size, reads.length);
  assert.ok(queries.every((keys) => keys.length <= 16));
});

test("missing and damaged later chunk groups cannot acknowledge a restored object", async () => {
  for (const failure of ["missing", "damaged"] as const) {
    const { seed, store, sql, put } = fixture();
    const descriptor = seed(
      "projection",
      Buffer.from(
        JSON.stringify({ noise: randomBytes(1_300_000).toString("base64") }),
      ),
    );
    assert.ok(descriptor.parts > 16);
    if (failure === "missing")
      sql
        .prepare("DELETE FROM generated_artifacts WHERE key=?")
        .run("projection/chunks/16");
    else put("projection/chunks/16", { data: "" });
    await assert.rejects(store.get("projection"));
  }
});

test("corrupt, missing and oversized chunks fail without acknowledging a restored object", async () => {
  const mutations: Array<
    (
      f: ReturnType<typeof fixture>,
      d: ReturnType<ReturnType<typeof fixture>["seed"]>,
    ) => void
  > = [
    (f) => f.put("projection", { format: "unsupported" }),
    (f, d) => f.put("projection", { ...d, parts: 2 }),
    (f) => {
      f.sql
        .prepare("DELETE FROM generated_artifacts WHERE key=?")
        .run("projection/chunks/0");
    },
    (f) => f.put("projection/chunks/0", { data: null }),
    (f) => f.put("projection/chunks/0", { data: "a".repeat(87_385) }),
    (f) => f.put("projection/chunks/0", { data: "*" }),
    (f) => f.put("projection/chunks/0", { data: "" }),
    (f, d) =>
      f.put("projection/chunks/0", {
        data: Buffer.alloc(d.compressedBytes).toString("base64"),
      }),
    (f, d) => f.put("projection", { ...d, bytes: d.bytes - 1 }),
    (f, d) => f.put("projection", { ...d, bytes: d.bytes + 1 }),
    (f, d) => f.put("projection", { ...d, sha256: "0".repeat(64) }),
  ];
  for (const mutate of mutations) {
    const f = fixture();
    const descriptor = f.seed("projection", Buffer.from('{"retained":"界"}'));
    mutate(f, descriptor);
    await assert.rejects(f.store.get("projection"));
  }
  for (const raw of [Buffer.from("invalid json"), Buffer.from([0xff])]) {
    const f = fixture();
    f.seed("projection", raw);
    const object = await f.store.get("projection");
    await assert.rejects(object!.json());
  }
});

test("a D1-selected manifest never falls back after missing data or a database error", async () => {
  const { db, put, sql } = fixture();
  const expected = JSON.parse(objects[currentKey("mainnet")].raw);
  const r2Reads: string[] = [];
  const bucket = {
    async get(key: string) {
      r2Reads.push(key);
      const value = objects[key];
      return { ...value, json: async () => JSON.parse(value.raw) };
    },
  };
  const env = { D1_STATE: db, METAGRAPH_ARCHIVE: bucket };
  for (const unusable of [undefined, null, false, {}, { prepare: false }]) {
    resetModuleState();
    assert.deepEqual(
      await loadNativeProjectionManifest(
        { ...env, D1_STATE: unusable },
        "mainnet",
      ),
      expected,
    );
  }
  r2Reads.length = 0;
  resetModuleState();
  // Before this network is published, preserve the existing R2 owner.
  assert.deepEqual(
    await loadNativeProjectionManifest(env, "mainnet"),
    expected,
  );
  assert.equal(r2Reads.length, 1);
  put(currentKey("mainnet"), expected);
  assert.deepEqual(
    await loadNativeProjectionManifest(env, "mainnet", true),
    expected,
  );
  const key = `metagraph/projections/${expected.artifacts[0].artifactKey.split("/").at(-1)}`;
  assert.equal(await readNativeProjectionObject(env, key, "mainnet"), null);
  put(currentKey("mainnet"), { invalid: true });
  assert.equal(await loadNativeProjectionManifest(env, "mainnet", true), null);
  sql.exec("DROP TABLE generated_artifacts");
  assert.equal(await loadNativeProjectionManifest(env, "mainnet", true), null);
  assert.equal(r2Reads.length, 1);
});

for (const failure of [
  "none",
  "absent",
  "corrupt",
  "empty",
  "stale",
] as const) {
  test(`projection watchdog follows D1 ownership and preserves ${failure} verdict`, async () => {
    const { db, put, seed, reads } = fixture();
    const now = Math.max(
      ...["mainnet", "testnet"].map(
        (network) =>
          JSON.parse(objects[currentKey(network)].raw).generatedAt as number,
      ),
    );
    let legacyReads = 0;
    const env = {
      D1_STATE: db,
      NATIVE_PROJECTIONS: "enabled",
      METAGRAPH_ARCHIVE: {
        async get() {
          legacyReads++;
          throw new Error("Retired R2 projections must not be consulted");
        },
      },
    };
    for (const network of ["mainnet", "testnet"] as const) {
      const manifest = JSON.parse(objects[currentKey(network)].raw);
      if (failure === "stale" && network === "mainnet") {
        manifest.generatedAt = now - 5 * 3_600_000;
        for (const source of manifest.sources)
          source.cutoff = manifest.generatedAt - 90 * 86_400_000;
      }
      for (const item of manifest.artifacts) {
        const body = JSON.parse(objects[item.object.key].raw);
        body.generated_at = new Date(manifest.generatedAt).toISOString();
        const target =
          network === "mainnet" &&
          item.artifactKey.endsWith("/blocks-summary.json");
        if (target && failure === "empty") body.row_count = 0;
        if (target && failure === "absent") continue;
        const descriptor = seed(
          item.object.key,
          Buffer.from(JSON.stringify(body)),
        );
        item.object.etag = descriptor.etag;
        item.object.bytes = descriptor.bytes;
        if (target && failure === "corrupt")
          put(`${item.object.key}/chunks/0`, { data: "eA==" });
      }
      put(currentKey(network), manifest);
    }
    const messages: string[] = [];
    const result = await runProjectionStalenessWatchdog(env, {
      now: () => now,
      laneHealthDb: null,
      recordException: async (_env, event) => {
        messages.push(String(event.error));
        return true;
      },
    });
    assert.equal(result.ok, true);
    assert.equal(result.stale, failure !== "none");
    assert.equal(messages.length, failure === "none" ? 0 : 1);
    if (failure !== "none") assert.match(messages[0]!, /blocks-summary/);
    if (failure === "empty") assert.match(messages[0]!, /fresh, 0 rows/);
    if (failure === "stale") assert.match(messages[0]!, /5.0 h old/);
    assert.equal(legacyReads, 0);
    // The ingested chain's manifest is read once; testnet, which nothing
    // ingests, is not watched and not read.
    for (const [network, count] of [
      ["mainnet", 1],
      ["testnet", 0],
    ] as const)
      assert.equal(
        reads.filter((key) => key === currentKey(network)).length,
        count,
      );
  });
}

test("native projection watchdog reports absent generations without requiring an R2 binding", async () => {
  const { db } = fixture();
  const result = await runProjectionStalenessWatchdog(
    { D1_STATE: db, NATIVE_PROJECTIONS: "enabled" },
    {
      laneHealthDb: null,
      recordException: async () => true,
    },
  );
  assert.equal(result.ok, true);
  assert.equal(result.stale, true);
});
