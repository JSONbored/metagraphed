// The storage families of the state-sync writer (src/db/state-sync-storage.ts)
// against a real PostgreSQL engine (PGlite) holding migrations 0060, 0061,
// 0070, 0073, 0074 and 0077, and their contract (schemas-src/state-sync.ts).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { beforeEach, describe, test } from "vitest";
import {
  GAMMA_DEPOSIT_SEED_BLOCK,
  StateSyncSchema,
} from "../schemas-src/state-sync.ts";
import { createStateAccountLendingStore } from "../src/db/state-account-lending.ts";
import { createStateAutostakeStore } from "../src/db/state-autostake.ts";
import { createPgStateSyncStore } from "../src/db/state-sync.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";
import { encodeAccountId32 } from "../src/ss58.ts";
import type { StateSyncStore } from "../src/state-sync-store.ts";

const k = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
const T0 = Date.UTC(2026, 11, 1, 12, 0, 0);
const read = (block: number, index = 0, count = 1) => ({
  block_number: block,
  block_hash: `0x${"ab".repeat(32)}`,
  block_time: T0 + block * 12_000,
  chunk: { index, count },
});
const whole = { from: null, to: null };

/** One storage-values chunk: an item's entries, keyed by their own bytes. */
const storage = (
  block: number,
  pallet: string,
  item: string,
  entries: object[],
  options: {
    range?: { from: string | null; to: string | null };
    total?: number;
    index?: number;
    count?: number;
  } = {},
) => ({
  family: "storage-values",
  ...read(block, options.index, options.count),
  pallet,
  item,
  total: options.total ?? entries.length,
  range: options.range ?? whole,
  entries,
});
const entry = (
  key: string,
  value: unknown,
  extra: { netuid?: number; accounts?: string[]; key_parts?: unknown[] } = {},
) => ({
  key,
  netuid: extra.netuid ?? null,
  accounts: extra.accounts ?? [],
  key_parts: extra.key_parts ?? [],
  value,
});
const info = (account: string, nonce: number, flags = "0") => ({
  account,
  nonce,
  consumers: 1,
  providers: 1,
  sufficients: 0,
  flags,
});

describe("the storage contract", () => {
  test("each new family's minimal body parses and a contradiction is refused", () => {
    for (const body of [
      storage(1, "Aura", "Authorities", []),
      storage(1, "Grandpa", "CurrentSetId", [entry("0x", "7")]),
      { family: "account-info", ...read(1), range: whole, rows: [] },
      {
        family: "account-info",
        ...read(1),
        range: whole,
        rows: [
          info(k(1), 4_294_967_295, "340282366920938463463374607431768211455"),
        ],
      },
    ])
      assert.equal(StateSyncSchema.safeParse(body).success, true, body.family);
    for (const [body, why] of [
      [storage(1, "aura", "Authorities", []), "a pallet is its runtime name"],
      [
        storage(1, "Aura", "Authorities", [], { total: -1 }),
        "total is a count",
      ],
      [
        storage(1, "Aura", "Authorities", [entry("0x", "1")], { total: 0 }),
        "total counts the chunk's entries",
      ],
      [
        storage(1, "Aura", "Authorities", [], {
          range: { from: "0x02", to: "0x02" },
        }),
        "an empty range",
      ],
      [storage(1, "Aura", "Authorities", [entry("0x0", "1")]), "half a byte"],
      [
        storage(1, "Aura", "Authorities", [entry("0xAB", "1")]),
        "uppercase hex",
      ],
      [
        storage(1, "Aura", "Authorities", [
          entry("0x01", "1", { accounts: ["0x01"] }),
        ]),
        "an account is 32 bytes",
      ],
      [
        {
          family: "account-info",
          ...read(1),
          range: whole,
          rows: [info(k(1), 4_294_967_296)],
        },
        "a nonce is a u32",
      ],
      [
        {
          family: "account-info",
          ...read(1),
          range: whole,
          rows: [info(k(1), 1, "340282366920938463463374607431768211456")],
        },
        "flags are a u128",
      ],
    ] as const)
      assert.equal(StateSyncSchema.safeParse(body).success, false, why);
  });
});

