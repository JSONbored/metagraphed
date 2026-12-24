// POST/GET /api/v1/internal/market-sync/{family} (src/market-sync.ts): the
// producer's archive samples, authenticated by the state-snapshot token.
import assert from "node:assert/strict";
import { describe, test } from "vitest";

import {
  handleMarketSync,
  marketSyncFamily,
  MARKET_SYNC_MAX_BYTES,
} from "../src/market-sync.ts";
import { marketStoreDouble } from "./helpers/market-store-double.ts";

const TOKEN = "producer-token";
const HASH = "0x" + "ab".repeat(32);

const asked: string[] = [];

function store(overrides: Record<string, unknown> = {}) {
  asked.length = 0;
  const written: unknown[][] = [];
  return {
    written,
    MARKET_STORE: marketStoreDouble({
      writePoolSamples: async (...args: unknown[]) => {
        written.push(["pool", ...args]);
        return 1;
      },
      writeChainSample: async (...args: unknown[]) => {
        written.push(["chain", ...args]);
        return true;
      },
      writeBasketSamples: async (...args: unknown[]) => {
        written.push(["basket", ...args]);
        return 1;
      },
      sampledRange: async (of = "pool_samples") => {
        asked.push(of);
        return {
          oldest_block: of === "basket_samples" ? 9_600_000 : 9_000_000,
          newest_block: 9_627_000,
        };
      },
      ...overrides,
    }),
  };
}

const post = (
  family: string,
  body: unknown,
  headers: Record<string, string> = {},
) =>
  new Request(
    `https://api.metagraph.sh/api/v1/internal/market-sync/${family}`,
    {
      method: "POST",
      headers: { "x-state-snapshot-sync-token": TOKEN, ...headers },
      body: typeof body === "string" ? body : JSON.stringify(body),
    },
  );

const POOL = {
  family: "pool-samples",
  block_number: 9_000_000,
  block_hash: HASH,
  observed_at: 1_790_000_000_000,
  rows: [
    {
      netuid: 19,
      tao_in: "1",
      price: "7631921",
      tao_flow: "-5",
      moving_price: "0.5",
    },
  ],
};

const HOTKEY = "5F4tQyWrhfGVcNhoqeiNsR6KjD4wMZ2kfhLj4oHYuyHbZAc3";
const FUND = {
  hotkey: HOTKEY,
  nav_tao: "369",
  spot_nav_tao: "369",
  shares: "386",
  deposited_tao: "0",
  redeemed_tao: "0",
  holdings_count: 1,
  trading_frozen: false,
};
const BASKETS = {
  family: "basket-samples",
  block_number: 9_000_000,
  block_hash: HASH,
  observed_at: 1_790_000_000_000,
  rows: [FUND],
};

