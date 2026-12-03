// The chain-ownership lane over the chain core reads the SubnetOwnerChanged
// stream from the table 0100's insert trigger keeps (src/chain-core-ownership.ts),
// held here to the rows the lanes' derived events table gives for the same
// floor, on PGlite with the chain core's own migrations; and declines until the
// writer's fill of the rows held before 0100 has passed its first block.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, describe, test } from "vitest";
import { createPgChainCore } from "../src/chain-core-pg.ts";
import type { ChainCoreRows } from "../src/chain-core-pg.ts";
import {
  chainCoreProjectionEnv,
  chainCoreProjectionReader,
  readChainCoreLakeFloors,
} from "../src/chain-core-projection.ts";
import { loadChainCoreOwnershipRows } from "../src/chain-core-ownership.ts";
import { PROJECTION_LANES } from "../src/projection-lanes.ts";
import { fetchOwnershipChangeRows } from "../src/subnet-ownership-cold-tier.ts";
import { resetModuleState } from "../src/module-state-registry.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";

const sql = (name: string) =>
  readFileSync(
    new URL(`../migrations/postgres/${name}`, import.meta.url),
    "utf8",
  );
const CHAIN_CORE = [
  "0057_chain_core.sql",
  "0058_chain_core_reads.sql",
  "0059_chain_core_block_time.sql",
  "0064_chain_core_extrinsic_keys.sql",
  "0067_chain_core_block_headers.sql",
];
const OWNER_CHANGES = "0100_chain_core_owner_changes.sql";

const BASE = 9_700_000;
const BLOCKS = 400;
const STEP = 12_000;
const T0 = Date.parse("2026-11-20T00:00:00Z");
const NOW = T0 + BLOCKS * STEP;
const hash = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;

/** Blocks whose events include a SubnetOwnerChanged, and its arguments. */
const CHANGES = new Map<number, unknown[]>([
  [3, [7, "0x" + "01".repeat(32), "0x" + "02".repeat(32)]],
  [150, [12, "0x" + "03".repeat(32), "0x" + "04".repeat(32)]],
  [151, [[12], "0x" + "04".repeat(32), "0x" + "05".repeat(32)]],
]);

const lane = PROJECTION_LANES.find((l) => l.name === "chain-ownership")!;

afterEach(() => resetModuleState());

function block(i: number, ownerChanges = true): ChainCoreRows {
  const n = BASE + i;
  const at = T0 + i * STEP;
  const events: [string, string, unknown[]][] = [
    ["Balances", "Withdraw", []],
    ["SubtensorModule", "WeightsSet", [1, i % 64]],
  ];
  const change = ownerChanges ? CHANGES.get(i) : undefined;
  if (change) events.push(["SubtensorModule", "SubnetOwnerChanged", change]);
  // Another pallet's event of the same name is not the stream.
  if (ownerChanges && i % 97 === 5)
    events.push(["Other", "SubnetOwnerChanged", [1, 2, 3]]);
  return {
    blockRows: [
      {
        block_number: n,
        block_hash: hash(n),
        spec_version: 497,
        observed_at: at + 900,
      },
    ],
    extrinsicRows: [
      {
        block_number: n,
        extrinsic_index: 0,
        extrinsic_hash: hash(n * 10),
        signer: null,
        call_module: "Timestamp",
        call_function: "set",
        success: true,
        fee_tao: "0",
        tip_tao: "0",
        call_args: JSON.stringify([{ name: "now", value: at }]),
        observed_at: at,
      },
    ],
    chainEventRows: events.map(([pallet, method, args], e) => ({
      block_number: n,
      event_index: e,
      pallet,
      method,
      args: JSON.stringify(args),
      phase: "ApplyExtrinsic",
      extrinsic_index: 0,
      observed_at: at,
    })),
    accountEventRows: [],
  };
}

