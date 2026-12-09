// The chain core's writer fills a held extrinsic's null signer from a
// re-post (src/chain-core-pg.ts), over PGlite with the signer index (0064)
// and the day rollups (0119) applied. The TimescaleDB suite
// (chain-core-held-signers.tsdb.ts) holds the same cases over a compressed
// chunk; this one holds them in the unit run:
//
// - a re-post fills the null signer, and the signer index and day rollups
//   are again what the rows fold to; the unsigned inherent stays unsigned;
// - a held signer differing from the re-post's is kept and logged;
// - a re-post with nothing to fill logs nothing.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { beforeAll, describe, test } from "vitest";
import {
  createPgChainCore,
  type ChainCoreDatabase,
  type ChainCoreRows,
} from "../src/chain-core-pg.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";
import { encodeAccountId32 } from "../src/ss58.ts";

const migration = (name: string) =>
  readFileSync(
    new URL(`../migrations/postgres/${name}`, import.meta.url),
    "utf8",
  );

const BASE = 9_678_000;
const T0 = 1_796_000_000_000;
const STEP = 12_000;

const account = (...bytes: number[]) => {
  const key = new Uint8Array(32);
  key.set(bytes);
  return encodeAccountId32(key)!;
};
const CLASSICAL = account(1);
const QUANTUM = account(2);
const OTHER = account(3);

/** Block `n`: the timestamp inherent, a classically signed extrinsic, and a
 * post-quantum one whose signer is `quantum` (null as the producer first
 * wrote it). */
function block(
  n: number,
  quantum: string | null,
  classical = CLASSICAL,
): ChainCoreRows {
  const at = T0 + (n - BASE) * STEP;
  const hash = (value: number) => `0x${value.toString(16).padStart(64, "0")}`;
  const calls: [string, string, string | null][] = [
    ["Timestamp", "set", null],
    ["Balances", "transfer_keep_alive", classical],
    ["SubtensorModule", "add_stake", quantum],
  ];
  return {
    blockRows: [
      {
        block_number: n,
        block_hash: hash(n),
        spec_version: 499,
        observed_at: at + 900,
      },
    ],
    extrinsicRows: calls.map(([pallet, name, signer], i) => ({
      block_number: n,
      extrinsic_index: i,
      extrinsic_hash: hash(n * 100 + i),
      signer,
      call_module: pallet,
      call_function: name,
      success: true,
      fee_tao: "0",
      tip_tao: "0",
      call_args: i === 0 ? JSON.stringify([{ name: "now", value: at }]) : "[]",
      observed_at: at,
    })),
    chainEventRows: [],
    accountEventRows: [],
  };
}

function blocks(from: number, count: number, quantum: string | null) {
  const merged: ChainCoreRows = {
    blockRows: [],
    extrinsicRows: [],
    chainEventRows: [],
    accountEventRows: [],
  };
  for (let n = from; n < from + count; n += 1) {
    const one = block(n, quantum);
    merged.blockRows.push(...one.blockRows);
    merged.extrinsicRows.push(...one.extrinsicRows);
  }
  return merged;
}

let db: PGlite;
let core: ReturnType<typeof createPgChainCore>;
const logged: string[] = [];

async function one<T>(text: string, values: unknown[] = []): Promise<T> {
  return (await db.query<T>(text, values)).rows[0]!;
}

const idOf = async (ss58: string) =>
  (
    await one<{ id: string }>(
      "SELECT account::text AS id FROM chain.accounts WHERE ss58 = $1",
      [ss58],
    )
  ).id;

const signerAt = async (n: number, index: number) =>
  (
    await one<{ signer: string | null }>(
      `SELECT signer::text AS signer FROM chain.extrinsics
       WHERE network_id = 'finney' AND block_number = $1 AND extrinsic_index = $2`,
      [n, index],
    )
  ).signer;

/** Whether the signer index and the day rollups hold exactly what the rows
 * fold to, and no part is left unfolded. */
