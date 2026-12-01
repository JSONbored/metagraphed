import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { beforeEach, afterEach, test, vi } from "vitest";
import { z } from "zod";
import {
  loadNativeProjectionManifest,
  validateNativeProjectionManifest,
  readNativeProjectionObject,
  nativeProjectionsEnabled,
  isNativeProjectionKey,
  NATIVE_PROJECTION_FILES,
  NATIVE_PROJECTION_STALE_MS,
} from "../src/native-projection-store.ts";
import { readArtifactObject } from "../src/projection-store.ts";
import {
  PROJECTION_LANES,
  PROJECTION_NETWORKS,
  runProjectionLanes,
  projectionKey,
} from "../src/projection-lanes.ts";
import * as axonProjection from "../src/axon-removals-loader.ts";
import { resetModuleState } from "../src/module-state-registry.ts";
import type { ChainNetworkId } from "../src/chain-network.ts";
import type { NativeProjectionManifest } from "../src/native-projection-store.ts";
import { retainedProjectionCases } from "./helpers/retained-projection-contract.ts";

type ObjectFixture = { raw: string; etag: string; size: number };
const objects: Record<string, ObjectFixture> = JSON.parse(
  gunzipSync(
    readFileSync(
      new URL("./fixtures/native-projections/serving.json.gz", import.meta.url),
    ),
  ).toString(),
);
const currentKey = (network: ChainNetworkId) =>
  `metagraph/native-projections/v1/${network}/current.json`;
const proof = (network: ChainNetworkId = "mainnet") =>
  JSON.parse(objects[currentKey(network)].raw);
const now = proof().generatedAt as number;
function fixture() {
  const records = structuredClone(objects);
  const gets: string[] = [];
  const bucket = {
    async get(key: string) {
      gets.push(key);
      const value = records[key];
      return value
        ? {
            ...value,
            async json() {
              return JSON.parse(value.raw);
            },
          }
        : null;
    },
  };
  return {
    records,
    gets,
    bucket,
    env: { NATIVE_PROJECTIONS: "enabled", METAGRAPH_ARCHIVE: bucket },
  };
}
beforeEach(() => {
  resetModuleState();
  vi.spyOn(Date, "now").mockReturnValue(now);
});
afterEach(() => vi.restoreAllMocks());

test("actual retained producer plans preserve their complete provenance through the public reader", async () => {
  assert.equal(retainedProjectionCases.length, 6);
  for (const { network, scenario, plan, manifest } of retainedProjectionCases) {
    assert.deepEqual(
      validateNativeProjectionManifest(manifest, network),
      manifest,
      scenario,
    );
    const { env, records } = fixture();
    const raw = JSON.stringify(manifest);
    records[currentKey(network)] = {
      raw,
      etag: "synthetic",
      size: Buffer.byteLength(raw),
    };
    const actual = await loadNativeProjectionManifest(env, network, true);
    assert.deepEqual(actual, manifest);
    assert.deepEqual(actual!.sources[0]!.retainedBlocks, plan.retainedBlocks);
  }
});

