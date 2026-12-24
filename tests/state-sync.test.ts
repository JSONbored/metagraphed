// The state-sync writer (src/db/state-sync.ts) against a real PostgreSQL
// engine (PGlite) holding migrations 0060, 0061, 0070, 0073 and 0089: passes, chunks,
// validity ranges, per-epoch rows and balance days, plus the route
// (src/state-sync-route.ts) and the contract (schemas-src/state-sync.ts).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { FINNEY_GENESIS_HASH } from "../src/health-probe-core.ts";
import { PGlite } from "@electric-sql/pglite";
import { beforeEach, describe, test } from "vitest";
import { StateSyncSchema, type StateSync } from "../schemas-src/state-sync.ts";
import { createStateAlphaPoolsStore } from "../src/db/state-alpha-pools.ts";
import { NEWEST_POOLS } from "../src/db/state-stake-capital.ts";
import { createStateStakeReads } from "../src/db/state-stake-reads.ts";
import { createPgStateSyncStore } from "../src/db/state-sync.ts";
import { encodeAccountId32 } from "../src/ss58.ts";
import {
  selectedStateSyncStore,
  type StateSyncQuery,
  type StateSyncStore,
} from "../src/state-sync-store.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";
import {
  STATE_SYNC_MAX_BYTES,
  handleStateSync,
  stateSyncFamily,
} from "../src/state-sync-route.ts";

const k = (n: number | string) =>
  `0x${(typeof n === "number" ? n.toString(16) : n).padStart(64, "0")}`;
const HASH = `0x${"ab".repeat(32)}`;
const OTHER_HASH = `0x${"cd".repeat(32)}`;
const T0 = Date.UTC(2026, 11, 1, 23, 0, 0);
const DAY = 86_400_000;

const read = (block: number, time = T0) => ({
  block_number: block,
  block_hash: HASH,
  block_time: time,
  chunk: { index: 0, count: 1 },
});
const whole = { from: null, to: null };

const parse = (body: unknown): StateSync => StateSyncSchema.parse(body);

describe("the state-sync contract", () => {
  test("every family's minimal body parses", () => {
    for (const body of [
      { family: "subnets", ...read(1), range: whole, rows: [] },
      { family: "subnet-identities", ...read(1), range: whole, rows: [] },
      { family: "subnet-hyperparams", ...read(1), range: whole, rows: [] },
      { family: "chain-params", ...read(1), rows: [] },
      { family: "metagraph", ...read(1), range: whole, subnets: [] },
      { family: "stake-shares", ...read(1), range: whole, rows: [] },
      { family: "hotkey-alpha", ...read(1), range: whole, subnets: [] },
      { family: "balances", ...read(1), range: whole, rows: [] },
      { family: "child-keys", ...read(1), children: [], pending: [] },
      { family: "takes", ...read(1), delegates: [], childkeys: [] },
    ])
      assert.equal(StateSyncSchema.safeParse(body).success, true, body.family);
  });

  test("only the pinned unsplit block zero envelope reaches the digest check", () => {
    const body = {
      family: "genesis-balances",
      block_number: 0,
      block_hash: FINNEY_GENESIS_HASH,
      block_time: null,
      chunk: { index: 0, count: 1 },
      ledger_sha256:
        "29ec80f6a7e03d020300c9be6a28e2984eaa9b49d373385f9223863431aaf63c",
      records: Array<string>(18_619).fill("00".repeat(64)),
    };
    assert.equal(StateSyncSchema.safeParse(body).success, true);
    for (const change of [
      { block_number: 1 },
      { block_hash: HASH },
      { block_time: T0 },
      { chunk: { index: 0, count: 2 } },
      { ledger_sha256: HASH.slice(2) },
      { records: body.records.slice(1) },
    ])
      assert.equal(
        StateSyncSchema.safeParse({ ...body, ...change }).success,
        false,
      );
  });

  test("a body that contradicts itself is refused", () => {
    const refused = (body: unknown) =>
      assert.equal(StateSyncSchema.safeParse(body).success, false);
    refused({
      family: "subnets",
      ...read(1),
      chunk: { index: 1, count: 1 },
      range: whole,
      rows: [],
    });
    refused({
      family: "subnets",
      ...read(1),
      range: { from: 5, to: 4 },
      rows: [],
    });
    refused({
      family: "stake-shares",
      ...read(1),
      range: { from: k(2), to: k(1) },
      rows: [],
    });
    refused({
      family: "subnet-hyperparams",
      ...read(1),
      range: whole,
      rows: [{ netuid: 1, name: "tempo", kind: "u16", value: "65536" }],
    });
    refused({
      family: "subnet-hyperparams",
      ...read(1),
      range: whole,
      rows: [{ netuid: 1, name: "tempo", kind: "u16", value: "-1" }],
    });
    refused({
      family: "metagraph",
      ...read(10),
      range: whole,
      subnets: [{ ...subnet(1, 2), hotkeys: [k(1)] }],
    });
    refused({
      family: "metagraph",
      ...read(10),
      range: whole,
      subnets: [{ ...subnet(1, 1), axons: [axon(1)] }],
    });
    refused({
      family: "hotkey-alpha",
      ...read(1),
      range: whole,
      subnets: [
        {
          netuid: 1,
          epoch_block: 1,
          hotkeys: [k(1)],
          total_alpha: [],
          total_shares: ["1"],
        },
      ],
    });
    refused({
      family: "stake-shares",
      ...read(1),
      range: whole,
      rows: [{ coldkey: k(1), hotkey: k(2), netuid: 1, shares: "0.000" }],
    });
    refused({
      family: "balances",
      ...read(1),
      range: whole,
      rows: [
        {
          account: k(1),
          free: "9223372036854775808",
          reserved: "0",
          frozen: "0",
        },
      ],
    });
  });
});

function identity(netuid: number, name: string | null = `sn${netuid}`) {
  return {
    netuid,
    subnet_name: name,
    github_repo: null,
    subnet_contact: null,
    subnet_url: null,
    discord: null,
    description: null,
    logo_url: null,
    additional: null,
  };
}

function axon(uid: number, port = 8091) {
  return {
    uid,
    ip: "10.0.0.1",
    ip_type: 4 as const,
    port,
    protocol: 4,
    version: 1,
    block: 5,
  };
}

/** A subnet of `uids` neurons, UID u held by hotkey 100*netuid + u. */
function subnet(netuid: number, uids: number, epoch = 9) {
  const each = <T>(value: (uid: number) => T) =>
    Array.from({ length: uids }, (_, uid) => value(uid));
  return {
    netuid,
    epoch_block: epoch,
    burn: "500000000",
    moving_price: "0.012345678901234567890123456789",
    hotkeys: each((uid) => k(100 * netuid + uid)),
    coldkeys: each((uid) => k(10_000 + uid)),
    registered_at_block: each((uid) => uid + 1),
    active: each((uid) => uid % 2 === 0),
    validator_permit: each((uid) => uid === 0),
    consensus: each((uid) => uid * 10),
    incentive: each((uid) => 65_535 - uid),
    dividends: each(() => 0),
    validator_trust: each(() => 7),
    emission: each((uid) => String(1_000_000_000 * (uid + 1))),
    alpha_stake: each(() => "9007199254740993"),
    tao_stake: each(() => "0"),
    total_stake: each(() => "12"),
    last_update: each(() => 8),
    axons: [] as ReturnType<typeof axon>[],
  };
}

