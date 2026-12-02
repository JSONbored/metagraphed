// A disposable PostgreSQL 18 database holding the relation state fixture
// (tests/helpers/relation-state-fixture.ts) for the *.pg18.ts suites: its
// own database, so the state and chain schemas never meet another suite's,
// the migrations applied as the deployment applies them, and the `state` and
// `state_views` sources scoped exactly as the native process scopes them
// (schema-pinned search_path per transaction, the views source read-only).
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { Client, Pool } from "pg";
import {
  scopedSource,
  type NativeSource,
} from "../../src/native-api-process.ts";
import { NATIVE_SOURCE_RELATIONS } from "../../src/native-source-manifest.ts";
import { createPgStoreRuntime } from "../../src/pg-store-runtime.ts";
import { pg18FixtureUrl } from "./pg18-fixture.ts";
import {
  RELATION_STATE_MIGRATIONS,
  seedRelationState,
} from "./relation-state-fixture.ts";

export interface RelationStateDatabase {
  /** A connection to the fixture database, for refusal probes. */
  control: Client;
  state: NativeSource;
  views: NativeSource;
  close(): Promise<void>;
}

export async function openRelationStateDatabase(): Promise<RelationStateDatabase> {
  const url = pg18FixtureUrl();
  const database = "relation_state_" + randomUUID().replaceAll("-", "");
  const target = new URL(url);
  target.pathname = "/" + database;
  const admin = new Client({
    connectionString: url.toString(),
    connectionTimeoutMillis: 2000,
    statement_timeout: 5000,
  });
  await admin.connect();
  assert.equal(
    (await admin.query("SHOW server_version_num")).rows[0].server_version_num,
    "180006",
  );
  await admin.query(`CREATE DATABASE ${database}`);
  const control = new Client({
    connectionString: target.toString(),
    connectionTimeoutMillis: 2000,
    statement_timeout: 5000,
  });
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
  const close = async () => {
    try {
      await runtime.close();
      await control.end().catch(() => undefined);
      await admin.query(`DROP DATABASE IF EXISTS ${database} WITH (FORCE)`);
    } finally {
      await admin.end();
    }
  };
  try {
    await control.connect();
    for (const name of RELATION_STATE_MIGRATIONS) {
      await control.query("BEGIN");
      try {
        await control.query(
          readFileSync(
            new URL(`../../migrations/postgres/${name}`, import.meta.url),
            "utf8",
          ),
        );
        await control.query("COMMIT");
      } catch (error) {
        await control.query("ROLLBACK");
        throw error;
      }
    }
    await seedRelationState((text, values) => control.query(text, values));
    const source = (name: "state" | "state_views") =>
      scopedSource(runtime, {
        name,
        schema: "state",
        owner: "metagraphed_fixture",
        relations: NATIVE_SOURCE_RELATIONS[name],
        access: "read",
      });
    return {
      control,
      state: source("state"),
      views: source("state_views"),
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
