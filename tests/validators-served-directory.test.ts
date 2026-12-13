// GET /api/v1/validators reads its validator memberships once per freshness
// window per store, not once per request.
//
// The memberships are every subnet's current neuron document, decoded on the
// serving process's event loop. Read per request they made the route slow
// (p50 1.9 s, p99 13 s, measured 2026-12-01), and nothing cached the answer:
// the edge cache uses the Workers Cache API, which the native process lacks.
// These tests hold the bound -- one membership read across every sort, limit
// and subnet count inside the route's max-age, a stale answer only while ONE
// replacement runs and only within the declared stale-while-revalidate -- and
// that what is served is byte-identical to a fresh read of the same rows.
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import worker, {
  refreshExplorerDirectoryMaterialization,
  warmServedAccountRanking,
} from "../workers/data-api.ts";
import {
  CACHE_SECONDS,
  STALE_WHILE_REVALIDATE_SECONDS,
} from "../src/contract-constants.ts";
import { apiHeaders } from "../workers/http.ts";
import { dataApiEnv } from "./helpers/worker-env.ts";

const STAMP = 1793491200000;
const FRESH_MS = CACHE_SECONDS.short * 1000;
const STALE_MS = STALE_WHILE_REVALIDATE_SECONDS * 1000;
const SUBNETS = 128;

function memberships(blockNumber: number, subnets = SUBNETS) {
  return Array.from({ length: subnets }, (_, netuid) =>
    [0, 1].map((slot) => ({
      netuid,
      uid: slot,
      // Operators validate on many subnets, so the leaderboard groups rows.
      hotkey: `hotkey-${(netuid + slot) % 17}`,
      coldkey: `coldkey-${(netuid + slot) % 5}`,
      validator_trust: 0.5 + slot / 4,
      emission_tao: netuid / 100 + slot,
      stake_tao: 1000 + netuid,
      block_number: blockNumber,
      captured_at: STAMP,
      take: 0.18,
    })),
  ).flat();
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((yes) => {
    resolve = yes;
  });
  return { promise, resolve };
}

// One set of native stores, counting every read the route makes.
function stores(initial: Record<string, unknown>[], includeAccounts = false) {
  const reads = {
    directory: 0,
    accountMemberships: 0,
    prices: 0,
    tempos: 0,
    identities: 0,
    nominators: 0,
  };
  const state = {
    rows: initial,
    failure: null as Error | null,
    gate: null as Promise<void> | null,
  };
  const live = {
    async directoryRows(validatorsOnly = false) {
      if (!validatorsOnly && !includeAccounts) return [];
      reads[validatorsOnly ? "directory" : "accountMemberships"]++;
      if (state.gate) await state.gate;
      if (state.failure) throw state.failure;
      return state.rows.map((row) => ({ ...row }));
    },
    async newestCapture() {
      return STAMP;
    },
    async economicsRows() {
      return [];
    },
  };
  const summary = {
    async nominatorCounts(hotkeys: readonly string[]) {
      reads.nominators++;
      return [...new Set(hotkeys)].map((hotkey) => ({
        hotkey,
        nominator_count: 3,
        scan_at: Date.now(),
      }));
    },
    async completeRows() {
      return [];
    },
    async dailyValidators() {
      return [];
    },
    async dailyTotals() {
      return [];
    },
    async subnetHistory() {
      return [];
    },
  };
  const enrichment = {
    async prices() {
      reads.prices++;
      return Array.from({ length: SUBNETS }, (_, netuid) => ({
        netuid,
        alpha_price_tao: 0.01,
        tao_in_pool_tao: 100,
        alpha_in_pool: 10_000,
      }));
    },
    async tempos() {
      reads.tempos++;
      return [];
    },
    async identities() {
      reads.identities++;
      return [];
    },
    async latestCompletedCapture() {
      return STAMP;
    },
  };
  const view = {
    async rows() {
      return [];
    },
  };
  return {
    reads,
    state,
    // A new environment object per request, as a test or a rebuilt binding
    // would hand over: the served read belongs to the store, not the bag.
    env: (extra: Record<string, unknown> = {}) => ({
      ...dataApiEnv(),
      NEURON_VIEW_STORE: view,
      NEURON_LIVE_STORE: live,
      NEURON_SUMMARY_STORE: summary,
      VALIDATOR_ENRICHMENT_STORE: enrichment,
      ...extra,
    }),
  };
}