test("retained projection provenance rejects foreign state, unsupported lineage and unknown fields", () => {
  const blocks = (value: NativeProjectionManifest) => value.sources[0]!;
  const retained = (value: NativeProjectionManifest) =>
    blocks(value).retainedBlocks!;
  const state = (value: NativeProjectionManifest) => retained(value).state;
  const mutate: ((value: NativeProjectionManifest) => void)[] = [
    (value) => {
      value.sources[1]!.retainedBlocks = retained(value);
    },
    (value) => {
      state(value).network = 1;
    },
    (value) => {
      state(value).table_uuid = "99999999-2222-4333-8444-555555555555";
    },
    (value) => {
      state(value).generated_at = value.generatedAt + 1;
    },
    (value) => {
      state(value).source_files = 0;
    },
    (value) => {
      state(value).source_files = state(value).source_rows + 1;
    },
    (value) => {
      state(value).sequence = 0;
    },
    (value) => {
      state(value).sequence = blocks(value).sequence + 1;
    },
    (value) => {
      blocks(value).sequence = state(value).sequence + 1;
    },
    (value) => {
      retained(value).transitions[0]!.snapshot = state(value).snapshot;
    },
    (value) => {
      retained(value).transitions[0]!.rows = 0;
    },
    (value) => {
      retained(value).transitions[0]!.rows = state(value).source_rows + 1;
    },
    (value) => {
      retained(value).transitions[1]!.rows = state(value).source_rows - 1;
    },
    (value) => {
      blocks(value).snapshot = "999";
    },
    (value) => {
      retained(value).transitions = [];
      blocks(value).snapshot = state(value).snapshot;
    },
    (value) => {
      Object.assign(retained(value), { recoveryGeneration: "unknown" });
    },
    (value) => {
      Object.assign(state(value), { recoveryGeneration: "unknown" });
    },
    (value) => {
      Object.assign(retained(value).transitions[0]!, { parent: "unknown" });
    },
    (value) => {
      retained(value).databaseId = "invalid";
    },
    (value) => {
      Object.assign(retained(value).transitions[0]!, { operation: "delete" });
    },
    (value) => {
      state(value).source_rows = Number.MAX_SAFE_INTEGER + 1;
    },
    (value) => {
      retained(value).transitions = Array.from(
        { length: 10_001 },
        () => retained(value).transitions[0]!,
      );
    },
  ];
  for (const change of mutate) {
    const value = structuredClone(retainedProjectionCases[2]!.manifest);
    change(value);
    assert.equal(validateNativeProjectionManifest(value, "mainnet"), null);
  }
});

test("native producer manifests cover every canonical artifact and preserve its bytes", async () => {
  const { env, gets } = fixture();
  for (const network of ["mainnet", "testnet"] as const) {
    const manifest = await loadNativeProjectionManifest(env, network);
    assert.deepEqual(manifest, proof(network));
    assert.equal(manifest!.artifacts.length, NATIVE_PROJECTION_FILES.length);
    for (const lane of PROJECTION_LANES)
      assert.ok(
        manifest!.artifacts.some(
          (item) =>
            item.artifactKey === projectionKey(lane.artifactKey, network),
        ),
      );
    for (const item of manifest!.artifacts) {
      const base = `metagraph/projections/${item.artifactKey.split("/").at(-1)}`;
      assert.ok(isNativeProjectionKey(base));
      const body = await readArtifactObject(
        env,
        base,
        network,
        z.record(z.string(), z.unknown()),
      );
      assert.deepEqual(body, JSON.parse(objects[item.object.key].raw));
    }
    assert.equal(gets.filter((key) => key === currentKey(network)).length, 1);
  }
  assert.ok(
    gets.every((key) => key.startsWith("metagraph/native-projections/")),
  );
  assert.ok(nativeProjectionsEnabled(env));
  assert.equal(nativeProjectionsEnabled(null), false);
  assert.equal(
    isNativeProjectionKey("metagraph/projections/another.json"),
    false,
  );
});

test("manifest identity and complete census reject cross-network, foreign and partial generations", () => {
  assert.equal(validateNativeProjectionManifest({}, "mainnet"), null);
  const mutate = [
    (p: ReturnType<typeof proof>) => {
      p.network = "testnet";
    },
    (p: ReturnType<typeof proof>) => {
      p.sources[1] = p.sources[0];
    },
    (p: ReturnType<typeof proof>) => {
      p.sources[0].network = "testnet";
    },
    (p: ReturnType<typeof proof>) => {
      p.sources[0].cutoff++;
    },
    (p: ReturnType<typeof proof>) => {
      p.artifacts[1] = p.artifacts[0];
    },
    (p: ReturnType<typeof proof>) => {
      p.artifacts[0].object.key += "bad";
    },
    (p: ReturnType<typeof proof>) => {
      p.artifacts[0].artifactKey = "foreign.json";
    },
    (p: ReturnType<typeof proof>) => {
      p.artifacts.pop();
    },
  ];
  for (const change of mutate) {
    const value = proof();
    change(value);
    assert.equal(validateNativeProjectionManifest(value, "mainnet"), null);
  }
});

