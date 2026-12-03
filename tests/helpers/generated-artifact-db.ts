import type { GeneratedArtifactStore } from "../../src/generated-artifact-store.ts";

/** Bridge the cron fault-injection bucket fixtures to the generated-artifact
 * store port. A read failure reads as absent, as the stores' callers expect;
 * a write failure rejects. The real SQL is covered by the ops store's pg18
 * suite (tests/generated-artifact-runtime.pg18.ts).
 */
export function generatedArtifactStoreFrom(
  bucket: unknown,
): GeneratedArtifactStore | undefined {
  const source = bucket as
    | {
        get?: (key: string) => Promise<{ json(): Promise<unknown> } | null>;
        put?: (key: string, value: string) => Promise<unknown>;
      }
    | undefined;
  if (!source?.get || !source.put) return undefined;
  return {
    async get(key: string) {
      try {
        const value = await source.get!(key);
        return value ? JSON.parse(JSON.stringify(await value.json())) : null;
      } catch {
        return null;
      }
    },
    async put(key: string, payload: string) {
      await source.put!(key, payload);
    },
  };
}
