// The subnet reads from the state schema (src/db/subnet-state.ts) against a
// real PostgreSQL engine (PGlite) holding the chain core and the state
// schema's migrations, filled through the state-sync writer the producer
// posts to: hyperparameters, identities and owners in the row shapes the app
// tables served, and nothing before a family's first pass.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { beforeEach, describe, test } from "vitest";
import { StateSyncSchema } from "../schemas-src/state-sync.ts";
import {
  createPgSubnetStateStore,
  HYPERPARAM_FIELDS,
  hyperparamsRow,
  withStateBurnOwner,
  withStateOwnerColdkey,
  withStateTempos,
} from "../src/db/subnet-state.ts";
import { createPgStateSyncStore } from "../src/db/state-sync.ts";
import { buildSubnetOwnershipHistory } from "../src/subnet-ownership-history.ts";
import {
  buildSubnetTimeline,
  timelineEntries,
} from "../src/subnet-timeline.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";
import { encodeAccountId32 } from "../src/ss58.ts";
import { SUBNET_HYPERPARAMS_INSERT_COLUMNS } from "../src/subnet-hyperparams.ts";
import { hyperparamsHash } from "../src/subnet-hyperparams-history.ts";
import { formatSubnetHyperparams } from "../src/subnet-hyperparams.ts";
import {
  selectedSubnetStateStore,
  type SubnetStateStore,
} from "../src/subnet-state-store.ts";
import type { NeuronSnapshotStore } from "../src/neuron-snapshot-store.ts";
import type { SubnetEnrichmentStore } from "../src/subnet-enrichment-store.ts";
import type { ValidatorEnrichmentStore } from "../src/validator-enrichment-store.ts";

const T0 = Date.UTC(2026, 11, 1, 0, 0, 0);
const hash = (block: number) => `0x${block.toString(16).padStart(64, "0")}`;
const key = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
const ss58 = (n: number) =>
  encodeAccountId32(Uint8Array.from(Buffer.from(key(n).slice(2), "hex")));
/** A block's time: twelve seconds a block from T0. */
const at = (block: number) => T0 + block * 12_000;
const whole = { from: null, to: null };

const migration = (name: string) =>
  readFileSync(
    new URL(`../migrations/postgres/${name}`, import.meta.url),
    "utf8",
  );

let db: PGlite;
let store: SubnetStateStore;
const run =
  (runner: PGlite | { query: PGlite["query"] }) =>
  async <T>(text: string, values: unknown[] = []) =>
    (await runner.query(toPositionalPlaceholders(text), values)).rows as T[];

async function write(body: Record<string, unknown>) {
  const block = body.block_number as number;
  await db.query(
    "INSERT INTO chain.blocks (network_id, block_number, block_hash, spec_version, " +
      "produced_at, extrinsic_count, event_count, fee_rao, tip_rao, observed_at) " +
      "VALUES ('finney', $1, decode($2, 'hex'), 497, to_timestamp($3::double precision / 1000), " +
      "0, 0, 0, 0, now()) ON CONFLICT DO NOTHING",
    [block, hash(block).slice(2), at(block)],
  );
  await createPgStateSyncStore(
    {
      read: { query: run(db) },
      transaction: (callback) =>
        db.transaction((tx) =>
          callback({ query: run(tx as unknown as PGlite) }),
        ),
    },
    { query: run(db) },
  ).write(
    StateSyncSchema.parse({
      block_hash: hash(block),
      block_time: at(block),
      chunk: { index: 0, count: 1 },
      ...body,
    }),
  );
}

const hyperparams = (block: number, rows: unknown[]) =>
  write({
    family: "subnet-hyperparams",
    block_number: block,
    range: whole,
    rows,
  });
const param = (netuid: number, name: string, value: string, kind = "u16") => ({
  netuid,
  name,
  kind,
  value,
});

function identity(netuid: number, name: string, contact: string | null = null) {
  return {
    netuid,
    subnet_name: name,
    github_repo: "https://github.com/example/subnet",
    subnet_contact: contact,
    subnet_url: null,
    discord: null,
    description: "a subnet",
    logo_url: null,
    additional: null,
  };
}

