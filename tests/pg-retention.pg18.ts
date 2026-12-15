import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { before, after, beforeEach, describe, it } from "node:test";
import { Client, Pool } from "pg";
import { createPgStoreRuntime } from "../src/pg-store-runtime.ts";
import { createPgRetentionStore } from "../src/pg-retention.ts";
import { NEON_PRUNE_PLANS } from "../src/neon-prune.ts";
import { LANE_HEALTH_RETENTION_MS } from "../src/lane-health.ts";
import { pg18FixtureUrl } from "./helpers/pg18-fixture.ts";
import { applyOpsSchema } from "./helpers/ops-schema.ts";

const connectionString = pg18FixtureUrl().toString();
const control = new Client({
  connectionString,
  connectionTimeoutMillis: 2000,
  statement_timeout: 5000,
});
let pools = 0;
const runtime = createPgStoreRuntime(
  {
    connectionString,
    maxConnections: 2,
    connectionTimeoutMillis: 2000,
    idleTimeoutMillis: 1000,
    statementTimeoutMillis: 5000,
    onIdleError() {},
  },
  (config) => {
    pools++;
    return new Pool(config);
  },
);
const app = {
  ...runtime,
  schema: "app",
  access: "read-write" as const,
  relations: ["surface_checks", "subnet_burn_history"],
};
// The windows are declared in ops.retention_windows and each run is recorded
// in ops.retention_state (0086).
const ops = {
  ...runtime,
  schema: "ops",
  access: "read-write" as const,
  relations: ["lane_verdicts", "lanes", "retention_state", "retention_windows"],
};
const native = createPgRetentionStore(app, ops);
let cleanupOps: (() => Promise<void>) | undefined;
let ownApp = false;
const tables: string[] = [];
const functions: string[] = [];
const now = Date.UTC(2026, 10, 4, 12);

