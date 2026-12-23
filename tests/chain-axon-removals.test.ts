import assert from "node:assert/strict";
import { forbiddenDataApi } from "./helpers/cold-tier-env.ts";
import { AXON_REMOVALS_DEGRADED_NEVER_EMITTED } from "../src/uncurated-event-streams.ts";
import { afterEach, describe, test } from "vitest";
import {
  buildChainAxonRemovals,
  CHAIN_AXON_REMOVALS_LIMIT_MAX,
} from "../src/chain-axon-removals.ts";
import { handleRequest } from "../workers/api.ts";
import { createLocalArtifactEnv } from "../scripts/lib.ts";
import { parseJsonBody, type Row } from "./row-type.ts";
import { successEnvelopeSchema } from "../schemas-src/envelope.ts";
import { ChainAxonRemovalsArtifactSchema } from "../schemas-src/routes/chain-network-rollups.ts";

const responseSchema = successEnvelopeSchema(ChainAxonRemovalsArtifactSchema);

const OBS = 1_700_000_000_000;

// One per-subnet account_events AxonInfoRemoved aggregate row (the loader GROUPs BY netuid).
function rrow(
  netuid: number,
  distinct_removers: number,
  removals: number | null,
) {
  return { netuid, distinct_removers, removals };
}

// netuid 1: 4 hotkeys, 40 events -> 10 events/hotkey.
// netuid 2: 2 hotkeys, 30 events -> 15 events/hotkey.
// netuid 5: 10 hotkeys, 25 events -> 2.5 events/hotkey.
const SUBNETS = [rrow(1, 4, 40), rrow(2, 2, 30), rrow(5, 10, 25)];
// True network distinct hotkeys (12) is below the per-subnet sum (16): some removers remove an axon
// on more than one subnet and count once network-wide.
const NETWORK = {
  distinct_removers: 12,
  newest_observed: OBS,
};

