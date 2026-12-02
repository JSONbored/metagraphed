// Migration 0098 on PostgreSQL 18: the probe history moves to typed tables in
// ops beside the app tables the previous image still writes. What this
// proves, in rollout order:
//   - the rows held when it is applied move exactly, inside the probes'
//     declared retention window, and the ones the typed tables cannot hold
//     are left behind;
//   - every previous-image write afterwards reaches ops, as a role that holds
//     no ops grant at all, alias renames included;
//   - every new-image write reaches the app tables, so a restored previous
//     image reads what this one wrote;
//   - the readers' window predicates through the views use the expression
//     indexes, and the ops read store finds the views ahead of the app tables
//     and the app relations beside them.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { Client, Pool } from "pg";
import { scopedSource } from "../src/native-api-process.ts";
import { nativeSourceDefinitions } from "../src/native-source-manifest.ts";
import { createPgStoreRuntime } from "../src/pg-store-runtime.ts";
import {
  createPgSurfaceHealthReads,
  pruneTypedProbes,
  rollupTypedUptime,
  writeTypedProbes,
} from "../src/surface-health-pg.ts";
import { pg18FixtureUrl } from "./helpers/pg18-fixture.ts";
import { applyOpsSchema, migrationSql } from "./helpers/ops-schema.ts";

const MIGRATION = "0098_ops_surface_health.sql";
const DAY = 86_400_000;
const base = pg18FixtureUrl();
const suffix = randomBytes(6).toString("hex");
const database = `ops_surface_${suffix}`;
const writerRole = `ops_surface_previous_${suffix}`;
const target = new URL(base);
target.pathname = `/${database}`;
const client = (url = target, name = "ops-surface-fixture") =>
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
const opsViews = scopedSource(
  runtime,
  nativeSourceDefinitions({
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
  }).find((definition) => definition.name === "ops_views")!,
);
let created = false;
let roleCreated = false;
const now = Date.now();

type Row = Record<string, unknown>;
const rows = async (text: string, values: unknown[] = []) =>
  (await db.query(text, values)).rows as Row[];
const runner = {
  unsafe: async (text: string, values?: unknown[]) =>
    (await db.query(text, values)).rows,
};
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

/** The same rows on both sides: the app table and the ops view of its name. */
async function mirrored(table: string, where: string, order: string) {
  const app = await rows(
    `SELECT * FROM app.${table} WHERE ${where} ORDER BY ${order}`,
  );
  assert.ok(app.length > 0, `${table}: the comparison reads rows`);
  assert.deepEqual(
    await rows(`SELECT * FROM ops.${table} WHERE ${where} ORDER BY ${order}`),
    app,
    table,
  );
}