describe("market sync", () => {
  test("paths", () => {
    assert.equal(
      marketSyncFamily("/api/v1/internal/market-sync/pool-samples"),
      "pool-samples",
    );
    assert.equal(marketSyncFamily("/api/v1/internal/state-sync/x"), null);
  });

  test("a pool sample and a chain sample are written; unread columns are NULL", async () => {
    const env = { STATE_SNAPSHOT_SYNC_SECRET: TOKEN, ...store() };
    const response = await handleMarketSync(
      post("pool-samples", POOL),
      env,
      "pool-samples",
    );
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true, written: 1 });
    const [, block, at, rows] = env.written[0] as [
      string,
      number,
      number,
      Record<string, unknown>[],
    ];
    assert.equal(block, 9_000_000);
    assert.equal(at, 1_790_000_000_000);
    assert.equal(rows[0].tao_flow, "-5");
    assert.equal(rows[0].gamma_price, null);
    const chain = await handleMarketSync(
      post("chain-samples", {
        family: "chain-samples",
        block_number: 9_000_000,
        block_hash: HASH,
        observed_at: 1_790_000_000_000,
        sample: { spec_version: 455, total_issuance: "1" },
      }),
      env,
      "chain-samples",
    );
    assert.deepEqual(await chain.json(), { ok: true, written: 1 });
    const [, , , sample] = env.written[1] as [
      string,
      number,
      number,
      Record<string, unknown>,
    ];
    assert.equal(sample.block_hash, HASH);
    assert.equal(sample.total_stake, null);
  });

  test("a pool sample keeps a full u64 burn and refuses the next integer", async () => {
    const env = { STATE_SNAPSHOT_SYNC_SECRET: TOKEN, ...store() };
    const burn = "18446744073709551615";
    const accepted = await handleMarketSync(
      post("pool-samples", { ...POOL, rows: [{ ...POOL.rows[0], burn }] }),
      env,
      "pool-samples",
    );
    assert.equal(accepted.status, 200);
    const [, , , rows] = env.written[0] as [
      string,
      number,
      number,
      Record<string, unknown>[],
    ];
    assert.equal(rows[0].burn, burn);
    const refused = await handleMarketSync(
      post("pool-samples", {
        ...POOL,
        rows: [{ ...POOL.rows[0], burn: "18446744073709551616" }],
      }),
      env,
      "pool-samples",
    );
    assert.equal(refused.status, 400);
  });

  test("a basket sample is written; a fund with no pricing yet has NULL marks", async () => {
    const env = { STATE_SNAPSHOT_SYNC_SECRET: TOKEN, ...store() };
    const response = await handleMarketSync(
      post("basket-samples", {
        ...BASKETS,
        rows: [
          FUND,
          {
            ...FUND,
            stake_price: "1.5",
            targets_count: 3,
            first_block: "100",
            provisional: true,
          },
        ],
      }),
      env,
      "basket-samples",
    );
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true, written: 1 });
    const [kind, block, at, rows] = env.written[0] as [
      string,
      number,
      number,
      Record<string, unknown>[],
    ];
    assert.equal(kind, "basket");
    assert.equal(block, 9_000_000);
    assert.equal(at, 1_790_000_000_000);
    assert.equal(rows[0].hotkey, HOTKEY);
    assert.equal(rows[0].stake_price, null);
    assert.equal(rows[0].provisional, null);
    assert.equal(rows[1].stake_price, "1.5");
    // The weight vector's length where the runtime has one, else NULL.
    assert.equal(rows[0].targets_count, null);
    assert.equal(rows[1].targets_count, 3);
  });

  test("a basket sample missing what every fund holds, or naming no account, is refused", async () => {
    const env = { STATE_SNAPSHOT_SYNC_SECRET: TOKEN, ...store() };
    const status = async (body: unknown) =>
      (
        await handleMarketSync(
          post("basket-samples", body),
          env,
          "basket-samples",
        )
      ).status;
    const { nav_tao: _, ...noNav } = FUND;
    assert.equal(await status({ ...BASKETS, rows: [noNav] }), 400);
    assert.equal(
      await status({ ...BASKETS, rows: [{ ...FUND, trading_frozen: null }] }),
      400,
    );
    assert.equal(
      await status({ ...BASKETS, rows: [{ ...FUND, shares: "-1" }] }),
      400,
    );
    assert.equal(
      await status({ ...BASKETS, rows: [{ ...FUND, targets_count: -1 }] }),
      400,
    );
    // Base58 of the right length that is no account: its checksum fails.
    const forged = `${HOTKEY.slice(0, -1)}${HOTKEY.endsWith("3") ? "4" : "3"}`;
    const refused = await handleMarketSync(
      post("basket-samples", {
        ...BASKETS,
        rows: [{ ...FUND, hotkey: forged }],
      }),
      env,
      "basket-samples",
    );
    assert.equal(refused.status, 400);
    assert.match(
      String(((await refused.json()) as { error?: unknown }).error),
      /SS58 account/,
    );
    assert.equal(env.written.length, 0);
  });

  test("only complete, authenticated mark reads can fill existing samples", async () => {
    const sample = {
      spec_version: 600,
      root_basket_nav: "0",
      bag_index: "0.5",
      stake_index: "1",
      basket_trading_enabled: false,
    };
    const fill = {
      family: "chain-samples",
      fill_missing: true,
      block_hash: HASH,
      block_number: 9_000_000,
      observed_at: POOL.observed_at,
      sample,
    };
    const route = (body: unknown, result = "filled") =>
      handleMarketSync(
        post("chain-samples", body),
        {
          STATE_SNAPSHOT_SYNC_SECRET: TOKEN,
          ...store({
            fillChainMarks: async (received: unknown) => {
              assert.deepEqual(received, body);
              return result;
            },
          }),
        },
        "chain-samples",
      );
    assert.deepEqual(await (await route(fill)).json(), {
      ok: true,
      written: 1,
    });
    assert.deepEqual(await (await route(fill, "already_applied")).json(), {
      ok: true,
      written: 0,
      already_applied: true,
    });
    assert.equal((await route(fill, "conflict")).status, 409);
    for (const bad of [
      { spec_version: null },
      { root_basket_nav: undefined },
      { stake_index: null },
      { bag_index: "-1" },
      { total_stake: "7" },
    ]) {
      assert.equal(
        (await route({ ...fill, sample: { ...sample, ...bad } })).status,
        400,
      );
    }
    assert.equal(
      (
        await route({
          ...fill,
          sample: {
            ...sample,
            stake_index: null,
            bag_index: null,
            root_basket_nav: null,
            basket_trading_enabled: null,
          },
        })
      ).status,
      200,
    );
    assert.equal(
      (
        await handleMarketSync(
          new Request("https://x/api/v1/internal/market-sync/chain-samples"),
          { STATE_SNAPSHOT_SYNC_SECRET: TOKEN, ...store() },
          "chain-samples",
        )
      ).status,
      401,
    );
  });

  test("GET names the sampled range", async () => {
    const env = { STATE_SNAPSHOT_SYNC_SECRET: TOKEN, ...store() };
    const get = (family: string) =>
      handleMarketSync(
        new Request(`https://x/api/v1/internal/market-sync/${family}`, {
          headers: { "x-state-snapshot-sync-token": TOKEN },
        }),
        env,
        family,
      );
    assert.deepEqual(await (await get("pool-samples")).json(), {
      ok: true,
      oldest_block: 9_000_000,
      newest_block: 9_627_000,
    });
    assert.deepEqual(await (await get("basket-samples")).json(), {
      ok: true,
      oldest_block: 9_600_000,
      newest_block: 9_627_000,
    });
    assert.deepEqual(asked, ["pool_samples", "basket_samples"]);
    assert.deepEqual(await (await get("chain-samples")).json(), {
      ok: true,
      missing: [],
    });
    const failing = {
      STATE_SNAPSHOT_SYNC_SECRET: TOKEN,
      ...store({
        sampledRange: async () => {
          throw new Error("down");
        },
      }),
    };
    const errors: unknown[] = [];
    const failed = await handleMarketSync(
      new Request("https://x/api/v1/internal/market-sync/pool-samples", {
        headers: { "x-state-snapshot-sync-token": TOKEN },
      }),
      failing,
      "pool-samples",
      { onError: async (error) => errors.push(error) },
    );
    assert.equal(failed.status, 503);
    assert.equal(errors.length, 1);
  });

  test("every refusal names its reason", async () => {
    const env = { STATE_SNAPSHOT_SYNC_SECRET: TOKEN, ...store() };
    const status = async (
      request: Request,
      family = "pool-samples",
      e: Record<string, unknown> = env,
    ) => (await handleMarketSync(request, e, family)).status;
    assert.equal(await status(post("nope", POOL), "nope"), 404);
    assert.equal(
      await status(post("pool-samples", POOL), "pool-samples", { ...store() }),
      503,
    );
    assert.equal(
      await status(
        post("pool-samples", POOL, { "x-state-snapshot-sync-token": "wrong" }),
      ),
      401,
    );
    assert.equal(
      await status(post("pool-samples", POOL), "pool-samples", {
        STATE_SNAPSHOT_SYNC_SECRET: TOKEN,
      }),
      503,
    );
    assert.equal(
      await status(post("pool-samples", POOL), "pool-samples", {
        STATE_SNAPSHOT_SYNC_SECRET: TOKEN,
        MARKET_STORE: { writePoolSamples: 1 },
      }),
      503,
    );
    assert.equal(
      await status(
        new Request("https://x/api/v1/internal/market-sync/pool-samples", {
          method: "PUT",
          headers: { "x-state-snapshot-sync-token": TOKEN },
          body: "{}",
        }),
      ),
      405,
    );
    assert.equal(
      await status(
        post("pool-samples", POOL, {
          "content-length": String(MARKET_SYNC_MAX_BYTES + 1),
        }),
      ),
      413,
    );
    assert.equal(
      await status(post("pool-samples", "x".repeat(MARKET_SYNC_MAX_BYTES + 1))),
      413,
    );
    assert.equal(await status(post("pool-samples", "{not json")), 400);
    // A body that breaks while it is read.
    const broken = new Request(
      "https://x/api/v1/internal/market-sync/pool-samples",
      {
        method: "POST",
        headers: { "x-state-snapshot-sync-token": TOKEN },
        body: new ReadableStream({
          start(controller) {
            controller.error(new Error("reset"));
          },
        }),
        duplex: "half",
      } as RequestInit,
    );
    assert.equal(await status(broken), 400);
    assert.equal(
      await status(post("pool-samples", { ...POOL, rows: [] })),
      400,
    );
    assert.equal(
      await status(post("chain-samples", POOL), "chain-samples"),
      400,
    );
    assert.equal(
      await status(
        post("pool-samples", {
          ...POOL,
          rows: [{ netuid: 19, tao_flow: "1.5" }],
        }),
      ),
      400,
    );
    const failing = {
      STATE_SNAPSHOT_SYNC_SECRET: TOKEN,
      ...store({
        writePoolSamples: async () => {
          throw new Error("write failed");
        },
      }),
    };
    assert.equal(
      await status(post("pool-samples", POOL), "pool-samples", failing),
      503,
    );
  });
});

