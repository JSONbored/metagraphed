import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { afterEach, describe, test } from "vitest";
import { z } from "zod";
import {
  accountEventsKinds,
  chainCoreLakeStatement,
  chainCoreProjectionEnv,
  chainCoreProjectionReader,
  readChainCoreLakeFloors,
  type ChainCoreLakeFloors,
} from "../src/chain-core-projection.ts";
import {
  projectionQuery,
  projectionWindows,
} from "../src/projection-compute-context.ts";
import {
  PROJECTION_LANES,
  runProjectionLane,
} from "../src/projection-lanes.ts";
import {
  CHAIN_DEREGISTRATIONS_PROJECTION_KEY,
  CHAIN_DEREGISTRATIONS_UID_PROJECTION_KEY,
} from "../src/chain-deregistrations-artifact.ts";
import { readArtifactObject } from "../src/projection-store.ts";
import { resetModuleState } from "../src/module-state-registry.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 10, 29, 12);
const floor = (days: number, block = 9_500_000) => ({
  block,
  ms: NOW - days * DAY,
});
const EIGHT_DAYS: ChainCoreLakeFloors = {
  blocks: floor(8),
  extrinsics: floor(8),
  chain_events: floor(8),
  account_events: floor(8),
};
const within = (days: number) => NOW - days * DAY;

afterEach(() => resetModuleState());