describe(
  "the probe history's typed tables over the previous image's",
  { concurrency: false },
  () => {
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
        for (const name of [
          "0000_source_metadata.sql",
          "0007_registry_health.sql",
          "0008_registry_health_activate.sql",
        ])
          await db.query(migrationSql(name));
      });
      await applyOpsSchema(db);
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

    it("moves every row it can type, inside the probes' retention window", async () => {
      await db.query(
        `INSERT INTO app.surface_checks (surface_id, surface_key, netuid, kind,
           status, classification, latency_ms, status_code, ok, checked_at)
         VALUES
           ('a', 'ka', 1, 'rpc', 'ok', 'live', 10, 200, true, $1),
           ('a', 'ka', 1, 'rpc', 'failed', 'down', -5, 1000, NULL, $2),
           ('b', NULL, NULL, NULL, 'ok', NULL, NULL, NULL, NULL, $3),
           ('old', 'ko', 2, 'rpc', 'ok', 'live', 1, 200, true, $4),
           ('neg', NULL, NULL, NULL, 'ok', NULL, NULL, NULL, true, -1)`,
        [now - 2 * 3_600_000, now - 3_600_000, now - 60_000, now - 40 * DAY],
      );
      await db.query(
        `INSERT INTO app.surface_status (surface_id, surface_key, netuid, kind,
           url, provider, status, classification, latency_ms, status_code,
           last_checked, last_ok, consecutive_failures, updated_at)
         VALUES
           ('a', 'ka', 1, 'rpc', 'https://a.test', 'p', 'failed', 'down', NULL,
            503, $1, $2, 1, $1),
           ('b', NULL, NULL, NULL, NULL, NULL, 'ok', NULL, -3, NULL, -5, NULL,
            -2, $1)`,
        [now - 3_600_000, now - 2 * 3_600_000],
      );
      await db.query(
        `INSERT INTO app.surface_uptime_daily (surface_id, surface_key, netuid,
           day, samples, ok_count, uptime_ratio, avg_latency_ms, status,
           latency_samples, p50_latency_ms, p95_latency_ms, p99_latency_ms,
           updated_at)
         VALUES
           ('a', 'ka', 1, '2026-11-30', 10, 9, 0.9, 12, 'degraded', 9, 10, 20,
            30, $1),
           ('a', 'ka', 1, '2026-02-30', 1, 1, 1, 1, 'ok', 1, 1, 1, 1, $1),
           ('c', NULL, NULL, '2026-12-01', 2, 3, 1, 1, 'ok', 2, 1, 1, 1, $1),
           ('d', 'kd', 3, '2026-12-01', 4, 4, 1.5, -3, 'ok', 4, 1, 2, 3, $1)`,
        [now],
      );

      await inTransaction(async () => {
        await db.query(migrationSql(MIGRATION));
      });

      // The probes inside the window, a reading outside its range as null and
      // a missing ok as the status said; the expired and pre-1970 ones stay.
      assert.deepEqual(
        await rows(
          "SELECT * FROM ops.surface_checks ORDER BY surface_id, checked_at",
        ),
        await rows(
          `SELECT surface_id, surface_key, netuid, kind, status, classification,
             CASE WHEN latency_ms >= 0 THEN latency_ms END AS latency_ms,
             CASE WHEN status_code BETWEEN 0 AND 999 THEN status_code END
               AS status_code,
             COALESCE(ok, status = 'ok', false) AS ok, checked_at
           FROM app.surface_checks WHERE surface_id IN ('a', 'b')
           ORDER BY surface_id, checked_at`,
        ),
      );
      assert.deepEqual(
        await rows(
          "SELECT surface_id, latency_ms, status_code, ok FROM ops.surface_probes WHERE status = 'failed'",
        ),
        [{ surface_id: "a", latency_ms: null, status_code: null, ok: false }],
      );
      // Every status, an instant outside 1970 through 9999 as null.
      await mirrored("surface_status", "surface_id = 'a'", "surface_id");
      assert.deepEqual(
        await rows(
          "SELECT latency_ms, last_checked, consecutive_failures::int FROM ops.surface_status WHERE surface_id = 'b'",
        ),
        [{ latency_ms: null, last_checked: null, consecutive_failures: 0 }],
      );
      // Every day a date can hold whose counts add up, a ratio outside 0 to 1
      // and a negative latency as null.
      await mirrored(
        "surface_uptime_daily",
        "surface_id = 'a' AND day = '2026-11-30'",
        "day",
      );
      assert.deepEqual(
        await rows(
          `SELECT surface_id, day, uptime_ratio, avg_latency_ms::int,
             p95_latency_ms::int
           FROM ops.surface_uptime_daily ORDER BY surface_id, day`,
        ),
        [
          {
            surface_id: "a",
            day: "2026-11-30",
            uptime_ratio: 0.9,
            avg_latency_ms: 12,
            p95_latency_ms: 20,
          },
          {
            surface_id: "d",
            day: "2026-12-01",
            uptime_ratio: null,
            avg_latency_ms: null,
            p95_latency_ms: 2,
          },
        ],
      );
    });

    it("forwards every previous-image write, as a role that holds no ops grant", async () => {
      await admin.query(
        `CREATE ROLE ${writerRole} LOGIN PASSWORD 'fixture-only'`,
      );
      roleCreated = true;
      await db.query(`GRANT USAGE ON SCHEMA app TO ${writerRole}`);
      await db.query(
        `GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA app TO ${writerRole}`,
      );
      for (const relation of [
        "ops.surface_probes",
        "ops.surface_latest",
        "ops.surface_days",
      ])
        assert.equal(
          (
            await rows(
              "SELECT has_table_privilege($1, $2, 'SELECT') AS held",
              [writerRole, relation],
            )
          )[0]!.held,
          false,
        );
      for (const fn of [
        "ops.surface_checks_forward()",
        "ops.surface_probes_back()",
        "ops.surface_status_forward()",
        "ops.surface_latest_back()",
        "ops.surface_uptime_daily_forward()",
        "ops.surface_days_back()",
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
      const previous = client(url, "ops-surface-previous-image");
      await previous.connect();
      try {
        const at = now - 30_000;
        await previous.query(
          `INSERT INTO app.surface_checks (surface_id, surface_key, netuid,
             kind, status, classification, latency_ms, status_code, ok,
             checked_at)
           VALUES ('e', 'ke', 5, 'rpc', 'ok', 'live', 7, 200, true, $1)`,
          [at],
        );
        await mirrored("surface_checks", "surface_id = 'e'", "checked_at");
        await previous.query(
          "UPDATE app.surface_checks SET status = 'failed', ok = false, checked_at = $2 WHERE surface_id = 'e' AND checked_at = $1",
          [at, at + 1],
        );
        await mirrored("surface_checks", "surface_id = 'e'", "checked_at");
        await previous.query(
          "DELETE FROM app.surface_checks WHERE surface_id = 'e'",
        );
        assert.deepEqual(
          await rows(
            "SELECT * FROM ops.surface_probes WHERE surface_id = 'e'",
          ),
          [],
        );

        // A new key under a display id moves the older holder aside, on both
        // sides, as the app table's own alias trigger decides it.
        const status = `INSERT INTO app.surface_status (surface_id,
            surface_key, netuid, kind, url, provider, status, classification,
            latency_ms, status_code, last_checked, last_ok,
            consecutive_failures, updated_at)
          VALUES ('e', $1, 5, 'rpc', 'https://e.test', 'p', 'ok', 'live', 7,
            200, $2, $2, 0, $2)`;
        await previous.query(status, ["ke", at]);
        await previous.query(status, ["ke2", at + 1000]);
        const ids =
          "surface_id IN ('e', 'history:ke') OR surface_key IN ('ke', 'ke2')";
        await mirrored("surface_status", ids, "surface_id");
        assert.deepEqual(
          (
            await rows(
              `SELECT surface_id FROM ops.surface_status WHERE ${ids} ORDER BY surface_id`,
            )
          ).map((row) => row.surface_id),
          ["e", "history:ke"],
        );

        await previous.query(
          `INSERT INTO app.surface_uptime_daily (surface_id, surface_key,
             netuid, day, samples, ok_count, uptime_ratio, status, updated_at)
           VALUES ('e', 'ke2', 5, '2026-11-20', 3, 2, 0.6667, 'degraded', $1)`,
          [at],
        );
        await mirrored("surface_uptime_daily", "surface_id = 'e'", "day");
        await previous.query(
          "UPDATE app.surface_uptime_daily SET day = '2026-11-21' WHERE surface_id = 'e'",
        );
        await mirrored("surface_uptime_daily", "surface_id = 'e'", "day");
        await previous.query(
          "DELETE FROM app.surface_uptime_daily WHERE surface_id = 'e'",
        );
        assert.deepEqual(
          await rows("SELECT * FROM ops.surface_days WHERE surface_id = 'e'"),
          [],
        );
      } finally {
        await previous.end();
      }
    });

    it("writes the new image's probes, rollups and prunes back to the app tables", async () => {
      const day = Date.UTC(2026, 10, 15);
      const probe = (
        checked: number,
        status: string,
        latency: number | null,
      ) => ({
        surface_id: "n",
        surface_key: "kn",
        netuid: 9,
        kind: "rpc",
        url: "https://n.test",
        provider: "p",
        status,
        classification: status === "ok" ? "live" : "down",
        latency_ms: latency,
        status_code: status === "ok" ? 200 : 503,
        checked_at_ms: checked,
        last_ok_ms: status === "ok" ? checked : null,
        consecutive_failures: status === "ok" ? 0 : 1,
      });
      await inTransaction(async () => {
        await writeTypedProbes(runner, [probe(day + 1000, "ok", 30)], day);
        await writeTypedProbes(runner, [probe(day + 2000, "ok", 10)], day);
        await writeTypedProbes(
          runner,
          [probe(day + 3000, "failed", null)],
          day,
        );
      });
      await mirrored("surface_checks", "surface_id = 'n'", "checked_at");
      await mirrored("surface_status", "surface_id = 'n'", "surface_id");
      // The newest ok is kept through a failure after it.
      assert.deepEqual(
        await rows(
          "SELECT last_ok::text, consecutive_failures::int FROM ops.surface_status WHERE surface_id = 'n'",
        ),
        [{ last_ok: String(day + 2000), consecutive_failures: 1 }],
      );

      await inTransaction(() =>
        rollupTypedUptime(
          runner,
          [{ date: "2026-11-15", start: day, end: day + DAY }],
          day + DAY,
        ),
      );
      await mirrored("surface_uptime_daily", "surface_id = 'n'", "day");
      assert.deepEqual(
        await rows(
          `SELECT day, samples::int, ok_count::int, uptime_ratio,
             latency_samples::int, p50_latency_ms::int, status
           FROM ops.surface_uptime_daily WHERE surface_id = 'n'`,
        ),
        [
          {
            day: "2026-11-15",
            samples: 3,
            ok_count: 2,
            uptime_ratio: 0.6667,
            latency_samples: 2,
            p50_latency_ms: 10,
            status: "degraded",
          },
        ],
      );

      await inTransaction(() => pruneTypedProbes(runner, day + 2500));
      assert.deepEqual(
        (
          await rows(
            "SELECT checked_at FROM app.surface_checks WHERE surface_id = 'n'",
          )
        ).length,
        1,
      );
      await mirrored("surface_checks", "surface_id = 'n'", "checked_at");
    });

    it("serves the readers' windows from the expression indexes", async () => {
      const plan = async (text: string) => {
        await db.query("BEGIN");
        try {
          await db.query("SET LOCAL enable_seqscan = off");
          return (await rows(`EXPLAIN ${text}`))
            .map((row) => row["QUERY PLAN"])
            .join("\n");
        } finally {
          await db.query("ROLLBACK");
        }
      };
      for (const [text, index] of [
        [
          "SELECT * FROM ops.surface_checks WHERE netuid = 1 AND checked_at >= 0",
          /surface_probes_netuid_ms/,
        ],
        [
          "SELECT * FROM ops.surface_checks WHERE checked_at >= 0",
          /surface_probes_ms/,
        ],
        [
          "SELECT * FROM ops.surface_uptime_daily WHERE netuid = 1 AND day >= '2026-11-01'",
          /surface_days_netuid_iso/,
        ],
        [
          "SELECT * FROM ops.surface_uptime_daily WHERE day >= '2026-11-01'",
          /surface_days_iso/,
        ],
      ] as const)
        assert.match(await plan(text), index, text);
    });

    it("reads the views ahead of the app tables, and the app relations beside them", async () => {
      const store = createPgSurfaceHealthReads(opsViews);
      const row = await store.first<Row>(
        `SELECT 'surface_checks'::regclass = 'ops.surface_checks'::regclass AS checks,
           'surface_status'::regclass = 'ops.surface_status'::regclass AS status,
           'surface_uptime_daily'::regclass = 'ops.surface_uptime_daily'::regclass AS days,
           'surfaces'::regclass = 'app.surfaces'::regclass AS beside,
           (SELECT count(*)::int FROM surface_checks WHERE surface_id = 'n') AS probes`,
      );
      assert.deepEqual(row, {
        checks: true,
        status: true,
        days: true,
        beside: true,
        probes: 1,
      });
      assert.deepEqual(
        await store.query<Row>(
          "SELECT surface_id FROM surface_status WHERE surface_id = 'n'",
        ),
        [{ surface_id: "n" }],
      );
    });
    });
  },
);