function subnetRow(netuid: number, owner: number, symbol = "α") {
  return {
    netuid,
    registered_at_block: 3,
    owner_hotkey: key(owner),
    owner_coldkey: key(owner + 1),
    token_name: "alpha",
    token_symbol: symbol,
  };
}

beforeEach(async () => {
  db = new PGlite();
  for (const name of [
    "0057_chain_core.sql",
    "0060_subnet_emission_state.sql",
    "0061_subnet_commitments.sql",
    "0070_state_subnets_and_stake.sql",
    "0073_state_chain_census.sql",
    "0089_state_param_scopes.sql",
    "0128_state_subnet_history.sql",
    "0145_state_history.sql",
    "0148_state_registration_rewrites.sql",
  ])
    await db.exec(migration(name));
  await db.exec("SET search_path TO state, chain");
  store = createPgSubnetStateStore({ query: run(db) }, { query: run(db) });
});

test("the producer resumes from both watermarks and stops before a ninth change", async () => {
  const query = { query: run(db) };
  const writer = createPgStateSyncStore(
    { read: query, transaction: (callback) => callback(query) },
    query,
  );
  const plan = () => writer.subnetBoundaries!();
  assert.equal(await plan(), null);
  const observe = async (block: number) => {
    await write({
      family: "subnet-identities",
      block_number: block,
      range: whole,
      rows: [],
    });
  };
  await observe(98);
  await write({
    family: "subnets",
    block_number: 99,
    range: whole,
    rows: [subnetRow(1, 10)],
  });
  assert.equal(await plan(), null);
  await db.exec(`
    SELECT chain.ensure_partitions('finney', 1, 120);
    INSERT INTO chain.coverage VALUES ('finney', 'events', 100, 110);
    INSERT INTO chain.event_kinds (pallet, name)
    SELECT 'SubtensorModule', unnest(ARRAY['NetworkAdded','NetworkRemoved',
      'SubnetIdentitySet','SubnetIdentityRemoved','SubnetOwnerHotkeySet',
      'SubnetOwnerChanged','ColdkeySwapped','SymbolUpdated',
      'SubnetLeaseCreated','SubnetLeaseTerminated','WeightsSet']);
    INSERT INTO chain.blocks
      SELECT 'finney', n, decode(lpad(to_hex(n), 64, '0'), 'hex'),
        502, now(), 0, 2, 0, 0, now()
      FROM generate_series(100, 111) n;
    INSERT INTO chain.events
      SELECT 'finney', n, 1, n - 98, 0, NULL, '[]'::jsonb
      FROM generate_series(99, 109) n;
    INSERT INTO chain.events VALUES
      ('finney', 100, 2, 2, 0, NULL, '[]'::jsonb),
      ('finney', 111, 1, 1, 0, NULL, '[]'::jsonb);
  `);
  assert.equal(await plan(), null, "coverage starts too late");
  await db.exec("UPDATE chain.coverage SET complete_from = 99");
  assert.deepEqual(await plan(), {
    subnets: 99,
    identities: 98,
    through: 106,
    blocks: [99, 100, 101, 102, 103, 104, 105, 106],
  });
  await observe(106);
  await write({
    family: "subnets",
    block_number: 106,
    range: whole,
    rows: [subnetRow(1, 10)],
  });
  assert.deepEqual(await plan(), {
    subnets: 106,
    identities: 106,
    through: 110,
    blocks: [107, 108],
  });
  await db.exec("UPDATE chain.coverage SET complete_through = 106");
  assert.deepEqual((await plan())?.blocks, []);
  await db.exec("UPDATE chain.coverage SET complete_through = 3000");
  assert.equal((await plan())?.through, 1306);
});

describe("before the producer's first pass", () => {
  test("every read declines, so the caller keeps the app table's answer", async () => {
    const page = { limit: 10, offset: 0, before: null };
    assert.equal(await store.hyperparams(1), null);
    assert.equal(await store.allHyperparams(), null);
    assert.equal(await store.hyperparamsHistory(1, page), null);
    assert.equal(await store.hyperparamChanges(1, "tempo"), null);
    assert.equal(await store.identityHistory(1, page), null);
    assert.equal(await store.identityChanges(10), null);
    assert.equal(await store.owner(1), null);
    assert.equal(await store.owners(), null);
    assert.equal(await store.ownerObservations(1), null);
    assert.equal(await store.burnOwner(1), null);
    assert.equal(await store.burnOwners(), null);
  });
});