describe("the writer lands passes in the state schema", () => {
  let db: PGlite;
  let chainRows: { block_hash: string; produced_ms?: string | null }[];
  let nextBlock: { block: number; time: number } | undefined;
  const run =
    (runner: PGlite | { query: PGlite["query"] }) =>
    async <T>(text: string, values: unknown[] = []) =>
      (await runner.query(toPositionalPlaceholders(text), values)).rows as T[];
  const chain: StateSyncQuery = {
    query: async <T>(_sql: string, values: unknown[] = []) => {
      if (nextBlock && values[0] === nextBlock.block)
        return [{ produced_ms: String(nextBlock.time) }] as T[];
      return chainRows as T[];
    },
  };
  let store: StateSyncStore;
  const sql = <T = Record<string, unknown>>(text: string) => run(db)<T>(text);
  const migration = (name: string) =>
    readFileSync(
      new URL(`../migrations/postgres/${name}`, import.meta.url),
      "utf8",
    );

  beforeEach(async () => {
    db = new PGlite();
    await db.exec(migration("0060_subnet_emission_state.sql"));
    await db.exec(migration("0061_subnet_commitments.sql"));
    await db.exec(migration("0070_state_subnets_and_stake.sql"));
    await db.exec(migration("0073_state_chain_census.sql"));
    await db.exec(migration("0074_market.sql"));
    await db.exec(migration("0078_market_economics.sql"));
    await db.exec(migration("0089_state_param_scopes.sql"));
    await db.exec(migration("0117_mechanism_neurons.sql"));
    await db.exec(migration("0122_metagraph_day_passes.sql"));
    await db.exec(migration("0136_state_balance_close_parts.sql"));
    await db.exec(migration("0137_state_balance_day_locks.sql"));
    await db.exec(migration("0138_state_genesis_balances.sql"));
    await db.exec(migration("0143_market_registration_samples.sql"));
    await db.exec(migration("0145_state_history.sql"));
    await db.exec(migration("0146_state_history_metagraph.sql"));
    await db.exec(migration("0148_state_registration_rewrites.sql"));
    await db.exec(migration("0154_metagraph_burn_u64.sql"));
    await db.exec("SET search_path TO state");
    chainRows = [];
    nextBlock = undefined;
    store = createPgStateSyncStore(
      {
        read: { query: run(db) },
        transaction: (callback) =>
          db.transaction((tx) =>
            callback({ query: run(tx as unknown as PGlite) }),
          ),
      },
      chain,
    );
  });

  const write = (body: unknown) => store.write(parse(body));

  test("the untimed ledger is atomic, retryable and separate from live and daily balances", async () => {
    const records = ["01".repeat(32) + "00".repeat(32), "02".repeat(64)];
    // Use a tiny ledger in place of the complete pinned Finney payload.
    // The wire schema refuses callers substituting this fixture digest.
    const ledger = createHash("sha256")
      .update(Buffer.from(records.join(""), "hex"))
      .digest("hex");
    const body = {
      family: "genesis-balances",
      block_number: 0,
      block_hash: FINNEY_GENESIS_HASH,
      block_time: null,
      chunk: { index: 0, count: 1 },
      ledger_sha256: ledger,
      records,
    } as Extract<StateSync, { family: "genesis-balances" }>;
    assert.equal(StateSyncSchema.safeParse(body).success, false);
    await assert.rejects(store.write(body), /untimed/);
    chainRows = [{ block_hash: HASH.slice(2), produced_ms: null }];
    await assert.rejects(store.write(body), /chain core/);
    const block_hash = FINNEY_GENESIS_HASH.slice(2);
    chainRows = [{ block_hash, produced_ms: String(T0) }];
    await assert.rejects(store.write(body), /untimed/);
    chainRows = [{ block_hash, produced_ms: null }];
    await assert.rejects(
      store.write({ ...body, records: records.slice(1) }),
      /incomplete or changed/,
    );
    await sql(
      "INSERT INTO genesis_balances VALUES (decode(repeat('01', 32), 'hex'), " +
        "decode(repeat('ff', 32), 'hex'))",
    );
    await assert.rejects(store.write(body), /stored genesis ledger/);
    assert.deepEqual(await sql("SELECT 1 AS n FROM genesis_balances"), [
      { n: 1 },
    ]);
    await sql("DELETE FROM genesis_balances");
    const first = await store.write(body);
    assert.equal(first.applied, true);
    assert.equal(first.complete, true);
    assert.equal(first.written, 2);
    assert.deepEqual(await store.write(body), {
      ...first,
      written: 0,
      applied: false,
    });
    await assert.rejects(
      store.write({ ...body, records: [...records].reverse() }),
      /incomplete or changed/,
    );
    assert.deepEqual(
      await sql(
        "SELECT encode(account || balance_data, 'hex') AS row FROM genesis_balances ORDER BY account",
      ),
      records.map((row) => ({ row })),
    );
    for (const table of [
      "balances",
      "balance_days",
      "balance_close_parts",
      "walks",
      "observations",
    ])
      assert.deepEqual(await sql(`SELECT * FROM ${table}`), []);
  });

  test("subnets open, hold, change and close as validity ranges", async () => {
    const row = (netuid: number, owner = 1) => ({
      netuid,
      registered_at_block: 3,
      owner_hotkey: k(owner),
      owner_coldkey: k(owner + 1),
      token_name: "alpha",
      token_symbol: null,
    });
    assert.deepEqual(
      await write({
        family: "subnets",
        ...read(100),
        range: whole,
        rows: [row(1), row(2)],
      }),
      {
        family: "subnets",
        block_number: 100,
        chunk: 0,
        applied: true,
        complete: true,
        opened: 2,
        closed: 0,
        written: 0,
      },
    );
    const again = await write({
      family: "subnets",
      ...read(200),
      range: whole,
      rows: [row(1), row(2)],
    });
    assert.deepEqual([again.opened, again.closed], [0, 0]);
    const moved = await write({
      family: "subnets",
      ...read(300),
      range: whole,
      rows: [row(1, 7)],
    });
    assert.deepEqual([moved.opened, moved.closed], [1, 2]);
    assert.deepEqual(
      await sql(
        "SELECT netuid, valid_from::text AS f, valid_to::text AS t, " +
          "encode(owner_hotkey, 'hex') = lpad('7', 64, '0') AS moved " +
          "FROM subnets ORDER BY netuid, valid_from",
      ),
      [
        { netuid: 1, f: "100", t: "300", moved: false },
        { netuid: 1, f: "300", t: null, moved: true },
        { netuid: 2, f: "100", t: "300", moved: false },
      ],
    );
    assert.deepEqual(
      await sql(
        "SELECT family, block_number::text AS block, observed_at = to_timestamp(" +
          `${T0 / 1000}) AS at FROM observations`,
      ),
      [{ family: "subnets", block: "300", at: true }],
    );
  });

  test("a chunk answers only for its range", async () => {
    await write({
      family: "subnet-identities",
      ...read(100),
      range: whole,
      rows: [identity(1), identity(5), identity(9)],
    });
    // Two chunks at 200: [0, 4] drops netuid 1; [5, null] keeps 5 and 9.
    const first = await write({
      family: "subnet-identities",
      ...read(200),
      chunk: { index: 0, count: 2 },
      range: { from: 0, to: 4 },
      rows: [],
    });
    assert.deepEqual(
      [first.closed, first.complete],
      [1, false],
      "a pass is not observed until every chunk lands",
    );
    assert.deepEqual(
      await sql("SELECT block_number::text AS b FROM observations"),
      [{ b: "100" }],
    );
    const replay = await write({
      family: "subnet-identities",
      ...read(200),
      chunk: { index: 0, count: 2 },
      range: { from: 0, to: 4 },
      rows: [],
    });
    assert.deepEqual([replay.applied, replay.complete], [false, false]);
    const second = await write({
      family: "subnet-identities",
      ...read(200),
      chunk: { index: 1, count: 2 },
      range: { from: 5, to: null },
      rows: [identity(5), identity(9, null)],
    });
    // Netuid 9 now declares nothing, so its identity closes.
    assert.deepEqual([second.closed, second.complete], [1, true]);
    assert.deepEqual(
      await sql(
        "SELECT netuid FROM subnet_identities WHERE valid_to IS NULL ORDER BY netuid",
      ),
      [{ netuid: 5 }],
    );
    assert.deepEqual(
      await sql("SELECT block_number::text AS b FROM observations"),
      [{ b: "200" }],
    );
    const done = await write({
      family: "subnet-identities",
      ...read(200),
      chunk: { index: 1, count: 2 },
      range: { from: 5, to: null },
      rows: [],
    });
    assert.deepEqual([done.applied, done.complete], [false, true]);
  });

  test("a NUL in any chain text is removed, never the pass's failure", async () => {
    const fields = [
      "subnet_name",
      "github_repo",
      "subnet_contact",
      "subnet_url",
      "discord",
      "description",
      "logo_url",
      "additional",
    ] as const;
    const hostile = {
      ...identity(1),
      ...Object.fromEntries(fields.map((f) => [f, `\u0000${f}\u0000x`])),
      additional: "\u0000\u0000",
    };
    const result = await write({
      family: "subnet-identities",
      ...read(100),
      range: whole,
      rows: [hostile, identity(2)],
    });
    assert.deepEqual([result.opened, result.complete], [2, true]);
    assert.deepEqual(
      await sql(
        `SELECT ${fields.join(", ")} FROM subnet_identities WHERE netuid = 1 AND valid_to IS NULL`,
      ),
      [
        {
          ...Object.fromEntries(fields.map((f) => [f, `${f}x`])),
          // Nothing but NULs is no text.
          additional: null,
        },
      ],
    );
    // The same NULs on the next pass are no change.
    const again = await write({
      family: "subnet-identities",
      ...read(200),
      range: whole,
      rows: [hostile, identity(2)],
    });
    assert.deepEqual([again.opened, again.closed], [0, 0]);
    // A subnet's token name and symbol are chain text too.
    const subnets = parse({
      family: "subnets",
      ...read(1),
      range: whole,
      rows: [
        {
          netuid: 1,
          registered_at_block: 3,
          owner_hotkey: k(1),
          owner_coldkey: k(2),
          token_name: "al\u0000pha",
          token_symbol: "\u0000",
        },
      ],
    });
    assert.ok(subnets.family === "subnets");
    assert.deepEqual(
      [subnets.rows[0]!.token_name, subnets.rows[0]!.token_symbol],
      ["alpha", null],
    );
  });

  test("an older block, or a pass declared otherwise, is refused", async () => {
    const body = (block: number, extra: object = {}) => ({
      family: "takes",
      ...read(block),
      delegates: [{ hotkey: k(1), take: 11_796 }],
      childkeys: [],
      ...extra,
    });
    await write(body(100, { chunk: { index: 0, count: 2 } }));
    await assert.rejects(write(body(99)), /^Error: STATE_SYNC_STALE: /);
    await assert.rejects(
      write(
        body(100, { block_hash: OTHER_HASH, chunk: { index: 1, count: 2 } }),
      ),
      /^Error: STATE_SYNC_CONFLICT: takes pass at 100/,
    );
    await assert.rejects(
      write(body(100, { chunk: { index: 1, count: 3 } })),
      /^Error: STATE_SYNC_CONFLICT: /,
    );
    await write(body(100, { chunk: { index: 1, count: 2 } }));
    // A completed pass's block is refused by its observation as well.
    await db.exec("DELETE FROM walks");
    await assert.rejects(
      write(body(100)),
      /STATE_SYNC_STALE: takes was observed at 100/,
    );
    chainRows = [{ block_hash: "cd".repeat(32) }];
    await assert.rejects(
      write(body(101)),
      /STATE_SYNC_CONFLICT: block 101 is cdcd/,
    );
    chainRows = [{ block_hash: "ab".repeat(32) }];
    assert.equal((await write(body(101))).applied, true);
  });

  test("rows outside their range or named twice are refused", async () => {
    await assert.rejects(
      write({
        family: "subnets",
        ...read(1),
        range: { from: 2, to: 3 },
        rows: [
          {
            netuid: 1,
            registered_at_block: 1,
            owner_hotkey: k(1),
            owner_coldkey: k(1),
            token_name: null,
            token_symbol: null,
          },
        ],
      }),
      /STATE_SYNC_INVALID: subnets row 0 is outside its range/,
    );
    await assert.rejects(
      write({
        family: "balances",
        ...read(1),
        range: whole,
        rows: [
          { account: k(1), free: "1", reserved: "0", frozen: "0" },
          { account: k(1), free: "2", reserved: "0", frozen: "0" },
        ],
      }),
      /STATE_SYNC_INVALID: balances names 0x0+1 twice/,
    );
    await assert.rejects(
      write({
        family: "metagraph",
        ...read(5),
        range: whole,
        subnets: [subnet(1, 1, 6)],
      }),
      /subnet 1 epoch is after its block/,
    );
    await assert.rejects(
      write({
        family: "metagraph",
        ...read(10),
        range: whole,
        subnets: [{ ...subnet(1, 2), hotkeys: [k(3), k(3)] }],
      }),
      /subnet 1 holds 0x0+3 twice/,
    );
    await assert.rejects(
      write({
        family: "metagraph",
        ...read(10),
        range: whole,
        subnets: [{ ...subnet(1, 1), axons: [axon(0), axon(0)] }],
      }),
      /subnet 1 serves UID 0 twice/,
    );
    await assert.rejects(
      write({
        family: "hotkey-alpha",
        ...read(10),
        range: whole,
        subnets: [
          {
            netuid: 1,
            epoch_block: 11,
            hotkeys: [],
            total_alpha: [],
            total_shares: [],
          },
        ],
      }),
      /subnet 1 epoch is after its block/,
    );
    await assert.rejects(
      write({
        family: "hotkey-alpha",
        ...read(10),
        range: whole,
        subnets: [
          {
            netuid: 1,
            epoch_block: 9,
            hotkeys: [k(2), k(2)],
            total_alpha: ["1", "1"],
            total_shares: ["1", "1"],
          },
        ],
      }),
      /subnet 1 holds 0x0+2 twice/,
    );
    await assert.rejects(
      write({
        family: "subnet-hyperparams",
        ...read(1),
        range: whole,
        rows: [
          { netuid: 1, name: "flag", kind: "bool", value: "1" },
          { netuid: 2, name: "flag", kind: "u16", value: "1" },
        ],
      }),
      /parameter flag carries two kinds/,
    );
    // Nothing a refused chunk touched stays.
    assert.deepEqual(await sql("SELECT * FROM walks"), []);
  });

  test("hyperparameters keep a change log bounded by the previous observation", async () => {
    const rows = (tempo: string, extra: object[] = []) => [
      { netuid: 1, name: "tempo", kind: "u16", value: tempo },
      { netuid: 1, name: "kappa", kind: "u16", value: "32767" },
      ...extra,
    ];
    await write({
      family: "subnet-hyperparams",
      ...read(100),
      range: whole,
      rows: rows("360"),
    });
    const changed = await write({
      family: "subnet-hyperparams",
      ...read(200),
      range: whole,
      rows: rows("99", [
        {
          netuid: 1,
          name: "alpha_sigmoid_steepness",
          kind: "i32f32",
          value: "-4294967296",
        },
      ]),
    });
    assert.deepEqual([changed.opened, changed.closed], [2, 1]);
    assert.deepEqual(
      await sql(
        "SELECT h.name, h.kind, p.value::text AS value, p.valid_from::text AS f, " +
          "p.valid_to::text AS t, p.changed_after::text AS after " +
          "FROM subnet_hyperparams p JOIN hyperparams h ON h.id = p.param " +
          "ORDER BY h.name, p.valid_from",
      ),
      [
        {
          name: "alpha_sigmoid_steepness",
          kind: "i32f32",
          value: "-4294967296",
          f: "200",
          t: null,
          after: "100",
        },
        {
          name: "kappa",
          kind: "u16",
          value: "32767",
          f: "100",
          t: null,
          after: null,
        },
        {
          name: "tempo",
          kind: "u16",
          value: "360",
          f: "100",
          t: "200",
          after: null,
        },
        {
          name: "tempo",
          kind: "u16",
          value: "99",
          f: "200",
          t: null,
          after: "100",
        },
      ],
    );
    assert.deepEqual(
      await sql("SELECT id, name FROM hyperparams ORDER BY id"),
      [
        { id: 1, name: "kappa" },
        { id: 2, name: "tempo" },
        { id: 3, name: "alpha_sigmoid_steepness" },
      ],
    );
    await assert.rejects(
      write({
        family: "subnet-hyperparams",
        ...read(300),
        range: whole,
        rows: [{ netuid: 1, name: "tempo", kind: "u32", value: "99" }],
      }),
      /STATE_SYNC_CONFLICT: parameter tempo changed kind/,
    );
  });

  test("chain parameters keep their own log beside the subnets'", async () => {
    const body = (block: number, bar: string) => ({
      family: "chain-params",
      ...read(block),
      rows: [
        { name: "emission_gate_bar", kind: "u64f64", value: bar },
        { name: "block_emission_halvings", kind: "u16", value: "1" },
      ],
    });
    await write(body(100, "18446744073709551616"));
    const changed = await write(body(200, "9223372036854775808"));
    assert.deepEqual([changed.opened, changed.closed], [1, 1]);
    assert.deepEqual(
      await sql(
        "SELECT h.name, p.value::text AS value, p.changed_after::text AS after " +
          "FROM chain_params p JOIN hyperparams h ON h.id = p.param " +
          "WHERE p.valid_to IS NULL ORDER BY h.name",
      ),
      [
        { name: "block_emission_halvings", value: "1", after: null },
        {
          name: "emission_gate_bar",
          value: "9223372036854775808",
          after: "100",
        },
      ],
    );
    await assert.rejects(
      write({
        family: "chain-params",
        ...read(300),
        rows: [
          { name: "x", kind: "u16", value: "1" },
          { name: "x", kind: "u16", value: "2" },
        ],
      }),
      /chain-params names x twice/,
    );
  });

  test("a hyperparameter and a storage item spelled alike are two parameters", async () => {
    // get_subnet_hyperparams_v3 answers min_childkey_take as a subnet's
    // effective U16 take and gamma_enabled as SubnetGammaEnabled; the storage
    // items of those names are the chain-wide PerU16 and switch. Posted in
    // the order the producer's pass posts them, each lands under its own id.
    await write({
      family: "subnet-hyperparams",
      ...read(100),
      range: whole,
      rows: [
        { netuid: 1, name: "min_childkey_take", kind: "u16", value: "0" },
        { netuid: 1, name: "gamma_enabled", kind: "bool", value: "0" },
      ],
    });
    await write({
      family: "chain-params",
      ...read(100),
      rows: [
        { name: "min_childkey_take", kind: "peru16", value: "0" },
        { name: "gamma_enabled", kind: "bool", value: "1" },
      ],
    });
    assert.deepEqual(
      await sql(
        "SELECT h.scope, h.name, h.kind, p.value::text AS value FROM subnet_hyperparams p " +
          "JOIN hyperparams h ON h.id = p.param UNION ALL " +
          "SELECT h.scope, h.name, h.kind, p.value::text FROM chain_params p " +
          "JOIN hyperparams h ON h.id = p.param ORDER BY 1, 2",
      ),
      [
        {
          scope: "hyperparameter",
          name: "gamma_enabled",
          kind: "bool",
          value: "0",
        },
        {
          scope: "hyperparameter",
          name: "min_childkey_take",
          kind: "u16",
          value: "0",
        },
        { scope: "storage", name: "gamma_enabled", kind: "bool", value: "1" },
        {
          scope: "storage",
          name: "min_childkey_take",
          kind: "peru16",
          value: "0",
        },
      ],
    );
    assert.deepEqual(
      await sql("SELECT count(DISTINCT id)::integer AS n FROM hyperparams"),
      [{ n: 4 }],
    );
    // Within its scope a name still keeps its kind, whichever family posts it.
    await assert.rejects(
      write({
        family: "chain-params",
        ...read(200),
        rows: [{ name: "min_childkey_take", kind: "u16", value: "0" }],
      }),
      /STATE_SYNC_CONFLICT: parameter min_childkey_take changed kind/,
    );
    await assert.rejects(
      write({
        family: "subnet-hyperparams",
        ...read(200),
        range: whole,
        rows: [
          { netuid: 1, name: "min_childkey_take", kind: "peru16", value: "0" },
        ],
      }),
      /STATE_SYNC_CONFLICT: parameter min_childkey_take changed kind/,
    );
  });

  test("a subnet whose epoch did not run keeps the UTC day's first pass (0122)", async () => {
    // Root's epoch block never moves; subnet 1's advances every pass.
    const pass = async (block: number, time: number, epoch: number) =>
      (
        await write({
          family: "metagraph",
          ...read(block, time),
          range: whole,
          subnets: [subnet(0, 2, 5), subnet(1, 2, epoch)],
        })
      ).written;
    // The first pass writes both epoch rows and no day pass.
    assert.equal(await pass(100, T0, 90), 2);
    // An hour on (T0 is 23:00, so the next UTC day): root's epoch row is
    // under a day old, so it keeps no day pass; subnet 1 advanced.
    assert.equal(await pass(200, T0 + 3_600_000, 190), 1);
    // A day after root's epoch row, root keeps the pass.
    assert.equal(await pass(300, T0 + DAY + 60_000, 290), 2);
    // Later that UTC day: root's day already holds its pass.
    assert.equal(await pass(400, T0 + DAY + 120_000, 390), 1);
    // The next UTC day keeps its first pass again.
    assert.equal(await pass(500, T0 + 2 * DAY, 490), 2);
    assert.deepEqual(
      await sql(
        "SELECT netuid, block_number::text AS b, day::text AS day FROM metagraph_day_passes " +
          "ORDER BY block_number",
      ),
      [
        { netuid: 0, b: "300", day: "2026-12-02" },
        { netuid: 0, b: "500", day: "2026-12-03" },
      ],
    );
    // The series the daily reads take: every epoch row and each day pass.
    assert.deepEqual(
      await sql(
        "SELECT netuid, block_number::text AS b FROM metagraph_history ORDER BY netuid, block_number",
      ),
      [
        { netuid: 0, b: "100" },
        { netuid: 0, b: "300" },
        { netuid: 0, b: "500" },
        { netuid: 1, b: "100" },
        { netuid: 1, b: "200" },
        { netuid: 1, b: "300" },
        { netuid: 1, b: "400" },
        { netuid: 1, b: "500" },
      ],
    );
  });

  test("the metagraph keeps registrations and axons as ranges and one row an epoch", async () => {
    const first = subnet(1, 3);
    first.hotkeys[2] = k(0);
    first.axons = [axon(0), axon(2)];
    const opened = await write({
      family: "metagraph",
      ...read(100),
      range: whole,
      subnets: [first, subnet(2, 1, 50)],
    });
    // UID 2 holds the zero account: no registration, and its axon is skipped.
    assert.deepEqual([opened.opened, opened.written], [4, 2]);
    // Same epoch, a re-registered UID 1 and a moved axon.
    const next = subnet(1, 2);
    next.hotkeys[1] = k(999);
    next.axons = [axon(0, 9000)];
    const later = await write({
      family: "metagraph",
      ...read(150),
      range: whole,
      subnets: [next, subnet(2, 1, 50)],
    });
    assert.deepEqual(
      [later.opened, later.closed, later.written],
      [2, 2, 0],
      "one row per epoch; the same epoch writes none",
    );
    const epoch = await write({
      family: "metagraph",
      ...read(200),
      range: { from: 1, to: 1 },
      subnets: [{ ...next, epoch_block: 190 }],
    });
    assert.deepEqual([epoch.opened, epoch.closed, epoch.written], [0, 0, 1]);
    // The current row moved with the pass inside the epoch (its UIDs
    // shrank) and again with the next epoch; subnet 2 never changed.
    assert.deepEqual(
      await sql(
        "SELECT netuid, block_number::text AS b, epoch_block::text AS e, uids FROM metagraph_current ORDER BY netuid",
      ),
      [
        { netuid: 1, b: "200", e: "190", uids: 2 },
        { netuid: 2, b: "100", e: "50", uids: 1 },
      ],
    );
    assert.deepEqual(
      await sql(
        "SELECT netuid, uid, encode(hotkey, 'hex') = lpad('3e7', 64, '0') AS reregistered, " +
          "valid_from::text AS f, valid_to::text AS t FROM neuron_registrations " +
          "ORDER BY netuid, uid, valid_from",
      ),
      [
        { netuid: 1, uid: 0, reregistered: false, f: "100", t: null },
        { netuid: 1, uid: 1, reregistered: false, f: "100", t: "150" },
        { netuid: 1, uid: 1, reregistered: true, f: "150", t: null },
        { netuid: 2, uid: 0, reregistered: false, f: "100", t: null },
      ],
    );
    assert.deepEqual(
      await sql(
        "SELECT host(ip) AS ip, port, valid_from::text AS f, valid_to::text AS t FROM axons ORDER BY valid_from",
      ),
      [
        { ip: "10.0.0.1", port: 8091, f: "100", t: "150" },
        { ip: "10.0.0.1", port: 9000, f: "150", t: null },
      ],
    );
    assert.deepEqual(
      await sql(
        "SELECT netuid, block_number::text AS b, epoch_block::text AS e, uids, " +
          "burn::text AS burn, moving_price::text AS price, active, " +
          "incentive, emission::text[] AS emission, alpha_stake::text[] AS alpha " +
          "FROM metagraph_epochs WHERE netuid = 1 ORDER BY block_number",
      ),
      [
        {
          netuid: 1,
          b: "100",
          e: "9",
          uids: 3,
          burn: "500000000",
          price: "0.012345678901234567890123456789",
          active: [true, false, true],
          incentive: [65_535, 65_534, 65_533],
          emission: ["1000000000", "2000000000", "3000000000"],
          alpha: ["9007199254740993", "9007199254740993", "9007199254740993"],
        },
        {
          netuid: 1,
          b: "200",
          e: "190",
          uids: 2,
          burn: "500000000",
          price: "0.012345678901234567890123456789",
          active: [true, false],
          incentive: [65_535, 65_534],
          emission: ["1000000000", "2000000000"],
          alpha: ["9007199254740993", "9007199254740993"],
        },
      ],
    );
    // A subnet gone from its range leaves the current table.
    await write({
      family: "metagraph",
      ...read(300),
      range: { from: 2, to: 2 },
      subnets: [],
    });
    assert.deepEqual(
      await sql("SELECT netuid FROM metagraph_current ORDER BY netuid"),
      [{ netuid: 1 }],
    );
  });

  test("the metagraph stores a full u64 burn exactly", async () => {
    const max = "18446744073709551615";
    const row = { ...subnet(28, 1), burn: max };
    const body = {
      family: "metagraph",
      ...read(100),
      range: whole,
      subnets: [row],
    };
    await write(body);
    assert.deepEqual(
      await sql(
        "SELECT burn::text AS burn FROM metagraph_epochs WHERE netuid = 28 " +
          "UNION ALL SELECT burn::text FROM metagraph_current WHERE netuid = 28",
      ),
      [{ burn: max }, { burn: max }],
    );
    await sql(
      `INSERT INTO market.pool_samples (netuid, block_number, observed_at, burn) VALUES (28, 4258440, now(), ${max})`,
    );
    assert.deepEqual(
      await sql(
        "SELECT burn::text AS burn FROM market.pool_samples WHERE netuid = 28",
      ),
      [{ burn: max }],
    );
    assert.equal(
      StateSyncSchema.safeParse({
        ...body,
        subnets: [{ ...row, burn: "18446744073709551616" }],
      }).success,
      false,
    );
  });

  // #13162: a mechanism above 0's Incentive and LastUpdate ride its
  // subnet's metagraph entry into state.mechanism_epochs and
  // state.mechanism_current (migration 0117), in the metagraph's shapes.
  test("each mechanism above 0 keeps one row an epoch and a current row", async () => {
    const withMechanism = (incentive: number[], epoch = 9) => ({
      ...subnet(12, 2, epoch),
      mechanisms: [{ mechid: 1, incentive, last_update: [7, 8] }],
    });
    const first = await write({
      family: "metagraph",
      ...read(100),
      range: whole,
      subnets: [withMechanism([0, 65_535]), subnet(1, 1)],
    });
    // Two metagraph epoch rows and the mechanism's one.
    assert.equal(first.written, 3);
    // The same epoch again writes no epoch row; a changed value moves the
    // current row.
    const same = await write({
      family: "metagraph",
      ...read(150),
      range: whole,
      subnets: [withMechanism([65_535, 0]), subnet(1, 1)],
    });
    assert.equal(same.written, 0);
    assert.deepEqual(
      await sql(
        "SELECT netuid, mechid, block_number::text AS b, epoch_block::text AS e, " +
          "incentive, last_update::text[] AS last_update FROM mechanism_current",
      ),
      [
        {
          netuid: 12,
          mechid: 1,
          b: "150",
          e: "9",
          incentive: [65_535, 0],
          last_update: ["7", "8"],
        },
      ],
    );
    assert.deepEqual(
      await sql(
        "SELECT mechid, block_number::text AS b, incentive FROM mechanism_epochs",
      ),
      [{ mechid: 1, b: "100", incentive: [0, 65_535] }],
    );
    // Mechanism 0 stays the subnet's own arrays.
    assert.deepEqual(
      await sql("SELECT incentive FROM metagraph_current WHERE netuid = 12"),
      [{ incentive: [65_535, 65_534] }],
    );
    // A subnet whose mechanism count fell leaves the current table, and a
    // subnet outside the chunk's range keeps its row.
    await write({
      family: "metagraph",
      ...read(200),
      range: { from: 12, to: 12 },
      subnets: [subnet(12, 2)],
    });
    assert.deepEqual(await sql("SELECT netuid FROM mechanism_current"), []);
    assert.deepEqual(
      await sql("SELECT count(*)::integer AS n FROM mechanism_epochs"),
      [{ n: 1 }],
    );
  });

  test("a mechanism named twice, or past the runtime's 15, is refused", () => {
    for (const mechanisms of [
      [
        { mechid: 1, incentive: [1], last_update: [1] },
        { mechid: 1, incentive: [2], last_update: [2] },
      ],
      [{ mechid: 16, incentive: [1], last_update: [1] }],
      [{ mechid: 0, incentive: [1], last_update: [1] }],
    ])
      assert.equal(
        StateSyncSchema.safeParse({
          family: "metagraph",
          ...read(100),
          range: whole,
          subnets: [{ ...subnet(12, 1), mechanisms }],
        }).success,
        false,
        JSON.stringify(mechanisms),
      );
    // A subnet at 4096 or above has no mechanism storage index at all.
    const high = (mechanisms?: unknown[]) =>
      StateSyncSchema.safeParse({
        family: "metagraph",
        ...read(100),
        range: whole,
        subnets: [{ ...subnet(4096, 1), mechanisms }],
      }).success;
    assert.equal(
      high([{ mechid: 1, incentive: [1], last_update: [1] }]),
      false,
    );
    assert.equal(high(), true);
  });

  test("stake shares are ranges over a coldkey range, exact to the share", async () => {
    const share = (coldkey: number, shares: string, netuid = 1) => ({
      coldkey: k(coldkey),
      hotkey: k(50),
      netuid,
      shares,
    });
    await write({
      family: "stake-shares",
      ...read(100),
      range: whole,
      rows: [
        share(1, "1.5"),
        share(2, "340282366920938463463374607431768211455"),
      ],
    });
    const unchanged = await write({
      family: "stake-shares",
      ...read(200),
      range: { from: k(1), to: k(1) },
      rows: [share(1, "1.50")],
    });
    assert.deepEqual(
      [unchanged.opened, unchanged.closed],
      [0, 0],
      "numeric equality ignores trailing zeros",
    );
    const moved = await write({
      family: "stake-shares",
      ...read(300),
      range: { from: k(2), to: null },
      rows: [share(2, "7", 3)],
    });
    assert.deepEqual([moved.opened, moved.closed], [1, 1]);
    assert.deepEqual(
      await sql(
        "SELECT netuid, shares::text AS shares, valid_to::text AS t FROM stake_shares ORDER BY coldkey, netuid",
      ),
      [
        { netuid: 1, shares: "1.5", t: null },
        {
          netuid: 1,
          shares: "340282366920938463463374607431768211455",
          t: "300",
        },
        { netuid: 3, shares: "7", t: null },
      ],
    );
  });

  test("hotkey alpha keeps one sorted row per subnet and epoch", async () => {
    const body = (block: number, epoch: number) => ({
      family: "hotkey-alpha",
      ...read(block),
      range: whole,
      subnets: [
        {
          netuid: 4,
          epoch_block: epoch,
          hotkeys: [k(9), k(3)],
          total_alpha: ["90", "9223372036854775807"],
          total_shares: ["9.25", "0"],
        },
      ],
    });
    assert.equal((await write(body(100, 90))).written, 1);
    assert.equal((await write(body(110, 90))).written, 0);
    assert.equal((await write(body(500, 450))).written, 1);
    assert.deepEqual(
      await sql(
        "SELECT block_number::text AS b, hotkeys[1] = decode(lpad('3', 64, '0'), 'hex') AS sorted, " +
          "total_alpha::text[] AS alpha, total_shares::text[] AS shares " +
          "FROM hotkey_alpha_epochs ORDER BY block_number",
      ),
      [
        {
          b: "100",
          sorted: true,
          alpha: ["9223372036854775807", "90"],
          shares: ["0", "9.25"],
        },
        {
          b: "500",
          sorted: true,
          alpha: ["9223372036854775807", "90"],
          shares: ["0", "9.25"],
        },
      ],
    );
  });

  test("a share count far below one is kept to its last digit, and one past the bound is refused", async () => {
    // SN24's most precise pool near finney block 9,783,000: a mantissa of
    // 261377835205146000000 times 10^-107 (#14381).
    const shares = `0.${"0".repeat(86)}261377835205146`;
    const pool = (total: string) => ({
      family: "hotkey-alpha",
      ...read(700),
      range: whole,
      subnets: [
        {
          netuid: 24,
          epoch_block: 690,
          hotkeys: [k(9)],
          total_alpha: ["1"],
          total_shares: [total],
        },
      ],
    });
    assert.equal((await write(pool(shares))).written, 1);
    assert.deepEqual(
      await sql(
        "SELECT total_shares[1]::text AS s FROM hotkey_alpha_epochs WHERE netuid = 24",
      ),
      [{ s: shares }],
    );
    const refused = pool(`0.${"0".repeat(1000)}1`);
    assert.equal(StateSyncSchema.safeParse(pool(shares)).success, true);
    assert.equal(StateSyncSchema.safeParse(refused).success, false);
  });

  test("a completed empty epoch keeps former pools out of current stake", async () => {
    const netuid = 109;
    const key = k(1);
    const hotkey = encodeAccountId32(Buffer.from(key.slice(2), "hex"))!;
    const state = { query: run(db) };
    const pools = createStateAlphaPoolsStore(state);
    const stake = createStateStakeReads(state);
    const pass = (block: number, amount?: string) => ({
      family: "hotkey-alpha",
      ...read(block),
      range: whole,
      subnets: [
        {
          netuid,
          epoch_block: block - 1,
          hotkeys: amount ? [key] : [],
          total_alpha: amount ? [amount] : [],
          total_shares: amount ? ["1.25"] : [],
        },
      ],
    });
    const prior = { ...pass(200, "9007199254740993"), historical: true };
    chainRows = [{ block_hash: HASH.slice(2), produced_ms: String(T0) }];
    await write({
      family: "stake-shares",
      ...read(300),
      range: whole,
      rows: [],
    });
    await write({ ...pass(250), subnets: [] });
    assert.equal(await pools.pools(netuid), null);
    await assert.rejects(write(prior), /unbounded historical epoch/);
    await write({ ...pass(300), chunk: { count: 2, index: 0 } });
    await assert.rejects(write(prior), /unbounded historical epoch/);
    await write({
      ...pass(300),
      chunk: { count: 2, index: 1 },
      subnets: [],
    });
    assert.equal((await write(prior)).written, 1);
    assert.equal((await write(prior)).written, 0);
    await assert.rejects(
      write({ ...pass(300, "5"), historical: true }),
      /inconsistent/,
    );
    await write({ ...pass(100, "7"), historical: true });
    const latest = (await pools.history(netuid, hotkey, { limit: 1 }))!;
    assert.equal(latest.observed_block, 300);
    assert.equal(latest.oldest_block, 100);
    assert.equal(latest.points[0]!.alpha, null);
    assert.equal(latest.points[0]!.shares, null);
    const earlier = (await pools.history(netuid, hotkey, { before: 300 }))!;
    assert.deepEqual(
      earlier.points.map((p) => [p.epoch_block, p.alpha]),
      [
        [199, "9007199254740993"],
        [99, "7"],
      ],
    );
    const current = (await pools.pools(netuid))!;
    assert.equal(current.block_number, 300);
    assert.equal(current.pool_count, 0);
    assert.equal(current.subnet_alpha, "0");
    assert.equal((await pools.holders(netuid, hotkey))!.pool, null);
    assert.deepEqual((await stake.chainHolders())!.rows, []);
    assert.equal((await stake.subnetHolders(netuid, 10))!.block, 300);
    assert.deepEqual(await sql(`${NEWEST_POOLS} SELECT * FROM pool`), []);
    await write(pass(400, "9"));
    assert.equal((await pools.pools(netuid))!.subnet_alpha, "9");
  });

  test("a held long epoch does not block a different subnet's missing epoch", async () => {
    const pool = (netuid: number, epoch_block: number, amount: string) => ({
      netuid,
      epoch_block,
      hotkeys: [k(1)],
      total_alpha: [amount],
      total_shares: ["123.00000000000000001"],
    });
    const pass = (block: number, ...subnets: ReturnType<typeof pool>[]) => ({
      family: "hotkey-alpha",
      ...read(block),
      range: whole,
      subnets,
    });
    chainRows = [{ block_hash: HASH.slice(2), produced_ms: String(T0) }];
    const held = pool(19, 110, "10");
    const changed = pool(19, 110, "20");
    await write(pass(120, held));
    await write(pass(350, changed, pool(7, 340, "3")));
    const replay = {
      ...pass(300, changed, pool(7, 290, "2")),
      historical: true,
    };
    // A newer epoch without a later row still refuses the entire group.
    await assert.rejects(
      write({
        ...replay,
        subnets: [pool(19, 210, "20"), pool(7, 290, "2")],
      }),
      /unbounded historical epoch/,
    );
    await assert.rejects(
      write({ ...pass(360, changed), historical: true }),
      /unbounded historical epoch/,
    );
    await assert.rejects(
      write({ ...pass(120, changed), historical: true }),
      /inconsistent/,
    );
    assert.equal((await write(replay)).written, 1);
    assert.equal((await write(replay)).written, 0);
    assert.deepEqual(
      await sql(
        "SELECT netuid, block_number::text AS b, total_alpha[1]::text AS a " +
          "FROM hotkey_alpha_epochs ORDER BY block_number",
      ),
      [
        { netuid: 19, b: "120", a: "10" },
        { netuid: 7, b: "300", a: "2" },
        { netuid: 7, b: "350", a: "3" },
      ],
    );
  });

  test("historical alpha fills holes without touching a live pass", async () => {
    const snapshot = (block: number, epoch = block) => ({
      family: "hotkey-alpha",
      ...read(block),
      range: whole,
      subnets: [
        {
          netuid: 7,
          epoch_block: epoch,
          hotkeys: [k(1)],
          total_alpha: ["9007199254740993"],
          total_shares: ["123.00000000000000001"],
        },
      ],
    });
    const replay = { ...snapshot(200, 190), historical: true };
    const valid = { block_hash: HASH.slice(2), produced_ms: String(T0) };
    await assert.rejects(write(replay), /block time is unverified/);
    chainRows = [{ ...valid, block_hash: OTHER_HASH.slice(2) }];
    await assert.rejects(write(replay), /STATE_SYNC_CONFLICT: block 200/);
    chainRows = [valid];
    await assert.rejects(
      write({ ...replay, block_time: T0 + 1 }),
      /block time is unverified/,
    );
    for (const bad of [
      { chunk: { count: 2, index: 0 } },
      { subnets: [] },
      {
        subnets: [
          {
            netuid: 7,
            epoch_block: 190,
            hotkeys: [],
            total_alpha: [],
            total_shares: [],
          },
        ],
      },
    ])
      await assert.rejects(write({ ...replay, ...bad }), /nonempty historical/);
    await assert.rejects(write(replay), /unbounded historical epoch/);
    await write(snapshot(400));
    await write({ ...snapshot(600), chunk: { count: 2, index: 0 } });
    const cursors = () =>
      sql(
        "SELECT w.block_number::text AS pass, w.received, o.block_number::text AS observed " +
          "FROM walks w JOIN observations o USING (family)",
      );
    const progress = await cursors();
    assert.deepEqual(progress, [
      { pass: "600", received: [0], observed: "400" },
    ]);
    await assert.rejects(write(snapshot(200, 190)), /STATE_SYNC_STALE/);
    await assert.rejects(
      write({ ...snapshot(500), historical: true }),
      /unbounded historical epoch/,
    );
    assert.deepEqual(await write(replay), {
      family: "hotkey-alpha",
      block_number: 200,
      chunk: 0,
      applied: true,
      complete: true,
      opened: 0,
      closed: 0,
      written: 1,
    });
    assert.equal((await write(replay)).applied, false);
    assert.equal(
      (await write({ ...snapshot(195, 190), historical: true })).written,
      0,
    );
    await assert.rejects(
      write({
        ...replay,
        subnets: [{ ...replay.subnets[0], total_alpha: ["1"] }],
      }),
      /inconsistent/,
    );
    assert.deepEqual(await cursors(), progress);
    assert.deepEqual(
      await sql(
        "SELECT block_number::text AS b, total_alpha[1]::text AS a, " +
          "total_shares[1]::text AS s FROM hotkey_alpha_epochs ORDER BY block_number",
      ),
      ["200", "400", "600"].map((b) => ({
        b,
        a: "9007199254740993",
        s: "123.00000000000000001",
      })),
    );
    const done = await write({
      ...snapshot(600),
      chunk: { count: 2, index: 1 },
      subnets: [],
    });
    assert.equal(done.complete, true);
  });

  test("one historical body holds many subnets, a re-registered one and root's day among them", async () => {
    const pool = (netuid: number, epoch_block: number, amount: string) => ({
      netuid,
      epoch_block,
      hotkeys: [k(netuid + 1)],
      total_alpha: [amount],
      total_shares: ["1.5"],
    });
    const pass = (block: number, ...subnets: ReturnType<typeof pool>[]) => ({
      family: "hotkey-alpha",
      ...read(block),
      range: whole,
      subnets,
    });
    chainRows = [{ block_hash: HASH.slice(2), produced_ms: String(T0) }];
    // Live: root is read once a day at its own block, subnet 5 is held by its
    // second registration, and subnet 7 has been there all along. Subnet 9 is
    // vacant, and the live lane said so once.
    await write(
      pass(900, pool(0, 900, "90"), pool(5, 880, "50"), pool(7, 870, "70")),
    );
    await write({
      ...pass(1_000),
      subnets: [
        {
          netuid: 9,
          epoch_block: 1_000,
          hotkeys: [],
          total_alpha: [],
          total_shares: [],
        },
      ],
    });
    const older = {
      ...pass(
        500,
        pool(0, 500, "9"),
        pool(5, 480, "5"),
        pool(7, 470, "7"),
        pool(9, 460, "3"),
      ),
      historical: true,
    };
    assert.equal((await write(older)).written, 4);
    assert.equal((await write(older)).written, 0);
    // Root's day before, and an older epoch of the vacant subnet.
    assert.equal(
      (
        await write({
          ...pass(200, pool(0, 200, "2"), pool(9, 190, "1")),
          historical: true,
        })
      ).written,
      2,
    );
    // A subnet with no later row at all would become its own newest reading,
    // so it refuses the whole body.
    await assert.rejects(
      write({
        ...pass(300, pool(7, 290, "6"), pool(11, 280, "1")),
        historical: true,
      }),
      /unbounded historical epoch for subnet 11/,
    );
    assert.deepEqual(
      await sql(
        "SELECT netuid, array_agg(block_number::integer ORDER BY block_number) AS blocks " +
          "FROM hotkey_alpha_epochs GROUP BY netuid ORDER BY netuid",
      ),
      [
        { netuid: 0, blocks: [200, 500, 900] },
        { netuid: 5, blocks: [500, 900] },
        { netuid: 7, blocks: [500, 900] },
        { netuid: 9, blocks: [200, 500, 1_000] },
      ],
    );
  });

  test("balance coverage learns committed history, including retries", async () => {
    const closes: number[] = [];
    let abort = false;
    const writer = createPgStateSyncStore(
      {
        read: { query: run(db) },
        transaction: (callback) =>
          db.transaction(async (tx) => {
            const query = run(tx as unknown as PGlite);
            const result = await callback({ query });
            if (abort) throw new Error("rollback after writing");
            return result;
          }),
      },
      chain,
      (time) => closes.push(time),
    );
    const batch = {
      family: "balances",
      range: whole,
      rows: [{ account: k(1), free: "11", reserved: "0", frozen: "0" }],
    };
    await writer.write(parse({ ...batch, ...read(4000500, T0 + DAY) }));
    const end = T0 + 3_600_000 - 12_000;
    const close = parse({ ...batch, ...read(4000200, end), historical: true });
    await assert.rejects(writer.write(close), /block time is unverified/);
    chainRows = [{ block_hash: HASH.slice(2), produced_ms: String(end) }];
    nextBlock = { block: 4000201, time: end + 12_000 };
    abort = true;
    await assert.rejects(writer.write(close), /rollback after writing/);
    assert.deepEqual(closes, []);
    abort = false;
    assert.equal((await writer.write(close)).written, 1);
    assert.deepEqual(closes, [end]);
    assert.equal((await writer.write(close)).applied, false);
    assert.deepEqual(closes, [end, end]);
  });

  test("only finalized UTC closes can fill older balance changes", async () => {
    const balance = (id: number, free: string) => ({
      account: k(id),
      free,
      reserved: "0",
      frozen: "0",
    });
    const batch = (block: number, time: number, rows: unknown[]) => ({
      family: "balances",
      ...read(block, time),
      range: whole,
      rows,
    });
    const close = (block: number, time: number, rows: unknown[]) => {
      chainRows = [{ block_hash: HASH.slice(2), produced_ms: String(time) }];
      nextBlock = { block: block + 1, time: time + 12_000 };
      return { ...batch(block, time, rows), historical: true };
    };
    const end = T0 + 3_600_000 - 12_000;
    const change = balance(1, "9007199254740993");
    const archived = close(4000200, end, [change]);
    await assert.rejects(write(archived), /unbounded balance/);
    await write(batch(4000500, T0 + 2 * DAY, [balance(1, "22")]));
    await write({
      ...batch(4000600, T0 + 3 * DAY, [balance(1, "33")]),
      chunk: { count: 2, index: 0 },
    });
    const progress = () =>
      sql(
        "SELECT w.block_number::text AS pass, w.received, o.block_number::text AS observed, " +
          "b.free::text AS free FROM walks w JOIN observations o USING (family) " +
          "CROSS JOIN balances b",
      );
    const before = await progress();
    assert.deepEqual(before, [
      { pass: "4000600", received: [0], observed: "4000500", free: "33" },
    ]);
    await assert.rejects(
      write({ ...archived, chunk: { count: 2, index: 0 } }),
      /nonempty balance history/,
    );
    await assert.rejects(
      write({ ...archived, rows: [] }),
      /nonempty balance history/,
    );
    await assert.rejects(
      write({ ...archived, rows: [change, change] }),
      /twice/,
    );
    await assert.rejects(
      write({ ...archived, block_hash: OTHER_HASH }),
      /STATE_SYNC_CONFLICT: block 4000200/,
    );
    await assert.rejects(
      write({ ...archived, block_time: end - 1 }),
      /block time is unverified/,
    );
    nextBlock = undefined;
    chainRows = [];
    await assert.rejects(write(archived), /block time is unverified/);
    chainRows = [{ block_hash: HASH.slice(2), produced_ms: String(end) }];
    await assert.rejects(write(archived), /unverified UTC day close/);
    nextBlock = { block: 4000201, time: end + 2 * DAY };
    await assert.rejects(write(archived), /unverified UTC day close/);
    nextBlock = { block: 4000201, time: end + 12_000 };
    await assert.rejects(
      write({ ...archived, rows: [change, balance(2, "4")] }),
      /unbounded balance/,
    );
    assert.equal((await write(archived)).written, 1);
    assert.equal((await write(archived)).applied, false);
    await assert.rejects(
      write({ ...archived, rows: [{ ...change, frozen: "1" }] }),
      /inconsistent/,
    );
    await assert.rejects(
      write(close(4000300, end + DAY, [balance(1, "99")])),
      /inconsistent/,
    );
    await assert.rejects(
      write(close(4000510, end + 2 * DAY, [balance(1, "55")])),
      /unbounded balance/,
    );
    // Account 2 was reaped before live capture. A missing row on its own
    // cannot close it. Post the explicit zero first, then its prior value.
    const reaped = close(4000200, end, [balance(2, "0")]);
    assert.equal((await write(reaped)).written, 1);
    assert.equal(
      (await write(close(4000100, end - DAY, [balance(2, "4")]))).written,
      1,
    );
    assert.equal(
      (await write(close(4000200, end, [balance(2, "0")]))).applied,
      false,
    );
    assert.deepEqual(await progress(), before);
    assert.deepEqual(
      await sql(
        "SELECT block_number::text AS b, free::text AS free FROM balance_days " +
          "ORDER BY account, day",
      ),
      [
        { b: "4000200", free: "9007199254740993" },
        { b: "4000500", free: "22" },
        { b: "4000600", free: "33" },
        { b: "4000100", free: "4" },
        { b: "4000200", free: "0" },
      ],
    );
  });

  test("only adjacent committed ranges complete a historical balance day", async () => {
    const balance = (id: number, free: string) => ({
      account: k(id),
      free,
      reserved: "0",
      frozen: "0",
    });
    const live = {
      family: "balances",
      ...read(4000500, T0 + DAY),
      range: whole,
      rows: [balance(1, "11"), balance(3, "33")],
    };
    await assert.rejects(
      write({ ...live, close_kind: "seed" }),
      /must be historical/,
    );
    await write(live);
    const end = T0 + 3_600_000 - 12_000;
    chainRows = [{ block_hash: HASH.slice(2), produced_ms: String(end) }];
    nextBlock = { block: 4000201, time: end + 12_000 };
    const seed = {
      family: "balances",
      ...read(4000200, end),
      historical: true,
      close_kind: "seed",
      range: whole,
      rows: [],
    };
    const first = {
      ...seed,
      chunk: { index: 0, count: 2 },
      range: { from: null, to: k(2) },
      rows: [balance(1, "5")],
    };
    const last = {
      ...seed,
      chunk: { index: 1, count: 2 },
      range: { from: k(3), to: null },
      rows: [balance(3, "7")],
    };
    const parts = () =>
      sql(
        "SELECT part, parts, seed, entries FROM balance_close_parts ORDER BY part",
      );
    await assert.rejects(write(seed), /invalid balance close range/);
    await assert.rejects(
      write({ ...first, rows: [] }),
      /invalid balance close range/,
    );
    await assert.rejects(
      write({ ...last, range: whole }),
      /invalid balance close range/,
    );
    await assert.rejects(
      write({ ...first, range: whole }),
      /invalid balance close range/,
    );
    await assert.rejects(write(last), /incomplete balance close/);
    // A group with a missing later anchor rolls back its receipt as well.
    await assert.rejects(
      write({ ...first, rows: [balance(2, "2")] }),
      /unbounded balance/,
    );
    assert.deepEqual(await parts(), []);
    assert.equal((await write(first)).complete, false);
    assert.equal((await write(first)).written, 0);
    await assert.rejects(
      write({ ...first, rows: [balance(1, "6")] }),
      /inconsistent/,
    );
    await assert.rejects(
      write({ ...seed, close_kind: undefined, rows: first.rows }),
      /ordered balance close/,
    );
    for (const changed of [
      { close_kind: "changes" },
      { range: { from: k(2), to: null } },
      { range: { from: k(4), to: null } },
    ])
      await assert.rejects(
        write({ ...last, ...changed }),
        /incomplete balance close/,
      );
    const start = { part: 0, parts: 2, seed: true, entries: 1 };
    assert.deepEqual(await parts(), [start]);
    assert.equal((await write(last)).complete, true);
    assert.equal((await write(last)).written, 0);
    assert.deepEqual(await parts(), [start, { ...start, part: 1 }]);
    // A no-change day is still a close. It creates no synthetic balances.
    chainRows = [{ block_hash: HASH.slice(2), produced_ms: String(end - DAY) }];
    nextBlock = { block: 4000101, time: end - DAY + 12_000 };
    const empty = {
      ...seed,
      ...read(4000100, end - DAY),
      close_kind: "changes",
    };
    assert.equal((await write(empty)).complete, true);
    assert.equal((await write(empty)).written, 0);
    assert.deepEqual(await sql("SELECT count(*)::int AS n FROM balance_days"), [
      { n: 4 },
    ]);
    assert.deepEqual(
      await sql("SELECT block_number::text AS b FROM observations"),
      [{ b: "4000500" }],
    );
  });

  test("pre-upgrade closes preserve two locks without changing live balances", async () => {
    const identity = { account: k(1), free: "11", reserved: "3" };
    const modern = { ...identity, frozen: "5" };
    const legacy = {
      ...identity,
      misc_frozen: "18446744073709551615",
      fee_frozen: "7",
    };
    const live = {
      family: "balances",
      ...read(3015236, T0 + DAY),
      range: whole,
      rows: [modern],
    };
    await assert.rejects(write({ ...live, rows: [legacy] }), /lock layout/);
    await write(live);
    const end = T0 + 3_600_000 - 12_000;
    chainRows = [{ block_hash: HASH.slice(2), produced_ms: String(end) }];
    const snapshot = (block: number, rows: unknown[]) => {
      nextBlock = { block: block + 1, time: end + 12_000 };
      return {
        ...live,
        ...read(block, end),
        historical: true,
        close_kind: "seed",
        rows,
      };
    };
    await assert.rejects(write(snapshot(3014340, [legacy])), /lock layout/);
    await assert.rejects(write(snapshot(3014339, [modern])), /lock layout/);
    await assert.rejects(write(snapshot(0, [legacy])), /lock layout/);
    const old = snapshot(3008749, [legacy]);
    await assert.rejects(
      write({ ...old, close_kind: undefined }),
      /lock layout/,
    );
    assert.throws(() => parse({ ...old, rows: [{ ...legacy, ...modern }] }));
    assert.equal((await write(old)).written, 1);
    assert.equal((await write(old)).written, 0);
    await assert.rejects(
      write({ ...old, rows: [{ ...legacy, fee_frozen: "6" }] }),
      /inconsistent/,
    );
    assert.deepEqual(
      await sql(
        "SELECT frozen, misc_frozen::text AS misc, fee_frozen::text AS fee " +
          "FROM balance_days WHERE block_number = 3008749",
      ),
      [{ frozen: null, misc: legacy.misc_frozen, fee: "7" }],
    );
    assert.deepEqual(await sql("SELECT frozen::text AS f FROM balances"), [
      { f: "5" },
    ]);
  });

  test("balances update in place and close one row per changed day", async () => {
    const balance = (account: number, free: string) => ({
      account: k(account),
      free,
      reserved: "0",
      frozen: "0",
    });
    const day1 = await write({
      family: "balances",
      ...read(100),
      range: whole,
      rows: [balance(1, "10"), balance(2, "20")],
    });
    assert.deepEqual([day1.opened, day1.closed, day1.written], [2, 0, 2]);
    // Later the same day: account 1 changes again, 2 is reaped.
    const sameDay = await write({
      family: "balances",
      ...read(150, T0 + 1_000),
      range: whole,
      rows: [balance(1, "11")],
    });
    assert.deepEqual(
      [sameDay.opened, sameDay.closed, sameDay.written],
      [1, 1, 2],
    );
    // The next day: nothing changed for 1, and 3 appears.
    const nextDay = await write({
      family: "balances",
      ...read(200, T0 + DAY),
      range: whole,
      rows: [balance(1, "11"), balance(3, "30")],
    });
    assert.deepEqual(
      [nextDay.opened, nextDay.closed, nextDay.written],
      [1, 0, 1],
    );
    assert.deepEqual(
      await sql(
        "SELECT right(encode(account, 'hex'), 1) AS a, free::text AS free, block_number::text AS b " +
          "FROM balances ORDER BY account",
      ),
      [
        { a: "1", free: "11", b: "150" },
        { a: "3", free: "30", b: "200" },
      ],
    );
    assert.deepEqual(
      await sql(
        "SELECT right(encode(account, 'hex'), 1) AS a, day::text AS day, free::text AS free, " +
          "block_number::text AS b FROM balance_days ORDER BY account, day",
      ),
      [
        { a: "1", day: "2026-12-01", free: "11", b: "150" },
        { a: "2", day: "2026-12-01", free: "0", b: "150" },
        { a: "3", day: "2026-12-02", free: "30", b: "200" },
      ],
    );
  });

  test("child keys, pending children and takes are whole-set ranges", async () => {
    const children = (proportion: string) => [
      { parent: k(1), netuid: 2, child: k(3), proportion },
    ];
    await write({
      family: "child-keys",
      ...read(100),
      children: children("18446744073709551615"),
      pending: [
        {
          parent: k(1),
          netuid: 2,
          child: k(4),
          proportion: "5",
          cool_down_block: 7_200,
        },
      ],
    });
    const applied = await write({
      family: "child-keys",
      ...read(200),
      children: children("9"),
      pending: [],
    });
    assert.deepEqual([applied.opened, applied.closed], [1, 2]);
    await write({
      family: "takes",
      ...read(100),
      delegates: [{ hotkey: k(1), take: 11_796 }],
      childkeys: [{ hotkey: k(3), netuid: 2, take: 0 }],
    });
    const takes = await write({
      family: "takes",
      ...read(200),
      delegates: [{ hotkey: k(1), take: 9_000 }],
      childkeys: [{ hotkey: k(3), netuid: 2, take: 0 }],
    });
    assert.deepEqual([takes.opened, takes.closed], [1, 1]);
    assert.deepEqual(
      await sql(
        "SELECT (SELECT count(*)::integer FROM child_keys) AS children, " +
          "(SELECT count(*)::integer FROM pending_child_keys WHERE valid_to IS NULL) AS pending, " +
          "(SELECT take FROM delegate_takes WHERE valid_to IS NULL) AS take",
      ),
      [{ children: 2, pending: 0, take: 9_000 }],
    );
  });
});

