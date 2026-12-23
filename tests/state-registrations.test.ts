// Which registration a state.subnets row belongs to
// (src/db/state-registrations.ts, migration 0148), on a real engine (PGlite)
// holding the chain core and the state migrations: a runtime upgrade that
// rewrites NetworkRegisteredAt starts no registration, a NetworkAdded event or
// a netuid that was gone and is back does, and the migration corrects the rows
// written before the rule, once, from the chain's own events.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { beforeEach, describe, test } from "vitest";
import { StateSyncSchema } from "../schemas-src/state-sync.ts";
import { createPgStateSyncStore } from "../src/db/state-sync.ts";
import { createPgSubnetStateStore } from "../src/db/subnet-state.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";
import { withRegistryState } from "../src/registry-currency.ts";
import { timelineEntries } from "../src/subnet-timeline.ts";

const T0 = Date.UTC(2026, 11, 1);
const at = (block: number) => T0 + block * 12_000;
const hash = (block: number) => `0x${block.toString(16).padStart(64, "0")}`;
const key = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
const whole = { from: null, to: null };
const page = { limit: 100, offset: 0 };
const REWRITES = "0148_state_registration_rewrites.sql";

let db: PGlite;
const run =
  (runner: Pick<PGlite, "query">) =>
  async <T>(text: string, values: unknown[] = []) =>
    (await runner.query(toPositionalPlaceholders(text), values)).rows as T[];
const source = {
  query: <T>(text: string, values?: unknown[]) => run(db)<T>(text, values),
};
const reads = () => createPgSubnetStateStore(source, source);
const migrate = (name: string) =>
  db.exec(
    readFileSync(
      new URL(`../migrations/postgres/${name}`, import.meta.url),
      "utf8",
    ),
  );

async function header(block: number) {
  await db.query("SELECT chain.ensure_partitions('finney', $1, $1)", [block]);
  await db.query(
    "INSERT INTO chain.blocks (network_id, block_number, block_hash, spec_version, " +
      "produced_at, extrinsic_count, event_count, fee_rao, tip_rao, observed_at) " +
      "VALUES ('finney', $1, decode($2, 'hex'), 497, to_timestamp($3::double precision / 1000), " +
      "0, 0, 0, 0, now()) ON CONFLICT DO NOTHING",
    [block, hash(block).slice(2), at(block)],
  );
}

/** A finalized event of the pallet, its netuid bare or wrapped. */
async function event(block: number, name: string, args: unknown, index = 0) {
  await header(block);
  await db.query(
    "INSERT INTO chain.events (network_id, block_number, event_index, kind, phase, extrinsic_index, args) " +
      "SELECT 'finney', $1, $2, kind, 0, NULL, $3::jsonb FROM chain.event_kinds " +
      "WHERE pallet = 'SubtensorModule' AND name = $4",
    [block, index, JSON.stringify(args), name],
  );
}
const covered = (from: number, through: number) =>
  db.query(
    "INSERT INTO chain.coverage (network_id, family, complete_from, complete_through) " +
      "VALUES ('finney', 'events', $1, $2) ON CONFLICT (network_id, family) DO UPDATE " +
      "SET complete_from = EXCLUDED.complete_from, complete_through = EXCLUDED.complete_through",
    [from, through],
  );

const subnet = (netuid: number, registered: number, owner = netuid) => ({
  netuid,
  registered_at_block: registered,
  owner_hotkey: key(owner),
  owner_coldkey: key(owner + 100),
  token_name: null,
  token_symbol: null,
});
const span = (from: number, to: number | null) => ({
  valid_from: from,
  valid_to: to,
});

async function write(
  body: { block_number: number } & Record<string, unknown>,
  read = source,
) {
  const block = body.block_number;
  await header(block);
  return createPgStateSyncStore(
    {
      read,
      transaction: (callback) =>
        db.transaction((tx) =>
          callback({ query: run(tx as unknown as PGlite) }),
        ),
    },
    source,
  ).write(
    StateSyncSchema.parse({
      block_hash: hash(block),
      block_time: at(block),
      chunk: { index: 0, count: 1 },
      range: whole,
      ...body,
    }),
  );
}
const subnets = (block: number, ...rows: unknown[]) =>
  write({ family: "subnets", block_number: block, rows });