describe("buildChainAxonRemovals", () => {
  test("shapes the per-subnet leaderboard ranked by total AxonInfoRemoved events", () => {
    const data = buildChainAxonRemovals(SUBNETS, {
      window: "7d",
      networkDistinct: NETWORK,
    });
    assert.equal(data.schema_version, 1);
    assert.equal(data.window, "7d");
    assert.equal(data.observed_at, new Date(OBS).toISOString());
    assert.equal(data.subnet_count, 3);
    assert.deepEqual(
      data.subnets.map((s) => s.netuid),
      [1, 2, 5],
    );
    const s1 = data.subnets.find((s) => s.netuid === 1)!;
    assert.equal(s1.distinct_removers, 4);
    assert.equal(s1.removals, 40);
    assert.equal(s1.removals_per_remover, 10);
    assert.equal(
      data.subnets.find((s) => s.netuid === 2)!.removals_per_remover,
      15,
    );
    assert.equal(
      data.subnets.find((s) => s.netuid === 5)!.removals_per_remover,
      2.5,
    );
  });

  test("rolls up the true distinct hotkey count and derived total events", () => {
    const { network } = buildChainAxonRemovals(SUBNETS, {
      window: "7d",
      networkDistinct: NETWORK,
    });
    assert.equal(network.distinct_removers, 12); // true distinct, not the 16 per-subnet sum
    assert.equal(network.removals, 95);
    assert.equal(network.removals_per_remover, 7.92); // 95 / 12
  });

  test("summarises the spread of per-subnet re-teardown intensity", () => {
    const { intensity_distribution } = buildChainAxonRemovals(SUBNETS, {
      window: "7d",
      networkDistinct: NETWORK,
    });
    // intensities 10, 15, 2.5 -> ascending [2.5, 10, 15].
    assert.equal(intensity_distribution!.count, 3);
    assert.equal(intensity_distribution!.min, 2.5);
    assert.equal(intensity_distribution!.p25, 2.5);
    assert.equal(intensity_distribution!.p50, 10);
    assert.equal(intensity_distribution!.p75, 15);
    assert.equal(intensity_distribution!.p90, 15);
    assert.equal(intensity_distribution!.max, 15);
    assert.equal(intensity_distribution!.mean, 9.17);
  });

  test("ties on total events break by netuid ascending", () => {
    const data = buildChainAxonRemovals([rrow(9, 3, 50), rrow(4, 2, 50)], {
      window: "7d",
      networkDistinct: NETWORK,
    });
    assert.deepEqual(
      data.subnets.map((s) => s.netuid),
      [4, 9],
    );
  });

  test("limit caps the leaderboard; distribution and count stay network-wide", () => {
    const data = buildChainAxonRemovals(SUBNETS, {
      window: "7d",
      limit: 2,
      networkDistinct: NETWORK,
    });
    assert.equal(data.subnets.length, 2);
    assert.equal(data.subnet_count, 3);
    assert.equal(data.intensity_distribution!.count, 3);
  });

  // #5579: limit floor is 0 (matching #2984's chain-weights fix), so limit: 0
  // returns an empty leaderboard rather than a single row.
  test("limit of 0 yields an empty leaderboard, not a single row", () => {
    const data = buildChainAxonRemovals(SUBNETS, {
      window: "7d",
      limit: 0,
      networkDistinct: NETWORK,
    });
    assert.equal(data.subnets.length, 0);
    assert.equal(data.subnet_count, 3);
  });

  test("limit above the max clamps; a non-numeric limit uses the default", () => {
    const big = buildChainAxonRemovals(SUBNETS, {
      window: "7d",
      limit: CHAIN_AXON_REMOVALS_LIMIT_MAX + 500,
      networkDistinct: NETWORK,
    });
    assert.equal(big.subnets.length, 3);
    const bogus = buildChainAxonRemovals(SUBNETS, {
      window: "7d",
      limit: "abc" as unknown as number,
      networkDistinct: NETWORK,
    });
    assert.equal(bogus.subnets.length, 3);
  });

  test("merges duplicate netuid rows (sum removers and removals)", () => {
    const data = buildChainAxonRemovals([rrow(1, 3, 20), rrow(1, 2, 15)], {
      window: "7d",
      networkDistinct: NETWORK,
    });
    assert.equal(data.subnet_count, 1);
    const s = data.subnets[0];
    assert.equal(s.distinct_removers, 5); // 3 + 2
    assert.equal(s.removals, 35); // 20 + 15
  });

  test("coerces non-numeric count cells to zero", () => {
    const data = buildChainAxonRemovals(
      [{ netuid: 1, distinct_removers: 3, removals: null }],
      { window: "7d", networkDistinct: NETWORK },
    );
    assert.equal(data.subnets[0].removals, 0);
    assert.equal(data.subnets[0].removals_per_remover, 0); // 0 removals / 3 hotkeys
  });

  test("skips rows with a malformed/blank/negative netuid and zero-remover rows", () => {
    const data = buildChainAxonRemovals(
      [
        rrow(1, 4, 40),
        { netuid: null, distinct_removers: 3 },
        { netuid: "", distinct_removers: 3 },
        { netuid: "  ", distinct_removers: 3 },
        { netuid: "bad", distinct_removers: 3 },
        { netuid: -1, distinct_removers: 3 },
        rrow(2, 0, 10), // zero removers: not a teardown surface
      ],
      { window: "7d", networkDistinct: NETWORK },
    );
    assert.equal(data.subnet_count, 1);
    assert.equal(data.subnets[0].netuid, 1);
  });

  test("a zero/absent network distinct count yields null network intensity", () => {
    const zeroed = buildChainAxonRemovals(SUBNETS, {
      window: "7d",
      // newest_observed 0 is present-but-invalid: observed_at coerces to null, not a 1970 stamp.
      networkDistinct: { distinct_removers: 0, newest_observed: 0 },
    });
    assert.equal(zeroed.network.distinct_removers, 0);
    assert.equal(zeroed.network.removals_per_remover, null);
    assert.equal(zeroed.observed_at, null);
    const absent = buildChainAxonRemovals(SUBNETS, { window: "7d" });
    assert.equal(absent.observed_at, null);
    // A finite but out-of-range epoch (e.g. 1e100) must coerce to null instead of
    // throwing a RangeError from toISOString (mirrors chain-stake-flow #3016).
    assert.equal(
      buildChainAxonRemovals(SUBNETS, {
        window: "7d",
        networkDistinct: { newest_observed: 1e100 },
      }).observed_at,
      null,
    );
    assert.equal(absent.network.distinct_removers, 0);
    assert.equal(absent.network.removals_per_remover, null);
  });

  test("an omitted window is emitted as null in both shapes", () => {
    assert.equal(
      buildChainAxonRemovals(SUBNETS, { networkDistinct: NETWORK }).window,
      null,
    );
    assert.equal(buildChainAxonRemovals([], {}).window, null);
  });

  test("empty, non-array, or all-invalid rows yield the empty block", () => {
    for (const rows of [[], "not-an-array", [{ netuid: null }]]) {
      const data = buildChainAxonRemovals(rows as unknown as Row[], {
        window: "7d",
        networkDistinct: NETWORK,
      });
      assert.equal(data.subnet_count, 0);
      assert.deepEqual(data.subnets, []);
      assert.equal(data.intensity_distribution, null);
      assert.equal(data.network.distinct_removers, 0);
      assert.equal(data.network.removals_per_remover, null);
    }
  });
});

