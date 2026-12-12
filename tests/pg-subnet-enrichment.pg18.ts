import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { before, beforeEach, after, describe, it, mock } from "node:test";
import { Client } from "pg";
import { createPgStoreRuntime } from "../src/pg-store-runtime.ts";
import { createSqliteDocumentDecoder } from "../src/sqlite-document-decoder.ts";
import { createPgSubnetEnrichmentStore } from "../src/pg-subnet-enrichment.ts";
import { createPgNeuronDailyViewStore } from "../src/pg-neuron-daily-view.ts";
import { createPgNeuronViewStore } from "../src/pg-neuron-view.ts";
import { createPgNeuronSnapshotStore } from "../src/pg-neuron-snapshot.ts";
import { createPgNeuronMetricStore } from "../src/pg-neuron-metrics.ts";
import worker from "../workers/data-api.ts";
import { dataApiEnv } from "./helpers/worker-env.ts";
import { pg18FixtureUrl } from "./helpers/pg18-fixture.ts";
import {
  assertDailyHistoryCoverage,
  pg18Reference,
} from "./helpers/pg18-reference.ts";

const connectionString = pg18FixtureUrl().toString();
const control = new Client({
  connectionString,
  connectionTimeoutMillis: 2000,
  statement_timeout: 5000,
});
const runtime = createPgStoreRuntime({
  connectionString,
  maxConnections: 8,
  connectionTimeoutMillis: 2000,
  idleTimeoutMillis: 1000,
  statementTimeoutMillis: 5000,
  onIdleError() {},
});
const decoder = createSqliteDocumentDecoder({ maxAuditBytes: 1048576 });
const binary = new DatabaseSync(":memory:");
const reference = pg18Reference("pg-subnet-enrichment");
let ownApp = false,
  ownMarket = false;