const walk = (block: number, rows: unknown[], completeFrom = 0) =>
  write({
    family: "subnet-history",
    block_number: block,
    complete_from: completeFrom,
    exact_from: completeFrom,
    subnets: rows,
    identities: [],
    block_times: [],
  });

/** Every row: netuid, its range, its registration and the chain's value. */
const rows = async () =>
  (
    await source.query<Record<string, string | number | null>>(
      "SELECT netuid, valid_from::integer AS f, valid_to::integer AS t, " +
        "registered_at_block::integer AS r, chain_registered_at::integer AS c " +
        "FROM state.subnets ORDER BY netuid, valid_from",
    )
  ).map((row) => [row.netuid, row.f, row.t, row.r, row.c]);
/** The lifecycle read, oldest first. */
const lifecycle = async (netuid: number) =>
  (await reads().lifecycle(netuid, page))!
    .map((entry) => [entry.event, entry.block_number])
    .reverse();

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
  ])
    await migrate(name);
  await db.exec(
    "INSERT INTO chain.event_kinds (pallet, name) VALUES " +
      "('SubtensorModule', 'NetworkAdded'), ('SubtensorModule', 'NetworkRemoved'); " +
      "SET search_path TO state, chain;",
  );
});

describe("a live pass", () => {
  beforeEach(() => migrate(REWRITES));

  test("a rewritten value starts no registration, even one the chain has not reached", async () => {
    await covered(0, 1000);
    await subnets(100, subnet(1, 50));
    // An upgrade writes the block it ran at, and a later one a future block.
    // Another subnet registered beside the first is no evidence for it.
    await event(200, "NetworkAdded", [2, 0]);
    await subnets(200, subnet(1, 200, 9), subnet(2, 200));
    await subnets(300, subnet(1, 5000, 9), subnet(2, 200));
    await subnets(400, subnet(1, 5000, 9), subnet(2, 200));
    // The next owner change keeps both blocks.
    await subnets(500, subnet(1, 5000, 8), subnet(2, 200));
    // An upgrade can put the first value back.
    await subnets(600, subnet(1, 50, 8), subnet(2, 200));
    assert.deepEqual(await rows(), [
      [1, 100, 200, 50, null],
      [1, 200, 300, 50, 200],
      [1, 300, 500, 50, 5000],
      [1, 500, 600, 50, 5000],
      [1, 600, null, 50, null],
      [2, 200, null, 200, null],
    ]);
    assert.deepEqual(await lifecycle(1), [["registered", 50]]);
    const entries = timelineEntries((await reads().timeline!(1))!);
    assert.deepEqual(
      entries.map((entry) => [
        entry.kind,
        entry.block_number,
        entry.registered_at_block,
        entry.cause,
      ]),
      [
        ["registered", 50, 50, null],
        ["owner_changed", 200, 50, "unmatched"],
        ["owner_changed", 500, 50, "unmatched"],
      ],
    );
  });

  test("an announced value is a registration, its netuid bare or wrapped", async () => {
    await covered(0, 1000);
    await subnets(100, subnet(1, 50), subnet(2, 60));
    await event(200, "NetworkAdded", [1, 0]);
    await event(200, "NetworkAdded", [[2], 1], 1);
    // An event without arguments names no subnet.
    await event(200, "NetworkAdded", null, 2);
    await subnets(200, subnet(1, 200), subnet(2, 200));
    assert.deepEqual(await rows(), [
      [1, 100, 200, 50, null],
      [1, 200, null, 200, null],
      [2, 100, 200, 60, null],
      [2, 200, null, 200, null],
    ]);
    assert.deepEqual(await lifecycle(1), [
      ["registered", 50],
      ["deregistered", 200],
      ["registered", 200],
    ]);
  });

  test("a new value waits for its block's events, and nothing is written until then", async () => {
    await covered(0, 150);
    await subnets(100, subnet(1, 50));
    const held = await rows();
    await assert.rejects(
      subnets(200, subnet(1, 200)),
      /STATE_SYNC_BUSY: the chain core does not hold the events of blocks 200 to 200 yet/,
    );
    assert.deepEqual(await rows(), held);
    await event(200, "NetworkAdded", [1, 0]);
    await covered(0, 200);
    await subnets(200, subnet(1, 200));
    assert.deepEqual((await rows()).at(-1), [1, 200, null, 200, null]);
  });

  test("a pass that raced another is posted again rather than guessed at", async () => {
    await covered(0, 1000);
    await subnets(100, subnet(1, 50));
    // What the pass read before its transaction is already behind.
    await assert.rejects(
      write(
        { family: "subnets", block_number: 200, rows: [subnet(1, 200)] },
        { query: async <T>() => [] as T[] },
      ),
      /STATE_SYNC_BUSY: another pass wrote the subnets/,
    );
    assert.deepEqual(await rows(), [[1, 100, null, 50, null]]);
  });

  test("a subnet that left is removed without an event, and is new when it is back", async () => {
    // No events are held at all: neither step needs one.
    await subnets(100, subnet(1, 50), subnet(2, 60));
    await subnets(200);
    await subnets(300, subnet(1, 300), subnet(2, 60));
    assert.deepEqual(await rows(), [
      [1, 100, 200, 50, null],
      [1, 300, null, 300, null],
      [2, 100, 200, 60, null],
      // The value names a block of the registration that ended.
      [2, 300, null, 300, 60],
    ]);
    assert.deepEqual(await lifecycle(2), [
      ["registered", 60],
      ["deregistered", 200],
      ["registered", 300],
    ]);
  });

  test("a row an older image wrote joins its registration again", async () => {
    await covered(0, 1000);
    await subnets(100, subnet(1, 50));
    await subnets(200, subnet(1, 5000));
    await db.exec(
      "UPDATE state.subnets SET valid_to = 300 WHERE valid_to IS NULL; " +
        "INSERT INTO state.subnets (netuid, valid_from, registered_at_block, owner_hotkey, owner_coldkey) " +
        "SELECT netuid, 300, 5000, owner_hotkey, owner_coldkey FROM state.subnets WHERE valid_to = 300",
    );
    assert.equal((await lifecycle(1)).length, 3);
    await subnets(400, subnet(1, 5000));
    assert.deepEqual((await rows()).at(-1), [1, 300, null, 50, 5000]);
    assert.deepEqual(await lifecycle(1), [["registered", 50]]);
  });

  test("the registry built at a rewritten value stays current, and a real re-registration does not", async () => {
    await covered(0, 2_000_000);
    await subnets(100, subnet(1, 50), subnet(7, 60));
    await event(1_600_000, "NetworkAdded", [7, 0]);
    // Subnet 1's value is rewritten; subnet 7 is registered again.
    await subnets(1_600_000, subnet(1, 1_497_824), subnet(7, 1_600_000));
    const store = reads();
    assert.deepEqual(
      (await store.registry!())!.subnets.map((row) => [
        row.netuid,
        row.registered_at_block,
      ]),
      [
        [1, 1_497_824],
        [7, 1_600_000],
      ],
    );
    const built = (netuid: number, registered: number) => ({
      netuid,
      block: 1_500_000,
      registered_at_block: registered,
      name: `Built ${netuid}`,
      status: "active",
    });
    const list = {
      ok: true as const,
      data: { subnets: [built(1, 1_497_824), built(7, 60)] },
      source: "r2" as const,
      storage_tier: "r2",
    };
    const serve = async (path: string, data: unknown) =>
      withRegistryState(
        { SUBNET_STATE_STORE: store },
        path,
        { ...list, data },
        async () => list,
      );
    const served = await serve("/metagraph/subnets.json", list.data);
    assert.ok(served.ok);
    assert.deepEqual(
      (served.data as { subnets: Record<string, unknown>[] }).subnets.map(
        (row) => [row.netuid, row.name, row.registry_status],
      ),
      [
        [1, "Built 1", "current"],
        [7, "Subnet 7", "replaced"],
      ],
    );
    // The documents of the first are served, and the second's withheld.
    assert.equal((await serve("/metagraph/profiles/1.json", {})).ok, true);
    assert.equal((await serve("/metagraph/profiles/7.json", {})).ok, false);
    // One opening each: the rewrite opened nothing.
    assert.deepEqual(
      (await store.openings!(1))!.map((opening) => opening.registered_at_block),
      [50],
    );
  });

  test("the daily rank reads the chain's value", async () => {
    await covered(0, 20_000);
    await subnets(100, subnet(1, 50));
    await subnets(200, subnet(1, 150));
    await header(7199);
    await header(7200);
    await db.exec(
      "CREATE SCHEMA app; CREATE TABLE app.subnet_deregistration_daily (snapshot_date text)",
    );
    const close = await reads().missingDeregistrationClose!(
      "2026-12-01",
      "2026-12-02",
    );
    assert.deepEqual(close?.registrations, new Map([[1, 150]]));
  });
});

