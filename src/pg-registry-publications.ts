import type { AppKv } from "./app-kv.ts";
import type { PgTransaction } from "./pg-pool.ts";

/** The registry intake's pointer key in the control namespace. */
const REGISTRY_POINTER_KEY = "metagraph:latest";
const ADDRESSED = /^registry:v1:(object|manifest):([0-9a-f]{64})$/;
const MAX_VALUE_BYTES = 25 * 1024 * 1024;
const decoder = new TextDecoder();
const BODY =
  "SELECT CASE WHEN octet_length(body)<=? THEN body END AS body,octet_length(body) AS size";
const READS = Object.freeze({
  object: `${BODY} FROM registry.publication_objects WHERE sha256=decode(?,'hex')`,
  manifest: `${BODY} FROM registry.publication_manifests WHERE sha256=decode(?,'hex')`,
  pointer: "SELECT pointer::text AS pointer FROM registry.publication_pointer",
});

type Representation = "text" | "json" | "arrayBuffer" | "stream";
interface StoredBody {
  body: Uint8Array | null;
  size: number;
}

/**
 * The control namespace with the registry's published generations read from
 * their typed tables (migration 0101): `metagraph:latest` from
 * registry.publication_pointer, `registry:v1:object:<sha256>` and
 * `registry:v1:manifest:<sha256>` from registry.publication_objects and
 * registry.publication_manifests. Every other key, and every write, list and
 * consume, is the control namespace's own. The application writes none of the
 * three forms; the intake still writes them to auth.kv_entries, whose trigger
 * keeps these tables equal to it until the intake moves onto them.
 */
export function withRegistryPublications(
  control: AppKv,
  registry: Pick<PgTransaction, "first">,
): AppKv {
  const read = async (
    key: string,
    representation: Representation,
  ): Promise<unknown> => {
    let bytes: Uint8Array;
    if (key === REGISTRY_POINTER_KEY) {
      const row = await registry.first<{ pointer: string }>(READS.pointer);
      if (row === null) return null;
      bytes = new TextEncoder().encode(row.pointer);
    } else {
      const [, form, digest] = ADDRESSED.exec(key)!;
      const row = await registry.first<StoredBody>(
        READS[form as "object" | "manifest"],
        [MAX_VALUE_BYTES, digest],
      );
      if (row === null) return null;
      if (row.body === null || row.size > MAX_VALUE_BYTES)
        throw new RangeError("Stored registry publication exceeds its budget");
      bytes = new Uint8Array(row.body);
    }
    if (representation === "arrayBuffer") return bytes.buffer;
    if (representation === "stream")
      return new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes);
          controller.close();
        },
      });
    const text = decoder.decode(bytes);
    return representation === "json" ? JSON.parse(text) : text;
  };
  const get = ((
    key: string,
    selected?: Representation | { type?: Representation; cacheTtl?: number },
  ) => {
    if (key !== REGISTRY_POINTER_KEY && !ADDRESSED.test(key))
      return (control.get as (key: string, selected?: unknown) => unknown)(
        key,
        selected,
      );
    const representation =
      typeof selected === "string" ? selected : (selected?.type ?? "text");
    if (!["text", "json", "arrayBuffer", "stream"].includes(representation))
      throw new TypeError("Unsupported KV representation");
    return read(key, representation);
  }) as AppKv["get"];
  return Object.freeze({
    get,
    put: control.put.bind(control),
    delete: control.delete.bind(control),
    list: control.list.bind(control),
    ...(control.consume ? { consume: control.consume.bind(control) } : {}),
  });
}