test("selection cache is bounded and a fresh ownership check bypasses it", async () => {
  const { env, records, gets } = fixture();
  assert.ok(await loadNativeProjectionManifest(env, "mainnet"));
  records[currentKey("mainnet")].raw = "{}";
  assert.ok(await loadNativeProjectionManifest(env, "mainnet"));
  assert.equal(gets.length, 1);
  vi.mocked(Date.now).mockReturnValue(now + 30_001);
  assert.equal(await loadNativeProjectionManifest(env, "mainnet"), null);
  records[currentKey("mainnet")].raw = objects[currentKey("mainnet")].raw;
  assert.ok(await loadNativeProjectionManifest(env, "mainnet", true));
  assert.equal(gets.length, 3);
  resetModuleState();
  assert.ok(await loadNativeProjectionManifest(env, "mainnet"));
  assert.equal(gets.length, 4);
});

test("native analytics bind runtime correction provenance to the account table and network", () => {
  for (const network of ["mainnet", "testnet"] as const) {
    const value = proof(network);
    const source = value.sources.find(
      (s: { table: string }) => s.table === "account_events",
    );
    source.runtimeCuration = {
      key: `metagraph/runtime-account-curation/v1/${network}/${"a".repeat(64)}/manifest.json`,
      etag: "qualified",
      bytes: 1024,
    };
    assert.deepEqual(validateNativeProjectionManifest(value, network), value);
    source.runtimeCuration.key = source.runtimeCuration.key.replace(
      `/${network}/`,
      "/foreign/",
    );
    assert.equal(validateNativeProjectionManifest(value, network), null);
    source.runtimeCuration.key = `metagraph/runtime-account-curation/v1/${network}/${"a".repeat(64)}/manifest.json`;
    const other = value.sources.find(
      (s: { table: string }) => s.table === "blocks",
    );
    other.runtimeCuration = source.runtimeCuration;
    assert.equal(validateNativeProjectionManifest(value, network), null);
  }
});

test("missing, oversized and unreadable native proofs decline without a legacy read", async () => {
  assert.equal(await loadNativeProjectionManifest(undefined, "mainnet"), null);
  assert.equal(
    await loadNativeProjectionManifest({ METAGRAPH_ARCHIVE: {} }, "mainnet"),
    null,
  );
  for (const size of [undefined, 0, 65537]) {
    const { env, records } = fixture();
    records[currentKey("mainnet")].size = size as number;
    assert.equal(await loadNativeProjectionManifest(env, "mainnet"), null);
  }
  const { env, records, gets } = fixture();
  delete records[currentKey("mainnet")];
  assert.equal(
    await readArtifactObject(
      env,
      "metagraph/projections/chain-fees.json",
      "mainnet",
      z.object({ windows: z.unknown() }),
    ),
    null,
  );
  assert.deepEqual(gets, [currentKey("mainnet")]);
  env.METAGRAPH_ARCHIVE.get = async () => {
    throw new Error("unavailable");
  };
  assert.equal(await loadNativeProjectionManifest(env, "mainnet", true), null);
});

test("immutable descriptors and capture timestamps fence every selected body", async () => {
  for (const kind of [
    "missing",
    "etag",
    "size",
    "timestamp",
    "null",
    "json",
    "schema",
  ]) {
    const { env, records } = fixture();
    const selected = proof().artifacts[0];
    if (kind === "missing") delete records[selected.object.key];
    else if (kind === "etag") records[selected.object.key].etag = "changed";
    else if (kind === "size") records[selected.object.key].size++;
    else if (kind === "timestamp") records[selected.object.key].raw = "{}";
    else if (kind === "null") records[selected.object.key].raw = "null";
    else if (kind === "json") records[selected.object.key].raw = "{";
    assert.equal(
      await readArtifactObject<unknown>(
        env,
        selected.artifactKey,
        "mainnet",
        kind === "schema" ? z.string() : z.object({ summary: z.unknown() }),
      ),
      null,
    );
  }
  const { env } = fixture();
  assert.equal(
    await readNativeProjectionObject(
      env,
      "metagraph/projections/unknown.json",
      "mainnet",
    ),
    null,
  );
});