describe("hyperparameters", () => {
  test("every served field has one runtime source, in the app table's order", () => {
    assert.deepEqual(
      HYPERPARAM_FIELDS.map(([field]) => field),
      SUBNET_HYPERPARAMS_INSERT_COLUMNS.slice(1, -2),
    );
  });

  test("raw variants become the route's units", () => {
    const row = hyperparamsRow(
      new Map([
        ["kappa", "32767"],
        ["tempo", "360"],
        ["registration_allowed", "1"],
        ["liquid_alpha_enabled", "0"],
        ["min_burn", "500000"],
        ["burn_increase_mult", String(3n << 63n)],
        ["alpha_sigmoid_steepness", "-4294967296000"],
      ]),
    );
    assert.equal(row.kappa_ratio, 32767 / 65535);
    assert.equal(row.tempo, 360);
    assert.equal(row.registration_allowed, 1);
    assert.equal(row.liquid_alpha_enabled, 0);
    assert.equal(row.min_burn_tao, 0.0005);
    assert.equal(row.burn_increase_mult, 1.5);
    assert.equal(row.alpha_sigmoid_steepness, -1000);
    assert.equal(row.max_burn_tao, null);
  });

  test("current values, every subnet's, and the change history read back what the passes wrote", async () => {
    await hyperparams(100, [
      param(1, "tempo", "360"),
      param(1, "kappa", "32767"),
      param(1, "max_validators", "64"),
      param(1, "some_new_parameter", "1"),
      param(2, "tempo", "99"),
    ]);
    // Only tempo moves.
    await hyperparams(200, [
      param(1, "tempo", "100"),
      param(1, "kappa", "32767"),
      param(1, "max_validators", "64"),
      param(1, "some_new_parameter", "1"),
      param(2, "tempo", "99"),
    ]);
    // A parameter the API does not serve moves: no entry.
    await hyperparams(300, [
      param(1, "tempo", "100"),
      param(1, "kappa", "32767"),
      param(1, "max_validators", "64"),
      param(1, "some_new_parameter", "2"),
      param(2, "tempo", "99"),
    ]);
    // The runtime stops answering kappa, and max_validators moves.
    await hyperparams(400, [
      param(1, "tempo", "100"),
      param(1, "max_validators", "128"),
      param(1, "some_new_parameter", "2"),
      param(2, "tempo", "99"),
    ]);

    const current = await store.hyperparams(1);
    assert.equal(current?.row?.tempo, 100);
    assert.equal(current?.row?.kappa_ratio, null);
    assert.equal(current?.row?.max_validators, 128);
    assert.equal(current?.row?.block_number, 400);
    assert.equal(current?.row?.captured_at, at(400));
    assert.deepEqual(await store.hyperparams(9), { row: null });

    const all = await store.allHyperparams();
    assert.deepEqual(
      all?.map((row) => [row.netuid, row.tempo, row.block_number]),
      [
        [1, 100, 400],
        [2, 99, 400],
      ],
    );

    const page = (limit: number, offset = 0, before: number | null = null) =>
      store.hyperparamsHistory(1, { limit, offset, before });
    const history = await page(10);
    assert.deepEqual(
      history?.map((entry) => [
        entry.block_number,
        entry.observed_at,
        entry.tempo,
        entry.kappa_ratio,
        entry.max_validators,
      ]),
      [
        [400, at(400), 100, null, 128],
        [200, at(200), 100, 32767 / 65535, 64],
        [100, at(100), 360, 32767 / 65535, 64],
      ],
    );
    const [newest] = history!;
    assert.equal(
      newest.hyperparams_hash,
      await hyperparamsHash(formatSubnetHyperparams(newest)),
    );
    assert.deepEqual(
      (await page(1, 1))?.map((entry) => entry.block_number),
      [200],
    );
    assert.deepEqual(
      (await page(10, 0, 400))?.map((entry) => entry.block_number),
      [200, 100],
    );
    assert.deepEqual(
      await store.hyperparamsHistory(9, { limit: 10, offset: 0, before: null }),
      [],
    );

    assert.deepEqual(await store.hyperparamChanges(1, "max_validators"), [
      { observed_at: at(100), value: 64 },
      { observed_at: at(400), value: 128 },
    ]);
    await assert.rejects(store.hyperparamChanges(1, "nope"), /Unknown/);

    // The subnet leaves: its values close, and a closing block that holds
    // nothing is no entry.
    await hyperparams(500, [param(2, "tempo", "99")]);
    assert.deepEqual(await store.hyperparams(1), { row: null });
    assert.deepEqual(
      (await page(10))?.map((entry) => entry.block_number),
      [400, 200, 100],
    );
  });

  test("a block the chain core does not hold has no time", async () => {
    await hyperparams(100, [param(1, "tempo", "360")]);
    await db.exec("DELETE FROM chain.blocks");
    const [entry] = (await store.hyperparamsHistory(1, {
      limit: 1,
      offset: 0,
      before: null,
    }))!;
    assert.equal(entry.observed_at, null);
  });
});

