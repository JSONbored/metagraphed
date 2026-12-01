import { registryObjectKey } from "../src/registry-kv.ts";
import {
  configuredRegistryKvStore,
  readRegistryManifest,
  registryDigest,
} from "./registry-kv-store.ts";

/** The registry store's namespace (METAGRAPH_CONTROL). It was read from the
 * retired API Worker config's kv_namespaces; the id is public and the fleet's
 * registry intake serves the same namespace. */
const REGISTRY_KV_NAMESPACE_ID = "9c5577a3454d4830b2ffd2f83775efb1";

function configuredRegistryStore() {
  return configuredRegistryKvStore(
    process.env.METAGRAPH_KV_NAMESPACE_ID || REGISTRY_KV_NAMESPACE_ID,
  );
}

export async function readPublishedRegistryJson(
  relativePath: string,
): Promise<Record<string, unknown> | null> {
  // Offline/dry-run builds keep their existing placeholders. A configured
  // publisher must propagate failures instead of replacing aliases or history
  // with an empty placeholder when its baseline cannot be read.
  if (!process.env.CLOUDFLARE_ACCOUNT_ID || !process.env.CLOUDFLARE_API_TOKEN)
    return null;
  const store = configuredRegistryStore();
  const pointerBytes = await store.read("metagraph:latest");
  if (!pointerBytes) throw new Error("Published registry pointer is missing");
  const pointer = JSON.parse(Buffer.from(pointerBytes).toString("utf8"));
  const manifest = await readRegistryManifest(
    store,
    pointer.registry_manifest_sha256,
  );
  const entry = manifest.artifacts.find(
    (entry) => entry.path === `/metagraph/${relativePath}`,
  );
  if (!entry)
    throw new Error(`Published registry baseline is missing: ${relativePath}`);
  const bytes = await store.read(registryObjectKey(entry.sha256));
  if (
    !bytes ||
    bytes.byteLength !== entry.size_bytes ||
    registryDigest(bytes) !== entry.sha256
  )
    throw new Error(
      `Published registry baseline failed integrity: ${relativePath}`,
    );
  const value: unknown = JSON.parse(Buffer.from(bytes).toString("utf8"));
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error(`Invalid published registry baseline: ${relativePath}`);
  return value as Record<string, unknown>;
}