describe("buildChainAxonRemovals honesty marker (#9307)", () => {
  test("the empty block says its zero is not a measurement", () => {
    for (const rows of [null, [], [{ netuid: 1, distinct_removers: 0 }]]) {
      const d = buildChainAxonRemovals(rows, { window: "7d" });
      assert.deepEqual(d.degraded, {
        reason: AXON_REMOVALS_DEGRADED_NEVER_EMITTED,
      });
    }
  });

  test("a populated leaderboard carries NO marker", () => {
    const d = buildChainAxonRemovals(
      [{ netuid: 5, distinct_removers: 2, removals: 6 }],
      { window: "7d" },
    );
    assert.equal(d.degraded, undefined);
  });
});

describe("GET /api/v1/chain/axon-removals", () => {
  function axonRemovalsEnv({
    networkRow,
    subnetRows,
  }: {
    networkRow: Row[];
    subnetRows: Row[];
  }) {
    return {
      ...createLocalArtifactEnv(),
      METAGRAPH_HEALTH_DB: {
        prepare(sql: string) {
          return {
            bind: () => ({
              all: () =>
                Promise.resolve({
                  results: /GROUP BY netuid/.test(sql)
                    ? subnetRows
                    : networkRow,
                }),
            }),
          };
        },
      },
    };
  }
  const req = (q = "") =>
    new Request(`https://api.metagraph.sh/api/v1/chain/axon-removals${q}`);
  const cold = { networkRow: [{ newest_observed: null }], subnetRows: [] };
  const warm = { networkRow: [NETWORK], subnetRows: SUBNETS };

  // #4909/#6013: account_events' D1 write path is retired and the table is
  // dropped in production, so this handler no longer queries the store at all --
  // even a "warm" store mock (real rows) must not change the response.
  test("never queries the store even when mocked with real rows (retired -- #4909/#6013)", async () => {
    let d1Called = false;
    const env = axonRemovalsEnv(warm);
    env.METAGRAPH_HEALTH_DB.prepare = () => {
      d1Called = true;
      throw new Error(
        "the retired tier must not be queried -- account_events is retired",
      );
    };
    const res = await handleRequest(
      req("?window=7d"),
      env as unknown as Env,
      {},
    );
    assert.equal(res.status, 200);
    const body = await parseJsonBody(res, responseSchema);
    assert.equal(body.data.schema_version, 1);
    assert.equal(body.data.subnet_count, 0);
    assert.deepEqual(body.data.subnets, []);
    assert.equal(
      body.meta.artifact_path,
      "/metagraph/chain/axon-removals.json",
    );
    assert.equal(d1Called, false);
  });

  test("serves a HEAD probe through the GET cache key with no body", async () => {
    const res = await handleRequest(
      new Request("https://api.metagraph.sh/api/v1/chain/axon-removals", {
        method: "HEAD",
      }),
      axonRemovalsEnv(warm) as unknown as Env,
      {},
    );
    assert.equal(res.status, 200);
    assert.equal(await res.text(), "");
  });

  test("serves a schema-stable empty card on a cold store", async () => {
    const res = await handleRequest(
      req(),
      axonRemovalsEnv(cold) as unknown as Env,
      {},
    );
    assert.equal(res.status, 200);
    const body = await parseJsonBody(res, responseSchema);
    assert.equal(body.data.subnet_count, 0);
    assert.deepEqual(body.data.subnets, []);
    assert.equal(body.data.intensity_distribution, null);
  });

  // #4832 Tier 2: METAGRAPH_ACCOUNT_EVENTS_SOURCE reused (same account_events
  // table this handler already reads, no new flag) -- tryDataApiTier's own
  // fallback contract is unit-tested in workers/data-api-tier.ts's own
  // tests, so these two just prove the wiring: a Postgres hit is served
  // as-is with the store never queried, and a store failure falls back to the schema-stable empty card.
  test("the retired tier flag is not consulted even when set (#10190)", async () => {
    // METAGRAPH_ACCOUNT_EVENTS_SOURCE reads "retired" in wrangler.jsonc and is absent from
    // FORWARDABLE_TIER_FLAGS, so this route reads no tier at all. Binding a
    // DATA_API that WOULD answer and proving nothing asks it is the assertion:
    // a reintroduced tryDataApiTier call also resolves to null, so without
    // this it would be invisible -- which is how the call sat dead for months.
    const tier = forbiddenDataApi();
    const res = await handleRequest(
      req("?window=7d"),
      {
        ...axonRemovalsEnv(cold),
        METAGRAPH_ACCOUNT_EVENTS_SOURCE: "data-api",
        ...tier,
      } as unknown as Env,
      {},
    );
    assert.equal(res.status, 200);
    assert.deepEqual(tier.paths, []);
  });

  // #4909/#6013: the "fallback" is a schema-stable empty stub, not a real
  // D1 read (account_events is retired) -- a Postgres failure degrades to the
  // empty card, not to whatever a store mock might return.
  test("flag=postgres falls back to the empty stub (not the store) when DATA_API fails", async () => {
    const env = {
      ...axonRemovalsEnv(warm),
      METAGRAPH_ACCOUNT_EVENTS_SOURCE: "data-api",
      DATA_API: {
        fetch: async () => {
          throw new Error("boom");
        },
      },
    };
    const res = await handleRequest(
      req("?window=7d"),
      env as unknown as Env,
      {},
    );
    assert.equal(res.status, 200);
    const body = await parseJsonBody(res, responseSchema);
    assert.equal(body.data.subnet_count, 0);
  });

  test("rejects an unsupported window with 400", async () => {
    const res = await handleRequest(
      req("?window=90d"),
      axonRemovalsEnv(cold) as unknown as Env,
      {},
    );
    assert.equal(res.status, 400);
  });

  test("rejects an unknown query param with 400", async () => {
    const res = await handleRequest(
      req("?bogus=1"),
      axonRemovalsEnv(cold) as unknown as Env,
      {},
    );
    assert.equal(res.status, 400);
  });

  test("rejects an out-of-range limit with 400", async () => {
    const res = await handleRequest(
      req("?limit=0"),
      axonRemovalsEnv(cold) as unknown as Env,
      {},
    );
    assert.equal(res.status, 400);
  });

  const AXON_REMOVALS_CSV_HEADER =
    "netuid,distinct_removers,removals,removals_per_remover";

  // #4909/#6013: even a "warm" store mock never reaches the response -- the CSV
  // export is always header-only now (account_events is retired).
  test("CSV export with ?format=csv is header-only even with a warm store mock", async () => {
    const res = await handleRequest(
      req("?window=7d&format=csv"),
      axonRemovalsEnv(warm) as unknown as Env,
      {},
    );
    assert.equal(res.status, 200);
    const contentType = res.headers.get("content-type");
    assert.ok(contentType);
    assert.match(contentType, /text\/csv/);
    const contentDisposition = res.headers.get("content-disposition");
    assert.ok(contentDisposition);
    assert.match(
      contentDisposition,
      /attachment; filename="chain-axon-removals\.csv"/,
    );
    const lines = (await res.text()).trim().split("\r\n");
    assert.equal(lines.length, 1);
    assert.equal(lines[0], AXON_REMOVALS_CSV_HEADER);
  });

  test("honors Accept: text/csv the same as ?format=csv", async () => {
    const res = await handleRequest(
      new Request("https://api.metagraph.sh/api/v1/chain/axon-removals", {
        headers: { accept: "text/csv" },
      }),
      axonRemovalsEnv(warm) as unknown as Env,
      {},
    );
    assert.equal(res.status, 200);
    const contentType = res.headers.get("content-type");
    assert.ok(contentType);
    assert.match(contentType, /text\/csv/);
  });

  test("emits a header-only CSV on a cold store", async () => {
    const res = await handleRequest(
      req("?format=csv"),
      axonRemovalsEnv(cold) as unknown as Env,
      {},
    );
    assert.equal(res.status, 200);
    const contentType = res.headers.get("content-type");
    assert.ok(contentType);
    assert.match(contentType, /text\/csv/);
    assert.equal((await res.text()).trim(), AXON_REMOVALS_CSV_HEADER);
  });

  test("serves a CSV HEAD probe with the CSV headers and no body", async () => {
    const res = await handleRequest(
      new Request(
        "https://api.metagraph.sh/api/v1/chain/axon-removals?format=csv",
        { method: "HEAD" },
      ),
      axonRemovalsEnv(warm) as unknown as Env,
      {},
    );
    assert.equal(res.status, 200);
    const contentType = res.headers.get("content-type");
    assert.ok(contentType);
    assert.match(contentType, /text\/csv/);
    assert.equal(await res.text(), ""); // HEAD carries no body
  });

  test("rejects an unsupported format value with 400", async () => {
    const res = await handleRequest(
      req("?format=xml"),
      axonRemovalsEnv(cold) as unknown as Env,
      {},
    );
    assert.equal(res.status, 400);
  });
});