describe("identities", () => {
  test("a revision is a change to a served field, carrying the symbol its subnet held", async () => {
    await write({
      family: "subnets",
      block_number: 50,
      range: whole,
      rows: [subnetRow(1, 10, "α"), subnetRow(2, 20, "β")],
    });
    const identities = (block: number, rows: unknown[]) =>
      write({
        family: "subnet-identities",
        block_number: block,
        range: whole,
        rows,
      });
    await identities(100, [identity(1, "apex"), identity(2, "beta")]);
    // Only the contact moves, which the routes do not serve.
    await identities(200, [
      identity(1, "apex", "ops@example.com"),
      identity(2, "beta"),
    ]);
    await identities(300, [
      identity(1, "apex two", "ops@example.com"),
      identity(2, "beta"),
    ]);

    const page = await store.identityHistory(1, {
      limit: 10,
      offset: 0,
      before: null,
    });
    assert.deepEqual(
      page?.map((row) => [
        row.block_number,
        row.observed_at,
        row.subnet_name,
        row.symbol,
      ]),
      [
        [300, at(300), "apex two", "α"],
        [100, at(100), "apex", "α"],
      ],
    );
    assert.match(String(page?.[0].identity_hash), /^[0-9a-f]{64}$/);
    assert.notEqual(page?.[0].identity_hash, page?.[1].identity_hash);
    assert.deepEqual(
      (
        await store.identityHistory(1, { limit: 10, offset: 0, before: 300 })
      )?.map((row) => row.block_number),
      [100],
    );
    assert.deepEqual(
      (await store.identityChanges(2))?.map((row) => [
        row.netuid,
        row.block_number,
      ]),
      [
        [1, 300],
        [1, 100],
      ],
    );
    assert.deepEqual(
      (await store.identityChanges(10))?.map((row) => [
        row.netuid,
        row.block_number,
      ]),
      [
        [1, 300],
        [1, 100],
        [2, 100],
      ],
    );
  });
});