describe("the storage writer lands passes in the state schema", () => {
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
      "0074_market.sql",
      "0077_state_storage_values.sql",
      "0116_gamma_deposit_seed.sql",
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

  test("the walk and observation checks keep every family before them and admit the new ones", async () => {
    for (const family of [
      "storage_values",
      "account_info",
      "gamma_spent",
      "hotkey_owners",
      "subnet_emission_splits",
    ])
      await sql(
        `INSERT INTO observations (family, block_number, observed_at) VALUES ('${family}', 1, now())`,
      );
    for (const family of [
      "storage_values",
      "account_info",
      "weights",
      "subnets",
    ])
      await sql(
        "INSERT INTO walks (family, block_number, block_hash, chunks, started_at) " +
          `VALUES ('${family}', 1, decode(repeat('ab', 32), 'hex'), 1, now())`,
      );
    for (const [table, columns] of [
      [
        "observations",
        "family, block_number, observed_at) VALUES ('nothing', 1, now())",
      ],
      [
        "walks",
        "family, block_number, block_hash, chunks, started_at) " +
          "VALUES ('gamma_spent', 1, decode(repeat('ab', 32), 'hex'), 1, now())",
      ],
    ])
      await assert.rejects(
        sql(`INSERT INTO ${table} (${columns}`),
        /check constraint/,
      );
  });

  test("long authority suffixes keep their exact bytes and range boundaries", async () => {
    const prefix = "0x" + "ab".repeat(1331);
    const first = prefix + "00";
    const split = prefix + "01";
    const last = split + "fe".repeat(2048 - 1332);
    const oversized = last + "00";
    const chunk = (
      keys: string[],
      from: string | null,
      to: string | null,
      index: number,
    ) =>
      storage(
        101,
        "AdminUtils",
        "AuthorityAccount",
        keys.map((key) => entry(key, "authority")),
        { range: { from, to }, total: 3, index, count: 2 },
      );
    const a = chunk([first], null, split, 0);
    const b = chunk([split, last], split, null, 1);
    for (const bad of [
      chunk([oversized], null, null, 0),
      chunk([], oversized, null, 1),
      chunk([], null, oversized, 0),
    ]) {
      assert.equal(StateSyncSchema.safeParse(bad).success, false);
    }
    await write(
      storage(100, "AdminUtils", "AuthorityAccount", [entry("0x01", "prior")]),
    );
    await db.exec(migration("0142_storage_key_width.sql"));
    await write(a);
    await write(b);
    const held = await sql<{ suffix: string }>(
      "SELECT '0x'||encode(key,'hex') AS suffix FROM storage_values WHERE valid_to IS NULL ORDER BY key",
    );
    assert.deepEqual(
      held.map((row) => row.suffix),
      [first, split, last],
    );
    assert.deepEqual(
      await sql(
        "SELECT valid_to::text FROM storage_values WHERE valid_from=100",
      ),
      [{ valid_to: "101" }],
    );
    await assert.rejects(
      sql(
        "UPDATE storage_values SET key = decode(repeat('01',2049),'hex') WHERE valid_from=100",
      ),
      /storage_values_key_check/,
    );
  });

  test("an item's entries are ranges, cut by key and closed when they leave", async () => {
    const authorities = [entry("0x", ["0x01", "0x02"])];
    const locks = (block: number, amount: string, count = 2, index = 0) => [
      storage(
        block,
        "Balances",
        "Locks",
        [
          entry(
            `0x01${"aa".repeat(32)}`,
            [{ id: "0x7374616b696e6720", amount }],
            {
              accounts: [k(1)],
              key_parts: [k(1)],
            },
          ),
        ],
        { range: { from: null, to: "0x02" }, total: 2, index, count },
      ),
      storage(
        block,
        "Balances",
        "Locks",
        [
          entry(
            `0x02${"bb".repeat(32)}`,
            [{ id: "0x7374616b696e6720", amount: "9" }],
            {
              accounts: [k(2)],
              key_parts: [k(2)],
            },
          ),
        ],
        {
          range: { from: "0x02", to: null },
          total: 2,
          index: index + 1,
          count,
        },
      ),
    ];
    const first = [
      storage(100, "Aura", "Authorities", authorities, { count: 4 }),
      ...locks(100, "5", 4, 1),
      storage(
        100,
        "SubtensorModule",
        "Incentive",
        [entry("0x0110", ["65535", "0"], { netuid: 1, key_parts: ["4097"] })],
        { index: 3, count: 4 },
      ),
    ];
    const receipts = [];
    for (const body of first) receipts.push(await write(body));
    assert.deepEqual(
      receipts.map((r) => [r.opened, r.closed, r.complete]),
      [
        [1, 0, false],
        [1, 0, false],
        [1, 0, false],
        [1, 0, true],
      ],
    );
    assert.equal((await write(first[1])).applied, false, "a chunk lands once");
    assert.deepEqual(
      await sql(
        "SELECT i.pallet, i.item, i.entries, i.block_number::text AS b, " +
          "encode(v.key, 'hex') AS key, v.netuid, " +
          "array_length(v.accounts, 1) AS accounts, v.key_parts, v.value " +
          "FROM storage_values v JOIN storage_items i ON i.id = v.item " +
          "WHERE v.valid_to IS NULL ORDER BY i.id, v.key",
      ),
      [
        {
          pallet: "Aura",
          item: "Authorities",
          entries: 1,
          b: "100",
          key: "",
          netuid: null,
          accounts: null,
          key_parts: [],
          value: ["0x01", "0x02"],
        },
        {
          pallet: "Balances",
          item: "Locks",
          entries: 2,
          b: "100",
          key: `01${"aa".repeat(32)}`,
          netuid: null,
          accounts: 1,
          key_parts: [k(1)],
          value: [{ id: "0x7374616b696e6720", amount: "5" }],
        },
        {
          pallet: "Balances",
          item: "Locks",
          entries: 2,
          b: "100",
          key: `02${"bb".repeat(32)}`,
          netuid: null,
          accounts: 1,
          key_parts: [k(2)],
          value: [{ id: "0x7374616b696e6720", amount: "9" }],
        },
        {
          pallet: "SubtensorModule",
          item: "Incentive",
          entries: 1,
          b: "100",
          key: "0110",
          netuid: 1,
          accounts: null,
          key_parts: ["4097"],
          value: ["65535", "0"],
        },
      ],
    );
    // The next pass reads Aura unchanged and one lock changed, and the
    // runtime no longer holds Incentive: its entry closes once the pass is
    // whole, not before.
    const second = [
      storage(200, "Aura", "Authorities", authorities, { count: 3 }),
      ...locks(200, "6", 3, 1),
    ];
    const changed = [];
    for (const body of second) changed.push(await write(body));
    assert.deepEqual(
      changed.map((r) => [r.opened, r.closed, r.complete]),
      [
        [0, 0, false],
        [1, 1, false],
        [0, 1, true],
      ],
    );
    assert.deepEqual(
      await sql(
        "SELECT i.item, v.valid_from::text AS f, v.valid_to::text AS t FROM storage_values v " +
          "JOIN storage_items i ON i.id = v.item ORDER BY i.id, v.key, v.valid_from",
      ),
      [
        { item: "Authorities", f: "100", t: null },
        { item: "Locks", f: "100", t: "200" },
        { item: "Locks", f: "200", t: null },
        { item: "Locks", f: "100", t: null },
        { item: "Incentive", f: "100", t: "200" },
      ],
    );
    // An item with no entries left closes what it held.
    const emptied = await write(storage(300, "Aura", "Authorities", []));
    assert.deepEqual([emptied.opened, emptied.closed], [0, 3]);
    assert.deepEqual(
      await sql(
        "SELECT count(*)::integer AS n FROM storage_values WHERE valid_to IS NULL",
      ),
      [{ n: 0 }],
      "the pass read Aura alone, so the locks left too",
    );
    assert.deepEqual(
      await sql(
        "SELECT block_number::text AS observed FROM observations WHERE family = 'storage_values'",
      ),
      [{ observed: "300" }],
    );
  });

  test("lending requires a completed observation and the coldkey role", async () => {
    const lending = createStateAccountLendingStore({ query: run(db) });
    const ss58 = (n: number) =>
      encodeAccountId32(Uint8Array.from(Buffer.from(k(n).slice(2), "hex")))!;
    const items = [
      "ShortRootCollateral",
      "RootStakeLockedTotal",
      "ShortFlowOpened",
      "LongFlowOpened",
    ];
    const writeMap = (block: number, index: number, entries: object[]) =>
      write(
        storage(block, "Lending", items[index], entries, {
          index,
          count: items.length,
        }),
      );
    const subnet = { accounts: [k(1)], key_parts: ["4", k(1)], netuid: 4 };
    await writeMap(100, 0, [
      entry("0x01", { hotkey: k(2), locked: "9007199254740993" }, subnet),
    ]);
    await writeMap(100, 1, [
      entry("0x02", "9007199254740993", {
        accounts: [k(1), k(2)],
        key_parts: [k(1), k(2)],
      }),
      // Another coldkey uses the requested account as its hotkey.
      entry("0x03", "7", {
        accounts: [k(3), k(1)],
        key_parts: [k(3), k(1)],
      }),
    ]);
    await writeMap(100, 2, [
      entry("0x04", { bits: "18446744073709551617" }, subnet),
    ]);
    assert.equal(await lending.read(ss58(1)), null);
    await writeMap(100, 3, []);
    assert.deepEqual(await lending.read(ss58(1)), {
      block_number: 100,
      short_root_collateral: [
        { netuid: 4, hotkey: ss58(2), locked_rao: "9007199254740993" },
      ],
      root_stake_locked_totals: [
        { hotkey: ss58(2), locked_rao: "9007199254740993" },
      ],
      flow_clocks: [
        {
          netuid: 4,
          short_opened_u64f64_bits: "18446744073709551617",
          long_opened_u64f64_bits: null,
        },
      ],
    });
    const empty = {
      short_root_collateral: [],
      root_stake_locked_totals: [],
      flow_clocks: [],
    };
    assert.deepEqual(await lending.read(ss58(2)), {
      block_number: 100,
      ...empty,
    });
    await writeMap(200, 0, []);
    assert.equal(await lending.read(ss58(1)), null);
    for (const index of [1, 2, 3]) await writeMap(200, index, []);
    assert.deepEqual(await lending.read(ss58(1)), {
      block_number: 200,
      ...empty,
    });
    await write(storage(300, "Aura", "Authorities", []));
    assert.equal(await lending.read(ss58(1)), null);
  });

  test("open positions require a completed storage pass for the correct holder", async () => {
    const lending = createStateAccountLendingStore({ query: run(db) });
    const ss58 = (n: number) =>
      encodeAccountId32(Uint8Array.from(Buffer.from(k(n).slice(2), "hex")))!;
    const items = [
      "Positions",
      "LongPositions",
      "BuyLongPositions",
      "HolderPositions",
    ];
    const writeMap = (block: number, index: number, entries: object[]) =>
      write(
        storage(block, "Lending", items[index], entries, {
          index,
          count: items.length,
        }),
      );
    const positions = async (n: number) =>
      (await lending.readCard!(ss58(n))).lending_positions;
    await writeMap(100, 0, []);
    await writeMap(100, 1, []);
    await writeMap(100, 2, [
      entry(
        "0x01",
        {
          hotkey: k(2),
          lifted_tao: "123",
          lifted_alpha: "456",
          collateral: "9007199254740993",
          opened_at: "99",
          charge_by: "107",
        },
        { accounts: [k(1)], key_parts: ["4", k(1)], netuid: 4 },
      ),
    ]);
    assert.equal(await positions(1), null);
    await writeMap(100, 3, [
      entry("0x02", ["BuyLong", "4"], { accounts: [k(1)], key_parts: [k(1)] }),
    ]);
    assert.deepEqual(await positions(1), {
      block_number: 100,
      shorts: [],
      longs: [],
      buy_longs: [
        {
          netuid: 4,
          hotkey: ss58(2),
          lifted_tao_rao: "123",
          lifted_alpha_rao: "456",
          collateral_alpha_rao: "9007199254740993",
          opened_at_block: 99,
          charge_by_block: 107,
        },
      ],
    });
    const empty = { shorts: [], longs: [], buy_longs: [] };
    assert.deepEqual(await positions(2), { block_number: 100, ...empty });
    await writeMap(200, 0, []);
    assert.equal(await positions(1), null);
    for (const i of [1, 2, 3]) await writeMap(200, i, []);
    assert.deepEqual(await positions(1), { block_number: 200, ...empty });
  });

  test("autostake reads only maps from the latest completed storage pass", async () => {
    const autostake = createStateAutostakeStore({ query: run(db) });
    const ss58 = (n: number) =>
      encodeAccountId32(Uint8Array.from(Buffer.from(k(n).slice(2), "hex")))!;
    const account = ss58(1);
    const destination = (block: number, entries: object[]) =>
      storage(block, "SubtensorModule", "AutoStakeDestination", entries, {
        count: 3,
      });
    const incoming = (block: number) =>
      storage(block, "SubtensorModule", "AutoStakeDestinationColdkeys", [], {
        index: 1,
        count: 3,
      });
    const last = (block: number) =>
      storage(block, "Aura", "Authorities", [], { index: 2, count: 3 });

    const row = entry("0x01", k(2), { accounts: [k(1)], netuid: 4 });
    await write(destination(100, [row]));
    await write(incoming(100));
    assert.equal(await autostake.read(account), null, "no completed pass");
    await write(last(100));
    assert.deepEqual(await autostake.read(account), {
      block_number: 100,
      destinations: [{ netuid: 4, hotkey: ss58(2) }],
      incoming: [],
    });

    await write(destination(200, []));
    assert.equal(await autostake.read(account), null, "different map blocks");
    await write(incoming(200));
    await assert.rejects(
      write({ ...last(200), entries: [row, row], total: 2 }),
      /names 0x01 twice/,
    );
    assert.equal(await autostake.read(account), null, "failed final chunk");
    await write(last(200));
    assert.deepEqual(await autostake.read(account), {
      block_number: 200,
      destinations: [],
      incoming: [],
    });

    // A runtime dropping the maps leaves both item rows at the old block.
    await write(storage(300, "Aura", "Authorities", []));
    assert.equal(await autostake.read(account), null, "both maps stale");
  });

  test("a chunk's entries lie in its range, each once", async () => {
    for (const [body, error] of [
      [
        storage(1, "Balances", "Locks", [entry("0x01", "1")], {
          range: { from: "0x02", to: null },
        }),
        /storage-values Balances.Locks row 0 is outside its range/,
      ],
      [
        storage(1, "Balances", "Locks", [entry("0x02", "1")], {
          range: { from: null, to: "0x02" },
        }),
        /row 0 is outside its range/,
      ],
      [
        storage(1, "Balances", "Locks", [
          entry("0x01", "1"),
          entry("0x01", "2"),
        ]),
        /storage-values Balances.Locks names 0x01 twice/,
      ],
    ] as const)
      await assert.rejects(write(body), error);
  });

  test("an account's nonce, reference counts and flags are ranges", async () => {
    await write({
      family: "account-info",
      ...read(100),
      range: whole,
      rows: [
        info(k(1), 3),
        info(k(2), 0, "170141183460469231731687303715884105728"),
      ],
    });
    const moved = await write({
      family: "account-info",
      ...read(200),
      range: { from: k(1), to: k(2) },
      rows: [info(k(1), 4)],
    });
    assert.deepEqual(
      [moved.opened, moved.closed],
      [1, 2],
      "a nonce moved and an account was reaped",
    );
    assert.deepEqual(
      await sql(
        "SELECT right(encode(account, 'hex'), 1) AS a, nonce::text, flags::text, " +
          "valid_from::text AS f, valid_to::text AS t FROM account_info ORDER BY account, valid_from",
      ),
      [
        { a: "1", nonce: "3", flags: "0", f: "100", t: "200" },
        { a: "1", nonce: "4", flags: "0", f: "200", t: null },
        {
          a: "2",
          nonce: "0",
          flags: "170141183460469231731687303715884105728",
          f: "100",
          t: "200",
        },
      ],
    );
    await assert.rejects(
      write({
        family: "account-info",
        ...read(300),
        range: { from: k(2), to: null },
        rows: [info(k(1), 5)],
      }),
      /account-info row 0 is outside its range/,
    );
  });

  test("the gamma deposit seed lands once, at spec 498's first block only", async () => {
    const seed = (index: number, count: number, rows: object[]) => ({
      family: "gamma-deposit-seed",
      ...read(GAMMA_DEPOSIT_SEED_BLOCK, index, count),
      rows,
    });
    const deposit = (netuid: number, hotkey: number, balance: string) => ({
      netuid,
      hotkey: k(hotkey),
      coldkey: k(hotkey + 100),
      balance,
    });
    // Another block is no seed, and a key twice in a chunk is refused.
    assert.throws(() =>
      StateSyncSchema.parse({
        ...seed(0, 1, []),
        block_number: GAMMA_DEPOSIT_SEED_BLOCK + 1,
      }),
    );
    await assert.rejects(
      write(seed(0, 1, [deposit(24, 1, "5"), deposit(24, 1, "6")])),
      /gamma-deposit-seed names 24:0x0+1 twice/,
    );
    const first = await write(
      seed(0, 2, [deposit(24, 1, "18446744073709551615")]),
    );
    assert.equal(first.complete, false);
    assert.deepEqual(
      await sql(
        "SELECT block_number::int AS b FROM observations WHERE family = 'gamma_deposit_seed'",
      ),
      [],
      "no observation before every chunk landed",
    );
    const last = await write(seed(1, 2, [deposit(75, 2, "0")]));
    assert.equal(last.complete, true);
    // A re-sent chunk writes nothing.
    assert.equal((await write(seed(1, 2, [deposit(75, 2, "9")]))).written, 0);
    assert.deepEqual(
      await sql(
        "SELECT netuid, right(encode(hotkey, 'hex'), 1) AS h, right(encode(coldkey, 'hex'), 2) AS c, " +
          "balance::text FROM gamma_deposit_seed ORDER BY netuid",
      ),
      [
        { netuid: 24, h: "1", c: "65", balance: "18446744073709551615" },
        { netuid: 75, h: "2", c: "66", balance: "0" },
      ],
    );
    assert.deepEqual(
      await sql(
        "SELECT block_number::int AS b FROM observations WHERE family = 'gamma_deposit_seed'",
      ),
      [{ b: GAMMA_DEPOSIT_SEED_BLOCK }],
    );
  });
});
