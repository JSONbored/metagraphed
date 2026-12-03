// Execute the real retention SQL against PostgreSQL. Capacity/ack failures are
// injected at the writer boundary; only disposable native CI databases are used.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, test } from "vitest";
import {
  recordLaneVerdict,
  LANE_HEALTH_RETENTION_MS,
  type LaneHealthDb,
} from "../src/lane-health.ts";
import {
  captureSubnetBurnHistory,
  BURN_HISTORY_PRUNE_MAX_ROWS,
} from "../src/subnet-burn-history.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";

const NOW = 1790000000000;
const cutoff = NOW - LANE_HEALTH_RETENTION_MS;
/** The retired Neon DDL this suite still executes, kept as a fixture. */
const migration = (name: string) =>
  readFileSync(
    new URL(`./fixtures/neon-schema/${name}`, import.meta.url),
    "utf8",
  );
const pg = new PGlite();
const verdict = (lane: string) => ({
  lane,
  verdict: "ok" as const,
  age_ms: null,
  detail: null,
  checked_at: NOW,
});
const burn = (netuids: number[]) => async () => ({
  schema_version: 1,
  subnets: netuids.map((netuid) => ({ netuid, burn_tao: 1 })),
});

beforeAll(async () => {
  await pg.exec(migration("0006_lane_health.sql"));
  const burnDdl = migration("0003_append_only_histories.sql");
  await pg.exec(
    burnDdl.slice(
      burnDdl.indexOf("CREATE TABLE IF NOT EXISTS subnet_burn_history"),
      burnDdl.indexOf(
        "--",
        burnDdl.indexOf("ON subnet_burn_history (observed_at)"),
      ),
    ),
  );
});
afterAll(async () => {
  await pg.close();
});

// A SQL-shaped lane store over the test database: the statements
// recordLaneVerdict hands a store that takes SQL, run as written.
const pgHealth = (): LaneHealthDb => ({
  historyRowId: "ctid",
  query: async (text, values = []) =>
    (await pg.query(toPositionalPlaceholders(text), values)).rows,
  run: async (text, values = []) => {
    await pg.query(toPositionalPlaceholders(text), values);
    return { changes: 0 };
  },
});

test("lost verdict acknowledgement does not replay and cleanup retains the strict cutoff", async () => {
  await pg.query(
    "INSERT INTO lane_health(lane,verdict,checked_at) VALUES ('lost','stale',$1),('lost','unknown',$2),('lost','ok',$3)",
    [cutoff - 1, cutoff, cutoff + 1],
  );
  const store = pgHealth();
  let attempts = 0;
  const failures: string[] = [];
  assert.equal(
    await recordLaneVerdict(
      {
        ...store,
        query: async (sql, values) => {
          attempts++;
          await store.query!(sql, values);
          throw new Error("lost reply");
        },
      },
      verdict("lost"),
      { confirm: true, onFailure: (reason) => failures.push(reason) },
    ),
    false,
  );
  assert.equal(attempts, 1);
  assert.deepEqual(failures, ["insert_error"]);
  // The strict cutoff: nothing at or after it is expired, and the lost
  // reply's own row landed once.
  assert.deepEqual(
    (
      await pg.query(
        "SELECT checked_at::text FROM lane_health WHERE lane='lost' AND checked_at>=$1 ORDER BY checked_at",
        [cutoff],
      )
    ).rows,
    [cutoff, cutoff + 1, NOW].map((at) => ({ checked_at: String(at) })),
  );
});

test("PostgreSQL uses a statement-local ctid and retains all latest ties after rejection", async () => {
  await pg.query(
    "INSERT INTO lane_health(lane,verdict,checked_at) SELECT 'pg-failed','ok',$1::bigint-i FROM generate_series(1,25) i",
    [cutoff - 1],
  );
  await pg.query(
    "INSERT INTO lane_health(lane,verdict,checked_at) VALUES ('pg-failed','ok',$1),('pg-failed','stale',$1),('pg-boundary','unknown',$2)",
    [cutoff - 1, cutoff],
  );
  const store = pgHealth();
  let attempts = 0;
  const failed = {
    ...store,
    query: async () => {
      attempts++;
      throw new Error("full");
    },
  };
  assert.equal(
    await recordLaneVerdict(failed, verdict("pg-failed"), { confirm: true }),
    false,
  );
  assert.equal(
    (
      await pg.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM lane_health WHERE lane='pg-failed'",
      )
    ).rows[0].n,
    7,
  );
  assert.equal(
    await recordLaneVerdict(failed, verdict("pg-failed"), { confirm: true }),
    false,
  );
  assert.equal(attempts, 2);
  assert.deepEqual(
    (
      await pg.query(
        "SELECT verdict,checked_at::text FROM lane_health WHERE lane='pg-failed' ORDER BY verdict",
      )
    ).rows,
    [
      { verdict: "ok", checked_at: String(cutoff - 1) },
      { verdict: "stale", checked_at: String(cutoff - 1) },
    ],
  );
  assert.equal(
    await recordLaneVerdict(store, verdict("pg-boundary"), { confirm: true }),
    true,
  );
  assert.equal(
    (
      await pg.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM lane_health WHERE lane='pg-boundary'",
      )
    ).rows[0].n,
    2,
  );
});