describe("chainCoreLakeStatement", () => {
  test("a lakehouse table becomes the core's derived table on its network", () => {
    const out = chainCoreLakeStatement(
      "SELECT COUNT(*) AS n FROM chain.account_events " +
        `WHERE event_kind = 'Transfer' AND observed_at >= ${within(7)}`,
      { mainnet: EIGHT_DAYS },
    );
    assert.ok(out);
    assert.match(out, /FROM \(SELECT e\.block_number, /);
    assert.match(out, /FROM chain\.account_events e /);
    assert.match(out, /e\.network_id = 'finney'/);
    assert.doesNotMatch(out, /FROM chain\.account_events WHERE/);
    // The WeightsSet rows the account index cannot hold (they name no
    // account) come from the events table, each storage index read as its
    // subnet (netuid + mechanism * 4096), bounded as the decoder bounds it.
    assert.match(out, /k\.name = 'WeightsSet'/);
    assert.match(out, /% 4096 < 1024/);
  });

  test("the testnet namespace reads the testnet rows", () => {
    const out = chainCoreLakeStatement(
      "SELECT COUNT(*) AS n FROM chain_testnet.extrinsics " +
        `WHERE observed_at >= ${within(7)}`,
      { testnet: EIGHT_DAYS },
    );
    assert.ok(out);
    assert.match(out, /FROM chain\.extrinsics x /);
    assert.match(out, /x\.network_id = 'testnet'/);
  });

  test("a window's first block bounds every table a statement reads, each side of a union too", () => {
    const sql =
      "SELECT COUNT(*) AS n FROM chain.account_events " +
      `WHERE observed_at >= ${within(7)}`;
    const out = chainCoreLakeStatement(
      sql,
      { mainnet: EIGHT_DAYS },
      { mainnet: 9_600_000 },
    );
    assert.equal(
      out?.match(/e\.network_id = 'finney' AND e\.block_number >= 9600000/g)
        ?.length,
      2,
    );
    for (const [table, alias] of [
      ["blocks", "b"],
      ["extrinsics", "x"],
      ["chain_events", "e"],
    ])
      assert.match(
        chainCoreLakeStatement(
          `SELECT COUNT(*) AS n FROM chain.${table} WHERE observed_at >= ${within(7)}`,
          { mainnet: EIGHT_DAYS },
          { mainnet: 9_600_000 },
        )!,
        new RegExp(`${alias}\\.block_number >= 9600000\\)`),
      );
    // Unbounded where no first block is given, as a history read is.
    assert.doesNotMatch(
      chainCoreLakeStatement(sql, { mainnet: EIGHT_DAYS })!,
      /block_number >=/,
    );
  });

  test("a window that starts before the floor is refused", () => {
    const sql =
      "SELECT COUNT(*) AS n FROM chain.account_events " +
      `WHERE observed_at >= ${within(30)}`;
    assert.equal(chainCoreLakeStatement(sql, { mainnet: EIGHT_DAYS }), null);
  });

  test("every window in a statement must be covered, not just one", () => {
    const sql =
      `SELECT SUM(CASE WHEN observed_at >= ${within(7)} THEN 1 ELSE 0 END), ` +
      `SUM(CASE WHEN observed_at >= ${within(30)} THEN 1 ELSE 0 END) ` +
      `FROM chain.account_events WHERE observed_at >= ${within(30)}`;
    assert.equal(chainCoreLakeStatement(sql, { mainnet: EIGHT_DAYS }), null);
  });

  test("a family with no window, or an unread network, refuses", () => {
    const sql =
      "SELECT COUNT(*) AS n FROM chain.account_events " +
      `WHERE observed_at >= ${within(1)}`;
    const none = { ...EIGHT_DAYS, account_events: null };
    assert.equal(chainCoreLakeStatement(sql, { mainnet: none }), null);
    assert.equal(chainCoreLakeStatement(sql, { testnet: EIGHT_DAYS }), null);
  });

  test("a table the core does not map, or none at all, is refused", () => {
    const floors = { mainnet: EIGHT_DAYS };
    assert.equal(
      chainCoreLakeStatement(
        `SELECT * FROM chain.neurons WHERE observed_at >= ${within(1)}`,
        floors,
      ),
      null,
    );
    assert.equal(chainCoreLakeStatement("SELECT 1", floors), null);
  });

  test("a history read needs a family whole from genesis; blocks are read newest first", () => {
    const history =
      "SELECT block_number FROM chain.chain_events " +
      "WHERE pallet = 'SubtensorModule' ORDER BY block_number ASC";
    assert.equal(
      chainCoreLakeStatement(history, { mainnet: EIGHT_DAYS }),
      null,
    );
    const genesis = { ...EIGHT_DAYS, chain_events: floor(900, 0) };
    assert.ok(chainCoreLakeStatement(history, { mainnet: genesis }));
    assert.ok(
      chainCoreLakeStatement(
        "SELECT block_number FROM chain.blocks " +
          "ORDER BY block_number DESC LIMIT 5000",
        { mainnet: EIGHT_DAYS },
      ),
    );
  });
});

const coverageRows = [
  { family: "blocks", floor_block: 9_000_000, floor_ms: within(9) },
  { family: "extrinsics", floor_block: 9_100_000, floor_ms: within(8) },
  { family: "events", floor_block: 9_200_000, floor_ms: within(7.5) },
  { family: "account_events", floor_block: 9_100_000, floor_ms: within(8) },
];

describe("readChainCoreLakeFloors", () => {
  test("each table's floor is the latest of the families it reads", async () => {
    const seen: unknown[] = [];
    const floors = await readChainCoreLakeFloors(
      {
        query: async <Row>(_text: string, values?: unknown[]) => {
          seen.push(values);
          return coverageRows as Row[];
        },
      },
      "mainnet",
    );
    assert.deepEqual(seen, [["finney"]]);
    assert.deepEqual(floors.blocks, { block: 9_000_000, ms: within(9) });
    assert.deepEqual(floors.extrinsics, { block: 9_100_000, ms: within(8) });
    assert.deepEqual(floors.chain_events, {
      block: 9_200_000,
      ms: within(7.5),
    });
    // The account table reads the events table too, for WeightsSet.
    assert.deepEqual(floors.account_events, {
      block: 9_200_000,
      ms: within(7.5),
    });
  });

  test("a missing family, or coverage that cannot be read, leaves no window", async () => {
    const partial = await readChainCoreLakeFloors(
      {
        query: async <Row>() =>
          coverageRows.filter((row) => row.family !== "events") as Row[],
      },
      "mainnet",
    );
    assert.equal(partial.chain_events, null);
    assert.equal(partial.account_events, null);
    assert.ok(partial.extrinsics);
    const down = await readChainCoreLakeFloors(
      {
        query: async () => {
          throw new Error("down");
        },
      },
      "mainnet",
    );
    assert.deepEqual(down, {
      blocks: null,
      extrinsics: null,
      chain_events: null,
      account_events: null,
    });
  });
});

/** A chain core whose coverage is `rows` on mainnet and empty on testnet, and
 * whose every other read answers `answer`. */
function core(
  rows: typeof coverageRows,
  answer: () => unknown[],
  firstBlock: unknown = 9_600_000,
) {
  const statements: string[] = [];
  const windows: unknown[][] = [];
  const store = {
    query: async <Row>(text: string, values?: unknown[]) => {
      if (text.includes("AS first_block")) {
        windows.push(values!);
        return [{ first_block: firstBlock }] as Row[];
      }
      if (values) return (values[0] === "finney" ? rows : []) as Row[];
      statements.push(text);
      return answer() as Row[];
    },
  };
  return { statements, windows, binding: { tables: [], store } };
}

describe("chainCoreProjectionEnv", () => {
  test("without a chain core there is no producer", async () => {
    assert.equal(await chainCoreProjectionEnv({} as Env, ["mainnet"]), null);
  });

  test("with one, the lanes read the core inside its window", async () => {
    const { statements, windows, binding } = core(coverageRows, () => [
      { n: 3 },
    ]);
    const env = await chainCoreProjectionEnv(
      { NATIVE_CHAIN_READ_STORE: binding } as unknown as Env,
      ["mainnet", "testnet"],
      NOW,
    );
    assert.ok(env);
    const query = projectionQuery(env);
    assert.ok(query);
    const inside = `FROM chain.extrinsics WHERE observed_at >= ${within(7)}`;
    assert.deepEqual(await query(env, `SELECT COUNT(*) AS n ${inside}`), [
      { n: 3 },
    ]);
    assert.match(statements[0]!, /FROM chain\.extrinsics x /);
    // The window's first block bounds the read, read once per window start.
    assert.match(statements[0]!, /x\.block_number >= 9600000\)/);
    await query(env, `SELECT MAX(observed_at) AS newest ${inside}`);
    assert.deepEqual(windows, [["finney", within(7), "finney"]]);
    const outside = `FROM chain.extrinsics WHERE observed_at >= ${within(30)}`;
    assert.equal(await query(env, `SELECT COUNT(*) AS n ${outside}`), null);
    assert.equal(statements.length, 2);
    assert.equal(windows.length, 1);
    const spans = { "7d": 7, "30d": 30 };
    assert.deepEqual(
      projectionWindows(env, "mainnet", ["account_events"], spans),
      [["7d", 7]],
    );
    assert.deepEqual(
      projectionWindows(env, "testnet", ["account_events"], spans),
      [],
    );
  });
});