const pending: Promise<unknown>[] = [];
const ctx = {
  waitUntil(promise: Promise<unknown>) {
    pending.push(promise);
  },
};

async function get(env: object, path = "validators") {
  const response = await worker.fetch(
    new Request(`https://example.com/api/v1/${path}`),
    env as never,
    ctx,
  );
  return { status: response.status, body: await response.text() };
}

async function settle() {
  while (pending.length) await Promise.all(pending.splice(0));
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(STAMP);
});

afterEach(async () => {
  await settle();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

test("every sort, limit and the operator fallback share ONE membership read across 128 subnets", async () => {
  const served = stores(memberships(100));
  const paths = [
    "validators",
    "validators?sort=uid_count&limit=5",
    "validators?sort=total_emission&limit=2000",
    "validators?sort=avg_validator_trust&limit=1",
    "validators/operators",
  ];
  const answers = [];
  for (const path of paths) answers.push(await get(served.env(), path));
  expect(answers.map((answer) => answer.status)).toEqual(paths.map(() => 200));
  // Bounded regardless of subnet count: one membership read in the window,
  // while each enrichment keeps its own per-request read and freshness.
  expect(served.reads).toEqual({
    directory: 1,
    accountMemberships: 0,
    prices: paths.length,
    tempos: paths.length,
    identities: paths.length,
    nominators: paths.length,
  });
  expect(pending).toEqual([]);
  // What the shared read serves is exactly what a fresh read of the same rows
  // answers: the bound changes when rows are read, never what is computed.
  for (const [index, path] of paths.entries()) {
    const fresh = stores(memberships(100));
    expect(await get(fresh.env(), path)).toEqual(answers[index]);
    expect(fresh.reads.directory).toBe(1);
  }
  const leaderboard = JSON.parse(answers[0].body);
  expect(leaderboard.block_number).toBe(100);
  expect(leaderboard.validator_count).toBe(17);
});

test("account variants share one membership read and refresh within the published window", async () => {
  const served = stores(memberships(100), true);
  const one = "accounts?sort=uid_count&limit=1";
  const two = "accounts?sort=total_emission&limit=2";
  const answers = await Promise.all([
    get(served.env(), one),
    get(served.env(), two),
    get(served.env(), "accounts/directory"),
  ]);
  expect(answers.map(({ status }) => status)).toEqual([200, 200, 200]);
  expect(served.reads.accountMemberships).toBe(1);
  expect(served.reads.prices).toBe(3);
  expect(JSON.parse(answers[0].body).accounts).toHaveLength(1);
  expect(JSON.parse(answers[1].body).accounts).toHaveLength(2);
  expect(JSON.parse(answers[0].body).block_number).toBe(100);

  vi.setSystemTime(STAMP + FRESH_MS);
  served.state.failure = new Error("refresh unavailable");
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  expect(await get(served.env(), one)).toEqual(answers[0]);
  await settle();
  expect(errors).toHaveBeenCalledWith(
    "account memberships refresh failed:",
    served.state.failure,
  );

  served.state.failure = null;
  served.state.rows = memberships(200);
  const gate = deferred();
  served.state.gate = gate.promise;
  const stale = await Promise.all([
    get(served.env(), one),
    get(served.env(), two),
  ]);
  expect(stale).toEqual(answers.slice(0, 2));
  expect(served.reads.accountMemberships).toBe(3);
  expect(pending).toHaveLength(1);
  served.state.gate = null;
  gate.resolve();
  await settle();
  const refreshed = await get(served.env(), one);
  expect(JSON.parse(refreshed.body).block_number).toBe(200);

  served.state.rows = memberships(300);
  vi.setSystemTime(STAMP + 2 * FRESH_MS + STALE_MS);
  const expired = await get(served.env(), one);
  expect(JSON.parse(expired.body).block_number).toBe(300);
  expect(served.reads.accountMemberships).toBe(4);
  expect(pending).toEqual([]);
});

test("default account pages reuse complete rankings and refresh from live inputs", async () => {
  const served = stores(memberships(100), true);
  let capturedAt = STAMP;
  let available = true;
  let failure: Error | null = null;
  const capital = {
    accountsTotals: vi.fn(async () => {
      if (failure) throw failure;
      return available
        ? { totals: new Map([["hotkey-3", 42]]), networkTao: 100 }
        : null;
    }),
    accountsHoldings: vi.fn(async (keys: readonly string[]) => ({
      byColdkey: new Map(
        keys
          .filter((key) => key === "hotkey-3")
          .map((key) => [
            key,
            [
              {
                hotkey: key,
                netuid: 1,
                alpha: 42,
                tao: 42,
                priced_at: capturedAt,
              },
            ],
          ]),
      ),
      networkTao: 100,
      capturedAt,
    })),
    accountPortfolio: vi.fn(),
    hotkeyPools: vi.fn(),
  };
  const env = () => served.env({ STAKE_CAPITAL_STORE: capital });
  await warmServedAccountRanking({});
  await warmServedAccountRanking({
    NEURON_LIVE_STORE: env().NEURON_LIVE_STORE,
  });
  await warmServedAccountRanking(served.env());
  expect(capital.accountsTotals).not.toHaveBeenCalled();
  await warmServedAccountRanking(env());
  expect(capital.accountsTotals).toHaveBeenCalledTimes(2);
  const firstMany = await get(env(), "accounts");
  const firstOne = await get(env(), "accounts?sort=total_stake&limit=1");
  expect(JSON.parse(firstMany.body).limit).toBe(20);
  expect(JSON.parse(firstOne.body)).toMatchObject({
    block_number: 100,
    limit: 1,
    account_count: 17,
    capital_source: "stake_pools",
    stake_captured_at: new Date(STAMP).toISOString(),
    stake_priced_at: new Date(STAMP).toISOString(),
    accounts: [{ hotkey: "hotkey-3", total_stake_tao: 42 }],
  });
  expect(await get(env(), "accounts?sort=total_stake&limit=20")).toEqual(
    firstMany,
  );
  expect(await get(env(), "accounts?limit=1")).toEqual(firstOne);
  expect(capital.accountsTotals).toHaveBeenCalledTimes(2);
  expect(capital.accountsTotals).toHaveBeenLastCalledWith(expect.any(Array), {
    waitForRefresh: true,
  });
  expect(capital.accountsHoldings).toHaveBeenCalledTimes(2);

  const other = stores(memberships(500), true);
  const isolated = await get(
    other.env({ STAKE_CAPITAL_STORE: capital }),
    "accounts?limit=1",
  );
  expect(JSON.parse(isolated.body).block_number).toBe(500);

  // The other store can replace the last lookup for these bindings. Establish
  // a complete page again before testing its own stale window.
  expect(await get(env(), "accounts?limit=1")).toEqual(firstOne);
  const reads = served.reads.accountMemberships;
  served.state.rows = memberships(200);
  capturedAt += FRESH_MS;
  vi.setSystemTime(capturedAt);
  const gate = deferred();
  served.state.gate = gate.promise;
  expect(
    await Promise.all([
      get(env(), "accounts?limit=1"),
      get(env(), "accounts?limit=1"),
    ]),
  ).toEqual([firstOne, firstOne]);
  expect(served.reads.accountMemberships).toBe(reads + 1);
  expect(pending).toHaveLength(1);
  served.state.gate = null;
  gate.resolve();
  await settle();
  const refreshed = await get(env(), "accounts?limit=1");
  expect(JSON.parse(refreshed.body)).toMatchObject({
    block_number: 200,
    stake_captured_at: new Date(capturedAt).toISOString(),
    stake_priced_at: new Date(capturedAt).toISOString(),
  });

  vi.setSystemTime(capturedAt + FRESH_MS);
  failure = new Error("positions unavailable");
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  expect(await get(env(), "accounts?limit=1")).toEqual(refreshed);
  await settle();
  expect(errors).toHaveBeenCalledWith(
    "account ranking refresh failed:",
    failure,
  );

  vi.setSystemTime(capturedAt + FRESH_MS + STALE_MS);
  failure = null;
  available = false;
  const degraded = await get(env(), "accounts?limit=1");
  expect(JSON.parse(degraded.body)).toMatchObject({
    sort: "total_emission",
    capital_source: null,
  });
  available = true;
  served.state.rows = memberships(300);
  const recovered = await get(env(), "accounts?limit=1");
  expect(JSON.parse(recovered.body)).toMatchObject({
    sort: "total_stake",
    capital_source: "stake_pools",
    block_number: 300,
  });
});

test("past max-age a stale answer serves at once while ONE background read replaces it", async () => {
  const served = stores(memberships(100));
  const first = await get(served.env());
  served.state.rows = memberships(200);
  vi.setSystemTime(STAMP + FRESH_MS - 1);
  expect(await get(served.env())).toEqual(first);
  expect(served.reads.directory).toBe(1);

  vi.setSystemTime(STAMP + FRESH_MS);
  const gate = deferred();
  served.state.gate = gate.promise;
  const stale = await Promise.all(
    Array.from({ length: 5 }, () => get(served.env())),
  );
  expect(stale).toEqual(Array(5).fill(first));
  // Five requests, one replacement, handed to the execution context.
  expect(served.reads.directory).toBe(2);
  expect(pending).toHaveLength(1);
  served.state.gate = null;
  gate.resolve();
  await settle();

  const replaced = await get(served.env());
  expect(JSON.parse(replaced.body).block_number).toBe(200);
  expect(served.reads.directory).toBe(2);
  // The replacement's max-age runs from when it started.
  vi.setSystemTime(STAMP + 2 * FRESH_MS - 1);
  await get(served.env());
  expect(served.reads.directory).toBe(2);
});

test("past max-age plus stale-while-revalidate a request waits for a fresh read", async () => {
  const served = stores(memberships(100));
  await get(served.env());
  served.state.rows = memberships(300);
  vi.setSystemTime(STAMP + FRESH_MS + STALE_MS);
  const answer = await get(served.env());
  expect(JSON.parse(answer.body).block_number).toBe(300);
  expect(served.reads.directory).toBe(2);
  expect(pending).toEqual([]);
});

test("a cold store and a failed read are never kept", async () => {
  const cold = stores([]);
  for (let attempt = 0; attempt < 2; attempt++) {
    const answer = await get(cold.env());
    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.body).validator_count).toBe(0);
  }
  expect(cold.reads.directory).toBe(2);

  const failing = stores(memberships(100));
  failing.state.failure = new Error("private failure");
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  expect(await get(failing.env())).toEqual({
    status: 502,
    body: JSON.stringify({ error: "data query failed" }),
  });
  failing.state.failure = null;
  expect((await get(failing.env())).status).toBe(200);
  expect(failing.reads.directory).toBe(2);
  expect(errors).toHaveBeenCalled();
});

