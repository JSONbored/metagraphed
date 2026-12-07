import assert from "node:assert/strict";
import { afterEach, test, vi } from "vitest";
import {
  handleScheduled,
  runChainGammaLane,
  runMarketBuildLane,
} from "../workers/api.ts";
import { SUBNET_BURN_CAPTURE_CRON } from "../workers/config.ts";
import { CHAIN_GAMMA_CAPTURE_TABLES } from "../src/chain-gamma-capture.ts";
import { marketStoreDouble } from "./helpers/market-store-double.ts";

afterEach(() => {
  vi.unstubAllGlobals();
});

// The Gamma capture rides the burn tick (src/chain-gamma-capture.ts). With no
// store bound, both lanes decline by name, each records its own verdict, and
// neither throws: the burn series' result is still what the cron reports.
test("the burn capture tick also captures gamma, each lane with its own verdict", async () => {
  const waited: Promise<unknown>[] = [];
  const result = (await handleScheduled(
    { cron: SUBNET_BURN_CAPTURE_CRON } as unknown as ScheduledController,
    {} as unknown as Env,
    {
      waitUntil(promise: Promise<unknown>) {
        waited.push(promise);
      },
    } as unknown as ExecutionContext,
  )) as Record<string, unknown>;
  assert.equal(result.ok, false);
  assert.equal(result.reason, "no_store_binding");
  // Both verdicts were scheduled, burn's and gamma's, and both settle.
  const settled = await Promise.allSettled(waited);
  assert.ok(settled.length >= 2);
  assert.ok(settled.every((s) => s.status === "fulfilled"));
});

/** A lane-health store that keeps each verdict it is handed. */
function verdicts() {
  const rows: unknown[][] = [];
  return {
    rows,
    LANE_HEALTH_STORE: {
      insert: async (r: Record<string, unknown>) => {
        rows.push([r.lane, r.verdict, r.age_ms, r.detail, r.checked_at]);
        return [];
      },
    },
  };
}

/** A native producer store that owns `tables` and accepts every write. */
function producer(tables: readonly string[]) {
  return {
    tables,
    store: {
      query: async () => [],
      first: async () => null,
      run: async () => ({ changes: 0 }),
      transaction: async (statements: readonly unknown[]) =>
        statements.map(() => ({ changes: 1 })),
    },
  };
}

test("a captured block is the lane's ok verdict", async () => {
  // An empty chain: a finalized head, and no value under any key it reads.
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    const { id, method, params } = JSON.parse(String(init.body)) as {
      id: number;
      method: string;
      params: unknown[];
    };
    const result =
      method === "chain_getFinalizedHead"
        ? "0xf1"
        : method === "chain_getHeader"
          ? { number: "0x928300" }
          : method === "state_queryStorageAt"
            ? [{ changes: [] }]
            : method === "state_getRuntimeVersion"
              ? { specVersion: 497 }
              : method === "state_call"
                ? // Each runtime API's empty answer: no prices, no baskets,
                  // a zero NAV and index, and a pricing page with no cursor.
                  ({
                    BetaBasketRuntimeApi_get_root_basket_total_nav:
                      "0x0000000000000000",
                    BetaBasketRuntimeApi_get_beta_index: "0x" + "00".repeat(32),
                    BetaBasketRuntimeApi_get_all_beta_pricing: "0x0000",
                    SubnetRegistrationRuntimeApi_get_network_registration_cost:
                      "0x0000000000000000",
                  }[String(params[0])] ?? "0x00")
                : [];
    return new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), {
      headers: { "content-type": "application/json" },
    });
  });
  const lane = verdicts();
  await runChainGammaLane(
    {
      NATIVE_PRODUCER_STORE: producer(CHAIN_GAMMA_CAPTURE_TABLES),
      LANE_HEALTH_STORE: lane.LANE_HEALTH_STORE,
    } as unknown as Env,
    {},
  );
  assert.equal(lane.rows.length, 1);
  const [name, verdict, , detail] = lane.rows[0];
  assert.equal(name, "chain-gamma");
  assert.equal(verdict, "ok");
  assert.match(String(detail), /^captured \d+$/);
});

test("a store that cannot open is the lane's stale verdict, never a throw", async () => {
  const lane = verdicts();
  // The selected native store owns another lane's table, not these.
  await runChainGammaLane(
    {
      NATIVE_PRODUCER_STORE: producer(["subnet_burn_history"]),
      LANE_HEALTH_STORE: lane.LANE_HEALTH_STORE,
    } as unknown as Env,
    {},
  );
  const [name, verdict, , detail] = lane.rows[0];
  assert.equal(name, "chain-gamma");
  assert.equal(verdict, "stale");
  assert.match(
    String(detail),
    /^store_unavailable: .*does not own every requested table/,
  );
});

// The market build (migration 0074) rides the same tick: each family it
// builds records its own verdict, and nothing it meets throws.
test("the market build records a verdict for each family it builds", async () => {
  const run = async (env: Record<string, unknown>) => {
    const lane = verdicts();
    await runMarketBuildLane({
      LANE_HEALTH_STORE: lane.LANE_HEALTH_STORE,
      ...env,
    } as unknown as Env);
    return lane.rows.map(([name, verdict, , detail]) => [
      name,
      verdict,
      detail,
    ]);
  };
  const store = (overrides: Record<string, unknown>) =>
    marketStoreDouble(overrides);
  assert.deepEqual(await run({}), [
    ["market-candles", "stale", "no_store_binding"],
    ["market-candles-5m", "stale", "no_store_binding"],
    ["tao-usd-feeds", "stale", "no_store_binding"],
  ]);
  assert.deepEqual(
    await run({
      MARKET_STORE: store({
        buildCandles: async () => ({
          built: 3,
          rows: 2,
          coverage: { from: 9_600_300, through: 9_601_199 },
        }),
        buildTaoUsdFeeds: async () => {
          throw new Error("statement timeout");
        },
      }),
    }),
    [
      ["market-candles", "ok", "built 3, wrote 2, covers 9600300..=9601199"],
      ["market-candles-5m", "stale", "built 0, wrote 0, covers nothing"],
      ["tao-usd-feeds", "stale", "build_failed: statement timeout"],
    ],
  );
  assert.deepEqual(
    await run({
      MARKET_STORE: store({
        buildCandles: async () => ({
          built: 0,
          rows: 0,
          coverage: null,
          reason: "no_chain_coverage",
        }),
      }),
    }),
    [
      ["market-candles", "stale", "no_chain_coverage"],
      ["market-candles-5m", "stale", "built 0, wrote 0, covers nothing"],
      ["tao-usd-feeds", "stale", "built 0, wrote 0, covers nothing"],
    ],
  );
  const misbound = await run({ MARKET_STORE: { buildCandles: () => null } });
  assert.equal(misbound.length, 3);
  for (const [, verdict, detail] of misbound) {
    assert.equal(verdict, "stale");
    assert.match(String(detail), /^store_unavailable: TypeError/);
  }
});
