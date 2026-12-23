import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { beforeEach, test } from "vitest";
import {
  CHAIN_CORE_HEADER_SCAN_BLOCKS,
  createPgChainCore,
  decimalToRao,
  mergeCoverage,
  producedAtMs,
  statementLabel,
  type ChainCoreDatabase,
} from "../src/chain-core-pg.ts";
import {
  parseChainDetailSync,
  type ChainDetailSyncRows,
} from "../src/chain-detail-sync-payload.ts";
import { encodeAccountId32 } from "../src/ss58.ts";
import {
  CHAIN_DETAIL_SYNC_MAX_BODY_BYTES,
  CHAIN_DETAIL_SYNC_MAX_ROWS,
} from "../src/sync-batch-limits.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";

const migration = readFileSync(
  new URL("../migrations/postgres/0057_chain_core.sql", import.meta.url),
  "utf8",
);
const reads = readFileSync(
  new URL("../migrations/postgres/0058_chain_core_reads.sql", import.meta.url),
  "utf8",
);
const later = [
  "0059_chain_core_block_time.sql",
  "0067_chain_core_block_headers.sql",
].map((name) =>
  readFileSync(
    new URL(`../migrations/postgres/${name}`, import.meta.url),
    "utf8",
  ),
);

const key = (fill: number) => new Uint8Array(32).fill(fill);
const pallet = (() => {
  const bytes = new Uint8Array(32);
  bytes.set([0x6d, 0x6f, 0x64, 0x6c], 0); // "modl"
  bytes.set(new TextEncoder().encode("subtensr"), 4);
  return bytes;
})();
const ALICE = encodeAccountId32(key(1))!;
const BOB = encodeAccountId32(key(2))!;
const SUBNET_ACCOUNT = encodeAccountId32(pallet)!;
const hash = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;
const MS = 1_795_783_140_000;

function batch(
  numbers: number[],
  options: { hash?: (n: number) => string } = {},
): ChainDetailSyncRows {
  const blockRows = numbers.map((n) => ({
    block_number: n,
    block_hash: (options.hash ?? hash)(n),
    spec_version: 490,
    observed_at: MS + n,
  }));
  const extrinsicRows = numbers.flatMap((n) => [
    {
      block_number: n,
      extrinsic_index: 0,
      extrinsic_hash: hash(n + 1_000_000),
      signer: null,
      call_module: "Timestamp",
      call_function: "set",
      success: 1,
      fee_tao: "0",
      tip_tao: "0",
      call_args: JSON.stringify([
        { name: "now", type: "Compact<u64>", value: MS + n * 12_000 },
      ]),
      observed_at: MS,
    },
    {
      block_number: n,
      extrinsic_index: 1,
      extrinsic_hash: hash(n + 2_000_000),
      signer: ALICE,
      call_module: "SubtensorModule",
      call_function: "add_stake",
      success: 1,
      fee_tao: "0.00010432",
      tip_tao: "0",
      call_args: "[]",
      observed_at: MS,
    },
  ]);
  const chainEventRows = numbers.flatMap((n) => [
    {
      block_number: n,
      event_index: 0,
      pallet: "Balances",
      method: "Deposit",
      args: "[]",
      phase: "Initialization",
      extrinsic_index: null,
      observed_at: MS,
    },
    {
      block_number: n,
      event_index: 1,
      pallet: "SubtensorModule",
      method: "StakeAdded",
      args: "[]",
      phase: "ApplyExtrinsic",
      extrinsic_index: 1,
      observed_at: MS,
    },
    {
      block_number: n,
      event_index: 2,
      pallet: "Balances",
      method: "Withdraw",
      args: "[]",
      phase: "ApplyExtrinsic",
      extrinsic_index: 1,
      observed_at: MS,
    },
  ]);
  const accountEventRows = numbers.flatMap((n) => [
    // The per-block emission into a subnet's pallet account: not indexed.
    {
      block_number: n,
      event_index: 0,
      extrinsic_index: null,
      event_kind: "Deposit",
      hotkey: null,
      coldkey: SUBNET_ACCOUNT,
      netuid: null,
      uid: null,
      amount_tao: "0.000350795",
      alpha_amount: null,
      observed_at: MS,
    },
    {
      block_number: n,
      event_index: 1,
      extrinsic_index: 1,
      event_kind: "StakeAdded",
      hotkey: BOB,
      coldkey: ALICE,
      netuid: 7,
      uid: null,
      amount_tao: "21000000.123456789",
      alpha_amount: "12.5",
      observed_at: MS,
    },
    // A user's own fee withdrawal is indexed.
    {
      block_number: n,
      event_index: 2,
      extrinsic_index: 1,
      event_kind: "Withdraw",
      hotkey: null,
      coldkey: ALICE,
      netuid: null,
      uid: null,
      amount_tao: "0.00010432",
      alpha_amount: null,
      observed_at: MS,
    },
  ]);
  return {
    blockRows,
    extrinsicRows,
    chainEventRows,
    accountEventRows,
    head: Math.max(...numbers),
  };
}

let db: PGlite;
let core: ReturnType<typeof createPgChainCore>;
let logged: string[];

beforeEach(async () => {
  db = new PGlite();
  await db.exec(migration);
  await db.exec(reads);
  for (const file of later) await db.exec(file);
  const database: ChainCoreDatabase = {
    transaction: (callback) =>
      db.transaction((tx) =>
        callback({
          query: async (text, values = []) =>
            (await tx.query(toPositionalPlaceholders(text), values))
              .rows as never,
        }),
      ),
  };
  logged = [];
  core = createPgChainCore(database, (line) => void logged.push(line));
});

const upgrade509 =
  "0xbd9bc2228e256eec5071be3a1dc571fde49c36a173bfb426ed7c6421a68766bc";

test("the 509 correction changes only the matching Finney header and is idempotent", async () => {
  const fix = readFileSync(
    new URL(
      "../migrations/postgres/0141_finney_509_post_state.sql",
      import.meta.url,
    ),
    "utf8",
  );
  const apply = () => db.exec(`BEGIN; ${fix} COMMIT;`);
  await apply();
  await db.exec(`
    INSERT INTO chain.blocks (network_id, block_number, block_hash, spec_version,
      extrinsic_count, event_count, fee_rao, tip_rao, observed_at)
    SELECT net, 9750433, decode('${upgrade509.slice(2)}', 'hex'), 508, 3, 500, 7, 9, now()
    FROM (VALUES ('finney'), ('testnet')) t(net);
  `);
  const versions = async () =>
    (
      await db.query(
        "SELECT spec_version FROM chain.blocks ORDER BY network_id",
      )
    ).rows;
  await apply();
  await apply();
  assert.deepEqual(await versions(), [
    { spec_version: 509 },
    { spec_version: 508 },
  ]);
  await db.exec("UPDATE chain.blocks SET spec_version = 507");
  await apply();
  assert.deepEqual(await versions(), [
    { spec_version: 507 },
    { spec_version: 507 },
  ]);
  await db.exec(
    "UPDATE chain.blocks SET spec_version = 508, block_hash = sha256('wrong'::bytea)",
  );
  await apply();
  assert.deepEqual(await versions(), [
    { spec_version: 508 },
    { spec_version: 508 },
  ]);
});

test("the ten upgrade blocks are held under the version that executed them, and no other changes", async () => {
  const read = (name: string) =>
    readFileSync(
      new URL(`../migrations/postgres/${name}`, import.meta.url),
      "utf8",
    );
  await db.exec(read("0149_chain_runtime_metadata.sql"));
  // [the block, held before, the version that executed it]
  const ten = [
    [9_638_795, 498, 497],
    [9_679_903, 499, 498],
    [9_695_241, 502, 501],
    [9_729_425, 506, 502],
    [9_730_747, 507, 506],
    [9_737_440, 508, 507],
    [9_750_433, 509, 508],
    [9_751_811, 600, 509],
    [9_773_892, 601, 600],
    [9_781_144, 602, 601],
  ] as const;
  const held = async (rows: readonly (readonly [number, number])[]) => {
    await db.exec("DELETE FROM chain.runtime_metadata");
    await db.exec("DELETE FROM chain.blocks");
    for (const [block, version] of rows) {
      await db.query("SELECT chain.ensure_partitions('finney', $1, $1)", [
        block,
      ]);
      await db.query(
        `INSERT INTO chain.blocks (network_id, block_number, block_hash, spec_version,
           extrinsic_count, event_count, fee_rao, tip_rao, observed_at)
         VALUES ('finney', $1::bigint, sha256($1::text::bytea), $2, 3, 5, 7, 9, 'epoch')`,
        [block, version],
      );
    }
    await db.exec(`INSERT INTO chain.runtime_metadata (network_id, block_number, block_hash,
        spec_version, metadata_sha256, metadata_bytes, metadata_gzip)
      SELECT 'finney', block_number, block_hash, spec_version, sha256('m'), 1, 'm' FROM chain.blocks`);
  };
  const state = async () => {
    const { rows } = await db.query<Record<string, unknown>>(
      "SELECT block_number::integer AS block, spec_version, to_jsonb(b) - 'spec_version' AS rest FROM chain.blocks b ORDER BY 1",
    );
    const metadata = await db.query<{ block: number }>(
      "SELECT block_number::integer AS block FROM chain.runtime_metadata ORDER BY 1",
    );
    return {
      versions: rows.map((row) => [row.block, row.spec_version]),
      rest: rows.map((row) => row.rest),
      metadata: metadata.rows.map((row) => row.block),
    };
  };
  const correct = () =>
    db.exec(`BEGIN; ${read("0151_chain_upgrade_block_version.sql")} COMMIT;`);

  // Each with the blocks around it, and an upgrade that is not among them.
  const around = (block: number, version: number, executed: number) =>
    [
      [block - 1, executed],
      [block, version],
      [block + 1, version],
    ] as const;
  const other = around(9_700_000, 505, 502);
  await held([
    ...ten.flatMap(([block, before, executed]) =>
      around(block, before, executed),
    ),
    ...other,
  ]);
  const before = await state();
  await correct();
  const after = await state();
  const executedAt = new Map<unknown, number>(
    ten.map(([block, , executed]) => [block, executed]),
  );
  assert.deepEqual(
    after.versions,
    before.versions.map(([block, version]) => [
      block,
      executedAt.get(block) ?? version,
    ]),
  );
  assert.deepEqual(after.rest, before.rest, "no other column changes");
  assert.deepEqual(
    after.metadata,
    before.metadata.filter((block) => !executedAt.has(block)),
  );
  await correct();
  assert.deepEqual(await state(), after);

  // Not where the row or the block before it is held as something else.
  const unlike = [
    [9_638_794, 497],
    [9_638_795, 497],
    [9_679_902, 497],
    [9_679_903, 499],
    [9_695_241, 502],
  ] as const;
  await held(unlike);
  await correct();
  assert.deepEqual((await state()).versions, unlike);
  assert.equal((await state()).metadata.length, unlike.length);
});

