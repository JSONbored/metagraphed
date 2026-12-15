// Execute the real retention SQL against PostgreSQL. Capacity/ack failures are
// injected at the writer boundary; only disposable native CI databases are used.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, test } from "vitest";
import { recordLaneVerdict, type LaneHealthDb } from "../src/lane-health.ts";
import { captureSubnetBurnHistory } from "../src/subnet-burn-history.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";

const NOW = 1790000000000;
const cutoff = NOW - 91 * 86_400_000;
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
  await pg.exec(
    readFileSync("migrations/postgres/0012_economic_history.sql", "utf8"),
  );
  await pg.exec("SET search_path TO app");
});
afterAll(async () => {
  await pg.close();
});

// The verdict write's retention is the retention lane's (src/pg-retention.ts),
// never the write's: the write-time prune retired with the SQL-shaped store in
// phase 8. What stays here is the write's own refusal to replay.
test("a lost verdict acknowledgement is reported once and never replayed", async () => {
  let attempts = 0;
  const failures: string[] = [];
  const store: LaneHealthDb = {
    insert: async () => {
      attempts++;
      throw new Error("lost reply");
    },
  };
  assert.equal(
    await recordLaneVerdict(store, verdict("lost"), {
      confirm: true,
      onFailure: (reason) => failures.push(reason),
    }),
    false,
  );
  assert.equal(attempts, 1);
  assert.deepEqual(failures, ["insert_error"]);
});

test("failed burn capture keeps old prices and never replays", async () => {
  await pg.query(
    "INSERT INTO subnet_burn_history(netuid,observed_at,burn_tao) SELECT 1,$1::bigint-i,1 FROM generate_series(0,$2::int) i",
    [cutoff - 1, 2000],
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
    assert.equal(result.pruned, false);
    assert.match(result.reason!, /^write_failed:/);
    assert.equal(
      (
        await pg.query<{ n: number }>(
          "SELECT count(*)::int AS n FROM subnet_burn_history WHERE netuid=1 AND observed_at<$1",
          [cutoff],
        )
      ).rows[0]!.n,
      2001,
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

test("a lost commit reply keeps prices intact and capture unconfirmed", async () => {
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
  assert.equal(result.pruned, false);
  assert.equal(
    (
      await pg.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM subnet_burn_history WHERE observed_at<$1",
        [cutoff],
      )
    ).rows[0].n,
    2100,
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

test("a successful PostgreSQL capture preserves earlier prices and zeros", async () => {
  await pg.query(
    "INSERT INTO subnet_burn_history(netuid,observed_at,burn_tao) VALUES (7,1,0),(7,2,3)",
  );
  const result = await captureSubnetBurnHistory({} as never, {
    db: {
      transaction: (statements) =>
        pg.transaction(async (tx) => {
          const out = [];
          for (const statement of statements) {
            const reply = await tx.query(
              toPositionalPlaceholders(statement.text),
              statement.values,
            );
            out.push({ changes: reply.affectedRows ?? 0 });
          }
          return out;
        }),
    },
    now: () => NOW,
    load: burn([7]) as never,
  });
  assert.deepEqual(result, { ok: true, captured: 1, pruned: false });
  assert.deepEqual(
    (
      await pg.query(
        "SELECT burn_tao::float8 AS cost FROM subnet_burn_history WHERE netuid=7 ORDER BY observed_at",
      )
    ).rows,
    [{ cost: 0 }, { cost: 3 }, { cost: 1 }],
  );
});

test("a packet of confirmed writes confirms only exact replies, without replay", async () => {
  // Fifty confirmed writes against a store that commits the first 26 and
  // rejects the rest before commit, losing the 26th reply after its commit.
  const committed: unknown[] = [];
  let attempts = 0;
  const store: LaneHealthDb = {
    insert: async (record) => {
      attempts++;
      if (attempts > 26) throw new Error("rejected before commit");
      committed.push(record);
      if (attempts === 26) throw new Error("lost committed reply");
      return [{ ...record }];
    },
  };
  let confirmed = 0;
  for (let i = 0; i < 50; i++)
    if (await recordLaneVerdict(store, verdict("pg-packet"), { confirm: true }))
      confirmed++;
  assert.equal(confirmed, 25);
  assert.equal(attempts, 50);
  assert.equal(committed.length, 26);
});
