// One parse per published object, shared by sha256 (#13565).
//
// GET /api/v1/surfaces measured 6.0 s in production: every request moved the
// whole ~4.26 MB registry object out of registry.publication_objects and
// parsed it again, because only the manifest was memoized. These tests count
// object reads: a second request for one publication must read nothing, and a
// new publication must be read once.
import assert from "node:assert/strict";
import { afterEach, test, vi } from "vitest";
import {
  readRegistryKvShared,
  registryManifestKey,
  registryObjectKey,
  SHARED_OBJECT_BUDGET_BYTES,
  SHARED_OBJECT_MAX_BYTES,
} from "../src/registry-kv.ts";
import { resetModuleState } from "../src/module-state-registry.ts";
import type { AppKv } from "../src/app-kv.ts";
import { readArtifact } from "../workers/storage.ts";
import { handleRequest } from "../workers/api.ts";
import { mockEnv, type Row } from "./row-type.ts";

const CURRENT = "a".repeat(64);
const PREVIOUS = "b".repeat(64);
const OBJECT = "c".repeat(64);
const PATH = "/metagraph/surfaces.json";

function encoded(value: unknown): ArrayBuffer {
  return new TextEncoder().encode(JSON.stringify(value)).buffer as ArrayBuffer;
}

/** A JSON object of exactly `size` bytes. */
function sized(size: number): ArrayBuffer {
  const shell = JSON.stringify({ surfaces: [""] }).length;
  return encoded({ surfaces: ["x".repeat(size - shell)] });
}

const surfaces = [
  { id: "sn-1-api", kind: "openapi", name: "Alpha" },
  { id: "sn-2-site", kind: "website", name: "Beta" },
  { id: "sn-3-api", kind: "openapi", name: "Gamma" },
];
const body = encoded({ generated_at: "1970-01-01T00:00:00Z", surfaces });

function store(
  objects: Record<string, ArrayBuffer | null> = { [OBJECT]: body },
) {
  const values = new Map<string, unknown>();
  const manifest = (artifacts: Record<string, string>) => ({
    version: 1,
    artifacts: Object.entries(artifacts).map(([path, sha256]) => ({
      path,
      sha256,
      size_bytes: (objects[sha256] ?? new ArrayBuffer(1)).byteLength,
    })),
  });
  values.set(registryManifestKey(CURRENT), manifest({ [PATH]: OBJECT }));
  for (const [sha256, bytes] of Object.entries(objects))
    values.set(registryObjectKey(sha256), bytes);
  const get = vi.fn(
    async (key: string): Promise<unknown> => values.get(key) ?? null,
  );
  const objectReads = () =>
    get.mock.calls.filter(([key]) => key.startsWith("registry:v1:object:"))
      .length;
  const kv = { get } as unknown as Pick<AppKv, "get">;
  return { kv, get, values, manifest, objectReads };
}

const pointer = { registry_manifest_sha256: CURRENT };

afterEach(() => {
  resetModuleState();
  vi.useRealTimers();
});

test("a second read of one publication's object does no store read, and the object is frozen", async () => {
  const { kv, objectReads } = store();
  const first = await readRegistryKvShared(kv, pointer, PATH);
  const second = await readRegistryKvShared(kv, pointer, PATH);
  assert.ok(first.ok && second.ok);
  assert.equal(first.resolution, "manifest");
  assert.equal(first.source, "kv");
  assert.equal(objectReads(), 1);
  assert.equal(first.data, second.data);
  assert.deepEqual(first.data, {
    generated_at: "1970-01-01T00:00:00Z",
    surfaces,
  });
  const shared = first.data as { surfaces: Row[] };
  assert.throws(() => shared.surfaces.push({}), TypeError);
  assert.throws(() => {
    shared.surfaces[0]!.name = "changed";
  }, TypeError);
});

test("concurrent cold reads share one store read", async () => {
  const { kv, objectReads } = store();
  const reads = await Promise.all(
    Array.from({ length: 5 }, () => readRegistryKvShared(kv, pointer, PATH)),
  );
  assert.ok(reads.every((read) => read.ok));
  assert.equal(objectReads(), 1);
});

test("a new publication is read once, and its predecessor is no longer served", async () => {
  const next = "d".repeat(64);
  const nextManifest = "e".repeat(64);
  const nextBody = encoded({ surfaces: [{ id: "sn-4-api" }] });
  const { kv, values, manifest, objectReads } = store({
    [OBJECT]: body,
    [next]: nextBody,
  });
  values.set(registryManifestKey(nextManifest), manifest({ [PATH]: next }));
  await readRegistryKvShared(kv, pointer, PATH);
  const moved = { registry_manifest_sha256: nextManifest };
  const first = await readRegistryKvShared(kv, moved, PATH);
  const second = await readRegistryKvShared(kv, moved, PATH);
  assert.ok(first.ok && second.ok);
  assert.deepEqual(first.data, { surfaces: [{ id: "sn-4-api" }] });
  assert.equal(objectReads(), 2);
});