/** Migration 0079's statements, each by its leading words. */
const typedTaoUsd = (lead: string) => {
  const statement = readFileSync(
    new URL(
      "../migrations/postgres/0079_tao_usd_typed_reads.sql",
      import.meta.url,
    ),
    "utf8",
  ).match(new RegExp(`^${lead}[\\s\\S]*?;$`, "m"));
  assert.ok(statement, lead);
  return statement[0];
};
const stamp = 1793491200000;
const relationMigrations = [
  ["subnet_snapshots", "0022_closed_day_revisions.sql"],
  ["subnet_ownership", "0012_economic_history.sql"],
  ["compute_declarations", "0012_economic_history.sql"],
  ["treasury_readings", "0012_economic_history.sql"],
  ["tao_usd_index", "0012_economic_history.sql"],
];
const docTables = [
  "_audit_neuron_docs_20260922",
  "_audit_neuron_members_20260922",
  "neurons_documents",
  "neurons_members",
  "neuron_daily_documents",
  "neuron_daily_members",
  "account_position_daily_documents",
  "account_position_daily_members",
  "neurons_capture_batches",
  "neurons_passes",
  "neuron_document_projections",
];
// The owner's stake split is the state read's (withStateOwnerPositions) since
// the app ledger retired (MET-7467), so this store has no positions of its
// own. The suite hands the composed store the split the retired ledger gave for
// its seed, recorded with the rest, so owner-capture still composes against it.
type Position = { coldkey: string; hotkey: string; share_fraction: number };
let positions: Position[] = [];
const enrichment = {
  ...createPgSubnetEnrichmentStore(runtime, decoder),
  ownerPositions: async () => positions,
};
function nativeEnv(store = enrichment) {
  return {
    ...dataApiEnv(),
    SUBNET_ENRICHMENT_STORE: store,
    NEURON_DAILY_VIEW_STORE: createPgNeuronDailyViewStore(runtime, decoder),
    NEURON_VIEW_STORE: createPgNeuronViewStore(runtime, decoder),
    NEURON_SNAPSHOT_STORE: createPgNeuronSnapshotStore(runtime, decoder),
    NEURON_METRIC_STORE: createPgNeuronMetricStore(runtime, decoder),
  };
}
const ctx = { waitUntil() {} };
const routes = [
  "concentration/history",
  "miner-fairness",
  "emission-split/history",
  "owner-capture",
  "cost-to-participate",
  "treasury",
];
async function compare() {
  for (const route of routes) {
    const request = new Request(
      `https://example.com/api/v1/subnets/7/${route}`,
    );
    const actual = await worker.fetch(request, nativeEnv(), ctx);
    assert.equal(actual.status, reference.next(route), route);
    const body = await actual.text();
    const recorded = reference.next(route);
    if (
      route === "concentration/history" ||
      route === "emission-split/history"
    ) {
      assertDailyHistoryCoverage(body, recorded, route);
    } else {
      assert.equal(body, recorded, route);
    }
  }
}
async function insert(day: string, shard = 0, uids = [1, 2]) {
  const live = day === "";
  const documents = live ? "neurons_documents" : "neuron_daily_documents";
  const members = live ? "neurons_members" : "neuron_daily_members";
  const json = `{"${uids[0]}":{"validator_permit":1,"emission_tao":2,"take":0.1,"incentive":0.4,"captured_at":${stamp},"block_number":100},"${uids[0]}":{"validator_permit":0,"emission_tao":999},"${uids[1]}":{"validator_permit":0,"emission_tao":1,"incentive":0.6,"captured_at":${stamp},"block_number":100}}`;
  const payload = binary.prepare("SELECT jsonb(?) AS value").get(json)!.value;
  await control.query(`INSERT INTO app.${documents} VALUES(7,$1,$2,$3,$4)`, [
    day,
    shard,
    stamp,
    payload,
  ]);
  for (const uid of uids) {
    const values = live
      ? [7, uid, `hot-${uid}`, uid === uids[0] ? "owner" : "foreign", shard]
      : [
          7,
          day,
          uid,
          `hot-${uid}`,
          uid === uids[0] ? "owner" : "foreign",
          shard,
        ];
    await control.query(
      `INSERT INTO app.${members}(${live ? "netuid,uid,hotkey,coldkey,shard" : "netuid,snapshot_date,uid,hotkey,coldkey,shard"}) VALUES(${values.map((_, index) => `$${index + 1}`).join(",")})`,
      values,
    );
  }
}
async function seed() {
  await insert("");
  await insert("2026-10-15");
  await insert("2026-11-01");
  await control.query(
    `INSERT INTO app.subnet_snapshots(netuid,snapshot_date,alpha_out_emission,alpha_price_tao,tao_in_pool_tao,alpha_in_pool,miner_burned_fraction) VALUES(7,'2026-11-01',100,0.5,200,100,0.1)`,
  );
  await control.query(
    `INSERT INTO app.subnet_ownership(netuid,owner_hotkey,owner_coldkey,captured_at) VALUES(7,'hot-2','owner',${stamp})`,
  );
  await control.query(
    `INSERT INTO app.tao_usd_index(block_number,observed_at,usd_per_tao,price_basis,pool_count,pools) VALUES(99,${stamp - 60000},300,'wrapped_onchain_median',1,'[]'),(100,${stamp - 60000},320,'wrapped_onchain_median',1,'[]'),(101,${stamp},340,'wrapped_onchain_median',1,'[]')`,
  );
  // The reader reads the typed series (migration 0079), filled from the
  // app table by the migration's own copy.
  await control.query(typedTaoUsd("INSERT INTO market\\.tao_usd "));
  await control.query(
    `INSERT INTO app.compute_declarations(netuid,source_url,read_at_sha,observed_at,first_seen,found,spec_version) VALUES(7,'https://example.com/source','revision',${stamp},${stamp},false,'1')`,
  );
  await control.query(
    `INSERT INTO app.treasury_readings(netuid,source_url,read_at_sha,observed_at,first_seen,found,declared_share,review_state,reviewed_at) VALUES(7,'https://example.com/source','revision',${stamp},${stamp},true,0.1,'reviewed',${stamp})`,
  );
}