function range(from: number, to: number, ownerChanges = true): ChainCoreRows {
  const merged: ChainCoreRows = {
    blockRows: [],
    extrinsicRows: [],
    chainEventRows: [],
    accountEventRows: [],
  };
  for (let i = from; i <= to; i += 1) {
    const one = block(i, ownerChanges);
    merged.blockRows.push(...one.blockRows);
    merged.extrinsicRows.push(...one.extrinsicRows);
    merged.chainEventRows.push(...one.chainEventRows);
  }
  return merged;
}

async function loaded({
  from = 0,
  ownerChanges = true,
  heldBefore = false,
}: { from?: number; ownerChanges?: boolean; heldBefore?: boolean } = {}) {
  const db = new PGlite();
  for (const file of CHAIN_CORE) await db.exec(sql(file));
  // 0100 before the writes (its trigger keeps every row), or after them (the
  // rows held before it are its fill's).
  if (!heldBefore) await db.exec(sql(OWNER_CHANGES));
  const core = createPgChainCore({
    transaction: (callback) =>
      db.transaction((tx) =>
        callback({
          query: async (text, values = []) =>
            (await tx.query(toPositionalPlaceholders(text), values))
              .rows as never,
        }),
      ),
  });
  for (let at = 0; at < BLOCKS; at += 100)
    await core.write("finney", range(at, at + 99, ownerChanges));
  if (heldBefore) await db.exec(sql(OWNER_CHANGES));
  await db.exec(`
    DELETE FROM chain.coverage;
    INSERT INTO chain.coverage (network_id, family, complete_from, complete_through)
    SELECT 'finney', f, ${BASE + from}, ${BASE + BLOCKS - 1}
    FROM unnest(ARRAY['blocks', 'extrinsics', 'events', 'account_events']) f;`);
  const statements: string[] = [];
  const store = {
    query: async <Row>(text: string, values: unknown[] = []) => {
      statements.push(text);
      return (await db.query(toPositionalPlaceholders(text), values))
        .rows as Row[];
    },
  };
  const env = {
    NATIVE_PROJECTIONS: "enabled",
    NATIVE_CHAIN_READ_STORE: { tables: [], store },
  };
  return { db, env, store, statements };
}

/** Driver-neutral rows: a bigint and its digits compare equal. */
const canonical = (rows: Record<string, unknown>[]) =>
  JSON.parse(
    JSON.stringify(rows, (_key, value) =>
      typeof value === "bigint" ? Number(value) : value,
    ),
    (_key, value) =>
      typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value,
  );

