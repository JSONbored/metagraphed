import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, beforeEach, describe, it } from "node:test";
import { Client } from "pg";
import {
  createPgStoreRuntime,
  type PgStoreRuntime,
} from "../src/pg-store-runtime.ts";
import { createPgObservations } from "../src/observations-pg.ts";
import {
  persistProbesToNeon,
  pruneChecksNeon,
  rollupFailureReasonsToNeon,
  rollupUptimeDailyToNeon,
  type ObservationsSql,
} from "../src/observations-neon.ts";
import { pg18FixtureUrl } from "./helpers/pg18-fixture.ts";
import { applyOpsSchema, migrationSql } from "./helpers/ops-schema.ts";

const tables = [
  "surface_checks",
  "surface_status",
  "surface_failure_daily",
  "surface_uptime_daily",
];
// The probe history's typed tables (migration 0098), each under the app
// table whose shape its view publishes.
const typed = ["surface_probes", "surface_latest", "surface_days"];
const viewed = ["surface_checks", "surface_status", "surface_uptime_daily"];
const control = new Client({
  connectionString: pg18FixtureUrl().toString(),
  connectionTimeoutMillis: 2000,
  statement_timeout: 5000,
});
// The rows the retired D1 writers produced for these exact inputs, recorded
// once from them (observations-d1.ts at 8c4edb0b) so the native writers stay
// held to the same answers after the D1 path is gone.
type Row = Record<string, unknown>;
const answers = JSON.parse(
  readFileSync(
    new URL("./fixtures/observation-writer-answers.json", import.meta.url),
    "utf8",
  ),
) as {
  alias: { ok: boolean; surface_checks: Row[]; surface_status: Row[] }[];
  rollback: { ok: boolean; surface_checks: Row[]; surface_status: Row[] };
  failures: { ok: boolean; surface_failure_daily: Row[] };
  uptime: { ok1: boolean; first: Row[]; ok2: boolean; second: Row[] };
};
let runtime: PgStoreRuntime;
let native: ObservationsSql;
let ownsSchemas = false;
let dropOps: (() => Promise<void>) | undefined;
const readMigration = (name: string) =>
  readFileSync(
    new URL(`../migrations/postgres/${name}`, import.meta.url),
    "utf8",
  );
const days = [{ date: "2026-11-01", start: 1000, end: 2000 }];
const probe = (
  id: string,
  key: string,
  checked: number,
  status = "ok",
  netuid: number | null = 1,
) => ({
  surface_id: id,
  surface_key: key,
  checked_at_ms: checked,
  status,
  netuid,
  kind: "subnet-api",
  classification: status === "ok" ? "live" : "unreachable",
  latency_ms: status === "ok" ? 10 : null,
  last_ok_ms: status === "ok" ? checked : null,
  consecutive_failures: status === "ok" ? 0 : 1,
});

/** The recorded rows against the app table the mirrors keep and, for the
 * probe history, against the ops view the native readers now read. */
async function compare(table: string, order: string, expected: Row[]) {
  const schemas = viewed.includes(table) ? ["app", "ops"] : ["app"];
  for (const schema of schemas) {
    const actual = (
      await control.query(`SELECT * FROM ${schema}.${table} ORDER BY ${order}`)
    ).rows.map((row) => {
      if (typeof row.ok === "boolean") row.ok = Number(row.ok);
      return row;
    });
    assert.deepEqual(actual, expected, `${schema}.${table}`);
  }
}

