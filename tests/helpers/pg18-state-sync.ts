// A disposable PostgreSQL 18 database holding the state schema for the
// state-sync *.pg18.ts suites: its own database, the migrations applied one
// transaction each as the deployment applies them, and the writer over the
// `state` source scoped exactly as the native process scopes it.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { Client } from "pg";
import { createPgStateSyncStore } from "../../src/db/state-sync.ts";
import {
  scopedSource,
  type NativeSource,
} from "../../src/native-api-process.ts";
import { NATIVE_SOURCE_RELATIONS } from "../../src/native-source-manifest.ts";
import {
  createPgStoreRuntime,
  type PgStoreRuntime,
} from "../../src/pg-store-runtime.ts";
import type {
  StateSyncQuery,
  StateSyncStore,
} from "../../src/state-sync-store.ts";
import { pg18FixtureUrl } from "./pg18-fixture.ts";

export interface StateSyncDatabaseFixture {
  /** A connection of its own, for locks held against the writer and for
   * reading what it wrote; its search_path is the state schema. */
  control: Client;
  runtime: PgStoreRuntime;
  state: NativeSource;
  store: StateSyncStore;
  close(): Promise<void>;
}

/** `chain` answers the writer's reads of the chain core. */
export async function openStateSyncDatabase(
  migrations: readonly string[],
  chain: StateSyncQuery,
): Promise<StateSyncDatabaseFixture> {
  const url = pg18FixtureUrl();
  const database = "state_sync_" + randomUUID().replaceAll("-", "");
  const target = new URL(url);
  target.pathname = "/" + database;
  const client = (connectionString: string) =>
    new Client({
      connectionString,
      connectionTimeoutMillis: 2000,
      statement_timeout: 10_000,
    });
  const admin = client(url.toString());
  await admin.connect();
  assert.equal(
    (await admin.query("SHOW server_version_num")).rows[0].server_version_num,
    "180006",
  );
  await admin.query(`CREATE DATABASE ${database}`);
  const control = client(target.toString());
  const runtime = createPgStoreRuntime({
    connectionString: target.toString(),
    maxConnections: 4,
    connectionTimeoutMillis: 2000,
    idleTimeoutMillis: 1000,
    statementTimeoutMillis: 10_000,
    onIdleError() {},
  });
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
    // 0028's rate limits live in a schema an earlier file creates.
    await control.query("CREATE SCHEMA auth");
    for (const name of migrations) {
      await control.query("BEGIN");
      await control.query(
        readFileSync(
          new URL(`../../migrations/postgres/${name}`, import.meta.url),
          "utf8",
        ),
      );
      await control.query("COMMIT");
    }
    await control.query("SET search_path TO state");
    const state = scopedSource(runtime, {
      name: "state",
      schema: "state",
      owner: "metagraphed_fixture",
      relations: NATIVE_SOURCE_RELATIONS.state,
      access: "read-write",
    });
    return {
      control,
      runtime,
      state,
      store: createPgStateSyncStore(state, chain),
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