describe("the chain-ownership lane over the chain core", () => {
  test("reads the trigger's table and gives the derived table's rows, from the same floor", async () => {
    const made = await loaded({ from: 100 });
    const env = await chainCoreProjectionEnv(
      made.env as unknown as Env,
      ["mainnet"],
      NOW,
    );
    made.statements.length = 0;
    const body = await lane.compute(env!, "mainnet");
    const reads = [...made.statements];

    // The rows the lanes' derived events table gives for the same floor.
    const floors = await readChainCoreLakeFloors(made.store, "mainnet");
    const floorMs = floors.chain_events!.ms;
    const derived = await fetchOwnershipChangeRows(
      made.env as never,
      "mainnet",
      chainCoreProjectionReader(made.store, { mainnet: floors }),
      floorMs,
    );
    assert.ok(derived, "the derived read answers on the fixture");

    assert.ok(body);
    assert.deepEqual(
      canonical(body.rows as Record<string, unknown>[]),
      canonical(derived),
    );
    // Blocks 150 and 151 are at or past the floor; block 3 is below it, and
    // the other pallet's event of the same name is never in the stream.
    assert.equal(body.row_count, 2);
    assert.deepEqual(
      (body.rows as { block_number: unknown }[]).map((row) =>
        Number(row.block_number),
      ),
      [BASE + 150, BASE + 151],
    );
    assert.ok(
      (body.rows as { args: unknown }[]).every(
        (row) => typeof row.args !== "string",
      ),
      "args restored to the driver's parsed shape",
    );
    assert.equal(body.events_from, new Date(floorMs).toISOString());
    assert.equal(body.generated_at, new Date(NOW).toISOString());

    // The stream is the trigger's table, never chain.events or the derived
    // table.
    assert.ok(
      reads.some((text) => text.includes("FROM chain.subnet_owner_changes o")),
    );
    assert.ok(reads.every((text) => !text.includes("chain.events")));
    assert.ok(reads.every((text) => !text.includes("FROM (SELECT")));
    await made.db.close();
  });

  test("a core whose events reach genesis keeps the genesis shape", async () => {
    const statements: string[] = [];
    const env = {
      NATIVE_CHAIN_READ_STORE: {
        tables: [],
        store: {
          query: async (text: string, values: unknown[] = []) => {
            statements.push(text);
            if (statements.length === 1)
              return [
                { floor_block: "0", floor_ms: "1584000000000", filled: true },
              ];
            assert.deepEqual(values, ["finney", 0]);
            return [{ block_number: "5", pallet: "SubtensorModule" }];
          },
        },
      },
    };
    const stream = await loadChainCoreOwnershipRows(env, "mainnet");
    assert.deepEqual(stream, {
      rows: [{ block_number: "5", pallet: "SubtensorModule" }],
      fromMs: null,
    });
    assert.match(statements[1]!, /FROM chain\.subnet_owner_changes o /);
  });

  test("through the lane, a genesis core states no events_from, and an unreadable args cell declines", async () => {
    const store = (args: string) => ({
      NATIVE_CHAIN_READ_STORE: {
        tables: [],
        store: {
          query: async (text: string) =>
            text.includes("chain.coverage")
              ? [{ floor_block: 0, floor_ms: 1584000000000, filled: true }]
              : [
                  {
                    block_number: 5,
                    pallet: "SubtensorModule",
                    method: "SubnetOwnerChanged",
                    args,
                    observed_at: 1584000012000,
                  },
                ],
        },
      },
    });
    const body = await lane.compute(
      store('[7, "0x01", "0x02"]') as unknown as Env,
      "mainnet",
    );
    assert.ok(body);
    assert.equal(body.row_count, 1);
    assert.deepEqual((body.rows as { args: unknown }[])[0]!.args, [
      7,
      "0x01",
      "0x02",
    ]);
    assert.ok(!("events_from" in body), "a genesis stream has no floor");

    assert.equal(
      await lane.compute(store("[7, not json") as unknown as Env, "mainnet"),
      null,
    );
  });

  test("a kind the core never stored is an empty stream, a measured answer", async () => {
    const made = await loaded({ ownerChanges: false });
    made.statements.length = 0;
    const stream = await loadChainCoreOwnershipRows(made.env, "mainnet");
    assert.deepEqual(stream?.rows, []);
    assert.equal(typeof stream?.fromMs, "number");
    await made.db.close();
  });

  test("the rows held before 0100 are its fill's: declines until the fill passes its first block, then the same stream", async () => {
    const made = await loaded({ from: 100, heldBefore: true });
    const env = await chainCoreProjectionEnv(
      made.env as unknown as Env,
      ["mainnet"],
      NOW,
    );
    // Held before the trigger existed: nothing in the table, and the fill's
    // record covers every block the core holds.
    const [record] = (
      await made.db.query<{ first_block: number; pending_through: number }>(
        "SELECT first_block::int, pending_through::int FROM chain.subnet_owner_change_fill",
      )
    ).rows;
    assert.deepEqual(record, {
      first_block: BASE,
      pending_through: BASE + BLOCKS - 1,
    });
    assert.equal(await loadChainCoreOwnershipRows(made.env, "mainnet"), null);
    assert.equal(await lane.compute(env!, "mainnet"), null);

    // A slice at a time, 250 blocks each, every slice but the last still
    // declining.
    let slices = 0;
    for (;;) {
      const [left] = (
        await made.db.query<{ pending: boolean }>(
          "SELECT bool_or(pending_through >= first_block) AS pending FROM chain.subnet_owner_change_fill",
        )
      ).rows;
      if (!left!.pending) break;
      assert.equal(await loadChainCoreOwnershipRows(made.env, "mainnet"), null);
      await made.db.exec("SELECT chain.fill_subnet_owner_changes()");
      slices += 1;
      assert.ok(slices <= 10, "the fill ends");
    }
    assert.equal(slices, Math.ceil(BLOCKS / 250));

    const filled = await made.db.query<{ block_number: number }>(
      "SELECT block_number::int FROM chain.subnet_owner_changes ORDER BY 1",
    );
    // Every SubnetOwnerChanged the core holds, block 3 below the floor
    // included, and never the other pallet's event of the same name.
    assert.deepEqual(
      filled.rows.map((row) => row.block_number),
      [BASE + 3, BASE + 150, BASE + 151],
    );
    const body = await lane.compute(env!, "mainnet");
    assert.ok(body);
    assert.deepEqual(
      (body.rows as { block_number: unknown }[]).map((row) =>
        Number(row.block_number),
      ),
      [BASE + 150, BASE + 151],
    );

    // A later insert's own change is the trigger's, not a slice's.
    const next = block(BLOCKS, false);
    next.chainEventRows.push({
      ...next.chainEventRows[0]!,
      event_index: 2,
      pallet: "SubtensorModule",
      method: "SubnetOwnerChanged",
      args: JSON.stringify([9, "0x" + "06".repeat(32), "0x" + "07".repeat(32)]),
    });
    const core = createPgChainCore({
      transaction: (callback) =>
        made.db.transaction((tx) =>
          callback({
            query: async (text, values = []) =>
              (await tx.query(toPositionalPlaceholders(text), values))
                .rows as never,
          }),
        ),
    });
    await core.write("finney", next);
    // The write restates the coverage from the blocks the core holds, so the
    // floor is BASE again and block 3's change is served beside the new one.
    const stream = await loadChainCoreOwnershipRows(made.env, "mainnet");
    assert.deepEqual(
      stream?.rows.map((row) => Number(row.block_number)),
      [BASE + 3, BASE + 150, BASE + 151, BASE + BLOCKS],
    );
    await made.db.close();
  });

  test("no events coverage, or a failed read, declines", async () => {
    const made = await loaded();
    await made.db.exec("DELETE FROM chain.coverage WHERE family = 'events'");
    assert.equal(await loadChainCoreOwnershipRows(made.env, "mainnet"), null);
    const env = await chainCoreProjectionEnv(
      made.env as unknown as Env,
      ["mainnet"],
      NOW,
    );
    assert.equal(await lane.compute(env!, "mainnet"), null);
    await made.db.close();

    const failing = {
      NATIVE_CHAIN_READ_STORE: {
        tables: [],
        store: {
          query: async () => {
            throw new Error("canceling statement due to statement timeout");
          },
        },
      },
    };
    assert.equal(await loadChainCoreOwnershipRows(failing, "mainnet"), null);
  });

  test("an unreadable floor, or a fill not stated done, declines before the stream is read", async () => {
    for (const row of [
      { floor_block: null, floor_ms: 1, filled: true },
      { floor_block: "x", floor_ms: 1, filled: true },
      { floor_block: 5, floor_ms: -1, filled: true },
      { floor_block: 5, floor_ms: 1, filled: false },
      { floor_block: 5, floor_ms: 1, filled: "true" },
      { floor_block: 5, floor_ms: 1 },
    ]) {
      const statements: string[] = [];
      const env = {
        NATIVE_CHAIN_READ_STORE: {
          tables: [],
          store: {
            query: async (text: string) => {
              statements.push(text);
              return [row];
            },
          },
        },
      };
      assert.equal(
        await loadChainCoreOwnershipRows(env, "mainnet"),
        null,
        JSON.stringify(row),
      );
      assert.equal(statements.length, 1, JSON.stringify(row));
    }
  });

  test("no chain core bound leaves the lane its own source", async () => {
    assert.equal(await loadChainCoreOwnershipRows({}, "mainnet"), undefined);
  });
});