function archive() {
  const puts: { key: string; value: string }[] = [];
  return {
    puts,
    bucket: {
      async put(key: string, value: string) {
        puts.push({ key, value });
      },
    },
  };
}

const transfersLane = PROJECTION_LANES.find(
  (lane) => lane.name === "chain-transfers",
)!;

describe("a lane over the chain core", () => {
  test("publishes the windows the core holds whole and leaves the rest out", async () => {
    const { puts, bucket } = archive();
    const { binding } = core(coverageRows, () => [{ transfer_count: 2 }]);
    const env = await chainCoreProjectionEnv(
      {
        NATIVE_CHAIN_READ_STORE: binding,
        METAGRAPH_ARCHIVE: bucket,
      } as unknown as Env,
      ["mainnet"],
      NOW,
    );
    const result = await runProjectionLane(
      env!,
      transfersLane,
      { recordException: async () => true },
      "mainnet",
    );
    assert.equal(result.ok, true);
    assert.equal(puts.length, 1);
    const body = JSON.parse(puts[0]!.value) as { windows: object };
    assert.deepEqual(Object.keys(body.windows), ["7d"]);
  });

  test("declines, writing nothing, when no window is whole", async () => {
    const { puts, bucket } = archive();
    const young = coverageRows.map((row) => ({
      ...row,
      floor_ms: within(2),
    }));
    const { statements, binding } = core(young, () => [{ transfer_count: 2 }]);
    const env = await chainCoreProjectionEnv(
      {
        NATIVE_CHAIN_READ_STORE: binding,
        METAGRAPH_ARCHIVE: bucket,
      } as unknown as Env,
      ["mainnet"],
      NOW,
    );
    const result = await runProjectionLane(
      env!,
      transfersLane,
      { recordException: async () => true },
      "mainnet",
    );
    assert.equal(result.ok, false);
    assert.equal(result.reason, "compute_declined");
    assert.equal(puts.length, 0);
    assert.equal(statements.length, 0);
  });
});

