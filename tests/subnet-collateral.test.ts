// The collateral miners hold on a subnet: the builder and its decline, the
// store seam, the state reader against a real PostgreSQL engine (PGlite), and
// the REST, GraphQL and MCP answers.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, test } from "vitest";
import { SubnetCollateralArtifactSchema } from "../schemas-src/routes/subnet-collateral.ts";
import { createLocalArtifactEnv } from "../scripts/lib.ts";
import {
  buildSubnetCollateral,
  loadSubnetCollateral,
} from "../src/subnet-collateral.ts";
import {
  selectedSubnetCollateralStore,
  type CollateralRead,
} from "../src/subnet-collateral-store.ts";
import {
  createStateSubnetCollateralStore,
  SUBNET_COLLATERAL_ROW_CAP,
} from "../src/db/state-subnet-collateral.ts";
import { GRAPHQL_METERED_FIELDS } from "../src/graphql-field-cost.ts";
import { handleGraphQLRequest } from "../src/graphql.ts";
import { MCP_TOOLS } from "../src/mcp-server.ts";
import { toPositionalPlaceholders } from "../src/pg-sql.ts";
import { encodeAccountId32 } from "../src/ss58.ts";
import { handleRequest } from "../workers/api.ts";

const BLOCK = 9_800_000;
const hex = (n: number) => n.toString(16).padStart(2, "0").repeat(32);
const ss58 = (n: number) =>
  encodeAccountId32(Uint8Array.from(Buffer.from(hex(n), "hex"))) as string;
const HALF = "9223372036854775808";
const READ: CollateralRead = {
  block_number: BLOCK,
  entry_count: 2,
  total_locked: "3500000000",
  entries: [
    {
      hotkey: ss58(1),
      coldkey: ss58(2),
      locked: "3000000000",
      min_locked: "1000000000",
      earned: "250000000",
      drain_ratio: HALF,
    },
  ],
};
const DECLINE = {
  schema_version: 1,
  netuid: 7,
  observed_block: null,
  entry_count: null,
  total_locked_alpha: null,
  entries: [],
};

describe("buildSubnetCollateral", () => {
  test("amounts are alpha, the ratio a number, the totals the whole subnet's", () => {
    const data = buildSubnetCollateral(READ, 7);
    SubnetCollateralArtifactSchema.parse(data);
    assert.deepEqual(data, {
      schema_version: 1,
      netuid: 7,
      observed_block: BLOCK,
      entry_count: 2,
      total_locked_alpha: 3.5,
      entries: [
        {
          hotkey: ss58(1),
          coldkey: ss58(2),
          locked_alpha: 3,
          min_locked_alpha: 1,
          earned_alpha: 0.25,
          drain_ratio: 0.5,
        },
      ],
    });
  });

  test("no store, no pass and a failed read are the same decline", async () => {
    assert.deepEqual(await loadSubnetCollateral({}, 7), DECLINE);
    for (const read of [
      async () => null,
      async () => {
        throw new Error("pg down");
      },
    ])
      assert.deepEqual(
        await loadSubnetCollateral({ SUBNET_COLLATERAL_STORE: { read } }, 7),
        DECLINE,
      );
  });

  test("an absent key is no store; a wrong shape is a configuration error", () => {
    for (const env of [null, "env", {}])
      assert.equal(selectedSubnetCollateralStore(env), null);
    for (const wrong of [null, "store", {}])
      assert.throws(
        () => selectedSubnetCollateralStore({ SUBNET_COLLATERAL_STORE: wrong }),
        /Invalid native subnet collateral store/,
      );
  });
});

