import { sha256Hex } from "../../src/sha256-hex.ts";

/**
 * The deployment's two AI capabilities, for suites whose stubs are a model
 * runner (`run(model, input)`) and a vector index (`query`, `upsert`,
 * `deleteByIds`).
 *
 * The application binds an inference client (`AI_INFERENCE`) and a semantic
 * index (`SEMANTIC_INDEX`) naming one embedding model, and reads nothing else.
 * `withAiCapabilities` binds both, delegating to the env's `MODEL_STUB`
 * runner and `INDEX_STUB` index, so each case's stubs keep recording calls in the
 * shape its assertions read, while the code under test runs the only path the
 * deployment has: an embedding is `run(EMBED_MODEL, { text })` and a
 * completion `run(ASK_MODEL, { messages, max_tokens })` on the runner.
 */
export const EMBED_MODEL = "fixture-embedding";
export const EMBED_DIMENSIONS = 1024;
export const ASK_MODEL = "fixture-answer";
export const AI_IDENTITY = Object.freeze({
  embedding: Object.freeze({
    provider: "fixture",
    model: EMBED_MODEL,
    dimensions: EMBED_DIMENSIONS,
  }),
  completion: Object.freeze({
    provider: "fixture",
    model: ASK_MODEL,
    inputUsdPerMillion: 0.27,
    outputUsdPerMillion: 0.85,
  }),
});
export const INDEX_NAME = "fixture-index";

/** The key the embedding sync keeps this index's manifest under: scoped by
 * the index and the model that filled it (src/ai-search.ts). */
export const MANIFEST_KEY = `ai:embed-manifest:native:${await sha256Hex(
  JSON.stringify([INDEX_NAME, "fixture", EMBED_MODEL, EMBED_DIMENSIONS]),
)}`;

type Runner = { run(model: string, input: Record<string, unknown>): unknown };
type IndexStub = {
  query?(vector: unknown, options?: unknown): unknown;
  upsert?(vectors: unknown[]): unknown;
  deleteByIds?(ids: unknown[]): unknown;
};

export function inferenceFrom(runner: Runner) {
  return {
    identity: AI_IDENTITY,
    // async, so a runner that throws is a rejected call, as a model call is.
    embed: async (text: readonly string[]) =>
      runner.run(EMBED_MODEL, { text: [...text] }),
    complete: async (messages: readonly unknown[], maxTokens: number) =>
      runner.run(ASK_MODEL, { messages: [...messages], max_tokens: maxTokens }),
  };
}

export function indexFrom(stub: IndexStub) {
  return {
    identity: Object.freeze({
      name: INDEX_NAME,
      model: EMBED_MODEL,
      dimensions: EMBED_DIMENSIONS,
    }),
    upsert: async (vectors: unknown[]) =>
      stub.upsert ? stub.upsert(vectors) : { mutationId: "fixture" },
    deleteByIds: async (ids: unknown[]) =>
      stub.deleteByIds ? stub.deleteByIds(ids) : { mutationId: "fixture" },
    query: async (vector: unknown, options?: unknown) =>
      stub.query!(vector, options),
  };
}

export function withAiCapabilities<T extends Record<string, unknown>>(
  env: T,
): T {
  // An env with no stubs is passed through as itself, so a case comparing the
  // env a capture received by reference still holds.
  if (!env.MODEL_STUB && !env.INDEX_STUB) return env;
  return {
    ...env,
    ...(env.MODEL_STUB
      ? { AI_INFERENCE: inferenceFrom(env.MODEL_STUB as Runner) }
      : {}),
    ...(env.INDEX_STUB
      ? { SEMANTIC_INDEX: indexFrom(env.INDEX_STUB as IndexStub) }
      : {}),
  };
}