test("the writer keeps the version it is given for the 509 upgrade block", async () => {
  const height = 9_750_433;
  const rows = batch([height - 1, height], {
    hash: (n) => (n === height ? upgrade509 : hash(n)),
  });
  for (const row of rows.blockRows) row.spec_version = 508;
  await core.write("finney", rows);
  assert.deepEqual(
    (
      await db.query(
        "SELECT spec_version FROM chain.blocks ORDER BY block_number",
      )
    ).rows,
    [{ spec_version: 508 }, { spec_version: 508 }],
  );
});

test("early stake totals are recovered once from covered raw events", async () => {
  await db.exec(`
    SELECT chain.ensure_partitions('finney', 3014339, 3014341);
    INSERT INTO chain.blocks (network_id, block_number, block_hash, spec_version, extrinsic_count,
      event_count, fee_rao, tip_rao, observed_at, native_transfer_rao, stake_flow_rao, economics_complete)
    SELECT 'finney', n, sha256(n::text::bytea), CASE WHEN n = 3014339 THEN 148 ELSE 149 END,
      1, CASE WHEN n = 3014341 THEN 2 ELSE 1 END, 0, 0, now(), 12, 0, true
    FROM generate_series(3014339, 3014341) n;
    INSERT INTO chain.event_kinds (pallet, name)
    VALUES ('SubtensorModule', 'StakeRemoved'), ('SubtensorModule', 'StakeAdded'), ('Other', 'StakeAdded');
    INSERT INTO chain.events (network_id, block_number, event_index, kind, phase, args)
    SELECT 'finney', n, i, kind, 2, jsonb_build_array(jsonb_build_array(array_fill(1, ARRAY[32])), amount)
    FROM (VALUES
      (3014339, 0, 'SubtensorModule', 'StakeRemoved', 16477770),
      (3014340, 0, 'Other', 'StakeAdded', 500000000),
      (3014341, 0, 'SubtensorModule', 'StakeRemoved', 400000000),
      (3014341, 1, 'SubtensorModule', 'StakeAdded', 9007199254740993)
    ) t(n, i, pallet, name, amount) JOIN chain.event_kinds USING (pallet, name);
  `);
  await db.exec(
    readFileSync(
      new URL(
        "../migrations/postgres/0139_chain_legacy_stake.sql",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  const step = async () =>
    (await db.query("SELECT chain.fill_legacy_stake() AS advanced")).rows;
  assert.deepEqual(await step(), [{ advanced: false }]);
  await db.exec(`
    INSERT INTO chain.coverage (network_id, family, complete_from, complete_through)
    VALUES ('finney', 'events', 3014339, 3014341), ('finney', 'blocks', 3014339, 3014341);
    UPDATE chain.legacy_stake_fill SET first_block = 3014339, pending_through = 3014341;
    UPDATE chain.blocks SET event_count = 3 WHERE block_number = 3014341;
  `);
  await assert.rejects(step(), /Incomplete Finney block or event vector/);
  assert.deepEqual(
    (
      await db.query(
        "SELECT sum(stake_flow_rao)::text AS total FROM chain.blocks",
      )
    ).rows,
    [{ total: "0" }],
  );
  await db.exec(
    "UPDATE chain.blocks SET event_count = 2 WHERE block_number = 3014341",
  );
  assert.deepEqual(await step(), [{ advanced: true }]);
  assert.deepEqual(await step(), [{ advanced: false }]);
  const rows = async () =>
    (
      await db.query(
        "SELECT stake_flow_tao, economic_activity_tao FROM chain.block_rows ORDER BY block_number",
      )
    ).rows;
  const expected = [
    { stake_flow_tao: "0.01647777", economic_activity_tao: "0.016477782" },
    { stake_flow_tao: "0", economic_activity_tao: "0.000000012" },
    {
      stake_flow_tao: "9007199.654740993",
      economic_activity_tao: "9007199.654741005",
    },
  ];
  assert.deepEqual(await rows(), expected);
  await db.exec("UPDATE chain.legacy_stake_fill SET pending_through = 3014341");
  assert.deepEqual(await step(), [{ advanced: true }]);
  assert.deepEqual(await rows(), expected);
  await db.exec(`
    UPDATE chain.legacy_stake_fill SET pending_through = 3014341;
    UPDATE chain.blocks SET stake_flow_rao = 0 WHERE block_number = 3014341;
    UPDATE chain.events SET args = '[[],null]' WHERE block_number = 3014341 AND event_index = 1;
  `);
  assert.deepEqual(await step(), [{ advanced: true }]);
  assert.deepEqual((await rows()).at(-1), {
    stake_flow_tao: null,
    economic_activity_tao: null,
  });
  assert.deepEqual(
    (
      await db.query(
        "SELECT repaired::int, unknown::int FROM chain.legacy_stake_fill",
      )
    ).rows,
    [{ repaired: 2, unknown: 1 }],
  );
});

test("a write's statements are timed under the table they write or read", () => {
  assert.equal(
    statementLabel("INSERT INTO chain.events (network_id) SELECT 1"),
    "chain.events",
  );
  assert.equal(
    statementLabel(
      "\n    INSERT INTO chain.blocks AS held (network_id) SELECT 1",
    ),
    "chain.blocks",
  );
  assert.equal(
    statementLabel("UPDATE chain.blocks b SET fee_rao = 1"),
    "chain.blocks",
  );
  assert.equal(
    statementLabel("SELECT chain.ensure_partitions(?, ?, ?)"),
    "select chain.ensure_partitions",
  );
  assert.equal(
    statementLabel(
      "SELECT family FROM chain.coverage WHERE network_id = ? FOR UPDATE",
    ),
    "select chain.coverage",
  );
  assert.equal(
    statementLabel("SET LOCAL synchronous_commit = off"),
    "set local",
  );
});

test("each batch written logs where its write spent its time", async () => {
  await core.write("finney", batch([100, 101]));
  assert.equal(logged.length, 1, logged.join("\n"));
  const timing = JSON.parse(logged[0]!) as {
    event: string;
    blocks: number;
    below: boolean;
    total_ms: number;
    statements_ms: Record<string, number>;
  };
  assert.equal(timing.event, "chain-core-write-timing");
  assert.equal(timing.blocks, 2);
  assert.equal(timing.below, false);
  for (const label of [
    "chain.accounts",
    "chain.blocks",
    "chain.extrinsics",
    "chain.events",
    "chain.account_events",
    "chain.coverage",
    "select chain.coverage",
    "commit",
  ])
    assert.ok(label in timing.statements_ms, label);
  const parts = Object.values(timing.statements_ms);
  assert.ok(parts.every((ms) => ms >= 0));
  // The parts are the whole: each is rounded to a tenth, the total too.
  const spent = parts.reduce((sum, ms) => sum + ms, 0);
  assert.ok(
    Math.abs(spent - timing.total_ms) <= 0.05 * (parts.length + 1),
    `${spent} vs ${timing.total_ms}`,
  );

  // An empty batch writes nothing, and logs nothing.
  await core.write("finney", {
    blockRows: [],
    extrinsicRows: [],
    chainEventRows: [],
    accountEventRows: [],
  });
  assert.equal(logged.length, 1);
});

const one = async <T>(text: string, values: unknown[] = []) =>
  (await db.query<T>(text, values)).rows[0];

test("a batch lands typed, and re-sending it changes nothing", async () => {
  const first = await core.write("finney", batch([100, 101]));
  assert.deepEqual(
    { ...first, coverage: first.coverage },
    {
      blocks: 2,
      extrinsics: 4,
      events: 6,
      accountEvents: 4,
      accounts: 3,
      coverage: { from: 100, through: 101 },
      below: false,
    },
  );
  const block = await one<{
    block_hash: Uint8Array;
    produced_at: Date;
    fee_rao: string;
    extrinsic_count: number;
  }>(
    "SELECT block_hash, produced_at, fee_rao::text, extrinsic_count FROM chain.blocks WHERE block_number = 101",
  );
  assert.equal(
    Buffer.from(block.block_hash).toString("hex"),
    hash(101).slice(2),
  );
  assert.equal(block.produced_at.getTime(), MS + 101 * 12_000);
  assert.equal(block.fee_rao, "104320");
  assert.equal(block.extrinsic_count, 2);
  const stake = await one<{
    amount_rao: string;
    alpha_rao: string;
    coldkey: string;
    hotkey: string;
    netuid: number;
  }>(
    `SELECT e.amount_rao::text, e.alpha_rao::text, c.ss58 AS coldkey, h.ss58 AS hotkey, e.netuid
     FROM chain.account_events e JOIN chain.accounts c ON c.account = e.coldkey JOIN chain.accounts h ON h.account = e.hotkey
     WHERE e.block_number = 100 AND e.event_index = 1`,
  );
  // 21M TAO is past JavaScript's safe integers; it lands exact.
  assert.deepEqual(stake, {
    amount_rao: "21000000123456789",
    alpha_rao: "12500000000",
    coldkey: ALICE,
    hotkey: BOB,
    netuid: 7,
  });
  const counts = async () =>
    one<{ b: number; x: number; e: number; a: number; k: number; c: number }>(
      `SELECT (SELECT count(*)::int FROM chain.blocks) b, (SELECT count(*)::int FROM chain.extrinsics) x,
         (SELECT count(*)::int FROM chain.events) e, (SELECT count(*)::int FROM chain.account_events) a,
         (SELECT count(*)::int FROM chain.accounts) k, (SELECT count(*)::int FROM chain.calls) c`,
    );
  const before = await counts();
  await core.write("finney", batch([100, 101]));
  assert.deepEqual(await counts(), before);
  // The re-send drew no identity value: the next new call is id 3.
  await core.write("finney", {
    ...batch([102]),
    extrinsicRows: batch([102]).extrinsicRows.map((row, i) =>
      i === 1 ? { ...row, call_function: "remove_stake" } : row,
    ),
  });
  assert.equal(
    (
      await one<{ max: number }>(
        "SELECT max(call)::int AS max FROM chain.calls",
      )
    ).max,
    3,
  );
});

test("a re-posted block held whole writes none of its extrinsics or events, only the account events it lacks; any count that differs takes the old path, logged", async () => {
  // The first post lacked the fee withdrawals (event 2), as an older
  // parser's account index did; the re-post lane sends the blocks again.
  const full = batch([100, 101]);
  await core.write("finney", {
    ...full,
    accountEventRows: full.accountEventRows.filter(
      (row) => row.event_index !== 2,
    ),
  });
  const statements: { text: string; values: unknown[] }[] = [];
  const warned: Record<string, unknown>[] = [];
  const recording = createPgChainCore(
    {
      transaction: (callback) =>
        db.transaction((tx) =>
          callback({
            query: async (text, values = []) => {
              statements.push({ text, values });
              return (await tx.query(toPositionalPlaceholders(text), values))
                .rows as never;
            },
          }),
        ),
    },
    (line) => {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      if (parsed.event === "chain-core-held-block-mismatch")
        warned.push(parsed);
    },
  );
  /** The blocks each insert into `table` wrote rows of. */
  const written = (table: string) =>
    statements
      .filter(({ text }) => text.includes(`INSERT INTO ${table} `))
      .flatMap(({ values }) => (values[1] as string[]).map(Number));
  const keys = () =>
    statements
      .filter(({ text }) => text.includes("INSERT INTO chain.account_events "))
      .flatMap(({ values }) =>
        (values[1] as string[]).map(
          (n, i) => `${n}:${(values[2] as string[])[i]}`,
        ),
      );
  const count = async (table: string, n: number) =>
    (
      await one<{ c: number }>(
        `SELECT count(*)::int AS c FROM ${table} WHERE block_number = $1`,
        [n],
      )
    ).c;

  // Blocks 100 and 101 again, beside block 102, new.
  const outcome = await recording.write("finney", batch([100, 101, 102]));
  assert.deepEqual(new Set(written("chain.events")), new Set([102]));
  assert.deepEqual(new Set(written("chain.extrinsics")), new Set([102]));
  assert.deepEqual(keys().sort(), ["100:2", "101:2", "102:1", "102:2"]);
  for (const n of [100, 101, 102]) {
    assert.equal(await count("chain.events", n), 3);
    assert.equal(await count("chain.extrinsics", n), 2);
    assert.equal(await count("chain.account_events", n), 2);
  }
  assert.deepEqual(outcome.coverage, { from: 100, through: 102 });
  // Its counts are still the batch's rows, and nothing differed.
  assert.equal(outcome.events, 9);
  assert.deepEqual(warned, []);

  // A block of no extrinsics and no events is whole when held, and a
  // batch whose held blocks lie far apart counts those blocks' rows alone.
  const bare = {
    ...batch([5_000]),
    extrinsicRows: [],
    chainEventRows: [],
    accountEventRows: [],
  };
  await recording.write("finney", bare);
  statements.length = 0;
  await recording.write("finney", {
    ...batch([100, 5_000]),
    extrinsicRows: batch([100]).extrinsicRows,
    chainEventRows: batch([100]).chainEventRows,
    accountEventRows: batch([100]).accountEventRows,
  });
  assert.deepEqual(written("chain.events"), []);
  assert.deepEqual(written("chain.extrinsics"), []);
  assert.deepEqual(warned, []);
  const counted = statements.find(({ text }) =>
    text.includes("count(*) AS c FROM chain.events"),
  )!;
  assert.match(counted.text, /block_number = ANY\(/);
  assert.ok(
    counted.values.some((value) => Array.isArray(value) && value.length === 2),
  );

  // A held block missing an event its row declares is not whole: it takes
  // its rows through ON CONFLICT as before, and the difference is logged.
  await db.query(
    "DELETE FROM chain.events WHERE block_number = 101 AND event_index = 0",
  );
  statements.length = 0;
  await recording.write("finney", batch([101]));
  assert.deepEqual(written("chain.events"), [101, 101, 101]);
  assert.equal(await count("chain.events", 101), 3);
  assert.deepEqual(keys(), ["101:1", "101:2"]);
  assert.deepEqual(warned.splice(0), [
    {
      event: "chain-core-held-block-mismatch",
      network: "finney",
      block: 101,
      declared: { extrinsics: 2, events: 3 },
      stored: { extrinsics: 2, events: 2 },
      incoming: { extrinsics: 2, events: 3 },
    },
  ]);

  // A block held whole, re-sent with one event more than it holds: neither
  // copy is picked silently. Its rows go through ON CONFLICT as before, so
  // the new event lands, and the line names both counts.
  const extra = batch([100]);
  extra.chainEventRows.push({
    block_number: 100,
    event_index: 3,
    pallet: "Balances",
    method: "Deposit",
    args: "[]",
    phase: "Finalization",
    extrinsic_index: null,
    observed_at: MS,
  });
  statements.length = 0;
  await recording.write("finney", extra);
  assert.deepEqual(written("chain.events"), [100, 100, 100, 100]);
  assert.deepEqual(written("chain.extrinsics"), [100, 100]);
  assert.equal(await count("chain.events", 100), 4);
  assert.deepEqual(warned.splice(0), [
    {
      event: "chain-core-held-block-mismatch",
      network: "finney",
      block: 100,
      declared: { extrinsics: 2, events: 3 },
      stored: { extrinsics: 2, events: 3 },
      incoming: { extrinsics: 2, events: 4 },
    },
  ]);
});

function economicsReplay(n: number) {
  const rows = batch([n]);
  rows.extrinsicRows[0].call_args = '[{"name":"dest_netuid","value":74}]';
  for (const [method, netuid, amount] of [
    ["Issued", null, "0.000000001"],
    ["WeightsSet", 19, null],
    ["Transfer", null, null],
    ["StakeRemoved", 7, "0.5"],
  ] as const) {
    const event_index = rows.chainEventRows.length;
    rows.chainEventRows.push({
      ...rows.chainEventRows[1],
      event_index,
      pallet: netuid === null ? "Balances" : "SubtensorModule",
      method,
    });
    rows.accountEventRows.push({
      ...rows.accountEventRows[1],
      event_index,
      event_kind: method,
      hotkey: null,
      coldkey: method === "Transfer" ? BOB : null,
      netuid,
      amount_tao: amount,
    });
  }
  rows.chainEventRows.push({
    ...rows.chainEventRows[1],
    event_index: rows.chainEventRows.length,
    pallet: "System",
    method: "ExtrinsicSuccess",
  });
  const block = {
    ...rows.blockRows[0],
    extrinsics: rows.extrinsicRows.map((x) => ({ ...x, success: true })),
    chain_events: rows.chainEventRows,
    account_events: rows.accountEventRows,
  };
  const parsed = parseChainDetailSync({ blocks: [block] }, MS);
  assert.ok(parsed.ok);
  return parsed.rows;
}

test("a whole replay fills only missing economics, including keyless events", async () => {
  const rows = economicsReplay(101);
  const header = rows.blockRows[0];
  await core.write("finney", batch([100, 102]));
  await core.write("finney", {
    ...rows,
    blockRows: [
      {
        ...header,
        account_event_count: null,
        native_transfer_tao: null,
        stake_flow_tao: null,
        issuance_tao: null,
        subnet_ids: null,
        economics_complete: 0,
      },
    ],
  });
  const before = await coverageRows();
  const held = async () =>
    one(`SELECT account_event_count, native_transfer_rao, stake_flow_rao::text,
           issuance_rao::text, subnet_ids, economics_complete, fee_rao::text, tip_rao::text,
           chain.epoch_ms(synced_at)::text AS synced,
           (SELECT count(*)::int FROM chain.account_events WHERE block_number = 101) AS indexed
         FROM chain.blocks WHERE block_number = 101`);
  const repaired = {
    account_event_count: 7,
    native_transfer_rao: null,
    stake_flow_rao: "21000000623456789",
    issuance_rao: "1",
    subnet_ids: [7, 19, 74],
    economics_complete: true,
    fee_rao: "104320",
    tip_rao: "0",
    synced: String(MS),
    indexed: 3,
  };
  header.synced_at = MS + 1;
  await core.write("finney", rows);
  assert.deepEqual(await held(), repaired);
  await core.write("finney", rows);
  rows.accountEventRows[3].amount_tao = "12";
  await core.write("finney", rows);
  assert.deepEqual(await held(), repaired);
  assert.deepEqual(await coverageRows(), before);
});

test("replaying a block with no economic events records measured zeroes", async () => {
  const parsed = parseChainDetailSync(
    {
      blocks: [
        {
          ...batch([100]).blockRows[0],
          extrinsics: [],
          chain_events: [],
          account_events: [],
        },
      ],
    },
    MS,
  );
  assert.ok(parsed.ok);
  await core.write("finney", {
    ...parsed.rows,
    blockRows: batch([100]).blockRows,
  });
  await core.write("finney", parsed.rows);
  assert.deepEqual(
    await one(`SELECT native_transfer_rao::int, stake_flow_rao::int,
      issuance_rao::int, subnet_ids, economics_complete FROM chain.blocks`),
    {
      native_transfer_rao: 0,
      stake_flow_rao: 0,
      issuance_rao: 0,
      subnet_ids: [],
      economics_complete: true,
    },
  );
});

test("an incomplete or conflicting replay cannot supply a held summary", async () => {
  const original = economicsReplay(100);
  await core.write("finney", original);
  await db.exec(`UPDATE chain.blocks SET economics_complete = false,
    stake_flow_rao = NULL, issuance_rao = NULL, subnet_ids = NULL`);
  const before = await coverageRows();
  const invalid = async (change: (rows: ChainDetailSyncRows) => void) => {
    const rows = economicsReplay(100);
    change(rows);
    await assert.rejects(core.write("finney", rows), /economics replay/);
  };
  for (const field of [
    "extrinsic_count",
    "chain_event_count",
    "account_event_count",
    "spec_version",
  ])
    await invalid((r) => (r.blockRows[0][field] = 0));
  for (const i of [0, 3])
    await invalid((r) => (r.extrinsicRows[1].extrinsic_index = i));
  for (const i of [0, 8])
    await invalid((r) => (r.chainEventRows[7].event_index = i));
  for (const i of [0, 7, 8])
    await invalid((r) => (r.accountEventRows[1].event_index = i));
  await invalid((r) => (r.accountEventRows[1].extrinsic_index = 0));
  await invalid((r) => (r.accountEventRows[1].amount_tao = "0"));
  await invalid((r) => (r.chainEventRows[1].args = "[1]"));
  await invalid((r) => (r.extrinsicRows[1].extrinsic_hash = hash(8)));
  for (const i of [1, 3, 5, 6])
    await invalid((r) => {
      r.accountEventRows.splice(i, 1);
      r.blockRows[0].account_event_count = r.accountEventRows.length;
    });
  await db.exec("UPDATE chain.blocks SET issuance_rao = 2");
  await invalid(() => {});
  assert.deepEqual(
    await one(
      "SELECT economics_complete, issuance_rao::text FROM chain.blocks",
    ),
    { economics_complete: false, issuance_rao: "2" },
  );
  assert.deepEqual(await coverageRows(), before);
});

test("pallet accounts' bookkeeping is kept out of the account index, not out of the events", async () => {
  await core.write("finney", batch([100]));
  const indexed = await db.query<{ event_index: number }>(
    "SELECT event_index FROM chain.account_events ORDER BY event_index",
  );
  assert.deepEqual(
    indexed.rows.map((row) => row.event_index),
    [1, 2],
  );
  assert.equal(
    (
      await one<{ n: number }>(
        "SELECT count(*)::int n FROM chain.events WHERE event_index = 0",
      )
    ).n,
    1,
  );
  assert.equal(
    (
      await one<{ pallet: boolean }>(
        "SELECT pallet FROM chain.accounts WHERE ss58 = $1",
        [SUBNET_ACCOUNT],
      )
    ).pallet,
    true,
  );
  assert.equal(
    (
      await one<{ pallet: boolean }>(
        "SELECT pallet FROM chain.accounts WHERE ss58 = $1",
        [ALICE],
      )
    ).pallet,
    false,
  );
});

test("a block held under another hash refuses the whole batch", async () => {
  await core.write("finney", batch([100]));
  await assert.rejects(
    core.write(
      "finney",
      batch([100, 101], { hash: (n) => (n === 100 ? hash(999) : hash(n)) }),
    ),
    /block 100 is already held with a different hash/,
  );
  // Nothing of the refused batch landed, not even its new block.
  assert.equal(
    (await one<{ n: number }>("SELECT count(*)::int n FROM chain.blocks")).n,
    1,
  );
});

test("a block whose hash is held at another number refuses the whole batch", async () => {
  await core.write("finney", batch([100]));
  await assert.rejects(
    core.write(
      "finney",
      batch([101, 102], { hash: (n) => (n === 102 ? hash(100) : hash(n)) }),
    ),
    /block 102's hash is already held at another block/,
  );
  assert.equal(
    (await one<{ n: number }>("SELECT count(*)::int n FROM chain.blocks")).n,
    1,
  );
});

test("coverage is the newest contiguous range, and backfill extends it downward", () => {
  assert.deepEqual(mergeCoverage(null, [5, 3, 4]), { from: 3, through: 5 });
  assert.deepEqual(mergeCoverage({ from: 3, through: 5 }, [6, 7]), {
    from: 3,
    through: 7,
  });
  assert.deepEqual(mergeCoverage({ from: 3, through: 7 }, [1, 2]), {
    from: 1,
    through: 7,
  });
  // A gap: the record never claims across it.
  assert.deepEqual(mergeCoverage({ from: 1, through: 7 }, [9, 10]), {
    from: 9,
    through: 10,
  });
  // An older disconnected run leaves it alone.
  assert.deepEqual(mergeCoverage({ from: 9, through: 10 }, [2]), {
    from: 9,
    through: 10,
  });
});

const coverageRows = async () =>
  (
    await db.query<{ family: string; from: number; through: number }>(
      `SELECT family, complete_from::int AS from, complete_through::int AS through
       FROM chain.coverage WHERE network_id = 'finney' ORDER BY family`,
    )
  ).rows;

test("a batch that closes a gap joins the run held below it, in every family", async () => {
  await core.write("finney", batch([100, 101, 102, 103, 104, 105]));
  // A gap at 106..109: the run past it replaces the record.
  const past = await core.write("finney", batch([110, 111]));
  assert.deepEqual(past.coverage, { from: 110, through: 111 });
  // An older run that does not reach the record leaves it alone.
  await core.write("finney", batch([90, 91]));
  assert.deepEqual(
    (await coverageRows()).map((row) => [row.from, row.through]),
    [
      [110, 111],
      [110, 111],
      [110, 111],
      [110, 111],
    ],
  );
  // The batch that fills the gap reaches the run held below it, which the
  // backfill would otherwise post again block by block.
  const closed = await core.write("finney", batch([106, 107, 108, 109]));
  assert.deepEqual(closed.coverage, { from: 100, through: 111 });
  assert.equal(closed.below, true);
  assert.deepEqual(await coverageRows(), [
    { family: "account_events", from: 100, through: 111 },
    { family: "blocks", from: 100, through: 111 },
    { family: "events", from: 100, through: 111 },
    { family: "extrinsics", from: 100, through: 111 },
  ]);
  // It stops at the next block not held (89 is not, so 90..91 stays out).
  const next = await core.write("finney", batch([99]));
  assert.deepEqual(next.coverage, { from: 99, through: 111 });
  const joined = await core.write(
    "finney",
    batch([92, 93, 94, 95, 96, 97, 98]),
  );
  assert.deepEqual(joined.coverage, { from: 90, through: 111 });
});

test("only a batch below the window commits without waiting for the volume", async () => {
  const issued: string[] = [];
  const recorded = createPgChainCore({
    transaction: (callback) =>
      db.transaction((tx) =>
        callback({
          query: async (text, values = []) => {
            issued.push(text);
            return (await tx.query(toPositionalPlaceholders(text), values))
              .rows as never;
          },
        }),
      ),
  });
  const asyncCommits = () =>
    issued.filter((text) => /synchronous_commit\s*=\s*off/i.test(text)).length;
  // No window yet: the first batch is not below one.
  assert.equal(
    (await recorded.write("finney", batch([100, 101]))).below,
    false,
  );
  assert.equal(asyncCommits(), 0);
  // At the head: synchronous.
  assert.equal((await recorded.write("finney", batch([102]))).below, false);
  assert.equal(asyncCommits(), 0);
  // Below the window's floor: the backfill's batch.
  assert.equal((await recorded.write("finney", batch([98, 99]))).below, true);
  assert.equal(asyncCommits(), 1);
  assert.equal((await recorded.write("finney", batch([96, 97]))).below, true);
  assert.equal(asyncCommits(), 2);
  // A batch reaching into the window is not wholly below it.
  assert.equal((await recorded.write("finney", batch([95, 96]))).below, false);
  assert.equal(asyncCommits(), 2);
});

test("a block too large for one request lands in parts, and only its last part claims it", async () => {
  await core.write("finney", batch([100, 101]));
  const whole = batch([99]);
  // As the payload parser shapes a part: the whole block's counts, and
  // economics the share cannot know.
  const partRows = (index: number, xs: number[], es: number[]) => ({
    blockRows: whole.blockRows.map((row) => ({
      ...row,
      extrinsic_count: 2,
      chain_event_count: 3,
      account_event_count: 3,
      economics_complete: 0,
      part: { index, count: 3 },
    })),
    extrinsicRows: whole.extrinsicRows.filter((row) =>
      xs.includes(Number(row.extrinsic_index)),
    ),
    chainEventRows: whole.chainEventRows.filter((row) =>
      es.includes(Number(row.event_index)),
    ),
    accountEventRows: whole.accountEventRows.filter((row) =>
      es.includes(Number(row.event_index)),
    ),
  });
  const heldOf99 = async () =>
    one<{ b: number; x: number; e: number }>(
      `SELECT (SELECT count(*)::int FROM chain.blocks WHERE block_number = 99) b,
         (SELECT count(*)::int FROM chain.extrinsics WHERE block_number = 99) x,
         (SELECT count(*)::int FROM chain.events WHERE block_number = 99) e`,
    );
  const window = async () =>
    (await coverageRows()).map((row) => [row.from, row.through]);

  // A later part before its part 0 is refused, and writes nothing.
  await assert.rejects(
    core.write("finney", partRows(1, [1], [1])),
    /block 99's part 1 arrived before its part 0/,
  );
  assert.deepEqual(await heldOf99(), { b: 0, x: 0, e: 0 });

  const first = await core.write("finney", partRows(0, [0], [0]));
  assert.equal(first.coverage, null);
  assert.equal(first.below, true);
  assert.deepEqual(await heldOf99(), { b: 1, x: 1, e: 1 });
  // Held, but not claimed: the window still starts at 100.
  assert.deepEqual((await window())[1], [100, 101]);

  // A last part while a part is missing is refused whole.
  await assert.rejects(
    core.write("finney", partRows(2, [], [2])),
    /block 99 holds 1 of 2 extrinsics and 2 of 3 events: its parts are sent again from part 0/,
  );
  assert.deepEqual(await heldOf99(), { b: 1, x: 1, e: 1 });

  await core.write("finney", partRows(1, [1], [1]));
  assert.deepEqual((await window())[1], [100, 101]);
  const last = await core.write("finney", partRows(2, [], [2]));
  assert.deepEqual(last.coverage, { from: 99, through: 101 });
  assert.deepEqual(await window(), [
    [99, 101],
    [99, 101],
    [99, 101],
    [99, 101],
  ]);
  const block = await one<{
    extrinsic_count: number;
    event_count: number;
    fee_rao: string;
    produced_at: Date;
    economics_complete: boolean;
    native_transfer_rao: string | null;
  }>(
    `SELECT extrinsic_count, event_count, fee_rao::text, produced_at, economics_complete, native_transfer_rao
     FROM chain.blocks WHERE block_number = 99`,
  );
  // The declared counts, the fees of every part's extrinsics, the time from
  // part 0's timestamp and the economics of all reconciled parts.
  assert.deepEqual(
    { ...block, produced_at: block.produced_at.getTime() },
    {
      extrinsic_count: 2,
      event_count: 3,
      fee_rao: "104320",
      produced_at: MS + 99 * 12_000,
      economics_complete: true,
      native_transfer_rao: 0,
    },
  );
  assert.equal(
    (
      await one<{ n: number }>(
        "SELECT count(*)::int n FROM chain.account_events WHERE block_number = 99",
      )
    ).n,
    2,
  );

  // Every part sent again changes nothing.
  for (const [index, xs, es] of [
    [0, [0], [0]],
    [1, [1], [1]],
    [2, [], [2]],
  ] as const)
    await core.write("finney", partRows(index, [...xs], [...es]));
  assert.deepEqual(await heldOf99(), { b: 1, x: 2, e: 3 });
  assert.deepEqual((await window())[1], [99, 101]);
});

function splitRows(whole: ChainDetailSyncRows, cut: number) {
  const part = (index: number) => ({
    blockRows: whole.blockRows.map((row) => ({
      block_number: row.block_number,
      block_hash: row.block_hash,
      spec_version: row.spec_version,
      observed_at: row.observed_at,
      extrinsic_count: whole.extrinsicRows.length,
      chain_event_count: whole.chainEventRows.length,
      account_event_count: whole.accountEventRows.length,
      economics_complete: 0,
      part: { index, count: 2 },
    })),
    extrinsicRows: whole.extrinsicRows.filter(
      (r) => (r.extrinsic_index === 0) === (index === 0),
    ),
    chainEventRows: whole.chainEventRows.filter(
      (r) => Number(r.event_index) < cut === (index === 0),
    ),
    accountEventRows: whole.accountEventRows.filter(
      (r) => Number(r.event_index) < cut === (index === 0),
    ),
  });
  return [part(0), part(1)];
}

test("parts match the single decode across retries and unindexed inputs", async () => {
  const whole = economicsReplay(100);
  whole.chainEventRows[3].args = '{"amount":[1]}';
  whole.chainEventRows[4].args = "[[4115],42]";
  whole.accountEventRows[6].coldkey = ALICE;
  const [first, last] = splitRows(whole, 5);
  const result = () =>
    one(`SELECT native_transfer_tao, stake_flow_tao, issuance_tao, subnet_ids,
      fee_tao, tip_tao, economics_complete FROM chain.block_rows
      WHERE block_number = 100`);
  await core.write("finney", first);
  await core.write("finney", first);
  assert.deepEqual(await coverageRows(), []);
  const wrong = structuredClone(last);
  wrong.blockRows[0].account_event_count++;
  await assert.rejects(core.write("finney", wrong), /declarations disagree/);
  const sparse = structuredClone(last);
  sparse.chainEventRows.at(-1)!.event_index = 100;
  await assert.rejects(core.write("finney", sparse), /sent again/);
  await core.write("finney", last);
  const { native_transfer_tao, stake_flow_tao, issuance_tao, subnet_ids } =
    whole.blockRows[0];
  const expected = {
    native_transfer_tao,
    stake_flow_tao,
    issuance_tao,
    subnet_ids,
    fee_tao: "0.00010432",
    tip_tao: "0",
    economics_complete: true,
  };
  assert.deepEqual(await result(), expected);
  await core.write("finney", last);
  assert.deepEqual(await result(), expected);
  // An old, already-covered block can be recovered by re-sending the parts.
  await db.exec(`UPDATE chain.blocks SET economics_complete = false,
    native_transfer_rao = NULL, stake_flow_rao = NULL, issuance_rao = NULL, subnet_ids = NULL`);
  await core.write("finney", first);
  await core.write("finney", last);
  assert.deepEqual(await result(), expected);
});

test("missing account inputs require a whole verified replay after the final part", async () => {
  const whole = economicsReplay(100);
  whole.accountEventRows[6].coldkey = ALICE;
  const [first, last] = splitRows(whole, 2);
  const held = () =>
    one("SELECT economics_complete, stake_flow_rao::text FROM chain.blocks");
  await core.write("finney", { ...first, accountEventRows: [] });
  await core.write("finney", last);
  assert.deepEqual(await held(), {
    economics_complete: null,
    stake_flow_rao: null,
  });
  // Neither duplicate typed rows nor an empty final part can retry the proof.
  await core.write("finney", last);
  await core.write("finney", {
    ...last,
    extrinsicRows: [],
    accountEventRows: [],
    chainEventRows: [],
  });
  // Even a new typed row does not trigger a repeat scan of the block.
  await core.write("finney", first);
  await core.write("finney", last);
  assert.deepEqual(await held(), {
    economics_complete: null,
    stake_flow_rao: null,
  });
  assert.equal(
    logged.filter((s) => s.includes("chain-core-incomplete-part-economics"))
      .length,
    1,
  );
  await core.write("finney", whole);
  assert.deepEqual(await held(), {
    economics_complete: true,
    stake_flow_rao: "21000000623456789",
  });
});

test("multipart row and byte ceilings leave the totals unavailable", async () => {
  const parts = splitRows(batch([100]), 2);
  for (const part of parts) {
    part.blockRows[0].account_event_count = CHAIN_DETAIL_SYNC_MAX_ROWS;
    await core.write("finney", part);
  }
  const [first, last] = splitRows(batch([101]), 2);
  await core.write("finney", first);
  // Keep the large value inside Postgres. The combined arguments exceed the
  // read budget even though each part fits individually.
  last.extrinsicRows[0].call_args = JSON.stringify("y".repeat(4096));
  await db.query(
    `UPDATE chain.extrinsics SET args = to_jsonb(repeat('x', $1))
     WHERE block_number = 101`,
    [CHAIN_DETAIL_SYNC_MAX_BODY_BYTES - 4096],
  );
  await core.write("finney", last);
  assert.deepEqual(
    await one(`SELECT count(*)::int AS unknown FROM chain.blocks
      WHERE economics_complete IS NULL AND stake_flow_rao IS NULL`),
    { unknown: 2 },
  );
});

test("an upgrade and unindexed pallet deposits have measured zero economic activity", async () => {
  const rows = batch([100]);
  rows.extrinsicRows = rows.extrinsicRows.slice(0, 1);
  const deposit = rows.chainEventRows[0];
  rows.chainEventRows = [
    { ...deposit, method: "Upgraded" },
    { ...deposit, event_index: 1 },
    {
      ...deposit,
      event_index: 2,
      pallet: "System",
      method: "ExtrinsicSuccess",
      phase: "ApplyExtrinsic",
      extrinsic_index: 0,
    },
  ];
  rows.accountEventRows = [{ ...rows.accountEventRows[0], event_index: 1 }];
  for (const part of splitRows(rows, 1)) await core.write("finney", part);
  assert.deepEqual(
    await one(`SELECT native_transfer_tao, stake_flow_tao, issuance_tao, subnet_ids,
      economics_complete FROM chain.block_rows`),
    {
      native_transfer_tao: "0",
      stake_flow_tao: "0",
      issuance_tao: "0",
      subnet_ids: "[]",
      economics_complete: true,
    },
  );
});

test("partitions are created per network and range, and retention drops whole ones", async () => {
  const span = 50_400;
  await core.write("finney", batch([span - 1, span]));
  await core.write("finney", batch([2 * span + 5]));
  const parts = async () =>
    (
      await db.query<{ relname: string }>(
        `SELECT c.relname FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
         WHERE i.inhparent = 'chain.events_finney'::regclass ORDER BY 1`,
      )
    ).rows.map((row) => row.relname);
  assert.deepEqual(await parts(), [
    "events_finney_0",
    "events_finney_1",
    "events_finney_2",
  ]);
  assert.equal(
    (
      await one<{ d: number }>(
        "SELECT chain.drop_partitions_below('events', 'finney', $1) d",
        [2 * span],
      )
    ).d,
    2,
  );
  assert.deepEqual(await parts(), ["events_finney_2"]);
  // The partition holding the newest row is never dropped.
  assert.equal(
    (
      await one<{ d: number }>(
        "SELECT chain.drop_partitions_below('events', 'finney', $1) d",
        [3 * span],
      )
    ).d,
    0,
  );
  const coverage = await one<{ complete_from: string }>(
    "SELECT complete_from::text FROM chain.coverage WHERE network_id = 'finney' AND family = 'events'",
  );
  assert.equal(coverage.complete_from, String(2 * span + 5));
  // Blocks are kept for all of history.
  assert.equal(
    (await one<{ n: number }>("SELECT count(*)::int n FROM chain.blocks")).n,
    3,
  );
});

test("the partition helpers refuse anything but a known network and a bounded range", async () => {
  await assert.rejects(
    db.query("SELECT chain.ensure_partitions('nowhere', 0, 1)"),
    /unknown network/,
  );
  await assert.rejects(
    db.query("SELECT chain.ensure_partitions('finney; DROP', 0, 1)"),
    /invalid network/,
  );
  await assert.rejects(
    db.query("SELECT chain.ensure_partitions('finney', 0, 50400 * 100)"),
    /invalid block range/,
  );
  await assert.rejects(
    db.query("SELECT chain.drop_partitions_below('blocks', 'finney', 1)"),
    /invalid family/,
  );
});

test("the migration refuses to replace a populated provenance table", async () => {
  const fresh = new PGlite();
  await fresh.exec(
    `CREATE SCHEMA chain; CREATE TABLE chain.blocks (n int); INSERT INTO chain.blocks VALUES (1);`,
  );
  await assert.rejects(fresh.exec(migration), /chain\.blocks holds 1 rows/);
  const empty = new PGlite();
  await empty.exec(`CREATE SCHEMA chain; CREATE TABLE chain.blocks (n int);`);
  await empty.exec(migration);
  assert.equal(
    (
      await empty.query<{ n: number }>(
        "SELECT count(*)::int n FROM chain.networks",
      )
    ).rows[0].n,
    2,
  );
});

test("amounts convert exactly to rao, and the block time comes from its inherent", () => {
  assert.equal(decimalToRao("0.000350795"), "350795");
  assert.equal(decimalToRao("21000000.123456789"), "21000000123456789");
  assert.equal(decimalToRao("-1.5"), "-1500000000");
  assert.equal(decimalToRao(null), null);
  assert.throws(() => decimalToRao("0.0000000001"), /not exact to the rao/);
  assert.equal(
    producedAtMs([
      {
        call_module: "Timestamp",
        call_function: "set",
        call_args: '[{"name":"now","value":1795783140000}]',
      },
    ]),
    "1795783140000",
  );
  assert.equal(
    producedAtMs([
      { call_module: "Timestamp", call_function: "set", call_args: "not json" },
    ]),
    null,
  );
  assert.equal(producedAtMs([]), null);
});

test("the partition helpers are callable only by a role granted EXECUTE", async () => {
  await db.exec(
    "CREATE ROLE chain_reader NOLOGIN; CREATE ROLE chain_writer NOLOGIN;",
  );
  await db.exec(
    "GRANT EXECUTE ON FUNCTION chain.ensure_partitions(text, bigint, bigint), " +
      "chain.drop_partitions_below(text, text, bigint) TO chain_writer;",
  );
  const can = async (role: string, fn: string) =>
    (
      await one<{ ok: boolean }>(
        "SELECT has_function_privilege($1, $2, 'EXECUTE') AS ok",
        [role, fn],
      )
    ).ok;
  for (const fn of [
    "chain.ensure_partitions(text, bigint, bigint)",
    "chain.drop_partitions_below(text, text, bigint)",
  ]) {
    // Without the revoke PUBLIC would hold EXECUTE, and every role with it.
    assert.equal(await can("chain_reader", fn), false, fn);
    assert.equal(await can("chain_writer", fn), true, fn);
  }
});

test("what the decoder could not say lands as NULL, and an account event naming no account is not indexed", async () => {
  const rows = batch([200]);
  rows.extrinsicRows.push({
    block_number: 200,
    extrinsic_index: 2,
    extrinsic_hash: null,
    signer: null,
    call_module: null,
    call_function: null,
    success: null,
    fee_tao: null,
    tip_tao: null,
    call_args: null,
    observed_at: MS,
  } as never);
  rows.chainEventRows.push({
    block_number: 200,
    event_index: 3,
    pallet: "System",
    method: "Remarked",
    args: null,
    phase: "Finalization",
    extrinsic_index: undefined,
    observed_at: MS,
  } as never);
  rows.accountEventRows.push(
    {
      block_number: 200,
      event_index: 3,
      extrinsic_index: undefined,
      event_kind: "Remarked",
      hotkey: null,
      coldkey: null,
      netuid: null,
      uid: null,
      amount_tao: null,
      alpha_amount: null,
      observed_at: MS,
    } as never,
    // BOB first appears at block 199 here, below the batch's other mention.
  );
  const outcome = await core.write("finney", rows);
  assert.equal(outcome.extrinsics, 3);
  assert.equal(outcome.accountEvents, 2);
  const unknown = await one<{
    extrinsic_hash: unknown;
    signer: unknown;
    call: unknown;
    success: unknown;
    args: unknown;
    fee_rao: unknown;
  }>(
    "SELECT extrinsic_hash, signer, call, success, args, fee_rao FROM chain.extrinsics WHERE block_number = 200 AND extrinsic_index = 2",
  );
  assert.deepEqual(unknown, {
    extrinsic_hash: null,
    signer: null,
    call: null,
    success: null,
    args: null,
    fee_rao: null,
  });
  const event = await one<{
    phase: number;
    extrinsic_index: unknown;
    args: unknown;
  }>(
    "SELECT phase, extrinsic_index, args FROM chain.events WHERE block_number = 200 AND event_index = 3",
  );
  assert.deepEqual(event, { phase: 2, extrinsic_index: null, args: null });
});

test("an account is first seen at the lowest block that names it", async () => {
  const rows = batch([301, 300]);
  await core.write("finney", rows);
  assert.equal(
    (
      await one<{ first_block: string }>(
        "SELECT first_block::text FROM chain.accounts WHERE ss58 = $1",
        [ALICE],
      )
    ).first_block,
    "300",
  );
});

test("new accounts and dimensions are inserted in key order, whatever order the batch names them in", async () => {
  // The batch names Alice, the subnet account, then Bob; and Timestamp.set
  // before SubtensorModule.add_stake, Deposit before StakeAdded before
  // Withdraw. Each identity follows the key order instead, the one order
  // every concurrent writer takes, so no two can deadlock on shared new keys.
  await core.write("finney", batch([300]));
  const ids = async (sql: string) =>
    (await db.query<{ id: string }>(sql)).rows.map((row) => row.id);
  assert.deepEqual(
    await ids("SELECT ss58 AS id FROM chain.accounts ORDER BY account"),
    [ALICE, BOB, SUBNET_ACCOUNT],
  );
  assert.deepEqual(
    await ids(
      "SELECT pallet || '.' || name AS id FROM chain.calls ORDER BY call",
    ),
    ["SubtensorModule.add_stake", "Timestamp.set"],
  );
  assert.deepEqual(
    await ids(
      "SELECT pallet || '.' || name AS id FROM chain.event_kinds ORDER BY kind",
    ),
    ["Balances.Deposit", "Balances.Withdraw", "SubtensorModule.StakeAdded"],
  );
});

test("an empty batch writes nothing, and a block alone writes only the block", async () => {
  assert.deepEqual(
    await core.write("finney", {
      blockRows: [],
      extrinsicRows: [],
      chainEventRows: [],
      accountEventRows: [],
    }),
    {
      blocks: 0,
      extrinsics: 0,
      events: 0,
      accountEvents: 0,
      accounts: 0,
      coverage: null,
      below: false,
    },
  );
  const bare = batch([400]);
  const outcome = await core.write("finney", {
    blockRows: bare.blockRows,
    extrinsicRows: [],
    chainEventRows: [],
    accountEventRows: [],
  });
  assert.deepEqual(
    { ...outcome, coverage: outcome.coverage },
    {
      blocks: 1,
      extrinsics: 0,
      events: 0,
      accountEvents: 0,
      accounts: 0,
      coverage: { from: 400, through: 400 },
      below: false,
    },
  );
  const block = await one<{
    produced_at: unknown;
    fee_rao: string;
    extrinsic_count: number;
    event_count: number;
  }>(
    "SELECT produced_at, fee_rao::text, extrinsic_count, event_count FROM chain.blocks WHERE block_number = 400",
  );
  assert.deepEqual(block, {
    produced_at: null,
    fee_rao: "0",
    extrinsic_count: 0,
    event_count: 0,
  });
});

test("every malformed input refuses the batch before anything lands", async () => {
  const refuse = async (rows: ChainDetailSyncRows, pattern: RegExp) => {
    await assert.rejects(core.write("finney", rows), pattern);
    assert.equal(
      (await one<{ n: number }>("SELECT count(*)::int n FROM chain.blocks")).n,
      0,
    );
  };
  const bad = batch([500]);
  await refuse(
    { ...bad, blockRows: [{ ...bad.blockRows[0], block_hash: "0xzz" }] },
    /hash must be 0x \+ 64 hex/,
  );
  await refuse(
    {
      ...bad,
      extrinsicRows: [{ ...bad.extrinsicRows[1], signer: "not-an-address" }],
    },
    /not an SS58 account address/,
  );
  await refuse(
    { ...bad, extrinsicRows: [{ ...bad.extrinsicRows[1], signer: 7 }] },
    /address must be text/,
  );
  await refuse(
    {
      ...bad,
      chainEventRows: bad.chainEventRows.map((row) => ({
        ...row,
        phase: "Sometime",
      })),
    },
    /unknown phase: Sometime/,
  );
  await refuse(
    { ...bad, chainEventRows: bad.chainEventRows.slice(0, 1) },
    /unresolved account event's chain event/,
  );
  await refuse(
    {
      ...bad,
      accountEventRows: [{ ...bad.accountEventRows[1], amount_tao: 5 }],
    },
    /amount must be a string/,
  );
});

test("the rao and block-time parsers hold their edges", () => {
  assert.equal(decimalToRao("-0"), "0");
  assert.equal(decimalToRao(undefined), null);
  assert.throws(() => decimalToRao(1), /amount must be a string/);
  const set = (args: unknown) => [
    {
      call_module: "Timestamp",
      call_function: "set",
      call_args: JSON.stringify(args),
    },
  ];
  assert.equal(
    producedAtMs(set([{ name: "now", value: "1795783140000" }])),
    "1795783140000",
  );
  assert.equal(producedAtMs(set([{ name: "now", value: -1 }])), null);
  assert.equal(producedAtMs(set([{ name: "now", value: "soon" }])), null);
  assert.equal(producedAtMs(set([{ name: "later", value: 1 }])), null);
  assert.equal(producedAtMs(set({ now: 1 })), null);
  assert.equal(
    producedAtMs([
      { call_module: "Timestamp", call_function: "set", call_args: null },
    ]),
    null,
  );
});

test("the views serve the typed tables in the row shapes the formatters read", async () => {
  const rows = batch([600]);
  rows.blockRows[0] = {
    ...rows.blockRows[0],
    account_event_count: 3,
    synced_at: MS + 1,
    native_transfer_tao: "1.5",
    stake_flow_tao: "21000000.123456789",
    issuance_tao: null,
    subnet_ids: "[1,7]",
    economics_complete: false,
  };
  await core.write("finney", rows);
  const block = await one<Record<string, unknown>>(
    "SELECT * FROM chain.block_rows WHERE network_id = 'finney' AND block_number = 600",
  );
  assert.deepEqual(
    {
      ...block,
      observed_at: String(block.observed_at),
      synced_at: String(block.synced_at),
      produced_at: String(block.produced_at),
    },
    {
      network_id: "finney",
      block_number: 600,
      block_hash: hash(600),
      spec_version: 490,
      extrinsic_count: 2,
      chain_event_count: 3,
      account_event_count: 3,
      // The block's own time (0059), from its Timestamp.set.
      observed_at: String(MS + 600 * 12_000),
      synced_at: String(MS + 1),
      native_transfer_tao: "1.5",
      stake_flow_tao: "21000000.123456789",
      economic_activity_tao: "21000001.623456789",
      fee_tao: "0.00010432",
      tip_tao: "0",
      issuance_tao: null,
      subnet_ids: "[1,7]",
      economics_complete: false,
      produced_at: String(MS + 600 * 12_000),
      // No header fields were sent and block 599 is not held (0067).
      parent_hash: null,
      author: null,
    },
  );
  const xt = await one<Record<string, unknown>>(
    "SELECT extrinsic_hash, signer, call_module, call_function, success, fee_tao, tip_tao, call_args FROM chain.extrinsic_rows WHERE block_number = 600 AND extrinsic_index = 1",
  );
  assert.deepEqual(xt, {
    extrinsic_hash: hash(600 + 2_000_000),
    signer: ALICE,
    call_module: "SubtensorModule",
    call_function: "add_stake",
    success: true,
    fee_tao: "0.00010432",
    tip_tao: "0",
    call_args: "[]",
  });
  const ev = await one<Record<string, unknown>>(
    "SELECT pallet, method, phase, extrinsic_index, args FROM chain.chain_event_rows WHERE block_number = 600 AND event_index = 1",
  );
  assert.deepEqual(ev, {
    pallet: "SubtensorModule",
    method: "StakeAdded",
    phase: "ApplyExtrinsic",
    extrinsic_index: 1,
    args: "[]",
  });
  const acct = await one<Record<string, unknown>>(
    "SELECT event_kind, hotkey, coldkey, netuid, amount_tao, alpha_amount FROM chain.account_event_rows WHERE block_number = 600 AND event_index = 1",
  );
  assert.deepEqual(acct, {
    event_kind: "StakeAdded",
    hotkey: BOB,
    coldkey: ALICE,
    netuid: 7,
    amount_tao: "21000000.123456789",
    alpha_amount: "12.5",
  });
  for (const [rao, tao] of [
    ["0", "0"],
    ["1", "0.000000001"],
    ["-1500000000", "-1.5"],
    ["1000000000", "1"],
  ] as const)
    assert.equal(
      (
        await one<{ t: string }>("SELECT chain.tao_text($1::bigint) AS t", [
          rao,
        ])
      ).t,
      tao,
    );
  assert.equal(
    (await one<{ t: string | null }>("SELECT chain.tao_text(NULL) AS t")).t,
    null,
  );
});

/** `numbers` with each block's header fields: block n's parent is n - 1's
 * hash, and its author is BOB, as the producer's header lane sends them. */
const withHeaders = (
  rows: ChainDetailSyncRows,
  fields: (n: number) => Record<string, unknown> = (n) => ({
    parent_hash: hash(n - 1),
    author: BOB,
  }),
): ChainDetailSyncRows => ({
  ...rows,
  blockRows: rows.blockRows.map((row) => ({
    ...row,
    ...fields(Number(row.block_number)),
  })),
});

const header = async (n: number) =>
  one<{ parent_hash: string | null; author: string | null }>(
    "SELECT parent_hash, author FROM chain.block_rows WHERE network_id = 'finney' AND block_number = $1",
    [n],
  );

test("a block's parent hash and author land from its header; a re-send fills only what is missing", async () => {
  // Stored before the header fields existed: the parent renders from the
  // previous row, and the author is unknown.
  await core.write("finney", batch([700, 701]));
  assert.deepEqual(await header(701), { parent_hash: hash(700), author: null });
  assert.deepEqual(await header(700), { parent_hash: null, author: null });
  // Sent with them: both stored, the author as an account the core resolves.
  await core.write("finney", withHeaders(batch([702])));
  assert.deepEqual(await header(702), { parent_hash: hash(701), author: BOB });
  const stored = await one<{ parent: string; author: string }>(
    `SELECT encode(b.parent_hash, 'hex') AS parent, a.ss58 AS author
     FROM chain.blocks b JOIN chain.accounts a ON a.account = b.author WHERE b.block_number = 702`,
  );
  assert.deepEqual(stored, { parent: hash(701).slice(2), author: BOB });
  // A re-send carrying them fills the block that lacked them, and a re-send
  // naming another author never rewrites one held.
  await core.write("finney", withHeaders(batch([700, 701])));
  assert.deepEqual(await header(700), { parent_hash: hash(699), author: BOB });
  await core.write(
    "finney",
    withHeaders(batch([702]), (n) => ({
      parent_hash: hash(n - 1),
      author: ALICE,
    })),
  );
  assert.deepEqual(await header(702), { parent_hash: hash(701), author: BOB });
  // A header with no slot names no author, and that is kept as unknown.
  await core.write(
    "finney",
    withHeaders(batch([703]), (n) => ({
      parent_hash: hash(n - 1),
      author: null,
    })),
  );
  assert.deepEqual(await header(703), { parent_hash: hash(702), author: null });
});

test("a parent hash that is not the previous block's hash refuses the batch, on either side of it", async () => {
  await core.write("finney", withHeaders(batch([800])));
  const before = await one<{ n: number }>(
    "SELECT count(*)::int AS n FROM chain.blocks",
  );
  // Block 801 names a parent other than the held 800.
  await assert.rejects(
    core.write(
      "finney",
      withHeaders(batch([801]), () => ({ parent_hash: hash(1), author: BOB })),
    ),
    /block 801's parent hash is not block 800's hash/,
  );
  // Block 799, written under another hash than 800's stored parent names:
  // the held link above the batch refuses it too.
  await assert.rejects(
    core.write("finney", batch([799], { hash: () => hash(5) })),
    /block 800's parent hash is not block 799's hash/,
  );
  assert.deepEqual(
    await one<{ n: number }>("SELECT count(*)::int AS n FROM chain.blocks"),
    before,
  );
  // The right ones land.
  await core.write("finney", withHeaders(batch([799, 801])));
  assert.deepEqual(await header(801), { parent_hash: hash(800), author: BOB });
});

test("the header repair pages the blocks without an author and fills them, never rewriting one held", async () => {
  await core.write("finney", batch([900, 901, 902, 903]));
  await core.write("finney", withHeaders(batch([904])));
  const pending = await core.headersPending!("finney", null, 2);
  assert.deepEqual(pending, {
    blocks: [
      { block_number: 903, block_hash: hash(903) },
      { block_number: 902, block_hash: hash(902) },
    ],
    next: 902,
  });
  const rest = await core.headersPending!("finney", pending.next, 2);
  // The page reaches the lowest block the core holds: the walk is done.
  assert.deepEqual(rest, {
    blocks: [
      { block_number: 901, block_hash: hash(901) },
      { block_number: 900, block_hash: hash(900) },
    ],
    next: null,
  });
  const repaired = await core.repairHeaders!("finney", [
    ...[900, 901, 902, 903].map((n) => ({
      block_number: n,
      block_hash: hash(n),
      parent_hash: hash(n - 1),
      author: n % 2 ? ALICE : BOB,
    })),
    // A block the core does not hold is left for the writer.
    {
      block_number: 950,
      block_hash: hash(950),
      parent_hash: hash(949),
      author: BOB,
    },
  ]);
  assert.deepEqual(repaired, { repaired: 4, unheld: 1 });
  assert.deepEqual(await header(900), { parent_hash: hash(899), author: BOB });
  assert.deepEqual(await header(901), {
    parent_hash: hash(900),
    author: ALICE,
  });
  assert.deepEqual(await core.headersPending!("finney", null, 8), {
    blocks: [],
    next: null,
  });
  // Posting the same fields again repairs nothing and rewrites nothing.
  assert.deepEqual(
    await core.repairHeaders!("finney", [
      {
        block_number: 901,
        block_hash: hash(901),
        parent_hash: hash(900),
        author: ALICE,
      },
    ]),
    { repaired: 0, unheld: 0 },
  );
});

test("the header repair refuses a disagreement with what the core holds, and writes nothing of the request", async () => {
  await core.write("finney", batch([1000, 1001]));
  await core.write("finney", withHeaders(batch([1002])));
  const post = (n: number, fields: Record<string, unknown> = {}) => ({
    block_number: n,
    block_hash: hash(n),
    parent_hash: hash(n - 1),
    author: BOB as string | null,
    ...fields,
  });
  for (const [headers, reason] of [
    [
      [post(1001), post(1000, { block_hash: hash(7) })],
      /block 1000 is held with a different hash/,
    ],
    [
      [post(1001, { parent_hash: hash(7) })],
      /block 1001 names a parent other than the held previous block/,
    ],
    [
      [post(1002, { parent_hash: hash(7) })],
      /block 1002 is held with a different parent hash/,
    ],
    [
      [post(1002, { author: ALICE })],
      /block 1002 is held with a different author/,
    ],
  ] as const) {
    await assert.rejects(
      core.repairHeaders!("finney", headers as never),
      reason,
    );
    assert.deepEqual(await header(1001), {
      parent_hash: hash(1000),
      author: null,
    });
  }
});

test("a pending read walks a bounded window, so a page costs the same however much is repaired", async () => {
  const top = 2 * CHAIN_CORE_HEADER_SCAN_BLOCKS;
  await core.write("finney", batch([10, top]));
  // The window below the newest held block holds nothing pending: the page
  // is empty and names where the next window starts.
  const first = await core.headersPending!("finney", null, 4);
  assert.deepEqual(first.blocks, [
    { block_number: top, block_hash: hash(top) },
  ]);
  const empty = await core.headersPending!("finney", top, 4);
  assert.deepEqual(empty, {
    blocks: [],
    next: top - CHAIN_CORE_HEADER_SCAN_BLOCKS,
  });
  let at: number | null = empty.next;
  const found: number[] = [];
  while (at !== null) {
    const page = await core.headersPending!("finney", at, 4);
    found.push(...page.blocks.map((block) => block.block_number));
    at = page.next;
  }
  assert.deepEqual(found, [10]);
  await assert.rejects(core.headersPending!("finney", null, 0), RangeError);
  await assert.rejects(core.headersPending!("finney", null, 513), RangeError);
});

test("the header repair's edges: an empty request, an oversized one, a header with no author, and an empty core", async () => {
  assert.deepEqual(await core.headersPending!("finney", null, 4), {
    blocks: [],
    next: null,
  });
  assert.deepEqual(await core.repairHeaders!("finney", []), {
    repaired: 0,
    unheld: 0,
  });
  await assert.rejects(
    core.repairHeaders!(
      "finney",
      Array.from({ length: 513 }, (_, i) => ({
        block_number: i + 1,
        block_hash: hash(i + 1),
        parent_hash: hash(i),
        author: null,
      })),
    ),
    RangeError,
  );
  await core.write("finney", batch([1200, 1201]));
  // Below the lowest held block there is nothing to page.
  assert.deepEqual(await core.headersPending!("finney", 1200, 4), {
    blocks: [],
    next: null,
  });
  // A header with no slot fills the parent hash and leaves the author
  // unknown, so the block stays pending.
  assert.deepEqual(
    await core.repairHeaders!("finney", [
      {
        block_number: 1200,
        block_hash: hash(1200),
        parent_hash: hash(1199),
        author: null,
      },
    ]),
    { repaired: 1, unheld: 0 },
  );
  assert.deepEqual(await header(1200), {
    parent_hash: hash(1199),
    author: null,
  });
  assert.deepEqual(
    (await core.headersPending!("finney", null, 4)).blocks.map(
      (block) => block.block_number,
    ),
    [1201, 1200],
  );
});
