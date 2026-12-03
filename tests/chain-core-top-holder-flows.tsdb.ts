// The top-holder leaderboard's flows (src/chain-core-top-holder-flows.ts) on
// TimescaleDB, over the rollups migration 0093's trigger writes.
//
// A block an hour for 100 UTC days from 2026-08-01, "now" at noon on the last.
// The accounts: A stakes 10 TAO two days ago, unstakes 4 twenty days ago,
// stakes 100 ninety-five days ago (outside every window) and receives a 1,000
// TAO transfer (not a stake event); B stakes 5 onto itself (side 3) fifty days
// ago; D stakes an amount the chain did not state ten days ago; V is only ever
// a hotkey. So A is 10 / 6 / 6, B 0 / 0 / 5, D 0 / null / null, and V and the
// quiet account Q are absent. Then the two ways the read declines: the fill
// pending, and a floor inside the widest window.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { Client } from "pg";
import { loadChainCoreTopHolderFlows } from "../src/chain-core-top-holder-flows.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";
import { encodeAccountId32 } from "../src/ss58.ts";
import { migrationBatches } from "./helpers/migration-sql.ts";
import { tsdbFixtureUrl } from "./helpers/pg18-fixture.ts";

const client = new Client({
  connectionString: tsdbFixtureUrl().toString(),
  connectionTimeoutMillis: 5000,
});
const apply = async (name: string) => {
  const sql = readFileSync(
    new URL(`../migrations/postgres/${name}`, import.meta.url),
    "utf8",
  );
  for (const part of migrationBatches(sql)) await client.query(part);
};

const BASE = 7_000_000;
const DAYS = 100;
const T0 = Date.parse("2026-08-01T00:00:00Z") / 1000;
const NOW = (T0 + (DAYS - 1) * 86_400 + 12 * 3600) * 1000;
const WINDOWS = { net_flow_7d: 7, net_flow_30d: 30, net_flow_90d: 90 };
/** The block at noon `daysAgo` days before now. */
const ago = (daysAgo: number) => BASE + (DAYS - 1 - daysAgo) * 24 + 12;
/** Account n's address: its public key is n, 32 bytes big-endian. */
const address = (n: number) =>
  encodeAccountId32(Buffer.from(n.toString(16).padStart(64, "0"), "hex"))!;
const [A, B, V, , D] = [1, 2, 3, 4, 5];
const SS58 = [1, 2, 3, 4, 5].map(address);
const [SA, SB, SD] = [A, B, D].map(address);
const STAKE_ADDED = 2;
const STAKE_REMOVED = 3;
const TRANSFER = 4;

const env = {
  NATIVE_CHAIN_READ_STORE: {
    store: {
      query: async (text: string, values?: unknown[]) =>
        (await client.query(toPositionalPlaceholders(text), values)).rows,
    },
  },
};
const read = () =>
  loadChainCoreTopHolderFlows(env, "mainnet", NOW, SS58, WINDOWS);

