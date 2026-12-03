// Migration 0112 on TimescaleDB itself: 0099's settings on every chain-core
// fill and insert trigger, read from the catalog rather than a list.
//
// The functions are derived, not named: every function a non-internal
// trigger on a chain hypertable runs, and every chain or state function named
// fill_*, extension members aside. The rule over them:
//
// - each plans every call with its own values (plan_cache_mode =
//   force_custom_plan in pg_proc.proconfig);
// - each fill waits at most 2 s for a lock (lock_timeout=2s);
// - a trigger that reads a fill slice inline (it claims the fill record with
//   FOR UPDATE SKIP LOCKED) bounds that slice at 2 s in its own body.
//
// Its reach, as a floor: the derived set holds the nine triggers and eight
// fills this suite's migrations create. Before 0112 the rule names exactly
// the functions 0112 changes; a scratch fill and two scratch triggers created
// with none of it are named too, so the check reads what exists.
//
// Then the behavior 0099 set out to have, on 0105's trigger: a head insert
// whose trigger claims a fill slice over a chunk another transaction holds
// (as the compress job does) waits out its statement timeout before 0112,
// and lands in about 2 s after it, with the slice left for later, the bound
// gone from the writer's transaction, and the slice done by the next insert
// once the chunk is free.
//
// The run prints one `chain-core-fill-settings:` line with what it measured.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { Client } from "pg";
import { migrationBatches } from "./helpers/migration-sql.ts";
import { tsdbFixtureUrl } from "./helpers/pg18-fixture.ts";

const url = tsdbFixtureUrl().toString();
const connect = async (): Promise<Client> => {
  const opened = new Client({
    connectionString: url,
    connectionTimeoutMillis: 5000,
  });
  await opened.connect();
  return opened;
};
const migration = (name: string) =>
  readFileSync(
    new URL(`../migrations/postgres/${name}`, import.meta.url),
    "utf8",
  );
const apply = async (on: Client, name: string) => {
  for (const part of migrationBatches(migration(name))) await on.query(part);
};

const BASE = 9_000_000;
const CHUNK = 1000;
/** The fill's record: chunk 0's blocks, none folded yet. */
const PENDING = BASE + CHUNK - 1;
/** The head: two chunks above the fill. */
const HEAD = BASE + 2 * CHUNK;
const measured: Record<string, unknown> = {};

/** Every chain-core trigger function and fill, with what the rule reads. */
interface Fn {
  fn: string;
  trigger: boolean;
  fill: boolean;
  config: string[];
  slice: boolean;
  bounded: boolean;
}
const FUNCTIONS = `
  WITH triggered AS (
    SELECT DISTINCT t.tgfoid AS oid FROM pg_catalog.pg_trigger t
    JOIN pg_catalog.pg_class c ON c.oid = t.tgrelid
    JOIN pg_catalog.pg_namespace cn ON cn.oid = c.relnamespace
    JOIN timescaledb_information.hypertables h
      ON h.hypertable_schema = cn.nspname AND h.hypertable_name = c.relname
    WHERE NOT t.tgisinternal AND cn.nspname = 'chain'
  ), fills AS (
    SELECT p.oid FROM pg_catalog.pg_proc p
    JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname IN ('chain', 'state') AND p.proname LIKE 'fill\\_%'
  )
  SELECT n.nspname || '.' || p.proname AS fn,
    p.oid IN (SELECT oid FROM triggered) AS trigger,
    p.oid IN (SELECT oid FROM fills) AS fill,
    COALESCE(p.proconfig, '{}') AS config,
    p.prosrc LIKE '%FOR UPDATE SKIP LOCKED%' AS slice,
    p.prosrc LIKE '%set\\_config(''lock\\_timeout'', ''2s'', true)%' AS bounded
  FROM pg_catalog.pg_proc p
  JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
  WHERE p.oid IN (SELECT oid FROM triggered UNION SELECT oid FROM fills)
    AND NOT EXISTS (SELECT FROM pg_catalog.pg_depend d
      WHERE d.classid = 'pg_catalog.pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e')
  ORDER BY 1`;

const functions = async (on: Client) => (await on.query<Fn>(FUNCTIONS)).rows;

/** What breaks the rule, one line a function and setting. */
function offenders(fns: Fn[]): string[] {
  const out: string[] = [];
  for (const f of fns) {
    if (!f.config.includes("plan_cache_mode=force_custom_plan"))
      out.push(`${f.fn}: plan_cache_mode`);
    if (f.fill && !f.config.includes("lock_timeout=2s"))
      out.push(`${f.fn}: lock_timeout`);
    if (f.trigger && f.slice && !f.bounded) out.push(`${f.fn}: slice bound`);
  }
  return out.sort();
}

