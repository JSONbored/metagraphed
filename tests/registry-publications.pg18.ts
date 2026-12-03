// Migration 0101 on PostgreSQL 18: the registry's published generations move
// to typed tables in the registry schema beside the auth.kv_entries rows the
// intake still writes. What this proves, in rollout order:
//   - the file refuses to apply over a held row it cannot type, so nothing is
//     lost silently;
//   - the rows held when it is applied move exactly, and no other key does;
//   - every later intake write and deletion reaches the typed tables, as a
//     role that holds no grant on them and cannot call the forward itself, and
//     a write they cannot hold removes that key's row instead of failing;
//   - the control namespace reads the three forms from the typed tables, so
//     the registry reader serves an artifact the key-value rows no longer hold.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { Client, Pool } from "pg";
import { scopedSource } from "../src/native-api-process.ts";
import { nativeSourceDefinitions } from "../src/native-source-manifest.ts";
import { createPgKv } from "../src/pg-kv.ts";
import { withRegistryPublications } from "../src/pg-registry-publications.ts";
import { createPgStoreRuntime } from "../src/pg-store-runtime.ts";
import { readRegistryKv } from "../src/registry-kv.ts";
import { pg18FixtureUrl } from "./helpers/pg18-fixture.ts";
import { migrationSql } from "./helpers/ops-schema.ts";

const MIGRATION = "0101_registry_publications.sql";
const base = pg18FixtureUrl();
const suffix = randomBytes(6).toString("hex");
const database = `registry_publications_${suffix}`;
const writerRole = `registry_intake_${suffix}`;
const target = new URL(base);
target.pathname = `/${database}`;
const client = (url = target, name = "registry-publications-fixture") =>
  new Client({
    connectionString: url.toString(),
    application_name: name,
    connectionTimeoutMillis: 2000,
    statement_timeout: 5000,
  });
const admin = client(base);
const db = client();
const runtime = createPgStoreRuntime(
  {
    connectionString: target.toString(),
    maxConnections: 2,
    connectionTimeoutMillis: 2000,
    idleTimeoutMillis: 1000,
    statementTimeoutMillis: 5000,
    onIdleError() {},
  },
  (config) => new Pool(config),
);
const owner = target.username;
const definitions = nativeSourceDefinitions(
  {
    app: owner,
    auth: owner,
    chain: owner,
    jobs: owner,
    realtime: owner,
    retained: owner,
    search: owner,
    state: owner,
    market: owner,
    ops: owner,
    registry: owner,
  },
  "serving",
);
const source = (name: string) =>
  scopedSource(
    runtime,
    definitions.find((definition) => definition.name === name)!,
  );
let created = false;
let roleCreated = false;

type Row = Record<string, unknown>;
const rows = async (text: string, values: unknown[] = []) =>
  (await db.query(text, values)).rows as Row[];
const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest();
const hex = (bytes: Buffer) => sha(bytes).toString("hex");
const put = (
  connection: Client,
  key: string,
  value: Buffer,
  expiresAt: number | null = null,
  namespace = "control",
) =>
  connection.query(
    `INSERT INTO auth.kv_entries (namespace, key, value, metadata, expires_at)
     VALUES ($1, convert_to($2, 'UTF8'), $3, $4, $5)
     ON CONFLICT (namespace, key) DO UPDATE SET value = EXCLUDED.value,
       metadata = EXCLUDED.metadata, expires_at = EXCLUDED.expires_at`,
    [namespace, key, value, JSON.stringify({ size: value.length }), expiresAt],
  );
const inTransaction = async (run: () => Promise<void>) => {
  await db.query("BEGIN");
  try {
    await run();
    await db.query("COMMIT");
  } catch (error) {
    await db.query("ROLLBACK");
    throw error;
  }
};

/** A generation: its artifacts' bytes, its manifest and its pointer. */
function generation(label: string, previous?: string) {
  const artifact = Buffer.from(JSON.stringify({ surfaces: [label] }));
  const manifest = Buffer.from(
    JSON.stringify({
      version: 1,
      artifacts: [
        {
          path: "/metagraph/surfaces.json",
          sha256: hex(artifact),
          size_bytes: artifact.length,
        },
      ],
    }),
  );
  const pointer = Buffer.from(
    JSON.stringify({
      registry_manifest_sha256: hex(manifest),
      ...(previous ? { registry_previous_manifest_sha256: previous } : {}),
    }),
  );
  return { artifact, manifest, pointer };
}