describe("who owns the projection keys", () => {
  const key = "metagraph/projections/chain-transfers.json";
  const schema = z.object({ schema_version: z.literal(1) });
  function bucket(gets: string[]) {
    return {
      async get(name: string) {
        gets.push(name);
        return name === key
          ? { size: 20, json: async () => ({ schema_version: 1 }) }
          : null;
      },
    };
  }

  test("with a chain core bound, the lanes' own key, not the manifest", async () => {
    const gets: string[] = [];
    const env = {
      NATIVE_PROJECTIONS: "enabled",
      METAGRAPH_ARCHIVE: bucket(gets),
      NATIVE_CHAIN_READ_STORE: core(coverageRows, () => []).binding,
    };
    assert.deepEqual(await readArtifactObject(env, key, "mainnet", schema), {
      schema_version: 1,
    });
    assert.deepEqual(gets, [key]);
  });

  test("without one, the native manifest still owns them", async () => {
    const gets: string[] = [];
    const env = {
      NATIVE_PROJECTIONS: "enabled",
      METAGRAPH_ARCHIVE: bucket(gets),
    };
    assert.equal(await readArtifactObject(env, key, "mainnet", schema), null);
    assert.ok(!gets.includes(key));
  });
});

describe("chainCoreProjectionReader", () => {
  const floors = { mainnet: EIGHT_DAYS };

  test("a first block it cannot read declines the statement", async () => {
    for (const firstBlock of [null, "x", -1]) {
      const { statements, binding } = core(coverageRows, () => [], firstBlock);
      const read = chainCoreProjectionReader(binding.store, floors);
      assert.equal(
        await read(
          {},
          `SELECT COUNT(*) AS n FROM chain.extrinsics WHERE observed_at >= ${within(7)}`,
        ),
        null,
      );
      assert.equal(statements.length, 0);
    }
  });

  test("a statement with no window reads no first block and stays unbounded", async () => {
    const { statements, windows, binding } = core(coverageRows, () => []);
    const read = chainCoreProjectionReader(binding.store, floors);
    await read(
      {},
      "SELECT block_number FROM chain.blocks ORDER BY block_number DESC LIMIT 5",
    );
    assert.equal(windows.length, 0);
    assert.doesNotMatch(statements[0]!, /block_number >=/);
  });

  test("bounded by its first block, a window counts exactly what the whole table does", async () => {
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
    // Blocks 12 s apart ending at NOW, one extrinsic each; the window is the
    // last 7 days, so it starts part-way through the run.
    const first = 9_550_000;
    const count = 60_000;
    await db.exec(`
      SELECT chain.ensure_partitions('finney', ${first}, ${first + count});
      INSERT INTO chain.blocks (network_id, block_number, block_hash, spec_version,
        produced_at, extrinsic_count, event_count, fee_rao, tip_rao, observed_at)
      SELECT 'finney', ${first} + g, decode(lpad(to_hex(${first} + g), 64, '0'), 'hex'),
        497, to_timestamp((${NOW} - (${count - 1} - g) * 12000) / 1000.0), 1, 0, 0, 0, now()
      FROM generate_series(0, ${count - 1}) g;
      INSERT INTO chain.extrinsics (network_id, block_number, extrinsic_index, success)
      SELECT 'finney', ${first} + g, 0, true FROM generate_series(0, ${count - 1}) g;`);
    const seen: string[] = [];
    const store = {
      query: async <Row>(text: string, values: unknown[] = []) => {
        seen.push(text);
        return (await db.query(toPositionalPlaceholders(text), values))
          .rows as Row[];
      },
    };
    const sql = `SELECT COUNT(*) AS n FROM chain.extrinsics WHERE observed_at >= ${within(7)}`;
    const bounded = await chainCoreProjectionReader(store, floors)({}, sql);
    const whole = await db.query<{ n: number }>(
      `SELECT COUNT(*)::integer AS n FROM chain.extrinsic_rows WHERE observed_at >= ${within(7)}`,
    );
    assert.equal(Number(bounded?.[0]?.n), whole.rows[0]!.n);
    // 50,401: the window's start is itself a block's time.
    assert.equal(whole.rows[0]!.n, 7 * 7200 + 1);
    assert.match(
      seen.at(-1)!,
      new RegExp(`x\\.block_number >= ${first + count - 1 - 7 * 7200}\\)`),
    );
    // A window that starts after the newest block opens nothing.
    const future = await chainCoreProjectionReader(store, {
      mainnet: { ...EIGHT_DAYS, extrinsics: floor(8) },
    })(
      {},
      `SELECT COUNT(*) AS n FROM chain.extrinsics WHERE observed_at >= ${NOW + DAY}`,
    );
    assert.equal(Number(future?.[0]?.n), 0);
    assert.match(
      seen.at(-1)!,
      new RegExp(`x\\.block_number >= ${first + count}\\)`),
    );
    await db.close();
  });
});

