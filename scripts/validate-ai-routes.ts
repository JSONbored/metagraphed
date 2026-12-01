// Contract validator for the AI routes (GET /api/v1/search/semantic, POST
// /api/v1/ask). These are out-of-contract dynamic routes (like /api/v1/events),
// so they are validated here rather than through validate-api's
// `checks.length === API_ROUTES.length` invariant.
//
// Two passes: (1) capabilities absent -> 503 ai_unavailable; (2) a stubbed
// inference client and semantic index + kill-switch on -> 200 with a payload
// that matches the standalone AI response schemas, plus the input/rate-limit
// negative paths.
import assert from "node:assert/strict";
import path from "node:path";
import { Ajv2020 } from "ajv/dist/2020.js";
import { handleRequest } from "../workers/api.ts";
import { createLocalArtifactEnv, readJson, repoRoot } from "./lib.ts";
import { apiEnv } from "./lib/worker-env.ts";
import { addAjvFormats } from "./lib/ajv-formats.ts";

// ajv-formats' default export resolves to the CJS module namespace rather than
// the plugin function under this project's NodeNext + esModuleInterop
// resolution -- cast to its real callable signature rather than fight the
// interop. Mirrors validate-openapi-examples.ts.

// Live handler responses/env stubs are read/built dynamically for assertion
// purposes only, never trusted for control flow. Mirrors the
// readJson/readArtifactJson precedent in lib.ts.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>;

const ajv = new Ajv2020({ allErrors: true, strict: false });
addAjvFormats(ajv);
const semanticSchema = ajv.compile(
  await readJson(path.join(repoRoot, "schemas/ai/semantic-search.schema.json")),
);
const askSchema = ajv.compile(
  await readJson(path.join(repoRoot, "schemas/ai/ask-answer.schema.json")),
);

const SEMANTIC_URL = "https://api.metagraph.sh/api/v1/search/semantic";
const ASK_URL = "https://api.metagraph.sh/api/v1/ask";

function get(url: string, env: Row) {
  return handleRequest(new Request(url), apiEnv(env), {});
}
function post(
  url: string,
  body: unknown,
  env: Row,
  headers: Record<string, string> = {},
) {
  return handleRequest(
    new Request(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
    apiEnv(env),
    {},
  );
}

// --- Pass 1: AI disabled (no bindings) -> 503 ------------------------------

const coldEnv = createLocalArtifactEnv();
const coldSemantic = await get(`${SEMANTIC_URL}?q=image`, coldEnv);
assert.equal(
  coldSemantic.status,
  503,
  "semantic must 503 when AI is unconfigured",
);
assert.equal(
  ((await coldSemantic.json()) as Row).error.code,
  "ai_unavailable",
  "semantic must report ai_unavailable when disabled",
);
const coldAsk = await post(
  ASK_URL,
  { question: "what subnets do images?" },
  coldEnv,
);
assert.equal(coldAsk.status, 503, "ask must 503 when AI is unconfigured");
assert.equal(((await coldAsk.json()) as Row).error.code, "ai_unavailable");

// --- Stub inference client + semantic index -------------------------------

function stubMatch(i: number): Row {
  return {
    id: `subnet:${i}`,
    score: 0.9 - i * 0.1,
    metadata: {
      type: "subnet",
      netuid: i,
      slug: `sn-${i}`,
      title: `Subnet ${i}`,
      subtitle: `Subnet ${i} summary`,
      url: `https://api.metagraph.sh/api/v1/subnets/${i}/overview`,
    },
  };
}

// The deployment's two AI capabilities, as the native application binds
// them: an inference client and the semantic index, naming one embedding model.
const EMBEDDING = {
  provider: "fixture",
  model: "fixture-embed",
  dimensions: 8,
};
function makeAiEnv(overrides: Row = {}): Row {
  return {
    ...createLocalArtifactEnv(),
    METAGRAPH_ENABLE_AI: "true",
    AI_INFERENCE: {
      identity: {
        embedding: EMBEDDING,
        completion: { provider: "fixture", model: "fixture-answer" },
      },
      embed(text: readonly string[]) {
        return Promise.resolve({
          data: text.map(() => new Array(EMBEDDING.dimensions).fill(0.01)),
        });
      },
      complete() {
        return Promise.resolve({ response: "Subnet 1 serves images [1]." });
      },
    },
    SEMANTIC_INDEX: {
      identity: {
        name: "fixture",
        model: EMBEDDING.model,
        dimensions: EMBEDDING.dimensions,
      },
      upsert() {
        return Promise.resolve({ mutationId: "fixture" });
      },
      deleteByIds() {
        return Promise.resolve({ mutationId: "fixture" });
      },
      query(_vector: unknown, options: Row | undefined) {
        const topK = options?.topK ?? 3;
        return Promise.resolve({
          matches: Array.from({ length: Math.min(topK, 3) }, (_, i) =>
            stubMatch(i + 1),
          ),
        });
      },
    },
    ...overrides,
  };
}

// --- Pass 2: enabled -> 200 + schema ---------------------------------------

const aiEnv = makeAiEnv();

const semantic = await get(
  `${SEMANTIC_URL}?q=image%20generation&limit=5`,
  aiEnv,
);
assert.equal(semantic.status, 200, "enabled semantic must return 200");
const semanticBody = (await semantic.json()) as Row;
assert.equal(semanticBody.ok, true);
assert.equal(
  semanticSchema(semanticBody.data),
  true,
  `semantic data must match schema: ${ajv.errorsText(semanticSchema.errors)}`,
);
assert.ok(semanticBody.data.results.length > 0, "semantic must return results");

const ask = await post(
  ASK_URL,
  { question: "Which subnet does image generation?" },
  aiEnv,
);
assert.equal(ask.status, 200, "enabled ask must return 200");
const askBody = (await ask.json()) as Row;
assert.equal(askBody.ok, true);
assert.equal(
  askSchema(askBody.data),
  true,
  `ask data must match schema: ${ajv.errorsText(askSchema.errors)}`,
);
assert.ok(askBody.data.citations.length > 0, "ask must return citations");

// --- Negative paths --------------------------------------------------------

const noQuery = await get(SEMANTIC_URL, aiEnv);
assert.equal(noQuery.status, 400, "semantic without q must be 400");
assert.equal(((await noQuery.json()) as Row).error.code, "invalid_query");

const emptyQuestion = await post(ASK_URL, { question: "  " }, aiEnv);
assert.equal(emptyQuestion.status, 400, "ask with blank question must be 400");

const badJson = await post(ASK_URL, "{not json", aiEnv);
assert.equal(badJson.status, 400, "ask with invalid JSON must be 400");
assert.equal(((await badJson.json()) as Row).error.code, "invalid_json");

const askViaGet = await get(ASK_URL, aiEnv);
assert.equal(askViaGet.status, 405, "GET /api/v1/ask must be 405");

// Rate limiting: a limiter that denies -> 429.
const limitedEnv = makeAiEnv({
  AI_RATE_LIMITER: { limit: () => Promise.resolve({ success: false }) },
});
const limited = await get(`${SEMANTIC_URL}?q=image`, limitedEnv);
assert.equal(limited.status, 429, "rate-limited semantic must be 429");
assert.equal(((await limited.json()) as Row).error.code, "rate_limited");

console.log(
  "AI route validation passed: disabled->503, enabled->200 (schema-valid), negatives + rate-limit.",
);