test("the full archive walk plus a verified empty interval covers a new ID", async () => {
  const root = subnetRow(0, 10);
  const old = subnetRow(138, 30);
  const fresh = { ...subnetRow(139, 40), registered_at_block: 150 };
  await write({
    family: "subnet-history",
    block_number: 100,
    range: whole,
    complete_from: 0,
    exact_from: 0,
    block_times: [],
    identities: [],
    subnets: [root, old].map((s) => ({
      ...s,
      valid_from: 3,
      valid_to: null,
    })),
  });
  await write({
    family: "subnets",
    block_number: 150,
    range: whole,
    rows: [
      root,
      old,
      fresh,
      { ...fresh, netuid: 7 },
      { ...fresh, netuid: 140, registered_at_block: 149 },
      { ...fresh, netuid: 141 },
    ],
  });
  const proof = async (id = 139) => (await store.timeline!(id))!.walk;
  assert.equal(await proof(), null, "identity lane has not observed it");
  await write({
    family: "subnet-identities",
    block_number: 140,
    range: whole,
    rows: [identity(141, "earlier")],
  });
  await write({
    family: "subnet-identities",
    block_number: 150,
    range: whole,
    rows: [identity(139, "first")],
  });
  await db.exec(`
    SELECT chain.ensure_partitions('finney', 1, 202);
    INSERT INTO chain.coverage VALUES ('finney', 'events', 102, 150);
    INSERT INTO chain.event_kinds (pallet, name)
    SELECT 'SubtensorModule', unnest(ARRAY['NetworkAdded','NetworkRemoved',
      'SubnetIdentitySet','SubnetIdentityRemoved']);
    INSERT INTO chain.events VALUES
      ('finney', 150, 1, 1, 0, NULL, '[[139],1]'),
      ('finney', 150, 2, 1, 0, NULL, '[7,1]'),
      ('finney', 150, 3, 3, 0, NULL, '[[139]]'),
      ('finney', 150, 4, 1, 0, NULL, '[[141],1]'),
      ('finney', 150, 5, 1, 0, NULL, '[[140],1]')`);
  assert.equal(await proof(), null, "unobserved block between sources");
  await db.exec("UPDATE chain.coverage SET complete_from = 87");
  const expected = {
    complete_from: 0,
    exact_from: 0,
    subnets_floor: 150,
    identities_floor: 150,
  };
  assert.deepEqual(await proof(), expected);
  assert.equal(await proof(7), null, "not above the previous range");
  assert.equal(await proof(140), null, "first state was late");
  assert.equal(await proof(141), null, "earlier identity");
  const all = (await store.timelines!())!;
  assert.deepEqual(all.reads.get(139)!.walk, expected);
  assert.equal(all.reads.get(138)!.walk!.subnets_floor, 100);
  const read = all.reads.get(139)!;
  assert.equal(buildSubnetTimeline(read, 139).walked, true);
  assert.deepEqual(
    timelineEntries(read).map((e) => [e.kind, e.block_exact]),
    [
      ["registered", true],
      ["identity_changed", true],
    ],
  );
  // The earlier completion receipt and the forward rows are unchanged.
  const stored = await db.query("SELECT netuid FROM subnet_history ORDER BY 1");
  assert.deepEqual(stored.rows, [{ netuid: 0 }, { netuid: 138 }]);
  for (const [height, kind, args] of [
    [140, 1, "[[139],1]"],
    [150, 1, "[[139],1]"],
    [150, 2, "[[139]]"],
    [150, 1, "null"],
    [150, 1, "[-1]"],
    [150, 1, "[65536]"],
  ]) {
    await db.query(
      "INSERT INTO chain.events VALUES ('finney', $1, 6, $2, 0, NULL, $3::jsonb)",
      [height, kind, args],
    );
    assert.equal(await proof(), null);
    await db.exec("DELETE FROM chain.events WHERE event_index = 6");
  }
  await db.exec("DELETE FROM chain.events WHERE event_index = 1");
  assert.equal(await proof(), null, "missing addition");
  await db.exec(`
    INSERT INTO chain.events VALUES ('finney', 150, 1, 1, 0, NULL, '[[139],1]');
    UPDATE subnet_history SET exact_from = NULL WHERE netuid = 0`);
  assert.equal(await proof(), null, "sampled archive");
  await db.exec(`
    UPDATE subnet_history SET exact_from = 0;
    UPDATE walks SET received = '{}' WHERE family = 'subnet_history'`);
  assert.equal(await proof(), null, "incomplete walk");
  await db.exec(`
    UPDATE walks SET received = '{0}' WHERE family = 'subnet_history';
    INSERT INTO chain.events
      SELECT 'finney', 150, n, 3, 0, NULL, '[[138]]'
      FROM generate_series(10, 4106) n`);
  assert.equal(await proof(), null, "bounded read did not exhaust events");
  await db.exec("DROP TABLE walks");
  assert.equal(await proof(), null, "unavailable walk leaves facts visible");
});

