import {
  RegistryDigestSchema,
  RegistryManifestSchema,
  type RegistryArtifact,
} from "../schemas-src/registry-kv.ts";
import { registerModuleStateReset } from "./module-state-registry.ts";
import type { AppKv } from "./app-kv.ts";

export const REGISTRY_KV_PREFIX = "registry:v1:";
export const registryObjectKey = (sha256: string): string =>
  `${REGISTRY_KV_PREFIX}object:${sha256}`;
export const registryManifestKey = (sha256: string): string =>
  `${REGISTRY_KV_PREFIX}manifest:${sha256}`;

export interface RegistryKvPointer {
  registry_manifest_sha256?: string;
  registry_previous_manifest_sha256?: string;
}

// Parsed JSON objects, shared by sha256 (#13565). An object is immutable and
// content-addressed, so one parse serves every request until its publication
// is superseded: before this, every GET /api/v1/surfaces moved the whole
// ~4.26 MB body out of registry.publication_objects and parsed it again. The
// budget counts stored bytes in least-recently-used order, so the memo holds
// a few large current objects, never a history of publications; an object
// larger than SHARED_OBJECT_MAX_BYTES is parsed per read and never retained.
export const SHARED_OBJECT_BUDGET_BYTES = 24 * 1024 * 1024;
export const SHARED_OBJECT_MAX_BYTES = 8 * 1024 * 1024;
const ABSENT = Symbol("absent");
interface SharedObject {
  value: Promise<unknown>;
  bytes: number;
}
let sharedObjects = new Map<string, SharedObject>();
let sharedBytes = 0;

type Index = Map<string, RegistryArtifact>;
// Four small immutable indexes per binding, never an unbounded history of runs.
let indexes = new WeakMap<Pick<AppKv, "get">, Map<string, Promise<Index>>>();
registerModuleStateReset("src/registry-kv.ts", () => {
  indexes = new WeakMap();
  sharedObjects = new Map();
  sharedBytes = 0;
});

async function manifestIndex(
  kv: Pick<AppKv, "get">,
  digest: string,
): Promise<Index> {
  RegistryDigestSchema.parse(digest);
  let cache = indexes.get(kv);
  if (!cache) {
    cache = new Map();
    indexes.set(kv, cache);
  }
  const cached = cache.get(digest);
  if (cached) return cached;
  const pending = (async () => {
    const raw = await kv.get(registryManifestKey(digest), { type: "json" });
    const manifest = RegistryManifestSchema.parse(raw);
    return new Map(manifest.artifacts.map((entry) => [entry.path, entry]));
  })();
  cache.set(digest, pending);
  if (cache.size > 4) cache.delete(cache.keys().next().value!);
  try {
    return await pending;
  } catch (error) {
    // A miss during propagation must be retried, not pinned for the isolate's life.
    cache.delete(digest);
    throw error;
  }
}

type RegistryKvMiss = {
  ok: false;
  status: number;
  code: string;
  message: string;
};

export type RegistryKvRead =
  | {
      ok: true;
      object: Response;
      source: "kv";
      storage_tier: "kv";
      resolution: "manifest" | "fallback";
    }
  | RegistryKvMiss;

export type RegistryKvSharedRead =
  | {
      ok: true;
      /** Deep-frozen and shared by every reader of this object: never mutate. */
      data: unknown;
      source: "kv";
      storage_tier: "kv";
      resolution: "manifest" | "fallback";
    }
  | RegistryKvMiss;

/** Walk the current generation, then the prior complete one, loading the
 * artifact's object with `load`; a null load is a propagation gap. Explicit
 * removal in a readable manifest is a 404: it must never resurrect an old
 * artifact from the previous publication. */
async function readGeneration<T>(
  kv: Pick<AppKv, "get">,
  pointer: RegistryKvPointer,
  artifactPath: string,
  load: (entry: RegistryArtifact) => Promise<T | null>,
): Promise<
  { ok: true; value: T; resolution: "manifest" | "fallback" } | RegistryKvMiss
> {
  const generations = [
    pointer.registry_manifest_sha256,
    pointer.registry_previous_manifest_sha256,
  ];
  for (const [index, digest] of generations.entries()) {
    if (!digest) continue;
    try {
      const manifest = await manifestIndex(kv, digest);
      const entry = manifest.get(artifactPath);
      if (!entry) {
        return {
          ok: false,
          status: 404,
          code: "artifact_not_found",
          message: `Artifact not found in registry: ${artifactPath}`,
        };
      }
      const value = await load(entry);
      if (value === null) continue;
      return {
        ok: true,
        value,
        resolution: index === 0 ? "manifest" : "fallback",
      };
    } catch {
      // Read/parse failures may be transient while the selected generation
      // propagates. No R2 read is allowed after the pointer selects KV.
    }
  }
  return {
    ok: false,
    status: 503,
    code: "registry_unavailable",
    message: "Published registry is temporarily unavailable.",
  };
}

