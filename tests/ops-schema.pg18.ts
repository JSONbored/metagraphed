// Migration 0086 on PostgreSQL 18: the ops schema opens beside the app tables
// the previous image still writes. What this proves, in rollout order:
//   - the rows held when it is applied move exactly, and the ones the typed
//     tables cannot hold are named and left behind;
//   - a previous-image write waits for the migration rather than landing
//     between its copy and its forwarding;
//   - every previous-image write afterwards reaches ops, as a role that holds
//     no ops grant at all, and both images draw verdict ids from one sequence;
//   - the new image's lane readers answer exactly what the generic statements
//     answer over the same verdicts.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { after, before, describe, it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Client, Pool } from "pg";
import { createPgLaneHealth } from "../src/lane-health-pg.ts";
import {
  loadLatestLaneHealth,
  recordLaneVerdict,
  type LaneHealthDb,
  type LaneHealthRecord,
} from "../src/lane-health.ts";
import {
  loadLaneFaultRates,
  loadLaneMaxGap,
  loadLaneStaleRuns,
  loadLaneUnknownRuns,
} from "../src/lane-alarm.ts";
import { scopedSource } from "../src/native-api-process.ts";
import { nativeSourceDefinitions } from "../src/native-source-manifest.ts";
import { createPgGeneratedArtifactStore } from "../src/pg-generated-artifacts.ts";
import { createPgStoreRuntime } from "../src/pg-store-runtime.ts";
import { pg18FixtureUrl } from "./helpers/pg18-fixture.ts";
import { migrationSql, OPS_SCHEMA_MIGRATION } from "./helpers/ops-schema.ts";

const base = pg18FixtureUrl();
const suffix = randomBytes(6).toString("hex");
const database = `ops_schema_${suffix}`;
const writerRole = `ops_previous_image_${suffix}`;
const target = new URL(base);
target.pathname = `/${database}`;
const client = (url = target, name = "ops-schema-fixture") =>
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
    maxConnections: 3,
    connectionTimeoutMillis: 2000,
    idleTimeoutMillis: 1000,
    statementTimeoutMillis: 5000,
    onIdleError() {},
  },
  (config) => new Pool(config),
);
const owner = target.username;
const ops = scopedSource(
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
  }).find((definition) => definition.name === "ops")!,
);
const lanes = createPgLaneHealth(ops);
let created = false;
let roleCreated = false;

type Row = Record<string, unknown>;
const rows = async (text: string, values: unknown[] = []) =>
  (await db.query(text, values)).rows as Row[];

/** The previous image's lane write, as its store issued it. */
const previousVerdict = (connection: Client, values: unknown[]) =>
  connection.query(
    "INSERT INTO app.lane_health (lane, verdict, age_ms, detail, checked_at) VALUES ($1, $2, $3, $4, $5) RETURNING source_row_id::text AS id",
    values,
  );

