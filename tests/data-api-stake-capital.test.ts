// The native data API's stake capital reads (MET-7467) on the public account
// routes: what each route asks the seam for, and what a failed read leaves.
//
// The accounts list reads positions for the requested page alone. Before, a
// limit=1 request read every registered hotkey's positions as a coldkey,
// so its cost followed the population and not the request.
import assert from "node:assert/strict";
import { test, vi } from "vitest";
import dataApi from "../workers/data-api.ts";
import { dataApiEnv } from "./helpers/worker-env.ts";

const ctx = { waitUntil() {} } as unknown as ExecutionContext;
const CAPTURED = Date.UTC(2026, 11, 3, 18, 0, 0);

const membership = (hotkey: string, netuid: number, uid: number) => ({
  netuid,
  uid,
  hotkey,
  coldkey: `${hotkey}-cold`,
  validator_permit: 1,
  emission_tao: uid,
  block_number: 100,
  captured_at: CAPTURED,
});
const DIRECTORY = [
  membership("hk-a", 1, 1),
  membership("hk-b", 1, 2),
  membership("hk-c", 2, 3),
  { netuid: 3, uid: 9, hotkey: null },
];
const held = (hotkey: string, netuid: number, tao: number) => ({
  hotkey,
  netuid,
  alpha: tao,
  tao,
  priced_at: null,
  growth: null,
  yield: null,
});
const TOTALS = new Map<string, number | null>([
  ["hk-a", 10],
  ["hk-c", 30],
]);

function stakeStore() {
  const asked = {
    portfolio: [] as string[],
    holdings: [] as string[][],
    totals: [] as string[][],
    pools: [] as string[][],
  };
  return {
    asked,
    store: {
      async accountPortfolio(address: string) {
        asked.portfolio.push(address);
        return {
          holdings: { rows: [held(address, 0, 7)], capturedAt: CAPTURED },
          pools: { rows: [], capturedAt: 0 },
        };
      },
      async accountsHoldings(coldkeys: readonly string[]) {
        asked.holdings.push([...coldkeys]);
        return {
          byColdkey: new Map(
            coldkeys
              .filter((key) => typeof TOTALS.get(key) === "number")
              .map((key) => [key, [held(key, 0, TOTALS.get(key)!)]]),
          ),
          networkTao: 100,
          capturedAt: CAPTURED,
        };
      },
      async accountsTotals(coldkeys: readonly string[]) {
        asked.totals.push([...coldkeys]);
        return { totals: TOTALS, networkTao: 100 };
      },
      async hotkeyPools(hotkeys: readonly string[]) {
        asked.pools.push([...hotkeys]);
        return { rows: [], capturedAt: 0, networkTao: 100 };
      },
    },
  };
}

function env(store: unknown, directory: unknown = DIRECTORY) {
  const noRows = async () => [];
  return {
    ...dataApiEnv(),
    STAKE_CAPITAL_STORE: store,
    NEURON_VIEW_STORE: {
      rows: async () => [
        {
          netuid: 1,
          uid: 1,
          stake_tao: 1,
          emission_tao: 1,
          validator_permit: 1,
          active: 1,
          captured_at: CAPTURED,
        },
      ],
    },
    NEURON_LIVE_STORE: {
      newestCapture: async () => null,
      economicsRows: noRows,
      directoryRows: async () => directory,
    },
    NEURON_SUMMARY_STORE: {
      completeRows: noRows,
      nominatorCounts: noRows,
      dailyValidators: noRows,
      dailyTotals: noRows,
      subnetHistory: noRows,
    },
    VALIDATOR_ENRICHMENT_STORE: {
      prices: noRows,
      tempos: noRows,
      identities: noRows,
      latestCompletedCapture: async () => CAPTURED,
    },
  };
}

async function get(path: string, store: unknown, directory?: unknown) {
  const response = await dataApi.fetch(
    new Request(`https://example.com${path}`),
    env(store, directory) as never,
    ctx,
  );
  assert.equal(response.status, 200, path);
  return (await response.json()) as Record<string, unknown> & {
    accounts?: { hotkey: string; total_stake_tao: number | null }[];
  };
}

test("the accounts list asks the seam for the page's own positions only", async () => {
  const { asked, store } = stakeStore();
  const body = await get("/api/v1/accounts?limit=1", store);
  // Every account is ranked on its total; only the first page is read.
  assert.deepEqual(asked.totals, [["hk-a", "hk-b", "hk-c"]]);
  assert.deepEqual(asked.holdings, [["hk-c"]]);
  assert.deepEqual(
    body.accounts?.map((a) => [a.hotkey, a.total_stake_tao]),
    [["hk-c", 30]],
  );
  assert.equal(body.capital_source, "stake_pools");

  const byEmission = stakeStore();
  const ranked = await get(
    "/api/v1/accounts?sort=total_emission&limit=2",
    byEmission.store,
  );
  assert.deepEqual(byEmission.asked.totals, []);
  // No price here, so every emission ties and the page is in hotkey order.
  assert.deepEqual(byEmission.asked.holdings, [["hk-a", "hk-b"]]);
  assert.deepEqual(
    ranked.accounts?.map((a) => [a.hotkey, a.total_stake_tao]),
    [
      ["hk-a", 10],
      ["hk-b", 0],
    ],
  );
});

test("the holder directory ranks the whole population from one read", async () => {
  const { asked, store } = stakeStore();
  const body = await get("/api/v1/accounts/directory", store);
  assert.deepEqual(asked.holdings, [["hk-a", "hk-b", "hk-c"]]);
  assert.equal(body.priced_registered_stake_tao, 40);

  // A cold membership read names nobody and still serves the directory.
  const cold = stakeStore();
  const empty = await get("/api/v1/accounts/directory", cold.store, null);
  assert.deepEqual(cold.asked.holdings, [[]]);
  assert.equal(empty.account_count, 0);
});

test("the portfolio reads its address once, with no network total", async () => {
  const { asked, store } = stakeStore();
  const body = await get("/api/v1/accounts/hk-a/portfolio", store);
  assert.deepEqual(asked.portfolio, ["hk-a"]);
  assert.deepEqual(asked.pools, []);
  assert.deepEqual(asked.totals, []);
  assert.equal(body.total_stake_tao, 7);
  assert.equal(body.capital_source, "stake_pools");
});

test("a failed or malformed seam leaves capital null and the route serving", async () => {
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    const failing = {
      ...stakeStore().store,
      async accountPortfolio() {
        throw new Error("private failure");
      },
      async accountsTotals() {
        throw new Error("private failure");
      },
    };
    const portfolio = await get("/api/v1/accounts/hk-a/portfolio", failing);
    assert.equal(portfolio.total_stake_tao, null);
    assert.equal(portfolio.capital_source, null);
    const list = await get("/api/v1/accounts?limit=1", failing);
    assert.equal(list.capital_source, null);
    assert.equal(list.accounts?.[0]?.total_stake_tao, null);
    // A binding missing a read is refused the same way.
    const partial = await get("/api/v1/accounts/hk-a/portfolio", {
      accountPortfolio: failing.accountPortfolio,
    });
    assert.equal(partial.capital_source, null);
    assert.equal(
      errors.mock.calls.filter(([message]) =>
        String(message).includes("stake capital read failed"),
      ).length,
      3,
    );
  } finally {
    errors.mockRestore();
  }
});
