// The census families of the state-sync writer (src/db/state-sync-census.ts)
// against a real PostgreSQL engine (PGlite) holding migrations 0060, 0061,
// 0070 and 0073, and their contract (schemas-src/state-sync.ts).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { beforeEach, describe, test } from "vitest";
import { StateSyncSchema } from "../schemas-src/state-sync.ts";
import { createPgStateSyncStore } from "../src/db/state-sync.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";
import type { StateSyncStore } from "../src/state-sync-store.ts";

const k = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
const T0 = Date.UTC(2026, 11, 1, 12, 0, 0);
const read = (block: number) => ({
  block_number: block,
  block_hash: `0x${"ab".repeat(32)}`,
  block_time: T0 + block * 12_000,
  chunk: { index: 0, count: 1 },
});
const whole = { from: null, to: null };

describe("the census contract", () => {
  test("every new family's minimal body parses and a contradiction is refused", () => {
    for (const body of [
      { family: "subnet-values", ...read(1), range: whole, subnets: [] },
      { family: "chain-values", ...read(1), values: {} },
      { family: "subnet-accounts", ...read(1), range: whole, subnets: [] },
      { family: "account-subnets", ...read(1), range: whole, subnets: [] },
      {
        family: "stake-locks",
        ...read(1),
        locks: [],
        hotkey_locks: [],
        decaying: [],
      },
      { family: "weights", ...read(1), rows: [] },
      { family: "bonds", ...read(1), subnets: [] },
      { family: "axon-extras", ...read(1), prometheus: [], certificates: [] },
      {
        family: "weight-commits",
        ...read(1),
        hash_commits: [],
        epoch_commits: [],
      },
      { family: "childkey-thresholds", ...read(1), parents: [] },
      { family: "hotkey-owners", ...read(1), range: whole, rows: [] },
    ])
      assert.equal(StateSyncSchema.safeParse(body).success, true, body.family);
    for (const body of [
      {
        family: "subnet-accounts",
        ...read(1),
        range: whole,
        subnets: [
          {
            netuid: 1,
            epoch_block: 1,
            items: [
              {
                name: "voting_power",
                kind: "u64",
                accounts: [k(1)],
                values: [],
              },
            ],
          },
        ],
      },
      {
        family: "subnet-accounts",
        ...read(1),
        range: whole,
        subnets: [
          {
            netuid: 1,
            epoch_block: 1,
            items: [
              {
                name: "is_network_member",
                kind: "bool",
                accounts: [k(1)],
                values: ["2"],
              },
            ],
          },
        ],
      },
      {
        family: "weights",
        ...read(1),
        rows: [{ netuid_index: 1, uid: 0, targets: [1], weights: [] }],
      },
      {
        family: "bonds",
        ...read(1),
        subnets: [
          {
            netuid_index: 1,
            epoch_block: 1,
            uids: [0],
            targets: [],
            bonds: [1],
          },
        ],
      },
      {
        family: "childkey-thresholds",
        ...read(1),
        parents: [{ parent: k(1), pending_check: false, suspended: false }],
      },
      { family: "chain-values", ...read(1), values: { "Not Snake": 1 } },
    ])
      assert.equal(StateSyncSchema.safeParse(body).success, false, body.family);
  });
});