describe("chain/axon-removals edge cache", () => {
  // `caches` is `declare const caches: CacheStorage` -- a module-scope const,
  // not a `globalThis` property -- so stubbing/restoring it for a test needs
  // this cast (matches workers/request-handlers/analytics.ts's own precedent).
  const globalWithCaches = globalThis as unknown as { caches: Row };
  let originalCaches: Row;
  afterEach(() => {
    globalWithCaches.caches = originalCaches;
  });

  test("routes through the edge cache with caches enabled", async () => {
    originalCaches = globalWithCaches.caches;
    const store = new Map<string, Response>();
    globalWithCaches.caches = {
      default: {
        async match(request: Request) {
          const cached = store.get(request.url);
          return cached ? cached.clone() : undefined;
        },
        async put(request: Request, response: Response) {
          store.set(request.url, response.clone());
        },
      },
    };
    const env = {
      ...createLocalArtifactEnv(),
      METAGRAPH_CONTROL: {
        async get(key: string) {
          return key === "health:meta"
            ? { last_run_at: "2026-06-30T00:00:00.000Z" }
            : null;
        },
      },
      METAGRAPH_HEALTH_DB: {
        prepare(sql: string) {
          return {
            bind: () => ({
              all: () =>
                Promise.resolve({
                  results: /GROUP BY netuid/.test(sql) ? SUBNETS : [NETWORK],
                }),
            }),
          };
        },
      },
    };
    const waits: Promise<unknown>[] = [];
    const call = () =>
      handleRequest(
        new Request("https://api.metagraph.sh/api/v1/chain/axon-removals"),
        env as unknown as Env,
        { waitUntil: (promise: Promise<unknown>) => waits.push(promise) },
      );
    const res = await call();
    assert.equal(res.status, 200);
    // #4909/#6013: account_events is retired, so even this "warm" store mock
    // never reaches the response -- subnet_count stays 0.
    assert.equal(
      (await parseJsonBody(res, responseSchema)).data.subnet_count,
      0,
    );
    await Promise.all(waits);
    // The entry, and the copy kept to be served stale while it is rebuilt.
    assert.equal(store.size, 2);
    const cached = await call();
    assert.equal(cached.status, 200);
    assert.equal(
      (await parseJsonBody(cached, responseSchema)).data.subnet_count,
      0,
    );
  });
});