test("native ownership leaves unrelated projections on their existing reader", async () => {
  const { env, records, gets } = fixture();
  const key = "metagraph/projections/unrelated.json";
  records[key] = { raw: '{"value":17}', etag: "e", size: 12 };
  assert.deepEqual(
    await readArtifactObject(
      env,
      key,
      "mainnet",
      z.object({ value: z.number() }),
    ),
    { value: 17 },
  );
  assert.deepEqual(gets, [key]);
});

test("scheduled native ownership never issues SQL, writes artifacts, or hides a stale producer", async () => {
  const { env, records } = fixture();
  const request = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
    throw new Error("SQL forbidden");
  });
  const errors: unknown[] = [];
  const recordException = async (_env: unknown, item: unknown) => {
    errors.push(item);
    return true;
  };
  let result = await runProjectionLanes(env as unknown as Env, {
    recordException,
  });
  assert.equal(result.ok, true);
  assert.equal(
    Object.keys(result.lanes).length,
    PROJECTION_LANES.length * PROJECTION_NETWORKS.length,
  );
  assert.equal(errors.length, 0);
  // A chain nothing ingests is not projected, so its manifest is never read.
  records[currentKey("testnet")].raw = "{}";
  result = await runProjectionLanes(env as unknown as Env, { recordException });
  assert.equal(result.ok, true);
  assert.equal("chain-fees:testnet" in result.lanes, false);
  assert.equal(errors.length, 0);
  // The ingested chain's unreadable manifest is reported and fails the tick.
  records[currentKey("mainnet")].raw = "{}";
  result = await runProjectionLanes(env as unknown as Env, { recordException });
  assert.equal(result.ok, false);
  assert.equal(result.lanes["chain-fees"], null);
  assert.equal(errors.length, 1);
  records[currentKey("mainnet")].raw = objects[currentKey("mainnet")].raw;
  vi.mocked(Date.now).mockReturnValue(now + NATIVE_PROJECTION_STALE_MS + 1);
  result = await runProjectionLanes(env as unknown as Env, { recordException });
  assert.equal(result.ok, false);
  assert.ok(Object.values(result.lanes).every((value) => value === null));
  vi.mocked(Date.now).mockReturnValue(now - 1);
  assert.equal(
    (await runProjectionLanes(env as unknown as Env, { recordException })).ok,
    false,
  );
  // Exercise the production recorder too; with no telemetry binding it must remain quiet.
  assert.equal((await runProjectionLanes(env as unknown as Env)).ok, false);
  assert.equal(request.mock.calls.length, 0);
});

test("a failed axon refresh reports failure while existing native lanes remain readable", async () => {
  vi.spyOn(Date, "now").mockReturnValue(now);
  const { env } = fixture();
  const baseline = await runProjectionLanes(env as unknown as Env);
  const refresh = vi.spyOn(axonProjection, "refreshAxonRemovalProjection");
  const recordException = vi.fn(async () => true);
  for (const failure of [
    new Error("source read failed"),
    "storage unavailable",
  ]) {
    refresh.mockRejectedValueOnce(failure);
    const result = await runProjectionLanes(env as unknown as Env, {
      recordException,
    });
    assert.equal(result.ok, false);
    assert.deepEqual(result.lanes, baseline.lanes);
    assert.equal(
      recordException.mock.calls.length,
      failure instanceof Error ? 1 : 2,
    );
  }
  refresh.mockRejectedValueOnce(new Error("source read failed"));
  assert.equal((await runProjectionLanes(env as unknown as Env)).ok, false);
});