describe("confirmed subnet changes", () => {
  test("a key swap and identity change use event time in both histories", async () => {
    const before = subnetRow(92, 10);
    await write({
      family: "subnets",
      block_number: 177,
      range: whole,
      rows: [before],
    });
    await write({
      family: "subnets",
      block_number: 202,
      range: whole,
      rows: [{ ...before, owner_coldkey: key(21) }],
    });
    await write({
      family: "subnet-identities",
      block_number: 202,
      range: whole,
      rows: [identity(92, "new")],
    });
    await db.exec(`
      SELECT chain.ensure_partitions('finney', 1, 202);
      INSERT INTO chain.coverage VALUES ('finney', 'events', 0, 201);
      INSERT INTO chain.event_kinds (pallet, name) VALUES
        ('SubtensorModule', 'ColdkeySwapped'),
        ('SubtensorModule', 'SubnetIdentitySet');
    `);
    const bytes = (n: number) => [Array(31).fill(0).concat(n)];
    for (const [block, kind, event, args] of [
      [195, 1, 344, { old_coldkey: bytes(11), new_coldkey: bytes(21) }],
      [190, 2, 178, [[92]]],
      [189, 2, 179, [[91]]],
      [138, 2, 181, [[92]]],
    ] as const) {
      await db.query(
        "INSERT INTO chain.blocks VALUES " +
          "('finney', $1, decode($2, 'hex'), 502, to_timestamp($3), 0, 1, 0, 0, now())",
        [block, hash(block).slice(2), at(block) / 1000],
      );
      await db.query(
        "INSERT INTO chain.events VALUES ('finney', $1, $2, $3, 0, NULL, $4::jsonb)",
        [block, event, kind, JSON.stringify(args)],
      );
    }
    const entries = async () => timelineEntries((await store.timeline!(92))!);
    assert.deepEqual(
      (await entries()).map((entry) => entry.block_number),
      [3, 202, 202],
    );
    await db.exec("UPDATE chain.coverage SET complete_through = 202");
    assert.deepEqual(
      (await entries())
        .slice(1)
        .map((entry) => [
          entry.kind,
          entry.block_number,
          entry.event_method,
          entry.event_index,
          entry.first_observed_block,
          entry.block_exact,
          entry.observed_at,
        ]),
      [
        [
          "identity_changed",
          190,
          "SubnetIdentitySet",
          178,
          202,
          true,
          new Date(at(190)).toISOString(),
        ],
        [
          "owner_changed",
          195,
          "ColdkeySwapped",
          344,
          202,
          true,
          new Date(at(195)).toISOString(),
        ],
      ],
    );
    const observations = await store.ownerObservations(92);
    const ledger = buildSubnetOwnershipHistory([], 92, { observations });
    assert.deepEqual(ledger.ownership_changes, [
      {
        netuid: 92,
        old_coldkey: ss58(11),
        new_coldkey: ss58(21),
        block_number: 195,
        observed_at: new Date(at(195)).toISOString(),
        event_method: "ColdkeySwapped",
        event_index: 344,
        extrinsic_index: null,
        source: "coldkey-swap",
      },
    ]);
    assert.equal(ledger.observed_through, new Date(at(202)).toISOString());
  });
});

test("the network page stops at the last common pass across families", async () => {
  assert.equal(await store.timelines!(), null);
  const rows = [subnetRow(1, 10), subnetRow(2, 20)];
  await write({ family: "subnets", block_number: 100, range: whole, rows });
  assert.equal(await store.timelines!(), null);
  const identities = (block: number) =>
    write({
      family: "subnet-identities",
      block_number: block,
      range: whole,
      rows: [identity(1, "one")],
    });
  await identities(100);
  await write({
    family: "subnets",
    block_number: 200,
    range: whole,
    rows: [subnetRow(1, 50)],
  });
  const early = await store.timelines!();
  assert.equal(early?.observed_block, 100);
  assert.equal(early.reads.get(2)!.subnets[0]!.valid_to, null);
  assert.deepEqual(
    timelineEntries(early.reads.get(1)!).map((entry) => entry.kind),
    ["registered", "identity_changed"],
  );
  await identities(200);
  await db.exec(`
    INSERT INTO state.subnet_history
      (netuid, subnets_floor, identities_floor, complete_from, exact_from, block_number)
    VALUES (1, 100, 100, 0, 0, 100), (2, 100, 100, 0, NULL, 100)`);
  const full = await store.timelines!();
  assert.equal(full?.observed_block, 200);
  assert.equal(full.reads.get(1)!.walk?.exact_from, 0);
  assert.equal(full.reads.get(2)!.walk?.exact_from, null);
  for (const id of [1, 2])
    assert.deepEqual(
      timelineEntries(full.reads.get(id)!),
      timelineEntries((await store.timeline!(id))!),
    );
});