describe("chain-deregistrations over the chain core", () => {
  const lane = PROJECTION_LANES.find(
    (entry) => entry.name === "chain-deregistrations",
  )!;
  const registrations = [
    {
      netuid: 5,
      uid: 216,
      hotkey: "A",
      block_number: 9_700_000,
      event_index: 1,
      observed_at: within(3),
    },
    {
      netuid: 5,
      uid: 216,
      hotkey: "B",
      block_number: 9_710_000,
      event_index: 1,
      observed_at: within(1),
    },
  ];

  test("pulls only the windows the core holds whole, the widest of them once", async () => {
    const { puts, bucket } = archive();
    const { statements, binding } = core(coverageRows, () => registrations);
    const env = await chainCoreProjectionEnv(
      {
        NATIVE_CHAIN_READ_STORE: binding,
        METAGRAPH_ARCHIVE: bucket,
      } as unknown as Env,
      ["mainnet"],
      NOW,
    );
    const result = await runProjectionLane(
      env!,
      lane,
      { recordException: async () => true },
      "mainnet",
    );
    assert.equal(result.ok, true);
    // One pull, bounded by the 7-day window's first block: the 30-day window
    // starts before the account index's floor, so it is neither read nor
    // published.
    assert.equal(statements.length, 1);
    assert.match(statements[0]!, /NeuronRegistered/);
    assert.match(statements[0]!, new RegExp(`>= ${within(7)}`));
    const body = (key: string) =>
      JSON.parse(puts.find((put) => put.key.endsWith(key))!.value) as {
        lookback_days: number;
        windows?: Record<string, { rows: { netuid: number }[] }>;
      };
    const rollup = body(CHAIN_DEREGISTRATIONS_PROJECTION_KEY);
    assert.deepEqual(Object.keys(rollup.windows!), ["7d"]);
    assert.equal(rollup.lookback_days, 7);
    assert.deepEqual(
      rollup.windows!["7d"]!.rows.map((row) => row.netuid),
      [5],
    );
    assert.equal(
      body(CHAIN_DEREGISTRATIONS_UID_PROJECTION_KEY).lookback_days,
      7,
    );
  });

  test("declines, reading nothing, while the core holds no whole window", async () => {
    const { puts, bucket } = archive();
    const young = coverageRows.map((row) => ({ ...row, floor_ms: within(2) }));
    const { statements, binding } = core(young, () => registrations);
    const env = await chainCoreProjectionEnv(
      {
        NATIVE_CHAIN_READ_STORE: binding,
        METAGRAPH_ARCHIVE: bucket,
      } as unknown as Env,
      ["mainnet"],
      NOW,
    );
    const result = await runProjectionLane(
      env!,
      lane,
      { recordException: async () => true },
      "mainnet",
    );
    assert.equal(result.reason, "compute_declined");
    assert.equal(statements.length, 0);
    assert.equal(puts.length, 0);
  });
});