describe(
  "the ops schema over the previous image's tables",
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
      for (const name of [
        "0004_lane_health.sql",
        "0005_lane_health_activate.sql",
        "0006_generated_artifacts.sql",
        "0040_native_export_revisions.sql",
      ]) {
        await db.query("BEGIN");
        await db.query(migrationSql(name));
        await db.query("COMMIT");
      }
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

    it("moves every row it can type, exactly, while the previous image's writer waits", async () => {
      // What the previous image held when the migration arrived.
      for (const values of [
        ["a", "ok", 1500, "first", 1_700_000_000_000],
        ["a", "stale", null, "tie", 1_700_000_060_000],
        ["a", "unknown", null, "tie", 1_700_000_060_000],
        [
          "b",
          "degraded",
          5,
          "a verdict outside the vocabulary",
          1_700_000_001_000,
        ],
        ["", "ok", null, "no lane name", 1_700_000_002_000],
        ["c", "ok", null, "after year 9999", 253_402_300_800_000],
        ["c", "ok", null, "before 1970", -1],
        [
          "d",
          "stale",
          253_402_300_800_000,
          "an age past year 9999",
          1_700_000_003_000,
        ],
        ["e", "ok", 0, null, 0],
      ])
        await previousVerdict(db, values);
      await db.query(
        `INSERT INTO app.generated_artifacts (key, payload, updated_at) VALUES
        ('exact', '{ "spaced" : 1.50, "nul": "\\u0000" }', '2026-01-02T03:04:05.678Z'),
        ('unreadable stamp', '{"x":1}', 'not a time');
       INSERT INTO app.generated_artifacts (key, payload) VALUES ('default stamp', '{}');
       INSERT INTO app.native_export_revisions (family, revision) VALUES
        ('subnet_snapshots', 4), ('subnet_snapshots/2026-01-01', 2),
        ('subnet_snapshots/2026-02-30', 1), ('account_balances', 7),
        ('orphan/2026-01-01', 1)`,
      );
      const held = await rows(
        "SELECT source_row_id::text AS id, lane, verdict, age_ms::text, detail, checked_at::text FROM app.lane_health ORDER BY source_row_id",
      );

      const writer = client(target, "ops-schema-previous-writer");
      await writer.connect();
      let waiting: Promise<{ rows: { id: string }[] }> | undefined;
      try {
        await db.query("BEGIN");
        await db.query(migrationSql(OPS_SCHEMA_MIGRATION));
        waiting = previousVerdict(writer, [
          "a",
          "ok",
          null,
          "written during the migration",
          1_700_000_120_000,
        ]);
        let blocked = false;
        for (let attempt = 0; attempt < 80 && !blocked; attempt += 1) {
          const state = await rows(
            "SELECT wait_event_type FROM pg_stat_activity WHERE application_name = 'ops-schema-previous-writer'",
          );
          blocked = state[0]?.wait_event_type === "Lock";
          if (!blocked) await delay(25);
        }
        assert.equal(
          blocked,
          true,
          "the previous image waits for the migration",
        );
        await db.query("COMMIT");
        const during = (await waiting).rows[0]!.id;
        // Written after the copy, so it reached ops through the forwarding,
        // with an id from the shared sequence.
        assert.deepEqual(
          await rows(
            "SELECT lane, detail FROM ops.lane_verdicts WHERE id = $1",
            [during],
          ),
          [{ lane: "a", detail: "written during the migration" }],
        );
        assert.ok(BigInt(during) > BigInt(held.at(-1)!.id as string));
      } finally {
        await db.query("ROLLBACK").catch(() => undefined);
        await writer.end();
      }

      // Exactly the rows a typed verdict can carry, ids kept.
      const typed = held.filter(
        (row) =>
          row.lane !== "" &&
          BigInt(row.checked_at as string) >= 0n &&
          BigInt(row.checked_at as string) <= 253_402_300_799_999n &&
          (row.age_ms === null ||
            BigInt(row.age_ms as string) <= 253_402_300_799_999n),
      );
      assert.deepEqual(
        typed.map((row) => row.detail),
        ["first", "tie", "tie", "a verdict outside the vocabulary", null],
      );
      assert.deepEqual(
        await rows(
          `SELECT id::text, lane, verdict, ops.span_ms(age)::text AS age_ms, detail,
           ops.epoch_ms(checked_at)::text AS checked_at
         FROM ops.lane_verdicts WHERE id <= $1 ORDER BY id`,
          [held.at(-1)!.id],
        ),
        typed.map((row) => ({
          ...row,
          verdict: row.verdict === "degraded" ? "unknown" : row.verdict,
        })),
      );
      assert.deepEqual(
        (await rows("SELECT lane FROM ops.lanes ORDER BY lane")).map(
          (row) => row.lane,
        ),
        ["a", "b", "e"],
      );

      assert.deepEqual(
        await rows(
          "SELECT key, payload::text AS payload, to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS stamp FROM ops.generated_artifacts WHERE key <> 'unreadable stamp' ORDER BY key",
        ),
        await rows(
          "SELECT key, payload, updated_at AS stamp FROM app.generated_artifacts WHERE key <> 'unreadable stamp' ORDER BY key",
        ),
      );
      assert.equal(
        (
          await rows(
            "SELECT count(*)::int AS n FROM ops.generated_artifacts WHERE key = 'unreadable stamp' AND updated_at IS NOT NULL",
          )
        )[0]!.n,
        1,
      );

      assert.deepEqual(
        await rows(
          "SELECT family, revision::int FROM ops.export_revisions ORDER BY family",
        ),
        [
          { family: "account_balances", revision: 7 },
          { family: "subnet_snapshots", revision: 4 },
        ],
      );
      // A day the calendar lacks, and a day of no family, have nowhere to go.
      assert.deepEqual(
        await rows(
          "SELECT family, to_char(day, 'YYYY-MM-DD') AS day, revision::int FROM ops.export_day_revisions",
        ),
        [{ family: "subnet_snapshots", day: "2026-01-01", revision: 2 }],
      );
      assert.deepEqual(
        await rows(
          "SELECT relation, keep::text FROM ops.retention_windows ORDER BY relation",
        ),
        [
          { relation: "app.subnet_burn_history", keep: "90 days" },
          { relation: "app.surface_checks", keep: "30 days" },
          { relation: "ops.lane_verdicts", keep: "90 days" },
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
      const url = new URL(target);
      url.username = writerRole;
      url.password = "fixture-only";
      const previous = client(url, "ops-schema-previous-image");
      await previous.connect();
      try {
        for (const relation of [
          "ops.lane_verdicts",
          "ops.lanes",
          "ops.generated_artifacts",
          "ops.export_revisions",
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
          "ops.lane_health_allocate()",
          "ops.lane_health_forward()",
          "ops.generated_artifacts_forward()",
          "ops.native_export_revisions_forward()",
        ])
          assert.equal(
            (
              await rows(
                "SELECT has_function_privilege($1, $2, 'EXECUTE') AS held",
                [writerRole, fn],
              )
            )[0]!.held,
            false,
            fn,
          );

        const id = (
          await previousVerdict(previous, [
            "f",
            "ok",
            10,
            "previous image",
            1_700_000_200_000,
          ])
        ).rows[0]!.id;
        const verdict = () =>
          rows(
            "SELECT lane, verdict, detail, ops.span_ms(age)::int AS age_ms FROM ops.lane_verdicts WHERE id = $1",
            [id],
          );
        assert.deepEqual(await verdict(), [
          { lane: "f", verdict: "ok", detail: "previous image", age_ms: 10 },
        ]);
        await previous.query(
          "UPDATE app.lane_health SET verdict = 'stale', detail = 'updated' WHERE source_row_id = $1",
          [id],
        );
        assert.deepEqual(await verdict(), [
          { lane: "f", verdict: "stale", detail: "updated", age_ms: 10 },
        ]);
        // An update the typed table cannot hold takes the row out of it.
        await previous.query(
          "UPDATE app.lane_health SET checked_at = -5 WHERE source_row_id = $1",
          [id],
        );
        assert.deepEqual(await verdict(), []);
        await previous.query(
          "UPDATE app.lane_health SET checked_at = 1700000200000 WHERE source_row_id = $1",
          [id],
        );
        assert.equal((await verdict()).length, 1);
        // The previous image's own retention delete.
        await previous.query(
          "DELETE FROM app.lane_health WHERE source_row_id = $1",
          [id],
        );
        assert.deepEqual(await verdict(), []);

        await previous.query(
          "INSERT INTO app.generated_artifacts (key, payload, updated_at) VALUES ('forwarded', '{\"v\": 1}', '2026-03-04T05:06:07.089Z')",
        );
        await previous.query(
          "UPDATE app.generated_artifacts SET payload = '{\"v\":  2}' WHERE key = 'forwarded'",
        );
        assert.deepEqual(
          await rows(
            "SELECT payload::text AS payload FROM ops.generated_artifacts WHERE key = 'forwarded'",
          ),
          [{ payload: '{"v":  2}' }],
        );
        await previous.query(
          "UPDATE app.generated_artifacts SET key = 'renamed' WHERE key = 'forwarded'",
        );
        assert.deepEqual(
          (
            await rows(
              "SELECT key FROM ops.generated_artifacts WHERE key IN ('forwarded', 'renamed')",
            )
          ).map((row) => row.key),
          ["renamed"],
        );
        await previous.query(
          "DELETE FROM app.generated_artifacts WHERE key = 'renamed'",
        );
        assert.deepEqual(
          await rows(
            "SELECT key FROM ops.generated_artifacts WHERE key = 'renamed'",
          ),
          [],
        );

        // The source tables' own revision functions, as 0041 attaches them.
        await db.query(
          `CREATE TABLE app.ledger_fixture (snapshot_date text);
         GRANT SELECT, INSERT, UPDATE, DELETE ON app.ledger_fixture TO ${writerRole};
         CREATE TRIGGER native_export_revision BEFORE INSERT OR UPDATE OR DELETE OR TRUNCATE ON app.ledger_fixture
           FOR EACH STATEMENT EXECUTE FUNCTION app.native_export_bump('subnet_snapshots');
         CREATE TRIGGER native_export_closed_day AFTER INSERT OR UPDATE OR DELETE ON app.ledger_fixture
           FOR EACH ROW EXECUTE FUNCTION app.native_export_day_bump('subnet_snapshots', 'snapshot_date')`,
        );
        await previous.query(
          "INSERT INTO app.ledger_fixture VALUES ('2026-01-01'), ('2026-01-05')",
        );
        assert.deepEqual(
          await rows(
            `SELECT revision::int FROM ops.export_revisions WHERE family = 'subnet_snapshots'
           UNION ALL SELECT revision::int FROM app.native_export_revisions WHERE family = 'subnet_snapshots'`,
          ),
          [{ revision: 5 }, { revision: 5 }],
        );
        assert.deepEqual(
          await rows(
            `SELECT to_char(day, 'YYYY-MM-DD') AS day, revision::int FROM ops.export_day_revisions
           WHERE family = 'subnet_snapshots' ORDER BY day`,
          ),
          [
            { day: "2026-01-01", revision: 5 },
            { day: "2026-01-05", revision: 5 },
          ],
        );
      } finally {
        await previous.end();
        await db.query("DROP TABLE IF EXISTS app.ledger_fixture");
        await db.query(
          `REVOKE ALL ON ALL TABLES IN SCHEMA app FROM ${writerRole}`,
        );
        await db.query(`REVOKE USAGE ON SCHEMA app FROM ${writerRole}`);
      }
    });

    it("allocates both images' verdict ids from one sequence, so a rollback never collides", async () => {
      const record: LaneHealthRecord = {
        lane: "g",
        verdict: "ok",
        age_ms: null,
        detail: "new image",
        checked_at: 1_700_000_300_000,
      };
      // The pool reads a safe BIGINT as a number (src/pg-sql.ts).
      const first = (await lanes.insert!(record)) as Row[];
      assert.deepEqual(first, [
        {
          lane: "g",
          verdict: "ok",
          age_ms: null,
          detail: "new image",
          checked_at: 1_700_000_300_000,
        },
      ]);
      const newImage = BigInt(
        (await rows("SELECT max(id)::text AS id FROM ops.lane_verdicts"))[0]!
          .id as string,
      );
      // The previous image restored: its next id is past every id the new
      // image allocated, and its row joins the new image's in ops.
      const restored = BigInt(
        (
          await previousVerdict(db, [
            "g",
            "stale",
            null,
            "previous image",
            1_700_000_310_000,
          ])
        ).rows[0]!.id,
      );
      assert.ok(restored > newImage);
      // Both images writing at once, each from its own connection.
      const other = client(target, "ops-schema-concurrent");
      await other.connect();
      try {
        await Promise.all([
          (async () => {
            for (let index = 0; index < 5; index += 1)
              assert.equal(
                await recordLaneVerdict(lanes, {
                  ...record,
                  detail: `concurrent new ${index}`,
                }),
                true,
              );
          })(),
          (async () => {
            for (let index = 0; index < 5; index += 1)
              await previousVerdict(other, [
                "g",
                "ok",
                null,
                `concurrent previous ${index}`,
                1_700_000_320_000,
              ]);
          })(),
        ]);
      } finally {
        await other.end();
      }
      assert.equal(
        (
          await rows(
            "SELECT count(*)::int AS n FROM ops.lane_verdicts WHERE detail LIKE 'concurrent %'",
          )
        )[0]!.n,
        10,
      );
      // Every verdict the new image wrote is in app under its own id, so a
      // restored previous image reads it.
      assert.deepEqual(
        await rows(
          `SELECT count(*)::int AS n FROM app.lane_health a JOIN ops.lane_verdicts o
             ON o.id = a.source_row_id AND o.detail = a.detail
           WHERE a.detail LIKE 'concurrent new%' OR a.detail = 'new image'`,
        ),
        [{ n: 6 }],
      );
    });

    it("leaves a restored previous image every verdict and document the new image wrote", async () => {
      const checked_at = 1_700_000_900_000;
      assert.equal(
        await recordLaneVerdict(lanes, {
          lane: "restored",
          verdict: "stale",
          age_ms: 42,
          detail: "written by the new image",
          checked_at,
        }),
        true,
      );
      // The previous image's own projection is current: its readers see the
      // verdict as the lane's newest, not a silence since the cutover.
      assert.deepEqual(
        await rows(
          "SELECT verdict, age_ms::int, detail, checked_at::text FROM app.lane_health_current WHERE lane = 'restored'",
        ),
        [
          {
            verdict: "stale",
            age_ms: 42,
            detail: "written by the new image",
            checked_at: String(checked_at),
          },
        ],
      );
      // The new image's retention reaches the previous image's table too.
      await db.query("DELETE FROM ops.lane_verdicts WHERE lane = 'restored'");
      assert.deepEqual(
        await rows("SELECT 1 FROM app.lane_health WHERE lane = 'restored'"),
        [],
      );

      // An archive object the new image replaced: the previous image's
      // compare-and-set must see the replacement, never the cutover's copy.
      const store = createPgGeneratedArtifactStore(ops);
      await store.put("restored-doc", '{"v":1}');
      await store.put("restored-doc", '{"v":2}');
      const stale = await db.query(
        "UPDATE app.generated_artifacts SET payload = '{\"v\":3}' WHERE key = 'restored-doc' AND payload = '{\"v\":1}' RETURNING key",
      );
      assert.equal(stale.rowCount, 0);
      const current = await db.query(
        "UPDATE app.generated_artifacts SET payload = '{\"v\":3}' WHERE key = 'restored-doc' AND payload = '{\"v\":2}' RETURNING key",
      );
      assert.equal(current.rowCount, 1);
      // ...and what the previous image wrote is back in ops, once.
      assert.deepEqual(await store.get("restored-doc"), { v: 3 });
    });

    it("answers every lane reader exactly as the generic statements do over the same verdicts", async () => {
      await db.query("TRUNCATE ops.lane_verdicts, ops.lanes CASCADE");
      const sqlite = new DatabaseSync(":memory:");
      try {
        const source = readFileSync(
          new URL("../db/d1-schema.sql", import.meta.url),
          "utf8",
        );
        for (const match of [
          ...source.matchAll(
            /^CREATE TABLE lane_health(?:_(?:clocks|current|verdict_latest))? \([\s\S]*?;\n/gm,
          ),
          ...source.matchAll(
            /^CREATE TRIGGER lane_health_[^\n]+[\s\S]*?^END;/gm,
          ),
        ])
          sqlite.exec(match[0]);
        const generic: LaneHealthDb = {
          query: async (text, values = []) =>
            sqlite.prepare(text).all(...(values as never[])),
          run: async (text, values = []) => {
            const result = sqlite.prepare(text).run(...(values as never[]));
            return { changes: Number(result.changes) };
          },
        };
        const now = Date.now();
        const minute = 60_000;
        const verdicts: LaneHealthRecord[] = [];
        // A lane flapping through every verdict, ties at one instant included.
        for (let tick = 0; tick < 12; tick += 1)
          verdicts.push({
            lane: "flapping",
            verdict: (["ok", "stale", "unknown"] as const)[tick % 3]!,
            age_ms: tick * 1000,
            detail: `tick ${tick}`,
            checked_at: now - (60 - tick * 5) * minute,
          });
        verdicts.push(
          {
            lane: "flapping",
            verdict: "ok",
            age_ms: null,
            detail: "tie, better",
            checked_at: now - 2 * minute,
          },
          {
            lane: "flapping",
            verdict: "stale",
            age_ms: 7,
            detail: "tie, worse",
            checked_at: now - 2 * minute,
          },
          // A run of one verdict since its last other one.
          ...[30, 20, 10].map((back) => ({
            lane: "stuck",
            verdict: "stale" as const,
            age_ms: back * minute,
            detail: null,
            checked_at: now - back * minute,
          })),
          {
            lane: "stuck",
            verdict: "ok",
            age_ms: 0,
            detail: "before the run",
            checked_at: now - 40 * minute,
          },
          // One row: no cadence sample at all.
          {
            lane: "single",
            verdict: "unknown",
            age_ms: null,
            detail: null,
            checked_at: now - 3 * minute,
          },
          // Two rows of one verdict at one instant: the first written stands.
          ...["first written", "second written"].map((detail) => ({
            lane: "equal-tie",
            verdict: "ok" as const,
            age_ms: null,
            detail,
            checked_at: now - 4 * minute,
          })),
          // Never healthy, and two rows at one instant.
          ...[0, 1].map(() => ({
            lane: "never-ok",
            verdict: "unknown" as const,
            age_ms: null,
            detail: "same instant",
            checked_at: now - 9 * minute,
          })),
        );
        for (const verdict of verdicts) {
          assert.equal(await recordLaneVerdict(lanes, verdict), true);
          assert.equal(await recordLaneVerdict(generic, verdict), true);
        }
        assert.deepEqual(
          await loadLatestLaneHealth(lanes),
          await loadLatestLaneHealth(generic),
        );
        assert.equal(
          (await loadLatestLaneHealth(lanes)).flapping!.detail,
          "tie, worse",
        );
        assert.equal(
          (await loadLatestLaneHealth(lanes))["equal-tie"]!.detail,
          "first written",
        );
        for (const since of [0, now - 30 * minute])
          assert.deepEqual(
            await loadLaneFaultRates(lanes, since),
            await loadLaneFaultRates(generic, since),
          );
        for (const since of [0, now - 30 * minute, now - minute])
          assert.deepEqual(
            await loadLaneMaxGap(lanes, since),
            await loadLaneMaxGap(generic, since),
          );
        assert.deepEqual(
          await loadLaneStaleRuns(lanes),
          await loadLaneStaleRuns(generic),
        );
        assert.deepEqual(
          await loadLaneUnknownRuns(lanes),
          await loadLaneUnknownRuns(generic),
        );
        // The flapping lane's newest stale tick ties an `ok` one, so it has no
        // run; the stuck lane's is three ticks since its last `ok`.
        assert.deepEqual(await loadLaneStaleRuns(lanes), {
          stuck: { since: now - 30 * minute, ticks: 3 },
        });
        assert.deepEqual(Object.keys(await loadLaneUnknownRuns(lanes)).sort(), [
          "never-ok",
          "single",
        ]);
      } finally {
        sqlite.close();
      }
    });

    it("keeps a generated document's exact text through the ops store", async () => {
      const store = createPgGeneratedArtifactStore(ops);
      const payload = '{ "wide": 123456789012345678901234567890, "n": 1.00 }';
      await store.put("doc", payload);
      assert.deepEqual(
        await rows(
          "SELECT payload::text AS payload FROM ops.generated_artifacts WHERE key = 'doc'",
        ),
        [{ payload }],
      );
      assert.deepEqual(await store.get("doc"), JSON.parse(payload));
      assert.equal(await store.get("doc", 8), null);
      for (const invalid of ["{", "[]", "null"])
        await assert.rejects(store.put("doc", invalid));
      // Mirrored for a restored previous image, exact text and all.
      assert.deepEqual(
        await rows(
          "SELECT payload FROM app.generated_artifacts WHERE key = 'doc'",
        ),
        [{ payload }],
      );
    });
  },
);