describe("the census writer lands passes in the state schema", () => {
  let db: PGlite;
  let store: StateSyncStore;
  const run =
    (runner: PGlite | { query: PGlite["query"] }) =>
    async <T>(text: string, values: unknown[] = []) =>
      (await runner.query(toPositionalPlaceholders(text), values)).rows as T[];
  const sql = <T = Record<string, unknown>>(text: string) => run(db)<T>(text);
  const migration = (name: string) =>
    readFileSync(
      new URL(`../migrations/postgres/${name}`, import.meta.url),
      "utf8",
    );

  beforeEach(async () => {
    db = new PGlite();
    for (const name of [
      "0060_subnet_emission_state.sql",
      "0061_subnet_commitments.sql",
      "0070_state_subnets_and_stake.sql",
      "0073_state_chain_census.sql",
      "0089_state_param_scopes.sql",
    ])
      await db.exec(migration(name));
    await db.exec("SET search_path TO state");
    store = createPgStateSyncStore(
      {
        read: { query: run(db) },
        transaction: (callback) =>
          db.transaction((tx) =>
            callback({ query: run(tx as unknown as PGlite) }),
          ),
      },
      { query: async <T>() => [] as T[] },
    );
  });
  const write = (body: unknown) => store.write(StateSyncSchema.parse(body));

  test("the per-subnet record moves on change and keeps one row an epoch", async () => {
    const body = (
      block: number,
      epoch: number,
      tao: string,
      netuids = [1, 2],
    ) => ({
      family: "subnet-values",
      ...read(block),
      range: whole,
      subnets: netuids.map((netuid) => ({
        netuid,
        epoch_block: epoch,
        values: {
          subnet_tao: tao,
          mechanism_emission_split: [65535],
          recycle_or_burn: "Burn",
        },
      })),
    });
    const first = await write(body(100, 90, "1"));
    assert.deepEqual([first.opened, first.written], [2, 2]);
    const same = await write(body(110, 90, "1"));
    assert.deepEqual(
      [same.opened, same.written],
      [0, 0],
      "nothing changed, same epoch",
    );
    const moved = await write(
      body(120, 90, "340282366920938463463374607431768211455", [1]),
    );
    assert.deepEqual([moved.opened, moved.closed, moved.written], [1, 1, 0]);
    assert.deepEqual(
      await sql(
        `SELECT netuid, block_number::text AS b, "values"->>'subnet_tao' AS tao FROM subnet_values_current`,
      ),
      [{ netuid: 1, b: "120", tao: "340282366920938463463374607431768211455" }],
    );
    await assert.rejects(
      write(body(130, 131, "1")),
      /subnet 1 epoch is after its block/,
    );
  });

  test("the chain-wide record keeps a row only when it changed", async () => {
    const body = (block: number, values: object) => ({
      family: "chain-values",
      ...read(block),
      values,
    });
    assert.equal(
      (await write(body(100, { tao_usd_price: { price: "1" } }))).written,
      1,
    );
    assert.equal(
      (await write(body(110, { tao_usd_price: { price: "1" } }))).written,
      0,
    );
    assert.equal(
      (await write(body(120, { tao_usd_price: { price: "2" } }))).written,
      1,
    );
    assert.deepEqual(
      await sql("SELECT block_number::text AS b FROM chain_values ORDER BY 1"),
      [{ b: "100" }, { b: "120" }],
    );
  });

  test("per-(subnet, account) items land per epoch, sorted, named in the dimension", async () => {
    const body = (family: string, block: number, epoch: number) => ({
      family,
      ...read(block),
      range: whole,
      subnets: [
        {
          netuid: 3,
          epoch_block: epoch,
          items: [
            {
              name: "alpha_dividends_per_subnet",
              kind: "alpha",
              accounts: [k(9), k(2)],
              values: ["90", "20"],
            },
            {
              name: "is_network_member",
              kind: "bool",
              accounts: [k(2)],
              values: ["1"],
            },
          ],
        },
      ],
    });
    assert.equal((await write(body("subnet-accounts", 100, 90))).written, 2);
    assert.equal((await write(body("subnet-accounts", 110, 90))).written, 0);
    assert.equal((await write(body("account-subnets", 500, 450))).written, 2);
    assert.deepEqual(
      await sql(
        `SELECT h.name, h.kind, e.block_number::text AS b, e."values"::text[] AS v, ` +
          "right(encode(e.accounts[1], 'hex'), 1) AS first FROM subnet_account_epochs e " +
          "JOIN hyperparams h ON h.id = e.item WHERE e.block_number = 100 ORDER BY h.name",
      ),
      [
        {
          name: "alpha_dividends_per_subnet",
          kind: "alpha",
          b: "100",
          v: ["20", "90"],
          first: "2",
        },
        {
          name: "is_network_member",
          kind: "bool",
          b: "100",
          v: ["1"],
          first: "2",
        },
      ],
    );
    await assert.rejects(
      write(body("subnet-accounts", 700, 701)),
      /subnet 3 epoch is after its block/,
    );
    const twice = body("subnet-accounts", 600, 590);
    twice.subnets[0].items[0].accounts = [k(2), k(2)];
    await assert.rejects(
      write(twice),
      /alpha_dividends_per_subnet holds 0x0+2 twice/,
    );
    const repeated = body("subnet-accounts", 600, 590);
    repeated.subnets[0].items[1].name = "alpha_dividends_per_subnet";
    repeated.subnets[0].items[1].kind = "alpha";
    await assert.rejects(
      write(repeated),
      /names alpha_dividends_per_subnet twice/,
    );
  });

  test("locks, weights, prometheus, certificates, commits, thresholds and owners are ranges", async () => {
    const lock = {
      locked_mass: "5",
      conviction: "18446744073709551616",
      last_update: 7,
    };
    await write({
      family: "stake-locks",
      ...read(100),
      locks: [{ coldkey: k(1), netuid: 2, hotkey: k(3), ...lock }],
      hotkey_locks: [{ netuid: 2, hotkey: k(3), decaying: true, ...lock }],
      decaying: [{ coldkey: k(1), netuid: 2, decaying: false }],
    });
    const relocked = await write({
      family: "stake-locks",
      ...read(200),
      locks: [
        { coldkey: k(1), netuid: 2, hotkey: k(3), ...lock, locked_mass: "6" },
      ],
      hotkey_locks: [],
      decaying: [{ coldkey: k(1), netuid: 2, decaying: false }],
    });
    assert.deepEqual([relocked.opened, relocked.closed], [1, 2]);
    await write({
      family: "weights",
      ...read(100),
      rows: [{ netuid_index: 1, uid: 0, targets: [0, 5], weights: [65535, 1] }],
    });
    const reweighted = await write({
      family: "weights",
      ...read(200),
      rows: [{ netuid_index: 1, uid: 0, targets: [0, 5], weights: [65535, 2] }],
    });
    assert.deepEqual([reweighted.opened, reweighted.closed], [1, 1]);
    await write({
      family: "axon-extras",
      ...read(100),
      prometheus: [
        {
          netuid: 1,
          hotkey: k(4),
          ip: "10.0.0.2",
          ip_type: 4,
          port: 9090,
          version: 1,
          block: 50,
        },
      ],
      certificates: [
        { netuid: 1, hotkey: k(4), algorithm: 1, public_key: "0xabcd" },
      ],
    });
    await write({
      family: "weight-commits",
      ...read(100),
      hash_commits: [
        { netuid_index: 1, hotkey: k(4), commits: [["0x01", "5", "6", "7"]] },
      ],
      epoch_commits: [
        {
          netuid_index: 1,
          epoch: 12,
          item: "timelocked",
          commits: [[k(4), "1", "0x00", "9"]],
        },
      ],
    });
    await write({
      family: "childkey-thresholds",
      ...read(100),
      parents: [{ parent: k(5), pending_check: true, suspended: false }],
    });
    await write({
      family: "hotkey-owners",
      ...read(100),
      range: whole,
      rows: [{ hotkey: k(4), coldkey: k(1) }],
    });
    const moved = await write({
      family: "hotkey-owners",
      ...read(200),
      range: { from: k(4), to: k(4) },
      rows: [{ hotkey: k(4), coldkey: k(2) }],
    });
    assert.deepEqual([moved.opened, moved.closed], [1, 1]);
    assert.deepEqual(
      await sql(
        "SELECT (SELECT locked_mass::text FROM stake_locks WHERE valid_to IS NULL) AS mass, " +
          "(SELECT conviction::text FROM stake_locks WHERE valid_to IS NULL) AS conviction, " +
          "(SELECT count(*)::integer FROM hotkey_locks WHERE valid_to IS NULL) AS hotkey_locks, " +
          "(SELECT decaying FROM decaying_locks WHERE valid_to IS NULL) AS decaying, " +
          "(SELECT weights FROM weights WHERE valid_to IS NULL) AS weights, " +
          "(SELECT host(ip) FROM prometheus) AS prometheus, " +
          "(SELECT encode(public_key, 'hex') FROM neuron_certificates) AS public_key, " +
          "(SELECT commits->0->>3 FROM weight_commits) AS commit, " +
          "(SELECT item FROM epoch_weight_commits) AS epoch_item, " +
          "(SELECT pending_check FROM childkey_thresholds) AS pending, " +
          "(SELECT right(encode(coldkey, 'hex'), 1) FROM hotkey_owners WHERE valid_to IS NULL) AS owner",
      ),
      [
        {
          mass: "6",
          conviction: "18446744073709551616",
          hotkey_locks: 0,
          decaying: false,
          weights: [65535, 2],
          prometheus: "10.0.0.2",
          public_key: "abcd",
          commit: "7",
          epoch_item: "timelocked",
          pending: true,
          owner: "2",
        },
      ],
    );
  });

  test("bonds keep one row a storage index and epoch", async () => {
    const body = (block: number, epoch: number) => ({
      family: "bonds",
      ...read(block),
      subnets: [
        {
          netuid_index: 4097,
          epoch_block: epoch,
          uids: [0, 0, 3],
          targets: [1, 2, 1],
          bonds: [9, 8, 7],
        },
      ],
    });
    assert.equal((await write(body(100, 90))).written, 1);
    assert.equal((await write(body(110, 90))).written, 0);
    await assert.rejects(
      write(body(120, 121)),
      /index 4097 epoch is after its block/,
    );
    assert.deepEqual(
      await sql("SELECT netuid_index, uids, bonds FROM bond_epochs"),
      [{ netuid_index: 4097, uids: [0, 0, 3], bonds: [9, 8, 7] }],
    );
  });

  test("a repeated key in any census list is refused", async () => {
    const lock = { locked_mass: "5", conviction: "1", last_update: 7 };
    for (const [body, error] of [
      [
        {
          family: "stake-locks",
          ...read(1),
          locks: [
            { coldkey: k(1), netuid: 2, hotkey: k(3), ...lock },
            { coldkey: k(1), netuid: 2, hotkey: k(3), ...lock },
          ],
          hotkey_locks: [],
          decaying: [],
        },
        /stake-locks locks names/,
      ],
      [
        {
          family: "stake-locks",
          ...read(1),
          locks: [],
          hotkey_locks: [
            { netuid: 2, hotkey: k(3), decaying: true, ...lock },
            { netuid: 2, hotkey: k(3), decaying: true, ...lock },
          ],
          decaying: [],
        },
        /stake-locks hotkey locks names/,
      ],
      [
        {
          family: "stake-locks",
          ...read(1),
          locks: [],
          hotkey_locks: [],
          decaying: [
            { coldkey: k(1), netuid: 2, decaying: true },
            { coldkey: k(1), netuid: 2, decaying: false },
          ],
        },
        /stake-locks decaying names/,
      ],
      [
        {
          family: "weights",
          ...read(1),
          rows: [
            { netuid_index: 1, uid: 0, targets: [], weights: [] },
            { netuid_index: 1, uid: 0, targets: [], weights: [] },
          ],
        },
        /weights names 1:0 twice/,
      ],
      [
        {
          family: "bonds",
          ...read(1),
          subnets: [
            {
              netuid_index: 1,
              epoch_block: 1,
              uids: [],
              targets: [],
              bonds: [],
            },
            {
              netuid_index: 1,
              epoch_block: 1,
              uids: [],
              targets: [],
              bonds: [],
            },
          ],
        },
        /bonds names 1 twice/,
      ],
      [
        {
          family: "axon-extras",
          ...read(1),
          prometheus: [],
          certificates: [
            { netuid: 1, hotkey: k(1), algorithm: 1, public_key: "0x" },
            { netuid: 1, hotkey: k(1), algorithm: 1, public_key: "0x" },
          ],
        },
        /axon-extras certificates names/,
      ],
      [
        {
          family: "axon-extras",
          ...read(1),
          prometheus: [
            {
              netuid: 1,
              hotkey: k(1),
              ip: "::1",
              ip_type: 6,
              port: 1,
              version: 1,
              block: 1,
            },
            {
              netuid: 1,
              hotkey: k(1),
              ip: "::1",
              ip_type: 6,
              port: 1,
              version: 1,
              block: 1,
            },
          ],
          certificates: [],
        },
        /axon-extras prometheus names/,
      ],
      [
        {
          family: "weight-commits",
          ...read(1),
          hash_commits: [
            { netuid_index: 1, hotkey: k(1), commits: [] },
            { netuid_index: 1, hotkey: k(1), commits: [] },
          ],
          epoch_commits: [],
        },
        /weight-commits hash commits names/,
      ],
      [
        {
          family: "weight-commits",
          ...read(1),
          hash_commits: [],
          epoch_commits: [
            { netuid_index: 1, epoch: 1, item: "crv3", commits: [] },
            { netuid_index: 1, epoch: 1, item: "crv3", commits: [] },
          ],
        },
        /weight-commits epoch commits names/,
      ],
      [
        {
          family: "childkey-thresholds",
          ...read(1),
          parents: [
            { parent: k(1), pending_check: true, suspended: true },
            { parent: k(1), pending_check: true, suspended: false },
          ],
        },
        /childkey-thresholds names/,
      ],
      [
        {
          family: "hotkey-owners",
          ...read(1),
          range: { from: k(2), to: null },
          rows: [{ hotkey: k(1), coldkey: k(1) }],
        },
        /hotkey-owners row 0 is outside its range/,
      ],
      [
        {
          family: "subnet-values",
          ...read(1),
          range: { from: 5, to: null },
          subnets: [{ netuid: 1, epoch_block: 1, values: {} }],
        },
        /subnet-values row 0 is outside its range/,
      ],
    ] as const)
      await assert.rejects(write(body), error);
  });
});