const typed = async () => ({
  objects: (
    await rows(
      "SELECT encode(sha256, 'hex') AS sha256, body, metadata FROM registry.publication_objects ORDER BY 1",
    )
  ).map((row) => ({
    sha256: row.sha256 as string,
    body: (row.body as Buffer).toString(),
    metadata: row.metadata as string | null,
  })),
  manifests: (
    await rows(
      "SELECT encode(sha256, 'hex') AS sha256 FROM registry.publication_manifests ORDER BY 1",
    )
  ).map((row) => row.sha256),
  pointer: (await rows("SELECT pointer FROM registry.publication_pointer")).map(
    (row) => row.pointer,
  ),
});

describe(
  "the registry's published generations on typed tables",
  { concurrency: false },
  () => {
    const first = generation("first");
    before(async () => {
      await admin.connect();
      assert.equal(
        (await admin.query("SHOW server_version_num")).rows[0]
          .server_version_num,
        "180006",
      );
      await admin.query(`CREATE DATABASE ${database}`);
      created = true;
      await db.connect();
      await inTransaction(async () => {
        await db.query("CREATE SCHEMA app");
        await db.query(migrationSql("0009_auth_kv.sql"));
      });
    });
    after(async () => {
      await runtime.close();
      await db.end();
      try {
        if (created)
          await admin.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
        if (roleCreated) await admin.query(`DROP ROLE IF EXISTS ${writerRole}`);
      } finally {
        await admin.end();
      }
    });

    it("refuses to apply over a held publication it cannot type", async () => {
      for (const [key, value, expiresAt] of [
        // Bytes that do not hash to their address.
        [`registry:v1:object:${"0".repeat(64)}`, Buffer.from("x"), null],
        // A pointer that is not a JSON object.
        ["metagraph:latest", Buffer.from("[1]"), null],
        // A publication with an expiry, which the tables cannot hold.
        [
          `registry:v1:object:${hex(first.artifact)}`,
          first.artifact,
          Math.floor(Date.now() / 1000) + 3600,
        ],
      ] as const) {
        await db.query("BEGIN");
        try {
          await put(db, key, value, expiresAt);
          await assert.rejects(db.query(migrationSql(MIGRATION)), key);
        } finally {
          await db.query("ROLLBACK");
        }
      }
      assert.equal(
        (
          await rows("SELECT to_regclass('registry.publication_objects') AS r")
        )[0]!.r,
        null,
      );
    });

    it("moves every held publication and no other key", async () => {
      await put(
        db,
        `registry:v1:object:${hex(first.artifact)}`,
        first.artifact,
      );
      await put(
        db,
        `registry:v1:manifest:${hex(first.manifest)}`,
        first.manifest,
      );
      await put(db, "metagraph:latest", first.pointer);
      // Expired, another form, another namespace: none of them moves.
      const expired = Buffer.from("expired");
      await put(db, `registry:v1:object:${hex(expired)}`, expired, 1);
      await put(db, "registry:v1:index", Buffer.from("other form"));
      await put(db, "webhooks:sub:x", Buffer.from("{}"));
      await put(
        db,
        `registry:v1:object:${hex(expired)}`,
        expired,
        null,
        "oauth-pending",
      );

      await inTransaction(async () => {
        await db.query(migrationSql(MIGRATION));
      });

      assert.deepEqual(await typed(), {
        objects: [
          {
            sha256: hex(first.artifact),
            body: first.artifact.toString(),
            metadata: JSON.stringify({ size: first.artifact.length }),
          },
        ],
        manifests: [hex(first.manifest)],
        pointer: [JSON.parse(first.pointer.toString())],
      });
    });

    it("forwards every intake write and deletion, as a role that holds no grant on the tables", async () => {
      await admin.query(
        `CREATE ROLE ${writerRole} LOGIN PASSWORD 'fixture-only'`,
      );
      roleCreated = true;
      await db.query(`GRANT USAGE ON SCHEMA auth TO ${writerRole}`);
      await db.query(
        `GRANT SELECT, INSERT, UPDATE, DELETE ON auth.kv_entries TO ${writerRole}`,
      );
      for (const relation of [
        "registry.publication_objects",
        "registry.publication_manifests",
        "registry.publication_pointer",
      ])
        assert.equal(
          (
            await rows("SELECT has_table_privilege($1, $2, 'SELECT') AS held", [
              writerRole,
              relation,
            ])
          )[0]!.held,
          false,
        );
      for (const fn of [
        "app.kv_registry_put(bytea, bytea, text, bigint)",
        "app.kv_registry_delete(bytea)",
        "app.kv_registry_forward()",
      ])
        assert.equal(
          (
            await rows(
              "SELECT has_function_privilege($1, $2, 'EXECUTE') AS held",
              [writerRole, fn],
            )
          )[0]!.held,
          false,
          `${fn} is callable only as its trigger`,
        );
      const url = new URL(target);
      url.username = writerRole;
      url.password = "fixture-only";
      const intake = client(url, "registry-intake");
      await intake.connect();
      try {
        const second = generation("second", hex(first.manifest));
        await put(
          intake,
          `registry:v1:object:${hex(second.artifact)}`,
          second.artifact,
        );
        await put(
          intake,
          `registry:v1:manifest:${hex(second.manifest)}`,
          second.manifest,
        );
        await put(intake, "metagraph:latest", second.pointer);
        let state = await typed();
        assert.deepEqual(
          state.objects.map((row) => row.sha256),
          [hex(first.artifact), hex(second.artifact)].sort(),
        );
        assert.deepEqual(
          state.manifests,
          [hex(first.manifest), hex(second.manifest)].sort(),
        );
        assert.deepEqual(state.pointer, [
          JSON.parse(second.pointer.toString()),
        ]);

        // The intake's garbage collection deletes the first generation.
        await intake.query(
          "DELETE FROM auth.kv_entries WHERE namespace = 'control' AND key = ANY($1::bytea[])",
          [
            [
              Buffer.from(`registry:v1:object:${hex(first.artifact)}`),
              Buffer.from(`registry:v1:manifest:${hex(first.manifest)}`),
            ],
          ],
        );
        state = await typed();
        assert.deepEqual(
          state.objects.map((row) => row.sha256),
          [hex(second.artifact)],
        );
        assert.deepEqual(state.manifests, [hex(second.manifest)]);

        // A write the tables cannot hold succeeds in auth.kv_entries and
        // leaves no older value behind here.
        await put(
          intake,
          `registry:v1:object:${hex(second.artifact)}`,
          Buffer.from("tampered"),
        );
        await put(intake, "metagraph:latest", Buffer.from("not json"));
        state = await typed();
        assert.deepEqual(state.objects, []);
        assert.deepEqual(state.pointer, []);
        assert.equal(
          (
            await rows(
              "SELECT count(*)::int AS n FROM auth.kv_entries WHERE namespace = 'control' AND key = convert_to('metagraph:latest', 'UTF8')",
            )
          )[0]!.n,
          1,
        );

        // A key moved out of the forms, or out of the namespace, leaves.
        await put(intake, "metagraph:latest", second.pointer);
        assert.equal((await typed()).pointer.length, 1);
        await intake.query(
          "UPDATE auth.kv_entries SET namespace = 'oauth-pending' WHERE namespace = 'control' AND key = convert_to('metagraph:latest', 'UTF8')",
        );
        assert.deepEqual((await typed()).pointer, []);
        await intake.query(
          "DELETE FROM auth.kv_entries WHERE namespace = 'oauth-pending'",
        );
        await assert.rejects(
          intake.query(
            "SELECT app.kv_registry_put(convert_to('metagraph:latest', 'UTF8'), '{}'::bytea, NULL, NULL)",
          ),
          /permission denied/,
        );
      } finally {
        await intake.end();
      }
    });

    it("serves the published generations from the typed tables alone", async () => {
      const third = generation("third");
      await put(
        db,
        `registry:v1:object:${hex(third.artifact)}`,
        third.artifact,
      );
      await put(
        db,
        `registry:v1:manifest:${hex(third.manifest)}`,
        third.manifest,
      );
      await put(db, "metagraph:latest", third.pointer);
      await put(db, "unrelated:key", Buffer.from("kv's own"));
      // The key-value rows go without their trigger, as the later drop does:
      // the reader must not need them.
      await inTransaction(async () => {
        await db.query("ALTER TABLE auth.kv_entries DISABLE TRIGGER USER");
        await db.query(
          "DELETE FROM auth.kv_entries WHERE namespace = 'control' AND key <> convert_to('unrelated:key', 'UTF8')",
        );
        await db.query("ALTER TABLE auth.kv_entries ENABLE TRIGGER USER");
      });
      const kv = withRegistryPublications(
        createPgKv(source("auth"), "control"),
        source("registry").read,
      );
      assert.equal(await kv.get("unrelated:key"), "kv's own");
      assert.deepEqual(
        await kv.get("metagraph:latest", { type: "json" }),
        JSON.parse(third.pointer.toString()),
      );
      const served = await readRegistryKv(
        kv,
        JSON.parse(third.pointer.toString()),
        "/metagraph/surfaces.json",
      );
      assert.equal(served.ok, true);
      assert.ok(served.ok);
      assert.equal(await served.object.text(), third.artifact.toString());
      assert.equal(
        await kv.get(`registry:v1:object:${"f".repeat(64)}`, "arrayBuffer"),
        null,
      );
    });
  },
);