describe(
  "pooled observation writers on the migrated PostgreSQL schema",
  { concurrency: false },
  () => {
    before(async () => {
      await control.connect();
      assert.equal(
        (await control.query("SHOW server_version_num")).rows[0]
          .server_version_num,
        "180006",
      );
      await control.query("BEGIN");
      try {
        for (const name of [
          "0000_source_metadata.sql",
          "0007_registry_health.sql",
          "0008_registry_health_activate.sql",
        ])
          await control.query(readMigration(name));
        await control.query("COMMIT");
        ownsSchemas = true;
      } catch (error) {
        await control.query("ROLLBACK");
        throw error;
      }
      dropOps = await applyOpsSchema(control);
      await control.query("BEGIN");
      try {
        await control.query(migrationSql("0098_ops_surface_health.sql"));
        await control.query("COMMIT");
      } catch (error) {
        await control.query("ROLLBACK");
        throw error;
      }
      runtime = createPgStoreRuntime({
        connectionString: pg18FixtureUrl().toString(),
        maxConnections: 2,
        connectionTimeoutMillis: 2000,
        idleTimeoutMillis: 1000,
        statementTimeoutMillis: 5000,
        onIdleError: (error) => {
          throw error;
        },
      });
      native = createPgObservations(runtime);
    });
    beforeEach(async () => {
      await control.query(
        `TRUNCATE ${[
          ...tables.map((name) => `app.${name}`),
          ...typed.map((name) => `ops.${name}`),
        ].join(",")}`,
      );
    });
    after(async () => {
      try {
        await runtime?.close();
        await dropOps?.();
        if (ownsSchemas)
          await control.query(
            "DROP SCHEMA app CASCADE; DROP SCHEMA source_meta CASCADE",
          );
      } finally {
        await control.end();
      }
    });

    it("matches probe history and aliases across replay, renames and older observations", async () => {
      const steps = [
        [probe("alias", "old", 1100)],
        [probe("alias", "new", 1200)],
        [probe("alias", "older", 1150)],
        [probe("alias", "new", 1300, "failed")],
        [probe("alias", "new", 1300, "failed")],
      ];
      assert.equal(answers.alias.length, steps.length);
      for (const [index, rows] of steps.entries()) {
        const expected = answers.alias[index]!;
        assert.equal(
          (await persistProbesToNeon(native, rows, 1400)).ok,
          expected.ok,
        );
        await compare(
          "surface_checks",
          "surface_id,checked_at",
          expected.surface_checks,
        );
        await compare("surface_status", "surface_id", expected.surface_status);
      }
    });

    it("rolls back the whole probe batch after a later source constraint fails", async () => {
      const rows = [
        probe("valid", "key", 1100),
        { ...probe("bad", "other", 1200), surface_id: null },
      ];
      assert.equal(answers.rollback.ok, false);
      assert.equal((await persistProbesToNeon(native, rows, 1400)).ok, false);
      await compare(
        "surface_checks",
        "surface_id,checked_at",
        answers.rollback.surface_checks,
      );
      await compare(
        "surface_status",
        "surface_id",
        answers.rollback.surface_status,
      );
    });

    it("matches failure rollups including the source NULL and minus-one collision", async () => {
      const rows = [
        probe("a", "a", 1100, "failed", null),
        probe("b", "b", 1100, "failed", -1),
        probe("b", "b", 1200, "failed", -1),
        probe("c", "c", 1100, "failed", 2),
      ];
      await persistProbesToNeon(native, rows, 1400);
      assert.equal(
        (await rollupFailureReasonsToNeon(native, days, 1500)).ok,
        answers.failures.ok,
      );
      await compare(
        "surface_failure_daily",
        "kind,classification,netuid NULLS FIRST",
        answers.failures.surface_failure_daily,
      );
    });

    it("matches uptime percentiles and preserves prior rollup data when raw history is empty", async () => {
      const rows = [
        probe("a", "a", 1100),
        probe("a", "a", 1200, "failed"),
        { ...probe("a", "a", 1300), latency_ms: 21 },
      ];
      await persistProbesToNeon(native, rows, 1400);
      assert.equal(
        (await rollupUptimeDailyToNeon(native, days, 1500)).ok,
        answers.uptime.ok1,
      );
      await compare(
        "surface_uptime_daily",
        "surface_id,day",
        answers.uptime.first,
      );
      assert.equal((await pruneChecksNeon(native, 2000)).ok, true);
      assert.equal(
        (await rollupUptimeDailyToNeon(native, days, 1600)).ok,
        answers.uptime.ok2,
      );
      await compare(
        "surface_uptime_daily",
        "surface_id,day",
        answers.uptime.second,
      );
    });
  },
);
