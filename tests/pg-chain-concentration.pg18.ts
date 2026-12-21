import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { after, before, beforeEach, describe, it } from "node:test";
import { Client } from "pg";
import { createPgStoreRuntime } from "../src/pg-store-runtime.ts";
import { createPgChainConcentrationStore } from "../src/pg-chain-concentration.ts";
import { createSqliteDocumentDecoder } from "../src/sqlite-document-decoder.ts";
import { rollupChainConcentration } from "../src/chain-concentration-rollup.ts";
import { pg18FixtureUrl } from "./helpers/pg18-fixture.ts";
import { pg18Reference } from "./helpers/pg18-reference.ts";

const connectionString = pg18FixtureUrl().toString();
const control = new Client({
  connectionString,
  connectionTimeoutMillis: 2000,
  statement_timeout: 5000,
});
const runtime = createPgStoreRuntime({
  connectionString,
  maxConnections: 2,
  connectionTimeoutMillis: 2000,
  idleTimeoutMillis: 1000,
  statementTimeoutMillis: 5000,
  onIdleError() {},
});
const decoder = createSqliteDocumentDecoder({ maxAuditBytes: 1024 * 1024 });
const binary = new DatabaseSync(":memory:");
const native = createPgChainConcentrationStore(runtime, decoder);
const reference = pg18Reference("pg-chain-concentration");
const stamp = Date.UTC(2026, 10, 4);
let ownApp = false;
const tables: string[] = [];

async function insert(
  day: string,
  netuid: number,
  shard: number,
  json: string,
  members: [number, string | null][],
) {
  const payload = binary.prepare("SELECT jsonb(?) AS value").get(json)!.value;
  await control.query(
    "INSERT INTO app.neuron_daily_documents VALUES($1,$2,$3,$4,$5)",
    [netuid, day, shard, stamp, payload],
  );
  for (const [uid, coldkey] of members) {
    await control.query(
      "INSERT INTO app.neuron_daily_members(netuid,uid,snapshot_date,coldkey,shard) VALUES($1,$2,$3,$4,$5)",
      [netuid, uid, day, coldkey, shard],
    );
  }
}

describe(
  "native chain concentration against the recorded D1 answers",
  { concurrency: false },
  () => {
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
        "0024_neuron_documents.sql",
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
            `Fixture table already exists: ${table}`,
          );
        await control.query(sql);
        tables.push(...created);
      }
    });
    beforeEach(async () => {
      for (const table of [
        "chain_concentration_daily",
        "neuron_daily_members",
        "neuron_daily_documents",
      ]) {
        await control.query(`DELETE FROM app.${table}`);
      }
    });
    after(async () => {
      await runtime.close();
      decoder.close();
      binary.close();
      try {
        for (const table of tables.reverse())
          await control.query(`DROP TABLE app.${table}`);
        if (ownApp) await control.query("DROP SCHEMA app");
      } finally {
        await control.end();
      }
      reference.done();
    });

    it("preserves duplicate aliases, integer array keys, row order, wire values and complete-day writes", async () => {
      const json =
        '{"01":{"stake_tao":10000000000000000,"emission_tao":0.1,"validator_permit":true,"captured_at":1793750400001},"1":{"stake_tao":1,"emission_tao":0.2,"captured_at":1793750400002},"1":{"stake_tao":1,"stake_tao":9,"emission_tao":0.3,"captured_at":9007199254740993},"9":"not-json","0":null}';
      for (const day of ["2026-11-03", "2026-11-01", "2026-11-04"]) {
        await insert(day, 7, 2, json, [
          [0, null],
          [1, "same-entity"],
        ]);
        await insert(day, 7, 0, '{"5":{"stake_tao":0.1,"emission_tao":0.1}}', [
          [5, "same-entity"],
        ]);
        await insert(
          day,
          2,
          5,
          '[{"stake_tao":2,"emission_tao":0.4,"validator_permit":false},{"stake_tao":3,"emission_tao":0.5}]',
          [
            [0, "same-entity"],
            [1, "other-entity"],
          ],
        );
      }
      await insert("2026-10-31", 1, 0, '{"1":{"stake_tao":1}}', []);
      assert.deepEqual(await native.pendingDays("2026-11-04", 3), [
        "2026-11-03",
        "2026-11-01",
      ]);
      for (const day of ["2026-11-03", "2026-11-01"])
        assert.deepEqual(
          await native.dailyRows(day),
          reference.next(`daily-rows:${day}`),
        );
      assert.equal((await native.dailyRows("2026-11-03")).length, 7);
      assert.deepEqual(
        await rollupChainConcentration(null, { nowMs: stamp, native }),
        reference.next("rollup"),
      );
      const pgRows = (
        await control.query(
          "SELECT day,neuron_count::int,card,source_captured_at::float8,computed_at::float8,builder_version::int FROM app.chain_concentration_daily ORDER BY day",
        )
      ).rows;
      // Preserve the recorded reference. These inputs have no half ties,
      // so only the independent computation version should change.
      const legacy = reference.next("rollup-rows") as {
        builder_version: number;
      }[];
      assert.deepEqual(
        pgRows,
        legacy.map((row) => {
          assert.equal(row.builder_version, 1);
          return { ...row, builder_version: 2 };
        }),
      );
      assert.deepEqual(await native.pendingDays("2026-11-04", 3), []);
    });

    it("keeps a matched malformed primitive pending and continues other days", async () => {
      await insert("2026-11-03", 1, 0, '{"4":"not-json"}', [[4, "entity"]]);
      await insert(
        "2026-11-02",
        1,
        0,
        '{"1":{"stake_tao":3,"emission_tao":2},"9":"unmatched"}',
        [[1, "entity"]],
      );
      const expected = await rollupChainConcentration(null, {
        nowMs: stamp,
        native,
      });
      assert.deepEqual(expected, reference.next("rollup-malformed"));
      assert.deepEqual(expected.days_failed, ["2026-11-03"]);
      assert.deepEqual(expected.days_rolled, ["2026-11-02"]);
      assert.deepEqual(await native.pendingDays("2026-11-04", 3), [
        "2026-11-03",
      ]);
    });
  },
);