test("retained objects stay within the byte budget, coldest evicted first", async () => {
  const size = 7 * 1024 * 1024;
  assert.ok(size <= SHARED_OBJECT_MAX_BYTES);
  const count = Math.floor(SHARED_OBJECT_BUDGET_BYTES / size) + 1;
  const shas = Array.from({ length: count }, (_, i) => String(i).repeat(64));
  const objects = Object.fromEntries(shas.map((sha) => [sha, sized(size)]));
  const { kv, values, manifest, objectReads } = store(objects);
  const pointers = shas.map((sha, i) => {
    const digest = `f${i}`.padEnd(64, "0");
    values.set(registryManifestKey(digest), manifest({ [PATH]: sha }));
    return { registry_manifest_sha256: digest };
  });
  for (const selected of pointers)
    assert.ok((await readRegistryKvShared(kv, selected, PATH)).ok);
  assert.equal(objectReads(), count);
  // The newest is retained; the oldest went when the budget was exceeded.
  await readRegistryKvShared(kv, pointers.at(-1)!, PATH);
  assert.equal(objectReads(), count);
  await readRegistryKvShared(kv, pointers[0]!, PATH);
  assert.equal(objectReads(), count + 1);
});

test("an object above the per-object ceiling is parsed per read and never retained", async () => {
  const big = sized(SHARED_OBJECT_MAX_BYTES + 1);
  const { kv, objectReads } = store({ [OBJECT]: big });
  const first = await readRegistryKvShared(kv, pointer, PATH);
  const second = await readRegistryKvShared(kv, pointer, PATH);
  assert.ok(first.ok && second.ok);
  assert.notEqual(first.data, second.data);
  assert.ok(Object.isFrozen(first.data));
  assert.equal(objectReads(), 2);
});

test("a missing oversized object falls back to the previous complete publication", async () => {
  const big = sized(SHARED_OBJECT_MAX_BYTES + 1);
  const { kv, values, manifest } = store({ [OBJECT]: big });
  values.set(registryObjectKey(OBJECT), null);
  const old = "9".repeat(64);
  values.set(registryObjectKey(old), body);
  values.set(registryManifestKey(PREVIOUS), {
    ...manifest({}),
    artifacts: [{ path: PATH, sha256: old, size_bytes: body.byteLength }],
  });
  const read = await readRegistryKvShared(
    kv,
    { ...pointer, registry_previous_manifest_sha256: PREVIOUS },
    PATH,
  );
  assert.ok(read.ok);
  assert.equal(read.resolution, "fallback");
  assert.deepEqual((read.data as { surfaces: Row[] }).surfaces, surfaces);
});

test("a missing object is read again once it propagates, not pinned as absent", async () => {
  const { kv, values, objectReads } = store();
  values.set(registryObjectKey(OBJECT), null);
  const gap = await readRegistryKvShared(kv, pointer, PATH);
  assert.equal(gap.ok, false);
  if (gap.ok) throw new Error("unexpected hit");
  assert.equal(gap.code, "registry_unavailable");
  values.set(registryObjectKey(OBJECT), body);
  assert.ok((await readRegistryKvShared(kv, pointer, PATH)).ok);
  assert.equal(objectReads(), 2);
});

test("a failed object read is forgotten and retried", async () => {
  const { kv, get, objectReads } = store();
  get.mockImplementationOnce(async () => ({
    version: 1,
    artifacts: [{ path: PATH, sha256: OBJECT, size_bytes: body.byteLength }],
  }));
  get.mockRejectedValueOnce(new Error("temporary"));
  assert.equal((await readRegistryKvShared(kv, pointer, PATH)).ok, false);
  assert.ok((await readRegistryKvShared(kv, pointer, PATH)).ok);
  assert.equal(objectReads(), 2);
});

test("a manifest that states another size for one sha256 is not answered from the memo", async () => {
  const { kv, values, objectReads } = store();
  await readRegistryKvShared(kv, pointer, PATH);
  values.set(registryManifestKey(PREVIOUS), {
    version: 1,
    artifacts: [
      { path: PATH, sha256: OBJECT, size_bytes: body.byteLength + 1 },
    ],
  });
  const read = await readRegistryKvShared(
    kv,
    { registry_manifest_sha256: PREVIOUS },
    PATH,
  );
  assert.equal(read.ok, false);
  assert.equal(objectReads(), 2);
  // The mismatched read dropped the retained parse; the original publication
  // reads its object once more and then shares it again.
  assert.ok((await readRegistryKvShared(kv, pointer, PATH)).ok);
  assert.ok((await readRegistryKvShared(kv, pointer, PATH)).ok);
  assert.equal(objectReads(), 3);
});

