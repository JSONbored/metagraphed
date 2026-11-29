import assert from "node:assert/strict";
import { afterEach, describe, test } from "vitest";
import { z } from "zod";
import {
  chainCoreLakeStatement,
  chainCoreProjectionEnv,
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
import { readArtifactObject } from "../src/projection-store.ts";
import { resetModuleState } from "../src/module-state-registry.ts";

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
    // account) come from the events table, bounded as the decoder bounds them.
    assert.match(out, /k\.name = 'WeightsSet'/);
    assert.match(out, /< 1024/);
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
function core(rows: typeof coverageRows, answer: () => unknown[]) {
  const statements: string[] = [];
  const store = {
    query: async <Row>(text: string, values?: unknown[]) => {
      if (values) return (values[0] === "finney" ? rows : []) as Row[];
      statements.push(text);
      return answer() as Row[];
    },
  };
  return { statements, binding: { tables: [], store } };
}

describe("chainCoreProjectionEnv", () => {
  test("without a chain core there is no producer", async () => {
    assert.equal(await chainCoreProjectionEnv({} as Env, ["mainnet"]), null);
  });

  test("with one, the lanes read the core inside its window", async () => {
    const { statements, binding } = core(coverageRows, () => [{ n: 3 }]);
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
    const outside = `FROM chain.extrinsics WHERE observed_at >= ${within(30)}`;
    assert.equal(await query(env, `SELECT COUNT(*) AS n ${outside}`), null);
    assert.equal(statements.length, 1);
    const windows = { "7d": 7, "30d": 30 };
    assert.deepEqual(
      projectionWindows(env, "mainnet", ["account_events"], windows),
      [["7d", 7]],
    );
    assert.deepEqual(
      projectionWindows(env, "testnet", ["account_events"], windows),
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
