// The account-event alerts' read on TimescaleDB itself: that it opens only the
// chunks its block range lies in, whatever the alerts filter on. Four chunks
// of account events, all but the newest compressed as the fleet keeps them;
// the range is the last blocks of the newest. The run prints one
// `alert-events-plan:` line with the plan.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { Client } from "pg";
import type { AlertEventFilter } from "../src/alert-event-store.ts";
import { createStateAlertEvents } from "../src/db/state-alert-events.ts";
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
const CHUNK = 1_000;
const BLOCKS = CHUNK * 4;
const HEAD = BASE + BLOCKS - 1;
const T0 = 1_795_000_000;
const ACCOUNTS = 500;
/** Shaped as an address: base58 has no 0. */
const ss58 = (id: number) =>
  `5${String(id).replaceAll("0", "Z").padStart(47, "A")}`;

const filter = (changes: Partial<AlertEventFilter>): AlertEventFilter => ({
  kind: null,
  netuid: null,
  account: null,
  minAmountTao: null,
  ...changes,
});
const statements: { text: string; values: unknown[] }[] = [];
const store = createStateAlertEvents({
  query: async <T>(text: string, values: unknown[] = []) => {
    statements.push({ text, values });
    return (await client.query(toPositionalPlaceholders(text), values))
      .rows as T[];
  },
});

/** That a statement reads the newest of the table's four chunks alone. */
async function opensOneChunk(name: string, table: string, text: string) {
  const plan = (
    await client.query<{ "QUERY PLAN": string }>(
      `EXPLAIN (ANALYZE, BUFFERS) ${text}`,
    )
  ).rows.map((row) => row["QUERY PLAN"]);
  console.log(`alert-events-plan: ${JSON.stringify({ name, plan })}`);
  const chunks = new Set(plan.join("\n").match(/_hyper_\d+_\d+_chunk/g) ?? []);
  const { rows: owned } = await client.query<{ chunk: string }>(
    `SELECT chunk_name AS chunk FROM timescaledb_information.chunks
     WHERE hypertable_schema = 'chain' AND hypertable_name = $1
     ORDER BY range_start_integer`,
    [table],
  );
  assert.equal(owned.length, 4);
  assert.deepEqual(
    owned.map(({ chunk }) => chunk).filter((chunk) => chunks.has(chunk)),
    [owned.at(-1)!.chunk],
  );
}

describe("the alerts' read of new account events", () => {
  before(async () => {
    await client.connect();
    await client.query("CREATE EXTENSION IF NOT EXISTS timescaledb");
    await client.query("DROP SCHEMA IF EXISTS chain CASCADE");
    for (const name of [
      "0057_chain_core.sql",
      "0058_chain_core_reads.sql",
      "0059_chain_core_block_time.sql",
      "0063_chain_core_columnstore.sql",
    ])
      await client.query(migration(name));
    for (const name of ["account_events", "events"])
      await client.query(
        `SELECT set_chunk_time_interval('chain.${name}', ${CHUNK})`,
      );
    await client.query(`
      INSERT INTO chain.accounts (public_key, ss58, first_network_id, first_block)
      SELECT decode(lpad(to_hex(g), 64, '0'), 'hex'), '5' || lpad(translate(g::text, '0', 'Z'), 47, 'A'), 'finney', ${BASE}
      FROM generate_series(1, ${ACCOUNTS}) g;
      INSERT INTO chain.event_kinds (kind, pallet, name) OVERRIDING SYSTEM VALUE VALUES
        (1, 'SubtensorModule', 'StakeAdded'), (2, 'Balances', 'Transfer');
      INSERT INTO chain.blocks (network_id, block_number, block_hash, spec_version,
        produced_at, extrinsic_count, event_count, fee_rao, tip_rao, observed_at)
      SELECT 'finney', b, decode(lpad(to_hex(b), 64, '0'), 'hex'), 600,
        to_timestamp(${T0} + (b - ${BASE}) * 12), 1, 10, 0, 0, now()
      FROM generate_series(${BASE}, ${HEAD}) b;
      INSERT INTO chain.account_events (network_id, block_number, event_index, extrinsic_index,
        kind, coldkey, hotkey, netuid, amount_rao)
      SELECT 'finney', b, i, i, 1 + i % 2, 1 + (b * 7 + i) % ${ACCOUNTS},
        1 + (b * 3 + i) % ${ACCOUNTS}, CASE WHEN i % 2 = 0 THEN i END, 1000000000::bigint * i
      FROM generate_series(${BASE}, ${HEAD}) b, generate_series(0, 9) i;
      INSERT INTO chain.events (network_id, block_number, event_index, kind, phase, extrinsic_index)
      SELECT 'finney', b, i, 1 + i % 2, 1, i
      FROM generate_series(${BASE}, ${HEAD}) b, generate_series(0, 9) i;
      SELECT compress_chunk(c, true) FROM (
        SELECT c FROM show_chunks('chain.account_events') c ORDER BY 1 LIMIT 3) s;
      SELECT compress_chunk(c, true) FROM (
        SELECT c FROM show_chunks('chain.events') c ORDER BY 1 LIMIT 3) s`);
    await client.query("ANALYZE");
    await client.query("SET search_path TO chain, public");
  });
  after(async () => {
    await client.query("DROP SCHEMA IF EXISTS chain CASCADE");
    await client.end();
  });

  for (const [name, filters] of Object.entries({
    "an account": [filter({ account: ss58(200) })],
    "a kind": [filter({ kind: "StakeAdded" })],
    "a subnet": [filter({ netuid: 4 })],
    "an amount": [filter({ minAmountTao: 3 })],
    "one of each": [
      filter({ account: ss58(200) }),
      filter({ kind: "Transfer" }),
      filter({ netuid: 4 }),
      filter({ kind: "StakeAdded", netuid: 2, minAmountTao: 2 }),
    ],
  }))
    it(`opens one chunk for ${name}`, async () => {
      statements.length = 0;
      const rows = await store.events(
        { from: HEAD - 49, to: HEAD },
        filters,
        5_000,
      );
      assert.ok(rows.length > 0);
      assert.ok(rows.every((row) => row.block >= HEAD - 49));
      await opensOneChunk(name, "account_events", statements.at(-1)!.text);
    });

  it("opens one chunk to see which blocks are whole", async () => {
    statements.length = 0;
    const from = HEAD - 49;
    const run = await store.wholeRun(from, HEAD);
    assert.deepEqual([run?.from, run?.to], [from, HEAD]);
    await opensOneChunk(
      "the whole blocks",
      "events",
      statements.find(({ text }) => text.includes("FROM events"))!.text,
    );
  });
});