describe("native rolling-window retention", { concurrency: false }, () => {
  before(async () => {
    await control.connect();
    assert.equal(
      (await control.query("SHOW server_version_num")).rows[0]
        .server_version_num,
      "180006",
    );
    ownApp = !(
      await control.query("SELECT 1 FROM pg_namespace WHERE nspname='app'")
    ).rows.length;
    for (const file of [
      "0007_registry_health.sql",
      "0012_economic_history.sql",
    ]) {
      const sql = readFileSync(
        new URL(`../migrations/postgres/${file}`, import.meta.url),
        "utf8",
      );
      const created = [
        ...sql.matchAll(/CREATE TABLE app\.([a-z_0-9]+)\s*\(/g),
      ].map((match) => match[1]!);
      for (const table of created)
        assert.equal(
          (
            await control.query("SELECT to_regclass($1) AS name", [
              `app.${table}`,
            ])
          ).rows[0].name,
          null,
        );
      await control.query(sql);
      tables.push(...created);
      functions.push(
        ...[...sql.matchAll(/CREATE FUNCTION app\.([a-z_0-9]+)\(/g)].map(
          (match) => match[1]!,
        ),
      );
    }
    cleanupOps = await applyOpsSchema({
      query: (text, values) => control.query(text, values),
    });
  });
  beforeEach(async () => {
    for (const table of ["surface_checks", "subnet_burn_history"]) {
      await control.query(`DELETE FROM app.${table}`);
    }
    await control.query(
      "DELETE FROM ops.retention_state; DELETE FROM ops.lane_verdicts; DELETE FROM ops.lanes",
    );
  });
  after(async () => {
    await runtime.close();
    try {
      await cleanupOps?.();
      for (const table of tables.reverse())
        await control.query(`DROP TABLE app.${table}`);
      for (const name of functions.reverse())
        await control.query(`DROP FUNCTION app.${name}()`);
      if (ownApp) await control.query("DROP SCHEMA app");
    } finally {
      await control.end();
    }
    assert.equal(pools, 1);
  });

  async function seed(staleOnly = false) {
    const cutoff = now - NEON_PRUNE_PLANS.surface_checks!.retentionMs;
    const times = staleOnly
      ? [Math.floor(cutoff / 1000)]
      : [cutoff - 2, cutoff - 1, cutoff, cutoff + 1];
    for (const at of times) {
      await control.query(
        "INSERT INTO app.surface_checks(surface_id,checked_at) VALUES('fixture',$1)",
        [at],
      );
    }
  }

  it("preserves historical costs despite a legacy window declaration", async () => {
    const relation = "app.subnet_burn_history";
    assert.equal(
      (
        await control.query(
          "SELECT 1 FROM ops.retention_windows WHERE relation=$1",
          [relation],
        )
      ).rowCount,
      1,
    );
    await control.query(
      "INSERT INTO app.subnet_burn_history(netuid,observed_at,burn_tao) VALUES (7,1,0),(7,2,1),(7,$1,2)",
      [now],
    );
    await native.prune(now);
    assert.deepEqual(
      (
        await control.query(
          "SELECT burn_tao::float8 AS cost FROM app.subnet_burn_history ORDER BY observed_at",
        )
      ).rows,
      [{ cost: 0 }, { cost: 1 }, { cost: 2 }],
    );
  });

  it("keeps exact cutoff rows with the existing D1 millisecond boundary", async () => {
    await seed();
    assert.deepEqual(await native.prune(now), [
      { table: "surface_checks", deleted: 2 },
      { table: "lane_verdicts", deleted: 0 },
    ]);
    // The declared windows are the ones the code's own plans name, and each
    // run records its cutoff.
    assert.deepEqual(
      (
        await control.query(
          `SELECT relation, ops.epoch_ms(cutoff)::float8 AS cutoff, deleted::int, outcome
           FROM ops.retention_state ORDER BY relation`,
        )
      ).rows,
      [
        {
          relation: "app.surface_checks",
          cutoff: now - NEON_PRUNE_PLANS.surface_checks!.retentionMs,
          deleted: 2,
          outcome: "pruned",
        },
        {
          relation: "ops.lane_verdicts",
          cutoff: now - LANE_HEALTH_RETENTION_MS,
          deleted: 0,
          outcome: "pruned",
        },
      ],
    );
    // The retired D1 prune (`DELETE ... WHERE column < cutoff`) kept exactly
    // the cutoff row and the one after it.
    for (const plan of Object.values(NEON_PRUNE_PLANS)) {
      const cutoff = now - plan.retentionMs;
      const actual = (
        await control.query(
          `SELECT ${plan.column}::float8 at FROM app.${plan.table} ORDER BY ${plan.column}`,
        )
      ).rows;
      assert.deepEqual(actual, [{ at: cutoff }, { at: cutoff + 1 }]);
    }
    assert(
      (await native.prune(now)).every(
        (outcome) => outcome.deleted === 0 && !outcome.skipped,
      ),
    );
  });

  it("refuses seconds-as-milliseconds and isolates failed table deletes", async () => {
    await seed(true);
    assert(
      (await native.prune(now))
        .slice(0, 1)
        .every((outcome) => outcome.skipped?.startsWith("refused:")),
    );
    assert.deepEqual(
      (
        await control.query(
          "SELECT DISTINCT outcome FROM ops.retention_state WHERE relation LIKE 'app.%'",
        )
      ).rows,
      [{ outcome: "refused" }],
    );
    for (const plan of Object.values(NEON_PRUNE_PLANS))
      assert.equal(
        (await control.query(`SELECT count(*)::int n FROM app.${plan.table}`))
          .rows[0].n,
        1,
      );
    await control.query(
      "DELETE FROM app.surface_checks; DELETE FROM app.subnet_burn_history",
    );
    await seed();
    await control.query(
      "CREATE FUNCTION app.fixture_retention_reject() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture delete rejected'; END $$; CREATE TRIGGER fixture_retention_reject BEFORE DELETE ON app.surface_checks FOR EACH ROW EXECUTE FUNCTION app.fixture_retention_reject()",
    );
    try {
      const outcomes = await native.prune(now);
      assert.match(
        outcomes[0]!.skipped!,
        /delete not acknowledged: fixture delete rejected/,
      );
      assert.deepEqual(outcomes[1], { table: "lane_verdicts", deleted: 0 });
      assert.equal(
        (await control.query("SELECT count(*)::int n FROM app.surface_checks"))
          .rows[0].n,
        4,
      );
    } finally {
      await control.query(
        "DROP TRIGGER fixture_retention_reject ON app.surface_checks; DROP FUNCTION app.fixture_retention_reject()",
      );
    }
  });

  it("reports a deferred commit rejection without an acknowledged deletion", async () => {
    await seed();
    await control.query(
      "CREATE FUNCTION app.fixture_retention_commit_reject() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'fixture commit rejected'; END $$; CREATE CONSTRAINT TRIGGER fixture_retention_commit_reject AFTER DELETE ON app.surface_checks DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION app.fixture_retention_commit_reject()",
    );
    try {
      const outcomes = await native.prune(now);
      assert.match(
        outcomes[0]!.skipped!,
        /delete not acknowledged: fixture commit rejected/,
      );
      assert.equal(outcomes[0]!.deleted, 0);
      assert.deepEqual(outcomes[1], { table: "lane_verdicts", deleted: 0 });
      assert.equal(
        (await control.query("SELECT count(*)::int n FROM app.surface_checks"))
          .rows[0].n,
        4,
      );
    } finally {
      await control.query(
        "DROP TRIGGER fixture_retention_commit_reject ON app.surface_checks; DROP FUNCTION app.fixture_retention_commit_reject()",
      );
    }
  });

  it("holds concurrent writers outside the impact and deletion transaction", async () => {
    await seed();
    const writer = new Client({
      connectionString,
      application_name: "retention-fixture-writer",
      connectionTimeoutMillis: 2000,
      statement_timeout: 5000,
    });
    await writer.connect();
    let release!: () => void;
    let reached!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const locked = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const guarded = createPgRetentionStore(
      {
        ...app,
        transaction: (operation, options) =>
          runtime.transaction(
            (scope) =>
              operation({
                ...scope,
                async run(text, values) {
                  const result = await scope.run(text, values);
                  if (text.startsWith("LOCK TABLE app.surface_checks")) {
                    reached();
                    await blocked;
                  }
                  return result;
                },
              }),
            options,
          ),
      },
      ops,
    );
    const pruning = guarded.prune(now);
    let writing: Promise<unknown> | undefined;
    try {
      await locked;
      const at = now - NEON_PRUNE_PLANS.surface_checks!.retentionMs - 3;
      writing = writer.query(
        "INSERT INTO app.surface_checks(surface_id,checked_at) VALUES('concurrent',$1)",
        [at],
      );
      const deadline = Date.now() + 2000;
      let waiting = false;
      while (Date.now() < deadline) {
        const result = await control.query(
          "SELECT wait_event_type FROM pg_stat_activity WHERE application_name='retention-fixture-writer'",
        );
        waiting = result.rows[0]?.wait_event_type === "Lock";
        if (waiting) break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      assert(waiting, "concurrent writer waits for the retention table lock");
      release();
      assert.equal((await pruning)[0]!.deleted, 2);
      await writing;
      assert.equal(
        (
          await control.query(
            "SELECT count(*)::int n FROM app.surface_checks WHERE surface_id='concurrent'",
          )
        ).rows[0].n,
        1,
      );
    } finally {
      release();
      await Promise.allSettled([pruning, writing]);
      await writer.end();
    }
  });

  it("prunes lane verdicts past their window but never a lane's newest tick", async () => {
    const cutoff = now - LANE_HEALTH_RETENTION_MS;
    await control.query(
      `INSERT INTO ops.lanes(lane) VALUES ('live'), ('dead');
       INSERT INTO ops.lane_verdicts(lane, verdict, checked_at)
       SELECT lane, 'ok', ops.ms_instant(at) FROM (VALUES
         ('live', ${cutoff - 2}::bigint), ('live', ${cutoff - 1}), ('live', ${cutoff}), ('live', ${now}),
         ('dead', ${cutoff - 5}), ('dead', ${cutoff - 4}), ('dead', ${cutoff - 4})
       ) AS rows(lane, at)`,
    );
    const outcomes = await native.prune(now);
    assert.deepEqual(outcomes.at(-1), { table: "lane_verdicts", deleted: 3 });
    assert.deepEqual(
      (
        await control.query(
          "SELECT lane, ops.epoch_ms(checked_at)::float8 AS at FROM ops.lane_verdicts ORDER BY lane, checked_at",
        )
      ).rows,
      [
        // A lane that stopped reporting keeps the last thing it said, ties
        // and all; a live one keeps its window.
        { lane: "dead", at: cutoff - 4 },
        { lane: "dead", at: cutoff - 4 },
        { lane: "live", at: cutoff },
        { lane: "live", at: now },
      ],
    );
    // A window no longer declared is not pruned at all.
    await control.query(
      "DELETE FROM ops.retention_windows WHERE relation = 'ops.lane_verdicts'",
    );
    try {
      await control.query(
        `INSERT INTO ops.lane_verdicts(lane, verdict, checked_at)
         VALUES ('live', 'ok', ops.ms_instant(${cutoff - 9}))`,
      );
      assert.deepEqual((await native.prune(now)).at(-1), {
        table: "lane_verdicts",
        deleted: 0,
        skipped: "no declared window",
      });
    } finally {
      await control.query(
        "INSERT INTO ops.retention_windows(relation, keep) VALUES ('ops.lane_verdicts', interval '90 days')",
      );
    }
  });
});
