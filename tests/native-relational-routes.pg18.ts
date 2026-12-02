import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { before, after, beforeEach, describe, it } from "node:test";
import { Client, Pool } from "pg";
import { createPgStoreRuntime } from "../src/pg-store-runtime.ts";
import worker from "../workers/data-api.ts";
import { dataApiEnv } from "./helpers/worker-env.ts";
import { pg18FixtureUrl } from "./helpers/pg18-fixture.ts";
import { pg18Reference } from "./helpers/pg18-reference.ts";
import { openRelationStateDatabase } from "./helpers/pg18-relation-state.ts";
import {
  ALICE,
  BASE,
  IDENTITY_SECOND,
} from "./helpers/relation-state-fixture.ts";
import { createPgAccountIdentityStateStore } from "../src/pg-account-identity.ts";

const connectionString = pg18FixtureUrl().toString();
const schema = "native_relational_fixture";
const control = new Client({
  connectionString,
  connectionTimeoutMillis: 2000,
  statement_timeout: 5000,
});
const runtime = createPgStoreRuntime(
  {
    connectionString,
    maxConnections: 2,
    connectionTimeoutMillis: 2000,
    idleTimeoutMillis: 1000,
    statementTimeoutMillis: 5000,
    onIdleError() {},
  },
  (config) => new Pool({ ...config, options: `-c search_path=${schema}` }),
);
const tables = [
  "surface_status",
  "subnet_hyperparams",
  "subnet_hyperparams_history",
  "account_identity",
  "account_identity_history",
];
const reference = pg18Reference("native-relational-routes");
let ownsSchema = false;
const ctx = { waitUntil() {} } as unknown as ExecutionContext;
const paths = [
  "internal/health-status-live",
  "internal/health-status-live?since=15",
  "internal/health-status-live?since=10.5",
  "internal/health-status-live?since=1e30",
  "subnets/7/hyperparameters",
  "subnets/99/hyperparameters",
  "subnets/7/hyperparameters/history",
  "subnets/1111111111111111168/hyperparameters",
  "subnets/999999999999999999999999999999/hyperparameters",
  "subnets/7/hyperparameters/history?limit=1",
  "subnets/7/hyperparameters/history?limit=1&offset=1",
  "accounts/%C3%A9/identity",
  "accounts/missing/identity",
  "accounts/%00/identity",
  "accounts/%C3%A9/identity-history",
  "accounts/%C3%A9/identity-history?limit=1",
  "accounts/%C3%A9/identity-history?limit=1&offset=1",
  "accounts/%00/identity-history",
];

async function insert(
  table: string,
  row: Record<string, string | number | boolean | null>,
) {
  const names = Object.keys(row);
  const values = Object.values(row);
  await control.query(
    `INSERT INTO ${schema}.${table} (${names.join(",")}) VALUES (${names.map((_, index) => `$${index + 1}`).join(",")})`,
    values,
  );
}

async function compare(path: string) {
  const request = new Request(`https://example.com/api/v1/${path}`);
  const nativeEnv = {
    ...dataApiEnv(),
    NATIVE_READ_STORE: { tables, store: runtime.read },
  };
  const actual = await worker.fetch(request.clone(), nativeEnv, ctx);
  assert.equal(actual.status, reference.next(path), path);
  const body = await actual.text();
  assert.equal(body, reference.next(path), path);
  return JSON.parse(body);
}