describe(
  "native subnet economics on PostgreSQL18",
  { concurrency: false },
  () => {
    before(async () => {
      mock.timers.enable({ apis: ["Date"], now: stamp });
      await control.connect();
      assert.equal(
        (await control.query("SHOW server_version_num")).rows[0]
          .server_version_num,
        "180006",
      );
      ownApp =
        (
          await control.query(
            "SELECT oid FROM pg_namespace WHERE nspname='app'",
          )
        ).rowCount === 0;
      const migration = (name: string) =>
        readFileSync(
          new URL(`../migrations/postgres/${name}`, import.meta.url),
          "utf8",
        );
      await control.query(migration("0024_neuron_documents.sql"));
      for (const [name, file] of relationMigrations) {
        const definition = migration(file).match(
          new RegExp(`CREATE TABLE app\\.${name} \\([\\s\\S]*?\\n\\);`),
        );
        assert.ok(definition, name);
        await control.query(definition[0]);
      }
      ownMarket =
        (
          await control.query(
            "SELECT oid FROM pg_namespace WHERE nspname='market'",
          )
        ).rowCount === 0;
      await control.query("CREATE SCHEMA IF NOT EXISTS market");
      const typed = migration("0074_market.sql").match(
        /CREATE TABLE market\.tao_usd \([\s\S]*?\n\);/,
      );
      assert.ok(typed, "market.tao_usd");
      await control.query(typed[0]);
      await control.query(typedTaoUsd("CREATE INDEX tao_usd_observed_ms"));
      await control.query(typedTaoUsd("CREATE VIEW market\\.tao_usd_index"));
    });
    beforeEach(async () => {
      for (const name of [
        "neurons_documents",
        "neurons_members",
        "neuron_daily_documents",
        "neuron_daily_members",
        ...relationMigrations.map(([name]) => name),
      ]) {
        await control.query(`DELETE FROM app.${name}`);
      }
      await control.query("DELETE FROM market.tao_usd");
    });
    after(async () => {
      mock.timers.reset();
      decoder.close();
      binary.close();
      await runtime.close();
      if (ownMarket) await control.query("DROP SCHEMA market CASCADE");
      else {
        await control.query("DROP VIEW IF EXISTS market.tao_usd_index");
        await control.query("DROP TABLE IF EXISTS market.tao_usd CASCADE");
      }
      if (ownApp) await control.query("DROP SCHEMA app CASCADE");
      else
        for (const name of [
          ...relationMigrations.map(([name]) => name),
          ...docTables,
        ])
          await control.query(`DROP TABLE IF EXISTS app.${name} CASCADE`);
      await control.end();
      reference.done();
    });
    it("matches cold economics and history routes", compare);
    it("matches duplicate-key rows, missing daily snapshots, burn and owner enrichment", async () => {
      await seed();
      positions = reference.next("owner-positions") as Position[];
      await compare();
    });
    it("retains the source cap boundary across multiple shards", async () => {
      await seed();
      await insert("2026-11-01", 1, [0, 3]);
      assert.deepEqual(
        await enrichment.dailyRows(7, "2026-10-01", "emission", 2),
        reference.next("daily-rows"),
      );
      const canonical = createPgNeuronDailyViewStore(runtime, decoder);
      assert.deepEqual(
        await canonical.rows({
          netuid: 7,
          fromDay: "2026-10-01",
          columns: ["snapshot_date", "stake_tao", "emission_tao"],
          sameDayOrder: "shard",
          limit: 2,
        }),
        reference.next("concentration"),
      );
    });
    it("keeps joined metadata on the same snapshot during a concurrent update", async () => {
      await seed();
      let updated = false;
      const transaction: typeof runtime.transaction = (callback, options) =>
        runtime.transaction(
          (scope) =>
            callback({
              ...scope,
              async query<Row>(sql: string, values?: unknown[]) {
                const rows = await scope.query<Row>(sql, values);
                if (!updated && sql.includes("WITH selected")) {
                  updated = true;
                  await control.query(
                    "UPDATE app.subnet_snapshots SET alpha_out_emission=999 WHERE netuid=7",
                  );
                }
                return rows;
              },
            }),
          options,
        );
      const isolated = createPgSubnetEnrichmentStore(
        { ...runtime, transaction },
        decoder,
      );
      assert.deepEqual(
        await isolated.dailyRows(7, "2026-10-01", "emission", 50000),
        reference.next("daily-rows-isolated"),
      );
      assert.equal(updated, true);
    });
  },
);