describe("top-holder flows from the account rollups", () => {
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
      "0064_chain_core_extrinsic_keys.sql",
      "0067_chain_core_block_headers.sql",
      "0068_chain_core_account_keys.sql",
      "0093_chain_core_account_rollups.sql",
    ])
      await apply(name);
    await client.query(`
      INSERT INTO chain.accounts (public_key, ss58, first_network_id, first_block)
      SELECT decode(lpad(to_hex(g), 64, '0'), 'hex'), (ARRAY['${SS58.join("','")}'])[g], 'finney', ${BASE}
      FROM generate_series(1, ${SS58.length}) g;
      INSERT INTO chain.event_kinds (pallet, name) VALUES
        ('Balances', 'Withdraw'), ('SubtensorModule', 'StakeAdded'),
        ('SubtensorModule', 'StakeRemoved'), ('Balances', 'Transfer');
      INSERT INTO chain.blocks (network_id, block_number, block_hash, spec_version,
        produced_at, extrinsic_count, event_count, fee_rao, tip_rao, observed_at)
      SELECT 'finney', b, decode(lpad(to_hex(b), 64, '0'), 'hex'), 497,
        to_timestamp(${T0} + (b - ${BASE}) * 3600), 1, 1, 0, 0, now()
      FROM generate_series(${BASE}, ${BASE + DAYS * 24 - 1}) b;
      INSERT INTO chain.coverage (network_id, family, complete_from, complete_through)
      VALUES ('finney', 'account_events', ${BASE}, ${BASE + DAYS * 24 - 1});`);
    const events: [number, number, number, number | null, number | null][] = [
      [ago(2), STAKE_ADDED, A, V, 10e9],
      [ago(20), STAKE_REMOVED, A, V, 4e9],
      [ago(95), STAKE_ADDED, A, V, 100e9],
      [ago(1), TRANSFER, A, null, 1000e9],
      [ago(50), STAKE_ADDED, B, B, 5e9],
      [ago(10), STAKE_ADDED, D, V, null],
    ];
    for (const [block, kind, coldkey, hotkey, amount] of events)
      await client.query(
        "INSERT INTO chain.account_events (network_id, block_number, event_index, kind, " +
          "coldkey, hotkey, netuid, amount_rao) VALUES ('finney', $1, 0, $2, $3, $4, 1, $5)",
        [block, kind, coldkey, hotkey, amount],
      );
  });

  after(async () => {
    await client.query("DROP SCHEMA IF EXISTS chain CASCADE");
    await client.end();
  });

  it("sums each named coldkey's stake flow per window, in TAO", async () => {
    const rows = await read();
    assert.ok(rows);
    const by = Object.fromEntries(rows.map((row) => [row.coldkey, row]));
    assert.deepEqual(Object.keys(by).sort(), [SA, SB, SD].sort());
    assert.deepEqual(by[SA!], {
      coldkey: SA,
      net_flow_7d: 10,
      net_flow_30d: 6,
      net_flow_90d: 6,
    });
    assert.deepEqual(by[SB!], {
      coldkey: SB,
      net_flow_7d: 0,
      net_flow_30d: 0,
      net_flow_90d: 5,
    });
    assert.deepEqual(by[SD!], {
      coldkey: SD,
      net_flow_7d: 0,
      net_flow_30d: null,
      net_flow_90d: null,
    });
  });

  it("reads the rollups by their account-leading key", async () => {
    await client.query("SET enable_seqscan = off");
    try {
      const { rows } = await client.query<{ "QUERY PLAN": string }>(
        "EXPLAIN SELECT * FROM chain.account_event_rollups WHERE network_id = 'finney' " +
          "AND account = 1 AND side IN (1, 3) AND day >= '2026-08-11'",
      );
      assert.match(
        rows.map((row) => row["QUERY PLAN"]).join("\n"),
        /account_event_rollups_pkey/,
      );
    } finally {
      await client.query("RESET enable_seqscan");
    }
  });

  it("declines while the fill is pending or the floor is inside the widest window", async () => {
    await client.query(
      "INSERT INTO chain.account_event_rollup_fill (network_id, first_block, last_block, pending_through) " +
        `VALUES ('finney', ${BASE}, ${BASE + 10}, ${BASE + 10})`,
    );
    assert.equal(await read(), null);
    await client.query(
      `UPDATE chain.account_event_rollup_fill SET pending_through = ${BASE - 1}`,
    );
    assert.ok(await read());
    // The widest window's first day is 2026-08-11: a floor on it leaves that
    // day partly unheld, one the day before does not.
    await client.query(
      `UPDATE chain.coverage SET complete_from = ${BASE + 10 * 24} WHERE family = 'account_events'`,
    );
    assert.equal(await read(), null);
    await client.query(
      `UPDATE chain.coverage SET complete_from = ${BASE + 9 * 24 + 23} WHERE family = 'account_events'`,
    );
    assert.ok(await read());
  });
});