describe("native relational data API parity", { concurrency: false }, () => {
  before(async () => {
    await control.connect();
    assert.equal(
      (await control.query("SHOW server_version_num")).rows[0]
        .server_version_num,
      "180006",
    );
    const exists = await control.query(
      "SELECT 1 FROM pg_namespace WHERE nspname=$1",
      [schema],
    );
    assert.equal(
      exists.rowCount,
      0,
      "Refuse to replace an existing fixture schema",
    );
    ownsSchema = true;
    for (const filename of [
      "0007_registry_health.sql",
      "0012_economic_history.sql",
      "0014_account_observations.sql",
    ]) {
      const sql = readFileSync(
        new URL(`../migrations/postgres/${filename}`, import.meta.url),
        "utf8",
      );
      await control.query(sql.replace(/\bapp\b/g, schema));
    }
  });
  beforeEach(async () => {
    await control.query(
      `TRUNCATE ${tables.map((table) => `${schema}.${table}`).join(",")}`,
    );
  });
  after(async () => {
    await runtime.close();
    if (ownsSchema)
      await control.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await control.end();
    reference.done();
  });
  it("retains each empty-family cold response", async () => {
    for (const path of paths) await compare(path);
  });
  it("preserves live identity, numeric/boolean hyperparameters, health filters and missing identities", async () => {
    await insert("surface_status", {
      surface_id: "a",
      netuid: 7,
      status: "up",
      last_checked: 10,
      consecutive_failures: 0,
    });
    await insert("surface_status", {
      surface_id: "é",
      status: "down",
      last_checked: 20,
      consecutive_failures: 2,
    });
    await insert("subnet_hyperparams", {
      netuid: 7,
      captured_at: 1793491200000,
      tempo: 12,
      registration_allowed: true,
      commit_reveal_enabled: false,
      min_burn_tao: 0.125,
      weights_version: "9007199254740993",
    });
    await insert("account_identity", {
      account: "é",
      name: "Native identity",
      url: "https://example.com",
      captured_at: 1793491200000,
    });
    await control.query(
      `INSERT INTO ${schema}.surface_status(surface_id,netuid,last_checked) VALUES('wide',9007199254740993,9007199254740993)`,
    );
    await control.query(
      `INSERT INTO ${schema}.subnet_hyperparams(netuid,captured_at,tempo) VALUES(1111111111111111168,1793491200000,99)`,
    );
    for (const path of paths) await compare(path);
  });
  it("answers identity from the state schema first where its store is bound", async () => {
    const fixture = await openRelationStateDatabase();
    try {
      // The retired table's copy disagrees; the state schema answers.
      await insert("account_identity", {
        account: ALICE,
        name: "Retired copy",
        captured_at: 1793491200000,
      });
      const env = {
        ...dataApiEnv(),
        NATIVE_READ_STORE: { tables, store: runtime.read },
        ACCOUNT_IDENTITY_STATE_STORE: createPgAccountIdentityStateStore({
          state: fixture.state,
          views: fixture.views,
        }),
      };
      const current = await worker.fetch(
        new Request(`https://example.com/api/v1/accounts/${ALICE}/identity`),
        env,
        ctx,
      );
      assert.equal(current.status, 200);
      const identity = (await current.json()) as Record<string, unknown>;
      assert.equal(identity.name, IDENTITY_SECOND.name);
      assert.equal(identity.storage_version, 2);
      const history = await worker.fetch(
        new Request(
          `https://example.com/api/v1/accounts/${ALICE}/identity-history?limit=1`,
        ),
        env,
        ctx,
      );
      assert.equal(history.status, 200);
      const page = (await history.json()) as Record<string, unknown>;
      assert.equal(page.next_cursor, `${BASE + 3}.2`);
      // With nothing read the state schema declines cold, never falling
      // back to the retired table.
      await fixture.control.query(
        "DELETE FROM state.observations WHERE family = 'identities'",
      );
      const cold = await worker.fetch(
        new Request(`https://example.com/api/v1/accounts/${ALICE}/identity`),
        env,
        ctx,
      );
      assert.equal(cold.status, 503);
    } finally {
      await fixture.close();
    }
  });
  it("retains descending keyset ties and opaque cursors for both history families", async () => {
    for (const [id, time] of [
      [1, 1793491200000],
      [2, 1793491200000],
      [3, 1793577600000],
    ]) {
      await insert("subnet_hyperparams_history", {
        id,
        netuid: id === 2 ? 8 : 7,
        observed_at: time,
        hyperparams_hash: `h${id}`,
        tempo: id,
        registration_allowed: id === 1,
      });
      await insert("account_identity_history", {
        id,
        account: id === 2 ? "other" : "é",
        observed_at: time,
        identity_hash: `h${id}`,
        name: `Identity ${id}`,
      });
    }
    for (const path of paths) await compare(path);
    for (const path of [
      "subnets/7/hyperparameters/history",
      "accounts/%C3%A9/identity-history",
    ]) {
      const first = await compare(`${path}?limit=1`);
      assert.ok(first.next_cursor);
      await compare(
        `${path}?limit=1&cursor=${encodeURIComponent(first.next_cursor)}`,
      );
    }
  });
});