test("a failed background replacement is reported and the stale answer keeps serving", async () => {
  const served = stores(memberships(100));
  const first = await get(served.env());
  vi.setSystemTime(STAMP + FRESH_MS);
  served.state.failure = new Error("refresh unavailable");
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  expect(await get(served.env())).toEqual(first);
  await settle();
  expect(errors).toHaveBeenCalledWith(
    "validator directory refresh failed:",
    served.state.failure,
  );
  // Still within the stale window: served again, and retried once more.
  served.state.failure = null;
  served.state.rows = memberships(400);
  expect(await get(served.env())).toEqual(first);
  await settle();
  expect(JSON.parse((await get(served.env())).body).block_number).toBe(400);
  expect(served.reads.directory).toBe(3);
});

test("the directory materialization keeps its own fresh read at its capture boundary", async () => {
  const served = stores(memberships(100));
  await get(served.env());
  served.state.rows = memberships(500);
  const values = new Map<string, string>();
  const kv = {
    async get(key: string, type?: string) {
      const value = values.get(key) ?? null;
      return value === null || type !== "json" ? value : JSON.parse(value);
    },
    async put(key: string, value: string) {
      values.set(key, value);
    },
  };
  expect(
    await refreshExplorerDirectoryMaterialization(
      served.env({ METAGRAPH_CONTROL: kv }) as never,
      ctx,
      STAMP,
    ),
  ).toBe(true);
  // A read of its own, inside the served window, of the newer rows.
  expect(served.reads.directory).toBe(2);
  expect(
    JSON.parse(await get(served.env()).then((answer) => answer.body))
      .block_number,
  ).toBe(100);
});

test("the served bound is the freshness every API answer already declares", () => {
  for (const profile of ["short", "standard", "static"] as const)
    expect(apiHeaders(profile).get("cache-control")).toBe(
      `public, max-age=${CACHE_SECONDS[profile]}, stale-while-revalidate=${STALE_WHILE_REVALIDATE_SECONDS}`,
    );
  // /api/v1/validators answers under the short profile.
  expect(FRESH_MS).toBe(60_000);
  expect(STALE_MS).toBe(300_000);
});
