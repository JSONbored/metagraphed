import type { ArchiveCatalogStore } from "./archive-native-store.ts";
import type { PgStoreRuntime } from "./pg-store-runtime.ts";

/** Manifest publication shares the application's bounded pool. No D1 shim.
 * The catalog lives in ops.generated_artifacts (migration 0086), whose `json`
 * payload keeps the exact text this compares and reads back. */
export function createPgArchiveCatalog(
  runtime: Pick<PgStoreRuntime, "producer">,
): ArchiveCatalogStore {
  return {
    read: (keys) =>
      runtime.producer.query(
        "SELECT key,payload::text AS payload FROM ops.generated_artifacts WHERE key=ANY(?::text[])",
        [keys],
      ),
    insert: (key, payload) =>
      runtime.producer.query(
        "INSERT INTO ops.generated_artifacts(key,payload) VALUES(?,?::json) ON CONFLICT(key) DO NOTHING RETURNING key",
        [key, payload],
      ),
    replace: (key, previous, payload, updatedAt) =>
      runtime.producer.query(
        "UPDATE ops.generated_artifacts SET payload=?::json,updated_at=?::timestamptz WHERE key=? AND payload::text=? RETURNING key",
        [payload, updatedAt, key, previous],
      ),
  };
}