describe("the history walk", () => {
  beforeEach(() => migrate(REWRITES));

  test("keeps one registration over a rewrite and gives the live rows the same one", async () => {
    await covered(0, 3000);
    await event(700, "NetworkAdded", [3, 0]);
    // Before the walk the live lane knows only the value it reads.
    await subnets(1000, subnet(0, 0), subnet(1, 900), subnet(3, 700));
    await subnets(1100, subnet(0, 0), subnet(1, 900, 7), subnet(3, 700));
    const history = [
      { ...subnet(0, 0), ...span(40, null) },
      // The chain held no value for it until the upgrade wrote one.
      { ...subnet(1, 0), ...span(30, 500) },
      { ...subnet(1, 500, 8), ...span(500, 900) },
      { ...subnet(1, 900, 8), ...span(900, null) },
      { ...subnet(3, 600), ...span(600, 700) },
      { ...subnet(3, 700), ...span(700, null) },
    ];
    await walk(2000, history);
    const settled = [
      [0, 40, 1000, 40, 0],
      [0, 1000, null, 40, 0],
      [1, 30, 500, 30, 0],
      [1, 500, 900, 30, 500],
      [1, 900, 1000, 30, 900],
      [1, 1000, 1100, 30, 900],
      [1, 1100, null, 30, 900],
      [3, 600, 700, 600, null],
      [3, 700, 1000, 700, null],
      [3, 1000, null, 700, null],
    ];
    assert.deepEqual(await rows(), settled);
    assert.deepEqual(await lifecycle(1), [["registered", 30]]);
    // A later walk lands the same rows.
    await walk(2100, history);
    assert.deepEqual(await rows(), settled);
    // The live lane goes on from them.
    await subnets(2200, subnet(0, 0), subnet(1, 900, 7), subnet(3, 700));
    assert.deepEqual(await rows(), settled);
  });

  test("a subnet that left and came back under no value has two registrations", async () => {
    // Subnet 11's own blocks, before the chain kept a registration block.
    await covered(0, 3_000_000);
    await subnets(1_900_000, subnet(11, 1_404_224));
    await walk(2_000_000, [
      { ...subnet(11, 0), ...span(518_104, 518_144) },
      { ...subnet(11, 0), ...span(518_355, 1_404_225) },
      { ...subnet(11, 1_404_224), ...span(1_404_225, null) },
    ]);
    assert.deepEqual(await rows(), [
      [11, 518_104, 518_144, 518_104, 0],
      [11, 518_355, 1_404_225, 518_355, 0],
      [11, 1_404_225, 1_900_000, 518_355, 1_404_224],
      [11, 1_900_000, null, 518_355, 1_404_224],
    ]);
  });

  test("a subnet held from the walk's first block keeps the value it had", async () => {
    await subnets(1000, subnet(1, 50));
    await walk(
      2000,
      [
        { ...subnet(1, 50), ...span(100, null) },
        { ...subnet(2, 0), ...span(150, 300) },
      ],
      100,
    );
    assert.deepEqual(await rows(), [
      [1, 100, 1000, 50, null],
      [1, 1000, null, 50, null],
      [2, 150, 300, 150, 0],
    ]);
  });

  test("reads the events of many registrations", async () => {
    const blocks = Array.from({ length: 40 }, (_, i) => 100 + i);
    for (const block of blocks) await event(block, "NetworkAdded", [1, 0]);
    await covered(0, 3000);
    await subnets(1000, subnet(1, 139));
    await walk(
      2000,
      blocks.map((block) => ({
        ...subnet(1, block),
        ...span(block, block === 139 ? null : block + 1),
      })),
    );
    const held = await rows();
    assert.equal(held.length, 41);
    assert.ok(held.every((row) => row[4] === null));
    assert.equal((await lifecycle(1)).length, 79);
  });
});