describe("the state reader", () => {
  const pg = new PGlite();
  const query = {
    query: async <T>(text: string, values: unknown[] = []) =>
      (await pg.query(toPositionalPlaceholders(text), values as never[]))
        .rows as T[],
  };
  const store = createStateSubnetCollateralStore(query);
  let next = 0;
  const lock = (
    netuid: number,
    keys: string[],
    value: unknown,
    range = "5, NULL",
  ) =>
    pg.query(
      "INSERT INTO storage_values (item, key, valid_from, valid_to, netuid, accounts, key_parts, value) " +
        `VALUES (1, decode($1, 'hex'), ${range}, $2, ARRAY[decode($3, 'hex'), decode($4, 'hex')], '[]', $5)`,
      [
        (next += 1).toString(16).padStart(4, "0"),
        netuid,
        keys[0],
        keys[1],
        JSON.stringify(value),
      ],
    );
  const state = (locked: string, extra: object = {}) => ({
    locked,
    drain_ratio: { bits: HALF },
    min_locked: "1000000000",
    earned: "250000000",
    ...extra,
  });
  beforeAll(async () => {
    for (const file of [
      "0060_subnet_emission_state.sql",
      "0061_subnet_commitments.sql",
      "0070_state_subnets_and_stake.sql",
      "0073_state_chain_census.sql",
      "0089_state_param_scopes.sql",
      "0074_market.sql",
      "0077_state_storage_values.sql",
    ])
      await pg.exec(
        readFileSync(
          new URL(`../migrations/postgres/${file}`, import.meta.url),
          "utf8",
        ),
      );
    await pg.exec("SET search_path TO state");
  });
  afterAll(() => pg.close());

  test("nothing is read before a completed pass", async () => {
    assert.equal(await store.read(7), null);
    await pg.query(
      "INSERT INTO storage_items (id, pallet, item, block_number, entries) VALUES (1, 'SubtensorModule', 'MinerCollateral', $1, 3)",
      [BLOCK],
    );
    assert.equal(await store.read(7), null);
    await pg.query(
      "INSERT INTO observations (family, block_number, observed_at) VALUES ('storage_values', $1, now())",
      [BLOCK],
    );
    assert.deepEqual(await store.read(7), {
      block_number: BLOCK,
      entry_count: 0,
      total_locked: "0",
      entries: [],
    });
  });

  test("one subnet's current locks, largest first", async () => {
    await lock(7, [hex(3), hex(4)], state("500000000"));
    await lock(7, [hex(1), hex(2)], state("3000000000"));
    // Released, and another subnet's.
    await lock(7, [hex(5), hex(6)], state("9"), "1, 5");
    await lock(8, [hex(5), hex(6)], state("9"));
    const read = await store.read(7);
    assert.deepEqual({ ...read, entries: read!.entries.slice(0, 1) }, READ);
    assert.equal(read!.entries[1]!.locked, "500000000");
    assert.ok(SUBNET_COLLATERAL_ROW_CAP > 256);
    // A subnet at the scan's bound is read whole; one past it is refused.
    const bounded = (cap: number) =>
      createStateSubnetCollateralStore(query, cap).read(7);
    assert.equal((await bounded(2))!.entry_count, 2);
    await assert.rejects(bounded(1), /past its read bound/);
  });

  test("a value or a key that does not decode fails the read", async () => {
    await lock(9, [hex(1), hex(2)], state("1", { earned: undefined }));
    await assert.rejects(
      store.read(9),
      /Invalid native subnet collateral value/,
    );
    await lock(10, [hex(1), hex(2)], state("1", { earned: "-1" }));
    await assert.rejects(
      store.read(10),
      /Invalid native subnet collateral value/,
    );
    await lock(11, ["01", hex(2)], state("1"));
    await assert.rejects(
      store.read(11),
      /Invalid native subnet collateral account/,
    );
    for (const netuid of [-1, 1.5, 65536])
      await assert.rejects(
        store.read(netuid),
        /Invalid native subnet collateral identity/,
      );
  });
});

test("REST, GraphQL and MCP give one subnet the same collateral", async () => {
  const env = {
    ...createLocalArtifactEnv(),
    SUBNET_COLLATERAL_STORE: { read: async () => READ },
  } as unknown as Env;
  const get = async (e: Env, path: string) => {
    const response = await handleRequest(
      new Request(`https://api.metagraph.sh/api/v1${path}`),
      e,
      {} as never,
    );
    return {
      status: response.status,
      data: ((await response.json()) as { data: unknown }).data,
    };
  };
  const rest = (await get(env, "/subnets/7/collateral")).data;
  assert.deepEqual(rest, buildSubnetCollateral(READ, 7));
  assert.deepEqual(
    (
      await get(
        createLocalArtifactEnv() as unknown as Env,
        "/subnets/7/collateral",
      )
    ).data,
    DECLINE,
  );
  const mcp = await MCP_TOOLS.find(
    (tool) => tool.name === "get_subnet_collateral",
  )!.handler({ netuid: 7 }, { env } as never);
  assert.deepEqual(mcp, rest);
  const result = await handleGraphQLRequest(
    new Request("https://api.metagraph.sh/api/v1/graphql", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        query:
          "{ subnet_collateral(netuid:7) { entry_count total_locked_alpha entries { hotkey locked_alpha } } }",
      }),
    }),
    env,
  );
  const gql = (await result.json()) as {
    errors?: unknown;
    data: { subnet_collateral: unknown };
  };
  assert.equal(gql.errors, undefined);
  assert.deepEqual(gql.data.subnet_collateral, {
    entry_count: 2,
    total_locked_alpha: 3.5,
    entries: [{ hotkey: ss58(1), locked_alpha: 3 }],
  });
});

test("a caller over the data budget is refused before the store is read", async () => {
  const reads: number[] = [];
  const env = {
    ...createLocalArtifactEnv(),
    SUBNET_COLLATERAL_STORE: {
      read: async (netuid: number) => {
        reads.push(netuid);
        return READ;
      },
    },
    DATA_RATE_LIMITER: { limit: async () => ({ success: false }) },
  } as unknown as Env;
  const response = await handleRequest(
    new Request("https://api.metagraph.sh/api/v1/subnets/7/collateral"),
    env,
    {} as never,
  );
  assert.equal(response.status, 429);
  await assert.rejects(
    async () =>
      MCP_TOOLS.find((tool) => tool.name === "get_subnet_collateral")!.handler(
        { netuid: 7 },
        { env, clientIp: "203.0.113.1" } as never,
      ),
    /Too many data API requests/,
  );
  assert.ok(GRAPHQL_METERED_FIELDS.has("subnet_collateral"));
  assert.deepEqual(reads, []);
});
