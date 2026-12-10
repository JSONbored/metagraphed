// The chain core's writer on TimescaleDB itself: a re-post fills a held
// extrinsic's null signer, and every derivation of a signer with it.
//
// A post-quantum account signs with a MultiAddress::Raw address, a
// hashed-account authorization led by its AccountId32, and the producer read
// that as no signer until it read the authorization: those extrinsics were
// written unsigned, and a re-post's insert keeps a held row (DO NOTHING) and
// passes a whole block by. Here, over the real writer (src/chain-core-pg.ts)
// and every chain-core migration it writes through:
//
// - blocks written with one extrinsic unsigned, their chunk compressed, then
//   re-posted with its signer: the row takes it, the signer index (0064)
//   holds it, and the day rollups (0119) are again what the rows fold to;
// - a held signer differing from the re-post's is kept and logged;
// - an unsigned extrinsic (the timestamp inherent) stays unsigned;
// - a re-post with nothing to fill writes nothing and logs nothing.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { Client } from "pg";
import { createPgChainCore } from "../src/chain-core-pg.ts";
import type { ChainCoreRows, ChainCoreStore } from "../src/chain-core-pg.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";
import { encodeAccountId32 } from "../src/ss58.ts";
import { tsdbFixtureUrl } from "./helpers/pg18-fixture.ts";

const url = tsdbFixtureUrl().toString();
const client = new Client({
  connectionString: url,
  connectionTimeoutMillis: 5000,
});
const migration = (name: string) =>
  readFileSync(
    new URL(`../migrations/postgres/${name}`, import.meta.url),
    "utf8",
  );

const BASE = 9_678_000;
/** Chunks of 20 blocks, so the first ten blocks' chunk can be compressed. */
const CHUNK = 20;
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
 * wrote it), each with one event. */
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
    chainEventRows: calls.map((_, i) => ({
      block_number: n,
      event_index: i,
      pallet: "System",
      method: "ExtrinsicSuccess",
      args: "[]",
      phase: "ApplyExtrinsic",
      extrinsic_index: i,
      observed_at: at,
    })),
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
    merged.chainEventRows.push(...one.chainEventRows);
  }
  return merged;
}

const logged: string[] = [];
let core: ChainCoreStore;

/** The account id the core holds for an SS58 address. */
async function idOf(ss58: string): Promise<string> {
  const { rows } = await client.query<{ id: string }>(
    "SELECT account::text AS id FROM chain.accounts WHERE ss58 = $1",
    [ss58],
  );
  return rows[0]!.id;
}

/** Whether the signer index and the day rollups hold exactly what the rows
 * fold to, and no part is left unfolded. */
async function derivationsMatchRows() {
  const { rows } = await client.query<Record<string, number>>(`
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
  assert.deepEqual(rows[0], {
    missing_days: 0,
    extra_days: 0,
    missing_signer_days: 0,
    extra_signer_days: 0,
    missing_keys: 0,
    extra_keys: 0,
    parts: 0,
  });
}

async function signerAt(n: number, index: number) {
  const { rows } = await client.query<{ signer: string | null }>(
    `SELECT signer::text AS signer FROM chain.extrinsics
     WHERE network_id = 'finney' AND block_number = $1 AND extrinsic_index = $2`,
    [n, index],
  );
  return rows[0]!.signer;
}

const heldSigners = () =>
  logged
    .map((line) => JSON.parse(line) as Record<string, unknown>)
    .filter((line) => line.event === "chain-core-held-signers");

describe("a re-post fills a held extrinsic's null signer on TimescaleDB", () => {
  before(async () => {
    await client.connect();
    await client.query("CREATE EXTENSION IF NOT EXISTS timescaledb");
    // The suite's files share one database: each starts and ends with no
    // chain or state schema of its own.
    await client.query("DROP SCHEMA IF EXISTS state CASCADE");
    await client.query("DROP SCHEMA IF EXISTS chain CASCADE");
    for (const name of [
      "0057_chain_core.sql",
      "0058_chain_core_reads.sql",
      "0059_chain_core_block_time.sql",
      "0060_subnet_emission_state.sql",
      "0061_subnet_commitments.sql",
      "0063_chain_core_columnstore.sql",
      "0064_chain_core_extrinsic_keys.sql",
      "0067_chain_core_block_headers.sql",
      "0068_chain_core_account_keys.sql",
      "0092_chain_core_weight_spans.sql",
      "0093_chain_core_account_rollups.sql",
      "0095_state_relations.sql",
      "0099_chain_core_compress_locks.sql",
      "0100_chain_core_owner_changes.sql",
      "0105_chain_core_transfer_pairs.sql",
      "0109_chain_core_subnet_event_spans.sql",
      "0110_chain_core_stake_nominator_spans.sql",
    ])
      await client.query(migration(name));
    for (const table of [
      "chain.events",
      "chain.extrinsics",
      "chain.account_events",
    ])
      await client.query(
        `SELECT set_chunk_time_interval('${table}', ${CHUNK})`,
      );
    for (const name of [
      "0106_chain_core_write_lock_order.sql",
      "0112_chain_core_fill_settings.sql",
      "0119_chain_core_extrinsic_days.sql",
    ])
      await client.query(migration(name));
    core = createPgChainCore(
      {
        transaction: async (callback) => {
          await client.query("BEGIN");
          try {
            const outcome = await callback({
              query: async <T>(text: string, values: unknown[] = []) =>
                (await client.query(toPositionalPlaceholders(text), values))
                  .rows as T[],
            });
            await client.query("COMMIT");
            return outcome;
          } catch (error) {
            await client.query("ROLLBACK");
            throw error;
          }
        },
      },
      (line) => logged.push(line),
    );
  });

  after(async () => {
    await client.query("DROP SCHEMA IF EXISTS state CASCADE");
    await client.query("DROP SCHEMA IF EXISTS chain CASCADE");
    await client.end();
  });

  it("a re-post fills the null signer in a compressed chunk, with its index and day rollups", async () => {
    // As the producer first wrote them: the post-quantum extrinsic unsigned.
    await core.write("finney", blocks(BASE, 10, null));
    // A later block, so the first ten blocks' chunk is not the newest.
    await core.write("finney", blocks(BASE + CHUNK, 1, QUANTUM));
    const compressed = await client.query<{ n: number }>(`
      SELECT count(*)::int AS n FROM (SELECT compress_chunk(c, true) FROM (
        SELECT c FROM show_chunks('chain.extrinsics') c ORDER BY 1 LIMIT 1) s) d`);
    assert.equal(compressed.rows[0]!.n, 1);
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

  it("keeps a held signer that differs from the re-post's, and logs it", async () => {
    logged.length = 0;
    const rows = block(BASE + 4, QUANTUM, OTHER);
    await core.write("finney", rows);
    assert.equal(await signerAt(BASE + 4, 1), await idOf(CLASSICAL));
    await derivationsMatchRows();
    assert.deepEqual(
      heldSigners().map(({ filled, differing }) => ({ filled, differing })),
      [{ filled: 0, differing: 1 }],
    );
  });

  it("a re-post with nothing to fill writes and logs nothing", async () => {
    logged.length = 0;
    await core.write("finney", blocks(BASE, 10, QUANTUM));
    assert.deepEqual(heldSigners(), []);
    await derivationsMatchRows();
  });
});
