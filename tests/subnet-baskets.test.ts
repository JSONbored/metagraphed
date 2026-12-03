// The funds holding and targeting one subnet (#12021): the builder's lists
// and declines, the market-store loader, the REST handler, the router and the
// MCP tool. The SQL behind MarketStore.subnetBaskets runs against PostgreSQL
// in tests/market-store.test.ts.
import assert from "node:assert/strict";
import { describe, test } from "vitest";

import {
  buildSubnetBaskets,
  loadSubnetBaskets,
} from "../src/validator-baskets.ts";
import { SubnetBasketsArtifactSchema } from "../schemas-src/routes/subnet-baskets.ts";
import { handleSubnetBaskets } from "../workers/request-handlers/entities.ts";
import { handleRequest } from "../workers/api.ts";
import { DEGRADED_HEADER } from "../workers/edge-cache.ts";
import { handleMcpRequest } from "../src/mcp-server.ts";
import { createLocalArtifactEnv } from "../scripts/lib.ts";
import { marketStoreDouble } from "./helpers/market-store-double.ts";
import type { Row } from "./row-type.ts";

const CAPTURE = {
  finalized_block: "9626000",
  finalized_block_hash: "0x" + "ab".repeat(32),
  runtime_spec_version: 497,
  decoder_version: "metagraphed/chain-gamma-capture",
  accepted_at_ms: "1796000000000",
};
const ACCOUNT = "0x" + "22".repeat(32);
const HELD = {
  hotkey: ACCOUNT,
  quantity_atomic: "80867",
  quantity_unit: "alpha_atomic",
  spot_value_rao: "368",
  realizable_value_rao: "360",
  fund_spot_nav_rao: "900",
};
const LOADED = {
  capture: CAPTURE,
  holdings_block: "9625700",
  held: [HELD],
  targeted: [],
};

describe("buildSubnetBaskets", () => {
  test("no capture is the decline: null capture and both counts", () => {
    for (const loaded of [null, { ...LOADED, capture: null }]) {
      const body = buildSubnetBaskets(loaded, 104);
      assert.deepEqual(body, {
        schema_version: 1,
        netuid: 104,
        capture: null,
        holdings_block: null,
        held_count: null,
        held: [],
        target_count: null,
        targeted: [],
      });
      SubnetBasketsArtifactSchema.parse(body);
    }
  });

  test("a capture with no lists is a measured zero on both", () => {
    const body = buildSubnetBaskets(
      { capture: CAPTURE, holdings_block: "9625700" },
      104,
    );
    assert.equal(body.held_count, 0);
    assert.equal(body.target_count, 0);
  });

  test("a capture with no holdings capture leaves the held count unknown", () => {
    const body = buildSubnetBaskets(
      { capture: CAPTURE, holdings_block: null, held: [HELD], targeted: [] },
      104,
    );
    assert.equal(body.held_count, null);
    assert.deepEqual(body.held, []);
    assert.equal(body.target_count, 0);
    SubnetBasketsArtifactSchema.parse(body);
  });

  test("held and targeted funds are formatted apart, a malformed row dropped", () => {
    const body = buildSubnetBaskets(
      {
        ...LOADED,
        held: [
          HELD,
          { ...HELD, hotkey: "nope" },
          {
            ...HELD,
            hotkey: "0x" + "33".repeat(32),
            spot_value_rao: "-1",
            quantity_unit: "x",
          },
        ],
        targeted: [
          { hotkey: "0x" + "44".repeat(32), weight: 65535 },
          { hotkey: "0x" + "44".repeat(32), weight: 65536 },
          { hotkey: "nope", weight: 1 },
          { hotkey: "0x" + "55".repeat(32), weight: "x" },
        ],
      },
      104,
    );
    SubnetBasketsArtifactSchema.parse(body);
    assert.equal(body.holdings_block, "9625700");
    assert.equal(body.held_count, 2);
    const [first, second] = body.held as Row[];
    assert.equal(first.account_id, ACCOUNT);
    assert.match(String(first.hotkey), /^5/);
    assert.equal(first.fund_spot_nav_rao, "900");
    assert.equal(second.spot_value_rao, null);
    assert.equal(second.quantity_unit, null);
    assert.equal(body.target_count, 1);
    assert.equal((body.targeted as Row[])[0].weight, 65535);
    // netuid 0's slot is held in rao.
    const tao = buildSubnetBaskets(
      { ...LOADED, held: [{ ...HELD, quantity_unit: "rao" }] },
      0,
    );
    assert.equal((tao.held as Row[])[0].quantity_unit, "rao");
  });
});

describe("loadSubnetBaskets", () => {
  test("no market store, a misbound one, or a failed read declines", async () => {
    assert.equal(await loadSubnetBaskets({}, 104), null);
    assert.equal(
      await loadSubnetBaskets(
        { MARKET_STORE: { subnetBaskets: () => null } },
        104,
      ),
      null,
    );
    assert.equal(
      await loadSubnetBaskets(
        {
          MARKET_STORE: marketStoreDouble({
            subnetBaskets: async () => {
              throw new Error("statement timeout");
            },
          }),
        },
        104,
      ),
      null,
    );
  });

  test("a bound store is asked for the subnet", async () => {
    const asked: number[] = [];
    const loaded = await loadSubnetBaskets(
      {
        MARKET_STORE: marketStoreDouble({
          subnetBaskets: async (netuid: number) => {
            asked.push(netuid);
            return LOADED;
          },
        }),
      },
      104,
    );
    assert.deepEqual(asked, [104]);
    assert.equal(loaded?.held.length, 1);
  });
});

