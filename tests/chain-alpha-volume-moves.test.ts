// What the chain-alpha-volume lane counts as volume, run against the chain
// core's own schema: a trade and a move between subnets are, stake that only
// changed hands within one subnet is not (#14373).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { describe, test } from "vitest";
import { chainCoreProjectionReader } from "../src/chain-core-projection.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";
import { chainAlphaVolumeSql } from "../src/projection-lanes.ts";

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 23, 0);
const FIRST = 9_770_000;
const BLOCKS = 10;

type Stake = [
  block: number,
  event: number,
  extrinsic: number | null,
  kind: "StakeAdded" | "StakeRemoved",
  netuid: number,
  alpha: number,
  tao: number,
];

async function volume(rows: Stake[]) {
  const db = new PGlite();
  for (const file of [
    "0057_chain_core.sql",
    "0058_chain_core_reads.sql",
    "0059_chain_core_block_time.sql",
  ])
    await db.exec(
      readFileSync(
        new URL(`../migrations/postgres/${file}`, import.meta.url),
        "utf8",
      ),
    );
  await db.exec(`
    SELECT chain.ensure_partitions('finney', ${FIRST}, ${FIRST + BLOCKS});
    INSERT INTO chain.event_kinds (pallet, name) VALUES
      ('SubtensorModule', 'StakeAdded'), ('SubtensorModule', 'StakeRemoved');
    INSERT INTO chain.accounts (public_key, ss58, first_network_id, first_block)
    VALUES (decode(repeat('01', 32), 'hex'), repeat('5', 48), 'finney', 0);
    INSERT INTO chain.blocks (network_id, block_number, block_hash, spec_version,
      produced_at, extrinsic_count, event_count, fee_rao, tip_rao, observed_at)
    SELECT 'finney', ${FIRST} + g, decode(lpad(to_hex(${FIRST} + g), 64, '0'), 'hex'),
      509, to_timestamp((${NOW} - (${BLOCKS} - g) * 12000) / 1000.0), 9, 99, 0, 0, now()
    FROM generate_series(0, ${BLOCKS}) g;`);
  for (const [block, event, extrinsic, kind, netuid, alpha, tao] of rows)
    await db.query(
      `INSERT INTO chain.account_events (network_id, block_number, event_index,
         extrinsic_index, kind, hotkey, netuid, alpha_rao, amount_rao)
       SELECT 'finney', $1, $2, $3, kind, 1, $4, $5, $6
       FROM chain.event_kinds WHERE name = $7`,
      [FIRST + block, event, extrinsic, netuid, alpha * 1e9, tao * 1e9, kind],
    );
  const floor = { block: FIRST, ms: NOW - 2 * DAY };
  const read = chainCoreProjectionReader(
    {
      query: async <R>(text: string, values: unknown[] = []) =>
        (await db.query(toPositionalPlaceholders(text), values)).rows as R[],
    },
    {
      mainnet: {
        blocks: floor,
        extrinsics: floor,
        chain_events: floor,
        account_events: floor,
      },
    },
  );
  const found = await read({}, chainAlphaVolumeSql("mainnet", NOW - DAY));
  await db.close();
  assert.ok(found, "the chain core answered the statement");
  return found
    .map((row) => ({
      netuid: Number(row.netuid),
      kind: row.event_kind,
      alpha: Number(row.alpha_volume),
      tao: Number(row.tao_volume),
      count: Number(row.event_count),
    }))
    .sort(
      (a, b) =>
        a.netuid - b.netuid || String(a.kind).localeCompare(String(b.kind)),
    );
}

describe("chainAlphaVolumeSql", () => {
  test("stake that changes hands within one subnet is not volume", async () => {
    assert.deepEqual(
      await volume([
        // One move, two back to back of the same size, and one no extrinsic made.
        [1, 4, 2, "StakeRemoved", 7, 50, 5],
        [1, 5, 2, "StakeAdded", 7, 50, 5],
        [2, 4, 1, "StakeRemoved", 7, 10, 1],
        [2, 5, 1, "StakeAdded", 7, 10, 1],
        [2, 6, 1, "StakeRemoved", 7, 10, 1],
        [2, 7, 1, "StakeAdded", 7, 10, 1],
        [3, 0, null, "StakeRemoved", 7, 8, 2],
        [3, 1, null, "StakeAdded", 7, 8, 2],
      ]),
      [],
    );
  });

  test("a move between subnets is a sale on one and a buy on the other", async () => {
    assert.deepEqual(
      await volume([
        [1, 4, 2, "StakeRemoved", 7, 30, 3],
        [1, 5, 2, "StakeAdded", 8, 40, 3],
        // The same amounts on both subnets are still two trades.
        [2, 4, 2, "StakeRemoved", 7, 5, 1],
        [2, 5, 2, "StakeAdded", 8, 5, 1],
      ]),
      [
        { netuid: 7, kind: "StakeRemoved", alpha: 35, tao: 4, count: 2 },
        { netuid: 8, kind: "StakeAdded", alpha: 45, tao: 4, count: 2 },
      ],
    );
  });

  test("a sale and a buy that are not one move both count", async () => {
    assert.deepEqual(
      await volume([
        // Neighbours of the same size from two extrinsics.
        [1, 4, 1, "StakeRemoved", 7, 20, 2],
        [1, 5, 2, "StakeAdded", 7, 20, 2],
        // One extrinsic, other events between them.
        [2, 4, 1, "StakeRemoved", 7, 10, 1],
        [2, 8, 1, "StakeAdded", 7, 10, 1],
        // The buy first.
        [3, 4, 1, "StakeAdded", 7, 6, 1],
        [3, 5, 1, "StakeRemoved", 7, 6, 1],
        // Different alpha, then different TAO.
        [4, 4, 1, "StakeRemoved", 7, 9, 1],
        [4, 5, 1, "StakeAdded", 7, 8, 1],
        [5, 4, 1, "StakeRemoved", 7, 4, 2],
        [5, 5, 1, "StakeAdded", 7, 4, 1],
      ]),
      [
        { netuid: 7, kind: "StakeAdded", alpha: 48, tao: 6, count: 5 },
        { netuid: 7, kind: "StakeRemoved", alpha: 49, tao: 7, count: 5 },
      ],
    );
  });
});
