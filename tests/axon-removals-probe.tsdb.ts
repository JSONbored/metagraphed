// /chain/axon-removals' state readings on TimescaleDB/PG18 (#13581): the
// hotkey at each UID and the axon it served are one backward primary-key
// probe each, so a read's cost follows its window and never the subnet's
// all-time registration history.
//
// A synthetic state schema: 8 subnets of 64 UIDs, two epochs a day over 45
// days, each slot re-registered every 1.5 days (every hotkey's axon beside
// it, a quarter withdrawn early). The removals loader's candidate statement,
// as the route runs it (`loadAxonRemovals`, 7-day window, so the 30-day
// lookback), is explained beside the same statement over the readings it
// replaced, first with 50 ranges a slot, then with 350 older ones added:
// eight times the history under an unchanged window. Then:
//
// - both statements return exactly the same rows, at both sizes;
// - the probe's pages do not grow with the history; the range's do under
//   an index range per subnet-day, measured with hash and merge joins off.
//   The engine's own pick is no instrument: at the smaller size it took the
//   index ranges (329,918 pages) and at the larger a hash of the whole table
//   (184,920), so its pages fell as the history grew eightfold and a revert
//   to the range would have passed. A hash plan reads the whole table, which
//   grows with the history by construction.
//
// The run prints one `axon-removals-probe:` line with what it measured.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { Client } from "pg";
import { isoDaysAgo, loadAxonRemovals } from "../src/axon-removals-loader.ts";
import { axonSequenceSql, AXON_LOSS_SQL } from "../src/axon-transition.ts";
import { createPgAxonTransition } from "../src/axon-transition-pg.ts";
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

const SUBNETS = 8;
const UIDS = 64;
/** Blocks a day at 12 s. */
const DAY_BLOCKS = 7200;
/** Days of epochs, ending at the newest pass. */
const DAYS = 45;
/** Ranges a slot holds from START, one begun every PERIOD blocks, the last
 * current; then OLDER closed ones before START. */
const RANGES = 50;
const OLDER = 350;
const PERIOD = 10_800;
const BASE = 5_000_000;
const START = BASE - 30 * DAY_BLOCKS;
const T0 = Date.UTC(2026, 9, 1);
const NOW = T0 + DAYS * 86_400_000;

/** The readings the probe replaced, as they shipped: "valid at the block" as
 * a join, which ranges only on (netuid, uid < uids). */
const RANGE_READINGS = `(SELECT n.netuid, r.uid, to_char(g.day, 'YYYY-MM-DD') AS snapshot_date,
 encode(r.hotkey, 'hex') AS hotkey, CASE WHEN a.ip IS NULL OR host(a.ip) IN ('0.0.0.0', '::') THEN NULL ELSE CASE WHEN family(a.ip) = 6 AND a.ip <= '::255.255.255.255'::inet THEN host('0.0.0.0'::inet + (a.ip - '::'::inet)) ELSE host(a.ip) END || CASE WHEN a.port > 0 THEN ':' || a.port ELSE '' END END AS axon
 FROM (SELECT netuid FROM state.subnets UNION SELECT netuid FROM state.metagraph_current) n
 CROSS JOIN LATERAL generate_series(
   (SELECT (min(block_time) AT TIME ZONE 'UTC')::date FROM state.metagraph_epochs WHERE netuid = n.netuid)::timestamp,
   (SELECT (max(block_time) AT TIME ZONE 'UTC')::date FROM state.metagraph_current)::timestamp,
   interval '1 day') g(day)
 CROSS JOIN LATERAL (SELECT block_number, uids FROM state.metagraph_epochs m
   WHERE m.netuid = n.netuid AND m.block_time >= g.day AT TIME ZONE 'UTC'
     AND m.block_time < (g.day + interval '1 day') AT TIME ZONE 'UTC'
   ORDER BY m.block_time DESC LIMIT 1) d
 JOIN state.neuron_registrations r ON r.netuid = n.netuid AND r.uid < d.uids AND r.valid_from <= d.block_number AND (r.valid_to IS NULL OR r.valid_to > d.block_number)
 LEFT JOIN state.axons a ON a.netuid = n.netuid AND a.hotkey = r.hotkey AND a.valid_from <= d.block_number AND (a.valid_to IS NULL OR a.valid_to > d.block_number)) readings`;