async function derivationsMatchRows() {
  const row = await one<Record<string, number>>(`
    WITH r AS (SELECT x.*, (chain.epoch_ms(COALESCE(b.produced_at, b.observed_at)) / 86400000)::integer AS day
      FROM chain.extrinsics x JOIN chain.blocks b USING (network_id, block_number)),
    folded AS (SELECT network_id, day, count(*) AS extrinsics, count(*) FILTER (WHERE success) AS successful,
        count(signer) AS signed FROM r GROUP BY 1, 2),
    held AS (SELECT network_id, day, extrinsics, successful, signed FROM chain.extrinsic_days),
    signed AS (SELECT DISTINCT network_id, day, signer FROM r WHERE signer IS NOT NULL),
    kept AS (SELECT network_id, day, signer FROM chain.extrinsic_signer_days),
    keys AS (SELECT network_id, signer, block_number, extrinsic_index FROM r WHERE signer IS NOT NULL),
    indexed AS (SELECT network_id, signer, block_number, extrinsic_index FROM chain.extrinsic_signers)
    SELECT (SELECT count(*)::int FROM (SELECT * FROM folded EXCEPT SELECT * FROM held) m) AS missing_days,
      (SELECT count(*)::int FROM (SELECT * FROM held EXCEPT SELECT * FROM folded) x) AS extra_days,
      (SELECT count(*)::int FROM (SELECT * FROM signed EXCEPT SELECT * FROM kept) m) AS missing_signer_days,
      (SELECT count(*)::int FROM (SELECT * FROM kept EXCEPT SELECT * FROM signed) x) AS extra_signer_days,
      (SELECT count(*)::int FROM (SELECT * FROM keys EXCEPT SELECT * FROM indexed) m) AS missing_keys,
      (SELECT count(*)::int FROM (SELECT * FROM indexed EXCEPT SELECT * FROM keys) x) AS extra_keys,
      (SELECT count(*)::int FROM chain.extrinsic_day_parts) AS parts`);
  assert.deepEqual(row, {
    missing_days: 0,
    extra_days: 0,
    missing_signer_days: 0,
    extra_signer_days: 0,
    missing_keys: 0,
    extra_keys: 0,
    parts: 0,
  });
}

const heldSigners = () =>
  logged
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((line) => line.event === "chain-core-held-signers");

describe("a re-post fills a held extrinsic's null signer", () => {
  beforeAll(async () => {
    db = new PGlite();
    for (const name of [
      "0057_chain_core.sql",
      "0058_chain_core_reads.sql",
      "0059_chain_core_block_time.sql",
      "0064_chain_core_extrinsic_keys.sql",
      "0067_chain_core_block_headers.sql",
      "0119_chain_core_extrinsic_days.sql",
    ])
      await db.exec(migration(name));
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
    core = createPgChainCore(database, (line) => void logged.push(line));
  });

  test("the null signer is filled, with its index and day rollups, and the inherent stays unsigned", async () => {
    await core.write("finney", blocks(BASE, 10, null));
    assert.equal(await signerAt(BASE + 3, 2), null);
    await derivationsMatchRows();

    logged.length = 0;
    await core.write("finney", blocks(BASE, 10, QUANTUM));
    const quantum = await idOf(QUANTUM);
    for (let n = BASE; n < BASE + 10; n += 1) {
      assert.equal(await signerAt(n, 2), quantum, `block ${n}`);
      assert.equal(await signerAt(n, 0), null, `block ${n}'s inherent`);
    }
    await derivationsMatchRows();
    assert.deepEqual(heldSigners(), [
      {
        event: "chain-core-held-signers",
        network: "finney",
        from: BASE,
        through: BASE + 9,
        filled: 10,
        differing: 0,
      },
    ]);
  });

  test("a held signer that differs from the re-post's is kept and logged", async () => {
    logged.length = 0;
    await core.write("finney", block(BASE + 4, QUANTUM, OTHER));
    assert.equal(await signerAt(BASE + 4, 1), await idOf(CLASSICAL));
    await derivationsMatchRows();
    assert.deepEqual(
      heldSigners().map(({ filled, differing }) => ({ filled, differing })),
      [{ filled: 0, differing: 1 }],
    );
  });

  test("a re-post with nothing to fill logs nothing", async () => {
    logged.length = 0;
    await core.write("finney", blocks(BASE, 10, QUANTUM));
    assert.deepEqual(heldSigners(), []);
    await derivationsMatchRows();
  });
});
