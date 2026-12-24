// Whether a stake event was a transfer between accounts
// (src/chain-core-account-performance.ts), on TimescaleDB itself, over a
// compressed account index.
//
// The question was one EXISTS over the account index, which the planner may
// turn into a join: it then reads every stake event of the network to answer
// for a few hundred of one account's. On 2026-12-24 five of six subnet owners'
// performance reads ended at the 30 s statement limit in it. It is now one
// step of the primary key per event, so its cost follows the events asked for.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { Client } from "pg";
import { TRANSFERRED_SQL } from "../src/chain-core-account-performance.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";
import { tsdbFixtureUrl } from "./helpers/pg18-fixture.ts";

const client = new Client({
  connectionString: tsdbFixtureUrl().toString(),
  connectionTimeoutMillis: 5000,
});
const migration = (name: string) =>
  readFileSync(
    new URL(`../migrations/postgres/${name}`, import.meta.url),
    "utf8",
  );

const BASE = 9_000_000;
/** A tenth of the fleet's 50,400-block chunk. */
const CHUNK = 5040;
const CHUNKS = 6;
const BLOCKS = CHUNK * CHUNKS;
const KIND = { StakeAdded: 1, StakeRemoved: 2 };
const [ME, SENDER, OTHER] = [1, 2, 3];
const RAO = 7_000_000_000;
const ss58 = (id: number) =>
  "5" + String(id).padStart(47, "A").replace(/0/g, "z");

/** One block's events: [index, extrinsic, kind, coldkey, rao]. */
const EVENTS: [number, number, number, number, number][] = [
  // Stake another account sent: out of its stake, then into mine.
  [0, 1, KIND.StakeRemoved, SENDER, RAO],
  [3, 1, KIND.StakeAdded, ME, RAO],
  // Bought: the removal before it is of another amount.
  [10, 2, KIND.StakeRemoved, SENDER, RAO + 1],
  [11, 2, KIND.StakeAdded, ME, RAO],
  // Moved by me: the removal before it is my own.
  [20, 3, KIND.StakeRemoved, ME, RAO],
  [21, 3, KIND.StakeAdded, ME, RAO],
  // Another extrinsic's removal.
  [30, 4, KIND.StakeRemoved, SENDER, RAO],
  [31, 5, KIND.StakeAdded, ME, RAO],
  // Seven events apart: too far to be the same transfer.
  [40, 6, KIND.StakeRemoved, SENDER, RAO],
  [47, 6, KIND.StakeAdded, ME, RAO],
  // Sent by me: out of my stake, then into another's.
  [50, 7, KIND.StakeRemoved, ME, RAO],
  [56, 7, KIND.StakeAdded, OTHER, RAO],
];
const MINE = EVENTS.filter(([, , , coldkey]) => coldkey === ME);
const TRANSFERS = [3, 50];
/** Blocks across every chunk whose events are asked about. */
const ASKED = Array.from(
  { length: 60 },
  (_, i) => BASE + 17 + Math.floor((i * (BLOCKS - 20)) / 60),
);

describe("a stake transfer is found by the event's own key", () => {
  before(async () => {
    await client.connect();
    await client.query("CREATE EXTENSION IF NOT EXISTS timescaledb");
    // The suite's files share one database: each starts and ends with no
    // chain schema of its own.
    await client.query("DROP SCHEMA IF EXISTS chain CASCADE");
    for (const name of [
      "0057_chain_core.sql",
      "0058_chain_core_reads.sql",
      "0059_chain_core_block_time.sql",
      "0063_chain_core_columnstore.sql",
    ])
      await client.query(migration(name));
    await client.query(
      `SELECT set_chunk_time_interval('chain.account_events', ${CHUNK})`,
    );
    for (const id of [ME, SENDER, OTHER])
      await client.query(
        "INSERT INTO chain.accounts (account, public_key, ss58, first_network_id, first_block) " +
          "OVERRIDING SYSTEM VALUE VALUES ($1::int, decode(lpad(to_hex($1::int), 64, '0'), 'hex'), $2, 'finney', $3)",
        [id, ss58(id), BASE],
      );
    await client.query(
      "INSERT INTO chain.event_kinds (kind, pallet, name) OVERRIDING SYSTEM VALUE VALUES " +
        `(${KIND.StakeAdded}, 'SubtensorModule', 'StakeAdded'), ` +
        `(${KIND.StakeRemoved}, 'SubtensorModule', 'StakeRemoved')`,
    );
    await client.query(
      "INSERT INTO chain.account_events (network_id, block_number, event_index, extrinsic_index, " +
        "kind, coldkey, hotkey, netuid, amount_rao, alpha_rao) " +
        `SELECT 'finney', b, e.i, e.x, e.k, e.c, ${OTHER}, 7, e.r, e.r ` +
        `FROM generate_series(${BASE}, ${BASE + BLOCKS - 1}) b, ` +
        "unnest($1::int[], $2::int[], $3::int[], $4::int[], $5::bigint[]) AS e(i, x, k, c, r)",
      [0, 1, 2, 3, 4].map((at) => EVENTS.map((event) => event[at])),
    );
    await client.query(
      "SELECT compress_chunk(c, true) FROM (" +
        "SELECT c FROM show_chunks('chain.account_events') c " +
        `ORDER BY 1 LIMIT ${CHUNKS - 1}) s`,
    );
    await client.query("ANALYZE chain.account_events");
  });

  after(async () => {
    await client.query("DROP SCHEMA IF EXISTS chain CASCADE");
    await client.end();
  });

  it("answers for each event, in few pages an event", async () => {
    const asked = ASKED.flatMap((block) =>
      MINE.map(([event, extrinsic, kind, , rao]) => ({
        block,
        event,
        extrinsic,
        rao,
        added: kind === KIND.StakeAdded,
      })),
    );
    const values = [
      asked.map((row) => row.block),
      asked.map((row) => row.event),
      asked.map((row) => row.extrinsic),
      asked.map((row) => row.rao),
      asked.map((row) => row.added),
      "finney",
      ss58(ME),
    ];
    const text = toPositionalPlaceholders(TRANSFERRED_SQL);
    const { rows } = await client.query<{ block: number; event: number }>(
      text,
      values,
    );
    assert.deepEqual(
      rows.map((row) => `${row.block}:${row.event}`).sort(),
      ASKED.flatMap((block) =>
        TRANSFERS.map((event) => `${block}:${event}`),
      ).sort(),
    );
    const explained = await client.query<{ "QUERY PLAN": unknown }>(
      `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${text}`,
      values,
    );
    const [plan] = explained.rows[0]!["QUERY PLAN"] as {
      Plan: Record<string, number>;
      "Execution Time": number;
    }[];
    const pages =
      (plan!.Plan["Shared Hit Blocks"] ?? 0) +
      (plan!.Plan["Shared Read Blocks"] ?? 0);
    console.log(
      `account-performance-transferred: ${JSON.stringify({ events: asked.length, pages, ms: plan!["Execution Time"] })}`,
    );
    assert.ok(pages <= asked.length * 200, `${pages} pages`);
  });
});