describe("owners", () => {
  test("owners now, a subnet's owner ledger and its burn hotkey", async () => {
    const subnets = (block: number, rows: unknown[]) =>
      write({ family: "subnets", block_number: block, range: whole, rows });
    await subnets(100, [subnetRow(1, 10), subnetRow(2, 20)]);
    await subnets(200, [subnetRow(1, 30), subnetRow(2, 20)]);

    assert.deepEqual(await store.owner(1), {
      owner: { hotkey: ss58(30), coldkey: ss58(31) },
    });
    assert.deepEqual(await store.owner(9), { owner: null });
    assert.deepEqual(await store.owners(), {
      rows: [
        { netuid: 1, owner_coldkey: ss58(31) },
        { netuid: 2, owner_coldkey: ss58(21) },
      ],
      captured_at: new Date(at(200)).toISOString(),
    });
    // Forward rows carry no exact block; each names its registration.
    const seen = (owner: number, block: number) => ({
      owner_coldkey: ss58(owner),
      captured_at: at(block),
      block_number: null,
      registered_at_block: 3,
      registered_at: null,
    });
    assert.deepEqual(await store.ownerObservations(1), [
      seen(11, 100),
      seen(31, 200),
      seen(31, 200),
    ]);

    // The burn owner is the owner's two keys, whatever MinerBurned reads
    // (#13609): a zero MinerBurned still names them.
    const owned = (hot: number) => ({
      owner: { hotkey: ss58(hot), coldkey: ss58(hot + 1) },
    });
    assert.deepEqual(await store.burnOwner(1), owned(30));
    await write({
      family: "subnet-values",
      block_number: 200,
      range: whole,
      subnets: [
        {
          netuid: 1,
          epoch_block: 199,
          values: { miner_burned: { bits: "2147483648" } },
        },
        {
          netuid: 2,
          epoch_block: 199,
          values: { miner_burned: { bits: "0" } },
        },
      ],
    });
    assert.deepEqual(await store.burnOwner(1), owned(30));
    assert.deepEqual(await store.burnOwner(2), owned(20));
    assert.deepEqual(await store.burnOwner(9), { owner: null });

    // A subnet that leaves the chain has no current owner, and its ledger
    // ends with the last owner observed.
    await subnets(300, [subnetRow(2, 20)]);
    assert.deepEqual(await store.owner(1), { owner: null });
    assert.deepEqual(await store.ownerObservations(1), [
      seen(11, 100),
      seen(31, 200),
    ]);
  });
});