describe("the account table read for its kinds", () => {
  const transfers =
    "SELECT hotkey AS from_address, coldkey AS to_address, SUM(amount_tao) AS volume_tao " +
    "FROM chain.account_events WHERE event_kind = 'Transfer' " +
    `AND observed_at >= ${within(7)} AND hotkey IS NOT NULL ` +
    "GROUP BY hotkey, coldkey ORDER BY volume_tao DESC LIMIT 100";

  test("names the kinds every reference is filtered to by its own WHERE, or none", () => {
    assert.deepEqual(accountEventsKinds(transfers), ["Transfer"]);
    assert.deepEqual(
      accountEventsKinds(
        "SELECT netuid FROM chain.account_events " +
          "WHERE event_kind IN ('StakeRemoved', 'StakeAdded') AND observed_at >= 1 GROUP BY netuid",
      ),
      ["StakeAdded", "StakeRemoved"],
    );
    assert.deepEqual(
      accountEventsKinds(
        "WITH t AS (SELECT hotkey FROM chain.account_events WHERE event_kind = 'Transfer' " +
          "AND observed_at >= 1) SELECT COUNT(*) FROM t UNION ALL SELECT COUNT(*) " +
          "FROM chain_testnet.account_events WHERE event_kind = 'Transfer'",
      ),
      ["Transfer"],
    );
    for (const sql of [
      "SELECT 1",
      "SELECT * FROM chain.account_events WHERE observed_at >= 1",
      "SELECT * FROM chain.account_events WHERE event_kind = 'Transfer' OR netuid = 1",
      "SELECT * FROM chain.account_events WHERE event_kind = 'Transfer' || 'x'",
      "(SELECT * FROM chain.account_events WHERE event_kind = 'Transfer') UNION ALL " +
        "(SELECT * FROM chain.account_events WHERE event_kind = 'StakeAdded')",
      "(SELECT * FROM chain.account_events WHERE event_kind = 'Transfer') UNION ALL " +
        "(SELECT * FROM chain.account_events)",
    ])
      assert.equal(accountEventsKinds(sql), null, sql);
  });

  test("reads only those kinds, by id, and the WeightsSet events only for WeightsSet", () => {
    const narrowed = chainCoreLakeStatement(
      transfers,
      { mainnet: EIGHT_DAYS },
      { mainnet: 9_600_000 },
      { names: ["Transfer"], ids: [4, 9] },
    )!;
    assert.match(
      narrowed,
      /e\.network_id = 'finney' AND e\.block_number >= 9600000 AND e\.kind IN \(4, 9\)\)/,
    );
    assert.doesNotMatch(narrowed, /WeightsSet|FROM chain\.events e|UNION ALL/);
    assert.match(
      chainCoreLakeStatement(
        transfers,
        { mainnet: EIGHT_DAYS },
        {},
        { names: ["Transfer"], ids: [] },
      )!,
      /e\.network_id = 'finney' AND false\)/,
    );
    const weights = chainCoreLakeStatement(
      "SELECT COUNT(*) AS n FROM chain.account_events " +
        `WHERE event_kind = 'WeightsSet' AND observed_at >= ${within(7)}`,
      { mainnet: EIGHT_DAYS },
      {},
      { names: ["WeightsSet"], ids: [7] },
    )!;
    assert.match(weights, /e\.kind IN \(7\) UNION ALL /);
    assert.match(weights, /k\.name = 'WeightsSet'/);
  });

  test("the transfer leaderboard reads no WeightsSet event, its kind's ids read once", async () => {
    const lane = PROJECTION_LANES.find(
      (entry) => entry.name === "chain-transfer-pairs",
    )!;
    const statements: string[] = [];
    const kinds: unknown[] = [];
    const store = {
      query: async <Row>(text: string, values?: unknown[]) => {
        if (text.includes("AS first_block"))
          return [{ first_block: 9_600_000 }] as Row[];
        if (text.includes("FROM chain.event_kinds WHERE name IN")) {
          kinds.push(values);
          return [{ kind: 4 }, { kind: "9" }] as Row[];
        }
        if (values)
          return (values[0] === "finney" ? coverageRows : []) as Row[];
        statements.push(text);
        return [] as Row[];
      },
    };
    const env = await chainCoreProjectionEnv(
      { NATIVE_CHAIN_READ_STORE: { tables: [], store } } as unknown as Env,
      ["mainnet"],
      NOW,
    );
    await lane.compute(env!, "mainnet");
    // The 7-day window's totals and its two leaderboards.
    assert.equal(statements.length, 3);
    for (const text of statements) {
      assert.match(text, /e\.kind IN \(4, 9\)\)/);
      assert.doesNotMatch(text, /WeightsSet|FROM chain\.events e/);
    }
    assert.deepEqual(kinds, [["Transfer"]]);
  });

  test("a kind id it cannot read declines the statement", async () => {
    const store = {
      query: async <Row>(text: string) =>
        (text.includes("AS first_block")
          ? [{ first_block: 1 }]
          : text.includes("FROM chain.event_kinds")
            ? [{ kind: "x" }]
            : []) as Row[],
    };
    assert.equal(
      await chainCoreProjectionReader(store, { mainnet: EIGHT_DAYS })(
        {},
        transfers,
      ),
      null,
    );
  });

  test("narrowed, a statement answers what the whole table does", async () => {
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
    // 200 blocks a minute apart ending at NOW; each a transfer between three
    // senders and two recipients, a stake, and a WeightsSet event.
    const first = 9_700_000;
    const count = 200;
    await db.exec(`
      SELECT chain.ensure_partitions('finney', ${first}, ${first + count});
      INSERT INTO chain.accounts (public_key, ss58, first_network_id, first_block)
      SELECT decode(lpad(to_hex(g), 64, '0'), 'hex'), '5' || translate(lpad(g::text, 47, 'A'), '0', 'z'), 'finney', ${first}
      FROM generate_series(1, 8) g;
      INSERT INTO chain.event_kinds (pallet, name) VALUES
        ('Balances', 'Transfer'), ('SubtensorModule', 'StakeAdded'), ('SubtensorModule', 'WeightsSet');
      INSERT INTO chain.blocks (network_id, block_number, block_hash, spec_version,
        produced_at, extrinsic_count, event_count, fee_rao, tip_rao, observed_at)
      SELECT 'finney', ${first} + g, decode(lpad(to_hex(${first} + g), 64, '0'), 'hex'),
        497, to_timestamp((${NOW} - (${count - 1} - g) * 60000) / 1000.0), 1, 3, 0, 0, now()
      FROM generate_series(0, ${count - 1}) g;
      INSERT INTO chain.account_events (network_id, block_number, event_index, extrinsic_index,
        kind, coldkey, hotkey, netuid, uid, amount_rao, alpha_rao)
      SELECT 'finney', ${first} + g, i, NULL,
        (SELECT kind FROM chain.event_kinds WHERE name = CASE i WHEN 0 THEN 'Transfer' ELSE 'StakeAdded' END),
        CASE i WHEN 0 THEN 4 + g % 2 ELSE 6 END, CASE i WHEN 0 THEN 1 + g % 3 ELSE 7 END,
        CASE i WHEN 0 THEN NULL ELSE 1 END, NULL, 1000000000 + g, NULL
      FROM generate_series(0, ${count - 1}) g, generate_series(0, 1) i;
      INSERT INTO chain.events (network_id, block_number, event_index, kind, phase, extrinsic_index, args)
      SELECT 'finney', ${first} + g, 2, (SELECT kind FROM chain.event_kinds WHERE name = 'WeightsSet'),
        0, NULL, jsonb_build_array(jsonb_build_array(g % 4), g % 5)
      FROM generate_series(0, ${count - 1}) g;`);
    const seen: string[] = [];
    const store = {
      query: async <Row>(text: string, values: unknown[] = []) => {
        seen.push(text);
        return (await db.query(toPositionalPlaceholders(text), values))
          .rows as Row[];
      },
    };
    const floors = { mainnet: EIGHT_DAYS };
    const cutoff = NOW - 90 * 60_000;
    for (const sql of [
      "SELECT event_kind, hotkey, coldkey, COUNT(*)::int AS n, MAX(block_number) AS last_block " +
        `FROM chain.account_events WHERE event_kind = 'Transfer' AND observed_at >= ${cutoff} ` +
        "GROUP BY event_kind, hotkey, coldkey ORDER BY hotkey, coldkey",
      "SELECT event_kind, netuid, uid, COUNT(*)::int AS n FROM chain.account_events " +
        `WHERE event_kind = 'WeightsSet' AND observed_at >= ${cutoff} ` +
        "GROUP BY event_kind, netuid, uid ORDER BY netuid, uid",
      "SELECT event_kind, COUNT(*)::int AS n FROM chain.account_events " +
        `WHERE event_kind IN ('StakeAdded', 'Transfer') AND observed_at >= ${cutoff} ` +
        "GROUP BY event_kind ORDER BY event_kind",
    ]) {
      const narrowed = await chainCoreProjectionReader(store, floors)({}, sql);
      const whole = await db.query(chainCoreLakeStatement(sql, floors)!);
      assert.ok(narrowed && narrowed.length > 0, sql);
      assert.deepEqual(narrowed, whole.rows, sql);
      assert.equal(
        /FROM chain\.events e/.test(seen.at(-1)!),
        sql.includes("WeightsSet"),
        sql,
      );
    }
    await db.close();
  });
});