describe("migration 0148", () => {
  const FORWARD = 9_000_000;
  /** The rows as they were stored: [netuid, from, to, registered, owner]. */
  const STORED: [number, number, number | null, number, number][] = [
    [0, 1_404_225, FORWARD, 0, 1],
    [0, FORWARD, null, 0, 1],
    [1, 172_898, 1_404_225, 0, 1],
    [1, 1_404_225, 2_000_000, 1_404_225, 2],
    [1, 2_000_000, FORWARD, 1_497_824, 3],
    [1, FORWARD, null, 1_497_824, 4],
    [3, 0, 1_455_499, 0, 1],
    [3, 1_455_663, null, 1_455_663, 5],
    // Removed at 518,144 and added again 211 blocks later.
    [11, 518_104, 518_144, 0, 1],
    [11, 518_355, 1_404_225, 0, 1],
    [11, 1_404_225, 2_138_768, 1_404_224, 2],
    [11, 2_138_768, null, 2_138_768, 6],
    [21, 806_187, 1_404_225, 0, 1],
    [21, 1_647_799, null, 1_647_799, 7],
    // Not one of the five: its rows never change.
    [64, 0, 3_000_000, 0, 8],
  ];
  const all = () =>
    source.query(
      "SELECT netuid, valid_from::text, valid_to::text, encode(owner_hotkey, 'hex') AS hotkey, " +
        "encode(owner_coldkey, 'hex') AS coldkey, token_symbol FROM state.subnets ORDER BY netuid, valid_from",
    );
  const seed = async () => {
    for (const [netuid, from, to, registered, owner] of STORED)
      await db.query(
        "INSERT INTO state.subnets (netuid, valid_from, valid_to, registered_at_block, " +
          "owner_hotkey, owner_coldkey, token_symbol) VALUES ($1, $2, $3, $4, " +
          "decode($5, 'hex'), decode($6, 'hex'), 'α')",
        [
          netuid,
          from,
          to,
          registered,
          key(owner).slice(2),
          key(owner + 100).slice(2),
        ],
      );
    for (const [netuid, block] of [
      [1, 172_898],
      [11, 518_104],
      [11, 518_355],
      [21, 806_187],
      [3, 1_455_663],
      [11, 2_138_768],
      [21, 1_647_799],
    ])
      await event(block!, "NetworkAdded", [[netuid], 1]);
    await event(518_144, "NetworkRemoved", [11]);
    await event(3_000_000, "NetworkRemoved", [[64]]);
    await covered(0, FORWARD);
    await db.query(
      "INSERT INTO state.observations (family, block_number, observed_at) " +
        "VALUES ('subnets', $1, now())",
      [FORWARD],
    );
  };
  const apply = (onNotice?: (message: string) => void) =>
    db.transaction((tx) =>
      tx.exec(
        readFileSync(
          new URL(`../migrations/postgres/${REWRITES}`, import.meta.url),
          "utf8",
        ),
        { onNotice: (notice) => onNotice?.(notice.message ?? "") },
      ),
    );

  const corrected = [
    [0, 1_404_225, FORWARD, 1_404_225, 0],
    [0, FORWARD, null, 1_404_225, 0],
    [1, 172_898, 1_404_225, 172_898, 0],
    [1, 1_404_225, 2_000_000, 172_898, 1_404_225],
    [1, 2_000_000, FORWARD, 172_898, 1_497_824],
    [1, FORWARD, null, 172_898, 1_497_824],
    [3, 0, 1_455_499, 0, null],
    [3, 1_455_663, null, 1_455_663, null],
    [11, 518_104, 518_144, 518_104, 0],
    [11, 518_355, 1_404_225, 518_355, 0],
    [11, 1_404_225, 2_138_768, 518_355, 1_404_224],
    [11, 2_138_768, null, 2_138_768, null],
    [21, 806_187, 1_404_225, 806_187, 0],
    [21, 1_647_799, null, 1_647_799, null],
    [64, 0, 3_000_000, 0, null],
  ];

  test("corrects the five netuids once, and names what it leaves alone", async () => {
    await seed();
    const before = await all();
    const notices: string[] = [];
    await apply((message) => void notices.push(message));
    // Owners, tokens and ranges are as they were.
    assert.deepEqual(await all(), before);
    assert.deepEqual(await rows(), corrected);
    assert.deepEqual(notices, [
      "subnet 21: no NetworkRemoved event at block 1404225; left as it is",
      "subnet 3: no NetworkRemoved event at block 1455499; left as it is",
    ]);
    // The correction alone, run again, changes nothing.
    const sql = readFileSync(
      new URL(`../migrations/postgres/${REWRITES}`, import.meta.url),
      "utf8",
    );
    await db.exec(sql.slice(sql.indexOf("INSERT INTO state.subnets")));
    assert.deepEqual(await rows(), corrected);
    assert.deepEqual(await lifecycle(1), [["registered", 172_898]]);
    assert.deepEqual(await lifecycle(11), [
      ["registered", 518_104],
      ["deregistered", 518_144],
      ["registered", 518_355],
      ["deregistered", 2_138_768],
      ["registered", 2_138_768],
    ]);
  });

  test("a row of subnet 11 across the blocks it was gone becomes two", async () => {
    await seed();
    const before = await all();
    await db.exec(
      "DELETE FROM state.subnets WHERE netuid = 11 AND valid_from = 518355; " +
        "UPDATE state.subnets SET valid_to = 1404225 WHERE netuid = 11 AND valid_from = 518104",
    );
    await apply();
    assert.deepEqual(await rows(), corrected);
    assert.deepEqual(await all(), before);
  });

  test("changes nothing where the first registrations are not where the events put them", async () => {
    await seed();
    await db.exec(
      "UPDATE state.subnets SET valid_from = 172900 WHERE netuid = 1 AND valid_from = 172898",
    );
    await assert.rejects(
      apply(),
      /first held at \{1404225,172900,0,518104,806187\}, not where they began; nothing is changed/,
    );
    await db.exec(
      "UPDATE state.subnets SET valid_from = 172898 WHERE netuid = 1 AND valid_from = 172900; " +
        "UPDATE state.subnets SET valid_from = 518300 WHERE netuid = 11 AND valid_from = 518355",
    );
    await assert.rejects(
      apply(),
      /subnet 11 fit neither one registration nor two around block 518144; nothing is changed/,
    );
    await db.exec(
      "UPDATE state.subnets SET valid_from = 518355 WHERE netuid = 11 AND valid_from = 518300; " +
        "DELETE FROM chain.events WHERE block_number = 518144",
    );
    await assert.rejects(
      apply(),
      /subnet 11 has no NetworkRemoved event at block 518144; nothing is changed/,
    );
  });

  test("changes nothing where the rows or the events are not whole, or name a rewrite", async () => {
    await seed();
    const { rows: held } = await db.query<{ row: string }>(
      "DELETE FROM state.subnets WHERE netuid = 21 AND registered_at_block = 0 RETURNING subnets::text AS row",
    );
    await assert.rejects(
      apply(),
      /holds 3 of the 3 rewritten registrations and 4 of the 5 first ones; nothing is changed/,
    );
    await db.query("INSERT INTO state.subnets SELECT ($1::state.subnets).*", [
      held[0]!.row,
    ]);
    await covered(2, FORWARD);
    await assert.rejects(apply(), /not hold every event from the first block/);
    await covered(0, 1_455_662);
    await assert.rejects(apply(), /not hold every event from the first block/);
    await covered(0, FORWARD);
    await event(1_497_824, "NetworkAdded", [1, 0]);
    await assert.rejects(
      apply(),
      /subnet 1 has a NetworkAdded event at block 1497824; nothing is changed/,
    );
    assert.deepEqual(
      await source.query(
        "SELECT column_name FROM information_schema.columns WHERE table_schema = 'state' " +
          "AND table_name = 'subnets' AND column_name = 'chain_registered_at'",
      ),
      [],
    );
  });
});