test("failed burn transaction is atomic, expires only the bounded old slice and never replays", async () => {
  await pg.query(
    "INSERT INTO subnet_burn_history(netuid,observed_at,burn_tao) SELECT 1,$1::bigint-i,1 FROM generate_series(0,$2::int) i",
    [cutoff - 1, BURN_HISTORY_PRUNE_MAX_ROWS],
  );
  await pg.query(
    "INSERT INTO subnet_burn_history(netuid,observed_at,burn_tao) VALUES (1,$1,0),(1,$2,2)",
    [cutoff, cutoff + 1],
  );
  await pg.exec(`CREATE FUNCTION refuse_burn() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.netuid = 9999 THEN RAISE EXCEPTION 'refuse capture'; END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER refuse_burn BEFORE INSERT ON subnet_burn_history
      FOR EACH ROW EXECUTE FUNCTION refuse_burn();`);
  try {
    let attempts = 0;
    const result = await captureSubnetBurnHistory({} as never, {
      db: {
        run: async (sql, values) => ({
          changes:
            (await pg.query(toPositionalPlaceholders(sql), values))
              .affectedRows ?? 0,
        }),
        transaction: async (statements) => {
          attempts++;
          return await pg.transaction(async (tx) => {
            const out: { changes: number }[] = [];
            for (const statement of statements)
              out.push({
                changes:
                  (
                    await tx.query(
                      toPositionalPlaceholders(statement.text),
                      statement.values,
                    )
                  ).affectedRows ?? 0,
              });
            return out;
          });
        },
      },
      now: () => NOW,
      load: burn([1, 9999]) as never,
    });
    assert.equal(attempts, 1);
    assert.equal(result.ok, false);
    assert.equal(result.captured, 0);
    assert.equal(result.pruned, true);
    assert.match(result.reason!, /^write_failed:/);
    // One bounded slice expired: of the cap plus one rows before the cutoff,
    // exactly one is left, and nothing at or after the cutoff moved.
    assert.equal(
      (
        await pg.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM subnet_burn_history WHERE netuid=1 AND observed_at<$1",
          [cutoff],
        )
      ).rows[0]!.n,
      1,
    );
    assert.deepEqual(
      (
        await pg.query(
          "SELECT observed_at::text,burn_tao::float8 AS burn_tao FROM subnet_burn_history WHERE netuid=1 AND observed_at>=$1 ORDER BY observed_at",
          [cutoff],
        )
      ).rows,
      [
        { observed_at: String(cutoff), burn_tao: 0 },
        { observed_at: String(cutoff + 1), burn_tao: 2 },
      ],
    );
  } finally {
    await pg.exec(
      "DROP TRIGGER refuse_burn ON subnet_burn_history; DROP FUNCTION refuse_burn(); DELETE FROM subnet_burn_history",
    );
  }
});

test("PostgreSQL burn cleanup survives a lost commit reply and keeps capture unconfirmed", async () => {
  await pg.query(
    "INSERT INTO subnet_burn_history(netuid,observed_at,burn_tao) SELECT 1,$1::bigint-i,1 FROM generate_series(1,2100) i",
    [cutoff],
  );
  let attempts = 0;
  const result = await captureSubnetBurnHistory({} as never, {
    db: {
      run: async (sql, values) => ({
        changes:
          (await pg.query(toPositionalPlaceholders(sql), values))
            .affectedRows ?? 0,
      }),
      transaction: async (statements) => {
        attempts++;
        await pg.transaction(async (tx) => {
          for (const statement of statements)
            await tx.query(
              toPositionalPlaceholders(statement.text),
              statement.values,
            );
        });
        throw new Error("lost commit reply");
      },
    },
    now: () => NOW,
    load: burn([1]) as never,
  });
  assert.equal(attempts, 1);
  assert.equal(result.ok, false);
  assert.equal(result.captured, 0);
  assert.equal(result.pruned, true);
  assert.equal(
    (
      await pg.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM subnet_burn_history WHERE observed_at<$1",
        [cutoff],
      )
    ).rows[0].n,
    100,
  );
  assert.equal(
    (
      await pg.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM subnet_burn_history WHERE observed_at=$1",
        [NOW],
      )
    ).rows[0].n,
    1,
  );
});

test("PostgreSQL packet confirms only exact replies across 50 attempts without replay", async () => {
  await pg.query(
    "INSERT INTO lane_health(lane,verdict,checked_at) SELECT 'pg-packet','stale',$1::bigint-i FROM generate_series(1,45) i",
    [cutoff],
  );
  const native = pgHealth();
  let attempts = 0;
  let cleanups = 0;
  let confirmed = 0;
  const store = {
    ...native,
    query: async (sql: string, values?: unknown[]) => {
      attempts++;
      if (attempts > 26) throw new Error("rejected before commit");
      const rows = await native.query!(sql, values);
      if (attempts === 26) throw new Error("lost committed reply");
      return rows;
    },
    run: async (sql: string, values?: unknown[]) => {
      cleanups++;
      return native.run!(sql, values);
    },
  };
  for (let i = 0; i < 50; i++)
    if (await recordLaneVerdict(store, verdict("pg-packet"), { confirm: true }))
      confirmed++;
  assert.equal(confirmed, 25);
  assert.equal(attempts, 50);
  assert.equal(cleanups, 50);
  assert.equal(
    (
      await pg.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM lane_health WHERE lane='pg-packet' AND checked_at=$1",
        [NOW],
      )
    ).rows[0].n,
    26,
  );
  assert.equal(
    (
      await pg.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM lane_health WHERE lane='pg-packet' AND checked_at<$1",
        [cutoff],
      )
    ).rows[0].n,
    0,
  );
});