test("readArtifact shares only when asked, and a removed path is still a 404", async () => {
  const { kv, values, objectReads } = store();
  values.set("metagraph:latest", pointer);
  const env = mockEnv({ METAGRAPH_CONTROL: kv });
  const shared = await readArtifact(env, PATH, { shared: true });
  const again = await readArtifact(env, PATH, { shared: true });
  assert.ok(shared.ok && again.ok);
  assert.equal(shared.data, again.data);
  assert.equal(shared.storage_tier, "kv");
  assert.equal(objectReads(), 1);
  const own = await readArtifact(env, PATH);
  assert.ok(own.ok);
  assert.notEqual(own.data, shared.data);
  assert.equal(Object.isFrozen(own.data), false);
  assert.equal(objectReads(), 2);
  const removed = await readArtifact(env, "/metagraph/removed.json", {
    shared: true,
  });
  assert.equal(removed.ok, false);
  if (removed.ok) throw new Error("unexpected hit");
  assert.equal(removed.status, 404);
});

test("a shared read with no registry pointer takes the R2 path unchanged", async () => {
  const r2Get = vi.fn(async () => ({
    body: null,
    json: async () => ({ surfaces }),
  }));
  const env = mockEnv({
    METAGRAPH_CONTROL: { get: async () => ({ latest_prefix: "latest/" }) },
    METAGRAPH_ARCHIVE: { get: r2Get },
  });
  const read = await readArtifact(env, PATH, { shared: true });
  assert.ok(read.ok);
  assert.equal(read.source, "r2");
  assert.equal(r2Get.mock.calls.length, 1);
});

test("a hung shared read is bounded like an R2 read, and is not the answer after the store recovers", async () => {
  const { kv, get, values, objectReads } = store();
  values.set("metagraph:latest", pointer);
  let hung = true;
  get.mockImplementation(async (key) =>
    hung && key === registryObjectKey(OBJECT)
      ? new Promise(() => {})
      : (values.get(key) ?? null),
  );
  vi.useFakeTimers();
  const env = mockEnv({ METAGRAPH_CONTROL: kv, METAGRAPH_R2_TIMEOUT_MS: "5" });
  // Two waiters on one stalled read: each gives up on its own bound, and the
  // second finds the read already forgotten.
  const pending = Promise.all([
    readArtifact(env, PATH, { shared: true }),
    readArtifact(env, PATH, { shared: true }),
  ]);
  await vi.advanceTimersByTimeAsync(6);
  for (const read of await pending) {
    assert.equal(read.ok, false);
    if (read.ok) throw new Error("unexpected hit");
    assert.equal(read.code, "registry_timeout");
  }
  assert.equal(objectReads(), 1);
  hung = false;
  const recovered = await readArtifact(env, PATH, { shared: true });
  assert.ok(recovered.ok);
  assert.deepEqual((recovered.data as { surfaces: Row[] }).surfaces, surfaces);
  assert.equal(objectReads(), 2);
});

test("GET /api/v1/surfaces reads its registry object once across differently-shaped requests", async () => {
  const { kv, values, objectReads } = store();
  values.set("metagraph:latest", pointer);
  const env = mockEnv({ METAGRAPH_CONTROL: kv });
  const served: Row[][] = [];
  for (const query of [
    "",
    "?limit=1",
    "?sort=name&order=desc",
    "?kind=openapi",
  ]) {
    const response = await handleRequest(
      new Request(`https://api.metagraph.sh/api/v1/surfaces${query}`, {
        headers: { "cf-connecting-ip": "203.0.113.7" },
      }),
      env,
      {},
    );
    assert.equal(response.status, 200, query);
    const envelope = (await response.json()) as { data: { surfaces: Row[] } };
    served.push(envelope.data.surfaces);
  }
  assert.equal(objectReads(), 1);
  assert.deepEqual(served[0], surfaces);
  assert.deepEqual(served[1], [surfaces[0]]);
  assert.deepEqual(
    served[2]!.map((row) => row.name),
    ["Gamma", "Beta", "Alpha"],
  );
  assert.deepEqual(
    served[3]!.map((row) => row.id),
    ["sn-1-api", "sn-3-api"],
  );
  // Sorting and filtering copied: the shared rows are still in publish order.
  const again = await readRegistryKvShared(kv, pointer, PATH);
  assert.ok(again.ok);
  assert.deepEqual((again.data as { surfaces: Row[] }).surfaces, surfaces);
});