describe("the api's market-sync proxy", () => {
  test("GET and POST reach the data tier; an unbound tier is a 503", async () => {
    const { handleRequest } = await import("../workers/api.ts");
    const seen: string[] = [];
    const env = {
      DATA_API: {
        async fetch(request: Request) {
          seen.push(`${request.method} ${new URL(request.url).pathname}`);
          return Response.json({ ok: true }, { status: 200 });
        },
      },
      INTERNAL_SYNC_RATE_LIMITER: { limit: async () => ({ success: true }) },
    } as unknown as Env;
    const route = "https://api.metagraph.sh/api/v1/internal/market-sync/";
    const get = new Request(`${route}pool-samples`, {
      headers: { "x-state-snapshot-sync-token": TOKEN },
    });
    const post = () =>
      new Request(`${route}chain-samples`, {
        method: "POST",
        body: "{}",
        headers: { "x-state-snapshot-sync-token": TOKEN },
      });
    assert.equal((await handleRequest(get, env, {})).status, 200);
    assert.equal((await handleRequest(post(), env, {})).status, 200);
    assert.deepEqual(seen, [
      "GET /api/v1/internal/market-sync/pool-samples",
      "POST /api/v1/internal/market-sync/chain-samples",
    ]);
    assert.equal((await handleRequest(post(), {} as Env, {})).status, 503);
  });
});

describe("the data tier's market-sync dispatch", () => {
  test("a sample reaches its writer, and a writer's fault is captured and answered", async () => {
    const { default: worker } = await import("../workers/data-api.ts");
    const { dataApiEnv } = await import("./helpers/worker-env.ts");
    const ctx = { waitUntil() {} } as unknown as ExecutionContext;
    const served = await worker.fetch(
      post("pool-samples", POOL),
      dataApiEnv({ STATE_SNAPSHOT_SYNC_SECRET: TOKEN, ...store() }),
      ctx,
    );
    assert.equal(served.status, 200);
    const failing = dataApiEnv({
      STATE_SNAPSHOT_SYNC_SECRET: TOKEN,
      ...store({
        writePoolSamples: async () => {
          throw new Error("connection reset");
        },
      }),
    });
    assert.equal(
      (await worker.fetch(post("pool-samples", POOL), failing, ctx)).status,
      503,
    );
  });
});