const TRIGGERS = [
  "chain.index_account_events",
  "chain.index_extrinsics",
  "chain.index_stake_nominators",
  "chain.index_subnet_events",
  "chain.index_subnet_owner_changes",
  "chain.index_transfer_pairs",
  "chain.index_weight_sets",
  "chain.roll_up_account_events",
  "state.derive_relation_events",
];
const FILLS = [
  "chain.fill_account_event_rollups",
  "chain.fill_account_events",
  "chain.fill_stake_nominators",
  "chain.fill_subnet_events",
  "chain.fill_subnet_owner_changes",
  "chain.fill_transfer_pairs",
  "chain.fill_weight_sets",
  "state.fill_relations",
];
/** The fills 0112 gives both settings, and the triggers it bounds inline. */
const UNSET_FILLS = [
  "chain.fill_stake_nominators",
  "chain.fill_subnet_events",
  "chain.fill_transfer_pairs",
  "state.fill_relations",
];
const INLINE = [
  "chain.index_stake_nominators",
  "chain.index_subnet_events",
  "chain.index_transfer_pairs",
];

let client: Client;
let kind = 0;
let sender = 0;
let recipient = 0;

/** `count` transfers, one a block from `first`, as one insert. */
const transfers = (first: number, count: number) => `
  INSERT INTO chain.account_events (network_id, block_number, event_index, extrinsic_index, kind,
    coldkey, hotkey, netuid, uid, amount_rao, alpha_rao)
  SELECT 'finney', b, 0, 0, ${kind}, ${recipient}, ${sender}, NULL, NULL, 1000000000, NULL
  FROM generate_series(${first}, ${first + count - 1}) b
  ORDER BY b`;

/** The fill record's pending_through. */
const pending = async () =>
  Number(
    (
      await client.query<{ p: string }>(
        "SELECT pending_through AS p FROM chain.transfer_pair_fill WHERE network_id = 'finney'",
      )
    ).rows[0]!.p,
  );

/** A transaction holding chunk 0 of chain.account_events, as the compress
 * job holds the chunk it compresses. */
async function holdChunk(): Promise<Client> {
  const { rows } = await client.query<{ chunk: string }>(
    `SELECT format('%I.%I', chunk_schema, chunk_name) AS chunk
     FROM timescaledb_information.chunks
     WHERE hypertable_schema = 'chain' AND hypertable_name = 'account_events'
       AND range_start_integer <= $1 AND range_end_integer > $1`,
    [BASE],
  );
  assert.equal(rows.length, 1);
  const holder = await connect();
  await holder.query("BEGIN");
  await holder.query(`LOCK TABLE ${rows[0]!.chunk} IN ACCESS EXCLUSIVE MODE`);
  return holder;
}

