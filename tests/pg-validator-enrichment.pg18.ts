import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { after, before, beforeEach, describe, it, mock } from "node:test";
import { Client } from "pg";
import { createPgStoreRuntime } from "../src/pg-store-runtime.ts";
import { createPgNeuronViewStore } from "../src/pg-neuron-view.ts";
import { createPgNeuronLiveStore } from "../src/pg-neuron-live.ts";
import { createPgNeuronSummaryStore } from "../src/pg-neuron-summaries.ts";
import { createPgValidatorEnrichmentStore } from "../src/pg-validator-enrichment.ts";
import { createSqliteDocumentDecoder } from "../src/sqlite-document-decoder.ts";
import worker, {
  refreshExplorerDirectoryMaterialization,
} from "../workers/data-api.ts";
import { dataApiEnv } from "./helpers/worker-env.ts";
import { pg18FixtureUrl } from "./helpers/pg18-fixture.ts";
import { pg18Reference } from "./helpers/pg18-reference.ts";
import {
  openRelationStateDatabase,
  type RelationStateDatabase,
} from "./helpers/pg18-relation-state.ts";
import {
  ALICE,
  IDENTITY_SECOND,
  OBSERVED_MS,
} from "./helpers/relation-state-fixture.ts";
import { createPgAccountIdentityStateStore } from "../src/pg-account-identity.ts";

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
const codec = createSqliteDocumentDecoder({ maxAuditBytes: 1024 * 1024 });
const binary = new DatabaseSync(":memory:");
const reference = pg18Reference("pg-validator-enrichment");
let ownApp = false;
const stamp = 1793491200000;
const relational = [
  "subnet_snapshots",
  "subnet_hyperparams",
  "account_identity",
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
const view = createPgNeuronViewStore(runtime, codec);
const live = createPgNeuronLiveStore(runtime, codec);
// Nominator counts are the state read's (withStateNominatorCounts) since the
// app ledger retired (MET-7467). The selector requires the composed store's
// whole surface, so this one answers the count the recorded routes saw.
const nominatorCounts = new Map<string, number>();
const summary = {
  ...createPgNeuronSummaryStore(runtime, codec),
  nominatorCounts: async (hotkeys: readonly string[]) =>
    hotkeys.map((hotkey) => ({
      hotkey,
      nominator_count: nominatorCounts.get(hotkey) ?? null,
      // An observed ledger stamps every hotkey it was asked about, so an
      // absent one reads as a measured zero, as the recorded routes saw.
      scan_at: nominatorCounts.size ? stamp : null,
    })),
};
// The coldkey identities come from the state schema (ADR 0029 phase 5): the
// relation state fixture's database holds ALICE's current IdentitiesV2 row,
// and app.account_identity is seeded with the same identity, so the joins
// agree with the recorded answers.
let identityState: RelationStateDatabase;
let enrichment: ReturnType<typeof createPgValidatorEnrichmentStore>;
const COLDKEY = ALICE;
const IDENTITY_VALUES = [
  `'${COLDKEY}'`,
  ...[
    IDENTITY_SECOND.name,
    IDENTITY_SECOND.url,
    IDENTITY_SECOND.github_repo,
    IDENTITY_SECOND.image,
    IDENTITY_SECOND.discord,
    IDENTITY_SECOND.description,
    IDENTITY_SECOND.additional,
  ].map((value) => `'${value}'`),
  OBSERVED_MS,
].join(",");
function nativeEnv(extra = {}) {
  return {
    ...dataApiEnv(),
    NEURON_VIEW_STORE: view,
    NEURON_LIVE_STORE: live,
    NEURON_SUMMARY_STORE: summary,
    VALIDATOR_ENRICHMENT_STORE: enrichment,
    ...extra,
  };
}
const paths = [
  "validators/key-1",
  "validators/missing",
  "validators/key-1%00suffix",
  "validators/%ED%A0%80",
  "validators",
  "validators?sort=emission&limit=1",
  "validators?sort=bad&limit=-1",
  "validators/operators",
  "accounts",
  "accounts?sort=reach&limit=2",
  "accounts/directory",
  "accounts/key-1/portfolio",
  "accounts/missing/portfolio",
  "accounts/key-1%00suffix/portfolio",
  "internal/validator-details",
  "internal/neurons-snapshot-stamp",
];
/**
 * The recorded answer, except where the native tier deliberately answers
 * otherwise. The retired D1 reader served an empty account card with
 * `captured_at: null` whether or not a neurons pass had completed, which is
 * also what the API tier serves when it cannot read this tier at all. The
 * native tier stamps an empty card with the latest completed pass instead, so
 * an unregistered hotkey reads apart from an unread one: once this suite has
 * recorded a completed pass at `stamp`, an empty card's expected stamp is that
 * pass. A card with positions, and every other route, is the recording.
 */
async function expectedBody(path: string, recorded: string): Promise<string> {
  if (!/^accounts\/[^/]+\/portfolio$/.test(path)) return recorded;
  const card = JSON.parse(recorded) as {
    captured_at: string | null;
    positions: unknown[];
  };
  if (card.positions.length !== 0 || card.captured_at !== null) return recorded;
  const { rowCount } = await control.query(
    "SELECT 1 FROM app.neurons_passes WHERE captured_at = $1 AND completed_at IS NOT NULL",
    [stamp],
  );
  if (!rowCount) return recorded;
  return JSON.stringify({
    ...card,
    captured_at: new Date(stamp).toISOString(),
  });
}
/**
 * The stake capital provenance (MET-7467) the native tier adds to a capital
 * body, and the stake dominance its validator detail now carries beside the
 * directory row's (#13674), removed only where the recorded body has no such
 * key at the same place: the recording predates the fields. Everything else is
 * compared as recorded, so a capital value that moved still fails, and a
 * directory row whose recording holds a dominance is compared on it.
 */
const PROVENANCE = new Set([
  "capital_source",
  "stake_captured_at",
  "stake_priced_at",
  "stake_dominance",
  "yield_window_days",
]);
function alignedTo(actual: unknown, recorded: unknown): unknown {
  if (Array.isArray(actual) && Array.isArray(recorded))
    return actual.map((cell, index) => alignedTo(cell, recorded[index]));
  if (
    actual === null ||
    typeof actual !== "object" ||
    Array.isArray(actual) ||
    recorded === null ||
    typeof recorded !== "object" ||
    Array.isArray(recorded)
  )
    return actual;
  const held = recorded as Record<string, unknown>;
  return Object.fromEntries(
    Object.entries(actual)
      .filter(([key]) => !PROVENANCE.has(key) || Object.hasOwn(held, key))
      .map(([key, cell]) => [key, alignedTo(cell, held[key])]),
  );
}
/** `actual`'s text with the provenance the recording lacks removed. */
function alignedText(actual: string, recorded: unknown): string {
  if (typeof recorded !== "string") return actual;
  try {
    return JSON.stringify(alignedTo(JSON.parse(actual), JSON.parse(recorded)));
  } catch {
    return actual;
  }
}
async function compare() {
  for (const path of paths) {
    const pending: Promise<unknown>[] = [];
    const ctx = {
      waitUntil(value: Promise<unknown>) {
        pending.push(value);
      },
    };
    const request = new Request(`https://example.com/api/v1/${path}`);
    const actual = await worker.fetch(request.clone(), nativeEnv(), ctx);
    assert.equal(actual.status, reference.next(path), path);
    const expected = await expectedBody(path, reference.next(path) as string);
    let body = await actual.text();
    if (path.endsWith("/portfolio")) {
      // This fixture has no stake-capital store. Check the new field before
      // comparing the rest of the response with the recorded contract.
      const { stake_breakdown, ...recordedFields } = JSON.parse(body);
      assert.equal(stake_breakdown, null, path);
      body = JSON.stringify(recordedFields);
    }
    assert.equal(alignedText(body, expected), expected, path);
    await Promise.all(pending);
  }
}
async function insert(
  netuid: number,
  shard: number,
  json: string,
  uids: number[],
) {
  const payload = binary.prepare("SELECT jsonb(?) AS value").get(json)!.value;
  await control.query(
    "INSERT INTO app.neurons_documents VALUES($1,'',$2,$3,$4)",
    [netuid, shard, stamp, payload],
  );
  for (const uid of uids) {
    const hotkey = `key-${uid}`;
    await control.query(
      "INSERT INTO app.neurons_members VALUES($1,$2,$3,$4,$5)",
      [netuid, uid, hotkey, COLDKEY, shard],
    );
  }
}
async function seed() {
  await insert(
    7,
    0,
    `{"1":{"validator_permit":1,"stake_tao":5,"emission_tao":2,"take":0.1,"validator_trust":0.5,"captured_at":${stamp},"block_number":100},"1":{"validator_permit":1,"stake_tao":999,"emission_tao":3,"captured_at":${stamp},"block_number":100},"01":{"validator_permit":1,"stake_tao":888,"captured_at":${stamp},"block_number":100},"2":{"validator_permit":1,"stake_tao":2,"emission_tao":1,"captured_at":${stamp},"block_number":100}}`,
    [1, 2],
  );
  await insert(
    0,
    0,
    `{"1":{"validator_permit":1,"stake_tao":2,"emission_tao":1,"captured_at":${stamp},"block_number":99}}`,
    [1],
  );
  await control.query(
    "INSERT INTO app.subnet_snapshots(netuid,snapshot_date,tao_in_pool_tao,alpha_in_pool) VALUES(7,'2026-10-01',20,5),(7,'2026-11-01',30,5),(0,'2026-11-01',0,0)",
  );
  await control.query(
    `INSERT INTO app.subnet_hyperparams(netuid,tempo,captured_at) VALUES(7,360,${stamp}),(0,100,${stamp})`,
  );
  await control.query(
    `INSERT INTO app.account_identity(account,name,url,github,image,discord,description,additional,captured_at) VALUES(${IDENTITY_VALUES})`,
  );
  nominatorCounts.set("key-1", 3);
  await control.query(
    `INSERT INTO app.neurons_passes(captured_at,expected_rows,received_rows,completed_at) VALUES(${stamp},3,3,${stamp})`,
  );
}
function kv() {
  const values = new Map<string, string>();
  return {
    values,
    async get(key: string, type?: string) {
      const value = values.get(key) ?? null;
      return value === null || type !== "json" ? value : JSON.parse(value);
    },
    async put(key: string, value: string) {
      values.set(key, value);
    },
    async delete(key: string) {
      values.delete(key);
    },
  };
}

describe(
  "native enriched validators and portfolios on PostgreSQL18",
  { concurrency: false },
  () => {
    before(async () => {
      identityState = await openRelationStateDatabase();
      enrichment = createPgValidatorEnrichmentStore(
        runtime,
        createPgAccountIdentityStateStore({
          state: identityState.state,
          views: identityState.views,
        }),
      );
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
      const sql = (file: string) =>
        readFileSync(
          new URL(`../migrations/postgres/${file}`, import.meta.url),
          "utf8",
        );
      await control.query(sql("0024_neuron_documents.sql"));
      for (const [name, file] of [
        ["subnet_snapshots", "0022_closed_day_revisions.sql"],
        ["subnet_hyperparams", "0012_economic_history.sql"],
        ["account_identity", "0014_account_observations.sql"],
      ]) {
        const definition = sql(file).match(
          new RegExp(`CREATE TABLE app\\.${name} \\([\\s\\S]*?\\n\\);`),
        );
        assert.ok(definition, name);
        await control.query(definition[0]);
      }
    });
    beforeEach(async () => {
      nominatorCounts.clear();
      await control.query(
        `TRUNCATE ${["neurons_documents", "neurons_members", "neurons_passes", ...relational].map((name) => `app.${name}`).join(",")}`,
      );
    });
    after(async () => {
      mock.timers.reset();
      await identityState.close();
      codec.close();
      binary.close();
      await runtime.close();
      if (ownApp) await control.query("DROP SCHEMA app CASCADE");
      else
        for (const name of [...relational, ...docTables])
          await control.query(`DROP TABLE IF EXISTS app.${name} CASCADE`);
      await control.end();
      reference.done();
    });
    it("matches cold enriched routes", compare);
    it("matches first-key detail and duplicate-preserving directory rows with enrichments", async () => {
      await seed();
      await compare();
      const keys = ["key-1", "key-1\0suffix", "\ud800", "key-2"];
      assert.deepEqual(
        await view.rows({
          columns: ["uid", "hotkey"],
          hotkeys: keys,
          validatorsOnly: true,
          order: [
            { column: "hotkey" },
            { column: "netuid" },
            { column: "uid" },
          ],
        }),
        reference.next("hotkey-rows"),
      );
    });
    it("matches directory publication and preserves prior materialization during incomplete capture", async () => {
      await seed();
      const nativeKv = kv();
      const ctx = { waitUntil() {} };
      assert.equal(
        await refreshExplorerDirectoryMaterialization(
          nativeEnv({ METAGRAPH_CONTROL: nativeKv }),
          ctx,
          stamp,
        ),
        true,
      );
      const recordedKv = reference.next("directory-kv") as [string, string][];
      assert.deepEqual(
        [...nativeKv.values].map(([key, value], index) => [
          key,
          alignedText(value, recordedKv[index]?.[1]),
        ]),
        recordedKv,
      );
      for (const path of [
        "validators/operators",
        "accounts/directory",
        "internal/neurons-snapshot-stamp",
      ]) {
        const request = new Request(`https://example.com/api/v1/${path}`);
        const pending: Promise<unknown>[] = [];
        const context = {
          waitUntil(p: Promise<unknown>) {
            pending.push(p);
          },
        };
        const actual = await worker.fetch(
          request,
          nativeEnv({ METAGRAPH_CONTROL: nativeKv }),
          context,
        );
        assert.equal(actual.status, reference.next(path));
        const expected = reference.next(path) as string;
        assert.equal(alignedText(await actual.text(), expected), expected);
        await Promise.all(pending);
      }
      await control.query(
        "UPDATE app.neurons_documents SET payload=$1 WHERE netuid=7",
        [codec.encode(`{"1":{"captured_at":${stamp + 1}}}`)],
      );
      assert.equal(
        await refreshExplorerDirectoryMaterialization(
          nativeEnv({ METAGRAPH_CONTROL: nativeKv }),
          ctx,
          stamp,
        ),
        true,
      );
      const blank = kv();
      assert.equal(
        await refreshExplorerDirectoryMaterialization(
          nativeEnv({ METAGRAPH_CONTROL: blank }),
          ctx,
          stamp,
        ),
        false,
      );
      assert.equal(blank.values.size, 0);
    });
  },
);
