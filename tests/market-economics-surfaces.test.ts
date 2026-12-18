// The sampled economics routes, GraphQL fields and MCP tools: one builder
// behind all three (src/market-economics.ts).
import assert from "node:assert/strict";
import { describe, test } from "vitest";

import {
  handleChainEconomics,
  handleSubnetPool,
  handleSubnetWeightDelegates,
} from "../workers/request-handlers/entities.ts";
import { handleRequest, isMainnetOnlyApiPath } from "../workers/api.ts";
import { handleMcpRequest } from "../src/mcp-server.ts";
import { encodeAccountId32 } from "../src/ss58.ts";
import type { Row } from "./row-type.ts";

const T = Date.UTC(2026, 11, 1);
const HOTKEY = encodeAccountId32(new Uint8Array(32).fill(0x22))!;
const DELEGATE = encodeAccountId32(new Uint8Array(32).fill(0x33))!;

const storeEnv = () =>
  ({
    MARKET_ECONOMICS_STORE: {
      pool: async () => [
        { block_number: "9000300", observed_at_ms: String(T), price: "4" },
      ],
      chain: async () => [
        {
          block_number: "9000300",
          observed_at_ms: String(T),
          total_issuance: "11701121716981694",
        },
      ],
      weightDelegates: async () => ({
        observation: { block: 12, observed_at_ms: T },
        rows: [
          {
            mechanism: 1,
            hotkey: HOTKEY,
            delegate: DELEGATE,
            since_block: "10",
          },
        ],
      }),
    },
  }) as unknown as Env;

const json = async (response: Response) => (await response.json()) as Row;
const get = (path: string) => new Request(`https://api.metagraph.sh${path}`);

describe("the sampled economics REST routes", () => {
  test("no store is the decline, marked degraded; a store serves its samples", async () => {
    const none = {} as unknown as Env;
    const pool = await handleSubnetPool(
      get("/api/v1/subnets/19/pool"),
      none,
      19,
    );
    assert.ok(pool.headers.has("x-metagraph-degraded"));
    assert.equal(((await json(pool)).data as Row).latest, null);
    const chain = await handleChainEconomics(
      get("/api/v1/chain/economics"),
      none,
    );
    assert.ok(chain.headers.has("x-metagraph-degraded"));
    const delegates = await handleSubnetWeightDelegates(
      get("/api/v1/subnets/3/weight-delegates"),
      none,
      3,
    );
    assert.equal(((await json(delegates)).data as Row).delegate_count, null);

    const served = await json(
      await handleSubnetPool(get("/api/v1/subnets/19/pool"), storeEnv(), 19),
    );
    assert.equal(((served.data as Row).latest as Row).price, "4");
    assert.equal(
      (served.meta as Row).artifact_path,
      "/metagraph/subnets/19/pool.json",
    );
    const economics = await json(
      await handleChainEconomics(get("/api/v1/chain/economics"), storeEnv()),
    );
    assert.equal(
      ((economics.data as Row).latest as Row).total_issuance,
      "11701121716981694",
    );
    const listed = await json(
      await handleSubnetWeightDelegates(
        get("/api/v1/subnets/3/weight-delegates"),
        storeEnv(),
        3,
      ),
    );
    assert.equal((listed.data as Row).delegate_count, 1);
  });

  test("dispatch validates windows and forwards the selected interval", async () => {
    const asked: string[] = [];
    const env = {
      MARKET_ECONOMICS_STORE: {
        pool: async (id: number, window: string) => {
          asked.push(`${id}:${window}`);
          return [];
        },
        chain: async (window: string) => {
          asked.push(window);
          return [];
        },
        weightDelegates() {},
      },
    } as unknown as Env;
    for (const path of ["/api/v1/subnets/7/pool", "/api/v1/chain/economics"]) {
      for (const window of ["7d", "30d", "90d"]) {
        const response = await handleRequest(
          get(`${path}?window=${window}`),
          env,
          {},
        );
        assert.equal(response.status, 200);
        const data = (await json(response)).data as Row;
        assert.equal(data.window, window);
        assert.equal(
          data.resolution,
          window === "7d" ? "300_blocks" : "utc_day",
        );
        assert.equal(data.window_truncated, null);
      }
      const invalid = await handleRequest(get(path + "?window=all"), env, {});
      assert.equal(invalid.status, 400);
    }
    assert.deepEqual(asked, ["7:7d", "7:30d", "7:90d", "7d", "30d", "90d"]);
  });

  test("the api dispatches all three, which carry no network dimension", async () => {
    for (const [path, field] of [
      ["/api/v1/subnets/19/pool", "latest"],
      ["/api/v1/chain/economics", "latest"],
      ["/api/v1/subnets/3/weight-delegates", "delegates"],
    ] as const) {
      const body = await json(await handleRequest(get(path), storeEnv(), {}));
      assert.ok((body.data as Row)[field], path);
      assert.equal(isMainnetOnlyApiPath(path), true, path);
    }
  });
});

describe("the sampled economics GraphQL fields and MCP tools", () => {
});
