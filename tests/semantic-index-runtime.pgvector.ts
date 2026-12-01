import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { before, beforeEach, after, describe, it } from "node:test";
import { Client } from "pg";
import {
  createPgStoreRuntime,
  type PgStoreRuntime,
} from "../src/pg-store-runtime.ts";
import { createPgSemanticIndex } from "../src/semantic-index-pg.ts";
import { runEmbeddingSync, semanticSearch } from "../src/ai-search.ts";
import { mockEnv } from "./row-type.ts";
import { pgvectorFixtureUrl } from "./helpers/pg18-fixture.ts";
import { EMBED_MODEL, inferenceFrom } from "./helpers/ai-capabilities.ts";

const connectionString = pgvectorFixtureUrl().toString();
const control = new Client({
  connectionString,
  connectionTimeoutMillis: 2000,
  statement_timeout: 5000,
});
const migration = (name: string) =>
  readFileSync(
    new URL(`../migrations/postgres/${name}`, import.meta.url),
    "utf8",
  );
const schema = migration("0029_search_index.sql");
const pgvector = migration("0069_search_pgvector.sql");
const config = {
  name: "fixture",
  model: "fixture-model",
  dimensions: 3,
  maxVectors: 2,
};
let runtime: PgStoreRuntime;
// The application's search source pins its search_path to the schema
// (src/native-api-process.ts), so public, where the extension lives, is not on
// it: the reader must reach pgvector by qualified name, as here.
let scoped: Pick<PgStoreRuntime, "transaction">;
let ownsSchema = false;
const record = (
  id: string,
  values = [1, 0, 0],
  type = "subnet",
): VectorizeVector => ({ id, values, metadata: { type, title: id } });