describe("the stores the native bindings wrap", () => {
  const unobserved = Object.fromEntries(
    [
      "hyperparams",
      "allHyperparams",
      "hyperparamsHistory",
      "hyperparamChanges",
      "identityHistory",
      "identityChanges",
      "owner",
      "owners",
      "ownerObservations",
      "burnOwner",
    ].map((name) => [name, async () => null]),
  ) as unknown as SubnetStateStore;

  test("each answers from the state schema once observed, and from the app table before", async () => {
    const enrichment = {
      tempos: async () => [{ netuid: 7, tempo: 360 }],
    } as unknown as ValidatorEnrichmentStore;
    const snapshot = {
      burnOwner: async () => ({ hotkey: "app-hotkey", coldkey: null }),
    } as unknown as NeuronSnapshotStore;
    const subnet = {
      ownerColdkey: async () => "app-coldkey",
    } as unknown as SubnetEnrichmentStore;

    assert.deepEqual(await withStateTempos(enrichment, unobserved).tempos(), [
      { netuid: 7, tempo: 360 },
    ]);
    assert.deepEqual(
      await withStateBurnOwner(snapshot, unobserved).burnOwner(1),
      { hotkey: "app-hotkey", coldkey: null },
    );
    assert.equal(
      await withStateOwnerColdkey(subnet, unobserved).ownerColdkey(1),
      "app-coldkey",
    );

    await hyperparams(100, [param(1, "tempo", "360"), param(2, "kappa", "1")]);
    await write({
      family: "subnets",
      block_number: 100,
      range: whole,
      rows: [subnetRow(1, 10)],
    });
    await write({
      family: "subnet-values",
      block_number: 100,
      range: whole,
      subnets: [{ netuid: 1, epoch_block: 99, values: {} }],
    });
    assert.deepEqual(await withStateTempos(enrichment, store).tempos(), [
      { netuid: 1, tempo: 360 },
      { netuid: 2, tempo: null },
    ]);
    // Observed subnets answer with no MinerBurned at all, and a subnet the
    // state holds no owner for answers null, not the app table's.
    assert.deepEqual(await withStateBurnOwner(snapshot, store).burnOwner(1), {
      hotkey: ss58(10),
      coldkey: ss58(11),
    });
    assert.equal(await withStateBurnOwner(snapshot, store).burnOwner(9), null);
    assert.equal(
      await withStateOwnerColdkey(subnet, store).ownerColdkey(1),
      ss58(11),
    );
    assert.equal(
      await withStateOwnerColdkey(subnet, store).ownerColdkey(9),
      null,
    );
  });

  test("the seam selects a bound store and refuses a malformed one", () => {
    assert.equal(selectedSubnetStateStore(undefined), null);
    assert.equal(selectedSubnetStateStore({}), null);
    assert.equal(
      selectedSubnetStateStore({ SUBNET_STATE_STORE: store }),
      store,
    );
    for (const value of [null, {}, { hyperparams: () => null }])
      assert.throws(
        () => selectedSubnetStateStore({ SUBNET_STATE_STORE: value }),
        /Invalid native subnet state store/,
      );
  });
});

describe("edges the routes reach rarely", () => {
  test("reads before the chain core holds a block carry no time, and every subnet's burn hotkey", async () => {
    await hyperparams(100, [param(1, "tempo", "360")]);
    await write({
      family: "subnet-identities",
      block_number: 100,
      range: whole,
      rows: [identity(1, "one")],
    });
    await write({
      family: "subnets",
      block_number: 100,
      range: whole,
      rows: [subnetRow(1, 10), subnetRow(2, 20), subnetRow(3, 40)],
    });
    await write({
      family: "subnet-values",
      block_number: 100,
      range: whole,
      subnets: [
        { netuid: 1, epoch_block: 99, values: { miner_burned: { bits: "7" } } },
        { netuid: 2, epoch_block: 99, values: { miner_burned: "1.5" } },
        { netuid: 3, epoch_block: 99, values: { miner_burned: { bits: "0" } } },
      ],
    });
    await db.exec("DELETE FROM chain.blocks");
    assert.deepEqual(
      (
        await store.identityHistory(1, { limit: 5, offset: 0, before: null })
      )?.map((row) => row.observed_at),
      [null],
    );
    assert.deepEqual(
      (await store.hyperparamChanges(1, "tempo"))?.map(
        (row) => row.observed_at,
      ),
      [null],
    );
    assert.deepEqual(
      (await store.ownerObservations(1))?.map((row) => row.captured_at),
      // The newest pass's own observation keeps its time.
      [null, at(100)],
    );
    // Every current subnet's owner keys, MinerBurned not consulted.
    assert.deepEqual(await store.burnOwners(), [
      { netuid: 1, hotkey: ss58(10), coldkey: ss58(11) },
      { netuid: 2, hotkey: ss58(20), coldkey: ss58(21) },
      { netuid: 3, hotkey: ss58(40), coldkey: ss58(41) },
    ]);
  });
});