// #10805: the routes answered a confident 0 for their whole life because they
// filtered for an event the runtime never emits. Now that the removals are
// derived from state, the builder has to keep two empties apart.
describe("buildChainAxonRemovals — derived (#10805)", () => {
  const derivation = {
    method: "axon-state-diff",
    lookback_days: 30,
    excluded_uid_reuse: 1485,
    pending_confirmation: 0,
    moved_unroutable: 0,
  };

  test("carries the derivation, so a consumer sees what was set aside", () => {
    const d = buildChainAxonRemovals(
      [{ netuid: 101, distinct_removers: 40, removals: 75 }],
      { window: "30d", networkDistinct: { distinct_removers: 40 }, derivation },
    );
    assert.deepEqual(d.derivation, derivation);
    assert.equal(d.subnets[0]!.removals, 75);
    assert.equal(d.degraded, undefined, "a measured answer is not degraded");
  });

  test("AN EMPTY MEASUREMENT IS NOT A DEGRADED ONE", () => {
    // The distinction the whole issue turns on. A store that answered "no
    // removals" measured something; no store at all did not. The first must
    // not carry `axon_removals_never_emitted`, or the fix is invisible.
    const measured = buildChainAxonRemovals([], { window: "30d", derivation });
    assert.equal(measured.subnet_count, 0);
    assert.deepEqual(measured.derivation, derivation);
    assert.equal(
      "degraded" in measured,
      false,
      "the key must be absent, not merely undefined",
    );
  });

  test("no derivation means no store was read — the marker stays", () => {
    const unread = buildChainAxonRemovals([], { window: "30d" });
    assert.equal(unread.degraded?.reason, "axon_removals_never_emitted");
    assert.equal(unread.derivation, undefined);
  });
});

describe("structured store failure (#13159, 2026-11-16)", () => {
  test("a throwing native axon read fails as a classified 503, never a bare 500", async () => {
    const { handleChainAxonRemovals } =
      await import("../workers/request-handlers/analytics.ts");
    const { createPgAxonTransition } =
      await import("../src/axon-transition-pg.ts");
    const { mockEnv } = await import("./row-type.ts");
    const overloaded = async () => {
      throw new Error("store is overloaded");
    };
    // The axon readings are the native state's; the relational `neuron_daily`
    // they once fell back to is no longer written.
    const env = mockEnv({
      AXON_TRANSITION_STORE: createPgAxonTransition({
        read: { query: overloaded, first: overloaded },
      } as never),
    });
    const url = new URL("https://api.metagraph.sh/api/v1/chain/axon-removals");
    const res = await handleChainAxonRemovals(new Request(url), env, url, {});
    assert.equal(res.status, 503);
    const body = (await res.json()) as Row;
    assert.equal((body.error as Row)?.code, "data_tier_unavailable");
  });
});
