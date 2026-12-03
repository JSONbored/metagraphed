export interface GeneratedArtifactStore {
  get(key: string, maxBytes?: number): Promise<unknown>;
  put(key: string, payload: string): Promise<void>;
}

export interface GeneratedArtifactEnv {
  GENERATED_ARTIFACT_STORE?: GeneratedArtifactStore;
}

/** Explicit native selection applies to every reader and writer of this family. */
export function selectedGeneratedArtifactStore(
  env: unknown,
): GeneratedArtifactStore | undefined {
  if (!env || typeof env !== "object") return undefined;
  const configured = env as GeneratedArtifactEnv;
  const selected = configured.GENERATED_ARTIFACT_STORE;
  if (selected !== undefined) {
    if (
      !selected ||
      typeof selected.get !== "function" ||
      typeof selected.put !== "function"
    ) {
      throw new TypeError("Selected generated-artifact store is invalid");
    }
    return selected;
  }
  // No D1 fallback: the retired D1 store is never consulted.
  return undefined;
}