async function objectBytes(
  kv: Pick<AppKv, "get">,
  entry: RegistryArtifact,
): Promise<ArrayBuffer | null> {
  const bytes = await kv.get(registryObjectKey(entry.sha256), {
    type: "arrayBuffer",
  });
  return bytes && bytes.byteLength === entry.size_bytes ? bytes : null;
}

/** Read one immutable generation, with the prior complete generation retained
 * for propagation gaps. */
export async function readRegistryKv(
  kv: Pick<AppKv, "get">,
  pointer: RegistryKvPointer,
  artifactPath: string,
): Promise<RegistryKvRead> {
  const read = await readGeneration(kv, pointer, artifactPath, (entry) =>
    objectBytes(kv, entry),
  );
  if (!read.ok) return read;
  return {
    ok: true,
    object: new Response(read.value),
    source: "kv",
    storage_tier: "kv",
    resolution: read.resolution,
  };
}

function forgetShared(sha256: string, record: SharedObject): void {
  if (sharedObjects.get(sha256) !== record) return;
  sharedObjects.delete(sha256);
  sharedBytes -= record.bytes;
}

/** Freeze a parsed JSON value whole, so a reader that would mutate the shared
 * object throws instead of changing it under every later request. */
function deepFreeze(value: unknown): unknown {
  const pending = [value];
  while (pending.length) {
    const next = pending.pop();
    if (next === null || typeof next !== "object") continue;
    Object.freeze(next);
    // A loop, not a spread: a long array would exceed the argument limit.
    for (const child of Object.values(next)) pending.push(child);
  }
  return value;
}

async function parsedObject(
  kv: Pick<AppKv, "get">,
  entry: RegistryArtifact,
): Promise<unknown> {
  const bytes = await objectBytes(kv, entry);
  if (!bytes) return ABSENT;
  return deepFreeze(JSON.parse(new TextDecoder().decode(bytes)));
}

async function sharedObject(
  kv: Pick<AppKv, "get">,
  entry: RegistryArtifact,
  timeoutMs: number | undefined,
): Promise<{ data: unknown } | null> {
  if (entry.size_bytes > SHARED_OBJECT_MAX_BYTES) {
    const data = await parsedObject(kv, entry);
    return data === ABSENT ? null : { data };
  }
  let record = sharedObjects.get(entry.sha256);
  if (record && record.bytes === entry.size_bytes) {
    // Most recently used moves last, so eviction takes the coldest first.
    sharedObjects.delete(entry.sha256);
    sharedObjects.set(entry.sha256, record);
  } else {
    if (record) forgetShared(entry.sha256, record);
    record = { value: parsedObject(kv, entry), bytes: entry.size_bytes };
    sharedObjects.set(entry.sha256, record);
    sharedBytes += record.bytes;
    while (sharedBytes > SHARED_OBJECT_BUDGET_BYTES && sharedObjects.size > 1) {
      const [oldest, evicted] = sharedObjects.entries().next().value!;
      forgetShared(oldest, evicted);
    }
  }
  const current = record;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // A waiter that gives up forgets the read, so a stalled store read is not
    // the answer every later request waits on after the store recovers.
    const data = await (timeoutMs === undefined
      ? current.value
      : Promise.race([
          current.value,
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error("registry object read timed out")),
              timeoutMs,
            );
          }),
        ]));
    if (data !== ABSENT) return { data };
    // A gap during propagation must be read again, not pinned.
    forgetShared(entry.sha256, current);
    return null;
  } catch (error) {
    forgetShared(entry.sha256, current);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/** The same read as readRegistryKv, answered with the parsed object one
 * process shares by sha256 (deep-frozen). For readers that only project. */
export async function readRegistryKvShared(
  kv: Pick<AppKv, "get">,
  pointer: RegistryKvPointer,
  artifactPath: string,
  timeoutMs?: number,
): Promise<RegistryKvSharedRead> {
  const read = await readGeneration(kv, pointer, artifactPath, (entry) =>
    sharedObject(kv, entry, timeoutMs),
  );
  if (!read.ok) return read;
  return {
    ok: true,
    data: read.value.data,
    source: "kv",
    storage_tier: "kv",
    resolution: read.resolution,
  };
}