describe("0089 gives each parameter name its scope", () => {
  const migration = (name: string) =>
    readFileSync(
      new URL(`../migrations/postgres/${name}`, import.meta.url),
      "utf8",
    );
  const before = async () => {
    const db = new PGlite();
    for (const name of [
      "0060_subnet_emission_state.sql",
      "0061_subnet_commitments.sql",
      "0070_state_subnets_and_stake.sql",
      "0073_state_chain_census.sql",
    ])
      await db.exec(migration(name));
    // The rows the pre-0089 writers left: a hyperparameter, a chain
    // parameter, a (subnet, account) item, and a name nothing logs.
    await db.exec(
      "INSERT INTO state.hyperparams (id, name, kind) VALUES " +
        "(1, 'tempo', 'u16'), (2, 'emission_gate_bar', 'u64f64'), " +
        "(3, 'voting_power', 'u64'), (4, 'unlogged', 'u32');" +
        "INSERT INTO state.subnet_hyperparams (netuid, param, valid_from, value) VALUES (1, 1, 10, 360);" +
        "INSERT INTO state.chain_params (param, valid_from, value) VALUES (2, 10, 1);" +
        "INSERT INTO state.subnet_account_epochs " +
        '(netuid, item, block_number, block_time, epoch_block, accounts, "values") ' +
        "VALUES (1, 3, 10, now(), 10, '{}', '{}');",
    );
    return db;
  };

  test("held rows are classified by the log that names them, and nothing else moves", async () => {
    const db = await before();
    await db.exec(migration("0089_state_param_scopes.sql"));
    assert.deepEqual(
      (
        await db.query(
          "SELECT id, scope, name, kind FROM state.hyperparams ORDER BY id",
        )
      ).rows,
      [
        { id: 1, scope: "hyperparameter", name: "tempo", kind: "u16" },
        { id: 2, scope: "storage", name: "emission_gate_bar", kind: "u64f64" },
        { id: 3, scope: "storage", name: "voting_power", kind: "u64" },
        { id: 4, scope: "storage", name: "unlogged", kind: "u32" },
      ],
    );
    // A spelling may now repeat across scopes, never within one.
    await db.exec(
      "INSERT INTO state.hyperparams (id, scope, name, kind) VALUES (5, 'storage', 'tempo', 'u16')",
    );
    await assert.rejects(
      db.exec(
        "INSERT INTO state.hyperparams (id, scope, name, kind) VALUES (6, 'storage', 'tempo', 'u64')",
      ),
      /hyperparams_scope_name_key/,
    );
    await assert.rejects(
      db.exec(
        "INSERT INTO state.hyperparams (id, name, kind) VALUES (7, 'scopeless', 'u16')",
      ),
      /null value in column "scope"/,
    );
  });

  test("a row both a hyperparameter log and a storage log name stops the migration", async () => {
    const db = await before();
    await db.exec(
      "INSERT INTO state.chain_params (param, valid_from, value) VALUES (1, 10, 360)",
    );
    await assert.rejects(
      db.exec(migration("0089_state_param_scopes.sql")),
      /parameter tempo is named by both the subnet hyperparameter log and a storage log/,
    );
  });
});