describe("a window's blocks", () => {
  // The plan, not the answer: bounded on the base table alone, every windowed
  // lane counted the right rows while the blocks side read the network's
  // whole history, keeping the window's by the time expression (the 5-10 s
  // chain/activity, calls, fees and signers statements of 2026-12-04).
  test("every scan of chain.blocks a windowed statement plans is bounded by the window's first block", async () => {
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
    await db.exec("SELECT chain.ensure_partitions('finney', 9550000, 9610000)");
    const first = 9_600_000;
    for (const table of ["extrinsics", "chain_events", "account_events"]) {
      const sql = chainCoreLakeStatement(
        `SELECT MAX(observed_at) AS newest_observed FROM chain.${table} ` +
          `WHERE observed_at >= ${within(7)}`,
        { mainnet: EIGHT_DAYS },
        { mainnet: first },
      )!;
      const plan = (
        await db.query<{ "QUERY PLAN": string }>(`EXPLAIN ${sql}`)
      ).rows.map((row) => row["QUERY PLAN"]);
      // A scan node's own lines run from its header to the next node.
      const scans = plan.flatMap((line, at) => {
        if (!/ on blocks b(?:_\d+)?\b/.test(line)) return [];
        const next = plan.findIndex(
          (later, i) => i > at && later.includes("->"),
        );
        return [plan.slice(at, next === -1 ? undefined : next).join("\n")];
      });
      // account_events reads blocks twice: the index and its WeightsSet arm.
      assert.equal(scans.length, table === "account_events" ? 2 : 1, table);
      for (const scan of scans)
        assert.match(scan, new RegExp(`block_number >= '?${first}\\b`), table);
    }
    // Unbounded, as a history read is, the blocks side carries no bound.
    const history = chainCoreLakeStatement(
      `SELECT MAX(observed_at) AS newest_observed FROM chain.extrinsics ` +
        `WHERE observed_at >= ${within(7)}`,
      { mainnet: EIGHT_DAYS },
    )!;
    assert.doesNotMatch(history, /b\.block_number >=/);
    await db.close();
  });
});