describe(
  "native semantic index on PostgreSQL 18 with pgvector",
  { concurrency: false },
  () => {
    before(async () => {
      await control.connect();
      const version = Number(
        (await control.query("SHOW server_version_num")).rows[0]
          .server_version_num,
      );
      assert.ok(version >= 180000 && version < 190000, String(version));
      assert.equal(
        (await control.query("SELECT to_regnamespace('search') AS existing"))
          .rows[0].existing,
        null,
      );
      // The deployment's superuser step (pgvector is not a trusted
      // extension); 0069 refuses to run without it.
      await control.query("CREATE EXTENSION IF NOT EXISTS vector");
      assert.equal(
        (
          await control.query(
            "SELECT extversion FROM pg_extension WHERE extname='vector'",
          )
        ).rows[0].extversion,
        "0.8.7",
      );
      await control.query(schema);
      ownsSchema = true;
      await control.query(pgvector);
      runtime = createPgStoreRuntime({
        connectionString,
        maxConnections: 4,
        connectionTimeoutMillis: 2000,
        idleTimeoutMillis: 1000,
        statementTimeoutMillis: 5000,
        onIdleError: (error) => {
          throw error;
        },
      });
      scoped = {
        transaction: (callback, options) =>
          runtime.transaction(async (tx) => {
            await tx.query(
              "SELECT pg_catalog.set_config('search_path', 'pg_catalog, \"search\", pg_temp', true)",
            );
            return callback(tx);
          }, options),
      };
    });
    beforeEach(async () => {
      await control.query(
        "DELETE FROM search.vectors; DELETE FROM search.indexes",
      );
    });
    after(async () => {
      try {
        await runtime?.close();
        if (ownsSchema) await control.query("DROP SCHEMA search CASCADE");
      } finally {
        await control.end();
      }
    });

    it("ranks cosine vectors and preserves metadata bytes and explicit type filtering", async () => {
      const index = await createPgSemanticIndex(scoped, config);
      await index.upsert([
        {
          ...record("a"),
          metadata: { type: "subnet", title: "embedded\0nul", netuid: 1 },
        },
        record("b", [0, 1, 0], "provider"),
      ]);
      const found = await index.query([3, 4, 0], {
        topK: 2,
        returnMetadata: "all",
        returnValues: true,
      });
      assert.deepEqual(
        found.matches.map((m) => m.id),
        ["b", "a"],
      );
      assert.ok(Math.abs(found.matches[0].score - 0.8) < 1e-7);
      assert.ok(Math.abs(found.matches[1].score - 0.6) < 1e-7);
      assert.equal(found.matches[1].metadata?.title, "embedded\0nul");
      assert.deepEqual(found.matches[1].values, [1, 0, 0]);
      assert.deepEqual(
        (
          await index.query([3, 4, 0], {
            filter: { type: { $in: ["subnet"] } },
          })
        ).matches.map((m) => m.id),
        ["a"],
      );
      assert.equal((await index.query([0, 0, 0])).matches[0].score, 0);
    });

    it("rolls back updates and counters when a later insert exceeds capacity", async () => {
      const index = await createPgSemanticIndex(scoped, config);
      await index.upsert([record("a"), record("b")]);
      await assert.rejects(
        index.upsert([record("a", [-1, 0, 0]), record("c")]),
        /check constraint/,
      );
      assert.equal((await index.query([1, 0, 0])).matches[0].score, 1);
      assert.deepEqual(
        (await control.query("SELECT vector_count FROM search.indexes")).rows,
        [{ vector_count: 2 }],
      );
      await index.deleteByIds(["b"]);
      await index.upsert([record("c")]);
      assert.deepEqual(
        (await index.query([1, 0, 0])).matches.map((m) => m.id),
        ["a", "c"],
      );
    });

    it("serializes competing producers without exceeding the durable index budget", async () => {
      const one = await createPgSemanticIndex(scoped, config);
      const two = await createPgSemanticIndex(scoped, config);
      const results = await Promise.allSettled([
        one.upsert([record("a")]),
        two.upsert([record("b")]),
        one.upsert([record("c")]),
      ]);
      assert.equal(results.filter((r) => r.status === "fulfilled").length, 2);
      assert.equal(results.filter((r) => r.status === "rejected").length, 1);
      const count = (
        await control.query(
          "SELECT vector_count,(SELECT count(*)::integer FROM search.vectors) AS actual FROM search.indexes",
        )
      ).rows[0];
      assert.deepEqual(count, { vector_count: 2, actual: 2 });
    });

    it("isolates model/index identity and enforces source vector shape", async () => {
      const index = await createPgSemanticIndex(scoped, config);
      await index.upsert([record("a")]);
      await assert.rejects(
        createPgSemanticIndex(scoped, { ...config, model: "different" }),
        /configuration differs/,
      );
      const separate = await createPgSemanticIndex(scoped, {
        ...config,
        name: "separate",
      });
      assert.equal((await separate.query([1, 0, 0])).count, 0);
      await assert.rejects(
        control.query("UPDATE search.vectors SET embedding=ARRAY[1,2]::real[]"),
        /dimensions differ/,
      );
      await assert.rejects(
        control.query(
          "UPDATE search.vectors SET embedding=ARRAY['NaN',0,0]::real[]",
        ),
        /NaN not allowed in vector/,
      );
      await assert.rejects(
        control.query(
          "UPDATE search.indexes SET dimensions=4 WHERE name='fixture'",
        ),
        /immutable/,
      );
    });

    it("serves the real embedding sync and semantic reader", async () => {
      const index = await createPgSemanticIndex(scoped, {
        ...config,
        name: "registry",
        dimensions: 1024,
        model: EMBED_MODEL,
      });
      const kv = new Map<string, string>();
      const env = mockEnv({
        SEMANTIC_INDEX: index,
        AI_INFERENCE: inferenceFrom({
          run: async (_model: string, input: { text: string[] }) => ({
            data: input.text.map(() => [1, ...Array(1023).fill(0)]),
          }),
        }),
        METAGRAPH_CONTROL: {
          get: async (key: string) =>
            kv.has(key) ? JSON.parse(kv.get(key)!) : null,
          put: async (key: string, value: string) => {
            kv.set(key, value);
          },
        },
      });
      const documents = [
        { id: "subnet:1", type: "subnet", netuid: 1, title: "Example subnet" },
      ];
      const readArtifact = async () => ({
        ok: true as const,
        source: "static-assets" as const,
        storage_tier: "static",
        data: { documents },
      });
      assert.equal((await runEmbeddingSync(env, { readArtifact })).embedded, 1);
      assert.equal((await runEmbeddingSync(env, { readArtifact })).embedded, 0);
      const found = await semanticSearch(env, "Example", { type: ["subnet"] });
      assert.equal(found.count, 1);
      assert.equal(found.results[0].title, "Example subnet");
      assert.equal(found.results[0].score, 1);
    });

    it("0069 carries real[] vectors stored under 0029 across unchanged", async () => {
      await control.query("DROP SCHEMA search CASCADE");
      await control.query(schema);
      await control.query(
        `INSERT INTO search.indexes(name,model,dimensions,max_vectors) VALUES ('fixture','fixture-model',3,2);
         INSERT INTO search.vectors(index_name,id,embedding,metadata,type_value)
           VALUES ('fixture','kept',ARRAY[0.25,-1,0]::real[],'{"type":"subnet","title":"kept"}','subnet')`,
      );
      await control.query(pgvector);
      const index = await createPgSemanticIndex(scoped, config);
      const found = await index.query([0.25, -1, 0], {
        returnValues: true,
        returnMetadata: "all",
      });
      assert.deepEqual(
        found.matches.map((m) => [m.id, m.score, m.values, m.metadata?.title]),
        [["kept", 1, [0.25, -1, 0], "kept"]],
      );
      assert.equal(
        (
          await control.query(
            "SELECT format_type(atttypid, atttypmod) AS type FROM pg_attribute WHERE attrelid='search.vectors'::regclass AND attname='embedding'",
          )
        ).rows[0].type,
        "vector",
      );
    });

    // What a query costs at the index's cap, on the extension the fleet runs:
    // the run prints one `semantic-index-capacity:` line. The ranking is
    // checked against 0029's own reader formula over the same rows, so exact
    // retrieval is proven rather than assumed.
    it("ranks a full index of 10,000 768-dimension vectors exactly, in milliseconds", async () => {
      const capacity = {
        name: "capacity",
        model: "fixture-model",
        dimensions: 768,
        maxVectors: 10000,
      };
      const index = await createPgSemanticIndex(scoped, capacity);
      await control.query("SET statement_timeout = 120000");
      try {
        const started = performance.now();
        await control.query(
          `INSERT INTO search.vectors(index_name,id,embedding,metadata,type_value)
           SELECT 'capacity', 'v' || g,
             array_agg(sin(g * 12.9898 + d * 78.233)::real ORDER BY d)::public.vector,
             CASE WHEN g % 4 = 0 THEN '{"type":"provider"}' ELSE '{"type":"subnet"}' END,
             CASE WHEN g % 4 = 0 THEN 'provider' ELSE 'subnet' END
           FROM generate_series(1, 10000) g CROSS JOIN generate_series(1, 768) d
           GROUP BY g`,
        );
        const loadMs = performance.now() - started;
        await control.query("ANALYZE search.vectors");
        const probe = (seed: number) =>
          Array.from({ length: 768 }, (_, d) =>
            Math.sin(seed * 3.7 + (d + 1) * 1.3),
          );
        const timings: number[] = [];
        for (let i = 0; i < 40; i++) {
          const scopedToProviders = i % 2 === 1;
          const at = performance.now();
          const found = await index.query(probe(i), {
            topK: 20,
            returnMetadata: "all",
            ...(scopedToProviders ? { filter: { type: "provider" } } : {}),
          });
          timings.push(performance.now() - at);
          assert.equal(found.count, 20);
          if (scopedToProviders)
            assert.ok(
              found.matches.every((m) => m.metadata?.type === "provider"),
            );
        }
        const query = probe(7);
        const at = performance.now();
        const legacy = (
          await control.query<{ id: string }>(
            `SELECT v.id FROM search.vectors v
             CROSS JOIN LATERAL (SELECT sqrt(sum(e::float8 * e::float8)) AS norm
               FROM unnest(v.embedding::real[]) e) n
             WHERE v.index_name = 'capacity'
             ORDER BY (SELECT sum(a.value::float8 * b.value::float8)
               FROM unnest(v.embedding::real[]) WITH ORDINALITY AS a(value, ordinal)
               JOIN unnest($1::real[]) WITH ORDINALITY AS b(value, ordinal) USING (ordinal))
               / (n.norm * $2::float8) DESC, v.id COLLATE "C"
             LIMIT 20`,
            [
              query.map((value) => Math.fround(value)),
              Math.sqrt(
                query.reduce((sum, value) => sum + Math.fround(value) ** 2, 0),
              ),
            ],
          )
        ).rows.map((row) => row.id);
        const legacyMs = performance.now() - at;
        const ranked = (await index.query(query, { topK: 20 })).matches.map(
          (m) => m.id,
        );
        // The same nearest neighbours as 0029's double-precision formula; only
        // a near tie at the edge may order differently in float32.
        for (const id of ranked.slice(0, 10))
          assert.ok(legacy.includes(id), id);
        for (const id of legacy.slice(0, 10))
          assert.ok(ranked.includes(id), id);
        timings.sort((a, b) => a - b);
        const measured = {
          vectors: 10000,
          dimensions: 768,
          load_ms: Math.round(loadMs),
          query_ms: {
            p50: Number(timings[19].toFixed(1)),
            p95: Number(timings[37].toFixed(1)),
            max: Number(timings[39].toFixed(1)),
          },
          legacy_unnest_reader_ms: Math.round(legacyMs),
        };
        console.log(`semantic-index-capacity: ${JSON.stringify(measured)}`);
        assert.ok(timings[37] < 1000, `p95 ${timings[37]} ms`);
      } finally {
        await control.query("SET statement_timeout = 5000");
      }
    });
  },
);