describe("the writer's edges", () => {
  const body = parse({
    family: "takes",
    ...read(5),
    delegates: [],
    childkeys: [],
  });
  const halfOf = (family: object) =>
    parse({ ...family, ...read(5), chunk: { index: 0, count: 2 } });

  test("a walk rendered as text is read, and a statement with no answer wrote nothing", async () => {
    const calls: string[] = [];
    const tx: StateSyncQuery = {
      async query<T>(text: string) {
        calls.push(text);
        if (text.includes("FROM walks"))
          return [
            {
              block_number: "5",
              block_hash: "ab".repeat(32),
              chunks: 2,
              received: "{1}",
            },
          ] as T[];
        return [] as T[];
      },
    };
    const store = createPgStateSyncStore(
      { read: tx, transaction: (callback) => callback(tx) },
      { query: async <T>() => [] as T[] },
    );
    assert.deepEqual(
      await store.write(
        halfOf({ family: "takes", delegates: [], childkeys: [] }),
      ),
      {
        family: "takes",
        block_number: 5,
        chunk: 0,
        applied: true,
        complete: false,
        opened: 0,
        closed: 0,
        written: 0,
      },
    );
    const balances = await store.write(
      halfOf({ family: "balances", range: whole, rows: [] }),
    );
    assert.deepEqual([balances.opened, balances.written], [0, 0]);
    // A walk already holding the chunk returns before any write.
    const held = createPgStateSyncStore(
      {
        read: tx,
        transaction: (callback) =>
          callback({
            query: async <T>(text: string) =>
              (text.includes("FROM walks")
                ? [
                    {
                      block_number: "5",
                      block_hash: "ab".repeat(32),
                      chunks: 1,
                      received: [0],
                    },
                  ]
                : []) as T[],
          }),
      },
      { query: async <T>() => [] as T[] },
    );
    assert.deepEqual(
      [(await held.write(body)).applied, (await held.write(body)).complete],
      [false, true],
    );
  });

  test("the binding is absent, malformed or a store", () => {
    assert.equal(selectedStateSyncStore(undefined), null);
    assert.equal(selectedStateSyncStore({}), null);
    for (const value of [null, {}, { write: 1 }])
      assert.throws(
        () => selectedStateSyncStore({ STATE_SYNC_STORE: value }),
        /Invalid native state sync store/,
      );
    const store = { write: async () => ({}) };
    assert.equal(selectedStateSyncStore({ STATE_SYNC_STORE: store }), store);
  });
});