const boundEnv = () => ({
  MARKET_STORE: marketStoreDouble({ subnetBaskets: async () => LOADED }),
});

describe("handleSubnetBaskets", () => {
  test("no store is the decline, marked degraded", async () => {
    const res = await handleSubnetBaskets(
      new Request("https://api.metagraph.sh/api/v1/subnets/104/baskets"),
      {} as unknown as Env,
      104,
    );
    assert.equal(res.status, 200);
    assert.equal(res.headers.get(DEGRADED_HEADER), "tier_unavailable");
    const body = (await res.json()) as Row;
    assert.equal((body.data as Row).held_count, null);
    assert.equal(
      (body.meta as Row).artifact_path,
      "/metagraph/subnets/104/baskets.json",
    );
  });

  test("a bound store serves both lists, unmarked", async () => {
    const res = await handleSubnetBaskets(
      new Request("https://api.metagraph.sh/api/v1/subnets/104/baskets"),
      boundEnv() as unknown as Env,
      104,
    );
    assert.equal(res.headers.get(DEGRADED_HEADER), null);
    const data = ((await res.json()) as Row).data as Row;
    SubnetBasketsArtifactSchema.parse(data);
    assert.equal(data.held_count, 1);
    assert.equal(data.target_count, 0);
  });

  test("a netuid past u16 or not an integer is a 400", async () => {
    for (const netuid of [65536, 1.5]) {
      const res = await handleSubnetBaskets(
        new Request(
          `https://api.metagraph.sh/api/v1/subnets/${netuid}/baskets`,
        ),
        {} as unknown as Env,
        netuid,
      );
      assert.equal(res.status, 400);
    }
  });
});

describe("the subnet baskets route through the router", () => {
  const ctx = {
    waitUntil() {},
    passThroughOnException() {},
  } as unknown as ExecutionContext;
  const get = (path: string, env: unknown = {}) =>
    handleRequest(
      new Request(`https://api.metagraph.sh${path}`),
      env as Env,
      ctx,
    );

  test("dispatches to its handler", async () => {
    const res = await get("/api/v1/subnets/104/baskets");
    assert.equal(res.status, 200);
    const data = ((await res.json()) as Row).data as Row;
    assert.equal(data.netuid, 104);
    assert.equal(data.held_count, null);
    const served = await get("/api/v1/subnets/104/baskets", boundEnv());
    assert.equal((((await served.json()) as Row).data as Row).held_count, 1);
  });

  test("an over-limit caller is refused before the store is read", async () => {
    let reads = 0;
    let limits = 0;
    const limited = {
      DATA_RATE_LIMITER: {
        limit: async () => {
          limits += 1;
          return { success: false };
        },
      },
      MARKET_STORE: marketStoreDouble({
        subnetBaskets: async () => {
          reads += 1;
          return LOADED;
        },
      }),
    };
    const res = await handleRequest(
      new Request("https://api.metagraph.sh/api/v1/subnets/104/baskets", {
        headers: { "cf-connecting-ip": "203.0.113.9" },
      }),
      limited as unknown as Env,
      ctx,
    );
    assert.equal(res.status, 429);
    assert.equal(
      (((await res.json()) as Row).error as Row).code,
      "data_rate_limited",
    );
    assert.equal(limits, 1);
    assert.equal(reads, 0);
    // Under the limit the same request spends one unit and reads once.
    limited.DATA_RATE_LIMITER.limit = async () => {
      limits += 1;
      return { success: true };
    };
    const served = await handleRequest(
      new Request("https://api.metagraph.sh/api/v1/subnets/104/baskets", {
        headers: { "cf-connecting-ip": "203.0.113.9" },
      }),
      limited as unknown as Env,
      ctx,
    );
    assert.equal(served.status, 200);
    assert.equal(limits, 2);
    assert.equal(reads, 1);
  });

  test("a query parameter and testnet are refused", async () => {
    assert.equal(
      (await get("/api/v1/subnets/104/baskets?window=7d")).status,
      400,
    );
    assert.equal(
      (await get("/api/v1/testnet/subnets/104/baskets")).status,
      404,
    );
  });
});

describe("get_subnet_baskets (MCP)", () => {
  async function call(args: Row, env: unknown) {
    const res = await handleMcpRequest(
      new Request("https://api.metagraph.sh/mcp", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "get_subnet_baskets", arguments: args },
        }),
      }),
      env as never,
      { waitUntil() {}, passThroughOnException() {} } as never,
    );
    return ((await res.json()) as Row).result as Row;
  }

  test("the same decline and the same answer as the route", async () => {
    const declined = (await call({ netuid: 104 }, createLocalArtifactEnv()))
      .structuredContent as Row;
    assert.equal(declined.capture, null);
    assert.equal(declined.held_count, null);
    const served = (
      await call(
        { netuid: 104 },
        { ...createLocalArtifactEnv(), ...boundEnv() },
      )
    ).structuredContent as Row;
    assert.deepEqual(served, buildSubnetBaskets(LOADED, 104));
  });

  test("a malformed netuid is refused", async () => {
    const refused = await call({ netuid: -1 }, createLocalArtifactEnv());
    assert.equal(refused.isError, true);
  });
});