/** The loader's candidate-slot statement over a readings source. */
const candidates = (sequence: string) =>
  `WITH windowed AS MATERIALIZED (${sequence}), dropped AS (` +
  ` SELECT DISTINCT netuid, uid FROM windowed WHERE ${AXON_LOSS_SQL})` +
  " SELECT w.netuid, w.uid, w.snapshot_date, w.hotkey, w.axon" +
  " FROM windowed w JOIN dropped d ON d.netuid = w.netuid AND d.uid = w.uid" +
  " ORDER BY w.netuid, w.uid, w.snapshot_date";

interface Plan {
  "Shared Hit Blocks": number;
  "Shared Read Blocks": number;
}

/** A statement's plan, with each named planner setting off for it alone. */
async function explain(
  text: string,
  values: unknown[],
  off: readonly string[] = [],
) {
  await client.query("BEGIN");
  let rows: { "QUERY PLAN": [{ Plan: Plan; "Execution Time": number }] }[];
  try {
    for (const setting of off) await client.query(`SET LOCAL ${setting} = off`);
    ({ rows } = await client.query<{
      "QUERY PLAN": [{ Plan: Plan; "Execution Time": number }];
    }>(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${text}`, values));
  } finally {
    await client.query("ROLLBACK");
  }
  const [{ Plan: plan, "Execution Time": ms }] = rows[0]!["QUERY PLAN"];
  return {
    pages: plan["Shared Hit Blocks"] + plan["Shared Read Blocks"],
    ms: Math.round(ms),
  };
}

const key = (value: string) => `decode(lpad(to_hex(${value}), 64, '0'), 'hex')`;

/** Each slot's ranges `first` to `last` (0 the first from START), and each
 * range's hotkey serving an axon on it. */
async function ranges(first: number, last: number) {
  const slots = `FROM generate_series(1, ${SUBNETS}) n, generate_series(0, ${UIDS - 1}) u,
    generate_series(${first}, ${last}) k,
    LATERAL (SELECT ${START} + k * ${PERIOD} + u * 37 AS f) x`;
  await client.query(`
    INSERT INTO state.neuron_registrations
      (netuid, uid, valid_from, valid_to, hotkey, coldkey, registered_at_block)
    SELECT n, u, f, CASE WHEN k < ${RANGES - 1} THEN f + ${PERIOD} END,
      ${key("n * 1000000 + u * 1000 + k")}, ${key("n")}, f ${slots}`);
  await client.query(`
    INSERT INTO state.axons
      (netuid, hotkey, valid_from, valid_to, ip, port, ip_type, protocol, version, served_block)
    SELECT n, ${key("n * 1000000 + u * 1000 + k")}, f + 100,
      CASE WHEN k % 4 = 0 THEN f + 4100 WHEN k < ${RANGES - 1} THEN f + ${PERIOD} END,
      ('23.' || n || '.' || u || '.' || (abs(k) % 250 + 1))::inet, 8091, 4, 4, 1, f + 100
    ${slots}`);
  await client.query(
    "ANALYZE state.neuron_registrations, state.axons, state.metagraph_epochs, state.metagraph_current",
  );
}

const statements: { text: string; values: unknown[] }[] = [];
const env = {
  AXON_TRANSITION_STORE: createPgAxonTransition({
    read: {
      query: async <Row>(text: string, values: unknown[] = []) => {
        statements.push({ text, values });
        return (await client.query(text, values)).rows as Row[];
      },
      first: async () => null,
    },
  } as never),
};

describe("the removals loader's state readings on TimescaleDB", () => {
  before(async () => {
    await client.connect();
    await client.query("DROP SCHEMA IF EXISTS state CASCADE");
    for (const name of [
      "0060_subnet_emission_state.sql",
      "0061_subnet_commitments.sql",
      "0070_state_subnets_and_stake.sql",
      "0073_state_chain_census.sql",
      "0089_state_param_scopes.sql",
      "0122_metagraph_day_passes.sql",
    ])
      await client.query(migration(name));
    await ranges(0, RANGES - 1);
    await client.query(`
      INSERT INTO state.metagraph_epochs (netuid, block_number, block_time, epoch_block,
        uids, burn, moving_price, active, validator_permit, consensus, incentive,
        dividends, validator_trust, emission, alpha_stake, tao_stake, total_stake, last_update)
      SELECT n, b, t, b, ${UIDS}, 0, 0, array_fill(true, ARRAY[${UIDS}]),
        array_fill(false, ARRAY[${UIDS}]), array_fill(0, ARRAY[${UIDS}]),
        array_fill(0, ARRAY[${UIDS}]), array_fill(0, ARRAY[${UIDS}]),
        array_fill(0, ARRAY[${UIDS}]), array_fill(0::bigint, ARRAY[${UIDS}]),
        array_fill(0::bigint, ARRAY[${UIDS}]), array_fill(0::bigint, ARRAY[${UIDS}]),
        array_fill(0::bigint, ARRAY[${UIDS}]), array_fill(0::bigint, ARRAY[${UIDS}])
      FROM generate_series(1, ${SUBNETS}) n, generate_series(0, ${DAYS - 1}) d,
        unnest(ARRAY[6, 18]) h,
        LATERAL (SELECT ${BASE} + d * ${DAY_BLOCKS} + h * 300 AS b,
          to_timestamp(${T0 / 1000}) + d * interval '1 day' + h * interval '1 hour' AS t) x`);
    await client.query(`
      INSERT INTO state.metagraph_current
      SELECT DISTINCT ON (netuid) * FROM state.metagraph_epochs
      ORDER BY netuid, block_number DESC`);
    await client.query(`
      INSERT INTO state.observations (family, block_number, observed_at)
      SELECT 'metagraph', max(block_number), max(block_time) FROM state.metagraph_current`);
    await client.query(
      "ANALYZE state.metagraph_epochs, state.metagraph_current",
    );
  });

  after(async () => {
    await client.query("DROP SCHEMA IF EXISTS state CASCADE");
    await client.end();
  });

  it("serves the range's rows at a cost that does not grow with history", async () => {
    const rollup = await loadAxonRemovals(env, {
      now: () => NOW,
      windowDays: 7,
    });
    assert.ok(rollup, "the state readings answered");
    const probe = statements.find((s) => s.text.includes("WITH windowed"));
    assert.ok(probe, "the loader ran its candidate statement");
    // The loader reads each subnet from its last epoch day before the
    // window, here the day before it (two epochs every day), with the window's
    // first day among its values; the range form reads the same days from
    // there.
    assert.ok(probe.values.includes(isoDaysAgo(NOW, 7)), "the window's start");
    const range = {
      text: toPositionalPlaceholders(
        candidates(axonSequenceSql("", RANGE_READINGS)),
      ),
      values: [isoDaysAgo(NOW, 8)],
    };
    assert.notEqual(probe.text, range.text, "the route reads by the probe");

    const read = async (statement: { text: string; values: unknown[] }) =>
      (await client.query(statement.text, statement.values)).rows;
    /** Both statements' rows, then their plans: each ran once already, so
     * neither pays the other's first reads. */
    const measure = async () => {
      const [probeRows, rangeRows] = [await read(probe), await read(range)];
      assert.ok(rangeRows.length > 0, "the fixture holds axon losses");
      assert.deepEqual(probeRows, rangeRows);
      return {
        rows: probeRows.length,
        range: await explain(range.text, range.values),
        indexed: await explain(range.text, range.values, [
          "enable_hashjoin",
          "enable_mergejoin",
        ]),
        probe: await explain(probe.text, probe.values),
      };
    };
    const recent = await measure();
    await ranges(-OLDER, -1);
    const history = await measure();
    assert.equal(history.rows, recent.rows, "older history adds no readings");
    console.log(
      `axon-removals-probe: ${JSON.stringify({
        ranges_per_slot: { recent: RANGES, history: RANGES + OLDER },
        recent,
        history,
      })}`,
    );
    // The counts are the fixture's, not the machine's: two CI runs read the
    // same pages to the page. Over the 31 days the read took before each
    // subnet started at its last epoch day before the window, eightfold
    // history took the range's index plan from 329,925 to 510,586 pages
    // (1.55x) and the probe from 108,030 to 123,390 (1.14x, a deeper index).
    // Both grow per subnet-day, so the ratios hold over fewer days. The two
    // bounds sit between them, so a revert to the range fails the probe's.
    assert.ok(
      history.indexed.pages >= recent.indexed.pages * 1.4,
      `the range's index pages did not grow with history: ${recent.indexed.pages} -> ${history.indexed.pages}`,
    );
    assert.ok(
      history.probe.pages <= recent.probe.pages * 1.25,
      `the probe's pages grew with history: ${recent.probe.pages} -> ${history.probe.pages}`,
    );
  });
});