describe("POST /api/v1/internal/state-sync/{family}", () => {
  const SECRET = "state-secret";
  const URL_BASE = "https://api.test/api/v1/internal/state-sync/";
  const TAKES = {
    family: "takes",
    ...read(5),
    delegates: [],
    childkeys: [],
  };
  const request = (
    body: string | null,
    headers: Record<string, string> = {
      "x-state-snapshot-sync-token": SECRET,
    },
    family = "takes",
  ) =>
    new Request(`${URL_BASE}${family}`, {
      method: "POST",
      headers,
      ...(body === null ? {} : { body }),
    });
  const receipt = {
    family: "takes",
    block_number: 5,
    chunk: 0,
    applied: true,
    complete: true,
    opened: 0,
    closed: 0,
    written: 0,
  };
  const env = (store: unknown = { write: async () => receipt }) => ({
    STATE_SNAPSHOT_SYNC_SECRET: SECRET,
    STATE_SYNC_STORE: store,
  });
  const answer = async (response: Response) => [
    response.status,
    await response.json(),
  ];

  test("plans require the subnet reader and decline if unavailable", async () => {
    const get = new Request(URL_BASE + "subnets", {
      headers: request(null).headers,
    });
    assert.equal((await handleStateSync(get, env(), "balances")).status, 405);
    assert.equal((await handleStateSync(get, env(), "subnets")).status, 503);
    assert.equal((await handleStateSync(get, env({}), "subnets")).status, 503);
  });

  test("the path names a family", () => {
    assert.equal(
      stateSyncFamily(`/api/v1/internal/state-sync/balances`),
      "balances",
    );
    assert.equal(stateSyncFamily(`/api/v1/internal/state-sync/`), null);
    assert.equal(
      stateSyncFamily(`/api/v1/internal/state-snapshot-sync/x`),
      null,
    );
  });

  test("an authenticated chunk is written and its receipt answered", async () => {
    assert.deepEqual(
      await answer(
        await handleStateSync(request(JSON.stringify(TAKES)), env(), "takes"),
      ),
      [200, { ok: true, ...receipt }],
    );
  });

  test("every refusal names its reason", async () => {
    const cases: [Promise<Response>, number, RegExp][] = [
      [handleStateSync(request("{}"), env(), "nope"), 404, /unknown/],
      [
        handleStateSync(request("{}"), { STATE_SYNC_STORE: {} }, "takes"),
        503,
        /not provisioned/,
      ],
      [handleStateSync(request("{}", {}), env(), "takes"), 401, /valid/],
      [
        handleStateSync(
          request("{}", {
            "x-state-snapshot-sync-token": SECRET,
            "content-length": String(STATE_SYNC_MAX_BYTES + 1),
          }),
          env(),
          "takes",
        ),
        413,
        /byte limit/,
      ],
      [
        handleStateSync(
          request("{}", {
            "x-state-snapshot-sync-token": SECRET,
            "content-length": "12abc",
          }),
          env(),
          "takes",
        ),
        413,
        /byte limit/,
      ],
      [handleStateSync(request(null), env(), "takes"), 400, /one complete/],
      [handleStateSync(request("{nope"), env(), "takes"), 400, /JSON/],
      [
        handleStateSync(request(JSON.stringify(TAKES)), env(), "balances"),
        400,
        /complete balances chunk \(family: expected balances\)/,
      ],
      [
        handleStateSync(
          request(JSON.stringify(TAKES)),
          env({ write: 1 }),
          "takes",
        ),
        503,
        /misconfigured/,
      ],
      [
        handleStateSync(
          request(JSON.stringify(TAKES)),
          { STATE_SNAPSHOT_SYNC_SECRET: SECRET },
          "takes",
        ),
        503,
        /unavailable/,
      ],
    ];
    for (const [response, status, error] of cases) {
      const [got, json] = await answer(await response);
      assert.equal(got, status);
      assert.match((json as { error: string }).error, error);
    }
  });

  test("a body past the byte limit is cut off while it streams", async () => {
    const big = "x".repeat(STATE_SYNC_MAX_BYTES + 1);
    const response = await handleStateSync(
      new Request(`${URL_BASE}takes`, {
        method: "POST",
        headers: { "x-state-snapshot-sync-token": SECRET },
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(big));
            controller.close();
          },
        }),
        duplex: "half",
      } as RequestInit),
      env(),
      "takes",
    );
    assert.equal(response.status, 413);
    const invalid = await handleStateSync(
      new Request(`${URL_BASE}takes`, {
        method: "POST",
        headers: { "x-state-snapshot-sync-token": SECRET },
        body: new Uint8Array([0xff, 0xfe]),
      }),
      env(),
      "takes",
    );
    assert.equal(invalid.status, 400);
  });

  test("a store's refusal maps to its status, and a fault is reported", async () => {
    const errors: unknown[] = [];
    const failing = (message: unknown) => ({
      write: async () => {
        throw message;
      },
    });
    for (const [thrown, status, error] of [
      [
        new Error("STATE_SYNC_INVALID: row 0 is outside"),
        400,
        "row 0 is outside",
      ],
      [
        new Error("STATE_SYNC_STALE: takes holds a pass at 9"),
        409,
        "takes holds a pass at 9",
      ],
      [new Error("STATE_SYNC_CONFLICT: block 5 is ff"), 409, "block 5 is ff"],
      [
        new Error("connection reset"),
        503,
        "state sync chunk was not written; retry the same chunk",
      ],
      [
        "not an error",
        503,
        "state sync chunk was not written; retry the same chunk",
      ],
    ] as const) {
      const response = await handleStateSync(
        request(JSON.stringify(TAKES)),
        env(failing(thrown)),
        "takes",
        { onError: async (error) => errors.push(error) },
      );
      assert.deepEqual(await answer(response), [status, { error }]);
    }
    assert.equal(errors.length, 2);
    // A malformed binding is reported too, and a failing reporter is ignored.
    const misconfigured = await handleStateSync(
      request(JSON.stringify(TAKES)),
      env({}),
      "takes",
      {
        onError: async () => {
          throw new Error("reporter down");
        },
      },
    );
    assert.equal(misconfigured.status, 503);
    const fault = await handleStateSync(
      request(JSON.stringify(TAKES)),
      env(failing(new Error("boom"))),
      "takes",
    );
    assert.equal(fault.status, 503);
  });
});