describe("0099's settings on every chain-core fill and insert trigger", () => {
  before(async () => {
    client = await connect();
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
      "0106_chain_core_write_lock_order.sql",
      "0111_chain_core_transfer_pair_account_keys.sql",
    ])
      await apply(client, name);
    await client.query(
      `SELECT set_chunk_time_interval('chain.account_events', ${CHUNK})`,
    );
    const accounts = await client.query<{ account: string }>(`
      INSERT INTO chain.accounts (public_key, ss58, first_network_id, first_block)
      SELECT decode(lpad(to_hex(g), 64, '0'), 'hex'), '5' || translate(lpad(g::text, 47, 'A'), '0', 'z'),
        'finney', ${BASE}
      FROM generate_series(1, 2) g
      RETURNING account`);
    [sender, recipient] = accounts.rows.map((r) => Number(r.account));
    kind = Number(
      (
        await client.query<{ kind: string }>(
          "INSERT INTO chain.event_kinds (pallet, name) VALUES ('Balances', 'Transfer') RETURNING kind",
        )
      ).rows[0]!.kind,
    );
    // Chunk 0's transfers, then a fill record over them with none folded:
    // the next insert's trigger claims its newest 250 blocks as its slice.
    await client.query(transfers(BASE, CHUNK));
    await client.query(`
      DELETE FROM chain.transfer_pair_spans WHERE network_id = 'finney';
      INSERT INTO chain.transfer_pair_fill (network_id, first_block, last_block, pending_through)
      VALUES ('finney', ${BASE}, ${PENDING}, ${PENDING})`);
  });

  after(async () => {
    console.log(`chain-core-fill-settings: ${JSON.stringify(measured)}`);
    await client?.query("DROP SCHEMA IF EXISTS state CASCADE");
    await client?.query("DROP SCHEMA IF EXISTS chain CASCADE");
    await client?.end();
  });

  it("before 0112, names exactly the functions 0112 changes", async () => {
    const fns = await functions(client);
    assert.deepEqual(
      fns
        .filter((f) => f.trigger)
        .map((f) => f.fn)
        .sort(),
      [...TRIGGERS].sort(),
    );
    assert.deepEqual(
      fns
        .filter((f) => f.fill)
        .map((f) => f.fn)
        .sort(),
      [...FILLS].sort(),
    );
    const expected = [
      ...TRIGGERS.map((fn) => `${fn}: plan_cache_mode`),
      ...UNSET_FILLS.flatMap((fn) => [
        `${fn}: lock_timeout`,
        `${fn}: plan_cache_mode`,
      ]),
      ...INLINE.map((fn) => `${fn}: slice bound`),
    ].sort();
    assert.deepEqual(offenders(fns), expected);
    measured.before = { offenders: expected.length };
  });

  it("before 0112, a slice over a held chunk holds the insert to its statement timeout", async () => {
    const holder = await holdChunk();
    const writer = await connect();
    try {
      await writer.query("SET statement_timeout = '5s'");
      const started = performance.now();
      await assert.rejects(
        writer.query(transfers(HEAD, 16)),
        (error: unknown) =>
          error instanceof Error && "code" in error && error.code === "57014",
      );
      measured.before_ms = Math.round(performance.now() - started);
      assert.equal(await pending(), PENDING);
    } finally {
      await writer.end();
      await holder.query("ROLLBACK");
      await holder.end();
    }
  });

  it("after 0112, every trigger and fill keeps 0099's settings", async () => {
    await apply(client, "0112_chain_core_fill_settings.sql");
    const fns = await functions(client);
    // The floor: the derived set still holds every function named above.
    for (const fn of [...TRIGGERS, ...FILLS])
      assert.ok(
        fns.some((f) => f.fn === fn),
        `${fn} is not in the derived set`,
      );
    assert.deepEqual(offenders(fns), []);
    for (const fn of INLINE)
      assert.ok(fns.find((f) => f.fn === fn)!.slice, `${fn} reads no slice`);
  });

  it("names a fill or trigger created without the settings", async () => {
    await client.query("BEGIN");
    try {
      await client.query(`
        CREATE FUNCTION chain.fill_scratch() RETURNS void LANGUAGE sql AS 'SELECT';
        CREATE FUNCTION chain.scratch_unplanned() RETURNS trigger LANGUAGE plpgsql
        AS $$ BEGIN RETURN NULL; END $$;
        CREATE FUNCTION chain.scratch_unbounded() RETURNS trigger LANGUAGE plpgsql
        SET plan_cache_mode = force_custom_plan
        AS $$ BEGIN
          PERFORM FROM chain.transfer_pair_fill FOR UPDATE SKIP LOCKED;
          RETURN NULL;
        END $$;
        CREATE TRIGGER scratch_unplanned AFTER INSERT ON chain.events
        FOR EACH STATEMENT EXECUTE FUNCTION chain.scratch_unplanned();
        CREATE TRIGGER scratch_unbounded AFTER INSERT ON chain.account_events
        FOR EACH STATEMENT EXECUTE FUNCTION chain.scratch_unbounded();`);
      assert.deepEqual(offenders(await functions(client)), [
        "chain.fill_scratch: lock_timeout",
        "chain.fill_scratch: plan_cache_mode",
        "chain.scratch_unbounded: slice bound",
        "chain.scratch_unplanned: plan_cache_mode",
      ]);
    } finally {
      await client.query("ROLLBACK");
    }
  });

  it("after 0112, the insert lands in about 2 s and the slice waits for the chunk", async () => {
    const holder = await holdChunk();
    const writer = await connect();
    const notices: string[] = [];
    writer.on("notice", (notice) => notices.push(notice.message ?? ""));
    try {
      await writer.query("SET statement_timeout = '8s'");
      const session = (
        await writer.query<{ v: string }>(
          "SELECT current_setting('lock_timeout') AS v",
        )
      ).rows[0]!.v;
      await writer.query("BEGIN");
      const started = performance.now();
      await writer.query(transfers(HEAD, 16));
      const ms = performance.now() - started;
      const inside = (
        await writer.query<{ v: string }>(
          "SELECT current_setting('lock_timeout') AS v",
        )
      ).rows[0]!.v;
      await writer.query("COMMIT");
      measured.after_held_ms = Math.round(ms);
      // The slice gave up at its 2 s bound, and nothing else waited.
      assert.ok(
        ms >= 1500 && ms < 6000,
        `the insert took ${Math.round(ms)} ms`,
      );
      // The bound went with the block: the rest of the writer's transaction
      // runs under the session's own setting.
      assert.equal(inside, session);
      assert.ok(
        notices.some((m) =>
          /index_transfer_pairs: the fill slice failed: .*\(55P03\)/.test(m),
        ),
        `no slice failure among ${JSON.stringify(notices)}`,
      );
      // The slice is left for later, and the statement's own rows landed.
      assert.equal(await pending(), PENDING);
      const head = await client.query<{ n: string }>(
        `SELECT coalesce(sum(transfers), 0) AS n FROM chain.transfer_pair_spans WHERE first_block >= ${HEAD}`,
      );
      assert.equal(Number(head.rows[0]!.n), 16);
    } finally {
      await writer.end();
      await holder.query("ROLLBACK");
      await holder.end();
    }
    // The chunk free, the next insert's slice folds the newest 250 blocks.
    const started = performance.now();
    await client.query(transfers(HEAD + 16, 16));
    measured.after_free_ms = Math.round(performance.now() - started);
    assert.equal(await pending(), PENDING - 250);
    const slice = await client.query<{ n: string }>(
      `SELECT coalesce(sum(transfers), 0) AS n FROM chain.transfer_pair_spans WHERE span = ${BASE / CHUNK}`,
    );
    assert.equal(Number(slice.rows[0]!.n), 250);
  });
});
